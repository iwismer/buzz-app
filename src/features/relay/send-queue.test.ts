import { getEventHash } from "nostr-tools";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import type { EventData, RelayEvent } from "./events";
import {
  classify,
  contentDeadline,
  createSendQueue,
  DEPENDENCY_EXPIRED,
  EXPIRED_ERROR,
  EXPIRED_RETENTION_MS,
  laneOf,
  LANE_PENDING_MAX,
  type Op,
  PublishNotSent,
  PublishRejected,
  QUEUE_BUDGET_BYTES,
  type SendQueueOptions,
} from "./send-queue";
import { byteSize } from "./budget";
import {
  memorySendQueueStorage,
  type SendQueueStorage,
} from "./send-queue-storage";
import { keypair, signed } from "./testing";

const viewer = keypair();
const NOW = 1_800_000_000_000;
const queues: ReturnType<typeof createSendQueue>[] = [];
beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  for (const queue of queues.splice(0)) queue.dispose();
  vi.useRealTimers();
});

let sent = 0;
function draft(
  content: string,
  channel = "a",
  extra: string[][] = [],
  kind = 9,
  created_at = Math.floor(Date.now() / 1000),
): EventData {
  // Each draft is sent a millisecond after the one before, as the outbox
  // stamps them, so send order never falls back to IDs.
  const ms = extra.some(([name]) => name === "ms")
    ? []
    : [["ms", String(sent++ % 1000)]];
  const event = {
    pubkey: viewer.pubkey,
    kind,
    created_at,
    content,
    tags: [["h", channel], ...ms, ...extra],
  };
  return { ...event, id: getEventHash(event) };
}
/** A row an earlier session saved. */
function imported(event: EventData, fields: Partial<Op> = {}): Op {
  return {
    id: event.id,
    lane: laneOf(event),
    class: "content",
    state: "pending",
    rev: 0,
    attempts: 0,
    nextAttemptAt: 0,
    deadline: contentDeadline(event),
    event,
    createdAt: event.created_at * 1000,
    ...fields,
  };
}
const rows = (storage: ReturnType<typeof memorySendQueueStorage>) =>
  (storage.rows() as Op[]).map((op) => op.id);

function setup({
  storage = memorySendQueueStorage(),
  saved = [],
  found = [],
  journal = new Set<string>(),
  ...rest
}: {
  storage?: SendQueueStorage;
  saved?: readonly Op[];
  found?: readonly RelayEvent[];
  journal?: ReadonlySet<string>;
} & Pick<SendQueueOptions, "holdPublish" | "preparePublish" | "network"> = {}) {
  const sign = vi.fn(async (template: EventData) => signed(viewer, template));
  const publish = vi.fn(
    async (_event: RelayEvent, _signal: AbortSignal): Promise<void> => {},
  );
  const read = vi.fn(async (ids: readonly string[], _signal: AbortSignal) =>
    found.filter((event) => ids.includes(event.id)),
  );
  const seen = vi.fn();
  const purged = vi.fn();
  // Memory storage applies a write before it returns.
  if (saved.length) void storage.write({ insert: saved });
  const queue = createSendQueue({
    viewer: viewer.pubkey,
    writer: { sign, publish },
    storage,
    timeoutMs: 10_000,
    journaled: async (ids) => new Set(ids.filter((id) => journal.has(id))),
    readIds: read,
    onSeen: seen,
    onPurged: purged,
    onChange() {},
    // The longest backoff in each range, so timings are exact.
    random: () => 1,
    ...rest,
  });
  queues.push(queue);
  const state = (id: string) => queue.records().find((op) => op.id === id);
  return { queue, sign, publish, read, seen, purged, state };
}

it("saves a message before publishing it, then lands it as seen", async () => {
  const storage = memorySendQueueStorage();
  const h = setup({ storage });
  const event = draft("hello");
  let atPublish: string[] = [];
  h.publish.mockImplementationOnce(async () => {
    atPublish = rows(storage);
  });
  await h.queue.ready;
  await h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledOnce();
  expect(atPublish).toEqual([event.id]);
  expect(h.seen).toHaveBeenCalledWith(
    expect.objectContaining({ id: event.id }),
    expect.objectContaining({ id: event.id, sig: expect.any(String) }),
    true,
  );
  expect(h.queue.records()).toEqual([]);
  expect(rows(storage)).toEqual([]);
});

