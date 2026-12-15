import type { OutboxStorage, OutgoingEvent } from "./outbox";

type Row = { operation: OutgoingEvent };

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("buzz-outbox-v2", 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("partitions"))
        db.createObjectStore("partitions");
      if (!db.objectStoreNames.contains("events"))
        db.createObjectStore("events", {
          keyPath: ["scope", "id"],
        }).createIndex("scope", "scope");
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

/** Drops one partition's journal, including its legacy record, after that
 * community's session is disposed: nothing left there can still be delivered. */
export async function purgeOutboxStorage(scope: string) {
  localStorage.removeItem(`buzz-outbox-v1:${scope}`);
  if (typeof indexedDB === "undefined") return;
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["events", "partitions"], "readwrite", {
        durability: "strict",
      });
      const events = tx.objectStore("events");
      const keys = events.index("scope").getAllKeys(IDBKeyRange.only(scope));
      keys.onsuccess = () => {
        for (const key of keys.result) events.delete(key);
      };
      tx.objectStore("partitions").delete(scope);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("Outbox purge aborted"));
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** Incremental asynchronous journal, atomically partitioned by relay and viewer. */
export function browserOutboxStorage(scope: string): OutboxStorage {
  let database: Promise<IDBDatabase> | undefined;
  let persisted = new Map<string, OutgoingEvent>();
  let legacyIds = new Set<string>();
  let ownershipRevision = 0;
  const forgotten = new Map<string, number>();
  const open = () => (database ??= openDatabase());
  const name = (id: string) => `buzz-outbox:${scope}:${id}`;
  // Tells other windows and builds that this partition's journal changed.
  const changes =
    typeof BroadcastChannel === "undefined"
      ? undefined
      : new BroadcastChannel(`buzz-outbox:${scope}`);
  // A window publishing a Canvas or recipe save holds that save's lock, so a
  // held lock means the save is in progress. Resolves to its release.
  const reserve = (id: string) =>
    new Promise<() => void>((resolve, reject) => {
      navigator.locks
        .request(name(id), { ifAvailable: true }, (lock) => {
          if (!lock)
            throw new Error("This save is in progress in another window.");
          return new Promise<void>((release) => resolve(release));
        })
        .catch(reject);
    });
  return {
    async lock(id, run) {
      if (!navigator.locks) throw new Error("Window ownership is unavailable.");
      return navigator.locks.request(name(id), run);
    },
    forget(id) {
      forgotten.set(id, ++ownershipRevision);
      persisted.delete(id);
      legacyIds.delete(id);
    },
    async load(options) {
      const db = await open();
      let migrated = false;
      const records = await new Promise<readonly OutgoingEvent[]>(
        (resolve, reject) => {
          const tx = db.transaction(["events", "partitions"]);
          const entries = tx
            .objectStore("events")
            .index("scope")
            .getAll(IDBKeyRange.only(scope));
          const legacy = tx.objectStore("partitions").get(scope);
          tx.oncomplete = () => {
            try {
              migrated = legacy.result === true;
              const values = entries.result.map((row: Row) => row.operation);
              // The marker distinguishes a migrated empty journal from an un-migrated one.
              resolve(
                values.length || legacy.result === true
                  ? values
                  : (legacy.result ??
                      JSON.parse(
                        localStorage.getItem(`buzz-outbox-v1:${scope}`) ?? "[]",
                      )),
              );
            } catch (error) {
              reject(error);
            }
          };
          tx.onabort = () => reject(tx.error);
          tx.onerror = () => reject(tx.error);
        },
      );
      // A first save migrates legacy records into the per-event store.
      if (!options?.readOnly) {
        persisted = migrated
          ? new Map(records.map((item) => [item.event.id, item]))
          : new Map();
        legacyIds = new Set(
          migrated ? [] : records.map((item) => item.event.id),
        );
      }
      return records;
    },
    subscribe(listener) {
      // The channel this window posts on, which never hears its own posts.
      if (!changes) return () => {};
      const receive = () => listener();
      changes.addEventListener("message", receive);
      return () => changes.removeEventListener("message", receive);
    },
    adopt(records) {
      for (const record of records) persisted.set(record.event.id, record);
    },
    async has(ids) {
      const db = await open();
      return new Promise<ReadonlySet<string>>((resolve, reject) => {
        const tx = db.transaction("events");
        const events = tx.objectStore("events");
        const rows = [...new Set(ids)].map((id) => events.getKey([scope, id]));
        tx.oncomplete = () =>
          resolve(
            new Set(
              rows.flatMap((row) => {
                const key = row.result as [string, string] | undefined;
                return key ? [key[1]] : [];
              }),
            ),
          );
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => reject(tx.error);
      });
    },
    async save(operations, options) {
      const revision = ownershipRevision;
      const db = await open();
      const retired = options?.retired ?? [];
      if (retired.length && !navigator.locks)
        throw new Error("Window ownership is unavailable.");
      const releases: (() => void)[] = [];
      const release = () => {
        for (const done of releases) done();
      };
      try {
        for (const id of retired) releases.push(await reserve(id));
      } catch (error) {
        release();
        throw error;
      }
      const next = new Map(operations.map((item) => [item.event.id, item]));
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(["events", "partitions"], "readwrite", {
          durability: "strict",
        });
        const events = tx.objectStore("events");
        const partitions = tx.objectStore("partitions");
        const migration = legacyIds.size ? partitions.get(scope) : undefined;
        // Checked before this transaction deletes them.
        let refusal: string | undefined;
        let adds = false;
        for (const id of retired) {
          const row = events.get([scope, id]);
          row.onsuccess = () => {
            const found: Row | undefined = row.result;
            if (found === undefined) {
              if (legacyIds.has(id) && migration?.result !== true) return;
              refusal = "This save was replaced in another window. Try again.";
            } else if (found.operation.recovery)
              refusal = "This save is in progress in another window.";
            else return void events.delete([scope, id]);
            tx.abort();
          };
        }
        for (const [id, operation] of next) {
          const old = persisted.get(id);
          if (
            id !== options?.force &&
            old &&
            old.delivery === operation.delivery &&
            old.error === operation.error &&
            old.refused === operation.refused &&
            old.acknowledged === operation.acknowledged &&
            old.signed?.id === operation.signed?.id &&
            old.recovery?.key === operation.recovery?.key &&
            old.recovery?.value === operation.recovery?.value &&
            old.guarded === operation.guarded
          )
            continue;
          // A new record, or one that becomes unresolved again, counts
          // against the pending bounds.
          adds ||=
            !old ||
            (old.delivery === "seen" && operation.delivery !== "seen") ||
            (!old.recovery && !!operation.recovery);
          if (id === options?.force || (!old && !legacyIds.has(id))) {
            events.put({ scope, id, operation });
          } else {
            // Another window may have removed this row. Check in the same
            // transaction as the update, including while migrating legacy rows.
            const row = events.get([scope, id]);
            row.onsuccess = () => {
              if (row.result || (!old && migration?.result !== true))
                events.put({ scope, id, operation });
            };
          }
        }
        for (const id of persisted.keys())
          if (!next.has(id)) events.delete([scope, id]);
        for (const id of legacyIds)
          if (!next.has(id)) events.delete([scope, id]);
        partitions.put(true, scope);
        // Every window's saves count: a save that adds records commits only
        // while the whole journal on disk stays within its bounds, and a
        // discard reaches records other windows saved.
        const fits = options?.fits && adds ? options.fits : undefined;
        const discard = options?.discard;
        const discarded = new Set<string>();
        if (fits || discard) {
          const saved = events.index("scope").getAll(IDBKeyRange.only(scope));
          saved.onsuccess = () => {
            let rows = saved.result.map((row: Row) => {
              const id = row.operation.event.id;
              return next.get(id) ?? row.operation;
            });
            for (const id of discard?.(rows) ?? []) {
              discarded.add(id);
              events.delete([scope, id]);
            }
            rows = rows.filter((item) => !discarded.has(item.event.id));
            if (!fits || fits(rows)) return;
            refusal = "Outbox storage is full";
            tx.abort();
          };
        }
        tx.oncomplete = () => {
          // A read can relinquish an ID while this transaction is pending.
          // Do not let completion reclaim deletion ownership of that ID.
          persisted = new Map(
            [...next].filter(
              ([id]) =>
                (forgotten.get(id) ?? 0) <= revision && !discarded.has(id),
            ),
          );
          legacyIds.clear();
          changes?.postMessage("saved");
          resolve();
        };
        tx.onabort = () =>
          reject(
            refusal
              ? new Error(refusal)
              : (tx.error ?? new Error("Outbox transaction aborted")),
          );
        tx.onerror = () => {
          if (!refusal) reject(tx.error);
        };
      }).finally(release);
    },
    close() {
      changes?.close();
      void database?.then(
        (db) => db.close(),
        () => {},
      );
    },
  };
}
