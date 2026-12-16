// @vitest-environment node
import { expect, it, vi } from "vitest";
import { dayStart } from "../../bundled/usage/stats";
import {
  attentionSpend,
  attentionWakes,
  pruneAttentionActivity,
  removeAttentionWakes,
} from "./attention-spend";
import type { Agent, RegisteredAgentType, SessionUsage } from "./service";
import { standaloneSessions } from "./standalone-sessions";
import { fileStore } from "./state";
import {
  localStore,
  recordKey,
  recordText,
  WAKES_PREFIX,
  writeRecord,
} from "./store";

const AGENT = "a".repeat(64);
const OTHER = "b".repeat(64);
const DAY = 86_400_000;
const NOW = new Date(2026, 11, 7, 15).getTime();
const memory = () => {
  const items = new Map<string, string>();
  return localStore({
    get length() {
      return items.size;
    },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    clear: () => items.clear(),
  });
};
const agent = {
  pubkey: AGENT,
  key: AGENT,
  type: "goose",
  place: "here",
} as unknown as Agent;
/** A session whose harness recorded `usd` for its one request at `at`, and
 * the key of the standalone turn that started it, as its type's `usage`
 * reports it. */
const session = (
  id: string,
  at: number,
  usd: number,
  wake?: string,
): SessionUsage => ({
  id,
  ...(wake ? { wake } : {}),
  revision: id,
  gaps: [],
  startedAt: at,
  lastAt: at,
  observations: [
    { at, model: "m", tokens: { output: 1 }, cost: { usd, source: "x" } },
  ],
});
const goose = (usage: RegisteredAgentType["usage"]) =>
  ({ key: "buzz.goose/goose", id: "goose", usage }) as RegisteredAgentType;

it("counts each watch's wakes in the week and forgets older days", async () => {
  const storage = memory();
  let now = NOW - 9 * DAY;
  const wakes = attentionWakes(storage, AGENT, () => now);
  await wakes.add("watch/old");
  now = NOW - DAY;
  await wakes.add("watch/asks");
  now = NOW;
  await wakes.add("watch/asks");
  await wakes.add("watch/daily");
  await attentionWakes(storage, OTHER, () => now).add("watch/asks");
  expect(wakes.count(dayStart(NOW, 6))).toEqual(
    new Map([
      ["watch/asks", 2],
      ["watch/daily", 1],
    ]),
  );
  // The day nine days back was removed by a later add; when the record
  // began is kept.
  expect(
    storage
      .keys()
      .filter((key) => key.startsWith(`${WAKES_PREFIX}${AGENT}`))
      .sort(),
  ).toEqual([
    `${WAKES_PREFIX}${AGENT}:${Math.floor((NOW - DAY) / DAY)}`,
    `${WAKES_PREFIX}${AGENT}:${Math.floor(NOW / DAY)}`,
    `${WAKES_PREFIX}${AGENT}:began`,
  ]);
  expect(await wakes.began()).toBe(NOW - 9 * DAY);
  await removeAttentionWakes(storage, AGENT);
  expect(wakes.count(0).size).toBe(0);
  expect(attentionWakes(storage, OTHER).count(0).get("watch/asks")).toBe(1);
});

it("keeps another copy's removal and records handoffs across restart, then expires the history", async () => {
  const files = new Map<string, string>();
  const open = () =>
    fileStore(
      new Map(files),
      async (key, value) => {
        if (value === null) files.delete(key);
        else files.set(key, value);
      },
      undefined,
      async (key) => files.get(key) ?? null,
      async (prefix) =>
        Object.fromEntries(
          [...files].filter(([key]) => key.startsWith(prefix)),
        ),
    );
  let now = NOW;
  await writeRecord(open(), { pubkey: AGENT, attention: {}, config: {} });
  const owner = attentionWakes(open(), AGENT, () => now);
  const runner = attentionWakes(open(), AGENT, () => now);
  const watch = {
    slug: "watch/asks",
    modifiedAt: 0,
    value: {
      type: "event",
      interest_id: "triage",
      channels: "all",
      kinds: [],
      since: 0,
      enabled: true,
    },
  } as const;
  const firing = runner.activity(watch, { event: "fired", wake: "first" });
  now++;
  await Promise.all([
    firing,
    owner.activity(watch, { event: "removed", actor: "owner" }),
  ]);
  await runner.add(watch.slug, "first");
  // This copy took over from its older snapshot. Its next handoff replaces
  // the shared daily wake count without the runner's earlier wake.
  await owner.add("watch/other", "other-handoff");
  now++;
  await runner.activity(
    { ...watch, slug: "watch/later" },
    {
      event: "fired",
      wake: "second",
    },
  );
  const expected = [
    { event: "fired", id: "later", started_turn: false },
    { event: "removed", actor: "owner", id: "asks", interest_id: "triage" },
    { event: "fired", id: "asks", started_turn: true },
  ];
  expect(await runner.recentActivity()).toMatchObject(expected);
  const storage = open();
  const reopened = attentionWakes(storage, AGENT, () => now);
  expect(await reopened.recentActivity()).toMatchObject(expected);
  // A copy that remained open while the membership was cleared must not
  // write its cached entries back on the next fire for the same day.
  await removeAttentionWakes(storage, AGENT);
  await runner.activity(
    { ...watch, slug: "watch/new" },
    {
      event: "fired",
      wake: "third",
    },
  );
  expect(await reopened.recentActivity()).toMatchObject([
    { event: "fired", id: "new", started_turn: false },
  ]);
  now += 7 * DAY + 1;
  expect(await reopened.recentActivity()).toEqual([]);
  now += DAY;
  await pruneAttentionActivity(storage, now);
  expect([...files.keys()]).not.toEqual(
    expect.arrayContaining([
      expect.stringContaining(`${WAKES_PREFIX}${AGENT}:activity:`),
    ]),
  );
});

