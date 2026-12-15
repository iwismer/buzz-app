// The wakes an agent's watches and timers have running, queued or held, as
// wake_list and wake_cancel see them.
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { appClient } from "../../buzz-mcp/app-client";
import type { BuzzClient, Context } from "../../buzz-mcp/client";
import { callSessionTool } from "../../buzz-mcp/session-tools";
import type { WakeSummary } from "./attention-objects";
import { echo, setup, showAttention } from "./service-setup";
import { bot, channel, event, viewer } from "./service-testing";

/** Lets every pending promise chain finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
});
// Services the tests leave running can still log a failed background step
// after the last test; one reaching Vitest as its worker closes fails the run.
afterAll(() => {
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});

it("lists running, queued and due wakes, and cancels a waiting one", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run, emit } = await setup({ identities: [echo] });
  const watch = (interest: string, tags?: Record<string, string[]>) => ({
    type: "event" as const,
    interest_id: interest,
    enabled: true,
    since: 1,
    channels: [channel],
    kinds: [9],
    ...(tags ? { tags } : {}),
  });
  await service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/a": watch("a"),
      "watch/tick": {
        type: "timer",
        interest_id: "a",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  await vi.advanceTimersByTimeAsync(0);
  const pending = new Map<string, () => void>();
  run.mockImplementation(
    ({ trigger }) =>
      new Promise<void>((resolve) => {
        pending.set(
          trigger.type === "watch"
            ? `${trigger.slug}:${trigger.event.content}`
            : trigger.type,
          resolve,
        );
      }),
  );
  emit({
    events: [
      event("e1", { content: "e1", created_at: 101 }),
      event("e2", {
        content: "e2",
        created_at: 102,
        tags: [
          ["h", channel],
          ["t", "b"],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect([...pending.keys()]).toEqual(["watch/a:e1"]));
  // The timer falls due while its Interest is busy.
  await vi.advanceTimersByTimeAsync(60_000);
  const first = run.mock.calls[0]?.[0];
  if (!first) throw new Error("Expected a run");
  const { attention } = first.agent;
  const listed = attention.wakes();
  expect(listed.paused).toBeUndefined();
  expect(listed.wakes).toEqual([
    expect.objectContaining({
      watch: "a",
      interest_id: "a",
      kind: "event",
      state: "running",
      events: [expect.stringMatching(/^e1/)],
      started_at: 1_000,
    }),
    expect.objectContaining({
      watch: "a",
      kind: "event",
      state: "queued",
      events: [expect.stringMatching(/^e2/)],
      reason: "Waits for its Interest's running wake.",
    }),
    expect.objectContaining({
      id: "timer/tick@1060",
      watch: "tick",
      kind: "timer",
      state: "queued",
      due_at: 1_060,
    }),
  ]);
  expect(attention.wakes({ watch: "tick" }).wakes).toHaveLength(1);
  const [running, queued] = listed.wakes as [WakeSummary, WakeSummary];
  expect(() => attention.cancelWake(running.id)).toThrow(/invalid-operation/);
  // Cancelled, the queued event wake never runs.
  expect(attention.cancelWake(queued.id)).toMatchObject({ id: queued.id });
  expect(attention.wakes({ watch: "a" }).wakes).toEqual([
    expect.objectContaining({ id: running.id, state: "running" }),
  ]);
  // Cancelled, the timer's occurrence counts as used and never runs.
  expect(attention.cancelWake("timer/tick@1060")).toMatchObject({
    kind: "timer",
  });
  expect(attention.wakes({ watch: "tick" }).wakes).toEqual([]);
  pending.get("watch/a:e1")?.();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run).toHaveBeenCalledTimes(1);
  expect(attention.wakes().wakes).toEqual([]);
  expect(() => attention.cancelWake(queued.id)).toThrow(/not-found/);
});

it("keeps a timer wake's id into its turn, and lists or spends no timer while attention is off", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run, watching, ctx } = await setup({ identities: [echo] });
  const timer = (prompt: string) => ({
    type: "timer" as const,
    interest_id: "t",
    prompt,
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000,
    max_occurrences: 1,
    expires_at: null,
  });
  await service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/tick": timer("tick"),
      "watch/late": timer("late"),
      "interest/cleanup": {
        type: "interest",
        instructions: "Retire after setup.",
      },
    } as never,
  });
  await vi.advanceTimersByTimeAsync(0);
  const pending: (() => void)[] = [];
  run.mockImplementation(
    () => new Promise<void>((resolve) => pending.push(resolve)),
  );
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  const first = run.mock.calls[0]?.[0];
  if (first?.trigger.type !== "timer") throw new Error("Expected a timer run");
  const ran = first.trigger.slug.replace("watch/", "");
  const waiting = ran === "tick" ? "late" : "tick";
  const { attention } = first.agent;
  const cleanup = await attention.show("interest/cleanup");
  // A runtime can reuse the handle across turns. Its tool transport names
  // the calling session even when the handle came from a different one.
  const session = "timer/cleanup #2";
  const client = appClient(first.agent, {
    attentionSession: session,
    read: async () => new Uint8Array(),
    memories: async () => ({ entries: [], partial: false }),
  });
  await callSessionTool(client, {}, "interest_remove", {
    id: "cleanup",
    expected_state: cleanup.expected_state,
  });
  const history = (await attention.recentActivity?.()) ?? [];
  expect(history).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "cleanup",
        event: "removed",
        actor: "agent",
        session,
      }),
    ]),
  );
  // The running one keeps the id it was listed under; the other waits.
  expect(attention.wakes().wakes).toEqual([
    expect.objectContaining({ id: `timer/${ran}@1060`, state: "running" }),
    expect.objectContaining({ id: `timer/${waiting}@1060`, state: "queued" }),
  ]);
  expect(() => attention.cancelWake(`timer/${ran}@1060`)).toThrow(/running/);
  // Off, its timers are not listed, and none can be cancelled or spent.
  await watching?.dispose();
  await vi.advanceTimersByTimeAsync(0);
  // A turn that is still finishing stays listed as running.
  expect(attention.wakes()).toEqual({
    paused: "Attention is off; no watch or timer wakes.",
    wakes: [expect.objectContaining({ id: `timer/${ran}@1060` })],
  });
  expect(() => attention.cancelWake(`timer/${waiting}@1060`)).toThrow(
    /not-found/,
  );
  for (const release of pending) release();
  await showAttention(ctx, "two");
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() =>
    expect(
      run.mock.calls.some(
        ([{ trigger }]) =>
          trigger.type === "timer" && trigger.slug === `watch/${waiting}`,
      ),
    ).toBe(true),
  );
  for (const release of pending) release();
  await vi.waitFor(async () =>
    expect(await attention.recentActivity?.()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: waiting, event: "completed" }),
        expect.objectContaining({
          id: waiting,
          event: "fired",
          started_turn: true,
        }),
        expect.objectContaining({
          id: waiting,
          event: "removed",
          actor: "automatic",
        }),
      ]),
    ),
  );
});

it("leaves out a wake its watch's removal voided", async () => {
  const { service, run, emit } = await setup({ identities: [echo] });
  const watch = (interest: string, tags?: Record<string, string[]>) => ({
    type: "event" as const,
    interest_id: interest,
    enabled: true,
    since: 1,
    channels: [channel],
    kinds: [9],
    ...(tags ? { tags } : {}),
  });
  await service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/a": watch("a"),
      "watch/b": watch("b", { t: ["b"] }),
    } as never,
  });
  await settle();
  const pending = new Map<string, () => void>();
  run.mockImplementation(
    ({ trigger }) =>
      new Promise<void>((resolve) => {
        if (trigger.type === "watch")
          pending.set(`${trigger.slug}:${trigger.event.content}`, resolve);
      }),
  );
  emit({
    events: [
      event("e1", { content: "e1", created_at: 101 }),
      event("e2", {
        content: "e2",
        created_at: 102,
        tags: [
          ["h", channel],
          ["t", "b"],
        ],
      }),
    ],
  });
  // Watch b heard e2 itself, beside watch a's queued wake for it.
  await vi.waitFor(() =>
    expect([...pending.keys()].sort()).toEqual(["watch/a:e1", "watch/b:e2"]),
  );
  const first = run.mock.calls[0]?.[0];
  if (!first) throw new Error("Expected a run");
  const { attention } = first.agent;
  const [queued] = attention
    .wakes({ watch: "a" })
    .wakes.filter((wake) => wake.state === "queued");
  if (!queued) throw new Error("Expected a queued wake");
  // Removed, watch a's waiting wake never runs, so it is not listed.
  await service.save(bot, { attention: { "watch/a": null } as never });
  await settle();
  // Its running wake still finishes.
  expect(attention.wakes({ watch: "a" }).wakes).toEqual([
    expect.objectContaining({
      state: "running",
      events: [expect.stringMatching(/^e1/)],
    }),
  ]);
  expect(() => attention.cancelWake(queued.id)).toThrow(/not-found/);
  const history = JSON.parse(
    (await callSessionTool(
      { attention } as BuzzClient,
      { channel },
      "watch_show",
      { id: "a" },
    )) as string,
  );
  expect(history).toMatchObject({
    result: "removed",
    removed: { actor: "owner" },
    history: expect.arrayContaining([
      expect.objectContaining({ event: "fired", started_turn: true }),
      expect.objectContaining({ event: "fired", started_turn: false }),
    ]),
  });
  for (const release of pending.values()) release();
});

it("keeps the watch and Interest removals visible from a different session using the same Interest", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { run, emit } = await setup({ identities: [echo] });
  const sourceRoot = "d".repeat(64);
  const session = async (root: string, turn: number) => {
    emit({
      events: [
        event(root, {
          pubkey: viewer,
          created_at: 1_000,
          tags: [["p", bot]],
        }),
      ],
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(turn));
    const handle = run.mock.calls[turn - 1]?.[0].agent;
    if (!handle) throw new Error("Expected the agent to run");
    const context: Context = { channel, root, sourceRoot };
    return async (
      name: string,
      args: Record<string, unknown>,
      scope = context,
    ) =>
      JSON.parse(
        (await callSessionTool(
          { attention: handle.attention } as BuzzClient,
          scope,
          name,
          args,
        )) as string,
      );
  };
  const deliveryRoot = "a".repeat(64);
  const first = await session(deliveryRoot, 1);
  const removerRoot = "b".repeat(64);
  const second = await session(removerRoot, 2);
  const otherRemoverRoot = "c".repeat(64);
  const third = await session(otherRemoverRoot, 3);
  const absence = "object-v1:absent";
  const interest = await first("interest_set", {
    id: "shared",
    instructions: "Watch the release.",
    expected_state: absence,
  });
  const timer = {
    interest: "shared",
    type: "timer",
    prompt: "Check the release.",
    interval_secs: 86_400,
    expected_state: absence,
  };
  const watch = await first("watch_add", {
    ...timer,
    id: "release",
    channel,
    root: removerRoot,
  });
  const moved = await first("watch_update", {
    id: "release",
    root: deliveryRoot,
    expected_state: watch.expected_state,
  });
  const independent = await first("watch_add", {
    ...timer,
    id: "independent",
  });
  const channelWatch = await first("watch_add", {
    ...timer,
    id: "channel-level",
    channel,
  });
  await expect(
    second("watch_remove", {
      id: "release",
      expected_state: absence,
      reason: "An unconfirmed attempt",
    }),
  ).rejects.toThrow(/conflict/);
  await second("watch_remove", {
    id: "release",
    expected_state: moved.expected_state,
    reason: "Release shipped",
  });
  await second("watch_remove", {
    id: "independent",
    expected_state: independent.expected_state,
  });
  await second("watch_remove", {
    id: "channel-level",
    expected_state: channelWatch.expected_state,
  });
  await third("interest_remove", {
    id: "shared",
    expected_state: interest.expected_state,
    reason: "Tracking is complete",
  });

  const removal = {
    event: "removed",
    actor: "agent",
    channel,
    root: sourceRoot,
    at: expect.any(Number),
  };
  const watchRemoval = {
    ...removal,
    invocation_root: removerRoot,
    id: "release",
    interest_id: "shared",
    reason: "Release shipped",
  };
  const shown = await second("watch_show", {
    id: "release",
    interest: "shared",
  });
  expect(shown).toMatchObject({
    result: "removed",
    object: null,
    expected_state: absence,
    removed: watchRemoval,
  });
  expect(shown.history).toHaveLength(1);
  expect(shown.removed).not.toHaveProperty("delivery");
  expect(await first("interest_show", { id: "shared" })).toMatchObject({
    result: "removed",
    object: null,
    expected_state: absence,
    removed: {
      ...removal,
      id: "shared",
      invocation_root: otherRemoverRoot,
      reason: "Tracking is complete",
    },
    history: expect.arrayContaining([expect.objectContaining(watchRemoval)]),
  });
  expect(await first("watch_list", { interest: "shared" })).toMatchObject({
    watches: [
      {
        id: "release",
        type: "timer",
        status: "removed",
        removed: watchRemoval,
      },
    ],
  });
  expect(await second("watch_list", { interest: "shared" })).toMatchObject({
    watches: [],
  });
  expect(
    await second(
      "watch_list",
      { interest: "shared" },
      {
        channel,
        root: removerRoot,
        sourceRoot,
        wholeChannel: true,
      },
    ),
  ).toMatchObject({ watches: [] });
  expect(
    await first(
      "watch_list",
      { interest: "shared" },
      { channel, topLevel: true },
    ),
  ).toMatchObject({
    watches: [{ id: "channel-level", status: "removed" }],
  });
  const explicit = await second("watch_list", {
    interest: "shared",
    status: "removed",
  });
  expect(explicit.watches).toHaveLength(3);
  expect(explicit.watches).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "release", status: "removed" }),
      expect.objectContaining({ id: "independent", status: "removed" }),
      expect.objectContaining({ id: "channel-level", status: "removed" }),
    ]),
  );
  expect(
    await first("watch_show", { id: "release", interest: "other" }),
  ).toMatchObject({ result: "not-found" });
  expect(JSON.stringify(shown)).not.toContain("Check the release.");
});
