// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Activity, StrictMode, Suspense } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createAgentActivity } from "../agents/activity";
import { createLocalAgentActivity } from "../agents/local-activity";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { keypair, signed } from "../relay/testing";
import { createTyping } from "../relay/typing";
import {
  ActivityIndicatorPresentation,
  useReplacedTypers,
} from "../conversation/typing-presentation";
import { useActivityIndicator } from "./use-activity-indicator";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const agent = keypair();
const viewer = keypair();
const epoch = 1_800_000_000;
const thread = "c".repeat(64);
const otherThread = "d".repeat(64);
const row = (id: string, threadRootId?: string): ChannelMessage => ({
  id,
  channelId: "here",
  ...(threadRootId ? { threadRootId, replyParentId: threadRootId } : {}),
  authorId: agent.pubkey,
  createdAt: 100,
  content: "",
  mentions: [],
  attachments: [],
  reactions: [],
  participants: [],
  replyCount: 0,
});
const pulse = (channelId: string, root?: string, createdAt = epoch) =>
  signed(agent, {
    kind: 20002,
    content: "",
    tags: [["h", channelId], ...(root ? [["e", root, "", "reply"]] : [])],
    created_at: createdAt,
  });

it("shows typing only in its own conversation and thread until it expires", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const typing = createTyping(
    viewer.pubkey,
    () => true,
    (listener) => listener(),
  );
  const session = { typing: typing.capability } as unknown as RelaySession;
  function Indicator(props: { label: string; message: ChannelMessage }) {
    const live = useActivityIndicator(session, props.message, true);
    return live ? <span>{props.label}</span> : null;
  }
  try {
    render(
      <>
        <Indicator label="Channel typing" message={row("top")} />
        <Indicator label="Thread typing" message={row("reply", thread)} />
      </>,
    );

    act(() =>
      typing.accept([pulse("elsewhere"), pulse("elsewhere", thread)], true),
    );
    expect(screen.queryByText("Channel typing")).toBeNull();
    expect(screen.queryByText("Thread typing")).toBeNull();
    act(() => typing.accept([pulse("here", otherThread)], true));
    expect(screen.queryByText("Thread typing")).toBeNull();

    act(() => typing.accept([pulse("here")], true));
    expect(screen.getByText("Channel typing")).toBeVisible();
    expect(screen.queryByText("Thread typing")).toBeNull();
    act(() => typing.accept([pulse("here", thread)], true));
    expect(screen.getByText("Thread typing")).toBeVisible();

    act(() => vi.advanceTimersByTime(8_000));
    expect(screen.queryByText("Channel typing")).toBeNull();
    expect(screen.queryByText("Thread typing")).toBeNull();
  } finally {
    typing.dispose();
  }
});

it("replaces typing only while the row owns live activity for its request and thread", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const typing = createTyping(
    viewer.pubkey,
    () => true,
    (listener) => listener(),
  );
  const local = createLocalAgentActivity();
  const activity = createAgentActivity(
    true,
    () => {},
    () => true,
    undefined,
    undefined,
    { source: local.reader, scope: "test" },
  );
  const release = activity.queries.activate();
  const session = {
    typing: typing.capability,
    agentActivity: activity.queries,
  } as unknown as RelaySession;
  const reply = row("reply", thread);
  function Indicator(props: { eligible: boolean; requestId?: string }) {
    const live = useActivityIndicator(
      session,
      reply,
      props.eligible,
      undefined,
      props.requestId,
    );
    return live ? <span>Thread typing</span> : null;
  }
  function Replaced() {
    const agents = useReplacedTypers(session, "here", thread);
    return <span>replaced: {[...agents].join(",")}</span>;
  }
  const view = (eligible: boolean, requestId?: string) => (
    <ActivityIndicatorPresentation>
      <Indicator eligible={eligible} {...(requestId ? { requestId } : {})} />
      <Replaced />
    </ActivityIndicatorPresentation>
  );
  try {
    const { rerender } = render(view(true));
    act(() => typing.accept([pulse("here", thread)], true));
    expect(screen.getByText("Thread typing")).toBeVisible();

    // Work in another thread of the channel changes the channel's activity.
    const work = local.begin({
      scope: "test",
      agent: viewer.pubkey,
      channelId: "here",
      messageId: otherThread,
      threadRootId: otherThread,
    });
    act(() => work.started());
    act(() => work.step("Read", "notes.md"));
    act(() => work.step("Edit", "notes.md"));
    expect(screen.getByText("Thread typing")).toBeVisible();
    expect(screen.getByText(`replaced: ${agent.pubkey}`)).toBeVisible();

    // A row that loses eligibility gives the typing indicator back.
    rerender(view(false));
    expect(screen.queryByText("Thread typing")).toBeNull();
    expect(screen.getByText("replaced:")).toBeVisible();
    rerender(view(true));
    expect(screen.getByText("Thread typing")).toBeVisible();

    act(() => vi.advanceTimersByTime(8_000));
    expect(screen.queryByText("Thread typing")).toBeNull();

    // With the same activity, a row eligible again for another request shows
    // that request's live state.
    const own = local.begin({
      scope: "test",
      agent: agent.pubkey,
      channelId: "here",
      messageId: "request-b",
      threadRootId: thread,
    });
    act(() => own.started());
    rerender(view(true, "request-a"));
    expect(screen.queryByText("Thread typing")).toBeNull();
    rerender(view(false, "request-a"));
    rerender(view(true, "request-b"));
    expect(screen.getByText("Thread typing")).toBeVisible();
  } finally {
    release();
    activity.dispose();
    typing.dispose();
  }
});

