import { isWorkflowOperation } from "../workflows/protocol";
import { yieldToHost } from "./yield";
import { getEventHash, type EventTemplate } from "nostr-tools";
import { eventDto, type EventData, type RelayEvent } from "./events";
import type { RelayWriter } from "./transport";
import { ByteLru, byteSize, OUTBOX_INPUT_MAX_BYTES } from "./budget";
import { createRelayProfiler, type RelayProfiler } from "./profiling";
import { channelRowKind } from "./membership";
import { formatItemTimestamp } from "../../shared/datetime";
import { MessageClock } from "./message-order";
import { migrationSource } from "./migration";
import { ARTIFACT_REVISION_KIND } from "./artifact-sync-filter";
import {
  bytes,
  isCatalogKind,
  MAX_CONTENT_BYTES,
  MAX_EVENT_BYTES,
} from "../agents/catalog-envelope";
import {
  CANVAS_MAX_EVENT_BYTES,
  LIVE_CANVAS_BYTES,
} from "../channel-templates/canvas-limits.ts";
import { freezeArray } from "../../shared/freeze-array.ts";
import {
  addressesFallbackAgent,
  missingFolderFallback,
  type MissingFolderFallback,
} from "../agents/turn-folder-fallback";

export type Delivery = "sending" | "accepted" | "unknown" | "failed" | "seen";
/** Durable, caller-owned recovery state committed with the operation. */
export type OutboxRecovery = Readonly<{ key: string; value: string }>;
function recoveryValue(value: OutboxRecovery | undefined) {
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value.key !== "string" ||
    !value.key.length ||
    value.key.length > 200 ||
    typeof value.value !== "string" ||
    byteSize(value) > 64 * 1024
  )
    throw new Error("Invalid outbox recovery state");
  return Object.freeze({ key: value.key, value: value.value });
}
/** A group a message mentions, as its composer chip carried it: the group's
 * id and the handle the chip showed. */
export type MentionedGroup = Readonly<{ id: string; handle: string }>;
/** A group a message mentions, as a re-signed scheduled message keeps it:
 * its chip's handle when the composer chose it, and only its id when an
 * edit or reschedule keeps the original `g` tags (as it keeps `p` tags). */
export type KeptGroup = Readonly<{ id: string; handle?: string }>;
/** The most groups one entry may carry: each mentioned group has at least
 * one member, and a message notifies at most 32 people. */
const MAX_MENTIONED_GROUPS = 32;
/** `value` as frozen mentioned groups, or undefined when it isn't a list of
 * them. */
