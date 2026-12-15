/** Rows of the send queue's `ops` store, one per write, partitioned by
 * community. Rows are untrusted on load: readers validate each one. */
export interface SendQueueStorage {
  /** Every saved row for this partition. */
  load(): Promise<readonly unknown[]>;
  /** The saved rows with these IDs; absent ones are left out. */
  read(ids: readonly string[]): Promise<readonly unknown[]>;
  /** IDs of the saved edits and deletes that name any of `ids`. */
  children(ids: readonly string[]): Promise<readonly string[]>;
  /** The saved rows of one lane. */
  lane(lane: string): Promise<readonly unknown[]>;
  /** One atomic write. `insert` adds rows that are absent; `update` replaces
   * rows that are still present, so a row another window removed stays
   * removed; `remove` deletes. Resolves to the IDs `update` found missing. */
  write(change: SendQueueChange): Promise<readonly string[]>;
  /** Runs `run` while holding this write's lock in every window. */
  lock?<T>(id: string, run: () => Promise<T>): Promise<T>;
  /** Takes this write's lock only if no window holds it; resolves to its
   * release, or to undefined. */
  tryLock?(id: string): Promise<(() => void) | undefined>;
  /** Calls `listener` with the IDs another window's write changed. */
  subscribe?(listener: (ids: readonly string[]) => void): () => void;
  close?(): void;
}
export type SendQueueRow = {
  readonly id: string;
  /** Goes up on every write of the row. */
  readonly rev?: number;
  readonly lane?: string;
  readonly event?: { kind: number; tags: readonly (readonly string[])[] };
};
export type SendQueueChange = {
  /** Each row must be saved at this revision, or absent where it is
   * `undefined`, or the write rejects with `RowChanged` and changes nothing. */
  require?: readonly { id: string; rev: number | undefined }[];
  /** The rows that name `parent` must be exactly `ids`, or the write rejects
   * with `RowChanged`. */
  family?: readonly { parent: string; ids: readonly string[] }[];
  insert?: readonly SendQueueRow[];
  update?: readonly SendQueueRow[];
  remove?: readonly string[];
};

/** A required row or family changed in another window. */
export class RowChanged extends Error {
  constructor() {
    super("This message changed in another window.");
  }
}

/** An event ID; nothing else names a write or its lock. */
export const isEventId = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{64}$/.test(id);
/** A saved revision; anything else reads as 0, here and in every reader. */
export const revisionOf = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;
/** Events an edit or delete names; nothing else names one. */
export function targetsOf(row: SendQueueRow) {
  const event = row.event;
  if (!event || (event.kind !== 40003 && event.kind !== 5)) return [];
  return [
    ...new Set(
      event.tags.flatMap(([name, id]) =>
        name === "e" && isEventId(id) ? [id] : [],
      ),
    ),
  ];
}
const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && new Set([...a, ...b]).size === a.length;

const DATABASE = "buzz-outbox-v3";

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      const ops = request.result.createObjectStore("ops", {
        keyPath: ["scope", "id"],
      });
      ops.createIndex("scope", "scope");
      // Each `[scope, id]` an edit or delete names.
      ops.createIndex("targets", "targets", { multiEntry: true });
      // Each `[scope, lane]`.
      ops.createIndex("lane", "lane");
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () =>
      reject(new Error("Close other Buzz windows to upgrade the outbox"));
  });
}

function complete(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(tx.error ?? new Error("Outbox transaction aborted"));
    tx.onerror = () => reject(tx.error);
  });
}

/** Drops one partition's queue rows. */
export async function purgeSendQueueStorage(scope: string) {
  if (typeof indexedDB === "undefined") return;
  const db = await openDatabase();
  try {
    const tx = db.transaction("ops", "readwrite", { durability: "strict" });
    const ops = tx.objectStore("ops");
    const keys = ops.index("scope").getAllKeys(IDBKeyRange.only(scope));
    keys.onsuccess = () => {
      for (const key of keys.result) ops.delete(key);
    };
    await complete(tx);
  } finally {
    db.close();
  }
}

type Stored = { op: { rev?: unknown } };
const revOf = (stored: Stored | undefined) =>
  stored === undefined ? undefined : revisionOf(stored.op?.rev);

