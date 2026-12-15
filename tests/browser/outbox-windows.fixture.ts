// One window of the outbox over the browser's real IndexedDB and Web Locks.
// A spec opens several pages of this origin as windows of one account and
// community, and drives each through `window.outboxWindow`. The relay is
// shared through localStorage.
import { finalizeEvent, getEventHash, getPublicKey } from "nostr-tools";
import { hexToBytes } from "nostr-tools/utils";
import type { EventData, RelayEvent } from "../../src/features/relay/events";
import {
  createOutbox,
  type OutgoingEvent,
  PublishRejected,
} from "../../src/features/relay/outbox";
import { browserOutboxStorage } from "../../src/features/relay/outbox-storage";
import { browserSendQueueStorage } from "../../src/features/relay/send-queue-storage";

const secret = hexToBytes(
  new URLSearchParams(location.search).get("key") ?? "",
);
const viewer = getPublicKey(secret);
const scope = `https://relay.example:${viewer}`;
const RELAY = "outbox-windows-relay";

const relay = (): RelayEvent[] =>
  JSON.parse(localStorage.getItem(RELAY) ?? "[]");
const land = (event: RelayEvent) =>
  localStorage.setItem(
    RELAY,
    JSON.stringify([...relay().filter((item) => item.id !== event.id), event]),
  );

type Outcome = "ok" | "reject" | "lost" | "drop" | "hold";
const plan: Outcome[] = [];
const published: string[] = [];
const publishedAt: [string, number][] = [];
let releaseHold: ((outcome: Exclude<Outcome, "hold">) => void) | undefined;
const outcome = async (event: RelayEvent, next: Outcome) => {
  if (next === "hold")
    return outcome(
      event,
      await new Promise<Exclude<Outcome, "hold">>((resolve) => {
        releaseHold = resolve;
      }),
    );
  if (next === "reject") throw new PublishRejected("blocked: not allowed");
  if (next === "drop") throw new Error("socket closed");
  land(event);
  if (next === "lost") throw new Error("socket closed");
};

let owner: ReturnType<typeof createOutbox> | undefined;
let held_: ReturnType<typeof browserOutboxStorage> | undefined;
let heldRecords: readonly OutgoingEvent[] = [];
/** A read the spec holds open, and what it then answers. */
let readGate: Promise<void> | undefined;
let openReads: (() => void) | undefined;
let readsMiss = false;
/** Queue writes the spec makes fail: this many, of this kind. */
const failing = { skip: 0, remaining: 0, kind: "delete" as "delete" | "put" };
for (const kind of ["delete", "put"] as const) {
  const original = IDBObjectStore.prototype[kind] as (
    this: IDBObjectStore,
    ...args: unknown[]
  ) => IDBRequest;
  IDBObjectStore.prototype[kind] = function (
    this: IDBObjectStore,
    ...args: unknown[]
  ) {
    if (this.name === "ops" && failing.kind === kind && failing.remaining > 0) {
      if (failing.skip > 0) failing.skip--;
      else {
        failing.remaining--;
        throw new DOMException("Disk full", "QuotaExceededError");
      }
    }
    return original.apply(this, args);
  } as never;
}
const held = new Map<string, () => void>();
const lockName = (id: string) => `buzz-outbox-v3:${scope}:${id}`;

function event(
  content: string,
  {
    channel = "c",
    kind = 9,
    target,
    age = 0,
  }: { channel?: string; kind?: number; target?: string; age?: number } = {},
): EventData {
  const now = Date.now();
  const template = {
    pubkey: viewer,
    kind,
    created_at: Math.floor(now / 1000) - age,
    content,
    tags: [
      ["h", channel],
      ...(target ? [["e", target]] : []),
      ["ms", String(now % 1000)],
    ],
  };
  return { ...template, id: getEventHash(template) };
}
const row = (
  item: EventData,
  fields: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: item.id,
  lane: `channel:${item.tags[0]?.[1]}`,
  class: "content",
  state: "pending",
  rev: 0,
  attempts: 0,
  nextAttemptAt: 0,
  deadline: 0,
  event: item,
  createdAt: item.created_at * 1000,
  ...fields,
});

