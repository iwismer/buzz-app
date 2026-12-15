import { randomBytes } from "node:crypto";
import { expect, test } from "./playwright-test.mjs";
import { previewFixtures } from "./vite-server.mjs";
import { watchPageErrors } from "./page-errors.mjs";

// Windows of one account and community over the browser's real IndexedDB
// and Web Locks. Each case interleaves two windows and asserts what both
// stores committed, never what a callback saw.
let fixtures;
test.beforeAll(async () => {
  fixtures = await previewFixtures(["tests/browser/outbox-windows.html"]);
});
test.afterAll(async () => {
  await fixtures?.close();
});

async function windows(context, count = 2) {
  const key = randomBytes(32).toString("hex");
  const pages = [];
  for (let index = 0; index < count; index++) {
    const page = await context.newPage();
    watchPageErrors(page);
    if (process.env.OUTBOX_DEBUG)
      page.on("console", (message) => console.log(index, message.text()));
    await page.goto(
      `${fixtures.origin}/tests/browser/outbox-windows.html?key=${key}`,
    );
    await page.waitForFunction(() => !!window.outboxWindow);
    pages.push((method, ...args) =>
      page.evaluate(
        ([name, values]) => window.outboxWindow[name](...values),
        [method, args],
      ),
    );
  }
  return pages;
}
const ids = (rows) => rows.map((row) => row.id).sort();

test("Retry waits for a move that holds the write, and sends nothing once it moved", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  const old = await a("event", "hello", { age: 3600 });
  await a("seedQueue", [
    await a("row", old, { state: "expired", error: "Not sent." }),
  ]);
  await a("open");
  // An earlier build moving it holds the transfer lock and its lock.
  await b("lock", "send-queue");
  await b("lock", old.id);
  await a("retry", old.id);
  await expect.poll(() => b("waiting", "send-queue")).toBe(true);
  await b("saveJournal", [{ event: old, delivery: "failed" }]);
  const disk = await a("disk");
  expect(ids(disk.queue)).toEqual([old.id]);
  // The move removes the queue copy, then lets go.
  await b("removeQueue", [old.id]);
  await b("unlock", old.id);
  await b("unlock", "send-queue");
  await expect.poll(async () => (await a("disk")).queue).toEqual([]);
  expect(await a("published")).toEqual([]);
  expect(ids((await a("disk")).journal)).toEqual([old.id]);
});

test("Retry after another build saved the write in the journal but stopped before removing it sends nothing", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  const old = await a("event", "hello", { age: 3600 });
  await a("seedQueue", [
    await a("row", old, { state: "expired", error: "Not sent." }),
  ]);
  await a("open");
  await b("saveJournal", [{ event: old, delivery: "failed" }]);
  await a("retry", old.id);
  await expect.poll(async () => (await a("disk")).queue).toEqual([]);
  expect(await a("published")).toEqual([]);
  expect(ids((await a("disk")).journal)).toEqual([old.id]);
  // Shown once, as the journal holds it.
  expect(await a("view")).toEqual([
    { id: old.id, delivery: "failed", error: undefined },
  ]);
});

test("a stale window's Retry past the deadline reads back a dispatched write instead of sending a new one", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  // Room before its deadline for the first window's two attempts.
  const late = await a("event", "hello", { age: 825 });
  await a("seedQueue", [
    await a("row", late, { state: "failed", attempts: 1, error: "blocked" }),
  ]);
  await a("open");
  // The stale window hears nothing of the other's attempts.
  await b("open", { quiet: true });
  // One window retries: the relay takes it but the reply is lost, then the
  // next attempt is refused.
  await a("plan", "lost", "reject");
  await b("plan", "reject");
  await a("retry", late.id);
  await expect
    .poll(async () => (await a("disk")).queue[0])
    .toMatchObject({ state: "failed", attempts: 3, dispatched: true });
  await a("close");
  // Past the deadline, the other window retries it.
  const deadline = (late.created_at + 840) * 1000;
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, deadline - Date.now() + 200)),
  );
  await b("retry", late.id);
  await expect.poll(async () => (await b("disk")).queue).toEqual([]);
  // It read the original back: no new copy was published anywhere.
  expect(await b("relay")).toEqual([late.id]);
  for (const id of await b("published")) expect(id).toBe(late.id);
});

