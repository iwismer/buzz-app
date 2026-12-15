import { assert, afterEach, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import { LIVE_RESTART_SPREAD_MS, subscribeRelayTraffic } from "./live";
import {
  keypair,
  metadata,
  roster,
  signed,
  verifyTestSignatures,
} from "./testing";
import { matchesEvent } from "./projection";
import { createRelayProfiler } from "./profiling";
import type { EventTemplate } from "nostr-tools";
import type { ReadFilter, RelayEvent } from "./events";
import type { OutgoingEvent } from "./outbox";
import { folderFallbackAdmissions } from "../agents/turn-folder-fallback";

class Socket {
  readyState = 1;
  onmessage?: (event: { data: string }) => Promise<void>;
  onclose?: () => void;
  onerror?: () => void;
  sent: unknown[][] = [];
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  async receive(value: unknown) {
    await this.onmessage?.({ data: JSON.stringify(value) });
  }
  requests() {
    return this.sent.filter((e) => e[0] === "REQ");
  }
  async auth() {
    await this.receive(["AUTH", "challenge"]);
    const event = this.sent.find((e) => e[0] === "AUTH")?.[1];
    await this.receive(["OK", (event as RelayEvent).id, true]);
  }
}
const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
  vi.useRealTimers();
});
function setup(restored?: {
  viewer: ReturnType<typeof keypair>;
  relay: ReturnType<typeof keypair>;
  agent: ReturnType<typeof keypair>;
  records: OutgoingEvent[];
}) {
  vi.useFakeTimers();
  const viewer = restored?.viewer ?? keypair(),
    relay = restored?.relay ?? keypair(),
    agent = restored?.agent ?? keypair();
  let members = [viewer.pubkey, agent.pubkey],
    time = 1700000000;
  let failMetadata = false,
    loseAck = false;
  const sockets: Socket[] = [];
  const preflights: {
    resolve(events: RelayEvent[]): void;
    reject(error: Error): void;
  }[] = [];
  let holdPreflight = false;
  const query = vi.fn(
    async (
      filters: readonly ReadFilter[],
      _signal?: AbortSignal,
      _id?: string,
      _priority?: "foreground" | "background",
    ) => {
      if (
        holdPreflight &&
        filters[0]?.authors?.includes(relay.pubkey) &&
        filters[0]?.kinds?.includes(39002)
      )
        return new Promise<RelayEvent[]>((resolve, reject) =>
          preflights.push({ resolve, reject }),
        );
      if (failMetadata && filters.some((f) => f.kinds?.includes(39000)))
        throw new Error("optional metadata unavailable");
      return [
        roster(relay, "c", members, time),
        metadata(relay, "c", "General"),
      ].filter((e) => filters.some((f) => matchesEvent(e, f)));
    },
  );
  let holdPublish = false;
  const publishes: (() => void)[] = [];
  const publish = vi.fn(async (_event: RelayEvent) => {
    if (loseAck) throw new Error("ACK connection lost");
    if (holdPublish)
      await new Promise<void>((resolve) => publishes.push(resolve));
  });
  const sign = vi.fn(async (template: EventTemplate) =>
    signed(viewer, template),
  );
  let stored: readonly OutgoingEvent[] = restored?.records ?? [];
  let onSave: ((records: readonly OutgoingEvent[]) => void) | undefined;
  const save = (records: readonly OutgoingEvent[]) => {
    stored = [...records];
    onSave?.(records);
  };
  const profiling = createRelayProfiler();
  let afterPreparation: (() => Promise<void>) | undefined;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      media: (url) => url,
      query,
      writer: { kinds: [9], sign, publish },
      subscribe(callbacks) {
        return subscribeRelayTraffic(
          "wss://fixture.invalid",
          async (t) => signed(viewer, t),
          viewer.pubkey,
          callbacks,
          verifyTestSignatures,
          () => {
            const socket = new Socket();
            sockets.push(socket);
            return socket as unknown as WebSocket;
          },
        );
      },
    },
    {
      outboxStorage: { load: () => stored, save },
      profiling: {
        ...profiling,
        async measureAsync(stage, id, work) {
          const result = await profiling.measureAsync(stage, id, work);
          if (stage === "send.prepare") {
            const action = afterPreparation;
            afterPreparation = undefined;
            await action?.();
          }
          return result;
        },
      },
    },
  );
  owners.push(owner);
  owner.session.channels.ensureList();
  return {
    ...owner,
    agent,
    viewer,
    relay,
    socket(index = 0) {
      const socket = sockets[index];
      assert.exists(socket);
      return socket;
    },
    query,
    preflights,
    holdPreflight() {
      holdPreflight = true;
    },
    /** The relay answers again, with the current members. */
    releasePreflights() {
      holdPreflight = false;
      for (const read of preflights.splice(0))
        read.resolve([roster(relay, "c", members, time)]);
    },
    onSave(listener: (records: readonly OutgoingEvent[]) => void) {
      onSave = listener;
    },
    afterPreparation(action: () => Promise<void>) {
      afterPreparation = action;
    },
    sign,
    publish,
    removeAgent() {
      members = [viewer.pubkey];
      time++;
    },
    removeViewer() {
      members = [agent.pubkey];
      time++;
    },
    /** The relay stops answering publishes; `publishes` releases them. */
    holdPublish() {
      holdPublish = true;
    },
    publishes,
    failMetadata() {
      failMetadata = true;
    },
    loseAck() {
      loseAck = true;
    },
  };
}
async function established(h: ReturnType<typeof setup>) {
  await vi.advanceTimersByTimeAsync(0);
  await h.socket().auth();
  await vi.advanceTimersByTimeAsync(750);
  for (const request of h.socket().requests())
    await h.socket().receive(["EOSE", request[1]]);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.session.live.snapshot().roster.state).toBe("verified");
}
it("reconnect AUTH must not reuse previous-generation roster before establishment/read", async () => {
  const h = setup();
  await established(h);
  h.socket().close();
  h.removeAgent();
  expect(() =>
    h.session.messages.send("c", "@Agent", [h.agent.pubkey]),
  ).toThrow(/membership/);
  await vi.advanceTimersByTimeAsync(LIVE_RESTART_SPREAD_MS);
  await h.socket(1).auth();
  // No new stream has reached EOSE and no post-reconnect finite read has run.
  expect(h.session.live.snapshot()).toMatchObject({
    status: "connected",
    roster: { state: "verified" },
  });
  h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(0);
  expect(
    h.publish,
    "stale member must not reach transport",
  ).not.toHaveBeenCalled();
});
it("failed channel and membership routes must invalidate mention freshness", async () => {
  const h = setup();
  await established(h);
  for (const request of h.socket().requests())
    if (
      (request[2] as Record<string, unknown>)["#h"] ||
      (request[2] as Record<string, unknown>)["#p"]
    )
      await h.socket().receive(["CLOSED", request[1], "subscription failed"]);
  h.removeAgent();
  h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(0);
  expect(
    h.publish,
    "unobserved membership route must not authorize stale member",
  ).not.toHaveBeenCalled();
});
it("local rejection on retry does not prove an earlier dispatched event was unsent", async () => {
  const h = setup();
  await established(h);
  h.loseAck();
  const id = h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session.outbox?.snapshot()[0]?.delivery).toBe("sending");
  h.removeAgent();
  h.session.channels.refreshList?.();
  await vi.advanceTimersByTimeAsync(0);
  h.session.messages.retry(id);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledTimes(1);
  expect(h.sign).toHaveBeenCalledTimes(1);
  // The refusal keeps the first signed event, so a read-back can still find
  // it; the first attempt may have landed.
  expect(h.session.outbox?.snapshot()[0]).toMatchObject({
    delivery: "unknown",
    signed: h.publish.mock.calls[0]?.[0],
  });
});
it("successful fresh roster must not be blocked by optional channel metadata failure", async () => {
  const h = setup();
  await established(h);
  h.failMetadata();
  h.session.channels.refreshList?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session.channels.list().channels[0]?.members).toContain(
    h.agent.pubkey,
  );
  expect(() =>
    h.session.messages.send("c", "@Agent", [h.agent.pubkey]),
  ).not.toThrow();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledTimes(1);
});

