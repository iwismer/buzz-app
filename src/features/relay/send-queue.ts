import { getEventHash } from "nostr-tools";
import { freezeArray } from "../../shared/freeze-array.ts";
import { byteSize, OUTBOX_INPUT_MAX_BYTES } from "./budget";
import { eventDto, type EventData, type RelayEvent } from "./events";
import { eventMs } from "./message-order";
import type { RelayWriter } from "./transport";
import {
  isEventId,
  revisionOf,
  RowChanged,
  type SendQueueStorage,
  targetsOf,
} from "./send-queue-storage";

/** Errors the queue reads from publishers. Defined beside the outbox, which
 * re-exports them; kept here so this module has no cycle. */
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
export const LANE_PENDING_MAX = 100;
export const QUEUE_BUDGET_BYTES = 4 * 1024 * 1024;
/** One conversation's share of the community budget. */
export const LANE_BUDGET_BYTES = QUEUE_BUDGET_BYTES / 4;
/** Expired content stays this long for a person to retry or discard it. */
export const EXPIRED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_INFLIGHT = 3;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const READ_BATCH = 100;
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
/** The pending write an edit or delete must follow, when it is queued. */

type Outcome = "seen" | "retry" | "failed";
/** Sorts a failed attempt by its NIP-01 `OK` prefix and transport result.
 * `published` is false while the attempt had not reached the relay. */
export function classify(error: unknown, published: boolean): Outcome {
  if (error instanceof PublishNotSent) return "retry";
  if (error instanceof PublishRejected) {
    const reason = error.reason ?? error.message;
    if (reason.startsWith("duplicate:")) return "seen";
    if (
      reason.startsWith("rate-limited:") ||
      reason.startsWith("auth-required:")
    )
      return "retry";
    return "failed";
  }
  // A timeout or lost connection: the event ID makes a resend safe. Local
  // refusals before publication (signing, validation) wait for a person.
  if (error instanceof DOMException && error.name === "TimeoutError")
    return "retry";
  return published ? "retry" : "failed";
}

/** Validates one saved row and rebuilds what it can derive, so a corrupt or
 * foreign row is dropped rather than trusted. */
