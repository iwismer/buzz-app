// @vitest-environment jsdom
import { Context, Service } from "@deepseek-ai/cordis";
import { render, screen } from "@testing-library/react";
import { createElement, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionRequest } from "../../features/decisions/service";
import type { MentionPlacer } from "../../features/agents/mention-placement";
import type { RelayEvent } from "../../features/relay/events";
import { communityDestination } from "../../features/communities/destination";
import { relayPartition } from "../../features/relay/partition";
import { threadReference } from "../../features/relay/thread-reference";
import { bundledPlugins } from "..";
import * as plugin from ".";
import manifest from "./manifest.json";
import { ELSEWHERE_NOTE, EXPECTS_KEY, pickWho, WHERE_KEYS } from "./where";

const hex = (c: string) => c.repeat(64);
const OWNER = hex("a");
const ART = hex("c");
const MBOT = hex("b");
const PAT = hex("f");
const CH = "chan-1";
const EARLIER = hex("1");

type WhereAnswer = {
  place?: "working" | "shared";
  ask_elsewhere?: number;
  ask_top?: number;
  ask_thread?: number;
  moved_on?: number;
  target?: string;
};

function start() {
  let live:
    | ((batch: { events: unknown[]; channelId?: string }) => void)
    | undefined;
  const history = [
    {
      id: EARLIER,
      kind: 9,
      pubkey: PAT,
      created_at: 100,
      tags: [["h", CH]],
      content: "the build broke on main",
    },
    {
      id: hex("2"),
      kind: 9,
      pubkey: ART,
      created_at: 101,
      tags: [["h", CH]],
      content: "looking",
    },
  ];
  const profileMap = new Map([
    [OWNER, { name: "baxen" }],
    [PAT, { name: "Pat" }],
  ]);
  const session = {
    viewer: OWNER,
    subscribeLive(listener: typeof live) {
      live = listener;
      return () => (live = undefined);
    },
    channels: {
      window: () => undefined,
      list: () => ({
        channels: [
          {
            id: CH,
            name: "work",
            channelType: "stream",
            members: [OWNER, MBOT, ART, PAT],
          },
        ],
      }),
    },
    read: vi.fn(
      async (_filters?: unknown, _opts?: { signal?: AbortSignal }) => history,
    ),
    profiles: {
      snapshot: () => profileMap,
      subscribe: () => () => {},
    },
    ownerMentions: {
      confirmedOwnerSends: (_place: unknown, ids: readonly string[]) => ids,
      /** Sends a send gate's rewrite left notifying no one. */
      quieted: new Set<string>(),
      quietedOwnerSends(_place: unknown, ids: readonly string[]) {
        return ids.filter((id) => this.quieted.has(id));
      },
    },
  };
  const RELAY_AUTHOR = hex("9");
  const agent = (
    pubkey: string,
    name: string,
    extra: { key?: string; relay?: string; owner?: string } = {},
  ) => ({
    key: extra.key ?? pubkey,
    pubkey,
    name,
    owner: extra.owner ?? OWNER,
    place: "here",
    relay: extra.relay ?? "wss://relay.example",
  });
  const agents = [agent(MBOT, "mbot"), agent(ART, "ART")];
  const running = [...agents];
  const calls: DecisionRequest[] = [];
  const decideSignals: (AbortSignal | undefined)[] = [];
  /** Mentions the plugin delivered, as the host took them. */
  const delivered: { key: string; event: RelayEvent; note?: string }[] = [];
  const state = {
    down: false,
    /** How long Jev takes to answer. */
    delayMs: 0,
    where: {} as WhereAnswer,
    who: { ART: 0.84, mbot: 0.1 } as Record<string, number>,
    deliverable: new Set<string>([MBOT, ART]),
    deliverResult: { status: "delivered" } as
      | { status: "delivered" }
      | { status: "dropped"; reason: string },
  };
  const primaryRelay = {
    snapshot: () => ({
      status: "ready",
      session,
      viewer: OWNER,
      origin: "wss://relay.example",
    }),
    subscribe: () => () => {},
  };
  let selectedRelay: {
    snapshot(): Record<string, unknown>;
    subscribe(listener: () => void): () => void;
  } = primaryRelay;
  const boundRelays = new Map<string, typeof selectedRelay>();
  /** Placers registered now; each is removed with the scope that added it. */
  const placers = new Set<MentionPlacer>();
  const deliverMention = async (
    key: string,
    event: RelayEvent,
    options: { note?: string } = {},
  ) => {
    delivered.push({ key, event, ...options });
    return state.deliverResult;
  };
  class Agents extends Service {
    constructor(ctx: Context) {
      super(ctx, "agents");
    }
    snapshot = () => ({ agents, running });
    deliverMention = deliverMention;
    canDeliverMention = (key: string) => state.deliverable.has(key);
    relay = (key: string) => boundRelays.get(key) ?? primaryRelay;
    addTool = vi.fn();
    registerMentionPlacement(placer: MentionPlacer) {
      this.ctx.effect(() => {
        placers.add(placer);
        return () => void placers.delete(placer);
      });
    }
  }
  const root = new Context();
  root.provide("relay", {
    snapshot: () => selectedRelay.snapshot(),
    subscribe: (listener: () => void) => selectedRelay.subscribe(listener),
  } as never);
  const agentsService = new Agents(root);
  root.provide("decisions", {
    async decide(
      request: DecisionRequest,
      options?: Readonly<{ signal?: AbortSignal }>,
    ) {
      calls.push(request);
      decideSignals.push(options?.signal);
      if (state.delayMs)
        await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      if (options?.signal?.aborted)
        return { outcome: "failed", backend: "jev", reason: "cancelled" };
      if (state.down)
        return { outcome: "failed", backend: "jev", reason: "service_error" };
      const w = {
        ask_elsewhere: 0.02,
        ask_top: 0.02,
        ask_thread: 0.02,
        moved_on: 0.05,
        place: "shared",
        target: "new",
        ...state.where,
      };
      const answers = Object.fromEntries(
        Object.entries(request.questions).map(([key, q]) => {
          if (key === "place")
            return [
              key,
              {
                type: "choice",
                choice: w.place,
                confidence: 0.9,
                probabilities: {
                  working: w.place === "working" ? 0.9 : 0.1,
                  shared: w.place === "working" ? 0.1 : 0.9,
                },
              },
            ];
          if (q.type === "choice")
            return [
              key,
              {
                type: "choice",
                choice: w.target,
                confidence: 0.8,
                probabilities: {},
              },
            ];
          return [
            key,
            {
              type: "yes_no",
              probability:
                key in w
                  ? w[key as keyof typeof w]
                  : (state.who[key] ?? (key === EXPECTS_KEY ? 0.9 : 0)),
            },
          ];
        }),
      );
      return { outcome: "answered", backend: "jev", model: "jev", answers };
    },
  } as never);
  const actions: {
    id: string;
    matches: (message: { id: string }, session: unknown) => boolean;
    subscribe?: (listener: () => void) => () => void;
    marker?: ComponentType<{ message: { id: string }; session: unknown }>;
  }[] = [];
  root.provide("conversation", {
    registerMessageAction: (action: (typeof actions)[number]) =>
      void actions.push(action),
  } as never);
  const cards: { id: string; component: ComponentType }[] = [];
  root.provide("settingsCards", {
    register: (card: { id: string; component: ComponentType }) =>
      void cards.push(card),
  } as never);
  // As the plugin runtime loads a module.
  const fiber = root.plugin({
    name: manifest.id,
    inject: plugin.inject,
    apply: (ctx: Context) => plugin.apply(ctx),
  });
  /** Registers a decisions provider, as the decisions service says it. */
  let withdraw: (() => void) | undefined;
  const provider = {
    add() {
      withdraw = root.provide("decisionsAnswerable", { version: 1 });
    },
    async remove() {
      withdraw?.();
      withdraw = undefined;
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
  const clientFor = (
    pubkey = ART,
    options: {
      key?: string;
      owner?: string;
      memberOf?: readonly string[];
      open?: readonly string[];
      relayAuthor?: string | undefined;
    } = {},
  ) => {
    const memberOf = new Set(options.memberOf ?? [CH]);
    const open = new Set(options.open ?? []);
    const authority =
      "relayAuthor" in options ? options.relayAuthor : RELAY_AUTHOR;
    return {
      key: options.key ?? pubkey,
      pubkey,
      owner: options.owner ?? OWNER,
      relayAuthor: authority,
      async query(filters: readonly Record<string, unknown>[]) {
        const out: Record<string, unknown>[] = [];
        for (const filter of filters) {
          const kinds = (filter.kinds as number[] | undefined) ?? [];
          const ids = (filter["#d"] as string[] | undefined) ?? [];
          for (const id of ids) {
            if (kinds.includes(39002) && memberOf.has(id))
              out.push({
                id: hex("d"),
                kind: 39002,
                pubkey: authority,
                created_at: 100,
                content: "",
                sig: "",
                tags: [
                  ["d", id],
                  ["p", pubkey],
                ],
              });
            if (kinds.includes(39000))
              out.push({
                id: hex("e"),
                kind: 39000,
                pubkey: authority,
                created_at: 100,
                content: "",
                sig: "",
                tags: [["d", id], [open.has(id) ? "public" : "private"]],
              });
          }
        }
        return out;
      },
    };
  };
  const send = async (event: Record<string, unknown>) => {
    live?.({
      events: [
        {
          kind: 9,
          pubkey: OWNER,
          created_at: Math.floor(Date.now() / 1000),
          content: "",
          ...event,
        },
      ],
      channelId: CH,
    });
    await vi.waitFor(() => expect(calls.length + skipped()).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  let skipCount = 0;
  const skipped = () => skipCount;
  const place = (
    event: Record<string, unknown>,
    signal = new AbortController().signal,
    options: { agent?: string; channel?: string } = {},
  ) => {
    const placer = [...placers][0];
    if (!placer) throw new Error("No placer registered");
    return placer.place(
      {
        agent: options.agent ?? ART,
        channel: options.channel ?? CH,
        event: { kind: 9, pubkey: OWNER, created_at: 200, ...event } as never,
      },
      signal,
    );
  };
  /** Where the `index`th delivered mention lands, as the host places it: a
   * thread reply in its thread, a top-level one where the hook says, else a
   * thread on it. */
  const landed = async (index: number) => {
    const d = delivered[index];
    if (!d) throw new Error("Nothing delivered");
    const thread = threadReference(d.event);
    if (thread) return { root: thread.rootId };
    const placer = [...placers][0];
    const answer = placer
      ? ((await placer.place(
          { agent: d.key, channel: CH, event: d.event } as never,
          new AbortController().signal,
        )) as { topLevel?: true; root?: string } | undefined)
      : undefined;
    if (answer?.topLevel) return { topLevel: true };
    return { root: answer?.root ?? d.event.id };
  };
  return {
    send,
    place,
    landed,
    /** The `smart_routing_log` tool the plugin added. */
    tool: () => {
      const added = agentsService?.addTool.mock.calls.at(-1)?.[0] as
        | { call(...args: unknown[]): Promise<string> }
        | undefined;
      if (!added) throw new Error("No log tool");
      return added;
    },
    clientFor,
    agent,
    agents,
    running,
    boundRelays,
    selectRelay(next: typeof selectedRelay) {
      selectedRelay = next;
    },
    calls,
    decideSignals,
    delivered,
    state,
    skip: () => skipCount++,
    fiber,
    provider,
    placers,
    cards,
    actions,
    session,
    live: () => live,
  };
}
/** A plugin started with a decisions provider already registered. */
async function setup() {
  const f = start();
  f.provider.add();
  await f.fiber.await();
  return f;
}

const top = (id: string, content: string, tags: string[][] = []) => ({
  id: hex(id),
  content,
  tags: [["h", CH], ...tags],
});
const whoKeys = (request: DecisionRequest | undefined) =>
  Object.keys(request?.questions ?? {}).filter(
    (key) =>
      key !== EXPECTS_KEY && !(WHERE_KEYS as readonly string[]).includes(key),
  );

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("smart routing", () => {
  it("in a thread: who only, no where questions, delivered as a mention that stays in that thread", async () => {
    const f = await setup();
    await f.send(
      top("3", "and add a test", [
        ["e", EARLIER, "", "root"],
        ["e", EARLIER, "", "reply"],
      ]),
    );
    await vi.waitFor(() => expect(f.delivered).toHaveLength(1));
    expect(WHERE_KEYS.some((key) => key in (f.calls[0]?.questions ?? {}))).toBe(
      false,
    );
    // The owner's own message, as if they had tagged the agent.
    expect(f.delivered[0]).toMatchObject({ key: ART, event: { id: hex("3") } });
    expect(f.delivered[0]?.note).toContain("Jev picked you (84%)");
    await expect(f.landed(0)).resolves.toEqual({ root: EARLIER });
  });

  it("a tagged reply in a thread is never placed and asks Jev nothing", async () => {
    const f = await setup();
    await expect(
      f.place(
        top("3", "@ART and this", [
          ["e", EARLIER, "", "reply"],
          ["p", ART],
        ]),
      ),
    ).resolves.toBeUndefined();
    expect(f.calls).toHaveLength(0);
  });

  it("top level, untagged: one request for who + where, woken at the top level of a working conversation", async () => {
    const f = await setup();
    f.state.where = { place: "working" };
    await f.send(top("4", "is it done?"));
    await vi.waitFor(() => expect(f.delivered).toHaveLength(1));
    expect(f.calls).toHaveLength(1);
    expect(whoKeys(f.calls[0])).toEqual(["mbot", "ART"]);
    // The host asks the hook, which answers from that decision: no second
    // Jev call.
    await expect(f.landed(0)).resolves.toEqual({ topLevel: true });
    expect(f.calls).toHaveLength(1);
  });

  it("doesn't pick anyone for a message a send gate quieted to no one, while an untagged one still routes", async () => {
    const f = await setup();
    f.state.where = { place: "working" };
    // The owner addressed Art; a send gate turned that into a reference.
    const quiet = top("q", "@Art is it done?", [["mention", ART]]);
    f.session.ownerMentions.quieted.add(quiet.id);
    f.live()?.({
      events: [
        {
          kind: 9,
          pubkey: OWNER,
          created_at: Math.floor(Date.now() / 1000),
          ...quiet,
        },
      ],
      channelId: CH,
    });
    await vi.waitFor(async () => {
      const log = JSON.parse(await f.tool().call(f.clientFor(), {}, {}));
      expect(log.entries[0]).toMatchObject({
        status: "skipped",
        reason: "a send gate quieted everyone it addressed",
      });
    });
    expect(f.calls).toHaveLength(0);
    expect(f.delivered).toHaveLength(0);
    // The same text the owner sent untagged, a reference included, routes.
    await f.send(top("u", "Art: is it done?", [["mention", ART]]));
    await vi.waitFor(() => expect(f.delivered).toHaveLength(1));
    expect(f.calls).toHaveLength(1);
  });

  it("a shared space threads on the message; a moved-on follow-up goes to the earlier message's thread", async () => {
    const f = await setup();
    await f.send(top("5", "who owns the flaky suite?"));
    await vi.waitFor(() => expect(f.delivered).toHaveLength(1));
    await expect(f.landed(0)).resolves.toEqual({ root: hex("5") });
    f.state.where = { place: "working", moved_on: 0.95, target: "m1" };
    await f.send(top("6", "back to Pat's note: did the build pass?"));
    await vi.waitFor(() => expect(f.delivered).toHaveLength(2));
    await expect(f.landed(1)).resolves.toEqual({ root: EARLIER });
    // Under the stricter moved-on line, it stays at the top level.
    f.state.where = { place: "working", moved_on: 0.85, target: "m1" };
    await f.send(top("7", "back to it"));
    await vi.waitFor(() => expect(f.delivered).toHaveLength(3));
    await expect(f.landed(2)).resolves.toEqual({ topLevel: true });
    expect(f.calls).toHaveLength(3);
  });

  it("tagged at the top level: where only, placed through the hook, and agents tagged together share one decision", async () => {
    const f = await setup();
    f.state.where = { place: "working" };
    const event = top("8", "@ART @mbot status?", [
      ["p", ART],
      ["p", MBOT],
    ]);
    const [first, second] = await Promise.all([f.place(event), f.place(event)]);
    expect(first).toEqual({ topLevel: true });
    expect(second).toEqual({ topLevel: true });
    expect(f.calls).toHaveLength(1);
    expect(whoKeys(f.calls[0])).toEqual([]);
    expect(JSON.parse(f.calls[0]?.state ?? "{}").new_message.tags).toEqual([
      "mbot",
      "ART",
    ]);
    expect(f.delivered).toHaveLength(0);
    // The untagged flow leaves tagged messages to the hook.
    await f.send(event).catch(() => {});
    expect(f.calls).toHaveLength(1);
  });

  it("an ask for another place keeps the place and adds the note", async () => {
    const f = await setup();
    f.state.where = { place: "shared", ask_elsewhere: 0.92 };
    await expect(
      f.place(top("9", "@ART post it in #release-notes", [["p", ART]])),
    ).resolves.toEqual({
      root: hex("9"),
      note: ELSEWHERE_NOTE,
    });
  });

  it("Jev down: nothing delivered for an untagged message, no placement for a tagged one", async () => {
    const f = await setup();
    f.state.down = true;
    await expect(
      f.place(top("a", "@ART is it done?", [["p", ART]])),
    ).resolves.toBeUndefined();
    await f.send(top("b", "is it done?"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.calls).toHaveLength(2);
    expect(f.delivered).toHaveLength(0);
  });

  it("stops waiting for Jev at 800ms when placing a tagged message, keeps today's place, and counts the timeout", async () => {
    const f = await setup();
    f.state.where = { place: "working" };
    f.state.delayMs = 900;
    const started = Date.now();
    await expect(
      f.place(top("e", "@ART is it done?", [["p", ART]])),
    ).resolves.toBeUndefined();
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(790);
    expect(waited).toBeLessThan(1000);
    const tool = f.tool();
    const log = JSON.parse(await tool.call(f.clientFor(), {}, {}));
    expect(log.timeouts).toMatchObject({
      placeMs: 800,
      place: { asked: 1, timedOut: 1 },
    });
    expect(log.entries[0]).toMatchObject({
      flow: "where",
      status: "failed",
      reason: "Jev timeout",
    });
  });

  it("shares the 800ms placement deadline across context loading and Jev, falling back to cached context", async () => {
    const f = await setup();
    f.state.where = { place: "working" };
    f.session.channels.window = () =>
      ({
        status: "loading",
        hasMore: true,
        rows: [
          {
            id: EARLIER,
            authorId: PAT,
            createdAt: 100,
            content: "cached timeline note",
            mentions: [],
          },
        ],
      }) as never;
    const readSignals: AbortSignal[] = [];
    f.session.read.mockImplementation(
      (_filters: unknown, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal) readSignals.push(opts.signal);
        return new Promise(() => {});
      },
    );

    const fastStart = Date.now();
    await expect(
      f.place(top("f", "@ART is it done?", [["p", ART]])),
    ).resolves.toEqual({ topLevel: true });
    expect(Date.now() - fastStart).toBeLessThan(800);
    expect(readSignals[0]?.aborted).toBe(true);
    expect(f.calls[0]?.state).toContain("cached timeline note");

    // Slow relay + slow Jev still stops at the shared 800ms deadline.
    f.state.delayMs = 600;
    const slowStart = Date.now();
    await expect(
      f.place(top("1", "@ART still waiting?", [["p", ART]])),
    ).resolves.toBeUndefined();
    const slowWaited = Date.now() - slowStart;
    expect(slowWaited).toBeGreaterThanOrEqual(790);
    expect(slowWaited).toBeLessThan(1000);
    const log = JSON.parse(await f.tool().call(f.clientFor(), {}, {}));
    expect(log.entries[0]).toMatchObject({
      flow: "where",
      status: "failed",
      reason: "Jev timeout",
    });
  });

  it("honors the placement hook abort signal without recording a placement, while letting a surviving co-tagged caller finish", async () => {
    const f = await setup();
    f.state.where = { place: "working" };
    let readSignal: AbortSignal | undefined;
    f.session.read.mockImplementationOnce(
      (_filters: unknown, opts?: { signal?: AbortSignal }) => {
        readSignal = opts?.signal;
        return new Promise(() => {});
      },
    );

    const aborted = new AbortController();
    const pending = f.place(
      top("2", "@ART check", [["p", ART]]),
      aborted.signal,
    );
    setTimeout(() => aborted.abort(), 40);
    const started = Date.now();
    await expect(pending).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
    expect(readSignal?.aborted).toBe(true);
    expect(f.calls).toHaveLength(0);
    await vi.waitFor(async () => {
      const log = JSON.parse(await f.tool().call(f.clientFor(), {}, {}));
      expect(log.entries[0]).toMatchObject({
        flow: "where",
        status: "failed",
        reason: "placement cancelled",
      });
    });

    // Two agents tagged together: aborting one caller does not cancel the other.
    f.state.delayMs = 80;
    const event = top("3", "@ART @mbot status?", [
      ["p", ART],
      ["p", MBOT],
    ]);
    const first = new AbortController();
    const second = new AbortController();
    setTimeout(() => first.abort(), 20);
    const [a, b] = await Promise.all([
      f.place(event, first.signal),
      f.place(event, second.signal),
    ]);
    expect(a).toBeUndefined();
    expect(b).toEqual({ topLevel: true });
  });

  it("a Jev-picked agent and a tagged agent end up in the same place for the same message", async () => {
    for (const where of [
      { place: "working" },
      { place: "shared" },
      { place: "working", moved_on: 0.95, target: "m1" },
      { place: "shared", ask_top: 0.9 },
      { place: "working", ask_thread: 0.9 },
    ] as const) {
      const f = await setup();
      f.state.where = where;
      await f.send(top("c", "the message"));
      await vi.waitFor(() => expect(f.delivered).toHaveLength(1));
      const picked = await f.landed(0);
      // A fresh plugin, so the tagged flow decides on its own.
      const g = await setup();
      g.state.where = where;
      const { note: _note, ...tagged } =
        ((await g.place(top("c", "the message", [["p", ART]]))) as
          | { note?: string }
          | undefined) ?? {};
      expect(tagged, JSON.stringify(where)).toEqual(picked);
    }
  });

  it("ships off by default", () => {
    const bundled = bundledPlugins.find(
      (entry) => entry.manifest.id === manifest.id,
    );
    if (!bundled) throw new Error("Smart routing is not bundled");
    expect(bundled.enabledByDefault).toBe(false);
    expect("requires" in manifest).toBe(false);
  });

  it("with no provider it starts, does nothing and says why; a provider turns routing on, and removing it turns it off", async () => {
    const f = start();
    await f.fiber.await();
    // Active, not failed or waiting: the plugin runtime's ACTIVE state.
    expect(f.fiber.state).toBe(2);
    expect(f.placers.size).toBe(0);
    expect(f.live()).toBeUndefined();
    const card = f.cards.find((entry) => entry.id === "status");
    if (!card) throw new Error("No settings card");
    render(createElement(card.component));
    expect(screen.getByText("Needs a decisions provider")).toBeTruthy();

    // A provider registered later: the hook and the watch come up.
    f.provider.add();
    await vi.waitFor(() => expect(f.placers.size).toBe(1));
    expect(f.live()).toBeDefined();
    expect(await screen.findByText("Routing your messages")).toBeTruthy();
    f.state.where = { place: "working" };
    await f.send(top("d", "is it done?"));
    await vi.waitFor(() => expect(f.delivered).toHaveLength(1));

    // The last provider goes: both are removed, and messages go where they
    // always have.
    await f.provider.remove();
    expect(f.placers.size).toBe(0);
    expect(f.live()).toBeUndefined();
    expect(await screen.findByText("Needs a decisions provider")).toBeTruthy();
    expect(f.calls).toHaveLength(1);
    expect(f.delivered).toHaveLength(1);
  });

  it("shows a quiet marker only for picked messages (with undelivered status), while keeping inspection on every routed message", async () => {
    const f = await setup();
    const action = f.actions.find((entry) => entry.id === "smart-routing");
    if (!action?.marker) throw new Error("No marker registered");
    const Marker = action.marker;

    // Picked and delivered: marker renders with no hover title.
    const notified = vi.fn();
    const stop = action.subscribe?.(notified);
    expect(action.matches({ id: hex("1") }, f.session)).toBe(false);
    f.state.where = { place: "working" };
    await f.send(top("1", "check this"));
    await vi.waitFor(() => expect(f.delivered).toHaveLength(1));
    expect(notified).toHaveBeenCalled();
    stop?.();
    expect(action.matches({ id: hex("1") }, f.session)).toBe(true);
    const picked = render(
      createElement(Marker, { message: { id: hex("1") }, session: f.session }),
    );
    const pickedMark = screen.getByRole("img", { name: "Routed to ART" });
    expect(pickedMark.getAttribute("title")).toBeNull();
    picked.unmount();

    // Picked but undelivered: marker flags delivery failure.
    f.state.deliverResult = { status: "dropped", reason: "offline" };
    await f.send(top("2", "try again"));
    await vi.waitFor(() => expect(f.delivered).toHaveLength(2));
    const failed = render(
      createElement(Marker, { message: { id: hex("2") }, session: f.session }),
    );
    expect(
      screen.getByRole("img", { name: "Routed to ART, not delivered" }),
    ).toBeTruthy();
    failed.unmount();

    // Tagged placement and below-threshold none stay silent in the timeline
    // but remain inspectable via the message action.
    await f.place(top("3", "@ART hi", [["p", ART]]));
    expect(action.matches({ id: hex("3") }, f.session)).toBe(true);
    const placed = render(
      createElement(Marker, { message: { id: hex("3") }, session: f.session }),
    );
    expect(placed.container.firstChild).toBeNull();
    placed.unmount();

    f.state.who = { ART: 0.2, mbot: 0.1, [EXPECTS_KEY]: 0.1 };
    await f.send(top("4", "just thinking aloud"));
    await vi.waitFor(() =>
      expect(action.matches({ id: hex("4") }, f.session)).toBe(true),
    );
    const none = render(
      createElement(Marker, { message: { id: hex("4") }, session: f.session }),
    );
    expect(none.container.firstChild).toBeNull();
    none.unmount();
  });

  it("enforces account, community, and channel read access on smart_routing_log", async () => {
    const f = await setup();
    f.state.where = { place: "working" };
    await f.send(top("a", "private channel secret"));
    await vi.waitFor(() => expect(f.delivered).toHaveLength(1));

    // A member of the channel reads its entry.
    const memberLog = JSON.parse(
      await f.tool().call(f.clientFor(ART, { memberOf: [CH] }), {}, {}),
    );
    expect(memberLog.entries).toHaveLength(1);
    expect(memberLog.entries[0]?.snippet).toContain("private channel secret");

    // An agent in the same community without read access to that private channel sees nothing.
    const outsiderLog = JSON.parse(
      await f
        .tool()
        .call(
          f.clientFor(MBOT, { memberOf: ["other-chan"] }),
          {},
          { channel_id: CH },
        ),
    );
    expect(outsiderLog.entries).toEqual([]);
    expect(outsiderLog.timeouts.whoAndWhere.asked).toBe(0);

    // An explicitly open channel is readable without membership.
    const openLog = JSON.parse(
      await f
        .tool()
        .call(f.clientFor(MBOT, { memberOf: [], open: [CH] }), {}, {}),
    );
    expect(openLog.entries).toHaveLength(1);

    // Without a trusted relay authority, the tool fails closed.
    const unverifiedLog = JSON.parse(
      await f
        .tool()
        .call(
          f.clientFor(ART, { memberOf: [CH], relayAuthor: undefined }),
          {},
          {},
        ),
    );
    expect(unverifiedLog.entries).toEqual([]);

    // An agent in another community sees none of this community's entries.
    const otherKey = `other:${ART}`;
    f.running.push(
      f.agent(ART, "ART", { key: otherKey, relay: "wss://other.example" }),
    );
    const otherCommunityLog = JSON.parse(
      await f
        .tool()
        .call(f.clientFor(ART, { key: otherKey, memberOf: [CH] }), {}, {}),
    );
    expect(otherCommunityLog.entries).toEqual([]);
  });

  it("resolves placement using the agent's bound relay when another community is selected", async () => {
    const f = await setup();
    const OTHER_CH = "chan-community-a";
    const keyA = `a:${ART}`;
    f.running.push(
      f.agent(ART, "ART", { key: keyA, relay: "wss://community-a.example" }),
    );
    const sessionA = {
      viewer: OWNER,
      scope: `https://community-a.example:${OWNER}`,
      channels: {
        window: () => undefined,
        list: () => ({
          channels: [
            {
              id: OTHER_CH,
              name: "community-a-work",
              channelType: "stream",
              members: [OWNER, ART],
            },
          ],
        }),
      },
      read: vi.fn(async () => [
        {
          id: hex("7"),
          kind: 9,
          pubkey: PAT,
          created_at: 100,
          tags: [["h", OTHER_CH]],
          content: "community A history",
        },
      ]),
      profiles: {
        snapshot: () => new Map([[OWNER, { name: "baxen" }]]),
        subscribe: () => () => {},
      },
    };
    f.boundRelays.set(keyA, {
      snapshot: () => ({
        status: "ready",
        session: sessionA,
        viewer: OWNER,
        origin: "wss://community-a.example",
      }),
      subscribe: () => () => {},
    });
    // The owner currently has community B selected (which does not have OTHER_CH).
    f.selectRelay({
      snapshot: () => ({
        status: "ready",
        session: {
          viewer: OWNER,
          scope: `https://community-b.example:${OWNER}`,
          channels: { window: () => undefined, list: () => ({ channels: [] }) },
          read: vi.fn(async () => []),
          profiles: { snapshot: () => new Map(), subscribe: () => () => {} },
        },
        viewer: OWNER,
        origin: "wss://community-b.example",
      }),
      subscribe: () => () => {},
    });
    f.state.where = { place: "working" };

    const result = await f.place(
      {
        id: hex("8"),
        content: "@ART status in A?",
        tags: [
          ["h", OTHER_CH],
          ["p", ART],
        ],
      },
      new AbortController().signal,
      { agent: keyA, channel: OTHER_CH },
    );
    expect(result).toEqual({ topLevel: true });
    expect(sessionA.read).toHaveBeenCalled();
    expect(f.calls[0]?.community).toBe("wss://community-a.example");
    expect(f.calls[0]?.state).toContain("community A history");
  });

  it("cancels sleeping retries and aborts decision signals when the provider scope ends, even if restored immediately", async () => {
    const f = await setup();
    f.state.where = { place: "working" };
    f.state.deliverResult = { status: "dropped", reason: "unavailable" };

    await f.send(top("5", "check this please"));
    await vi.waitFor(() => expect(f.delivered).toHaveLength(1));

    // Withdraw and immediately restore the provider while the first retry sleeps.
    await f.provider.remove();
    f.provider.add();
    await vi.waitFor(() => expect(f.placers.size).toBe(1));

    // The old decision's retry is cancelled and records routing stopped.
    await vi.waitFor(async () => {
      const log = JSON.parse(await f.tool().call(f.clientFor(), {}, {}));
      expect(log.entries[0]?.wake).toBe("dropped: routing stopped");
    });
    expect(f.delivered).toHaveLength(1);

    // An in-flight placement's decision signal also aborts when the scope ends.
    f.state.delayMs = 500;
    const pending = f.place(top("6", "@ART hold on", [["p", ART]]));
    await vi.waitFor(() => expect(f.decideSignals.length).toBeGreaterThan(1));
    const inFlightSignal = f.decideSignals.at(-1);
    expect(inFlightSignal?.aborted).toBe(false);
    await f.provider.remove();
    expect(inFlightSignal?.aborted).toBe(true);
    await expect(pending).resolves.toBeUndefined();
  });

  it("ranks the owner's agents that can't be woken here, and wakes no one when one of them wins", async () => {
    const f = await setup();
    f.state.who = { ART: 0.84, mbot: 0.72 };
    f.state.deliverable.delete(ART);
    await f.send(top("7", "who can take this?"));
    await vi.waitFor(() => expect(f.calls).toHaveLength(1));
    expect(whoKeys(f.calls[0]).sort()).toEqual(["ART", "mbot"]);
    // The owner's agent elsewhere, at the top level with no hint.
    f.state.who = { ART: 0.3, mbot: 0.9 };
    f.state.deliverable.add(ART);
    f.state.deliverable.delete(MBOT);
    await f.send(top("8", "mbot, can you check staging?"));
    await vi.waitFor(async () => {
      const log = JSON.parse(await f.tool().call(f.clientFor(ART), {}, {}));
      expect(log.entries.map((e: { status: string }) => e.status)).toEqual([
        "none",
        "none",
      ]);
    });
    expect(f.delivered).toHaveLength(0);
  });

  it("wakes no lone agent on a weak yes", async () => {
    const f = await setup();
    for (const list of [f.agents, f.running])
      list.splice(
        list.findIndex((agent) => agent.pubkey === MBOT),
        1,
      );
    f.state.who = { ART: 0.2, [EXPECTS_KEY]: 0.95 };
    await f.send(top("8", "mbot, can you check staging?"));
    await vi.waitFor(() => expect(f.calls).toHaveLength(1));
    expect(whoKeys(f.calls[0])).toEqual(["ART"]);
    await vi.waitFor(async () => {
      const log = JSON.parse(await f.tool().call(f.clientFor(ART), {}, {}));
      expect(log.entries[0]?.status).toBe("none");
    });
    expect(f.delivered).toHaveLength(0);
  });

  it("skips routing when the owner's agents don't all fit in one request", async () => {
    const f = await setup();
    const extra = Array.from({ length: 25 }, (_, n) =>
      f.agent((n + 10).toString(16).padStart(2, "0").repeat(32), `bot${n}`),
    );
    f.running.push(...extra);
    const members = [OWNER, MBOT, ART, ...extra.map((agent) => agent.pubkey)];
    f.session.channels.list = () =>
      ({
        channels: [{ id: CH, name: "work", channelType: "stream", members }],
      }) as never;
    f.live()?.({
      events: [
        {
          ...top("4", "who has this?"),
          kind: 9,
          pubkey: OWNER,
          created_at: Math.floor(Date.now() / 1000),
        },
      ],
      channelId: CH,
    });
    await vi.waitFor(async () => {
      const log = JSON.parse(await f.tool().call(f.clientFor(ART), {}, {}));
      expect(log.entries[0]?.status).toBe("skipped");
    });
    expect(f.calls).toHaveLength(0);
    expect(f.delivered).toHaveLength(0);
  });
  describe("an untagged reply in a thread", () => {
    const inThread = (id: string, content: string, tags: string[][] = []) =>
      top(id, content, [
        ["e", EARLIER, "", "root"],
        ["e", EARLIER, "", "reply"],
        ...tags,
      ]);
    const reply = (id: string, pubkey: string, s: number, p: string) => ({
      ...inThread(id, `reply ${id}`, [["p", p]]),
      kind: 9,
      pubkey,
      created_at: s,
    });
    /** Pat's thread root, then `replies` from the relay. */
    const thread = async (replies: ReturnType<typeof reply>[]) => {
      const f = await setup();
      f.session.read.mockResolvedValue([
        {
          id: EARLIER,
          kind: 9,
          pubkey: PAT,
          created_at: 100,
          tags: [["h", CH]],
          content: "please review the plan",
        },
        ...replies,
      ] as never);
      return f;
    };
    const entry = async (f: Awaited<ReturnType<typeof setup>>) => {
      await vi.waitFor(async () => {
        const log = JSON.parse(await f.tool().call(f.clientFor(ART), {}, {}));
        expect(log.entries[0]?.wake ?? log.entries[0]?.status).toMatch(
          /delivered|none/,
        );
      });
      return JSON.parse(await f.tool().call(f.clientFor(ART), {}, {}))
        .entries[0];
    };
    /** The agents the hint names: by name only, not its wording. */
    const hint = (f: Awaited<ReturnType<typeof setup>>) => {
      const text: string | undefined = JSON.parse(f.calls[0]?.state ?? "{}")
        .new_message.replying_after;
      return text === undefined
        ? undefined
        : ["ART", "mbot"].filter((name) => text.includes(name));
    };

    it("right after an agent's report to the owner goes to that agent", async () => {
      const f = await thread([reply("2", ART, 101, OWNER)]);
      f.state.who = { ART: 0.4, mbot: 0.12, [EXPECTS_KEY]: 0.9 };
      await f.send(inThread("3", "why not fix the second one too?"));
      await vi.waitFor(() => expect(f.delivered).toHaveLength(1));
      expect(f.delivered[0]?.key).toBe(ART);
      expect(hint(f)).toEqual(["ART"]);
      expect(await entry(f)).toMatchObject({ agent: "ART", expects: 0.9 });
    });

    it("finds a report outside the last ten messages, past agent-to-agent replies", async () => {
      const f = await thread([
        reply("2", ART, 101, OWNER),
        ..."3456789bde".split("").map((id, n) => reply(id, MBOT, 102 + n, ART)),
      ]);
      f.state.who = { ART: 0.24, mbot: 0.12, [EXPECTS_KEY]: 0.9 };
      await f.send(inThread("f", "why not fix the second one too?"));
      await vi.waitFor(() => expect(f.delivered).toHaveLength(1));
      expect(f.delivered[0]?.key).toBe(ART);
      expect(hint(f)).toEqual(["ART"]);
      expect(
        JSON.parse(f.calls[0]?.state ?? "{}").recent_messages,
      ).toHaveLength(10);
    });

    it("reads the relay for a thread even when the channel window has ten of its replies", async () => {
      const f = await thread([reply("2", ART, 101, OWNER)]);
      f.session.channels.window = () =>
        ({
          status: "ready",
          hasMore: false,
          rows: "3456789bde".split("").map((id, n) => ({
            id: hex(id),
            authorId: MBOT,
            createdAt: 102 + n,
            content: `broadcast ${id}`,
            threadRootId: EARLIER,
            channelBroadcast: true,
            mentions: [ART],
          })),
        }) as never;
      await f.send(inThread("f", "why not fix the second one too?"));
      await vi.waitFor(() => expect(f.calls).toHaveLength(1));
      expect(f.session.read).toHaveBeenCalled();
      expect(hint(f)).toEqual(["ART"]);
    });

    it.each([
      ["a teammate", PAT],
      ["someone else's agent", hex("7")],
    ])(
      "sends no hint when %s tagged the owner after the agent's report",
      async (_name, pubkey) => {
        const f = await thread([
          reply("2", ART, 101, OWNER),
          reply("6", pubkey, 102, OWNER),
        ]);
        f.running.push(f.agent(hex("7"), "zed", { owner: hex("8") }));
        const list = f.session.channels.list;
        f.session.channels.list = () => {
          const listed = list();
          for (const channel of listed.channels) channel.members.push(hex("7"));
          return listed;
        };
        await f.send(inThread("3", "why?"));
        await vi.waitFor(() => expect(f.calls).toHaveLength(1));
        expect(hint(f)).toBeUndefined();
      },
    );

    it.each([
      ["send confirmation", "confirm"],
      ["the history read", "read"],
    ])("ranks an agent that shows up during %s", async (_name, when) => {
      const f = await thread([
        reply("2", ART, 101, OWNER),
        reply("6", MBOT, 102, OWNER),
      ]);
      const remote = f.agent(MBOT, "mbot", { key: "remote-mbot" });
      for (const list of [f.agents, f.running])
        list.splice(
          list.findIndex((agent) => agent.pubkey === MBOT),
          1,
        );
      const arrive = () => void f.agents.push(remote);
      if (when === "confirm") {
        const confirm = f.session.ownerMentions.confirmedOwnerSends;
        f.session.ownerMentions.confirmedOwnerSends = (place, ids) => {
          arrive();
          return confirm(place, ids);
        };
      } else {
        const history = await f.session.read();
        f.session.read.mockImplementation(async () => {
          arrive();
          return history;
        });
      }
      f.state.who = { ART: 0.3, mbot: 0.85, [EXPECTS_KEY]: 0.9 };
      await f.send(inThread("3", "why?"));
      expect(await entry(f)).toMatchObject({ status: "none", agent: "mbot" });
      expect(hint(f)).toEqual(["mbot"]);
      expect(f.delivered).toHaveLength(0);
    });

    it("neither ranks nor wakes a local agent removed during the history read", async () => {
      const f = await thread([reply("2", MBOT, 101, OWNER)]);
      f.session.profiles
        .snapshot()
        .set(MBOT, { name: "mbot", isAgent: true } as never);
      const history = await f.session.read();
      f.session.read.mockImplementation(async () => {
        for (const list of [f.agents, f.running])
          list.splice(
            list.findIndex((agent) => agent.pubkey === MBOT),
            1,
          );
        return history;
      });
      f.state.who = { ART: 0.3, mbot: 0.85, [EXPECTS_KEY]: 0.9 };
      await f.send(inThread("3", "why?"));
      expect(await entry(f)).not.toMatchObject({ agent: "mbot" });
      expect(Object.keys(f.calls[0]?.questions ?? {})).not.toContain("mbot");
      expect(f.delivered).toHaveLength(0);
    });

    it("skips Jev when the only agent leaves during the history read", async () => {
      const f = await thread([reply("2", ART, 101, OWNER)]);
      for (const list of [f.agents, f.running])
        list.splice(
          list.findIndex((agent) => agent.pubkey === MBOT),
          1,
        );
      const history = await f.session.read();
      f.session.read.mockImplementation(async () => {
        for (const list of [f.agents, f.running])
          list.splice(
            list.findIndex((agent) => agent.pubkey === ART),
            1,
          );
        return history;
      });
      // Reads the log; not a channel member, so never ranked.
      const reader = f.agent(hex("9"), "reader");
      f.agents.push(reader);
      f.live()?.({
        events: [
          {
            ...inThread("3", "why?"),
            kind: 9,
            pubkey: OWNER,
            created_at: Math.floor(Date.now() / 1000),
          },
        ],
        channelId: CH,
      });
      await vi.waitFor(async () => {
        const log = JSON.parse(
          await f.tool().call(f.clientFor(reader.pubkey), {}, {}),
        );
        expect(log.entries[0]?.status).toBe("skipped");
      });
      expect(f.calls).toHaveLength(0);
      expect(f.delivered).toHaveLength(0);
    });

    it("wakes no one when the winner stops running here during the history read", async () => {
      const f = await thread([reply("2", MBOT, 101, OWNER)]);
      const history = await f.session.read();
      f.session.read.mockImplementation(async () => {
        f.running.splice(
          f.running.findIndex((agent) => agent.pubkey === MBOT),
          1,
        );
        return history;
      });
      f.state.who = { ART: 0.3, mbot: 0.85, [EXPECTS_KEY]: 0.9 };
      await f.send(inThread("3", "why?"));
      expect(await entry(f)).toMatchObject({
        status: "none",
        agent: "mbot",
        reason: "the winner can't be woken here",
      });
      expect(f.delivered).toHaveLength(0);
    });

    it("lets only a sure pick win when an unranked agent addressed the owner last", async () => {
      const f = await thread([
        reply("2", ART, 101, OWNER),
        reply("6", hex("7"), 102, OWNER),
      ]);
      f.session.profiles
        .snapshot()
        .set(hex("7"), { name: "ghost", isAgent: true } as never);
      f.state.who = { ART: 0.3, mbot: 0.05, [EXPECTS_KEY]: 0.9 };
      await f.send(inThread("3", "why?"));
      expect(await entry(f)).toMatchObject({ status: "none" });
      expect(hint(f)).toBeUndefined();
      expect(f.delivered).toHaveLength(0);
    });

    it("asks about up to 32 agents, with no placement questions to make room for", async () => {
      const f = await thread([]);
      const extra = Array.from({ length: 28 }, (_, n) =>
        f.agent((n + 10).toString(16).padStart(2, "0").repeat(32), `bot${n}`),
      );
      f.running.push(...extra);
      const members = [OWNER, MBOT, ART, ...extra.map((agent) => agent.pubkey)];
      f.session.channels.list = () =>
        ({
          channels: [{ id: CH, name: "work", channelType: "stream", members }],
        }) as never;
      await f.send(inThread("3", "who has this?"));
      expect(whoKeys(f.calls[0])).toHaveLength(30);
      expect(f.calls[0]?.questions[EXPECTS_KEY]).toBeDefined();
    });

    it("names the owner's agent who addressed him last, even one this copy can't wake", async () => {
      const f = await thread([
        reply("2", ART, 101, OWNER),
        reply("6", MBOT, 102, OWNER),
      ]);
      f.state.deliverable.delete(MBOT);
      f.state.who = { ART: 0.3, mbot: 0.85, [EXPECTS_KEY]: 0.9 };
      await f.send(inThread("3", "why?"));
      expect(await entry(f)).toMatchObject({
        status: "none",
        agent: "mbot",
      });
      expect(whoKeys(f.calls[0]).sort()).toEqual(["ART", "mbot"]);
      expect(hint(f)).toEqual(["mbot"]);
      expect(f.delivered).toHaveLength(0);
    });

    it("goes to another agent the owner names", async () => {
      const f = await thread([
        reply("2", ART, 101, OWNER),
        reply("6", MBOT, 102, ART),
      ]);
      f.state.who = { ART: 0.3, mbot: 0.8, [EXPECTS_KEY]: 0.9 };
      await f.send(inThread("3", "mbot, what did you agree with?"));
      await vi.waitFor(() => expect(f.delivered).toHaveLength(1));
      expect(f.delivered[0]?.key).toBe(MBOT);
    });

    it.each([
      ["needs no answer", { ART: 0.4, mbot: 0.12, [EXPECTS_KEY]: 0.1 }],
      ["is a near-tie", { ART: 0.24, mbot: 0.23, [EXPECTS_KEY]: 0.9 }],
      // Live Jev's scores for "thanks" after ART's report.
      [
        "needs no answer, however sure the who",
        { ART: 0.71, mbot: 0.07, [EXPECTS_KEY]: 0.11 },
      ],
    ])("wakes no one when it %s", async (_name, who) => {
      const f = await thread([reply("2", ART, 101, OWNER)]);
      f.state.who = who;
      await f.send(inThread("3", "thanks"));
      expect(await entry(f)).toMatchObject({
        status: "none",
        expects: who[EXPECTS_KEY],
      });
      expect(f.delivered).toHaveLength(0);
    });
  });

  it("asks whether anyone should answer only when no agent's question has to go, and never under an agent's name", async () => {
    const f = await setup();
    const extra = Array.from({ length: 24 }, (_, n) => {
      const pubkey = (n + 10).toString(16).padStart(2, "0").repeat(32);
      f.state.deliverable.add(pubkey);
      return f.agent(pubkey, n ? `bot${n}` : EXPECTS_KEY);
    });
    f.running.push(...extra);
    const members = [OWNER, MBOT, ART, ...extra.map((agent) => agent.pubkey)];
    f.session.channels.list = () =>
      ({
        channels: [{ id: CH, name: "work", channelType: "stream", members }],
      }) as never;
    // 26 agents and 6 where questions fill the 32.
    await f.send(top("4", "who has this?"));
    expect(whoKeys(f.calls[0])).toHaveLength(26);
    expect(f.calls[0]?.questions[EXPECTS_KEY]).toBeUndefined();
    expect(whoKeys(f.calls[0])).toContain(
      `${EXPECTS_KEY} (${extra[0]?.pubkey.slice(0, 6)})`,
    );
    // In a thread there is room, and the agent keeps its own key.
    await f.send(top("5", "and now?", [["e", EARLIER, "", "reply"]]));
    await vi.waitFor(() => expect(f.calls).toHaveLength(2));
    expect(Object.keys(f.calls[1]?.questions ?? {})).toEqual(
      expect.arrayContaining([
        EXPECTS_KEY,
        `${EXPECTS_KEY} (${extra[0]?.pubkey.slice(0, 6)})`,
      ]),
    );
  });

  it.each([
    ["a lead of exactly 0.10", [0.3, 0.2], 0.9, "A"],
    ["a lead just under 0.10", [0.216, 0.12], 0.9, undefined],
    ["a reply expected at exactly 0.50", [0.4, 0.12], 0.5, undefined],
    ["a lone agent at 0.20", [0.2], 0.9, undefined],
    ["a lone agent at 0.10", [0.1], 0.9, undefined],
    ["a lead over near-zero scores", [0.12, 0.02], 0.9, undefined],
    ["a top yes of exactly 0.50, unasked", [0.5, 0.45], undefined, undefined],
    ["unasked, lead over margin", [0.4, 0.2], undefined, undefined],
    ["a top yes over 0.50, unasked", [0.51, 0.45], undefined, "A"],
    [
      "a top yes over 0.50 with no reply expected",
      [0.51, 0.45],
      0.1,
      undefined,
    ],
    ["a unique top yes over 0.50, reply expected", [0.51, 0.45], 0.9, "A"],
  ])("picks by rule for %s", (_name, scores, expects, pick) => {
    const ranked = scores.map((p, n) => ["AB"[n] ?? "", p] as const);
    expect(pickWho(ranked, expects).pick).toBe(pick);
  });

  it("a lone agent at zero is not a tie", () => {
    expect(pickWho([["A", 0]], 0.9)).toEqual({ tie: false });
  });

  it("shows and logs the reply-expected answer, and reads older entries without it", async () => {
    const older = {
      id: hex("4"),
      at: 1,
      channelId: CH,
      snippet: "from before",
      flow: "who",
      status: "none",
      yes: { ART: 0.3 },
    };
    localStorage.setItem(
      `buzz.smart-routing.log.v2:${relayPartition(communityDestination("wss://relay.example").url, OWNER)}`,
      JSON.stringify([older]),
    );
    const f = await setup();
    const log = JSON.parse(await f.tool().call(f.clientFor(ART), {}, {}));
    expect(log.thresholds.whoMargin).toBe(0.1);
    expect(log.entries).toEqual([older]);
    const without = plugin.details(log.entries[0]).split("\n");
    const withIt = plugin
      .details({ ...log.entries[0], expects: 0.95 })
      .split("\n");
    expect(withIt).toHaveLength(without.length + 1);
    expect(withIt.filter((line) => !without.includes(line))).toEqual([
      expect.stringContaining("95%"),
    ]);
  });
});
