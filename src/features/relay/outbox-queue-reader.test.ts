import { getEventHash } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import type { EventData } from "./events";
import { createOutbox, type OutgoingEvent } from "./outbox";
import { contentDeadline, laneOf, type Op, TRANSFER_LOCK } from "./send-queue";
import {
  memorySendQueueStorage,
  type SendQueueStorage,
} from "./send-queue-storage";
import { keypair, signed } from "./testing";

const viewer = keypair();
const owners: ReturnType<typeof createOutbox>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});

function draft(
  content: string,
  pubkey = viewer.pubkey,
  kind = 9,
  tags: string[][] = [],
): EventData {
  const event = {
    pubkey,
    kind,
    created_at: 1_800_000_000,
    content,
    tags: [["h", "c"], ...tags],
  };
  return { ...event, id: getEventHash(event) };
}
const editOf = (target: EventData, content = "edited") =>
  draft(content, viewer.pubkey, 40003, [["e", target.id]]);
const queued = (queue: { rows(): readonly unknown[] }) =>
  (queue.rows() as Op[]).map((op) => op.id).sort();
const saved = (storage: ReturnType<typeof journal>) =>
  storage
    .records()
    .map((item) => item.event.id)
    .sort();
function row(event: EventData, fields: Partial<Op> = {}): Op {
  return {
    id: event.id,
    lane: laneOf(event),
    class: "content",
    state: "pending",
    rev: 0,
    attempts: 1,
    nextAttemptAt: 0,
    deadline: contentDeadline(event),
    event,
    createdAt: event.created_at * 1000,
    ...fields,
  };
}
/** A journal on disk, saved per record like the browser's: each window
 * deletes only what it saved or loaded, and a save that adds records commits
 * only if `fits` accepts every record then saved. */
function journal(initial: readonly OutgoingEvent[] = []) {
  let disk = new Map(
    initial.map((item) => [item.event.id, structuredClone(item)]),
  );
  const view = () => {
    let persisted = new Set<string>();
    return {
      load: (options?: { readOnly?: boolean }) => {
        if (!options?.readOnly) persisted = new Set(disk.keys());
        return structuredClone([...disk.values()]);
      },
      has: async (ids: readonly string[]) =>
        new Set(ids.filter((id) => disk.has(id))),
      save: (
        next: readonly OutgoingEvent[],
        options?: {
          fits?: (saved: readonly OutgoingEvent[]) => boolean;
          discard?: (saved: readonly OutgoingEvent[]) => readonly string[];
        },
      ) => {
        const after = new Map(disk);
        const kept = new Set(next.map((item) => item.event.id));
        for (const id of persisted) if (!kept.has(id)) after.delete(id);
        let adds = false;
        for (const item of next) {
          const id = item.event.id;
          // Removed in another window since this one saved it.
          if (persisted.has(id) && !disk.has(id)) continue;
          adds ||= !persisted.has(id);
          after.set(id, structuredClone(item));
        }
        for (const id of options?.discard?.([...after.values()]) ?? [])
          after.delete(id);
        if (options?.fits && adds && !options.fits([...after.values()]))
          throw new Error("Outbox storage is full");
        disk = after;
        persisted = kept;
      },
    };
  };
  return { ...view(), view, records: () => [...disk.values()] };
}
type Journal =
  | ReturnType<typeof journal>
  | ReturnType<ReturnType<typeof journal>["view"]>;
function create(storage: Journal, queueStorage: SendQueueStorage) {
  const owner = createOutbox(
    viewer.pubkey,
    { sign: async (event) => signed(viewer, event), publish: async () => {} },
    storage,
    { queueStorage },
  );
  owners.push(owner);
  return owner;
}
async function open(storage: Journal, queueStorage: SendQueueStorage) {
  const owner = create(storage, queueStorage);
  await owner.outbox.ready();
  return owner;
}
/** One lock per name, shared by every window that holds this queue. */
function locking<T extends SendQueueStorage>(
  queue: T,
): T & Required<Pick<SendQueueStorage, "lock">> {
  const tails = new Map<string, Promise<unknown>>();
  return {
    ...queue,
    lock(id, run) {
      const work = (tails.get(id) ?? Promise.resolve()).then(run);
      tails.set(
        id,
        work.catch(() => {}),
      );
      return work;
    },
  };
}
const ids = (owner: ReturnType<typeof createOutbox>) =>
  owner.outbox
    .snapshot()
    .map((item) => item.event.id)
    .sort();