test("Retry of an expired write an attempt dispatched lands it when the relay has it, and sends no new copy", async ({
  context,
}) => {
  const [a] = await windows(context);
  const old = await a("event", "hello", { age: 3600 });
  await a("seedQueue", [
    await a("row", old, {
      state: "expired",
      attempts: 3,
      dispatched: true,
      error: "Not sent.",
    }),
  ]);
  await a("deliver", old);
  await a("open");
  await a("retry", old.id);
  await expect.poll(async () => (await a("disk")).queue).toEqual([]);
  expect(await a("published")).toEqual([]);
  expect(await a("relay")).toEqual([old.id]);
});

test("Retry of an expired message leaves an edit another window discarded discarded", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  const parent = await a("event", "hello", { age: 3600 });
  const edit = await a("event", "hello!", {
    age: 3600,
    kind: 40003,
    target: parent.id,
  });
  await a("seedQueue", [
    await a("row", parent, { state: "expired", error: "Not sent." }),
    await a("row", edit, { state: "expired", error: "Not sent." }),
  ]);
  await a("open");
  await b("open");
  await a("dismiss", edit.id);
  expect(ids((await a("disk")).queue)).toEqual([parent.id]);
  // The replacement stays sending, in whichever window sends it, so what
  // was saved can be read.
  await a("plan", "hold");
  await b("plan", "hold");
  await b("retry", parent.id);
  await expect
    .poll(async () => (await a("holding")) || (await b("holding")))
    .toBe(true);
  const { queue } = await b("disk");
  expect(queue.map((row) => row.kind)).toEqual([9]);
  expect(queue[0].id).not.toBe(parent.id);
  expect([...(await a("published")), ...(await b("published"))]).toEqual([
    queue[0].id,
  ]);
});

test("a window waiting to send a write publishes nothing once another window saved its refusal", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  await a("open");
  await a("plan", "hold");
  const id = await a("send", "hello");
  await expect.poll(() => a("holding")).toBe(true);
  await b("open");
  await expect.poll(() => b("waiting", id)).toBe(true);
  await a("release", "reject");
  await expect
    .poll(async () => (await a("disk")).queue[0])
    .toMatchObject({ id, state: "failed", refused: true });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(await b("published")).toEqual([]);
  expect((await b("disk")).queue[0]).toMatchObject({
    state: "failed",
    refused: true,
  });
});

test("a conversation waits behind an unsent message another build saves in the journal, and sends once it is discarded", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  await a("open");
  // An earlier build, in another window, saves a failed message here.
  const earlier = await b("event", "earlier", { age: 10 });
  await b("saveJournal", [{ event: earlier, delivery: "failed" }]);
  await expect.poll(() => a("unsent", "c")).toBe(1);
  const later = await a("send", "later");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(await a("published")).toEqual([]);
  expect(await a("unsent", "c")).toBe(2);
  // It discards the earlier message there.
  await b("saveJournal", [], []);
  await expect.poll(() => a("published")).toEqual([later]);
  await expect.poll(() => a("unsent", "c")).toBe(0);
  expect((await a("disk")).queue).toEqual([]);
});

test("discarding a queued message removes an edit another window queued, and nothing sends after a restart", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  await a("open");
  await a("plan", "reject");
  const parent = await a("send", "hello");
  await expect
    .poll(async () => (await a("disk")).queue[0]?.state)
    .toBe("failed");
  await b("open");
  await b("send", "hello!", { target: parent });
  await expect.poll(async () => (await b("disk")).queue.length).toBe(2);
  await a("dismiss", parent);
  expect((await a("disk")).queue).toEqual([]);
  await b("close");
  await b("open");
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await b("published")).toEqual([]);
  expect((await b("disk")).queue).toEqual([]);
});

test("discarding a journal message removes an edit another window queued", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  const parent = await a("event", "hello", { age: 10 });
  await a("saveJournal", [{ event: parent, delivery: "failed" }]);
  await a("open");
  await b("open");
  await b("send", "hello!", { target: parent.id });
  await expect.poll(async () => (await b("disk")).queue.length).toBe(1);
  await a("dismiss", parent.id);
  expect(await a("disk")).toEqual({ journal: [], queue: [] });
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await b("published")).toEqual([]);
});

test("a message waits behind a journal message another build saved without telling this window", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  await a("open");
  const earlier = await b("event", "earlier", { age: 10 });
  await b("writeJournalQuietly", [{ event: earlier, delivery: "failed" }]);
  await a("send", "later");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  // Read again under the lock right before dispatch.
  expect(await a("published")).toEqual([]);
  expect((await a("disk")).queue).toHaveLength(1);
  expect(await a("unsent", "c")).toBe(2);
});

