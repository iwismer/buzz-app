import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Agent, Agents } from "../../../features/agents/types";
import type { RelayData } from "../../../features/relay/service";
import { createTestSession, deferred } from "../test-helpers";
import type { AgentClient, ToolCallClaim } from "./client";
import { createHostedTools } from "./hosted-tools";

const type = "example.provider/hosted";
const agent = {
  key: "agent-key",
  pubkey: "ab".repeat(32),
  relay: "wss://community.example",
  place: "hosted",
  type,
} as unknown as Agent;
const claimed = (lease: string, root: string | null = "root-1") =>
  ({
    id: "call-1",
    turn: "turn-1",
    channel: "channel-1",
    ...(root ? { root } : {}),
    name: "example_tool",
    args: { action: "report" },
    lease,
    deadline: Date.now() + 120_000,
    leaseExpiresAt: Date.now() + 30_000,
  }) satisfies ToolCallClaim;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1800000000000);
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function fixture() {
  const session = createTestSession(async () => ({
    revision: "secret",
    account: {
      subject: "user",
      email: "a@example.com",
      canUseRemoteAgents: true,
      canUseBuilderlabDecisions: false,
      canUseHostedTranscription: false,
    },
  }));
  await session.signIn();
  const claimToolCall = vi.fn<AgentClient["claimToolCall"]>(
    async () => undefined,
  );
  const settleToolCall = vi.fn<AgentClient["settleToolCall"]>(async () => true);
  const callHostedTool = vi.fn<Agents["callHostedTool"]>(async () => "done");
  const tools = createHostedTools({
    claimToolCall,
    settleToolCall,
  } as unknown as AgentClient);
  const connect = () => ({
    agentActivity: {
      snapshot: () => ({ turns: [] }),
      subscribe: () => () => {},
    },
  });
  let connection = connect();
  const watchers = new Set<() => void>();
  const relay = {
    snapshot: () => ({ status: "ready", cached: false, session: connection }),
    subscribe: (watcher: () => void) => {
      watchers.add(watcher);
      return () => watchers.delete(watcher);
    },
  } as unknown as RelayData;
  /** The relay session changes with no state between the two. */
  const reconnect = () => {
    connection = connect();
    for (const watcher of watchers) watcher();
  };
  const start = () =>
    tools.start({
      agents: {
        snapshot: () => ({ agents: [agent] }) as never,
        subscribe: () => () => {},
        callHostedTool,
      },
      relay,
      session,
      type,
    });
  return {
    tools,
    session,
    start,
    reconnect,
    claimToolCall,
    settleToolCall,
    callHostedTool,
  };
}

it("runs a claimed call as its agent and settles it under the claim's lease", async () => {
  const h = await fixture();
  h.claimToolCall.mockResolvedValueOnce(claimed("lease-1", null));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.callHostedTool).toHaveBeenCalledWith(
    {
      id: "call-1",
      turn: "turn-1",
      pubkey: agent.pubkey,
      channel: "channel-1",
      name: "example_tool",
      args: { action: "report" },
    },
    expect.any(AbortSignal),
  );
  // The host runs only tools the provider names; the claim named this one.
  expect(h.tools.remote.names).toEqual(["example_tool"]);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    { pubkey: agent.pubkey, community: agent.relay },
    expect.objectContaining({ id: "call-1", lease: "lease-1" }),
    { text: "done", isError: false },
    expect.any(AbortSignal),
  );
  stop();
});

it("repeats a lost claim under its id and settles a long call with its newest lease", async () => {
  const h = await fixture();
  const reply = deferred<string>();
  h.callHostedTool.mockReturnValueOnce(reply.promise);
  h.claimToolCall
    .mockRejectedValueOnce(Object.assign(new Error("lost"), { status: 503 }))
    .mockResolvedValueOnce(claimed("lease-1"))
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(claimed("lease-2"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(10_000);
  const ids = h.claimToolCall.mock.calls.map(([, id]) => id);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[1]);
  // The second claim of the running call joins it instead of running again.
  expect(h.callHostedTool).toHaveBeenCalledTimes(1);
  reply.resolve("linked");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ lease: "lease-2" }),
    { text: "linked", isError: false },
    expect.any(AbortSignal),
  );
  stop();
});

it("reports a tool failure, and leaves a call that sign-out stopped for a later claim", async () => {
  const h = await fixture();
  h.callHostedTool.mockRejectedValueOnce(new Error("No task here"));
  h.claimToolCall.mockResolvedValueOnce(claimed("lease-1"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ lease: "lease-1" }),
    { text: "No task here", isError: true },
    expect.any(AbortSignal),
  );

  const reply = deferred<string>();
  h.callHostedTool.mockReturnValueOnce(reply.promise);
  h.claimToolCall.mockResolvedValueOnce({
    ...claimed("lease-3"),
    id: "call-2",
  });
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.callHostedTool).toHaveBeenCalledTimes(2);
  h.session.signOut();
  reply.reject(new DOMException("stopped", "AbortError"));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.settleToolCall).toHaveBeenCalledTimes(1);
  stop();
});

it("stops asking a server that has no tool call routes", async () => {
  const h = await fixture();
  h.claimToolCall.mockRejectedValue(
    Object.assign(new Error("missing"), { status: 404 }),
  );
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.claimToolCall).toHaveBeenCalledTimes(1);
  stop();
});

it("claims again when the connection changes with no state between", async () => {
  const h = await fixture();
  const reply = deferred<string>();
  h.callHostedTool.mockReturnValueOnce(reply.promise);
  h.claimToolCall
    .mockResolvedValueOnce(claimed("lease-1"))
    // The old connection's request ends only when its signal stops it.
    .mockImplementationOnce(
      (_agent, _id, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
    )
    .mockResolvedValueOnce(claimed("lease-2"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.claimToolCall).toHaveBeenCalledTimes(2);
  h.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.claimToolCall).toHaveBeenCalledTimes(3);
  // The stopped run settles nothing, so the call runs again when claimed.
  expect(h.callHostedTool).toHaveBeenCalledTimes(2);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ lease: "lease-2" }),
    { text: "done", isError: false },
    expect.any(AbortSignal),
  );
  reply.reject(new DOMException("stopped", "AbortError"));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.settleToolCall).toHaveBeenCalledTimes(1);
  stop();
});

it("cuts a result that is over the provider's limit", async () => {
  const h = await fixture();
  h.callHostedTool.mockResolvedValueOnce("é".repeat(20_000));
  h.claimToolCall.mockResolvedValueOnce(claimed("lease-1"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  const text = h.settleToolCall.mock.calls[0]?.[2].text ?? "";
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(32 * 1024);
  expect(text).toMatch(/^é+\n\[Result cut: it was over 32 KiB\.\]$/);
  stop();
});