/** Rows as saved, read straight from IndexedDB. */
async function read(database: string, store: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(database);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    if (!db.objectStoreNames.contains(store)) return [];
    const tx = db.transaction(store);
    const rows = tx.objectStore(store).index("scope").getAll(scope);
    return await new Promise<unknown[]>((resolve, reject) => {
      tx.oncomplete = () => resolve(rows.result);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const api = {
  viewer,
  event,
  /** `quiet` hears no other window's notices, as if each were lost. */
  async open(options: { timeoutMs?: number; quiet?: boolean } = {}) {
    const journal = browserOutboxStorage(scope);
    const queue = browserSendQueueStorage(scope);
    if (options.quiet) {
      journal.subscribe = undefined;
      queue.subscribe = undefined;
    }
    owner = createOutbox(
      viewer,
      {
        // The outbox hands over a frozen template; signing fills a copy.
        sign: async (template) =>
          finalizeEvent(
            {
              kind: template.kind,
              created_at: template.created_at,
              content: template.content,
              tags: template.tags.map((tag) => [...tag]),
            },
            secret,
          ),
        async publish(signed) {
          published.push(signed.id);
          publishedAt.push([signed.id, Date.now()]);
          await outcome(signed, plan.shift() ?? "ok");
        },
      },
      journal,
      {
        queueStorage: queue,
        readIds: async (ids) => {
          const found = relay().filter((item) => ids.includes(item.id));
          if (readGate) await readGate;
          return readsMiss ? [] : found;
        },
        timeoutMs: options.timeoutMs ?? 10_000,
      },
    );
    await owner.outbox.ready();
  },
  close() {
    owner?.dispose();
    owner = undefined;
  },
  plan(...outcomes: Outcome[]) {
    plan.push(...outcomes);
  },
  release(next: Exclude<Outcome, "hold">) {
    releaseHold?.(next);
    releaseHold = undefined;
  },
  holding: () => releaseHold !== undefined,
  published: () => [...published],
  publishedAt: () => [...publishedAt],
  relay: () => relay().map((item) => item.id),
  send(content: string, options: { channel?: string; target?: string } = {}) {
    if (!owner) throw new Error("closed");
    return owner.outbox.send({
      kind: options.target ? 40003 : 9,
      content,
      tags: [
        ["h", options.channel ?? "c"],
        ...(options.target ? [["e", options.target]] : []),
      ],
    });
  },
  /** Puts a signed copy of `item` on the relay, as an earlier attempt that
   * delivered without a reply did. */
  deliver(item: EventData) {
    const copy = finalizeEvent(
      {
        kind: item.kind,
        created_at: item.created_at,
        content: item.content,
        tags: item.tags.map((tag) => [...tag]),
      },
      secret,
    );
    if (copy.id !== item.id) throw new Error("copy differs");
    land(copy);
  },
  /** Removes queue rows, as a move in another build does once the journal
   * holds them. */
  async removeQueue(ids: string[]) {
    const storage = browserSendQueueStorage(scope);
    await storage.write({ remove: ids });
    storage.close?.();
  },
  view: () =>
    (owner?.outbox.snapshot() ?? []).map((item) => ({
      id: item.event.id,
      delivery: item.delivery,
      error: item.error,
    })),
  unsent: (channel = "c") => owner?.outbox.unsent?.(channel) ?? 0,
  /** Makes `count` queue writes of `kind` fail, after `skip` succeed. */
  failWrites(count: number, kind: "delete" | "put", skip = 0) {
    failing.skip = skip;
    failing.remaining = count;
    failing.kind = kind;
  },
  /** Holds relay reads open; `release` answers them, as a miss if asked. */
  holdReads(miss = false) {
    readsMiss = miss;
    readGate = new Promise((resolve) => {
      openReads = resolve;
    });
  },
  releaseReads() {
    openReads?.();
    readGate = undefined;
  },
  /** The relay echoes `item`, signed, to this window. */
  echo(item: EventData) {
    const copy = finalizeEvent(
      {
        kind: item.kind,
        created_at: item.created_at,
        content: item.content,
        tags: item.tags.map((tag) => [...tag]),
      },
      secret,
    );
    land(copy);
    owner?.observe([copy]);
  },
  retry: (id: string) => owner?.outbox.retry(id),
  dismiss: async (id: string) => {
    await owner?.outbox.dismiss(id);
  },
  /** What both stores hold for this account and community. */
  async disk() {
    const journal = (await read("buzz-outbox-v2", "events")) as {
      id: string;
      operation: OutgoingEvent;
    }[];
    const queue = (await read("buzz-outbox-v3", "ops")) as {
      id: string;
      op: Record<string, unknown> & { event: EventData };
    }[];
    return {
      journal: journal.map(({ id, operation }) => ({
        id,
        delivery: operation.delivery,
      })),
      queue: queue.map(({ id, op }) => ({
        id,
        kind: op.event.kind,
        state: op.state,
        rev: op.rev,
        attempts: op.attempts,
        dispatched: op.dispatched === true,
        refused: op.refused === true,
      })),
    };
  },
  /** Saves rows into the queue as another window or an earlier session did. */
  async seedQueue(rows: Record<string, unknown>[]) {
    const storage = browserSendQueueStorage(scope);
    await storage.write({ insert: rows as { id: string }[] });
    storage.close?.();
  },
  row,
  /** Saves the journal as another window or build does: `keep` decides what
   * of the saved records stays, and `add` joins it. */
  async saveJournal(add: OutgoingEvent[], keep: string[] | "all" = "all") {
    const storage = browserOutboxStorage(scope);
    const saved = await storage.load();
    await storage.save([
      ...saved.filter((item) => keep === "all" || keep.includes(item.event.id)),
      ...add,
    ]);
    storage.close?.();
  },
  /** Writes journal records straight to IndexedDB, as a build that tells
   * no other window does. */
  async writeJournalQuietly(add: OutgoingEvent[]) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("buzz-outbox-v2");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const tx = db.transaction(["events", "partitions"], "readwrite");
      for (const operation of add)
        tx.objectStore("events").put({
          scope,
          id: operation.event.id,
          operation,
        });
      tx.objectStore("partitions").put(true, scope);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  },
  /** Deletes journal records straight from IndexedDB, telling no window. */
  async removeJournalQuietly(ids: string[]) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("buzz-outbox-v2");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const tx = db.transaction("events", "readwrite");
      for (const id of ids) tx.objectStore("events").delete([scope, id]);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  },
  /** A journal handle that loaded now, for a save made later. */
  async holdJournal() {
    held_ = browserOutboxStorage(scope);
    heldRecords = await held_.load();
  },
  /** Saves the held handle's records with `id` unresolved again, bounded
   * to 256 unresolved records; resolves to the refusal, if any. */
  async promoteHeld(id: string) {
    const records = heldRecords.map((item) =>
      item.event.id === id ? { ...item, delivery: "unknown" as const } : item,
    );
    try {
      await held_?.save(records, {
        force: id,
        fits: (saved) =>
          saved.filter((item) => item.delivery !== "seen").length <= 256,
      });
      return undefined;
    } catch (error) {
      return String(error);
    }
  },
  /** How many notices one handle hears of its own save, then of another's. */
  async notices() {
    const mine = browserOutboxStorage(scope);
    const other = browserOutboxStorage(scope);
    await mine.load();
    await other.load();
    let heard = 0;
    mine.subscribe?.(() => {
      heard++;
    });
    await mine.save([]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const own = heard;
    await other.save([]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    mine.close?.();
    other.close?.();
    return { own, other: heard - own };
  },
  /** Saves `count` failed messages in the journal. */
  async fillJournal(count: number) {
    await api.saveJournal(
      Array.from({ length: count }, (_, index) => ({
        event: event(`saved ${index}`, { channel: `room ${index}`, age: 60 }),
        delivery: "failed" as const,
      })),
    );
  },
  /** Sends a reaction, which the journal carries. */
  react(target: string) {
    if (!owner) throw new Error("closed");
    const id = owner.outbox.send({
      kind: 7,
      content: "+",
      tags: [
        ["h", "c"],
        ["e", target],
      ],
    });
    return id;
  },
  /** Holds a queue lock, as another window or build does. */
  lock(id: string) {
    return new Promise<void>((acquired) => {
      void navigator.locks.request(
        lockName(id),
        () =>
          new Promise<void>((release) => {
            held.set(id, release);
            acquired();
          }),
      );
    });
  },
  unlock(id: string) {
    held.get(id)?.();
    held.delete(id);
  },
  /** Whether some window waits for this queue lock. */
  async waiting(id: string) {
    const { pending = [] } = await navigator.locks.query();
    return pending.some((lock) => lock.name === lockName(id));
  },
};
declare global {
  interface Window {
    outboxWindow: typeof api;
  }
}
window.outboxWindow = api;