test("a journal save that would pass the pending bound with another window's records commits nothing", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  await a("fillJournal", 255);
  await a("open");
  // Another window takes the last slot after this one loaded, before this
  // one hears of it.
  const last = await b("event", "last", { channel: "elsewhere", age: 5 });
  await b("writeJournalQuietly", [{ event: last, delivery: "failed" }]);
  expect((await a("disk")).journal).toHaveLength(256);
  const target = await a("event", "target");
  await a("react", target.id);
  await expect
    .poll(async () =>
      (await a("view")).find((item) => item.error === "Outbox storage is full"),
    )
    .toBeTruthy();
  expect((await a("disk")).journal).toHaveLength(256);
  // Both builds still open what is saved.
  await a("close");
  await a("open");
});

test("a journal message another window discards leaves this window, which then sends the next one", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  const head = await a("event", "head", { age: 10 });
  await a("saveJournal", [{ event: head, delivery: "failed" }]);
  await a("open");
  await b("open");
  const later = await b("send", "later");
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect([...(await a("published")), ...(await b("published"))]).toEqual([]);
  expect(await b("unsent", "c")).toBe(2);
  await a("dismiss", head.id);
  // Either window may send it now; it goes once.
  await expect
    .poll(async () => [...(await a("published")), ...(await b("published"))])
    .toEqual([later]);
  expect((await b("view")).map((item) => item.id)).not.toContain(head.id);
  await expect.poll(() => b("unsent", "c")).toBe(0);
  expect(await b("disk")).toEqual({ journal: [], queue: [] });
});

test("a stale Retry of a journal message another window removed publishes nothing", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  const head = await a("event", "head", { age: 10 });
  await a("saveJournal", [{ event: head, delivery: "failed" }]);
  await b("open");
  const later = await b("send", "later");
  // Removed without telling this window.
  await a("removeJournalQuietly", [head.id]);
  await b("retry", head.id);
  await expect.poll(() => b("published")).toEqual([later]);
  expect(await b("relay")).toEqual([later]);
  expect((await b("view")).map((item) => item.id)).not.toContain(head.id);
});

test("a journal message another window saves shows here and counts", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  await a("open");
  const head = await b("event", "head", { age: 10 });
  await b("saveJournal", [{ event: head, delivery: "failed" }]);
  await expect
    .poll(async () => (await a("view")).map((item) => item.delivery))
    .toEqual(["failed"]);
  expect(await a("unsent", "c")).toBe(1);
});

test("a refusal another window saves holds this window's next message in that conversation", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  await a("open");
  // It never hears of the refusal; it reads the conversation before sending.
  await b("open", { quiet: true });
  await a("plan", "reject");
  const refused = await a("send", "first");
  await expect
    .poll(async () => (await a("disk")).queue[0]?.state)
    .toBe("failed");
  const later = await b("send", "later");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(await b("published")).toEqual([]);
  expect(ids((await b("disk")).queue)).toEqual([refused, later].sort());
  // The read showed it here too.
  await expect.poll(() => b("unsent", "c")).toBe(2);
});

test("a delivery whose removal fails is saved later, and published once", async ({
  context,
}) => {
  const [a] = await windows(context);
  await a("open");
  await a("failWrites", 2, "delete");
  const sent = await a("send", "hello");
  await expect.poll(() => a("published")).toEqual([sent]);
  await expect
    .poll(async () => (await a("disk")).queue, { timeout: 15_000 })
    .toEqual([]);
  expect(await a("published")).toEqual([sent]);
  // Nothing is left to send after a restart.
  await a("close");
  await a("open");
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await a("published")).toEqual([sent]);
});

test("a refusal whose save fails is saved again, and never published again", async ({
  context,
}) => {
  const [a] = await windows(context);
  await a("open");
  await a("plan", "reject");
  // Its saving, signed copy and dispatch writes succeed; the refusal's
  // fails once.
  await a("failWrites", 1, "put", 3);
  const sent = await a("send", "hello");
  await expect.poll(() => a("published")).toEqual([sent]);
  await expect
    .poll(async () => (await a("disk")).queue[0])
    .toMatchObject({ id: sent, state: "failed", refused: true });
  expect(await a("published")).toEqual([sent]);
});