it("never publishes a message it could not save; Retry saves it first", async () => {
  const storage = memorySendQueueStorage();
  const write = storage.write.bind(storage);
  storage.write = vi
    .fn(write)
    .mockRejectedValueOnce(new Error("Disk full")) as typeof storage.write;
  const h = setup({ storage });
  await h.queue.ready;
  const event = draft("hello");
  await expect(h.queue.enqueue(event)).rejects.toThrow("Disk full");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.state(event.id)).toMatchObject({
    state: "failed",
    error: expect.stringContaining("Could not save this message"),
  });
  // Held only in memory until a save writes it.
  expect(h.queue.unsaved()).toBe(true);
  h.queue.retry(event.id, () => event);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledOnce();
  expect(h.queue.records()).toEqual([]);
  expect(h.queue.unsaved()).toBe(false);
});

it("sends each conversation in order, and a refusal holds only its own lane", async () => {
  const h = setup();
  await h.queue.ready;
  const first = draft("first", "a");
  const second = draft("second", "a");
  const other = draft("other", "b");
  h.publish.mockRejectedValueOnce(
    new PublishRejected("blocked", "blocked: not allowed"),
  );
  void h.queue.enqueue(first);
  void h.queue.enqueue(second);
  void h.queue.enqueue(other);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish.mock.calls.map(([event]) => event.id)).toEqual([
    first.id,
    other.id,
  ]);
  expect(h.state(first.id)).toMatchObject({ state: "failed", refused: true });
  expect(h.state(second.id)?.state).toBe("pending");
  expect(await h.queue.dismiss(first.id)).toEqual([first.id]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish.mock.calls.at(-1)?.[0].id).toBe(second.id);
});

it.each([
  ["duplicate", new PublishRejected("x", "duplicate: have it"), true, "seen"],
  ["rate limit", new PublishRejected("x", "rate-limited: slow"), true, "retry"],
  ["unsent", new PublishNotSent("offline"), false, "retry"],
  [
    "timeout",
    new DOMException("Delivery timed out", "TimeoutError"),
    true,
    "retry",
  ],
  ["lost connection", new Error("socket closed"), true, "retry"],
  ["block", new PublishRejected("x", "blocked: no"), true, "failed"],
  ["restriction", new PublishRejected("x", "restricted: no"), true, "failed"],
  ["invalid event", new PublishRejected("x", "invalid: bad"), true, "failed"],
  ["local refusal", new Error("Signing failed"), false, "failed"],
] as const)("classifies a %s as %4$s", (_, error, published, outcome) => {
  expect(classify(error, published)).toBe(outcome);
});

it("retries an uncertain outcome with backoff, resending the same signed event", async () => {
  const h = setup();
  await h.queue.ready;
  h.publish
    .mockRejectedValueOnce(new Error("socket closed"))
    .mockRejectedValueOnce(new Error("socket closed"));
  void h.queue.enqueue(draft("hello"));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(999);
  expect(h.publish).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.publish).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1999);
  expect(h.publish).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.publish).toHaveBeenCalledTimes(3);
  expect(h.sign).toHaveBeenCalledOnce();
  const [one, two, three] = h.publish.mock.calls.map(([event]) => event);
  expect(two).toEqual(one);
  expect(three).toEqual(one);
  expect(h.queue.records()).toEqual([]);
});

it("reads an unsent message back once at its deadline, then expires it with its edits", async () => {
  const h = setup();
  await h.queue.ready;
  h.publish.mockRejectedValue(new Error("socket closed"));
  const original = draft("hello");
  const edit = draft("hello!", "a", [["e", original.id]], 40003);
  void h.queue.enqueue(original);
  void h.queue.enqueue(edit);
  await vi.advanceTimersByTimeAsync(contentDeadline(original) - NOW);
  // The edit waited on its original and was never sent, so only the
  // original can be on the relay.
  expect(h.read).toHaveBeenCalledOnce();
  expect(h.read.mock.calls[0]?.[0]).toEqual([original.id]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.state(original.id)).toMatchObject({
    state: "expired",
    error: EXPIRED_ERROR,
  });
  expect(h.state(edit.id)?.state).toBe("expired");
  const sent = h.publish.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.publish).toHaveBeenCalledTimes(sent);
});

it("lands a message the deadline read finds on the relay", async () => {
  const original = draft("hello");
  const echo = signed(viewer, original);
  const h = setup({ found: [echo] });
  await h.queue.ready;
  h.publish.mockRejectedValue(new Error("socket closed"));
  void h.queue.enqueue(original);
  await vi.advanceTimersByTimeAsync(contentDeadline(original) - NOW);
  expect(h.seen).toHaveBeenCalledWith(
    expect.objectContaining({ id: original.id }),
    echo,
    true,
  );
  expect(h.queue.records()).toEqual([]);
});