it("records a legacy local watch fire before handoff and drops it after a Stable rewrite", async () => {
  const storage = memory();
  const key = recordKey(AGENT);
  const watch = {
    slug: "watch/asks",
    modifiedAt: 0,
    value: {
      type: "event",
      interest_id: "triage",
      channels: "all",
      kinds: [],
      since: 0,
      enabled: true,
    },
  } as const;
  const record = {
    pubkey: AGENT,
    attention: { [watch.slug]: watch },
    config: {},
  };
  const stable = recordText(record);
  await storage.set(key, stable);
  const wakes = attentionWakes(storage, AGENT, () => NOW);
  await wakes.activity(watch, { event: "fired", wake: "before-rewrite" });
  expect(await wakes.recentActivity()).toMatchObject([
    { event: "fired", id: "asks", started_turn: false },
  ]);
  const enabled = { ...record, attentionEnabled: true };
  await writeRecord(storage, enabled);
  expect(await wakes.recentActivity()).toMatchObject([
    { event: "fired", id: "asks", started_turn: false },
  ]);

  // Stable can rewrite the exact same settings without retaining the marker.
  await storage.set(key, recordText(enabled));
  expect(await wakes.recentActivity()).toEqual([]);
  await Promise.all([
    writeRecord(storage, record),
    wakes.activity(watch, { event: "fired", wake: "after-rewrite" }),
  ]);
  expect(await wakes.recentActivity()).toMatchObject([
    { event: "fired", id: "asks", started_turn: false },
  ]);

  await storage.set(key, null);
  await wakes.activity(watch, { event: "fired", wake: "after-leaving" });
  expect(storage.get(key)).toBeNull();
  expect(await wakes.recentActivity()).toEqual([]);
});

it("costs the turns each watch ran on its own, under the watch they ran for", async () => {
  const storage = memory();
  const at = NOW - DAY;
  const wakes = attentionWakes(storage, AGENT, () => at);
  for (const slug of [
    "watch/asks",
    "watch/asks",
    "watch/asks",
    "watch/daily",
    "watch/delivered",
  ])
    await wakes.add(slug);
  // The turns Usage kept the key of, as a runtime records them.
  const kept = standaloneSessions(storage, "goose", AGENT, () => at);
  await kept.add("s1", "watch/asks");
  const usage = vi.fn(async () => [
    // Usage's history began a day before wakes were recorded.
    session("s0", at - DAY, 2, "watch/asks"),
    session("s1", at, 0.5, "watch/asks"),
    session("s2", at, 0.25, "catch-up/asks"),
    session("s3", at, 1, "timer/daily"),
    // A conversation's session: no watch ran it on its own.
    session("conversation", at, 9),
  ]);
  const spend = await attentionSpend(
    storage,
    AGENT,
    agent,
    goose(usage),
    new AbortController().signal,
    NOW,
  );
  expect(spend).toEqual({
    since: Math.floor(dayStart(NOW, 6) / 1000),
    // Wakes before the record began are unknown, not none.
    wakes_since: Math.floor(at / 1000),
    watches: {
      "watch/asks": { wakes: 3, cost_usd: 2.75, cost_turns: 3 },
      "watch/daily": { wakes: 1, cost_usd: 1, cost_turns: 1 },
      // Delivered into a conversation: counted, not priced.
      "watch/delivered": { wakes: 1 },
    },
  });
});

it("keeps the wakes when the cost read fails", async () => {
  const storage = memory();
  await attentionWakes(storage, AGENT, () => NOW).add("watch/asks");
  await standaloneSessions(storage, "goose", AGENT, () => NOW).add(
    "s1",
    "watch/asks",
  );
  const spend = await attentionSpend(
    storage,
    AGENT,
    agent,
    goose(async () => {
      throw new Error("sessions.db is locked");
    }),
    new AbortController().signal,
    NOW,
  );
  expect(spend.watches).toEqual({ "watch/asks": { wakes: 1 } });
  expect(spend.note).toContain("sessions.db is locked");
});