it("control: verified current membership publishes exact keys; observed removal blocks before enqueue", async () => {
  const h = setup();
  await established(h);
  h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledTimes(1);
  expect(h.publish.mock.calls[0]?.[0].tags).toContainEqual([
    "p",
    h.agent.pubkey,
  ]);
  h.removeAgent();
  h.session.channels.refreshList?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(() =>
    h.session.messages.send("c", "@Agent", [h.agent.pubkey]),
  ).toThrow(/no longer/);
  expect(h.publish).toHaveBeenCalledTimes(1);
});
it("control: restored signed unknown retry rejects a removed member without re-signing/replacing identity", async () => {
  const viewer = keypair(),
    relay = keypair(),
    agent = keypair();
  const event = signed(viewer, {
    kind: 9,
    content: "@Agent",
    tags: [
      ["h", "c"],
      ["p", agent.pubkey],
    ],
  });
  const h = setup({
    viewer,
    relay,
    agent,
    records: [{ event, signed: event, delivery: "unknown" }],
  });
  h.removeAgent();
  await established(h);
  h.session.messages.retry(event.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sign).not.toHaveBeenCalled();
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.session.outbox?.snapshot()[0]?.signed).toEqual(event);
});

it.each([
  "empty",
  "wrong-author",
  "wrong-channel",
  "duplicate-coordinate",
  "failed-read",
])("preflight %s cannot authorize a cached recipient", async (failure) => {
  const h = setup();
  await established(h);
  h.holdPreflight();
  h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(0);
  const read = h.preflights.shift();
  assert.exists(read);
  if (failure === "failed-read") read.reject(new Error("disconnected"));
  else
    read.resolve(
      failure === "empty"
        ? []
        : [
            failure === "duplicate-coordinate"
              ? signed(h.relay, {
                  kind: 39002,
                  content: "",
                  tags: [
                    ["d", "c"],
                    ["d", "other"],
                    ["p", h.viewer.pubkey],
                    ["p", h.agent.pubkey],
                  ],
                })
              : roster(
                  failure === "wrong-author" ? h.agent : h.relay,
                  failure === "wrong-channel" ? "other" : "c",
                  [h.viewer.pubkey, h.agent.pubkey],
                ),
          ],
    );
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.session.outbox?.snapshot()[0]?.delivery).toBe("failed");
});
it.each(["disconnect", "clear", "newer-removal"])(
  "fences %s during a held publication preflight",
  async (change) => {
    const h = setup();
    await established(h);
    h.holdPreflight();
    h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
    await vi.advanceTimersByTimeAsync(0);
    const read = h.preflights.shift();
    assert.exists(read);
    if (change === "disconnect") {
      h.socket().close();
      await vi.advanceTimersByTimeAsync(LIVE_RESTART_SPREAD_MS);
      await h.socket(1).auth();
    } else if (change === "clear") await h.clearCache();
    else {
      const route = h
        .socket()
        .requests()
        .find((request) => (request[2] as Record<string, unknown>)["#h"]);
      assert.exists(route);
      await h
        .socket()
        .receive([
          "EVENT",
          route[1],
          roster(h.relay, "c", [h.viewer.pubkey], 1700000001),
        ]);
    }
    read.resolve([
      roster(h.relay, "c", [h.viewer.pubkey, h.agent.pubkey], 1700000000),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.session.outbox?.snapshot()[0]?.delivery).toBe("failed");
  },
);
it("publication preflight does not join an older identical in-flight roster read", async () => {
  const h = setup();
  await established(h);
  h.holdPreflight();
  const prior = h.session.read([
    { kinds: [39002], authors: [h.relay.pubkey], "#d": ["c"], limit: 1 },
  ]);
  h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.preflights).toHaveLength(2);
  const old = h.preflights.shift(),
    current = h.preflights.shift();
  assert.exists(old);
  assert.exists(current);
  old.resolve([
    roster(h.relay, "c", [h.viewer.pubkey, h.agent.pubkey], 1700000000),
  ]);
  await prior;
  current.resolve([roster(h.relay, "c", [h.viewer.pubkey], 1700000001)]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).not.toHaveBeenCalled();
});