it("moves messages the send queue left unsent into the journal", async () => {
  const pending = draft("pending");
  const sent = signed(viewer, pending);
  const refused = draft("refused");
  const expired = draft("expired");
  const uncertain = draft("uncertain");
  const queue = memorySendQueueStorage();
  await queue.write({
    insert: [
      row(pending, { signed: sent }),
      row(refused, { state: "failed", error: "blocked", refused: true }),
      row(expired, { state: "expired", error: "Not sent." }),
      row(uncertain, { state: "failed", error: "Guests", dispatched: true }),
    ],
  });
  const storage = journal();
  const owner = await open(storage, queue);
  expect(owner.outbox.snapshot()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ signed: sent, delivery: "unknown" }),
      expect.objectContaining({
        delivery: "failed",
        error: "blocked",
        refused: true,
      }),
      expect.objectContaining({ delivery: "failed", error: "Not sent." }),
      expect.objectContaining({ delivery: "unknown", error: "Guests" }),
    ]),
  );
  expect(storage.records().map((item) => item.event.id)).toEqual(
    expect.arrayContaining([pending.id, refused.id, expired.id]),
  );
  expect(queue.rows()).toEqual([]);
});

it("skips rows it cannot validate and ones the journal already holds", async () => {
  const held = draft("held");
  const other = draft("other", keypair().pubkey);
  const fresh = draft("fresh");
  const queue = memorySendQueueStorage();
  await queue.write({
    insert: [
      row(held),
      row(other),
      { ...row(fresh), id: "0".repeat(64) },
      row(fresh),
    ],
  });
  const storage = journal([{ event: held, delivery: "failed", error: "x" }]);
  const owner = await open(storage, queue);
  expect(owner.outbox.snapshot().map((item) => item.event.id)).toEqual([
    fresh.id,
    held.id,
  ]);
  expect(owner.outbox.snapshot()[1]?.error).toBe("x");
  // The journal's copy wins; the queue drops its duplicate.
  expect((queue.rows() as Op[]).map((op) => op.id)).not.toContain(held.id);
  expect((queue.rows() as Op[]).map((op) => op.id)).not.toContain(fresh.id);
});

it("stays within the journal's pending bound and leaves the rest queued", async () => {
  const existing = Array.from({ length: 255 }, (_, index) => ({
    event: draft(`existing ${index}`),
    delivery: "failed" as const,
  }));
  const first = draft("first");
  const second = { ...draft("second"), created_at: 1_800_000_001 };
  second.id = getEventHash(second);
  const queue = memorySendQueueStorage();
  await queue.write({ insert: [row(second), row(first)] });
  const storage = journal(existing);
  const owner = await open(storage, queue);
  expect(owner.outbox.snapshot()).toHaveLength(256);
  expect(owner.outbox.snapshot()[0]?.event.id).toBe(first.id);
  expect((queue.rows() as Op[]).map((op) => op.id)).toEqual([second.id]);
});

it("loads the journal when the send queue cannot be read", async () => {
  const held = draft("held");
  const storage = journal([{ event: held, delivery: "failed" }]);
  const owner = createOutbox(
    viewer.pubkey,
    { sign: async (event) => signed(viewer, event), publish: async () => {} },
    storage,
    {
      queueStorage: {
        ...memorySendQueueStorage(),
        load: () => Promise.reject(new Error("blocked")),
      },
    },
  );
  owners.push(owner);
  await owner.outbox.ready();
  expect(owner.outbox.snapshot().map((item) => item.event.id)).toEqual([
    held.id,
  ]);
});

it("a dismissed message stays dismissed when the journal reloads", async () => {
  const pending = draft("pending");
  const queue = memorySendQueueStorage();
  await queue.write({ insert: [row(pending, { state: "failed" })] });
  const storage = journal();
  const first = await open(storage, queue);
  await first.outbox.dismiss(pending.id);
  first.dispose();
  const second = await open(storage, queue);
  expect(second.outbox.snapshot()).toEqual([]);
  expect(storage.records()).toEqual([]);
  expect(queue.rows()).toEqual([]);
});

it("keeps the journal copy when the queue copy cannot be removed", async () => {
  const pending = draft("pending");
  const queue = memorySendQueueStorage();
  await queue.write({ insert: [row(pending, { state: "failed" })] });
  const storage = journal([{ event: pending, delivery: "failed" }]);
  const failing = {
    ...queue,
    write: () => Promise.reject(new Error("blocked")),
  };
  const owner = await open(storage, failing);
  await expect(owner.outbox.dismiss(pending.id)).rejects.toThrow("blocked");
  // Removing the journal copy first would let the queue copy return.
  expect(storage.records().map((item) => item.event.id)).toEqual([pending.id]);
  owner.dispose();
  const reopened = await open(storage, queue);
  expect(ids(reopened)).toEqual([pending.id]);
  expect(queue.rows()).toEqual([]);
});