it.each(["hide", "suspend", "unmount"] as const)(
  "releases typing replacement on %s and reads the current activity on return",
  (mode) => {
    vi.useFakeTimers();
    vi.setSystemTime(epoch * 1000);
    const typing = createTyping(
      viewer.pubkey,
      () => true,
      (listener) => listener(),
    );
    const session = { typing: typing.capability } as unknown as RelaySession;
    const reply = row("reply", thread);
    const pending = new Promise<never>(() => {});
    function Indicator({ suspended }: { suspended: boolean }) {
      const live = useActivityIndicator(session, reply, true);
      if (suspended) throw pending;
      return live ? <span>Thread typing</span> : null;
    }
    function Replaced() {
      const agents = useReplacedTypers(session, "here", thread);
      return <span>replaced: {[...agents].join(",")}</span>;
    }
    const view = (closed: boolean) => (
      <StrictMode>
        <ActivityIndicatorPresentation>
          <Activity mode={closed && mode === "hide" ? "hidden" : "visible"}>
            <Suspense fallback={<span>Loading thread</span>}>
              {closed && mode === "unmount" ? null : (
                <Indicator suspended={closed && mode === "suspend"} />
              )}
            </Suspense>
          </Activity>
          <Replaced />
        </ActivityIndicatorPresentation>
      </StrictMode>
    );
    try {
      const { rerender } = render(view(false));
      act(() => typing.accept([pulse("here", thread)], true));
      expect(screen.getByText("Thread typing")).toBeVisible();
      expect(screen.getByText(`replaced: ${agent.pubkey}`)).toBeVisible();

      rerender(view(true));
      expect(screen.getByText("replaced:")).toBeVisible();
      act(() => vi.advanceTimersByTime(8_000));
      rerender(view(false));
      expect(screen.queryByText("Thread typing")).toBeNull();
      expect(screen.getByText("replaced:")).toBeVisible();

      act(() => typing.accept([pulse("here", thread, epoch + 8)], true));
      expect(screen.getByText("Thread typing")).toBeVisible();
      expect(screen.getByText(`replaced: ${agent.pubkey}`)).toBeVisible();
    } finally {
      typing.dispose();
    }
  },
);

it("uses the relayed agent rather than the human signer for verified relayed rows", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const owner = keypair();
  const typing = createTyping(
    viewer.pubkey,
    () => true,
    (listener) => listener(),
  );
  const session = { typing: typing.capability } as unknown as RelaySession;
  const relayedRow: ChannelMessage = {
    ...row("relayed-reply", thread),
    authorId: owner.pubkey,
    audience: "agents",
    relayedFrom: { agent: agent.pubkey, verified: true },
  };
  const ownerPulse = signed(owner, {
    kind: 20002,
    content: "",
    tags: [
      ["h", "here"],
      ["e", thread, "", "reply"],
    ],
    created_at: epoch,
  });
  function Indicator() {
    const live = useActivityIndicator(session, relayedRow, true);
    return live ? <span>Relayed agent live</span> : null;
  }
  function Replaced() {
    const agents = useReplacedTypers(session, "here", thread);
    return <span>replaced: {[...agents].join(",")}</span>;
  }
  try {
    render(
      <ActivityIndicatorPresentation>
        <Indicator />
        <Replaced />
      </ActivityIndicatorPresentation>,
    );

    act(() => typing.accept([ownerPulse], true));
    expect(screen.queryByText("Relayed agent live")).toBeNull();
    expect(screen.getByText("replaced:")).toBeVisible();

    act(() => typing.accept([pulse("here", thread)], true));
    expect(screen.getByText("Relayed agent live")).toBeVisible();
    expect(screen.getByText(`replaced: ${agent.pubkey}`)).toBeVisible();
  } finally {
    typing.dispose();
  }
});