export function browserSendQueueStorage(scope: string): SendQueueStorage {
  if (typeof indexedDB === "undefined") return memorySendQueueStorage();
  let database: Promise<IDBDatabase> | undefined;
  // Reopens after `close`, so a later write still lands.
  const open = () => (database ??= openDatabase());
  let changes: BroadcastChannel | undefined;
  const channel = () => {
    if (typeof BroadcastChannel === "undefined") return undefined;
    if (!changes) changes = new BroadcastChannel(`buzz-outbox-v3:${scope}`);
    return changes;
  };
  const childKeys = (ops: IDBObjectStore, parent: string) =>
    ops.index("targets").getAllKeys(IDBKeyRange.only([scope, parent]));
  const childIds = (keys: IDBValidKey[]) =>
    keys.map((key) => (key as [string, string])[1]);
  return {
    async load() {
      const db = await open();
      const tx = db.transaction("ops");
      const rows = tx
        .objectStore("ops")
        .index("scope")
        .getAll(IDBKeyRange.only(scope));
      await complete(tx);
      return rows.result.map((row: Stored) => row.op);
    },
    async read(ids) {
      const db = await open();
      const tx = db.transaction("ops");
      const ops = tx.objectStore("ops");
      const rows = [...new Set(ids)].map((id) => ops.get([scope, id]));
      await complete(tx);
      return rows.flatMap((row) =>
        row.result === undefined ? [] : [(row.result as Stored).op],
      );
    },
    async lane(lane) {
      const db = await open();
      const tx = db.transaction("ops");
      const rows = tx.objectStore("ops").index("lane").getAll([scope, lane]);
      await complete(tx);
      return rows.result.map((row: Stored) => row.op);
    },
    async children(ids) {
      const db = await open();
      const tx = db.transaction("ops");
      const ops = tx.objectStore("ops");
      const keys = [...new Set(ids)].map((id) => childKeys(ops, id));
      await complete(tx);
      return [...new Set(keys.flatMap((request) => childIds(request.result)))];
    },
    async write(change) {
      const db = await open();
      const tx = db.transaction("ops", "readwrite", { durability: "strict" });
      const ops = tx.objectStore("ops");
      const missing: string[] = [];
      let changed = false;
      const refuse = () => {
        if (changed) return;
        changed = true;
        tx.abort();
      };
      for (const { id, rev } of change.require ?? []) {
        const row = ops.get([scope, id]);
        row.onsuccess = () => {
          if (revOf(row.result as Stored | undefined) !== rev) refuse();
        };
      }
      for (const { parent, ids } of change.family ?? []) {
        const keys = childKeys(ops, parent);
        keys.onsuccess = () => {
          if (!sameSet(childIds(keys.result), ids)) refuse();
        };
      }
      const put = (op: SendQueueRow) =>
        ops.put({
          scope,
          id: op.id,
          op,
          targets: targetsOf(op).map((target) => [scope, target]),
          lane: [scope, typeof op.lane === "string" ? op.lane : ""],
        });
      for (const op of change.insert ?? []) {
        const row = ops.get([scope, op.id]);
        row.onsuccess = () => {
          if (row.result === undefined) put(op);
        };
      }
      for (const op of change.update ?? []) {
        const row = ops.get([scope, op.id]);
        row.onsuccess = () => {
          if (row.result === undefined) missing.push(op.id);
          else put(op);
        };
      }
      for (const id of change.remove ?? []) ops.delete([scope, id]);
      try {
        await complete(tx);
      } catch (error) {
        throw changed ? new RowChanged() : error;
      }
      channel()?.postMessage([
        ...(change.insert ?? []).map((op) => op.id),
        ...(change.update ?? []).map((op) => op.id),
        ...(change.remove ?? []),
      ]);
      return missing;
    },
    lock(id, run) {
      if (!navigator.locks) return run();
      return navigator.locks.request(`buzz-outbox-v3:${scope}:${id}`, run);
    },
    tryLock(id) {
      if (!navigator.locks) return Promise.resolve(() => {});
      return new Promise((resolve, reject) => {
        navigator.locks
          .request(
            `buzz-outbox-v3:${scope}:${id}`,
            { ifAvailable: true },
            (lock) => {
              if (!lock) return resolve(undefined);
              return new Promise<void>((release) => resolve(release));
            },
          )
          .catch(reject);
      });
    },
    subscribe(listener) {
      const listening = channel();
      if (!listening) return () => {};
      const receive = (message: MessageEvent<unknown>) => {
        if (Array.isArray(message.data))
          listener(message.data.filter(isEventId));
      };
      listening.addEventListener("message", receive);
      return () => listening.removeEventListener("message", receive);
    },
    close() {
      changes?.close();
      changes = undefined;
      const db = database;
      database = undefined;
      void db?.then(
        (handle) => handle.close(),
        () => {},
      );
    },
  };
}

/** Same contract in memory, for hosts without IndexedDB and for tests. */
export function memorySendQueueStorage(): SendQueueStorage & {
  rows(): readonly unknown[];
} {
  const ops = new Map<string, SendQueueRow>();
  const childrenOf = (parent: string) =>
    [...ops.values()]
      .filter((op) => targetsOf(op).includes(parent))
      .map((op) => op.id);
  return {
    rows: () => structuredClone([...ops.values()]),
    load: async () => structuredClone([...ops.values()]),
    read: async (ids) =>
      structuredClone(
        [...new Set(ids)].flatMap((id) => {
          const op = ops.get(id);
          return op ? [op] : [];
        }),
      ),
    children: async (ids) => [...new Set(ids.flatMap(childrenOf))],
    lane: async (lane) =>
      structuredClone([...ops.values()].filter((op) => op.lane === lane)),
    async write(change) {
      for (const { id, rev } of change.require ?? []) {
        const op = ops.get(id);
        if ((op === undefined ? undefined : revisionOf(op.rev)) !== rev)
          throw new RowChanged();
      }
      for (const { parent, ids } of change.family ?? [])
        if (!sameSet(childrenOf(parent), ids)) throw new RowChanged();
      const missing: string[] = [];
      for (const op of change.insert ?? [])
        if (!ops.has(op.id)) ops.set(op.id, structuredClone(op));
      for (const op of change.update ?? [])
        if (ops.has(op.id)) ops.set(op.id, structuredClone(op));
        else missing.push(op.id);
      for (const id of change.remove ?? []) ops.delete(id);
      return missing;
    },
  };
}