it("Retry past the deadline sends the message again as a new event", async () => {
  const old = draft("hello", "a", [], 9, Math.floor(NOW / 1000) - 3600);
  const h = setup({
    saved: [imported(old, { state: "expired", error: EXPIRED_ERROR })],
  });
  await h.queue.ready;
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).not.toHaveBeenCalled();
  const next = draft("hello");
  const renew = vi.fn(() => next);
  h.queue.retry(old.id, renew);
  await vi.advanceTimersByTimeAsync(0);
  expect(renew).toHaveBeenCalledExactlyOnceWith(old);
  expect(h.queue.has(old.id)).toBe(false);
  expect(h.publish.mock.calls.map(([event]) => event.id)).toEqual([next.id]);
});

it("keeps an expired message and its edit when the replacement cannot be saved", async () => {
  const at = Math.floor(NOW / 1000) - 3600;
  const old = draft("hello", "a", [], 9, at);
  const edit = draft("hello!", "a", [["e", old.id]], 40003, at);
  const storage = memorySendQueueStorage();
  await storage.write({
    insert: [
      imported(old, { state: "expired", error: EXPIRED_ERROR }),
      imported(edit, { state: "expired", error: EXPIRED_ERROR }),
    ],
  });
  const h = setup({ storage });
  await h.queue.ready;
  const write = storage.write.bind(storage);
  storage.write = vi
    .fn(write)
    .mockRejectedValueOnce(new Error("Disk full")) as typeof storage.write;
  const next = draft("hello");
  h.queue.retry(old.id, () => next);
  await vi.advanceTimersByTimeAsync(0);
  expect(rows(storage).sort()).toEqual([old.id, edit.id].sort());
  expect(h.queue.records().map((op) => op.id)).toEqual([old.id, edit.id]);
  expect(h.publish).not.toHaveBeenCalled();
  // Saved, the edit names the replacement in the same transaction.
  h.publish.mockImplementation(() => new Promise(() => {}));
  h.queue.retry(old.id, () => next);
  await vi.advanceTimersByTimeAsync(0);
  const [replacement, readdressed] = storage.rows() as Op[];
  expect(replacement?.id).toBe(next.id);
  expect(readdressed?.event.tags).toContainEqual(["e", next.id]);
  expect(readdressed?.dependsOn).toBe(next.id);
  expect(rows(storage)).not.toContain(old.id);
  expect(rows(storage)).not.toContain(edit.id);
});

it("checks restored messages with one batched read before sending any", async () => {
  const landed = draft("landed");
  const unsent = draft("unsent", "b");
  const h = setup({
    saved: [
      imported(landed, { dispatched: true }),
      imported(unsent, { dispatched: true }),
    ],
    found: [signed(viewer, landed)],
  });
  await h.queue.ready;
  await vi.advanceTimersByTimeAsync(0);
  expect(h.read).toHaveBeenCalledOnce();
  // Same send time: ID order, which differs per run.
  expect([...(h.read.mock.calls[0]?.[0] ?? [])].sort()).toEqual(
    [landed.id, unsent.id].sort(),
  );
  expect(h.seen).toHaveBeenCalledWith(
    expect.objectContaining({ id: landed.id }),
    expect.objectContaining({ id: landed.id }),
    true,
  );
  expect(h.publish.mock.calls.map(([event]) => event.id)).toEqual([unsent.id]);
});

it("checks again on reconnect and sends what the relay does not have", async () => {
  const h = setup();
  await h.queue.ready;
  h.publish.mockRejectedValueOnce(new Error("socket closed"));
  const event = draft("hello");
  void h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledOnce();
  h.queue.reconnected();
  expect(h.read).toHaveBeenCalledExactlyOnceWith(
    [event.id],
    expect.any(AbortSignal),
  );
  await vi.advanceTimersByTimeAsync(0);
  // Not found, it sends again when its backoff ends.
  expect(h.publish).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.publish).toHaveBeenCalledTimes(2);
  expect(h.queue.records()).toEqual([]);
});

it("reads back a refusal that follows an earlier dispatch, and lands what it finds", async () => {
  const event = draft("hello");
  const echo = signed(viewer, event);
  const h = setup({ found: [echo] });
  await h.queue.ready;
  h.publish
    .mockRejectedValueOnce(new Error("socket closed"))
    .mockRejectedValueOnce(new PublishRejected("blocked"));
  void h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.publish).toHaveBeenCalledTimes(2);
  expect(h.state(event.id)?.state).toBe("failed");
  h.queue.reconnected();
  // The read's own result reaches the queue as an observation first.
  h.queue.observe([echo]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.seen).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: event.id }),
    echo,
    true,
  );
  expect(h.queue.records()).toEqual([]);
});