it("signed retry re-reads membership rather than reusing the first attempt's preflight", async () => {
  const h = setup();
  await established(h);
  h.loseAck();
  const id = h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(0);
  const event = h.publish.mock.calls[0]?.[0];
  assert.exists(event);
  h.removeAgent(); // No discovery refresh or live notification: cached roster still includes the agent.
  h.session.messages.retry(id);
  await vi.advanceTimersByTimeAsync(0);
  expect(
    h.query.mock.calls.filter(
      ([filters]) =>
        filters[0]?.authors?.includes(h.relay.pubkey) &&
        filters[0]?.kinds?.includes(39002),
    ),
  ).toHaveLength(2);
  expect(h.sign).toHaveBeenCalledTimes(1);
  expect(h.publish).toHaveBeenCalledTimes(1);
  expect(h.session.outbox?.snapshot()[0]).toMatchObject({
    delivery: "unknown",
    signed: event,
  });
});
it("a failed live route still permits a fresh positive finite roster preflight", async () => {
  const h = setup();
  await established(h);
  for (const request of h.socket().requests())
    await h.socket().receive(["CLOSED", request[1], "failed route"]);
  h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledTimes(1);
});

// Independent review regression: timeout is owned by the outbox deadline, not
// by whether the asynchronous preflight has managed to reject yet.
it("a preflight deadline sends again, never from the stale preflight", async () => {
  const h = setup();
  await established(h);
  h.holdPreflight();
  const id = h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.preflights).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(10001);
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.session.outbox?.snapshot()[0]?.delivery).toBe("sending");
  h.preflights[0]?.resolve([
    roster(h.relay, "c", [h.viewer.pubkey, h.agent.pubkey]),
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).not.toHaveBeenCalled();
  // The next attempt after its backoff reads membership again.
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.preflights).toHaveLength(2);
  h.preflights[1]?.resolve([
    roster(h.relay, "c", [h.viewer.pubkey, h.agent.pubkey]),
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).toHaveBeenCalledOnce();
  expect(h.publish.mock.calls[0]?.[0].id).toBe(id);
  expect(h.session.outbox?.snapshot()).toEqual([]);
});
it("a preflight deadline on a resend keeps the exact signed event", async () => {
  const h = setup();
  await established(h);
  h.loseAck();
  const id = h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(0);
  const event = h.publish.mock.calls[0]?.[0];
  assert.exists(event);
  h.holdPreflight();
  h.session.messages.retry(id);
  await vi.advanceTimersByTimeAsync(10001);
  expect(h.session.outbox?.snapshot()[0]).toMatchObject({
    delivery: "sending",
    signed: event,
  });
  expect(h.publish).toHaveBeenCalledTimes(1);
  expect(h.sign).toHaveBeenCalledTimes(1);
});