it("reads no cost when no turn in the week kept its watch", async () => {
  const storage = memory();
  await attentionWakes(storage, AGENT, () => NOW).add("watch/asks");
  // Usage off: the session is kept without the key of the turn.
  await standaloneSessions(storage, "goose", AGENT, () => NOW).add("s1");
  // Kept with its key, but long before the week.
  await standaloneSessions(storage, "goose", AGENT, () => NOW - 20 * DAY).add(
    "s0",
    "watch/asks",
  );
  const usage = vi.fn(async () => []);
  const spend = await attentionSpend(
    storage,
    AGENT,
    agent,
    goose(usage),
    new AbortController().signal,
    NOW,
  );
  expect(usage).not.toHaveBeenCalled();
  expect(spend.watches).toEqual({ "watch/asks": { wakes: 1 } });
  expect(spend.note).toBeUndefined();
});

it("stops waiting for a read that never ends when the run ends", async () => {
  const storage = memory();
  await standaloneSessions(storage, "goose", AGENT, () => NOW).add(
    "s1",
    "watch/asks",
  );
  const run = new AbortController();
  const spend = attentionSpend(
    storage,
    AGENT,
    agent,
    // A harness that ignores its signal.
    goose(() => new Promise(() => {})),
    run.signal,
    NOW,
  );
  run.abort(new Error("ended"));
  await expect(spend).rejects.toThrow("ended");
});

it("still reports when the start of counting cannot be saved", async () => {
  const storage = memory();
  const failing = {
    ...storage,
    keys: () => storage.keys(),
    get: (key: string) => storage.get(key),
    set: async () => {
      throw new Error("disk full");
    },
  } as typeof storage;
  const spend = await attentionSpend(
    failing,
    AGENT,
    undefined,
    undefined,
    new AbortController().signal,
    NOW,
  );
  expect(spend.watches).toEqual({});
});

it("returns the wakes at the time limit when a harness ignores its signal", async () => {
  vi.useFakeTimers();
  try {
    const storage = memory();
    await attentionWakes(storage, AGENT, () => NOW).add("watch/asks");
    await standaloneSessions(storage, "goose", AGENT, () => NOW).add(
      "s1",
      "watch/asks",
    );
    const spend = attentionSpend(
      storage,
      AGENT,
      agent,
      goose(() => new Promise(() => {})),
      new AbortController().signal,
      NOW,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await spend;
    expect(result.watches).toEqual({ "watch/asks": { wakes: 1 } });
    expect(result.note).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

it("prices the turns of an agent outside its home community", async () => {
  const storage = memory();
  const away = `${AGENT}@relay.example%3A8443`;
  await standaloneSessions(storage, "goose", away, () => NOW).add(
    "s1",
    "watch/asks",
  );
  const usage = vi.fn(async () => [session("s1", NOW, 1, "watch/asks")]);
  const spend = await attentionSpend(
    storage,
    away,
    { ...agent, key: away } as Agent,
    goose(usage),
    new AbortController().signal,
    NOW,
  );
  expect(usage).toHaveBeenCalled();
  expect(spend.watches["watch/asks"]).toMatchObject({ cost_usd: 1 });
});

it("prices only the turns of the agent's current type", async () => {
  const storage = memory();
  // Kept while the agent was a Goose agent; it is a Codex agent now.
  await standaloneSessions(storage, "goose", AGENT, () => NOW).add(
    "s1",
    "watch/asks",
  );
  const usage = vi.fn(async () => []);
  await attentionSpend(
    storage,
    AGENT,
    { ...agent, type: "codex" } as Agent,
    {
      key: "buzz.codex/codex",
      id: "codex",
      usage,
    } as unknown as RegisteredAgentType,
    new AbortController().signal,
    NOW,
  );
  expect(usage).not.toHaveBeenCalled();
});

it("shares one read between calls that overlap", async () => {
  const storage = memory();
  await standaloneSessions(storage, "goose", AGENT, () => NOW).add(
    "s1",
    "watch/asks",
  );
  let answer: (sessions: SessionUsage[]) => void = () => {};
  const usage = vi.fn(
    () =>
      new Promise<SessionUsage[]>((resolve) => {
        answer = resolve;
      }),
  );
  const call = () =>
    attentionSpend(
      storage,
      AGENT,
      agent,
      goose(usage),
      new AbortController().signal,
      NOW,
    );
  const calls = [call(), call()];
  await vi.waitFor(() => expect(usage).toHaveBeenCalled());
  answer([session("s1", NOW, 1, "watch/asks")]);
  for (const spend of await Promise.all(calls))
    expect(spend.watches["watch/asks"]).toMatchObject({ cost_usd: 1 });
  expect(usage).toHaveBeenCalledTimes(1);
});