function mentionedGroups(
  value: unknown,
): readonly MentionedGroup[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_MENTIONED_GROUPS)
    return undefined;
  const groups: MentionedGroup[] = [];
  for (const item of value as unknown[]) {
    const { id, handle } = (item ?? {}) as Partial<MentionedGroup>;
    if (
      typeof id !== "string" ||
      !id ||
      id.length > 200 ||
      typeof handle !== "string" ||
      !handle ||
      handle.length > 200
    )
      return undefined;
    groups.push(Object.freeze({ id, handle }));
  }
  return freezeArray(groups);
}
export type OutgoingEvent = Readonly<{
  event: EventData;
  signed?: RelayEvent;
  recovery?: OutboxRecovery | undefined;
  /** Caller verified the operation’s domain outcome, not merely delivery. */
  acknowledged?: true;
  /** A caller-scoped admission requires renewed live eligibility for retry. */
  guarded?: boolean;
  /** Sent with a caller hold. Once restored, only a retry that passes a new
   * hold can publish it. */
  held?: true;
  /** Sent with `sendWaiting`: its checks before publication wait for the
   * relay, on every attempt. */
  waits?: true;
  /** Local turn authorization, saved with the send for retry. */
  missingFolderFallback?: MissingFolderFallback;
  /** The groups its `g` tags name, as the composer's chips carried them, so
   * every publication checks each id still has that handle. */
  groups?: readonly MentionedGroup[];
  delivery: Delivery;
  error?: string | undefined;
  /** The relay refused the last attempt, rather than it failing on this
   * device, being asked to wait, or going unanswered. */
  refused?: true | undefined;
}>;
type OutboxInput = Pick<EventTemplate, "kind" | "content" | "tags"> & {
  /** NIP-AP: created_at of the newest observed head this event replaces. On
   * an edit (40003): the newest observed edit of its target it must follow. */
  supersedes?: number;
  /** The composer's group chips behind the event's `g` tags. */
  groups?: readonly MentionedGroup[];
};
type Replacement = {
  input(): OutboxInput | undefined;
  queued(id: string): void;
};
export type RecoveryJournal = {
  read(): Promise<readonly OutgoingEvent[]>;
  adopt(item: OutgoingEvent): void;
  flush(): Promise<void>;
};
export interface Outbox {
  readonly turnFolderFallback?: true | undefined;
  /** Outstanding operations only. Confirmed events live in the session's retained data. */
  snapshot(): readonly OutgoingEvent[];
  subscribe(listener: () => void): () => void;
  /** Capture fresh send intent synchronously; returned work runs once after
   * receipt/verified echo, never history hydration. It cannot affect delivery. */
  observeSend(listener: SendObserver): () => void;
  supports(kind: number): boolean;
  ready(): Promise<void>;
  /** Fresh shared-journal ownership without importing another window's operations. */
  recovery(key: string): Promise<OutgoingEvent | undefined>;
  /** Coordinate related recovery operations in the shared journal. */
  withRecoveryJournal?<T>(
    key: string,
    run: (journal: RecoveryJournal) => Promise<T>,
  ): Promise<T>;
  /** Verify the exact durable receipt and retain its dismissal lock through
   * dependent publication. Signing must happen before acquiring this lock.
   * Older Outboxes may omit this; dependent publication must fail closed. */
  withRecovery?(
    id: string,
    recovery: OutboxRecovery,
    run: () => Promise<unknown>,
    dismissAbsent?: boolean,
  ): Promise<void>;
  /** Complete under exact ownership, without joining an independent dismissal. */
  finishRecovery?(id: string, recovery: OutboxRecovery): Promise<void>;
  send(
    input: OutboxInput,
    recovery?: OutboxRecovery,
    active?: () => boolean,
  ): string;
  /** `send`, but each delivery attempt in this window calls `hold` with the
   * event's id after signing and publishes only once it resolves. Only this
   * event waits, and it uses no delivery slot meanwhile. The wait counts toward
   * the attempt's deadline; a rejected or expired hold fails the delivery,
   * which Retry may attempt again. Restored after reload, the entry has no
   * hold, so only `retry` with a new `hold` publishes it.
   * Older hosts may omit this method. */
  sendHeld?(
    input: OutboxInput,
    hold: (id: string) => Promise<void>,
    recovery?: OutboxRecovery,
    active?: () => boolean,
  ): string;
  /** `send`, but while the relay cannot answer the checks that precede
   * publication, such as the read that confirms the people a message
   * addresses are still members, the event stays `sending` and the checks
   * repeat with backoff. It fails only on a definite answer: a refusal, a
   * check that this device can fail on its own, a false `active`, or a
   * dismissal, which ends the wait, or 15 minutes after it was queued, when
   * the relay would refuse the event as too old. The wait uses no delivery
   * slot and no deadline; the attempt's deadline starts when the event is
   * published, after queued ordinary sends have had the free slots.
   * The checks themselves are the ones `send` runs. Restored after reload,
   * the entry waits again on `retry`, inside the same 15 minutes; at their
   * end it stays unconfirmed, and a later `retry` is an ordinary send. A
   * waiting message reaches a starting chat's local agents only through the
   * relay. Older hosts omit this method. */
  sendWaiting?(
    input: OutboxInput,
    recovery?: OutboxRecovery,
    active?: () => boolean,
    options?: Readonly<{ missingFolderFallback: MissingFolderFallback }>,
  ): string;
  /** `send` that removes these failed or unconfirmed entries in the same
   * journal write, resolving once that write is durable. They do not count
   * toward its admission. */
  replace?(input: OutboxInput, retired: readonly string[]): Promise<string>;
  /** Establish durable recovery, then synchronously consume its source while
   * holding the receipt's shared dismissal lock. */
  recover(
    id: string,
    recovery: OutboxRecovery,
    consume?: () => void,
  ): Promise<void>;
  /** An expired no-role invitation may be resolved by fresh command/roster readback. */
  acknowledge(
    id: string,
    verifyRetirement?: (event: EventData) => Promise<"recorded" | undefined>,
    replacement?: Replacement,
  ): Promise<void>;
  /** `hold` replaces the event's hold in this window. A held entry restored
   * after reload is refused without one. */
  retry(
    id: string,
    active?: () => boolean,
    hold?: (id: string) => Promise<void>,
  ): void;
  /** owner: the recovery its caller owns and releases with an unconfirmed send. */
  dismiss(id: string, owner?: OutboxRecovery): Promise<void>;
  /** Durable explicit dismissal, with delivery evidence at removal. */
  observeDismiss(listener: (item: OutgoingEvent) => void): () => void;
}
type SendObserver = (
  event: EventData,
  signal: AbortSignal,
) => ((pending: readonly EventData[]) => void) | undefined;
export type LocalEvents = Pick<Outbox, "snapshot" | "subscribe">;
export interface OutboxStorage {
  /** Serialize receipt adoption and dismissal across windows. */
  lock?<T>(id: string, run: () => Promise<T>): Promise<T>;
  /** Relinquish incremental write ownership after observing external removal. */
  forget?(id: string): void;
  close?(): void;
  load(options?: {
    readOnly?: boolean;
  }): readonly OutgoingEvent[] | Promise<readonly OutgoingEvent[]>;
  /** Deletes `retired` rows, or rejects without writing if one is gone, has
   * recovery attached, or is being published in another window. */
  save(
    operations: readonly OutgoingEvent[],
    options?: { force?: string; retired?: readonly string[] },
  ): void | Promise<void>;
}
export class PublishRejected extends Error {
  /** The relay's own refusal text, when it sent one; `message` stays the
   * display summary. Bounded by the transport that read it. */
  constructor(
    message: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}

/** Proven not delivered, but not refused: the request never left this
 * device, or the relay asked it to wait. Retrying may succeed. */
export class PublishNotSent extends PublishRejected {}

/** A check before publication has no answer yet: the relay did not reply, or
 * what this device knows moved while it asked. Nothing was sent. `sendWaiting`
 * repeats the check; any other send fails as it does on a plain error. */
export class PublishDeferred extends Error {}

/** The relay refuses a reaction as `duplicate:` only while the same author's
 * reaction with the same content to the same message exists, so the intent
 * is fulfilled and a retry can only be refused again. Other kinds use
 * `duplicate:` for conflicts that their callers verify, such as a channel ID
 * that is already taken. */
function refusedAsExistingReaction(event: EventData, error: unknown) {
  return (
    event.kind === 7 &&
    error instanceof PublishRejected &&
    !(error instanceof PublishNotSent) &&
    (error.reason ?? error.message).startsWith("duplicate:")
  );
}
/** Journals written before these refusals were retired kept them with the
 * error text shown to the user: failed after a first attempt, or still
 * unknown after a retry of an unconfirmed send was refused. The socket path
 * saved the relay's raw reason, and the HTTP path saved it without the
 * `duplicate:` prefix. */
const SAVED_EXISTING_REACTION_ERRORS = new Set([
  "duplicate: reaction already exists",
  "Reaction already exists",
]);
const RETRY_BLOCKED_PREFIX = "Retry blocked: ";
function storedAsExistingReaction(item: OutgoingEvent) {
  if (item.event.kind !== 7 || item.recovery) return false;
  const error = item.error ?? "";
  if (item.delivery === "failed")
    return SAVED_EXISTING_REACTION_ERRORS.has(error);
  if (item.delivery !== "unknown" || !error.startsWith(RETRY_BLOCKED_PREFIX))
    return false;
  const refusal = error.slice(RETRY_BLOCKED_PREFIX.length);
  return SAVED_EXISTING_REACTION_ERRORS.has(refusal);
}
/** NIP-01 machine-readable prefixes: the shape of a relay's own refusal. */
export const NIP01_PREFIX =
  /^(invalid|blocked|restricted|forbidden|error|pow|duplicate|rate-limited|conflict|auth-required):\s*/;
/** Prefixes writers match on, so the text is shown as sent. */
export const KEPT_PREFIXES = new Set([
  "rate-limited",
  "conflict",
  "auth-required",
]);

/** Whether `message` is the relay's own words for a refusal: the write was
 * sent and its `reason` is relay-shaped text. Status summaries, client-side
 * rejections and prefixed text kept for writers to match on are not, so
 * writers show their fixed copy for those. */
export function isRelayRefusal(error: unknown): error is PublishRejected {
  if (!(error instanceof PublishRejected) || error instanceof PublishNotSent)
    return false;
  const prefix = NIP01_PREFIX.exec(error.reason ?? "");
  return (
    !!prefix &&
    !KEPT_PREFIXES.has(prefix[1] ?? "") &&
    !!error.reason?.slice(prefix[0].length).trim()
  );
}

/** Whether a saved record still counts as pending when the outbox loads. */
const pendingRecord = (item: OutgoingEvent) =>
  ((!(item.event.kind === 9000 && item.acknowledged) &&
    item.delivery !== "seen") ||
    !!item.recovery) &&
  !storedAsExistingReaction(item);

/** The relay's refusal of a timed-out member's write, in its ingest's exact
 * form: `restricted: you are timed out until <unix seconds>`. */
const TIMEOUT_REFUSAL = /^restricted:\s*you are timed out until (\d{1,12})$/;

/** The relay's refusal words to show, clipped like stored diagnostics, or
 * undefined when `error` is not the relay's own refusal. A timeout's expiry
 * is shown as a local date and time; other text is shown as the relay sent
 * it. */
export function relayRefusal(error: unknown): string | undefined {
  if (!isRelayRefusal(error)) return undefined;
  const until = TIMEOUT_REFUSAL.exec(error.reason?.trim() ?? "")?.[1];
  return clip(
    until
      ? `You are timed out until ${formatItemTimestamp(Number(until), { withTime: true })}`
      : error.message,
  );
}

/** The relay's words, without their prefix and clipped like relayRefusal,
 * when it refuses the sign-in rather than the write: a sent `auth-required:`
 * refusal. That prefix is kept for writers to match on, so it is never a
 * relayRefusal. */
export function authRefusal(error: unknown): string | undefined {
  if (!(error instanceof PublishRejected) || error instanceof PublishNotSent)
    return undefined;
  const prefix = NIP01_PREFIX.exec(error.reason ?? "");
  const words =
    prefix?.[1] === "auth-required"
      ? error.reason?.slice(prefix[0].length).trim()
      : undefined;
  return words
    ? clip(words.charAt(0).toUpperCase() + words.slice(1))
    : undefined;
}

export { browserOutboxStorage } from "./outbox-storage";
/** The desktop host's answer to a retry the relay would refuse as too old,
 * when the event cannot be read back. */
export const OLD_EVENT_NOT_FOUND =
  "This event is too old to retry and was not found on the relay. Check the conversation before sending it again.";
/** Why a waiting send stopped when an earlier attempt may have landed. */
export const WAITED_TOO_LONG =
  "This message waited too long for the relay. Retry to check whether it was sent.";
/** Why a held entry restored after reload cannot take a plain retry. */
export const HELD_RETRY_REFUSED = "Retry this from the plugin that sent it.";
const abortError = () => new DOMException("Relay session closed", "AbortError");
/** A waiting send's pause before it repeats a check, by how many it has
 * repeated. Spread, so clients recovering together do not ask together. */
const waitingPause = (repeats: number) =>
  Math.min(30_000, 1000 * 2 ** repeats) * (0.5 + Math.random() / 2);
const MAX_PENDING = 256;
const MAX_CONFIRMED = 2048;
/** Unresolved Canvas saves have their own allowance, so a few large canvases
 * never use up the room that ordinary messages need. */
const PENDING_MESSAGE_BYTES = 2 * 1024 * 1024;
const PENDING_CANVAS_BYTES = 4 * 1024 * 1024;
const CONFIRMED_BYTES = 8 * 1024 * 1024;
/** Stored delivery diagnostics are clipped to this many characters. */
const ERROR_CHARS = 256;
/** Everything a pending record can gain after admission besides its signed
 * copy: two signatures, `signed`, delivery state and flags, and an error of
 * at most `ERROR_CHARS` characters, each escaped to at most 6 bytes. */
const LIFECYCLE_BYTES = 512 + 6 * ERROR_CHARS;
const clip = (error: string) => error.slice(0, ERROR_CHARS);
const unsigned = ({ sig: _, ...event }: EventData & { sig?: string }) => event;
/** Any journal save accepts: the `[…]` list, confirmed records with their
 * commas, and both pending allowances, whose records never outgrow their
 * charges and which already count their own `[]` and commas. */
const SAVED_BYTES =
  2 +
  CONFIRMED_BYTES +
  MAX_CONFIRMED +
  PENDING_MESSAGE_BYTES +
  PENDING_CANVAS_BYTES;

// Canvas and recipe saves, which a later save of the same document can retire.
const RETIRABLE_KINDS = new Set([40100, 30078]);

const EARLIER_SAVE_SENDING =
  "An earlier save is still sending. Try again in a moment.";

/** One journal owns pending delivery and bounded confirmed retention. Views receive one change stream. */
export function createOutbox(
  viewer: string,
  writer: RelayWriter,
  storage: OutboxStorage,
  {
    timeoutMs = 10_000,
    onAccepted = (_event: RelayEvent, _acknowledged: boolean) => {},
    profiling = createRelayProfiler(),
    notifyListener = (listener: () => void) => listener(),
    preparePublish,
    holdPublish,
    folderFallback,
    needsReceipt = () => false,
    onReceipt = (_event: EventData, _message: string | undefined) => {},
    clock = new MessageClock(),
  }: {
    /** The session's send clock, shared with its rendered views. */
    clock?: MessageClock;
    timeoutMs?: number;
    /** Commands await their receipt even after a verified echo. Never persisted. */
    needsReceipt?: (event: EventData) => boolean;
    /** `refusal` is the relay's display text for a refused command. The journal
     * keeps fixed copy, because relay text can quote event content. */
    onReceipt?: (
      event: EventData,
      message: string | undefined,
      refusal?: string,
    ) => void;
    /** `acknowledged` is false when the publisher was entered but delivery is `unknown`. */
    onAccepted?: (event: RelayEvent, acknowledged: boolean) => void;
    profiling?: RelayProfiler;
    notifyListener?: (listener: () => void) => void;
    /** Read-only pre-dispatch work under the attempt deadline. The returned
     * synchronous check runs with no await between it and publisher entry.
     * `waits` is true for a `sendWaiting` event, which repeats this work and
     * the check whenever either throws `PublishDeferred`. `groups` is the
     * entry's own (`OutgoingEvent.groups`). */
    preparePublish?: (
      event: RelayEvent,
      signal: AbortSignal,
      waits: boolean,
      groups: readonly MentionedGroup[] | undefined,
    ) => Promise<(() => void) | undefined>;
    /** Work a signed event waits for before it publishes, such as its
     * channel's creation. A held event takes no delivery slot, and its
     * deadline starts when the hold ends; a rejected hold fails it. `waits`
     * marks a waiting send, which can still end unpublished after the hold. */
    holdPublish?: (
      event: RelayEvent,
      waits: boolean,
    ) => Promise<void> | undefined;
    folderFallback?: Readonly<{
      available(): boolean;
      admit(
        event: EventData,
        target: MissingFolderFallback,
      ): () => Promise<void>;
    }>;
  } = {},
) {
  const awaitsReceipt = needsReceipt;
  // Transient policy for a caller-scoped invitation. Restored writes never auto-replay.
  const admissionGates = new Map<string, () => boolean>();
  const checkAdmission = (id: string) => {
    if (find(id)?.guarded && admissionGates.get(id)?.() !== true)
      throw new DOMException("Channel addition cancelled", "AbortError");
  };
  // In memory, like admission gates; a restored `held` entry has none.
  const sendHolds = new Map<string, (id: string) => Promise<void>>();
  let snapshot: readonly OutgoingEvent[] = freezeArray([]);
  // Hydrated receipts are observations, not delivery owned by this window.
  const restoredReceipts = new Set<string>();
  let visible: readonly OutgoingEvent[] = snapshot;
  let finalSnapshot: readonly OutgoingEvent[] | undefined;
  let finalVisible: readonly OutgoingEvent[] | undefined;
  const completed = new ByteLru<OutgoingEvent>(MAX_CONFIRMED, CONFIRMED_BYTES);
  const sizes = new WeakMap<OutgoingEvent, number>();
  /** Pending charges, split by allowance. A record is charged its largest
   * size over its delivery lifecycle, so it never outgrows its admission. */
  const pendingSize = (items: readonly OutgoingEvent[]) => {
    const total = { messages: 2, canvases: 2 };
    for (const item of items) {
      let size = sizes.get(item);
      if (size === undefined) {
        size =
          2 * byteSize(unsigned(item.event)) +
          (item.recovery ? byteSize(item.recovery) + 16 : 0) +
          (item.missingFolderFallback
            ? byteSize(item.missingFolderFallback) + 32
            : 0) +
          (item.groups ? byteSize(item.groups) + 12 : 0) +
          LIFECYCLE_BYTES;
        sizes.set(item, size);
      }
      total[item.event.kind === 40100 ? "canvases" : "messages"] += size + 1;
    }
    return total;
  };
  /** Refuse what an allowance cannot hold, before it joins the outbox. */
  const admit = (items: readonly OutgoingEvent[], kind: number) => {
    const charged = pendingSize(items);
    if (
      kind === 40100
        ? charged.canvases > PENDING_CANVAS_BYTES
        : charged.messages > PENDING_MESSAGE_BYTES
    )
      throw new Error("Outbox storage is full");
  };
  const listeners = new Set<() => void>();
  const localListeners = new Set<() => void>();
  const dismissListeners = new Set<(item: OutgoingEvent) => void>();
  /** One record per queued or active delivery. Its deadline starts at enqueue; a
   * controller exists only while the attempt is signing or publishing. */
  type Attempt = {
    expiresAt: number;
    /** A failed retry cannot disprove an earlier dispatched/accepted attempt. */
    previousDelivery: Delivery;
    timer: ReturnType<typeof setTimeout>;
    intent?: Promise<void>;
    controller?: AbortController;
    /** Waiting on `holdPublish`, or for a slot after it, without using one. */
    held?: true;
    /** A `sendWaiting` attempt that has not reached the publisher. It has no
     * deadline, and a dismissal ends it. */
    waiting?: true;
  };
  const attempts = new Map<string, Attempt>();
  /** Each entry a pending replacement will retire, mapped to that replacement.
   * Other admissions count a replacement beside its predecessors, so neither
   * outcome of its write can exceed an allowance. */
  const swaps = new Map<string, OutgoingEvent>();
  const dismissing = new Map<string, Promise<void>>();
  const lifetime = new AbortController();
  const sendListeners = new Set<SendObserver>();
  const deliveryWork = new Map<
    string,
    {
      event: EventData;
      work: ((pending: readonly EventData[]) => void)[];
    }
  >();
  const captureSend = (event: EventData) => {
    const work: ((pending: readonly EventData[]) => void)[] = [];
    for (const listener of sendListeners) {
      try {
        const run = listener(event, lifetime.signal);
        if (run) work.push(run);
      } catch {
        /* Independent observer. */
      }
    }
    if (work.length) deliveryWork.set(event.id, { event, work });
  };
  const delivered = (event: RelayEvent) => {
    const work = deliveryWork.get(event.id)?.work;
    const pending = [...deliveryWork.values()].map((item) => item.event);
    deliveryWork.delete(event.id);
    for (const run of work ?? []) {
      // Execution/UI observers must never change message delivery evidence.
      try {
        run(pending);
      } catch {
        /* Observer owns its error presentation. */
      }
    }
  };
  const inflight = () =>
    [...attempts.values()].filter(
      (attempt) => attempt.controller && !attempt.held,
    ).length;
  /** Attempts whose hold ended, waiting for a free slot. */
  const slotWaiters = new Set<() => void>();
  function nextSlot() {
    return new Promise<void>((resolve) => slotWaiters.add(resolve));
  }
  /** Waiting sends that found every slot taken. */
  const waitingTurns = new Set<() => void>();
  function waitingTurn() {
    return new Promise<void>((resolve) => waitingTurns.add(resolve));
  }
  /** Offers free slots to released holds before queued deliveries; each
   * released hold pumps again when it ends. Waiting sends come last, so they
   * never take a slot a queued delivery could use. */
  function pumpDeliveries() {
    if (closed) return;
    if (slotWaiters.size) {
      for (const resolve of [...slotWaiters]) {
        slotWaiters.delete(resolve);
        resolve();
      }
      return;
    }
    for (const queued of snapshot)
      if (queued.delivery === "sending") void deliver(queued.event.id);
    for (const resolve of [...waitingTurns]) {
      waitingTurns.delete(resolve);
      resolve();
    }
  }
  let closed = false;
  let confirmedInvalidated = false;
  let confirmedKeep: ((event: EventData) => boolean) | undefined;
  let storageError: string | undefined;
  let hydrated = false;
  let durable = Promise.resolve();
  const ownership = new Map<string, Promise<void>>();
  function locked<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (storage.lock) return storage.lock(id, run);
    // Memory/single-window stores still serialize publication with dismissal.
    const work = (ownership.get(id) ?? Promise.resolve()).then(run);
    const tail = work.then(
      () => {},
      () => {},
    );
    ownership.set(id, tail);
    void tail.then(() => {
      if (ownership.get(id) === tail) ownership.delete(id);
    });
    return work;
  }
  const notify = () => {
    visible = freezeArray([
      ...completed.entries().map(([, item]) => item),
      ...snapshot,
    ]);
    for (const listener of localListeners) notifyListener(listener);
    for (const listener of listeners) notifyListener(listener);
  };
  /** Remove an entry whose removal is durable. */
  const drop = (id: string) => {
    const dismissed = snapshot.find((item) => item.event.id === id);
    deliveryWork.delete(id);
    completed.delete(id);
    snapshot = freezeArray(snapshot.filter((item) => item.event.id !== id));
    notify();
    if (dismissed)
      for (const listener of dismissListeners)
        notifyListener(() => listener(dismissed));
  };
  /** Retires unresolved entries the relay now refuses as too old (15
   * minutes), that are not sending, hold no caller's draft and carry no text
   * only this device has: accepted by the relay, a reaction, or empty. It
   * uses the guarded save a replacement uses, so none another window has
   * since taken for recovery is lost. A retry could only confirm them, and
   * removing one never undoes its send. False when there are none. */
  let clearing: Promise<void> | undefined;
  /** Pending rows on disk that this window does not hold, such as other
   * windows' sends, as of the last read at the limit. A restart loads them
   * all, so they count toward the limit. */
  let elsewhere = 0;
  const countElsewhere = (items: readonly OutgoingEvent[]) => {
    elsewhere = items.filter(
      (item) => pendingRecord(item) && !find(item.event.id),
    ).length;
  };
  const clearExpired = () => {
    void Promise.resolve(storage.load({ readOnly: true })).then(
      countElsewhere,
      () => {},
    );
    if (clearing) return true;
    const cutoff = Math.floor(Date.now() / 1000) - 15 * 60;
    const expired = new Set(
      snapshot
        .filter(
          ({ event, delivery, recovery }) =>
            (delivery === "failed" ||
              delivery === "unknown" ||
              delivery === "accepted") &&
            (delivery === "accepted" || event.kind === 7 || !event.content) &&
            !recovery &&
            event.created_at < cutoff &&
            !attempts.has(event.id) &&
            !dismissing.has(event.id) &&
            !swaps.has(event.id),
        )
        .map(({ event }) => event.id),
    );
    if (!expired.size) return false;
    clearing = persist("expired", undefined, undefined, expired)
      .catch(async () => {
        // Storage refuses to retire a row another window has taken for
        // recovery. Leave it to that window, so no save here overwrites it.
        const items = await storage.load({ readOnly: true });
        for (const item of items)
          if (item.recovery && expired.has(item.event.id)) {
            storage.forget?.(item.event.id);
            restoredReceipts.delete(item.event.id);
            drop(item.event.id);
          }
        // Rows dropped here or by another window's clear free no place
        // while that window's sends still fill the journal.
        countElsewhere(items);
      })
      .catch(() => {})
      .finally(() => {
        clearing = undefined;
      });
    return true;
  };
  /** Drop entries another window already removed, so a retry stops naming them. */
  const forgetRemoved = async (ids: ReadonlySet<string>) => {
    const present = new Set(
      (await storage.load({ readOnly: true })).map((item) => item.event.id),
    );
    for (const id of ids)
      if (find(id) && !present.has(id)) {
        storage.forget?.(id);
        restoredReceipts.delete(id);
        drop(id);
      }
  };
  const persist = (
    id: string,
    action?: "acknowledge" | "dismiss" | "recover",
    addition?: OutgoingEvent,
    retired?: ReadonlySet<string>,
  ) => {
    const queued = profiling.start("outbox.queue", id);
    const work = durable
      .catch(() => {})
      .then(() => ready)
      .then(() => {
        if (storageError) {
          queued("error");
          throw new Error(storageError);
        }
        queued();
        for (const old of retired ?? [])
          if (attempts.has(old)) throw new Error(EARLIER_SAVE_SENDING);
        // Hydration may have added restored intent while this commit waited.
        // Commit current state so no intermediate transaction erases that intent.
        const records = [
          ...(action === "dismiss"
            ? visible.filter((item) => item.event.id !== id)
            : action === "acknowledge"
              ? visible.map((item) =>
                  item.event.id === id
                    ? {
                        ...item,
                        recovery: undefined,
                        acknowledged: true as const,
                      }
                    : item,
                )
              : visible),
          ...(addition ? [addition] : []),
        ].filter(({ event }) => !retired?.has(event.id));
        return profiling.measureAsync("outbox.persist", id, async () => {
          try {
            if (action === "recover")
              await storage.save(records, { force: id });
            else if (retired?.size)
              await storage.save(records, { retired: [...retired] });
            else await storage.save(records);
          } catch (error) {
            if (retired?.size) await forgetRemoved(retired).catch(() => {});
            throw error;
          }
          // The replacement joins visible intent only with durable retirement.
          // Other queued saves must never observe two unresolved recovery keys.
          if (addition) snapshot = freezeArray([...snapshot, addition]);
          // Commit removal inside the serialized write, before a later save
          // can capture state. Failed storage never exposes a temporary absence.
          if (action === "dismiss") drop(id);
          for (const old of retired ?? []) {
            drop(old);
            admissionGates.delete(old);
            sendHolds.delete(old);
          }
          // Release recovery only after its removal is durable, before the next
          // queued save can run. Preserve delivery evidence received during I/O.
          if (action === "acknowledge") {
            const current = visible.find((item) => item.event.id === id);
            if (current) {
              const cleared = {
                ...current,
                recovery: undefined,
                acknowledged: true as const,
              };
              if (
                (current.delivery === "seen" || current.event.kind === 9000) &&
                !attempts.has(id)
              ) {
                completed.set(id, cleared);
                snapshot = freezeArray(
                  snapshot.filter((item) => item.event.id !== id),
                );
                notify();
              } else replace(cleared);
            }
          }
        });
      });
    durable = work;
    return work;
  };
  const find = (id: string) => snapshot.find((item) => item.event.id === id);
  function replace(item: OutgoingEvent) {
    snapshot = freezeArray(
      snapshot.map((old) =>
        old.event.id === item.event.id ? Object.freeze(item) : old,
      ),
    );
    notify();
  }
  function saveStatus(item: OutgoingEvent) {
    replace(item);
    void persist(item.event.id).catch(() => {
      /* Durable intent restores as unknown. */
    });
  }
  function validateSaved(loaded: readonly OutgoingEvent[]) {
    if (
      !Array.isArray(loaded) ||
      loaded.length > MAX_PENDING + MAX_CONFIRMED ||
      byteSize(loaded) > SAVED_BYTES
    )
      throw new Error("Saved outbox exceeds its budget");
  }
  function decode(item: OutgoingEvent): OutgoingEvent {
    const signed = item.signed
      ? eventDto(JSON.parse(JSON.stringify(item.signed)))
      : undefined;
    // Trust the verified copy, in the stored row's own shape, so restoring
    // never changes a row's size.
    const event = signed
      ? item.event && "sig" in item.event
        ? signed
        : unsigned(signed)
      : item.event;
    if (!event || event.pubkey !== viewer || getEventHash(event) !== event.id)
      throw new Error("Saved outbox event is invalid");
    const groups = mentionedGroups(item.groups);
    return Object.freeze({
      event: Object.freeze({
        ...event,
        tags: freezeArray(
          event.tags.map((tag: string[]) => freezeArray([...tag])),
        ) as unknown as string[][],
      }),
      ...(signed ? { signed } : {}),
      ...(item.recovery ? { recovery: recoveryValue(item.recovery) } : {}),
      ...(item.acknowledged === true ? { acknowledged: true as const } : {}),
      ...(item.guarded ? { guarded: true } : {}),
      ...(item.held ? { held: true as const } : {}),
      ...(item.waits ? { waits: true as const } : {}),
      ...(item.missingFolderFallback !== undefined
        ? {
            missingFolderFallback: missingFolderFallback(
              item.missingFolderFallback,
            ),
          }
        : {}),
      // Malformed groups are dropped: their message then can't publish.
      ...(groups?.length ? { groups } : {}),
      delivery:
        item.delivery === "seen" && signed
          ? "seen"
          : item.delivery === "failed"
            ? "failed"
            : "unknown",
      ...(item.error ? { error: clip(item.error) } : {}),
      // A refusal survives a restart: a retry is what clears it.
      ...(item.delivery === "failed" && item.refused === true
        ? { refused: true as const }
        : {}),
    });
  }
  function retireFulfilled(id: string) {
    deliveryWork.delete(id);
    snapshot = freezeArray(snapshot.filter((item) => item.event.id !== id));
    notify();
    void persist(id).catch(() => {});
  }
  function restore(restored: readonly OutgoingEvent[]) {
    const pending = restored.filter(pendingRecord);
    // Queued behind hydration; the save drops the retired records from disk.
    if (restored.some(storedAsExistingReaction))
      void persist("existing-reactions").catch(() => {});
    if (pending.length > MAX_PENDING)
      throw new Error("Saved pending outbox exceeds its budget");
    for (const item of restored)
      if (
        ((item.event.kind === 9000 && item.acknowledged) ||
          item.delivery === "seen") &&
        !item.recovery &&
        (!confirmedInvalidated ||
          (item.event.kind === 9007 && confirmedKeep?.(item.event)))
      )
        completed.set(item.event.id, item);
    for (const item of pending) restoredReceipts.add(item.event.id);
    snapshot = freezeArray([...pending, ...snapshot]);
    notify();
  }
  const loadedTiming = profiling.start("outbox.load", "journal");
  let ready: Promise<void>;
  try {
    const loaded = storage.load();
    if (loaded instanceof Promise)
      ready = loaded.then(async (records) => {
        validateSaved(records);
        const decoded: OutgoingEvent[] = [];
        for (let offset = 0; offset < records.length; offset += 12) {
          decoded.push(...records.slice(offset, offset + 12).map(decode));
          if (offset + 12 < records.length) await yieldToHost();
        }
        restore(decoded);
      });
    else {
      validateSaved(loaded);
      restore(loaded.map(decode));
      ready = Promise.resolve();
    }
  } catch (error) {
    ready = Promise.reject(error);
  }
  ready = ready.then(
    () => {
      hydrated = true;
      loadedTiming();
    },
    (error) => {
      loadedTiming("error");
      storageError = `Could not load the outbox: ${String(error)}`;
    },
  );