it.each(["reconnect", "clear", "removal"] as const)(
  "final dispatch check fences %s after preparation resolves",
  async (change) => {
    const h = setup();
    await established(h);
    h.afterPreparation(async () => {
      if (change === "reconnect") {
        h.socket().close();
        await new Promise((resolve) => setTimeout(resolve, 500));
        await h.socket(1).auth();
        expect(h.session.live.snapshot().status).toBe("connected");
      } else if (change === "clear") await h.clearCache();
      else {
        const route = h
          .socket()
          .requests()
          .find((r) => (r[2] as Record<string, unknown>)["#h"]);
        assert.exists(route);
        await h
          .socket()
          .receive([
            "EVENT",
            route[1],
            roster(h.relay, "c", [h.viewer.pubkey], 1700000001),
          ]);
      }
    });
    h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.session.outbox?.snapshot()[0]?.delivery).toBe("failed");
  },
);

it("a deadline in the preparation continuation cannot publish or leave sending stuck", async () => {
  const h = setup();
  await established(h);
  h.afterPreparation(
    () => new Promise((resolve) => setTimeout(resolve, 10001)),
  );
  h.session.messages.send("c", "@Agent", [h.agent.pubkey]);
  await vi.advanceTimersByTimeAsync(10002);
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.session.outbox?.snapshot()[0]?.delivery).toBe("sending");
  await vi.advanceTimersByTimeAsync(30000);
  expect(h.publish).toHaveBeenCalledOnce();
});

// `outbox.sendWaiting`: a send no one watches, such as a prompt a plugin queues
// for an agent, waits for the relay instead of failing at the deadline.
const recovery = { key: "prompt:1", value: "request-1" };
function waitingSend(
  h: ReturnType<typeof setup>,
  active?: () => boolean,
  saved = recovery,
) {
  // A plugin detects the capability by the method's presence.
  assert.exists(h.session.outbox?.sendWaiting);
  return h.session.outbox.sendWaiting(
    {
      kind: 9,
      content: "@Agent",
      tags: [
        ["h", "c"],
        ["p", h.agent.pubkey],
      ],
    },
    saved,
    active,
  );
}
/** Relay reads since `from`. A send also starts background reads for its
 * row, such as its author's profile; `membership` picks the roster reads. */