it("deletes a saved row the journal holds, and sends the rest", async () => {
  const storage = memorySendQueueStorage();
  const moved = draft("moved");
  const kept = draft("kept", "b");
  const h = setup({
    storage,
    saved: [imported(moved), imported(kept)],
    journal: new Set([moved.id]),
  });
  await h.queue.ready;
  await vi.advanceTimersByTimeAsync(0);
  expect(rows(storage)).not.toContain(moved.id);
  expect(h.publish.mock.calls.map(([event]) => event.id)).toEqual([kept.id]);
});

it("bounds unsent messages per conversation, refusing only that conversation", async () => {
  const h = setup();
  await h.queue.ready;
  h.publish.mockImplementation(() => new Promise(() => {}));
  for (let index = 0; index < LANE_PENDING_MAX; index++)
    void h.queue.enqueue(draft(`message ${index}`, "a"));
  expect(() => h.queue.admit(draft("one more", "a"))).toThrow(
    `${LANE_PENDING_MAX} unsent here`,
  );
  expect(() => h.queue.admit(draft("elsewhere", "b"))).not.toThrow();
});

it("bounds the bytes saved per conversation and for the community", async () => {
  const h = setup();
  await h.queue.ready;
  h.publish.mockImplementation(() => new Promise(() => {}));
  const big = "x".repeat(30_000);
  /** Sends into `channel` until a write is refused; returns the refusal. */
  const fill = (channel: string) => {
    for (let index = 0; index < LANE_PENDING_MAX; index++) {
      const event = draft(`${big}${index}`, channel);
      try {
        h.queue.admit(event);
      } catch (error) {
        return String(error);
      }
      void h.queue.enqueue(event);
    }
    return "";
  };
  expect(fill("a")).toContain("this conversation are too large");
  // Another conversation still sends.
  expect(() => h.queue.admit(draft("small", "b"))).not.toThrow();
  for (const channel of ["b", "c", "d", "e"]) fill(channel);
  // The community is full: a conversation with nothing unsent is told so.
  expect(h.queue.unsent("f")).toBe(0);
  expect(() => h.queue.admit(draft(big, "f"))).toThrow(
    "across this community fill",
  );
  const saved = h.queue
    .records()
    .reduce((total, op) => total + byteSize(op), 0);
  expect(saved).toBeLessThanOrEqual(QUEUE_BUDGET_BYTES);
});

it("removes expired messages past retention and announces how many", async () => {
  const old = draft(
    "old",
    "a",
    [],
    9,
    Math.floor((NOW - EXPIRED_RETENTION_MS) / 1000) - 1,
  );
  const h = setup({ saved: [imported(old, { state: "expired" })] });
  await h.queue.ready;
  expect(h.queue.records()).toEqual([]);
  // Announced once the removal is saved.
  expect(h.purged).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.purged).toHaveBeenCalledExactlyOnceWith(1);
});

it("settles a message the relay echoes while it is still sending", async () => {
  const h = setup();
  await h.queue.ready;
  let signal: AbortSignal | undefined;
  h.publish.mockImplementation((_event, abort) => {
    signal = abort;
    return new Promise(() => {});
  });
  const event = draft("hello");
  void h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(0);
  assert.exists(signal);
  const echo = signed(viewer, event);
  h.queue.observe([echo]);
  expect(signal.aborted).toBe(true);
  expect(h.seen).toHaveBeenCalledWith(
    expect.objectContaining({ id: event.id }),
    echo,
    false,
  );
  expect(h.queue.records()).toEqual([]);
});

it("sends nothing for a row another window discarded before publication", async () => {
  const storage = memorySendQueueStorage();
  let prepared!: () => void;
  const h = setup({
    storage,
    preparePublish: () =>
      new Promise((resolve) => {
        prepared = () => resolve(undefined);
      }),
  });
  await h.queue.ready;
  const event = draft("hello");
  await h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(0);
  await storage.write({ remove: [event.id] });
  prepared();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.queue.records()).toEqual([]);
});

it("records each dispatch before publication, so a restart reads it back", async () => {
  const storage = memorySendQueueStorage();
  const h = setup({ storage });
  await h.queue.ready;
  let atPublish: readonly unknown[] = [];
  h.publish.mockImplementation(async () => {
    atPublish = storage.rows();
    return new Promise(() => {});
  });
  await h.queue.enqueue(draft("hello"));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledOnce();
  expect(atPublish).toEqual([expect.objectContaining({ dispatched: true })]);
});