export function decodeOp(
  viewer: string,
  value: unknown,
  now = Date.now(),
  /** False for a read of order fields only: the signed copy is left out
   * unchecked. */
  withSigned = true,
): Op | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Partial<Record<keyof Op, unknown>>;
  try {
    const signed =
      row.signed === undefined || !withSigned
        ? undefined
        : eventDto(row.signed as unknown);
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
      // A saved backoff holds in every window, but never parks a row.
      nextAttemptAt:
        Number.isFinite(row.nextAttemptAt) && (row.nextAttemptAt as number) > 0
          ? Math.min(row.nextAttemptAt as number, now + BACKOFF_MAX_MS)
          : 0,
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

export type SendQueueOptions = {
  viewer: string;
  writer: RelayWriter;
  storage: SendQueueStorage;
  timeoutMs: number;
  /** Which of `ids` the version 2 journal holds on disk; rejects while the
   * journal cannot be read. A queued copy of one is deleted on load: an
   * earlier build moved it there and the journal settles it. */
  journaled: (ids: readonly string[]) => Promise<ReadonlySet<string>>;
  /** Whether `op` must wait on unsettled content the journal held when this
   * window last read it. */
  waits?: (op: Op) => boolean;
  /** Whether the journal held unsettled `id` when this window last read it. */
  holds?: (id: string) => boolean;
  /** Reads the journal on disk: whether `op` must wait on unsettled content
   * it holds. Runs under `op`'s lock right before its dispatch. */
  blocked?: (op: Op) => Promise<boolean>;
  /** Exact reads of the viewer's own events, for the reconnect check. */
  readIds: (
    ids: readonly string[],
    signal: AbortSignal,
  ) => Promise<readonly RelayEvent[]>;
  preparePublish?: (
    event: RelayEvent,
    signal: AbortSignal,
  ) => Promise<(() => void) | undefined>;
  holdPublish?: (event: RelayEvent) => Promise<void> | undefined;
  /** A queued write landed; the queue no longer holds it. `accepted` is
   * true when the relay acknowledged it or a read found it, and false for a
   * live echo. */
  onSeen: (op: Op, event: RelayEvent, accepted: boolean) => void;
  /** Expired content older than the retention period was removed. */
  onPurged: (count: number) => void;
  onChange: () => void;
  now?: () => number;
  random?: () => number;
  /** Whether this device has a network. Automatic retries wait while it has
   * none, and resume when it returns. */
  network?: {
    online(): boolean;
    subscribe(listener: () => void): () => void;
  };
};

const browserNetwork = {
  online: () => globalThis.navigator?.onLine !== false,
  subscribe(listener: () => void) {
    globalThis.addEventListener?.("online", listener);
    return () => globalThis.removeEventListener?.("online", listener);
  },
};
/** The longest delay `setTimeout` honors; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const timerDelay = (ms: number) => Math.min(MAX_TIMER_MS, Math.max(0, ms));
/** The write's row was discarded, here or in another window. */
class Discarded extends Error {}
/** The network went down before publication; its return pumps again. */
class Offline extends Error {}
export const DEPENDENCY_EXPIRED = "Retry the message this changes first.";
/** The write reached its deadline before publication. */
class PastDeadline extends Error {}
/** The write must wait on another one saved in another window. */
class Waiting extends Error {}
/** A change to the saved row could not be written; nothing was published. */
class Unsaved extends Error {}
export const PARENT_GONE =
  "The message this changes was sent or discarded in another window.";

/** Oldest first by send time, then ID, with each edit or delete after the
 * queued write it names. Dependencies are rebuilt from tags, never trusted
 * from a saved row. */
function ordered(list: readonly Op[]): Op[] {
  const ids = new Set(list.map((op) => op.id));
  const sorted = list
    .map((op): Op => {
      const dependsOn = dependencyOf(
        op.event,
        (id) => id !== op.id && ids.has(id),
      );
      if (dependsOn === op.dependsOn) return op;
      const { dependsOn: _saved, ...rest } = op;
      return Object.freeze(dependsOn ? { ...rest, dependsOn } : rest);
    })
    .sort(
      (a, b) =>
        a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  const result: Op[] = [];
  const placed = new Set<string>();
  const waiting = new Map<string, Op[]>();
  const place = (op: Op) => {
    result.push(op);
    placed.add(op.id);
    const children = waiting.get(op.id) ?? [];
    waiting.delete(op.id);
    for (const child of children) place(child);
  };
  for (const op of sorted)
    if (!op.dependsOn || placed.has(op.dependsOn)) place(op);
    else waiting.set(op.dependsOn, [...(waiting.get(op.dependsOn) ?? []), op]);
  return result;
}

/** A dependent write addressed to `to` instead of `from`, as a new event. */
function readdress(op: Op, from: string, to: string): Op {
  const template = {
    pubkey: op.event.pubkey,
    kind: op.event.kind,
    created_at: op.event.created_at,
    content: op.event.content,
    tags: op.event.tags.map((tag) =>
      tag[0] === "e" && tag[1] === from ? ["e", to, ...tag.slice(2)] : [...tag],
    ),
  };
  const event = { ...template, id: getEventHash(template) };
  const { signed: _signed, dispatched: _dispatched, ...rest } = op;
  return Object.freeze({ ...rest, id: event.id, event, dependsOn: to });
}

/** What an attempt leaves, built from the saved row, and what this window
 * does once it is saved. */
type Settlement = {
  change(row: Op): Parameters<Locked["commit"]>[0];
  after?(row: Op): void;
  /** Applies whatever another window did to the row since: a landing. */
  anyRevision?: true;
};

/** The rows one `mutate` call holds locked. */
type Locked = {
  /** The locked rows as saved, read by key under their locks. */
  readonly rows: ReadonlyMap<string, Op>;
  /** The queued writes they name, locked and required unchanged; never
   * changed or discarded here. */
  readonly targets: ReadonlyMap<string, Op>;
  /** Writes `change` only while every locked row and its queued children
   * are as read, then shows it here. Another window's change instead shows
   * the saved rows and resolves to false. */
  commit(
    change: {
      insert?: readonly Op[];
      update?: readonly Op[];
      remove?: readonly string[];
    },
    /** Runs once the write is saved, before this window shows it. */
    saved?: () => void,
  ): Promise<boolean>;
  /** Lets other windows take the transfer lock; the row locks stay held. */
  release(): void;
};

/** One community's send queue: ordered lanes, automatic retry with backoff
 * while online, a batched reconnect check and one expiry path. Every change
 * to a saved row goes through `mutate`. */
export function createSendQueue(options: SendQueueOptions) {
  const {
    viewer,
    writer,
    storage,
    timeoutMs,
    now = () => Date.now(),
    random = () => Math.random(),
    network = browserNetwork,
  } = options;
  /** This window's view, oldest first within each lane. */
  let ops: Op[] = [];
  let records: readonly Op[] = freezeArray([]);
  const sizes = new WeakMap<Op, number>();
  const inflight = new Map<string, AbortController>();
  /** Attempts waiting on `holdPublish`, or for a slot after it. They hold no
   * delivery slot. */
  const held = new Set<string>();
  /** Held attempts whose hold ended; they take the next free slots. */
  let waitingForSlot = 0;
  const slotWaiters = new Set<() => void>();
  /** Writes a dismissal, Retry, expiry or purge is changing here. */
  const busy = new Set<string>();
  /** Queued writes not yet durable; none is sent before it is saved. */
  const unsaved = new Set<string>();
  /** Queued writes whose save failed; Retry saves them again first. */
  const unstored = new Set<string>();
  /** Writes this window saw land; a saved copy only waits for removal. */
  const landedHere = new Set<string>();
  const lifetime = new AbortController();
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking: Promise<void> | undefined;
  /** Writes the running read-back covers: an echo of one counts as accepted. */
  const reading = new Set<string>();
  /** A failed read-back waits this long before the sweep repeats it. */
  let checkAfter = 0;
  let storageError: string | undefined;
  /** Nothing sends before the load settles which saved rows are this
   * queue's. */
  let loaded = false;

  /** Without cross-window locks, this window's changes still take turns. */
  const tails = new Map<string, Promise<unknown>>();
  function lock<T>(name: string, run: () => Promise<T>) {
    if (storage.lock) return storage.lock(name, run);
    const work = (tails.get(name) ?? Promise.resolve()).then(run);
    const tail = work.catch(() => {});
    tails.set(name, tail);
    void tail.then(() => {
      if (tails.get(name) === tail) tails.delete(name);
    });
    return work;
  }
  /** Takes `name`'s lock; resolves to its release once held. */
  const hold = (name: string) =>
    new Promise<() => void>((acquired, failed) => {
      lock(name, () => new Promise<void>((done) => acquired(done))).catch(
        failed,
      );
    });
  const find = (id: string) => ops.find((op) => op.id === id);
  const sizeOf = (op: Op) => {
    let size = sizes.get(op);
    if (size === undefined) {
      size = byteSize(op);
      sizes.set(op, size);
    }
    return size;
  };
  const changed = () => {
    records = freezeArray([...ops]);
    if (!closed) options.onChange();
  };
  const set = (next: Op) => {
    const frozen = Object.freeze(next);
    ops = ops.map((op) => (op.id === next.id ? frozen : op));
    return frozen;
  };
  /** Shows saved rows here. Rows read back from disk keep this window's
   * backoff; rows it just committed carry their own. A row gone from disk
   * leaves the view. */
  function show(saved: ReadonlyMap<string, Op | undefined>) {
    const gone = new Set<string>();
    const added: Op[] = [];
    for (const [id, op] of saved) {
      const local = find(id);
      if (!op || landedHere.has(id)) {
        gone.add(id);
        unstored.delete(id);
      } else if (local) set(op);
      else added.push(op);
    }
    const kept = ops.filter((op) => !gone.has(op.id));
    // Rows from another window take their place in send order.
    ops = added.length ? ordered([...kept, ...added]) : kept;
    changed();
  }
  async function readRows(ids: readonly string[]) {
    const rows = new Map<string, Op>();
    if (!ids.length) return rows;
    for (const row of await storage.read(ids)) {
      const op = decodeOp(viewer, row, now());
      if (op) rows.set(op.id, op);
    }
    return rows;
  }
  /** `roots` with the saved edits and deletes that name them, and theirs,
   * each with its saved children. */
  async function familyOf(roots: readonly string[]) {
    const family = new Map<string, string[]>();
    for (let next = [...new Set(roots)]; next.length; ) {
      const level = await Promise.all(next.map((id) => storage.children([id])));
      for (const [index, id] of next.entries())
        family.set(id, [...(level[index] ?? [])]);
      next = [...new Set(level.flat())].filter((id) => !family.has(id));
    }
    return family;
  }

  /** Takes `name`'s lock only if no window holds it. */
  const tryHold = (name: string) =>
    storage.tryLock ? storage.tryLock(name) : hold(name);

  /** The one way a saved row changes. Takes the transfer lock, finds
   * `roots` and their saved dependents from storage, and takes their locks
   * and the locks of the writes they or `targets` name, in sorted order.
   * Rereads them by key, removes any the journal also holds, and hands the
   * rest to `run`, which decides from those rows alone and commits through
   * `locked.commit`. A lock another window holds is waited for with nothing
   * held. */
  async function mutate<T>(
    roots: readonly string[],
    run: (locked: Locked) => Promise<T>,
    targets: readonly string[] = [],
  ): Promise<T> {
    for (;;) {
      const outcome = await mutateOnce(roots, run, targets);
      if ("value" in outcome) return outcome.value;
      if (outcome.busy) (await hold(outcome.busy))();
    }
  }
  async function mutateOnce<T>(
    roots: readonly string[],
    run: (locked: Locked) => Promise<T>,
    extra: readonly string[],
  ): Promise<{ value: T } | { busy?: string }> {
    let transfer: (() => void) | undefined = await hold(TRANSFER_LOCK);
    const releases: (() => void)[] = [];
    try {
      const family = await familyOf(roots);
      // A write's event, and so what it names, never changes for its ID.
      const named = new Set(extra);
      for (const op of (await readRows(roots)).values())
        for (const target of targetsOf(op)) named.add(target);
      for (const id of family.keys()) named.delete(id);
      const ids = [...family.keys()];
      for (const id of [...ids, ...named].sort()) {
        const release = await tryHold(id);
        if (!release) return { busy: id };
        releases.push(release);
      }
      const rows = await readRows(ids);
      const parents = await readRows([...named]);
      const locked: Locked = {
        rows,
        targets: parents,
        release() {
          transfer?.();
          transfer = undefined;
        },
        async commit({ insert = [], update = [], remove = [] }, saved) {
          const updated = update.map((op) =>
            Object.freeze({ ...op, rev: (rows.get(op.id)?.rev ?? op.rev) + 1 }),
          );
          const inserted = insert.map((op) => Object.freeze({ ...op, rev: 0 }));
          try {
            await storage.write({
              require: [
                ...ids.map((id) => ({ id, rev: rows.get(id)?.rev })),
                ...[...named].map((id) => ({ id, rev: parents.get(id)?.rev })),
                ...inserted
                  .filter((op) => !family.has(op.id))
                  .map((op) => ({ id: op.id, rev: undefined })),
              ],
              family: [...family].map(([parent, children]) => ({
                parent,
                ids: children,
              })),
              insert: inserted,
              update: updated,
              remove,
            });
          } catch (error) {
            if (!(error instanceof RowChanged)) throw error;
            const current = await readRows(ids);
            show(new Map(ids.map((id) => [id, current.get(id)])));
            return false;
          }
          saved?.();
          const removed = new Set(remove);
          for (const id of removed) {
            rows.delete(id);
            family.delete(id);
          }
          for (const children of family.values())
            children.splice(
              0,
              children.length,
              ...children.filter((id) => !removed.has(id)),
            );
          for (const op of [...inserted, ...updated]) {
            if (family.has(op.id)) rows.set(op.id, op);
            for (const target of targetsOf(op))
              if (target !== op.id) family.get(target)?.push(op.id);
          }
          show(
            new Map<string, Op | undefined>([
              ...[...removed].map((id) => [id, undefined] as const),
              ...[...inserted, ...updated].map((op) => [op.id, op] as const),
            ]),
          );
          return true;
        },
      };
      // v2 wins: a row the journal also holds goes, and no decision sees it.
      const journal = rows.size
        ? await options.journaled([...rows.keys()])
        : new Set<string>();
      const held = [...rows.keys()].filter((id) => journal.has(id));
      if (held.length && !(await locked.commit({ remove: held }))) return {};
      return { value: await run(locked) };
    } finally {
      transfer?.();
      for (const done of releases) done();
    }
  }

  /** Outcomes this window decided but could not save yet, with the
   * revision they follow. Nothing sends or settles those writes meanwhile. */
  const kept = new Map<
    string,
    {
      settlement: Settlement;
      rev?: number;
      delay: number;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  /** Saves `settlement` while `locked` holds `id`, trying again a few times
   * on a failed write. One that still fails is kept and saved later; the
   * attempt is never published again for it. */
  async function saveOutcome(
    locked: Locked,
    id: string,
    settlement: Settlement,
  ) {
    const row = locked.rows.get(id);
    if (!row || closed) return;
    const { after } = settlement;
    try {
      await locked.commit(settlement.change(row), after && (() => after(row)));
    } catch {
      keep(id, {
        settlement,
        ...(settlement.anyRevision ? {} : { rev: row.rev }),
        delay: BACKOFF_BASE_MS,
      });
    }
  }
  function keep(
    id: string,
    entry: { settlement: Settlement; rev?: number; delay: number },
  ) {
    kept.set(id, {
      ...entry,
      timer: setTimeout(() => flush(id), timerDelay(entry.delay)),
    });
  }
  /** Saves a kept outcome, unless another window changed the row since. */
  function flush(id: string) {
    const entry = kept.get(id);
    if (!entry || closed) return;
    void mutate([id], async (locked) => {
      const row = locked.rows.get(id);
      const { after } = entry.settlement;
      if (row && (entry.rev === undefined || row.rev === entry.rev))
        await locked.commit(
          entry.settlement.change(row),
          after && (() => after(row)),
        );
      else show(new Map([[id, row]]));
      kept.delete(id);
    })
      .catch(() => {
        if (kept.get(id) === entry)
          keep(id, {
            ...entry,
            delay: Math.min(BACKOFF_MAX_MS, entry.delay * 2),
          });
      })
      .finally(() => pump());
  }

  const retried = (op: Op): Op => ({
    ...op,
    state: "pending",
    nextAttemptAt: 0,
    error: undefined,
    refused: undefined,
  });
  const expiredFrom = (op: Op): Op =>
    Object.freeze({
      ...op,
      state: "expired",
      error: EXPIRED_ERROR,
      refused: undefined,
    });
  /** Removes the saved copy of a write the relay holds, whatever another
   * window did to the row since; kept and saved later if that fails. */
  const landing = (id: string): Settlement => ({
    change: () => ({ remove: [id] }),
    anyRevision: true,
  });
  /** Hands a landed write to `onSeen`, which reads `records()` already
   * without it, so views never see it missing in between. */
  function landedLocally(op: Op, event: RelayEvent, accepted: boolean) {
    if (landedHere.has(op.id)) return;
    landedHere.add(op.id);
    ops = ops.filter((item) => item.id !== op.id);
    records = freezeArray([...ops]);
    options.onSeen(op, event, accepted);
  }
  /** Removes the saved copy of a write that landed. */
  const removeLanded = (id: string) =>
    mutate([id], (locked) => saveOutcome(locked, id, landing(id))).catch(() =>
      keep(id, { settlement: landing(id), delay: BACKOFF_BASE_MS }),
    );
  /** Expires `id`, and the writes that wait on it, if its saved row still
   * meets `due`. */
  /** Writes whose expiry could not be saved, and when to try again. */
  const stalled = new Map<string, { until: number; delay: number }>();
  function expireIf(id: string, due: (row: Op) => boolean) {
    if (busy.has(id) || closed || (stalled.get(id)?.until ?? 0) > now()) return;
    busy.add(id);
    void mutate([id], async (locked) => {
      const row = locked.rows.get(id);
      if (!row || !due(row)) {
        show(new Map([[id, row]]));
        return;
      }
      await locked.commit({
        update: [...locked.rows.values()]
          .filter((op) => op.state !== "expired")
          .map(expiredFrom),
      });
      stalled.delete(id);
    })
      .catch(() => {
        const delay = Math.min(
          BACKOFF_MAX_MS,
          (stalled.get(id)?.delay ?? BACKOFF_BASE_MS / 2) * 2,
        );
        stalled.set(id, { until: now() + delay, delay });
      })
      .finally(() => {
        busy.delete(id);
        pump();
      });
  }

  /** Removes expired content past retention and announces it once removed. */
  function purge() {
    const cutoff = now() - EXPIRED_RETENTION_MS;
    const old = ops.filter(
      (op) =>
        op.state === "expired" && op.createdAt < cutoff && !busy.has(op.id),
    );
    if (!old.length || closed) return;
    const ids = old.map((op) => op.id);
    for (const id of ids) busy.add(id);
    // Out of the view now, so the bounds count them freed.
    const hidden = new Set(ids);
    ops = ops.filter((op) => !hidden.has(op.id));
    changed();
    void mutate(ids, async (locked) => {
      const gone = ids.filter((id) => {
        const row = locked.rows.get(id);
        return row?.state === "expired" && row.createdAt < cutoff;
      });
      if (!gone.length) {
        show(new Map(ids.map((id) => [id, locked.rows.get(id)])));
        return;
      }
      if (await locked.commit({ remove: gone })) options.onPurged(gone.length);
    })
      .catch(() => {
        /* Still saved: the next load removes and announces them. */
      })
      .finally(() => {
        for (const id of ids) busy.delete(id);
      });
  }

  /** Settles every write past its deadline. One no attempt dispatched
   * expires now; the others are read back once first, and the ones on the
   * relay become seen instead. */
  function sweep() {
    purge();
    const due = ops.filter(
      (op) =>
        (op.state === "pending" || op.state === "failed") &&
        !inflight.has(op.id) &&
        !busy.has(op.id) &&
        !kept.has(op.id) &&
        now() >= op.deadline,
    );
    if (!due.length) return;
    for (const op of due)
      if (!op.dispatched)
        expireIf(
          op.id,
          (row) =>
            !row.dispatched &&
            (row.state === "pending" || row.state === "failed") &&
            now() >= row.deadline,
        );
    if (due.some((op) => op.dispatched) && now() >= checkAfter)
      void check(new Set(due.filter((op) => op.dispatched).map((op) => op.id)));
  }

  /** One batched read of writes an earlier attempt dispatched. Hits are
   * seen; misses past their deadline expire. */
  function check(only?: ReadonlySet<string>) {
    if (checking || closed) return checking;
    const candidates = ops.filter(
      (op) =>
        (op.state === "pending" || op.state === "failed") &&
        op.dispatched &&
        !inflight.has(op.id) &&
        !busy.has(op.id) &&
        !kept.has(op.id) &&
        (!only || only.has(op.id)),
    );
    if (!candidates.length) return undefined;
    for (const op of candidates) reading.add(op.id);
    const run = (async () => {
      const found = new Map<string, RelayEvent>();
      try {
        for (let start = 0; start < candidates.length; start += READ_BATCH) {
          const ids = candidates
            .slice(start, start + READ_BATCH)
            .map((op) => op.id);
          for (const event of await options.readIds(ids, lifetime.signal))
            if (event.pubkey === viewer) found.set(event.id, event);
        }
      } catch {
        // Unread writes keep their state; the next check or send settles them.
        checkAfter = now() + BACKOFF_MAX_MS;
        return;
      }
      if (closed) return;
      for (const candidate of candidates) {
        const op = find(candidate.id);
        if (!op || inflight.has(op.id)) continue;
        const event = found.get(op.id);
        if (event) {
          landedLocally(op, event, true);
          void removeLanded(op.id);
        } else if (now() >= op.deadline)
          expireIf(
            op.id,
            (row) =>
              row.rev === candidate.rev &&
              row.state !== "expired" &&
              now() >= row.deadline,
          );
      }
      changed();
    })().finally(() => {
      checking = undefined;
      reading.clear();
      pump();
    });
    checking = run;
    return run;
  }

  /** The write each lane may send next: its oldest unresolved write. A failed
   * head holds its lane until a person retries or discards it, or it expires. */
  function heads() {
    const seen = new Set<string>();
    const result: Op[] = [];
    for (const op of ops) {
      if (op.state === "expired" || seen.has(op.lane)) continue;
      seen.add(op.lane);
      result.push(op);
    }
    return result;
  }

  function schedule(at: number) {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (closed || !Number.isFinite(at)) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        pump();
      },
      timerDelay(at - now()),
    );
  }

  /** Wakes held attempts waiting for a slot; each checks again. */
  function releaseSlot() {
    const waiters = [...slotWaiters];
    slotWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  function pump() {
    if (closed || !loaded || storageError !== undefined) return;
    sweep();
    if (checking) return;
    let wake = Number.POSITIVE_INFINITY;
    for (const op of ops)
      if (
        (op.state === "pending" || op.state === "failed") &&
        !inflight.has(op.id)
      )
        // Past its deadline, a write waits for the read that settles it.
        wake = Math.min(
          wake,
          now() < op.deadline ? op.deadline : Math.max(checkAfter, now() + 1),
        );
    // Offline, nothing can deliver; the network's return pumps again.
    const online = network.online();
    for (const op of heads()) {
      if (
        !online ||
        op.state !== "pending" ||
        inflight.has(op.id) ||
        busy.has(op.id) ||
        kept.has(op.id) ||
        unsaved.has(op.id) ||
        now() >= op.deadline
      )
        continue;
      if (op.dependsOn && find(op.dependsOn)) continue;
      if (options.waits?.(op)) continue;
      if (op.nextAttemptAt > now()) {
        wake = Math.min(wake, op.nextAttemptAt);
        continue;
      }
      if (inflight.size - held.size + waitingForSlot >= MAX_INFLIGHT) break;
      void attempt(op);
    }
    for (const { until } of stalled.values()) wake = Math.min(wake, until);
    schedule(wake);
  }

  async function attempt(start: Op) {
    const { id } = start;
    const controller = new AbortController();
    inflight.set(id, controller);
    const { signal } = controller;
    set({ ...start, state: "sending" });
    changed();
    let published = false;
    let signed = start.signed;
    /** Ends this attempt once its outcome is saved, while the row's lock is
     * still held, so a Retry or discard waiting on the lock goes next. */
    const ended = () => {
      if (inflight.get(id) === controller) inflight.delete(id);
    };
    /** Nothing could be read or saved: try again later, unsent. */
    const notSaved = () => {
      const current = find(id);
      if (closed || !current) return;
      set({ ...current, nextAttemptAt: now() + BACKOFF_MAX_MS });
    };
    /** Whether the saved row said an earlier attempt dispatched it. */
    let wasDispatched = start.dispatched === true;
    /** What an attempt that did not land leaves, built from the saved row. */
    const outcomeOf = (error: unknown): Settlement | undefined => {
      if (landedHere.has(id)) return landing(id);
      if (error instanceof Discarded || error instanceof Waiting) return;
      // A relay's refusal answers for this attempt: it holds nothing.
      const dispatched =
        wasDispatched || (published && !(error instanceof PublishRejected))
          ? (true as const)
          : undefined;
      if (
        error instanceof PastDeadline ||
        error instanceof Offline ||
        error instanceof Unsaved
      )
        // Not attempted: the sweep reads it back or expires it, or the
        // network's return sends it.
        return {
          change: (row) => ({
            update: [
              {
                ...row,
                state: "pending",
                dispatched,
                nextAttemptAt:
                  error instanceof Unsaved ? now() + BACKOFF_MAX_MS : 0,
              },
            ],
          }),
        };
      const outcome =
        writer.isNotSent?.(error) === true
          ? "retry"
          : classify(error, published);
      const copy = signed;
      if (outcome === "seen" && copy)
        return {
          change: () => ({ remove: [id] }),
          after: (row) => landedLocally(row, copy, true),
        };
      const message = clip(
        error instanceof Error ? error.message : String(error),
      );
      if (outcome === "failed")
        return {
          change: (row) => ({
            update: [
              {
                ...row,
                state: "failed",
                attempts: row.attempts + 1,
                error: message,
                refused: error instanceof PublishRejected ? true : undefined,
                dispatched,
              },
            ],
          }),
        };
      return {
        change: (row) => {
          const attempts = row.attempts + 1;
          const delay = Math.min(
            BACKOFF_MAX_MS,
            BACKOFF_BASE_MS * 2 ** Math.min(attempts - 1, 16),
          );
          return {
            update: [
              {
                ...row,
                state: "pending",
                attempts,
                nextAttemptAt: now() + delay * (0.5 + random() / 2),
                error: undefined,
                refused: undefined,
                dispatched,
              },
            ],
          };
        },
      };
    };
    /** Saves the outcome of an attempt that did not land. */
    const settle = async (locked: Locked, error: unknown) => {
      // Its outcome is decided: a discard or Retry may queue on the lock.
      ended();
      const outcome = outcomeOf(error);
      if (outcome && !closed) await saveOutcome(locked, id, outcome);
    };
    const aborted = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      }),
    );
    // Raced only while it waits; an abort after that answers nothing.
    void aborted.catch(() => {});
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      deadline = setTimeout(
        () =>
          controller.abort(
            new DOMException("Delivery timed out", "TimeoutError"),
          ),
        timeoutMs,
      );
    };
    try {
      arm();
      if (!signed) {
        const result = await Promise.race([
          writer.sign(start.event, signal),
          aborted,
        ]);
        const copy = eventDto(result);
        if (copy.id !== id || copy.pubkey !== viewer)
          throw new Error("Signer changed the outgoing event");
        // Saved, so every later attempt sends these exact bytes; only while
        // the saved row still waits to be sent.
        const kept = await mutate(
          [id],
          async (locked) => {
            const row = locked.rows.get(id);
            if (row?.state !== "pending") {
              show(new Map([[id, row]]));
              return false;
            }
            return locked.commit({ update: [{ ...row, signed: copy }] });
          },
          targetsOf(start),
        ).catch((error: unknown) => {
          throw new Unsaved(String(error));
        });
        if (!kept) throw new Discarded();
        signed = copy;
      }
      const copy = signed;
      const hold = options.holdPublish?.(copy);
      if (hold) {
        // Waiting on another write, such as its chat's creation, is not
        // delivery time and takes no slot; the content deadline bounds it.
        clearTimeout(deadline);
        held.add(id);
        const expired = new Promise<never>((_, reject) => {
          expiry = setTimeout(
            () => reject(new PastDeadline()),
            timerDelay(start.deadline - now()),
          );
        });
        pump();
        try {
          await Promise.race([hold, aborted, expired]);
          waitingForSlot++;
          try {
            while (inflight.size - held.size >= MAX_INFLIGHT)
              await Promise.race([
                new Promise<void>((resolve) => slotWaiters.add(resolve)),
                aborted,
                expired,
              ]);
          } finally {
            waitingForSlot--;
          }
        } finally {
          held.delete(id);
          clearTimeout(expiry);
        }
        arm();
      }
      const check = options.preparePublish
        ? await Promise.race([options.preparePublish(copy, signal), aborted])
        : undefined;
      /** Checked again after each wait, right before publication. */
      const sendable = () => {
        if (now() >= start.deadline) throw new PastDeadline();
        if (!network.online()) throw new Offline();
      };
      sendable();
      // The row's lock is held from the dispatch write through settlement,
      // so no other window or build moves, retries or discards it meanwhile.
      await mutate(
        [id],
        async (locked) => {
          let delivered = false;
          let failure: unknown;
          try {
            signal.throwIfAborted();
            const row = locked.rows.get(id);
            // Another window settled, discarded or moved it.
            if (row?.state !== "pending") {
              show(new Map([[id, row]]));
              throw new Discarded();
            }
            // Or backed it off: that wait holds here too.
            if (row.nextAttemptAt > now()) {
              show(new Map([[id, row]]));
              throw new Waiting();
            }
            wasDispatched = row.dispatched === true;
            // A queued write it edits or deletes goes first.
            const parents = [...locked.targets.values()];
            if (parents.some((op) => op.state !== "expired")) {
              show(locked.targets);
              throw new Waiting();
            }
            // The row's lock is all the rest needs.
            locked.release();
            // So does an earlier unresolved write in its conversation,
            // wherever it was saved. This window's own order already put it
            // at its lane's head; rows only another window knows take their
            // place in send order. Only their order fields are read.
            const lane = (await storage.lane(row.lane)).flatMap((value) => {
              const op = decodeOp(viewer, value, now(), false);
              return op && op.id !== id && op.state !== "expired" ? [op] : [];
            });
            const order = ordered([...lane, row]).map((op) => op.id);
            const earlier = lane.filter(
              (op) => !find(op.id) && order.indexOf(op.id) < order.indexOf(id),
            );
            // Only a row that reads back in full holds the lane.
            const verified = await readRows(earlier.map((op) => op.id));
            if (verified.size) {
              show(verified);
              throw new Waiting();
            }
            if (await options.blocked?.(row)) throw new Waiting();
            signal.throwIfAborted();
            // Saved before publication, so a restart reads it back rather
            // than assuming it never left.
            const dispatching = locked
              .commit({ update: [{ ...row, signed: copy, dispatched: true }] })
              .catch((error: unknown) => {
                throw new Unsaved(String(error));
              });
            if (!(await dispatching)) throw new Discarded();
            signal.throwIfAborted();
            sendable();
            check?.();
            published = true;
            await Promise.race([writer.publish(copy, signal), aborted]);
            delivered = true;
          } catch (error) {
            failure = error;
          }
          if (delivered) {
            // Seen here only once the removal is saved.
            ended();
            if (!closed)
              await saveOutcome(locked, id, {
                change: () => ({ remove: [id] }),
                after: (row) => landedLocally(row, copy, true),
              });
          } else await settle(locked, failure);
          ended();
        },
        targetsOf(start),
      );
    } catch (error) {
      // Before the row's lock: signing, a hold or preparation failed.
      await mutate(
        [id],
        (locked) => settle(locked, error).finally(ended),
        targetsOf(start),
      ).catch(notSaved);
    } finally {
      clearTimeout(deadline);
      clearTimeout(expiry);
      if (inflight.get(id) === controller) inflight.delete(id);
      const current = find(id);
      if (current?.state === "sending") set({ ...current, state: "pending" });
      releaseSlot();
      if (!closed) {
        changed();
        pump();
      }
    }
  }

  /** The budget a write of `size` bytes would overrun, if any. */
  function overrun(lane: string, size: number, replaces?: string) {
    let total = size;
    let own = size;
    for (const op of ops) {
      if (op.id === replaces) continue;
      const bytes = sizeOf(op);
      total += bytes;
      if (op.lane === lane) own += bytes;
    }
    if (own > LANE_BUDGET_BYTES) return "lane";
    if (total > QUEUE_BUDGET_BYTES) return "community";
    return undefined;
  }

  /** Refuses a write its lane cannot take. `replaces` names a write it
   * replaces, which no longer counts. */
  function admit(event: EventData, replaces?: string) {
    if (storageError !== undefined) throw new Error(storageError);
    const lane = laneOf(event);
    const pending = unsentIn(lane, replaces);
    if (pending >= LANE_PENDING_MAX)
      throw new Error(
        `${pending} unsent here. Retry or discard them before sending more.`,
      );
    const size = byteSize(event) * 2 + 1024;
    if (!overrun(lane, size, replaces)) return;
    purge();
    const over = overrun(lane, size, replaces);
    if (over === "lane")
      throw new Error(
        "Unsent messages in this conversation are too large to save more. Retry or discard some before sending more.",
      );
    if (over)
      throw new Error(
        "Unsent messages across this community fill this device's outbox. Retry or discard some before sending more.",
      );
  }
  /** Writes counted against a lane's bound; expired ones never count. */
  function unsentIn(lane: string, except?: string) {
    let count = 0;
    for (const op of ops)
      if (op.lane === lane && op.state !== "expired" && op.id !== except)
        count++;
    return count;
  }

  /** Queues a write. Resolves once it is durable. */
  function enqueue(event: EventData) {
    admit(event);
    const dependsOn = dependencyOf(event, (id) => {
      const parent = find(id);
      return !!parent && parent.state !== "expired";
    });
    const op: Op = Object.freeze({
      id: event.id,
      lane: laneOf(event),
      class: "content",
      state: "pending",
      rev: 0,
      attempts: 0,
      nextAttemptAt: 0,
      deadline: contentDeadline(event),
      event,
      ...(dependsOn ? { dependsOn } : {}),
      createdAt: eventMs(event),
    });
    ops = [...ops, op];
    changed();
    return store(op);
  }

  /** Saves a queued write before it may be sent. An edit or delete takes
   * the lock of the queued or journaled write it names, and is refused once
   * that write is gone. */
  function store(op: Op) {
    unsaved.add(op.id);
    // Every write it names is locked, wherever it is saved, so a discard
    // of one serializes with this.
    const targets = targetsOf(op);
    /** The ones this window knew unsent; a sent one is no parent. */
    const named = targets.filter(
      (id) => !!find(id) || options.holds?.(id) === true,
    );
    const persisted = mutate(
      [op.id],
      async (locked) => {
        // The load failed: what this queue holds is unknown.
        if (storageError !== undefined) throw new Error(storageError);
        if (locked.rows.has(op.id)) return;
        let dependsOn: string | undefined;
        if (named.length) {
          const journal = await options.journaled(named);
          for (const id of named) {
            const parent = locked.targets.get(id);
            if (!parent && !journal.has(id)) throw new Error(PARENT_GONE);
            if (!dependsOn && parent && parent.state !== "expired")
              dependsOn = id;
          }
        }
        const { dependsOn: _hint, ...rest } = op;
        if (
          !(await locked.commit({
            insert: [dependsOn ? { ...rest, dependsOn } : rest],
          }))
        )
          throw new RowChanged();
      },
      targets,
    ).then(
      () => {
        unsaved.delete(op.id);
        unstored.delete(op.id);
        pump();
      },
      (error) => {
        unsaved.delete(op.id);
        unstored.add(op.id);
        const current = find(op.id);
        if (current)
          set({
            ...current,
            state: "failed",
            error: clip(
              error instanceof Error && error.message === PARENT_GONE
                ? PARENT_GONE
                : `Could not save this message: ${String(error)}`,
            ),
          });
        changed();
        throw error;
      },
    );
    void persisted.catch(() => {});
    return persisted;
  }

  // Another window's commit shows here; sends never rely on hearing it.
  const unsubscribeRows = storage.subscribe?.((ids) => {
    if (closed || !loaded) return;
    const shown = ids.filter((id) => !inflight.has(id) && !busy.has(id));
    void readRows(shown).then(
      (rows) => {
        if (closed) return;
        show(new Map(shown.map((id) => [id, rows.get(id)])));
        pump();
      },
      () => {},
    );
  });
  const unsubscribe = network.subscribe(() => {
    if (closed) return;
    // Back online: what waited out a backoff while offline sends now.
    for (const op of ops)
      if (op.state === "pending" && !inflight.has(op.id))
        set({ ...op, nextAttemptAt: 0 });
    pump();
  });

  // The queue first, then the journal, with no lock held: a move saves the
  // journal before it removes the queue row, so a row it moves meanwhile is
  // read in one store or the other.
  const ready = (async () => {
    const rows: Op[] = [];
    for (const row of await storage.load()) {
      const op = decodeOp(viewer, row, now());
      if (op) rows.push(op);
    }
    const journal = await options.journaled(rows.map((op) => op.id));
    // The journal's copy is durable, so `mutate` removes this one.
    for (const op of rows)
      if (journal.has(op.id)) await mutate([op.id], async () => {});
    return rows.filter((op) => !journal.has(op.id));
  })()
    .then((restored) => {
      loaded = true;
      if (closed) return;
      ops = ordered([...restored.filter((op) => !find(op.id)), ...ops]);
      // A dependency that expired took its dependents with it.
      for (const op of ops)
        if (
          op.dependsOn &&
          op.state !== "expired" &&
          find(op.dependsOn)?.state === "expired"
        )
          expireIf(op.id, (row) => row.state !== "expired");
      changed();
      // Only restored writes may have landed; ones queued meanwhile send.
      void check(new Set(restored.map((op) => op.id)));
      pump();
    })
    .catch((error) => {
      loaded = true;
      storageError = `Could not load the outbox: ${String(error)}`;
      for (const op of ops)
        set({ ...op, state: "failed", error: clip(storageError) });
      changed();
      throw error;
    });

  return {
    ready,
    records: () => records,
    has: (id: string) => !!find(id),
    /** Whether a write exists only in memory: its save is pending or failed,
     * an outcome waits to be saved, or the queue could not load. */
    unsaved: () =>
      unsaved.size > 0 ||
      unstored.size > 0 ||
      kept.size > 0 ||
      (storageError !== undefined && ops.length > 0),
    /** Writes counted against this conversation's bound. */
    unsent: (channelId: string) =>
      unsentIn(laneOf({ tags: [["h", channelId]] })),
    admit,
    enqueue,
    /** Sends again once its saved row is read back under its lock. Past its
     * deadline, one an earlier attempt dispatched is read back first and
     * lands if found; otherwise `renew` makes the new event that replaces
     * it, with the writes that wait on it pointed at the replacement. A
     * write that waits on an expired one cannot be retried alone. */
    retry(id: string, renew: (event: EventData) => EventData) {
      const op = find(id);
      if (!op || closed || inflight.has(id) || busy.has(id)) return;
      if (op.dependsOn && find(op.dependsOn)?.state === "expired")
        throw new Error(DEPENDENCY_EXPIRED);
      if (unstored.has(id)) {
        void store(set(retried(op)));
        changed();
        return;
      }
      if (op.state !== "expired" && now() < op.deadline) {
        set(retried(op));
        changed();
      }
      busy.add(id);
      void mutate(
        [id],
        async (locked) => {
          const row = locked.rows.get(id);
          if (!row) {
            show(new Map([[id, row]]));
            return;
          }
          if (
            [...locked.targets.values()].some((op) => op.state === "expired")
          ) {
            show(new Map([[id, row], ...locked.targets]));
            return;
          }
          if (row.state !== "expired" && now() < row.deadline) {
            await locked.commit({ update: [retried(row)] });
            return;
          }
          // The read and the replacement wait under the row locks alone.
          locked.release();
          if (row.dispatched) {
            const found = (await options.readIds([id], lifetime.signal)).find(
              (event) => event.id === id && event.pubkey === viewer,
            );
            if (found) {
              landedLocally(row, found, true);
              await saveOutcome(locked, id, landing(id));
              return;
            }
          }
          if (closed) return;
          // An echo verified while the read ran settles it too.
          if (landedHere.has(id)) {
            await saveOutcome(locked, id, landing(id));
            return;
          }
          const event = renew(row.event);
          admit(event, id);
          const replacement: Op = Object.freeze({
            id: event.id,
            lane: laneOf(event),
            class: "content",
            state: "pending",
            rev: 0,
            attempts: 0,
            nextAttemptAt: 0,
            deadline: contentDeadline(event),
            event,
            createdAt: eventMs(event),
          });
          const children = [...locked.rows.values()].filter((child) =>
            targetsOf(child).includes(id),
          );
          await locked.commit({
            insert: [
              replacement,
              ...children.map((child) => readdress(child, id, event.id)),
            ],
            remove: [id, ...children.map((child) => child.id)],
          });
        },
        targetsOf(op),
      )
        .catch(() => {
          show(new Map([[id, find(id)]]));
        })
        .finally(() => {
          busy.delete(id);
          pump();
        });
    },
    /** Discards a write that is not being sent here, and the writes that
     * wait on it, from their saved rows under their locks. Resolves to the
     * IDs this call discarded. */
    async dismiss(id: string): Promise<readonly string[]> {
      if (!find(id) || inflight.has(id) || busy.has(id)) return [];
      if (unstored.has(id)) {
        unstored.delete(id);
        ops = ops.filter((op) => op.id !== id);
        changed();
        return [id];
      }
      busy.add(id);
      try {
        return await mutate([id], async (locked) => {
          if (!locked.rows.has(id)) {
            show(new Map([[id, undefined]]));
            return [];
          }
          // The write first, then the ones that wait on it in send order.
          const gone = [
            id,
            ...ordered([...locked.rows.values()])
              .map((op) => op.id)
              .filter((other) => other !== id),
          ];
          return (await locked.commit({ remove: gone })) ? gone : [];
        });
      } finally {
        busy.delete(id);
        pump();
      }
    },
    /** Discards the queued writes that name any of `ids`, journal records,
     * and theirs, then runs `then` under the same locks. Resolves to the
     * queued IDs discarded. */
    discardWith(ids: readonly string[], then: () => Promise<void>) {
      return mutate(ids, async (locked) => {
        const gone = [...locked.rows.keys()];
        if (gone.length && !(await locked.commit({ remove: gone })))
          throw new RowChanged();
        await then();
        return gone;
      });
    },
    /** Something a write may wait on changed: send what can go now. */
    wake() {
      if (!closed) pump();
    },
    /** Events read from the relay settle the writes they match. */
    observe(events: readonly RelayEvent[]) {
      if (closed || !ops.length) return;
      let settled = false;
      for (const event of events) {
        const op = find(event.id);
        if (!op) continue;
        // The running read-back would have accepted it; a live echo alone
        // does not.
        landedLocally(op, event, reading.has(op.id));
        inflight.get(op.id)?.abort();
        void removeLanded(op.id);
        settled = true;
      }
      if (settled) pump();
    },
    /** The relay connection was (re)established: read back what an earlier
     * attempt may have delivered. */
    reconnected() {
      if (closed) return;
      void check();
      pump();
    },
    dispose() {
      if (closed) return;
      closed = true;
      unsubscribe();
      unsubscribeRows?.();
      if (timer !== undefined) clearTimeout(timer);
      lifetime.abort();
      for (const { timer } of kept.values()) clearTimeout(timer);
      for (const controller of inflight.values()) controller.abort();
      inflight.clear();
      releaseSlot();
      void ready.catch(() => {}).finally(() => storage.close?.());
    },
  };
}
export type SendQueue = ReturnType<typeof createSendQueue>;