it("two windows loading together move each message once, and a dismissal holds", async () => {
  const pending = draft("pending");
  const queue = locking(memorySendQueueStorage());
  await queue.write({ insert: [row(pending, { state: "failed" })] });
  const storage = journal();
  const left = create(storage.view(), queue);
  const right = create(storage.view(), queue);
  await Promise.all([left.outbox.ready(), right.outbox.ready()]);
  expect(storage.records().map((item) => item.event.id)).toEqual([pending.id]);
  const holder = ids(left).length ? left : right;
  await holder.outbox.dismiss(pending.id);
  // The other window saves its own state afterwards.
  const other = holder === left ? right : left;
  other.outbox.send({ kind: 9, content: "later", tags: [["h", "c"]] });
  await vi.waitFor(() =>
    expect(storage.records().map((item) => item.event.content)).toContain(
      "later",
    ),
  );
  expect(storage.records().map((item) => item.event.id)).not.toContain(
    pending.id,
  );
  left.dispose();
  right.dispose();
  const reopened = await open(storage, queue);
  expect(ids(reopened)).not.toContain(pending.id);
  expect(queue.rows()).toEqual([]);
});

it("counts writes admitted while the queue loads against the pending bound", async () => {
  const existing = Array.from({ length: 255 }, (_, index) => ({
    event: draft(`existing ${index}`),
    delivery: "failed" as const,
  }));
  const queued = draft("queued");
  const queue = memorySendQueueStorage();
  await queue.write({ insert: [row(queued)] });
  let release = () => {};
  const loading = new Promise<void>((resolve) => {
    release = resolve;
  });
  const storage = journal(existing);
  const load = vi.fn(() => loading.then(() => queue.load()));
  const owner = create(storage, { ...queue, load });
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  owner.outbox.send({ kind: 9, content: "typed now", tags: [["h", "c"]] });
  release();
  await owner.outbox.ready();
  expect(owner.outbox.snapshot()).toHaveLength(256);
  expect(ids(owner)).not.toContain(queued.id);
  expect((queue.rows() as Op[]).map((op) => op.id)).toEqual([queued.id]);
});

it("a queue row another window already moved into the journal is not moved twice", async () => {
  const pending = draft("pending");
  const queue = memorySendQueueStorage();
  await queue.write({ insert: [row(pending, { state: "failed" })] });
  // Another window saved it to the journal after this one loaded, and could
  // not remove the queue copy.
  const storage = journal([{ event: pending, delivery: "failed" }]);
  const owner = await open(
    {
      ...storage,
      load: (options?: { readOnly?: boolean }) =>
        options?.readOnly ? storage.load() : [],
    },
    queue,
  );
  expect(owner.outbox.snapshot()).toEqual([]);
  expect(queue.rows()).toEqual([]);
});

it("orders by each event's own send time and drops rows with unknown states", async () => {
  const at = (content: string, ms: string, created_at = 1_800_000_000) => {
    const event = {
      pubkey: viewer.pubkey,
      kind: 9,
      created_at,
      content,
      tags: [
        ["h", "c"],
        ["ms", ms],
      ],
    };
    return { ...event, id: getEventHash(event) };
  };
  const later = at("later", "900");
  const earlier = at("earlier", "100");
  const seen = at("seen", "0");
  const negative = at("negative", "0", -1);
  const existing = Array.from({ length: 255 }, (_, index) => ({
    event: draft(`existing ${index}`),
    delivery: "failed" as const,
  }));
  const queue = memorySendQueueStorage();
  await queue.write({
    insert: [
      // A saved `createdAt` is ignored; the event's tags decide.
      row(later, { createdAt: 0 }),
      row(earlier, { createdAt: Number.MAX_SAFE_INTEGER }),
      row(seen, { state: "seen" }),
      row(negative),
    ],
  });
  const owner = await open(journal(existing), queue);
  expect(ids(owner)).toContain(earlier.id);
  expect(ids(owner)).not.toContain(later.id);
  expect(ids(owner)).not.toContain(seen.id);
  expect(ids(owner)).not.toContain(negative.id);
});

it("a journal copy only this window still lists is not evidence, so the queue keeps its row", async () => {
  const pending = draft("pending");
  const queue = memorySendQueueStorage();
  await queue.write({ insert: [row(pending, { state: "failed" })] });
  // This window loaded the record; another window discarded it from disk.
  const storage = journal();
  const owner = await open(
    {
      ...storage,
      load: (options?: { readOnly?: boolean }) =>
        options?.readOnly
          ? storage.load()
          : [{ event: pending, delivery: "failed" as const }],
    },
    queue,
  );
  expect(ids(owner)).toEqual([pending.id]);
  expect(queued(queue)).toEqual([pending.id]);
});