it("a local refusal after an uncertain attempt fails without retrying, and is read back", async () => {
  const event = draft("hello");
  let refuse = false;
  const h = setup({
    preparePublish: async () => {
      if (refuse) throw new Error("Guests cannot post here");
      return undefined;
    },
  });
  await h.queue.ready;
  h.publish.mockRejectedValueOnce(new Error("socket closed"));
  void h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(0);
  refuse = true;
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.state(event.id)).toMatchObject({
    state: "failed",
    dispatched: true,
    error: "Guests cannot post here",
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.publish).toHaveBeenCalledOnce();
  h.queue.reconnected();
  expect(h.read).toHaveBeenCalledExactlyOnceWith(
    [event.id],
    expect.any(AbortSignal),
  );
});

it("an echo during a read-back counts as accepted", async () => {
  const event = draft("hello");
  const echo = signed(viewer, event);
  const h = setup();
  await h.queue.ready;
  h.publish.mockRejectedValueOnce(new Error("socket closed"));
  void h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(0);
  h.read.mockImplementationOnce(() => new Promise(() => {}));
  h.queue.reconnected();
  h.queue.observe([echo]);
  expect(h.seen).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: event.id }),
    echo,
    true,
  );
});

it("a late echo of a failed head frees its lane at once", async () => {
  const first = draft("first");
  const second = draft("second");
  const h = setup();
  await h.queue.ready;
  h.publish
    .mockRejectedValueOnce(new Error("socket closed"))
    .mockRejectedValueOnce(new PublishRejected("blocked"));
  void h.queue.enqueue(first);
  void h.queue.enqueue(second);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.state(first.id)?.state).toBe("failed");
  expect(h.publish).toHaveBeenCalledTimes(2);
  h.queue.observe([signed(viewer, first)]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish.mock.calls.at(-1)?.[0].id).toBe(second.id);
});

it("held sends take no delivery slot and expire unsent at their deadline", async () => {
  const holds = [0, 1, 2].map(() => deferred());
  const held = new Map<string, Promise<void>>();
  const h = setup({ holdPublish: (event) => held.get(event.id) });
  await h.queue.ready;
  h.publish.mockImplementation(() => new Promise(() => {}));
  const chats = holds.map((hold, index) => {
    const event = draft(`new chat ${index}`, `chat-${index}`);
    held.set(event.id, hold.promise);
    void h.queue.enqueue(event);
    return event;
  });
  const other = draft("elsewhere", "other");
  void h.queue.enqueue(other);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish.mock.calls.map(([event]) => event.id)).toEqual([other.id]);
  const [first] = chats;
  assert.exists(first);
  await vi.advanceTimersByTimeAsync(contentDeadline(first) - NOW);
  for (const hold of holds) hold.resolve();
  await vi.advanceTimersByTimeAsync(0);
  const sent = new Set(h.publish.mock.calls.map(([event]) => event.id));
  for (const chat of chats) expect(sent.has(chat.id)).toBe(false);
  for (const chat of chats) expect(h.state(chat.id)?.state).toBe("expired");
});

it("a released hold waits for a free slot", async () => {
  const hold = deferred();
  const chat = draft("new chat", "chat");
  const h = setup({
    holdPublish: (event) => (event.id === chat.id ? hold.promise : undefined),
  });
  await h.queue.ready;
  const pending = [0, 1, 2].map(() => deferred());
  let call = 0;
  h.publish.mockImplementation(() => {
    const next = pending[call++];
    return next ? next.promise : Promise.resolve();
  });
  void h.queue.enqueue(chat);
  for (const index of [0, 1, 2])
    void h.queue.enqueue(draft("busy", `${index}`));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledTimes(3);
  hold.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledTimes(3);
  pending[0]?.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish.mock.calls.at(-1)?.[0].id).toBe(chat.id);
});

it("restores by send time, then ID, with an edit after the message it names", async () => {
  const at = Math.floor(NOW / 1000);
  const later = draft("later", "a", [["ms", "900"]], 9, at);
  const earlier = draft("earlier", "a", [["ms", "100"]], 9, at);
  // Same send time as its target: it still follows it.
  let edit = draft("earlier!", "a", [["e", earlier.id]], 40003, at);
  for (let salt = 0; edit.id > earlier.id; salt++)
    edit = draft(`earlier!${salt}`, "a", [["e", earlier.id]], 40003, at);
  const h = setup({
    saved: [
      imported(later, { createdAt: at * 1000 + 900 }),
      imported(edit, { createdAt: at * 1000 }),
      imported(earlier, { createdAt: at * 1000 + 100 }),
    ],
  });
  h.publish.mockImplementation(async () => {});
  await h.queue.ready;
  await vi.advanceTimersByTimeAsync(0);
  expect(h.queue.records()).toEqual([]);
  expect(h.publish.mock.calls.map(([event]) => event.id)).toEqual([
    earlier.id,
    edit.id,
    later.id,
  ]);
});