test("an edit waits while another window holds the message it changes, and is refused once that is gone", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  await a("open");
  await a("plan", "reject");
  const target = await a("send", "hello");
  await expect
    .poll(async () => (await a("disk")).queue[0]?.state)
    .toBe("failed");
  // Another build moving it holds its lock.
  await b("lock", target);
  await a("send", "hello!", { target });
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect((await a("disk")).queue).toHaveLength(1);
  await b("unlock", target);
  await expect.poll(async () => (await a("disk")).queue).toHaveLength(2);
  // A later edit of a discarded message is refused.
  await a("dismiss", target);
  expect((await a("disk")).queue).toEqual([]);
  await a("send", "again", { target });
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect((await a("disk")).queue).toEqual([]);
});

test("an echo during an expired Retry's read settles it, and no new copy is sent", async ({
  context,
}) => {
  const [a] = await windows(context);
  const old = await a("event", "hello", { age: 3600 });
  await a("seedQueue", [
    await a("row", old, {
      state: "expired",
      attempts: 2,
      dispatched: true,
      error: "Not sent.",
    }),
  ]);
  await a("open");
  await a("holdReads", true);
  await a("retry", old.id);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await a("echo", old);
  await a("releaseReads");
  await expect.poll(async () => (await a("disk")).queue).toEqual([]);
  expect(await a("published")).toEqual([]);
  expect(await a("relay")).toEqual([old.id]);
});

test("discarding a journal message removes its edit another window saved in the journal", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  const parent = await a("event", "hello", { age: 10 });
  await a("saveJournal", [{ event: parent, delivery: "failed" }]);
  await a("open");
  const edit = await b("event", "hello!", {
    age: 5,
    kind: 40003,
    target: parent.id,
  });
  await b("writeJournalQuietly", [{ event: edit, delivery: "unknown" }]);
  await a("dismiss", parent.id);
  expect(await a("disk")).toEqual({ journal: [], queue: [] });
});

test("rows saved with a malformed revision can still be discarded", async ({
  context,
}) => {
  const [a] = await windows(context);
  const one = await a("event", "one", { channel: "x" });
  const two = await a("event", "two", { channel: "y" });
  await a("seedQueue", [
    await a("row", one, { state: "failed", rev: -1, error: "blocked" }),
    await a("row", two, { state: "failed", rev: 1.5, error: "blocked" }),
  ]);
  await a("open");
  await a("dismiss", one.id);
  await a("dismiss", two.id);
  expect((await a("disk")).queue).toEqual([]);
});

test("a failed attempt's backoff holds in every window", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  await a("open");
  await b("open");
  await a("plan", "drop");
  await b("plan", "drop");
  await a("send", "hello");
  await expect
    .poll(async () => [
      ...(await a("publishedAt")),
      ...(await b("publishedAt")),
    ])
    .toHaveLength(2);
  const times = [...(await a("publishedAt")), ...(await b("publishedAt"))]
    .map(([, at]) => at)
    .sort((x, y) => x - y);
  // The first backoff waits at least half a second, whichever window sends.
  expect(times[1] - times[0]).toBeGreaterThanOrEqual(450);
});

test("a read-back landing whose removal fails is removed later and never published", async ({
  context,
}) => {
  const [a] = await windows(context);
  const sent = await a("event", "hello", { age: 30 });
  await a("seedQueue", [
    await a("row", sent, { state: "pending", attempts: 1, dispatched: true }),
  ]);
  await a("deliver", sent);
  await a("failWrites", 2, "delete");
  await a("open");
  await expect
    .poll(async () => (await a("disk")).queue, { timeout: 15_000 })
    .toEqual([]);
  expect(await a("published")).toEqual([]);
  await a("close");
  await a("open");
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await a("published")).toEqual([]);
});

test("a seen message made unresolved again cannot take a slot another window filled", async ({
  context,
}) => {
  const [a, b] = await windows(context);
  await a("fillJournal", 255);
  const seen = await a("event", "seen", { channel: "done", age: 60 });
  await a("saveJournal", [{ event: seen, delivery: "seen" }]);
  await a("holdJournal");
  const last = await b("event", "last", { channel: "elsewhere", age: 5 });
  await b("saveJournal", [{ event: last, delivery: "failed" }]);
  expect(await a("promoteHeld", seen.id)).toContain("Outbox storage is full");
  const { journal } = await a("disk");
  expect(journal.filter((item) => item.delivery !== "seen")).toHaveLength(256);
});

test("a journal handle never hears its own save, and hears another's", async ({
  context,
}) => {
  const [a] = await windows(context);
  expect(await a("notices")).toEqual({ own: 0, other: 1 });
});