it("two windows moving together count what both saved against the pending bound", async () => {
  const existing = Array.from({ length: 254 }, (_, index) => ({
    event: draft(`existing ${index}`),
    delivery: "failed" as const,
  }));
  const [a, b, c, d] = ["a", "b", "c", "d"].map((content, index) => {
    const event = { ...draft(content), created_at: 1_800_000_001 + index };
    return { ...event, id: getEventHash(event) };
  });
  if (!a || !b || !c || !d) throw new Error("missing fixture");
  const rows = [a, b, c, d];
  const queue = locking(memorySendQueueStorage());
  await queue.write({ insert: rows.map((event) => row(event)) });
  const storage = journal(existing);
  const left = create(storage.view(), queue);
  const right = create(storage.view(), queue);
  await Promise.all([left.outbox.ready(), right.outbox.ready()]);
  expect(storage.records()).toHaveLength(256);
  expect(queued(queue)).toEqual([c.id, d.id].sort());
  const moved = new Set(saved(storage));
  expect(rows.filter((event) => moved.has(event.id))).toEqual([a, b]);
});

it("restarts a move cut off between its journal save and its queue removal", async () => {
  const pending = draft("pending");
  const queue = memorySendQueueStorage();
  await queue.write({ insert: [row(pending, { state: "failed" })] });
  const storage = journal();
  const first = await open(storage, {
    ...queue,
    write: () => Promise.reject(new Error("closed")),
  });
  expect(saved(storage)).toEqual([pending.id]);
  expect(queued(queue)).toEqual([pending.id]);
  first.dispose();
  const second = await open(storage, queue);
  expect(ids(second)).toEqual([pending.id]);
  expect(saved(storage)).toEqual([pending.id]);
  expect(queued(queue)).toEqual([]);
});

it("waits for a send the queue holds, and leaves a write that landed meanwhile", async () => {
  const sending = draft("sending");
  const waiting = draft("waiting");
  const queue = locking(memorySendQueueStorage());
  await queue.write({ insert: [row(sending), row(waiting)] });
  let landed = () => {};
  const held = queue.lock(
    sending.id,
    () =>
      new Promise<void>((resolve) => {
        landed = resolve;
      }),
  );
  const storage = journal();
  const owner = create(storage, queue);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(saved(storage)).not.toContain(sending.id);
  await queue.write({ remove: [sending.id] });
  landed();
  await held;
  await owner.outbox.ready();
  expect(saved(storage)).toEqual([waiting.id]);
  expect(ids(owner)).toEqual([waiting.id]);
});

it("moves a write and the edits that wait on it together, or leaves them all queued", async () => {
  const parent = draft("parent");
  const edit = editOf(parent);
  const existing = Array.from({ length: 255 }, (_, index) => ({
    event: draft(`existing ${index}`),
    delivery: "failed" as const,
  }));
  const queue = memorySendQueueStorage();
  await queue.write({ insert: [row(edit), row(parent)] });
  const full = journal(existing);
  await open(full, queue);
  expect(full.records()).toHaveLength(255);
  expect(queued(queue)).toEqual([parent.id, edit.id].sort());
  const roomy = journal();
  const owner = await open(roomy, queue);
  expect(ids(owner)).toEqual([parent.id, edit.id].sort());
  expect(queued(queue)).toEqual([]);
});

it("discarding a message settles the unsent edits and deletes that wait on it", async () => {
  const parent = draft("parent");
  const edit = editOf(parent);
  const removal = draft("", viewer.pubkey, 5, [["e", edit.id]]);
  const other = draft("other");
  const queue = memorySendQueueStorage();
  await queue.write({
    insert: [
      row(parent, { state: "failed" }),
      row(edit, { state: "failed" }),
      row(removal, { state: "failed" }),
      row(other, { state: "failed" }),
    ],
  });
  const storage = journal();
  const owner = await open(storage, queue);
  const dismissed = vi.fn();
  owner.outbox.observeDismiss((item) => dismissed(item.event.id));
  await owner.outbox.dismiss(parent.id);
  expect(ids(owner)).toEqual([other.id]);
  expect(saved(storage)).toEqual([other.id]);
  expect(dismissed.mock.calls.flat().sort()).toEqual(
    [parent.id, edit.id, removal.id].sort(),
  );
  owner.dispose();
  expect(ids(await open(storage, queue))).toEqual([other.id]);
});