it("discarding a message removes its edits in the same write", async () => {
  const storage = memorySendQueueStorage();
  const write = vi.spyOn(storage, "write");
  const h = setup({ storage });
  await h.queue.ready;
  h.publish.mockRejectedValue(new PublishRejected("blocked"));
  const original = draft("hello");
  const edit = draft("hello!", "a", [["e", original.id]], 40003);
  void h.queue.enqueue(original);
  void h.queue.enqueue(edit);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.state(original.id)?.state).toBe("failed");
  write.mockClear();
  expect(await h.queue.dismiss(original.id)).toEqual([original.id, edit.id]);
  expect(write).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ remove: [original.id, edit.id] }),
  );
  expect(rows(storage)).toEqual([]);
  expect(h.queue.records()).toEqual([]);
});

it("waits while offline and sends when the network returns", async () => {
  let online = false;
  let back = () => {};
  const h = setup({
    network: {
      online: () => online,
      subscribe(listener) {
        back = listener;
        return () => {};
      },
    },
  });
  await h.queue.ready;
  await h.queue.enqueue(draft("hello"));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.publish).not.toHaveBeenCalled();
  online = true;
  back();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledOnce();
});

it("never arms a timer past what setTimeout can hold", async () => {
  const far = draft("far", "a", [], 9, 4_000_000_000);
  const timeout = vi.spyOn(globalThis, "setTimeout");
  const h = setup({ saved: [imported(far, { state: "failed" })] });
  await h.queue.ready;
  await vi.advanceTimersByTimeAsync(0);
  for (const [, delay] of timeout.mock.calls)
    expect(delay ?? 0).toBeLessThanOrEqual(2 ** 31 - 1);
  expect(h.publish).not.toHaveBeenCalled();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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
const offline = {
  online: () => false,
  subscribe: () => () => {},
};
const saved = (storage: ReturnType<typeof memorySendQueueStorage>) =>
  storage.rows() as Op[];

it("one window sends a write another is sending only if it did not land", async () => {
  const storage = locking(memorySendQueueStorage());
  const sender = setup({ storage });
  await sender.queue.ready;
  const publication = deferred();
  sender.publish.mockImplementationOnce(() => publication.promise);
  const event = draft("hello");
  await sender.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(0);
  const other = setup({ storage });
  await other.queue.ready;
  await vi.advanceTimersByTimeAsync(0);
  expect(other.publish).not.toHaveBeenCalled();
  publication.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(sender.publish).toHaveBeenCalledOnce();
  expect(other.publish).not.toHaveBeenCalled();
  expect(saved(storage)).toEqual([]);
  expect(other.queue.records()).toEqual([]);
});

it("a discard waits for another window's send, and reports nothing when it lands", async () => {
  const storage = locking(memorySendQueueStorage());
  const sender = setup({ storage });
  await sender.queue.ready;
  const publication = deferred();
  sender.publish.mockImplementationOnce(() => publication.promise);
  const event = draft("hello");
  await sender.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(0);
  const other = setup({ storage, network: offline });
  await other.queue.ready;
  const dismissed = other.queue.dismiss(event.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(saved(storage).map((op) => op.id)).toEqual([event.id]);
  publication.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(await dismissed).toEqual([]);
  expect(saved(storage)).toEqual([]);
  expect(other.queue.records()).toEqual([]);
});

it("a discard of a write another window settled reports nothing and drops it", async () => {
  const storage = memorySendQueueStorage();
  const event = draft("hello");
  const h = setup({
    storage,
    saved: [imported(event, { state: "failed", error: "blocked" })],
  });
  await h.queue.ready;
  await storage.write({ remove: [event.id] });
  expect(await h.queue.dismiss(event.id)).toEqual([]);
  expect(h.queue.records()).toEqual([]);
});

it("Retry of a write another window discarded sends nothing and drops it", async () => {
  const storage = locking(memorySendQueueStorage());
  const event = draft("hello");
  const h = setup({
    storage,
    saved: [imported(event, { state: "failed", error: "blocked" })],
  });
  await h.queue.ready;
  await storage.write({ remove: [event.id] });
  h.queue.retry(event.id, () => event);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.queue.records()).toEqual([]);
  expect(saved(storage)).toEqual([]);
});

it("Retry keeps the dispatch another window recorded", async () => {
  const storage = locking(memorySendQueueStorage());
  const event = draft("hello");
  const failed = imported(event, { state: "failed", error: "blocked" });
  const h = setup({ storage, saved: [failed], network: offline });
  await h.queue.ready;
  const dispatched: Op = { ...failed, dispatched: true };
  await storage.write({ update: [dispatched] });
  h.queue.retry(event.id, () => event);
  await vi.advanceTimersByTimeAsync(0);
  expect(saved(storage)).toMatchObject([
    { id: event.id, state: "pending", dispatched: true },
  ]);
  expect(h.state(event.id)?.dispatched).toBe(true);
});

it("a stale window's Retry cannot replace a message another window replaced", async () => {
  const storage = locking(memorySendQueueStorage());
  const old = draft("hello", "a", [], 9, Math.floor(NOW / 1000) - 3600);
  await storage.write({
    insert: [imported(old, { state: "expired", error: EXPIRED_ERROR })],
  });
  const left = setup({ storage });
  const right = setup({ storage, network: offline });
  await Promise.all([left.queue.ready, right.queue.ready]);
  left.publish.mockImplementation(() => new Promise(() => {}));
  const first = draft("hello", "a", [["ms", "1"]]);
  const second = draft("hello", "a", [["ms", "2"]]);
  left.queue.retry(old.id, () => first);
  await vi.advanceTimersByTimeAsync(0);
  right.queue.retry(old.id, () => second);
  await vi.advanceTimersByTimeAsync(0);
  expect(saved(storage).map((op) => op.id)).toEqual([first.id]);
  expect(right.queue.records()).toEqual([]);
  expect(right.publish).not.toHaveBeenCalled();
});

it("Retry is refused for an edit of an expired message, and changes nothing", async () => {
  const storage = memorySendQueueStorage();
  const at = Math.floor(NOW / 1000) - 3600;
  const old = draft("hello", "a", [], 9, at);
  const edit = draft("hello!", "a", [["e", old.id]], 40003, at);
  const h = setup({
    storage,
    saved: [
      imported(old, { state: "expired", error: EXPIRED_ERROR }),
      imported(edit, { state: "expired", error: EXPIRED_ERROR }),
    ],
  });
  await h.queue.ready;
  const renew = vi.fn(() => edit);
  expect(() => h.queue.retry(edit.id, renew)).toThrow(DEPENDENCY_EXPIRED);
  await vi.advanceTimersByTimeAsync(0);
  expect(renew).not.toHaveBeenCalled();
  expect(saved(storage).map((op) => op.id)).toEqual([old.id, edit.id]);
  expect(h.publish).not.toHaveBeenCalled();
});

it("publishes nothing when the deadline passes while another window holds the write", async () => {
  const storage = locking(memorySendQueueStorage());
  const event = draft("hello", "a", [], 9, Math.floor(NOW / 1000) - 835);
  let online = false;
  let back = () => {};
  const h = setup({
    storage,
    network: {
      online: () => online,
      subscribe(listener) {
        back = listener;
        return () => {};
      },
    },
  });
  await h.queue.ready;
  await h.queue.enqueue(event);
  const holding = deferred();
  void storage.lock(event.id, () => holding.promise);
  online = true;
  back();
  await vi.advanceTimersByTimeAsync(6000);
  holding.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).not.toHaveBeenCalled();
  expect(saved(storage)[0]?.state).toBe("expired");
  expect(saved(storage)[0]?.dispatched).toBeUndefined();
});

it.each(["deadline", "offline"] as const)(
  "publishes nothing when the %s arrives during the dispatch write",
  async (cause) => {
    const base = memorySendQueueStorage();
    const writing = deferred();
    const storage = {
      ...base,
      write: vi.fn(async (change: Parameters<SendQueueStorage["write"]>[0]) => {
        if (change.update?.some((op) => (op as Op).dispatched))
          await writing.promise;
        return base.write(change);
      }),
    };
    let online = true;
    const event = draft("hello", "a", [], 9, Math.floor(NOW / 1000) - 835);
    const h = setup({
      storage,
      network: { online: () => online, subscribe: () => () => {} },
    });
    await h.queue.ready;
    await h.queue.enqueue(event);
    await vi.advanceTimersByTimeAsync(0);
    if (cause === "deadline") vi.setSystemTime(NOW + 6000);
    else online = false;
    writing.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.publish).not.toHaveBeenCalled();
    // Nothing reached the publisher, so it is not uncertain.
    expect(saved(base)[0]?.dispatched).toBeUndefined();
  },
);