  function expire(id: string) {
    const attempt = attempts.get(id);
    if (!attempt) return;
    const error = new Error("Delivery timed out; check or retry this message");
    if (attempt.controller) attempt.controller.abort(error);
    else {
      clearTimeout(attempt.timer);
      attempts.delete(id);
      const item = find(id);
      if (!closed && item) {
        if (awaitsReceipt(item.event)) onReceipt(item.event, undefined);
        saveStatus({
          ...item,
          delivery: failedDelivery(attempt),
          error: error.message,
        });
      }
    }
  }
  function failedDelivery(attempt: Attempt): Delivery {
    return attempt.previousDelivery === "unknown" ||
      attempt.previousDelivery === "accepted" ||
      attempt.previousDelivery === "seen"
      ? attempt.previousDelivery
      : "failed";
  }
  function schedule(
    id: string,
    intent?: Promise<void>,
    previousDelivery: Delivery = "failed",
  ) {
    if (closed || attempts.has(id)) return;
    attempts.set(id, {
      expiresAt: Date.now() + timeoutMs,
      previousDelivery,
      timer: setTimeout(() => expire(id), timeoutMs),
      ...(intent ? { intent } : {}),
    });
    void deliver(id);
  }
  async function deliver(id: string) {
    const attempt = attempts.get(id);
    const record = find(id);
    // The relay refuses an event older than this. A waiting send's whole wait
    // ends there; past it, a retry is an ordinary send, which the desktop
    // host settles by reading the event back.
    const tooOld = () =>
      !!record &&
      record.event.created_at < Math.floor(Date.now() / 1000) - 15 * 60;
    const waits = !!record?.waits && !tooOld();
    // A waiting send starts without a slot and takes one to publish.
    if (closed || !attempt || attempt.controller || (!waits && inflight() >= 3))
      return;
    if (!find(id)) return;
    if (Date.now() >= attempt.expiresAt) {
      expire(id);
      return;
    }
    const controller = new AbortController();
    attempt.controller = controller;
    const signal = controller.signal;
    let publishing = false;
    const startDeadline = () => {
      attempt.expiresAt = Date.now() + timeoutMs;
      attempt.timer = setTimeout(() => expire(id), timeoutMs);
    };
    const wait = () => {
      attempt.waiting = true;
      attempt.held = true;
      clearTimeout(attempt.timer);
    };
    /** Nothing sent this event before, so it cannot have landed. Otherwise
     * an earlier attempt may have, and the entry stays unconfirmed. */
    const outlived = () =>
      attempt.previousDelivery === "failed"
        ? new PublishRejected(OLD_EVENT_NOT_FOUND)
        : new Error(WAITED_TOO_LONG);
    let ageLimit: ReturnType<typeof setTimeout> | undefined;
    if (waits) {
      wait();
      // Ends every wait below, an unanswered read included.
      ageLimit = setTimeout(
        () => controller.abort(outlived()),
        (record.event.created_at + 15 * 60 + 1) * 1000 - Date.now(),
      );
    }
    const total = profiling.start("send.delivery", id);
    const aborted = new Promise<never>((_, reject) =>
      signal.addEventListener(
        "abort",
        () => reject(signal.reason ?? abortError()),
        { once: true },
      ),
    );
    try {
      await Promise.race([
        attempt.intent ??
          ready.then(() => {
            if (storageError) throw new Error(storageError);
            return persist(id);
          }),
        aborted,
      ]);
      if (storageError) throw new Error(storageError);
      const initial = find(id);
      if (!initial || closed || signal.aborted) return;
      checkAdmission(id);
      if (initial.missingFolderFallback) {
        if (!folderFallback?.available())
          throw new Error("The agent's local folder fallback is unavailable");
        await Promise.race([
          folderFallback.admit(initial.event, initial.missingFolderFallback)(),
          aborted,
        ]);
        signal.throwIfAborted();
        checkAdmission(id);
      }
      if (record?.waits && !waits && attempt.previousDelivery === "failed")
        throw new PublishRejected(OLD_EVENT_NOT_FOUND);
      /** Runs a step up to publisher entry. A waiting send repeats it, after
       * a pause, each time its check has no answer yet. */
      const answered = async <T>(step: () => Promise<T>) => {
        for (let repeats = 0; ; repeats++) {
          try {
            return await step();
          } catch (error) {
            if (!waits || publishing || !(error instanceof PublishDeferred))
              throw error;
            if (!attempt.held) {
              wait();
              pumpDeliveries();
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, waitingPause(repeats));
              }),
              aborted,
            ]).finally(() => clearTimeout(timer));
            if (closed || !find(id)) throw abortError();
            checkAdmission(id);
          }
        }
      };
      const signedResult =
        initial.signed ??
        (await answered(() =>
          profiling.measureAsync("send.sign", id, () =>
            Promise.race([writer.sign(initial.event, signal), aborted]),
          ),
        ));
      const signed = profiling.measure("send.verify", id, () =>
        eventDto(signedResult),
      );
      if (closed || signal.aborted) throw abortError();
      if (signed.id !== id || signed.pubkey !== viewer)
        throw new Error("Signer changed the outgoing event");
      const current = find(id);
      if (!current) return; // A verified echo already completed delivery.
      replace({ ...current, signed });
      await Promise.race([persist(id), aborted]);
      if (closed || signal.aborted || !find(id)) return;
      const callerHold = sendHolds.get(id);
      if (callerHold) {
        // Spends this attempt's deadline, and ends before `holdPublish` can
        // hand a starting chat's message to local agents.
        attempt.held = true;
        pumpDeliveries();
        await Promise.race([callerHold(id), aborted]);
        if (closed || signal.aborted || !find(id)) return;
      }
      const hold = holdPublish?.(signed, waits);
      if (hold) {
        if (!attempt.held) {
          attempt.held = true;
          pumpDeliveries();
        }
        clearTimeout(attempt.timer);
        await Promise.race([hold, aborted]);
        if (!waits) startDeadline();
      }
      if (attempt.held && !waits) {
        while (inflight() >= 3) await Promise.race([nextSlot(), aborted]);
        delete attempt.held;
        if (closed || signal.aborted || !find(id)) return;
      }
      const prepare = () =>
        preparePublish
          ? profiling.measureAsync("send.prepare", id, () =>
              Promise.race([
                preparePublish(signed, signal, waits, record?.groups),
                aborted,
              ]),
            )
          : undefined;
      const receipt = await answered(async () => {
        let check: Awaited<ReturnType<typeof prepare>>;
        for (;;) {
          while (waits && inflight() >= 3)
            await Promise.race([waitingTurn(), aborted]);
          check = await prepare();
          // A waiting send asks without a slot and takes one only if it is
          // free the moment the answer arrives, so the answer is never stale
          // and an idle wait never holds a slot.
          if (!waits || inflight() < 3) break;
        }
        if (waits) delete attempt.held;
        // Preparation cannot make delivery uncertain. Only entering the actual
        // transport publisher crosses that boundary, including for signed retries.
        if (closed || !find(id)) throw abortError();
        signal.throwIfAborted();
        const publish = () =>
          profiling.measureAsync("send.publish", id, () => {
            check?.();
            checkAdmission(id);
            if (waits) {
              // The limit can pass while the last answer or the lock arrives.
              if (tooOld()) throw outlived();
              clearTimeout(ageLimit);
              delete attempt.waiting;
              startDeadline();
            }
            publishing = true;
            return Promise.race([writer.publish(signed, signal), aborted]);
          });
        return storage.lock && (waits || RETIRABLE_KINDS.has(signed.kind))
          ? storage.lock(id, async () => {
              // Another window may have replaced this save, or removed this
              // waiting send, before it took the lock.
              await forgetRemoved(new Set([id]));
              if (closed || !find(id)) throw abortError();
              signal.throwIfAborted();
              return publish();
            })
          : publish();
      });
      if (closed || signal.aborted) return;
      if (awaitsReceipt(signed))
        onReceipt(signed, typeof receipt === "string" ? receipt : undefined);
      const latest = find(id);
      if (latest)
        saveStatus({
          ...latest,
          // NIP-PM commands are never echoed: the relay's acceptance is their
          // outcome, and its signed pin list reports the result.
          delivery:
            latest.delivery === "seen" ||
            attempt.previousDelivery === "seen" ||
            signed.kind === 40010 ||
            signed.kind === 40011
              ? "seen"
              : "accepted",
          error: undefined,
        });
      delivered(signed);
      onAccepted(signed, true);
    } catch (error) {
      const latest = find(id);
      // A verified observation ends the attempt even if its HTTP ACK never arrives.
      total(!closed && !latest ? "ok" : "error");
      if (closed) return;
      if (
        latest &&
        !latest.recovery &&
        refusedAsExistingReaction(latest.event, error)
      ) {
        retireFulfilled(id);
        return;
      }
      const delivery: Delivery | undefined =
        latest &&
        (latest.delivery === "seen" || attempt.previousDelivery === "seen"
          ? "seen"
          : attempt.previousDelivery === "accepted"
            ? "accepted"
            : publishing && !(error instanceof PublishRejected)
              ? "unknown"
              : failedDelivery(attempt));
      // Only a failed attempt was refused; an echoed command stays unknown.
      if (latest && awaitsReceipt(latest.event))
        onReceipt(
          latest.signed ?? latest.event,
          undefined,
          delivery === "failed" ? relayRefusal(error) : undefined,
        );
      const message = error instanceof Error ? error.message : String(error);
      if (latest && delivery)
        saveStatus({
          ...latest,
          delivery,
          refused:
            delivery === "failed" &&
            error instanceof PublishRejected &&
            !(error instanceof PublishNotSent)
              ? true
              : undefined,
          error: clip(
            awaitsReceipt(latest.event)
              ? publishing && !(error instanceof PublishRejected)
                ? "Workflow delivery could not be confirmed; inspect recent activity before submitting another command."
                : "Workflow command rejected; retain the draft and refresh the saved configuration."
              : `${
                  (
                    attempt.previousDelivery === "unknown" ||
                      attempt.previousDelivery === "accepted"
                  ) &&
                  !(
                    message.startsWith("rate-limited:") &&
                    migrationSource(latest.event.tags)
                  )
                    ? error instanceof PublishRejected
                      ? "Retry blocked: "
                      : "Retry failed: "
                    : ""
                }${message}`,
          ),
        });
      if (publishing && latest?.signed && !(error instanceof PublishRejected))
        onAccepted(latest.signed, delivery !== "unknown");
    } finally {
      // Keep a failed invitation fenced for an explicit retry in this session.
      if (
        !find(id) ||
        find(id)?.delivery === "accepted" ||
        find(id)?.delivery === "seen"
      ) {
        admissionGates.delete(id);
        sendHolds.delete(id);
      }
      total();
      clearTimeout(attempt.timer);
      clearTimeout(ageLimit);
      if (attempts.get(id) === attempt) attempts.delete(id);
      const observed = find(id);
      if (
        !closed &&
        observed &&
        ((observed.event.kind === 9000 && observed.acknowledged) ||
          observed.delivery === "seen") &&
        !observed.recovery
      ) {
        completed.set(id, observed);
        snapshot = freezeArray(snapshot.filter((item) => item.event.id !== id));
        notify();
        void persist(id).catch(() => {});
      }
      pumpDeliveries();
    }
  }
  const subscribe = (set: Set<() => void>, listener: () => void) => {
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };
  /** Persist replacement intent and retire its verified predecessor in one save. */
  function enqueue(
    { supersedes, groups: chosen, ...input }: OutboxInput,
    recovery?: OutboxRecovery,
    active?: () => boolean,
    {
      replacing,
      hold,
      waits,
      retiring = [],
      fallback,
    }: {
      replacing?: string;
      hold?: (id: string) => Promise<void>;
      waits?: true;
      retiring?: readonly string[];
      fallback?: MissingFolderFallback;
    } = {},
  ) {
    const retired = new Set(retiring);
    for (const id of retired) {
      const item = find(id);
      if (
        !item ||
        swaps.has(id) ||
        attempts.has(id) ||
        dismissing.has(id) ||
        item.recovery ||
        (item.delivery !== "failed" && item.delivery !== "unknown")
      )
        throw new Error(EARLIER_SAVE_SENDING);
    }
    const kept = [
      ...snapshot.filter((item) => !retired.has(item.event.id)),
      ...new Set(swaps.values()),
    ];
    if (active && !active())
      throw new DOMException("Channel addition cancelled", "AbortError");
    if (closed) throw abortError();
    if (storageError) throw new Error(storageError);
    const savedRecovery = recoveryValue(recovery);
    const groups = chosen === undefined ? undefined : mentionedGroups(chosen);
    if (chosen !== undefined && !groups)
      throw new Error("This message has an invalid group mention.");
    if (
      savedRecovery &&
      (!hydrated ||
        snapshot.some(
          (item) =>
            item.event.id !== replacing &&
            item.recovery?.key === savedRecovery.key,
        ))
    )
      throw new Error("Recover the earlier message before sending another");
    if (
      !Number.isInteger(input.kind) ||
      input.kind < 0 ||
      input.kind > 65535 ||
      !outbox.supports(input.kind)
    )
      throw new Error("This relay connection cannot publish that event kind");
    const catalog = isCatalogKind(input.kind);
    if (
      (input.kind === 9 && !input.content.trim()) ||
      // NIP-AP admits larger public definitions than ordinary input.
      (catalog
        ? bytes(input.content) > MAX_CONTENT_BYTES ||
          byteSize(input) > MAX_EVENT_BYTES
        : // A live Canvas carries up to its own content limit.
          input.kind === 40100
          ? bytes(input.content) > LIVE_CANVAS_BYTES ||
            byteSize(input) > CANVAS_MAX_EVENT_BYTES
          : byteSize(input) > OUTBOX_INPUT_MAX_BYTES)
    )
      throw new Error("Message is empty or too large");
    if (kept.length + elsewhere >= MAX_PENDING)
      throw new Error(
        clearExpired()
          ? "Clearing sends too old to retry. Try again in a moment."
          : "Too many outstanding operations; resolve a pending operation",
      );
    // Rendered messages carry send order within their second; the optimistic
    // row and the signed event share this exact ms and created_at.
    const channelId = channelRowKind(input.kind)
      ? input.tags.find(([name]) => name === "h")?.[1]
      : undefined;
    const ms = channelId ? clock.next(channelId) : Date.now();
    let createdAt = Math.floor(ms / 1000);
    if (input.kind === 40003) {
      if (!hydrated)
        throw new Error("Message history is still loading. Try again.");
      const target = input.tags.find(([name]) => name === "e")?.[1];
      const channel = input.tags.find(([name]) => name === "h")?.[1];
      // Edits use second precision on every client. Follow the newest edit
      // the caller observed, then preserve retained local submission order
      // without changing the protocol's event-ID tie-break.
      if (supersedes !== undefined)
        createdAt = Math.max(createdAt, supersedes + 1);
      for (const { event } of visible) {
        if (
          target &&
          channel &&
          event.kind === 40003 &&
          event.pubkey === viewer &&
          event.tags.some(([name, id]) => name === "e" && id === target) &&
          event.tags.some(([name, id]) => name === "h" && id === channel)
        )
          createdAt = Math.max(createdAt, event.created_at + 1);
      }
      // Stay well inside the signer's 15-minute clock-skew allowance.
      if (createdAt > Math.floor(ms / 1000) + 60)
        throw new Error(
          "Edits are arriving too quickly or your clock changed. Wait a moment and try again.",
        );
    }
    if (catalog) {
      // NIP-AP: max(now, head + 1) over the observed relay head and this
      // device's retained writes, so a replacement can never lose or tie.
      if (supersedes !== undefined)
        createdAt = Math.max(createdAt, supersedes + 1);
      const d = input.tags.find(([name]) => name === "d")?.[1];
      for (const { event } of visible)
        if (
          event.kind === input.kind &&
          event.pubkey === viewer &&
          event.tags.some(([name, value]) => name === "d" && value === d)
        )
          createdAt = Math.max(createdAt, event.created_at + 1);
      if (createdAt > Math.floor(ms / 1000) + 60)
        throw new Error(
          "Sharing is changing too quickly or your clock changed. Wait a moment and try again.",
        );
    }
    // NIP-AR allows only envelope and verified auth tags on a delete.
    const artifactDelete =
      input.kind === ARTIFACT_REVISION_KIND &&
      input.tags.some(([name, value]) => name === "op" && value === "delete");
    const template = {
      ...input,
      pubkey: viewer,
      created_at: createdAt,
      tags: [
        ...input.tags.map((tag) => [...tag]),
        ...(artifactDelete ? [] : [["client-id", crypto.randomUUID()]]),
        ...(channelId ? [["ms", String(ms % 1000)]] : []),
      ],
    };
    const id = getEventHash(template);
    if (artifactDelete && kept.some((item) => item.event.id === id))
      throw new Error("This artifact deletion is already in the outbox");
    const event = Object.freeze({
      ...template,
      tags: freezeArray(
        template.tags.map((tag) => freezeArray(tag)),
      ) as unknown as string[][],
      id,
    });
    if (fallback) {
      if (!addressesFallbackAgent(event, fallback))
        throw new Error(
          "The message does not address the folder fallback target",
        );
      folderFallback?.admit(event, fallback);
    }
    const operation = Object.freeze({
      event,
      delivery: "sending" as const,
      ...(savedRecovery ? { recovery: savedRecovery } : {}),
      ...(active ? { guarded: true } : {}),
      ...(hold ? { held: true as const } : {}),
      ...(waits ? { waits } : {}),
      ...(fallback ? { missingFolderFallback: fallback } : {}),
      ...(groups?.length ? { groups } : {}),
    });
    admit([...kept, operation], event.kind);
    if (active) admissionGates.set(event.id, active);
    if (hold) sendHolds.set(event.id, hold);
    captureSend(event);
    // A replacement joins the snapshot only in the write that retires its
    // predecessors, so no save ever holds both.
    const deferred = !!replacing || retired.size > 0;
    for (const id of retired) swaps.set(id, operation);
    if (!deferred)
      profiling.measure("send.local", event.id, () => {
        snapshot = freezeArray([...snapshot, operation]);
        notify();
      });
    const intent = ready.then(() => {
      if (storageError) throw new Error(storageError);
      return persist(
        replacing ?? event.id,
        replacing ? "acknowledge" : undefined,
        deferred ? operation : undefined,
        retired,
      );
    });
    void intent.catch(() => {
      if (deferred) deliveryWork.delete(event.id);
    });
    // Committed into the snapshot, or failed and released.
    const release = () => {
      for (const id of retired) swaps.delete(id);
    };
    void intent.then(release, release);
    if (deferred)
      void intent.then(
        () => schedule(event.id),
        () => {},
      );
    else schedule(event.id, intent);
    return { id: event.id, persisted: intent };
  }
  async function withRecovery(
    id: string,
    recovery: OutboxRecovery,
    run: () => Promise<unknown>,
    dismissAbsent = false,
  ): Promise<void> {
    await outbox.ready();
    await durable.catch(() => {});
    await locked(id, async () => {
      const shared = (await storage.load({ readOnly: true })).find(
        (item) => item.event.id === id,
      );
      if (closed) throw abortError();
      if (
        shared?.recovery?.key !== recovery.key ||
        shared.recovery.value !== recovery.value
      ) {
        // This includes fresh local receipts: they cannot reclaim a durable
        // dismissal through a later unrelated journal save.
        storage.forget?.(id);
        restoredReceipts.delete(id);
        completed.delete(id);
        snapshot = freezeArray(snapshot.filter((item) => item.event.id !== id));
        notify();
        // Only dismissal is idempotent. Missing ownership must still fence
        // dependent publication and successful recovery completion.
        if (!shared && dismissAbsent) return;
        throw new Error(
          "This operation was removed or changed in another window. Retry the message to continue.",
        );
      }
      await run();
    });
  }
  const outbox: Outbox = Object.freeze({
    get turnFolderFallback() {
      return folderFallback?.available() ? (true as const) : undefined;
    },
    snapshot: () => finalSnapshot ?? snapshot,
    subscribe: (listener: () => void) => subscribe(listeners, listener),
    observeSend: (listener: SendObserver) => {
      sendListeners.add(listener);
      return () => {
        sendListeners.delete(listener);
      };
    },
    supports: (kind: number) =>
      !closed && (!writer.kinds || writer.kinds.includes(kind)),
    async ready() {
      await ready;
      if (closed) throw abortError();
      if (storageError) throw new Error(storageError);
    },
    async recovery(key: string) {
      await outbox.ready();
      const shared = (await storage.load({ readOnly: true })).find(
        (item) => item.recovery?.key === key,
      );
      const local = snapshot.find((item) => item.recovery?.key === key);
      // A local send/retry can still own intent whose save failed or is pending.
      if (local && !restoredReceipts.has(local.event.id)) return local;
      if (local && local.event.id !== shared?.event.id) {
        restoredReceipts.delete(local.event.id);
        storage.forget?.(local.event.id);
        snapshot = freezeArray(snapshot.filter((item) => item !== local));
        notify();
      }
      return shared;
    },
    async withRecoveryJournal<T>(
      key: string,
      run: (journal: RecoveryJournal) => Promise<T>,
    ) {
      await outbox.ready();
      return locked(`recovery:${key}`, async () => {
        const previous = durable;
        await previous.catch(() => {});
        const flush = async () => {
          if (durable !== previous) await durable;
        };
        try {
          return await run({
            async read() {
              const records = await storage.load({ readOnly: true });
              validateSaved(records);
              return records;
            },
            adopt(item) {
              const id = item.event.id;
              const existing = find(id);
              if (
                existing &&
                (attempts.has(id) || existing.delivery === "seen")
              )
                return;
              const decoded = decode(item);
              const restored =
                item.delivery === "accepted" && decoded.signed
                  ? Object.freeze({ ...decoded, delivery: "accepted" as const })
                  : decoded;
              const next = [
                ...snapshot.filter((row) => row.event.id !== id),
                restored,
              ];
              admit(next, item.event.kind);
              restoredReceipts.add(id);
              snapshot = freezeArray(next);
              notify();
            },
            flush,
          });
        } finally {
          await flush();
        }
      });
    },
    withRecovery,
    async finishRecovery(id: string, recovery: OutboxRecovery) {
      await withRecovery(id, recovery, () => persist(id, "dismiss"));
      admissionGates.delete(id);
      sendHolds.delete(id);
    },
    async recover(id: string, recovery: OutboxRecovery, consume?: () => void) {
      const adopt = async () => {
        await outbox.ready();
        const saved = recoveryValue(recovery);
        if (!saved) throw new Error("Invalid outbox recovery state");
        const shared = (await storage.load({ readOnly: true })).find(
          (entry) => entry.event.id === id,
        );
        if (closed) throw abortError();
        let item = visible.find((entry) => entry.event.id === id);
        if (!item || dismissing.has(id))
          throw new Error(
            "The original operation is unavailable. Refresh before retrying.",
          );
        if (!shared && restoredReceipts.has(id))
          throw new Error(
            "The original operation was removed in another window. Try Send again.",
          );
        if (
          shared?.recovery?.key === saved.key &&
          shared.recovery.value === saved.value
        ) {
          // The receipt already owns this source durably. Do not overwrite
          // delivery progress made by another window after our read.
          consume?.();
          return;
        }
        if (item.acknowledged || shared?.acknowledged) {
          consume?.();
          return;
        }
        // Shared ownership still applies when this window verifies an echo
        // after the journal read starts. That echo remains delivery evidence.
        if (shared && restoredReceipts.has(id))
          item =
            item.delivery === "seen" && item.signed
              ? { ...shared, signed: item.signed, delivery: "seen" }
              : shared;
        if (
          (item.recovery &&
            (item.recovery.key !== saved.key ||
              item.recovery.value !== saved.value)) ||
          snapshot.some(
            (entry) =>
              entry.event.id !== id && entry.recovery?.key === saved.key,
          )
        )
          throw new Error("Recover the earlier message before sending another");
        if (!find(id) && snapshot.length >= MAX_PENDING)
          throw new Error(
            "Too many outstanding operations; resolve a pending operation",
          );
        // Protect immediately against dismissal/echo eviction. On save failure keep
        // that protection; a later recovery attempt must persist it again before use.
        if (!item.recovery) restoredReceipts.delete(id);
        const retained = Object.freeze({ ...item, recovery: saved });
        admit(
          [...snapshot.filter((entry) => entry.event.id !== id), retained],
          item.event.kind,
        );
        completed.delete(id);
        snapshot = freezeArray([
          ...snapshot.filter((entry) => entry.event.id !== id),
          retained,
        ]);
        notify();
        // Adoption must write the receipt even if this window cached the same
        // record before another window removed it.
        await persist(id, shared ? undefined : "recover");
        consume?.();
      };
      return storage.lock ? storage.lock(id, adopt) : adopt();
    },
    async acknowledge(
      id: string,
      verifyRetirement?: (event: EventData) => Promise<"recorded" | undefined>,
      replacement?: Replacement,
    ) {
      await outbox.ready();
      const item = visible.find((item) => item.event.id === id);
      if (!item?.recovery) return;
      if (verifyRetirement) {
        const eligible = (recorded = false) => {
          const current = find(id);
          return (
            !closed &&
            !attempts.has(id) &&
            current?.event.kind === 9000 &&
            current.recovery?.key.startsWith("member-add:") &&
            (current.delivery === "unknown" ||
              current.delivery === "failed" ||
              (recorded && current.delivery === "seen")) &&
            current.event.content === "" &&
            current.event.tags.every(
              (tag) =>
                tag.length === 2 &&
                ["h", "p", "client-id", "ms"].includes(tag[0] ?? ""),
            ) &&
            current.event.tags.filter(([tag]) => tag === "h").length === 1 &&
            current.event.tags.filter(([tag]) => tag === "p").length === 1 &&
            current.event.created_at < Math.floor(Date.now() / 1000) - 15 * 60
          );
        };
        // Seen may enter verification, but only fresh recorded-command evidence
        // with caller-verified membership can retire it below.
        if (dismissing.has(id) || !eligible(true))
          throw new Error(
            "This saved invitation may still arrive. Retry after its 15-minute delivery window ends.",
          );
        // Fence every local replay until verification and retirement are durable.
        const work = Promise.resolve().then(async () => {
          const result = await verifyRetirement(item.event);
          if (!eligible(result === "recorded"))
            throw new Error(
              "The invitation changed while checking it. Refresh members and try again.",
            );
          const input = replacement?.input();
          if (input) {
            const next = enqueue(input, item.recovery, undefined, {
              replacing: id,
            });
            await next.persisted;
            replacement?.queued(next.id);
          } else await persist(id, "acknowledge");
        });
        dismissing.set(id, work);
        try {
          await work;
        } finally {
          if (dismissing.get(id) === work) dismissing.delete(id);
        }
        return;
      }
      // Member callers verify a fresh signed roster even when the receipt was lost.
      if (
        !(
          item.event.kind === 9000 &&
          item.recovery.key.startsWith("member-add:")
        ) &&
        item.delivery !== "accepted" &&
        item.delivery !== "seen"
      )
        throw new Error("Confirm delivery before completing this message");
      await persist(id, "acknowledge");
    },
    send: (
      input: OutboxInput,
      recovery?: OutboxRecovery,
      active?: () => boolean,
    ) => enqueue(input, recovery, active).id,
    sendHeld: (
      input: OutboxInput,
      hold: (id: string) => Promise<void>,
      recovery?: OutboxRecovery,
      active?: () => boolean,
    ) => enqueue(input, recovery, active, { hold }).id,
    sendWaiting: (
      input: OutboxInput,
      recovery?: OutboxRecovery,
      active?: () => boolean,
      options?: Readonly<{ missingFolderFallback: MissingFolderFallback }>,
    ) => {
      if (options === undefined)
        return enqueue(input, recovery, active, { waits: true }).id;
      if (!folderFallback?.available())
        throw new Error("The agent's local folder fallback is unavailable");
      const fallback = missingFolderFallback(options?.missingFolderFallback);
      return enqueue(input, recovery, active, { waits: true, fallback }).id;
    },
    async replace(input: OutboxInput, retired: readonly string[]) {
      const next = enqueue(input, undefined, undefined, { retiring: retired });
      await next.persisted;
      return next.id;
    },
    retry(
      id: string,
      active?: () => boolean,
      hold?: (id: string) => Promise<void>,
    ) {
      const item = find(id);
      if (item?.guarded && (active ?? admissionGates.get(id))?.() !== true)
        throw new DOMException("Channel addition cancelled", "AbortError");
      if (item?.held && !hold && !sendHolds.has(id))
        throw new Error(HELD_RETRY_REFUSED);
      // Workflow recovery is inspect/dismiss only, including restored intents.
      if (
        !closed &&
        item &&
        !(item.event.kind === 9000 && item.acknowledged) &&
        !isWorkflowOperation(item.event) &&
        !attempts.has(id) &&
        !dismissing.has(id)
      ) {
        restoredReceipts.delete(id);
        // A profile retry can reuse an older, unguarded saved invitation.
        // Promote that intent before scheduling so signing and publication honor
        // the renewed caller policy, including after the next hydration.
        if (active) admissionGates.set(id, active);
        if (hold) sendHolds.set(id, hold);
        if (item.delivery === "failed" || item.delivery === "unknown")
          captureSend(item.event);
        replace({
          ...item,
          ...(active ? { guarded: true } : {}),
          delivery: "sending",
          error: undefined,
          refused: undefined,
        });
        schedule(id, undefined, item.delivery);
      }
    },
    observeDismiss(listener: (item: OutgoingEvent) => void) {
      dismissListeners.add(listener);
      return () => {
        dismissListeners.delete(listener);
      };
    },
    dismiss(id: string, owner?: OutboxRecovery) {
      const pending = dismissing.get(id);
      if (pending) return pending;
      if (closed) return Promise.resolve();
      const attempt = attempts.get(id);
      // Nothing was sent while an attempt waits, so removal ends the wait.
      if (attempt && !attempt.waiting) return Promise.resolve();
      const item = visible.find((item) => item.event.id === id);
      if (
        item?.recovery &&
        item.delivery !== "failed" &&
        (item.recovery.key !== owner?.key ||
          item.recovery.value !== owner.value)
      )
        return Promise.reject(
          new Error(
            item.event.kind === 9000
              ? "Confirm this addition in Members before removing it"
              : "Confirm this message in New message before removing it",
          ),
        );
      // Before any await, so the attempt cannot reach the publisher while the
      // removal waits its turn.
      attempt?.controller?.abort(
        new DOMException("Removed before it was sent", "AbortError"),
      );
      const remove = () => persist(id, "dismiss");
      const work = (
        owner ? withRecovery(id, owner, remove, true) : locked(id, remove)
      )
        .then(() => {
          admissionGates.delete(id);
          sendHolds.delete(id);
        })
        .finally(() => dismissing.delete(id));
      dismissing.set(id, work);
      return work;
    },
  });
  return {
    outbox,
    local: Object.freeze({
      snapshot: () => finalVisible ?? visible,
      subscribe: (listener: () => void) => subscribe(localListeners, listener),
    }),
    ready,
    /** Fetched/confirmed evidence is disposable; pending intent is not. A revoke
     * during async hydration fences that old confirmed cache, not its writes. */
    purgeConfirmed(keep: (event: EventData) => boolean) {
      confirmedInvalidated = true;
      confirmedKeep = keep;
      const removed = completed
        .entries()
        .filter(([, item]) => !keep(item.event))
        .map(([id]) => id);
      for (const id of removed) completed.delete(id);
      if (removed.length) notify();
      // Queue behind hydration so a revoke cannot be undone by an old disk load.
      void persist("access-revoked").catch(() => {});
    },
    observe(events: readonly RelayEvent[]) {
      if (closed) return;
      const byId = new Map(events.map((event) => [event.id, event]));
      const confirmed = snapshot.flatMap((item) => {
        const event = byId.get(item.event.id);
        return event ? [event] : [];
      });
      const [first] = confirmed;
      if (!first) return;
      for (const event of confirmed) {
        delivered(event);
        if (
          (awaitsReceipt(event) && attempts.has(event.id)) ||
          find(event.id)?.recovery
        ) {
          snapshot = freezeArray(
            snapshot.map((item) =>
              item.event.id === event.id
                ? Object.freeze({
                    ...item,
                    signed: event,
                    delivery: "seen" as const,
                  })
                : item,
            ),
          );
        } else
          completed.set(
            event.id,
            Object.freeze({
              ...find(event.id),
              event,
              signed: event,
              delivery: "seen",
            }),
          );
      }
      snapshot = freezeArray(
        snapshot.filter(
          (item) =>
            !byId.has(item.event.id) ||
            (awaitsReceipt(item.event) && attempts.has(item.event.id)) ||
            !!item.recovery,
        ),
      );
      for (const event of confirmed) {
        if (awaitsReceipt(event) && attempts.has(event.id)) continue;
        const attempt = attempts.get(event.id);
        attempt?.controller?.abort();
        clearTimeout(attempt?.timer);
        attempts.delete(event.id);
      }
      notify();
      void persist(first.id).catch(() => {});
    },
    dispose() {
      if (closed) return;
      finalSnapshot = snapshot;
      finalVisible = visible;
      closed = true;
      admissionGates.clear();
      sendHolds.clear();
      lifetime.abort();
      for (const attempt of attempts.values()) {
        attempt.controller?.abort(abortError());
        clearTimeout(attempt.timer);
      }
      attempts.clear();
      listeners.clear();
      localListeners.clear();
      sendListeners.clear();
      dismissListeners.clear();
      deliveryWork.clear();
      void ready
        .then(() => durable)
        .catch(() => {})
        .finally(() => storage.close?.());
    },
  };
}