it("a discard removes queued edits another window added after this one loaded", async () => {
  const parent = draft("parent");
  const storage = journal([{ event: parent, delivery: "failed" }]);
  const queue = locking(memorySendQueueStorage());
  const owner = await open(storage, queue);
  const edit = editOf(parent);
  await queue.write({ insert: [row(edit)] });
  await owner.outbox.dismiss(parent.id);
  expect(saved(storage)).toEqual([]);
  expect(queued(queue)).toEqual([]);
});

it("a move waits for the transfer lock and takes an edit queued meanwhile with its message", async () => {
  const parent = draft("parent");
  const queue = locking(memorySendQueueStorage());
  await queue.write({ insert: [row(parent, { state: "failed" })] });
  // Another window adding an edit holds the transfer lock and its message's.
  let release = () => {};
  const adding = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = Promise.all([
    queue.lock(TRANSFER_LOCK, () => adding),
    queue.lock(parent.id, () => adding),
  ]);
  let listed = () => {};
  const listing = new Promise<void>((resolve) => {
    listed = resolve;
  });
  const storage = journal();
  const owner = create(storage, {
    ...queue,
    load: async () => {
      const rows = await queue.load();
      listed();
      return rows;
    },
  });
  await listing;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await queue.write({ insert: [row(editOf(parent))] });
  release();
  await held;
  await owner.outbox.ready();
  expect(saved(storage)).toHaveLength(2);
  expect(queued(queue)).toEqual([]);
});

it("a move the journal's last slot was taken from meanwhile stays queued", async () => {
  const existing = Array.from({ length: 255 }, (_, index) => ({
    event: draft(`existing ${index}`),
    delivery: "failed" as const,
  }));
  const moving = draft("moving");
  const queue = locking(memorySendQueueStorage());
  await queue.write({ insert: [row(moving, { state: "failed" })] });
  const storage = journal(existing);
  // Another window, with nothing queued, loads the same journal.
  const sender = await open(storage.view(), memorySendQueueStorage());
  let release = () => {};
  const held = queue.lock(
    moving.id,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const mover = create(storage.view(), queue);
  sender.outbox.send({ kind: 9, content: "last slot", tags: [["h", "c"]] });
  await vi.waitFor(() => expect(storage.records()).toHaveLength(256));
  release();
  await held;
  await mover.outbox.ready();
  expect(ids(mover)).toHaveLength(255);
  expect(storage.records()).toHaveLength(256);
  expect(queued(queue)).toEqual([moving.id]);
  await expect(open(storage.view(), queue)).resolves.toBeDefined();
});

it("switching builds with discards and retries on each side keeps each message once", async () => {
  const storage = journal();
  const queue = memorySendQueueStorage();
  const everywhere = () => [...saved(storage), ...queued(queue)].sort();
  const expected = new Set<string>();
  for (let round = 0; round < 3; round++) {
    // The newer build sends, retries and discards in its queue only.
    const kept = draft(`kept ${round}`);
    const discarded = draft(`discarded ${round}`);
    const retried = draft(`retried ${round}`);
    await queue.write({
      insert: [kept, discarded, retried].map((event) =>
        row(event, { state: "failed" }),
      ),
    });
    await queue.write({ remove: [discarded.id] });
    const reissued = {
      ...draft(`retried ${round}`),
      created_at: 1_800_000_100,
    };
    reissued.id = getEventHash(reissued);
    await queue.write({
      remove: [retried.id],
      insert: [row(reissued, { state: "failed" })],
    });
    expected.add(kept.id).add(reissued.id);
    // This build moves the rest in, then discards one and retries another.
    const owner = await open(storage, queue);
    expect(ids(owner)).toEqual([...expected].sort());
    expect(everywhere()).toEqual([...expected].sort());
    await owner.outbox.dismiss(kept.id);
    expected.delete(kept.id);
    owner.outbox.retry(reissued.id);
    await vi.waitFor(() =>
      expect(
        storage.records().find((item) => item.event.id === reissued.id)
          ?.delivery,
      ).not.toBe("failed"),
    );
    expect(everywhere()).toEqual([...expected].sort());
    owner.dispose();
  }
});

it("discarding a message removes its unsent edits another window saved in the journal", async () => {
  const parent = draft("parent");
  const storage = journal([{ event: parent, delivery: "failed" }]);
  const owner = await open(storage.view(), memorySendQueueStorage());
  // Another window saves an edit of it after this one loaded.
  const other = storage.view();
  const saved = other.load();
  other.save([...saved, { event: editOf(parent), delivery: "unknown" }]);
  expect(storage.records()).toHaveLength(2);
  await owner.outbox.dismiss(parent.id);
  expect(storage.records()).toEqual([]);
});