it("publishes nothing when the network drops while a held send waits", async () => {
  const storage = memorySendQueueStorage();
  const hold = deferred();
  let online = true;
  const h = setup({
    storage,
    holdPublish: () => hold.promise,
    network: { online: () => online, subscribe: () => () => {} },
  });
  await h.queue.ready;
  const event = draft("hello");
  await h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(0);
  online = false;
  hold.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).not.toHaveBeenCalled();
  expect(saved(storage)[0]).toMatchObject({ id: event.id, state: "pending" });
  expect(saved(storage)[0]?.dispatched).toBeUndefined();
});

it("a refusal whose save fails is saved again, and never published again", async () => {
  const base = memorySendQueueStorage();
  let failures = 1;
  const storage = {
    ...base,
    write: vi.fn(async (change: Parameters<SendQueueStorage["write"]>[0]) => {
      if (
        failures > 0 &&
        change.update?.some((op) => (op as Op).state === "failed")
      ) {
        failures--;
        throw new Error("Disk full");
      }
      return base.write(change);
    }),
  };
  const h = setup({ storage });
  await h.queue.ready;
  h.publish.mockRejectedValue(new PublishRejected("blocked"));
  const event = draft("hello");
  await h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.publish).toHaveBeenCalledOnce();
  expect(saved(base)).toMatchObject([
    { id: event.id, state: "failed", refused: true },
  ]);
  expect(saved(base)[0]?.dispatched).toBeUndefined();
  expect(h.state(event.id)).toMatchObject({ state: "failed", refused: true });
});

