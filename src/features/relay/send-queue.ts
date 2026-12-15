import { getEventHash } from "nostr-tools";
import { byteSize, OUTBOX_INPUT_MAX_BYTES } from "./budget";
import { eventDto, type EventData, type RelayEvent } from "./events";
import { eventMs } from "./message-order";
import { isEventId, revisionOf } from "./send-queue-storage";

export type OpState = "pending" | "sending" | "seen" | "expired" | "failed";
export type OpClass = "content";
/** One write in the queue. `createdAt` is its event's send time in ms, from
 * `created_at` and its `ms` tag, so every build orders the same rows alike. */
export type Op = Readonly<{
  id: string;
  lane: string;
  class: OpClass;
  state: OpState;
  /** Goes up on every write of the row. */
  rev: number;
  attempts: number;
  nextAttemptAt: number;
  deadline: number;
  event: EventData;
  signed?: RelayEvent;
  dependsOn?: string;
  error?: string | undefined;
  /** The relay refused the last attempt. */
  refused?: true | undefined;
  /** An earlier attempt reached the publisher, so the relay may hold it. */
  dispatched?: true | undefined;
  createdAt: number;
}>;

/** Messages, edits and deletes of messages. A delete of anything else, such
 * as a coordinate, is not typed content. */
export function isContent(event: Pick<EventData, "kind" | "tags">) {
  if (event.kind === 9 || event.kind === 40003) return true;
  // Workflow deletions name an `a` coordinate; reaction removals stay with
  // reactions.
  return (
    event.kind === 5 &&
    event.tags.some(([name]) => name === "e") &&
    !event.tags.some(([name]) => name === "a") &&
    !event.tags.some(([name, value]) => name === "k" && value === "7")
  );
}
/** The queued write an edit or delete waits on: the first event it names
 * that `queued` holds. */
export function dependencyOf(
  event: Pick<EventData, "kind" | "tags">,
  queued: (id: string) => boolean,
) {
  if (event.kind !== 40003 && event.kind !== 5) return undefined;
  return event.tags.find(
    ([name, id]) => name === "e" && isEventId(id) && queued(id),
  )?.[1];
}
/** The cross-window lock every build holds while it moves writes between
 * the journal and the queue, or discards one. */
export const TRANSFER_LOCK = "send-queue";
/** The relay accepts `created_at` within this many seconds of its clock. */
export const RELAY_TIMESTAMP_WINDOW_SECONDS = 900;
/** Room left for clock skew and the read-back before the relay refuses. */
const DEADLINE_MARGIN_SECONDS = 60;
const ERROR_CHARS = 256;
/** Largest event a saved row may carry: the outbox's input bound plus room
 * for the tags it adds. */
const SAVED_EVENT_MAX_BYTES = OUTBOX_INPUT_MAX_BYTES + 1024;
const LANE_CHARS = 256;
export const EXPIRED_ERROR = "Not sent. Retry sends it again as a new message.";
const clip = (error: string) => error.slice(0, ERROR_CHARS);

export function contentDeadline(event: Pick<EventData, "created_at">) {
  return (
    (event.created_at +
      RELAY_TIMESTAMP_WINDOW_SECONDS -
      DEADLINE_MARGIN_SECONDS) *
    1000
  );
}
export function laneOf(event: Pick<EventData, "tags">) {
  const channel = event.tags.find(([name]) => name === "h")?.[1] ?? "";
  return `channel:${channel.slice(0, LANE_CHARS)}`;
}
/** Validates one saved row and rebuilds what it can derive, so a corrupt or
 * foreign row is dropped rather than trusted. */
export function decodeOp(viewer: string, value: unknown): Op | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Partial<Record<keyof Op, unknown>>;
  try {
    const signed =
      row.signed === undefined ? undefined : eventDto(row.signed as unknown);
    const source = row.event as EventData | undefined;
    if (
      !source ||
      typeof source !== "object" ||
      typeof source.content !== "string" ||
      !Array.isArray(source.tags) ||
      !source.tags.every(
        (tag) =>
          Array.isArray(tag) && tag.every((part) => typeof part === "string"),
      ) ||
      !Number.isInteger(source.kind) ||
      !Number.isSafeInteger(source.created_at) ||
      source.created_at < 0
    )
      return undefined;
    const event: EventData = {
      id: String(source.id),
      pubkey: String(source.pubkey),
      kind: source.kind,
      created_at: source.created_at,
      content: source.content,
      tags: source.tags.map((tag) => [...tag]),
    };
    if (
      event.pubkey !== viewer ||
      getEventHash(event) !== event.id ||
      row.id !== event.id ||
      !isContent(event) ||
      (signed && signed.id !== event.id) ||
      byteSize(event) > SAVED_EVENT_MAX_BYTES
    )
      return undefined;
    // A row saved mid-attempt resumes as pending; unknown states are dropped.
    const state =
      row.state === "failed" || row.state === "expired"
        ? row.state
        : row.state === "pending" || row.state === "sending"
          ? "pending"
          : undefined;
    if (!state) return undefined;
    const attempts =
      Number.isSafeInteger(row.attempts) && (row.attempts as number) >= 0
        ? (row.attempts as number)
        : 0;
    // Only an edit or delete may wait, and only on another event it names.
    const dependsOn =
      (event.kind === 40003 || event.kind === 5) &&
      isEventId(row.dependsOn) &&
      row.dependsOn !== event.id &&
      event.tags.some(([name, id]) => name === "e" && id === row.dependsOn)
        ? row.dependsOn
        : undefined;
    return Object.freeze({
      id: event.id,
      lane: laneOf(event),
      class: "content",
      state,
      rev: revisionOf(row.rev),
      attempts,
      nextAttemptAt: 0,
      deadline: contentDeadline(event),
      event,
      ...(signed ? { signed } : {}),
      ...(dependsOn ? { dependsOn } : {}),
      ...(typeof row.error === "string" && state !== "pending"
        ? { error: clip(row.error) }
        : {}),
      ...(row.refused === true && state === "failed"
        ? { refused: true as const }
        : {}),
      ...(row.dispatched === true ? { dispatched: true as const } : {}),
      createdAt: eventMs(event),
    });
  } catch {
    return undefined;
  }
}