const reads = (h: ReturnType<typeof setup>, from: number) => {
  const calls = h.query.mock.calls.slice(from);
  return {
    foreground: calls.filter((call) => call[3] !== "background").length,
    membership: calls.filter(
      ([filters]) =>
        filters[0]?.kinds?.includes(39002) &&
        filters[0].consistency === "strong",
    ).length,
  };
};
const entry = (h: ReturnType<typeof setup>, id: string) =>
  h.session.outbox?.snapshot().find((item) => item.event.id === id);
it("a waiting send is saved without a relay call, outlasts a stalled membership read and publishes once", async () => {
  const h = setup();
  await established(h);
  h.holdPreflight();
  const before = h.query.mock.calls.length;
  const id = waitingSend(h);
  let atSave: ReturnType<typeof reads> | undefined;
  h.onSave((records) => {
    if (records.some((item) => item.event.id === id))
      atSave ??= reads(h, before);
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(atSave, "saved before it asks the relay").toEqual({
    foreground: 0,
    membership: 0,
  });
  // Two read deadlines pass; an ordinary send fails at the first.
  await vi.advanceTimersByTimeAsync(25_000);
  expect(h.publish).not.toHaveBeenCalled();
  expect(entry(h, id)).toMatchObject({ delivery: "sending", recovery });
  expect(reads(h, before).membership).toBeGreaterThan(1);
  expect(reads(h, before).foreground).toBe(0);
  // A later message in its conversation waits behind it.
  for (const key of ["prompt:2", "prompt:3", "prompt:4"])
    waitingSend(h, undefined, { key, value: "request" });
  h.session.messages.send("c", "plain");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.publish).not.toHaveBeenCalled();
  h.releasePreflights();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(
    h.publish.mock.calls.filter(([event]) => event.id === id),
  ).toHaveLength(1);
  expect(h.publish).toHaveBeenCalledTimes(5);
  expect(entry(h, id)).toMatchObject({ delivery: "accepted", recovery });
});

it("keeps one waiting send's folder option local across restore and retry", async () => {
  const h = setup();
  await established(h);
  h.holdPreflight();
  const outbox = h.session.outbox;
  assert.exists(outbox?.sendWaiting);
  const target = { agent: h.agent.pubkey, conversation: { channelId: "c" } };
  folderFallbackAdmissions.set(h.session, () => async () => {});
  expect(outbox.turnFolderFallback).toBe(true);
  const before = h.query.mock.calls.length;
  const active = () => true;
  const id = outbox.sendWaiting(
    {
      kind: 9,
      content: "Collect incident evidence",
      tags: [
        ["h", "c"],
        ["p", h.agent.pubkey],
      ],
    },
    recovery,
    active,
    { missingFolderFallback: target },
  );
  let atSave: ReturnType<typeof reads> | undefined;
  let records: OutgoingEvent[] = [];
  h.onSave((saved) => {
    records = [...saved];
    if (saved.some((item) => item.event.id === id)) atSave ??= reads(h, before);
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(atSave).toEqual({ foreground: 0, membership: 0 });
  expect(h.publish).not.toHaveBeenCalled();
  h.dispose();

  const restored = setup({
    viewer: h.viewer,
    relay: h.relay,
    agent: h.agent,
    records,
  });
  await established(restored);
  const admit = vi.fn(async (_id: string, _scope: unknown) => {});
  folderFallbackAdmissions.set(
    restored.session,
    (event, scope) => () => admit(event.id, scope),
  );
  restored.session.outbox?.retry(id, active);
  await vi.advanceTimersByTimeAsync(0);
  expect(admit).toHaveBeenCalledExactlyOnceWith(id, target);
  const sent = restored.publish.mock.calls[0]?.[0];
  expect(sent).toMatchObject({ id, content: "Collect incident evidence" });
  expect(sent?.tags.map(([name]) => name)).toEqual([
    "h",
    "p",
    "client-id",
    "ms",
  ]);
});
it("a waiting send outlasts a dropped stream and publishes once it returns", async () => {
  const h = setup();
  await established(h);
  h.socket().close();
  const id = waitingSend(h);
  await vi.advanceTimersByTimeAsync(0);
  expect(entry(h, id)?.delivery).toBe("sending");
  await vi.advanceTimersByTimeAsync(LIVE_RESTART_SPREAD_MS);
  await h.socket(1).auth();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(h.publish).toHaveBeenCalledTimes(1);
  expect(h.publish.mock.calls[0]?.[0]).toMatchObject({ id });
});
it.each(["recipient", "sender"] as const)(
  "a waiting send is refused, not published, when the relay answers that its %s left",
  async (who) => {
    const h = setup();
    await established(h);
    h.holdPreflight();
    const id = waitingSend(h);
    await vi.advanceTimersByTimeAsync(11_000);
    if (who === "recipient") h.removeAgent();
    else h.removeViewer();
    h.releasePreflights();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.publish).not.toHaveBeenCalled();
    expect(entry(h, id)).toMatchObject({ delivery: "failed", refused: true });
  },
);
it("a waiting send fails, unpublished, once the relay would refuse it as too old", async () => {
  const h = setup();
  await established(h);
  h.holdPreflight();
  const id = waitingSend(h);
  await vi.advanceTimersByTimeAsync(16 * 60_000);
  expect(entry(h, id)).toMatchObject({ delivery: "failed", refused: true });
  h.releasePreflights();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(h.publish).not.toHaveBeenCalled();
});
it("a waiting send fails at once when this device cannot tell its recipient is a member", async () => {
  const h = setup();
  await established(h);
  h.removeAgent();
  h.session.channels.refreshList?.();
  await vi.advanceTimersByTimeAsync(0);
  const before = h.query.mock.calls.length;
  const id = waitingSend(h);
  await vi.advanceTimersByTimeAsync(0);
  expect(entry(h, id)?.delivery).toBe("failed");
  expect(reads(h, before)).toEqual({ foreground: 0, membership: 0 });
  expect(h.publish).not.toHaveBeenCalled();
});
it.each(["a false guard", "a dismissal"] as const)(
  "%s ends a waiting send before it is published",
  async (ending) => {
    const h = setup();
    await established(h);
    h.holdPreflight();
    let active = true;
    const id = waitingSend(h, () => active);
    await vi.advanceTimersByTimeAsync(11_000);
    if (ending === "a false guard") active = false;
    // The relay answers while the removal is still being saved.
    const dismissed =
      ending === "a dismissal"
        ? h.session.outbox?.dismiss(id, recovery)
        : undefined;
    h.releasePreflights();
    await dismissed;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.publish).not.toHaveBeenCalled();
    if (ending === "a false guard")
      expect(entry(h, id)?.delivery).toBe("failed");
    else expect(entry(h, id)).toBeUndefined();
  },
);
it("a restored waiting send waits again on retry and keeps its event", async () => {
  const viewer = keypair(),
    relay = keypair(),
    agent = keypair();
  const event = signed(viewer, {
    kind: 9,
    created_at: Math.floor(Date.now() / 1000),
    content: "@Agent",
    tags: [
      ["h", "c"],
      ["p", agent.pubkey],
    ],
  });
  const h = setup({
    viewer,
    relay,
    agent,
    records: [
      { event, signed: event, delivery: "unknown", waits: true, recovery },
    ],
  });
  await established(h);
  h.holdPreflight();
  h.session.messages.retry(event.id);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(entry(h, event.id)?.delivery).toBe("sending");
  h.releasePreflights();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(h.sign).not.toHaveBeenCalled();
  expect(h.publish).toHaveBeenCalledExactlyOnceWith(event, expect.anything());
});
it("a restored waiting send stops unconfirmed, unpublished, once it is too old", async () => {
  const viewer = keypair(),
    relay = keypair(),
    agent = keypair();
  const event = signed(viewer, {
    kind: 9,
    created_at: Math.floor(Date.now() / 1000),
    content: "@Agent",
    tags: [
      ["h", "c"],
      ["p", agent.pubkey],
    ],
  });
  const h = setup({
    viewer,
    relay,
    agent,
    records: [
      { event, signed: event, delivery: "unknown", waits: true, recovery },
    ],
  });
  await established(h);
  h.holdPreflight();
  h.session.messages.retry(event.id);
  await vi.advanceTimersByTimeAsync(16 * 60_000);
  // Its earlier attempt may have arrived, so it is not a known failure.
  expect(entry(h, event.id)).toMatchObject({ delivery: "unknown" });
  expect(entry(h, event.id)?.refused).toBeUndefined();
  h.releasePreflights();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(h.publish).not.toHaveBeenCalled();
});