it("a delivery whose removal cannot be saved yet shows as seen only once it is", async () => {
  const base = memorySendQueueStorage();
  let failures = 5;
  const storage = {
    ...base,
    write: vi.fn(async (change: Parameters<SendQueueStorage["write"]>[0]) => {
      if (failures > 0 && change.remove?.length) {
        failures--;
        throw new Error("Disk full");
      }
      return base.write(change);
    }),
  };
  const h = setup({ storage });
  await h.queue.ready;
  const event = draft("hello");
  await h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.publish).toHaveBeenCalledOnce();
  expect(h.seen).not.toHaveBeenCalled();
  expect(saved(base)).toMatchObject([{ id: event.id, dispatched: true }]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.publish).toHaveBeenCalledOnce();
  expect(h.seen).toHaveBeenCalledOnce();
  expect(saved(base)).toEqual([]);
  expect(h.queue.records()).toEqual([]);
});

it("without shared locks, a discard read before another window's Retry changes nothing", async () => {
  const base = memorySendQueueStorage();
  const event = draft("hello");
  await base.write({
    insert: [imported(event, { state: "failed", error: "blocked" })],
  });
  const paused = deferred();
  let reached = () => {};
  const reachedWrite = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const storage: SendQueueStorage = {
    ...base,
    async write(change) {
      if (change.remove?.includes(event.id)) {
        reached();
        await paused.promise;
      }
      return base.write(change);
    },
  };
  const left = setup({ storage, network: offline });
  const right = setup({ storage, network: offline });
  await Promise.all([left.queue.ready, right.queue.ready]);
  const dismissed = left.queue.dismiss(event.id);
  await reachedWrite;
  right.queue.retry(event.id, () => event);
  await vi.advanceTimersByTimeAsync(0);
  expect(saved(base)).toMatchObject([{ id: event.id, state: "pending" }]);
  paused.resolve();
  expect(await dismissed).toEqual([]);
  expect(saved(base)).toMatchObject([{ id: event.id, state: "pending" }]);
});

it("closing while a restored send checks its conversation ends it quietly", async () => {
  const base = memorySendQueueStorage();
  const event = draft("hello");
  const reading = deferred();
  const storage: SendQueueStorage = {
    ...base,
    async lane(lane) {
      await reading.promise;
      return base.lane(lane);
    },
  };
  const h = setup({
    storage,
    saved: [imported(event, { signed: signed(viewer, event) })],
  });
  await h.queue.ready;
  await vi.advanceTimersByTimeAsync(0);
  h.queue.dispose();
  reading.resolve();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.publish).not.toHaveBeenCalled();
  expect(saved(base).map((op) => op.id)).toEqual([event.id]);
});

it("an earlier row whose signed copy does not verify never holds its lane", async () => {
  const base = memorySendQueueStorage();
  const bad = draft("bad");
  const copy = signed(viewer, bad);
  await base.write({
    insert: [imported(bad, { signed: { ...copy, sig: "0".repeat(128) } })],
  });
  const h = setup({ storage: base });
  await h.queue.ready;
  const event = draft("later");
  await h.queue.enqueue(event);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish.mock.calls.map(([sent]) => sent.id)).toEqual([event.id]);
});
