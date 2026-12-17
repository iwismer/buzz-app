import { expect, it } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import {
  gutterRuns,
  continuesMessageGroup,
  liveAgentsStackWithPrevious,
  newestRow,
  publicMessageNeighbor,
} from "./message-grouping";

const first: ChannelMessage = {
  id: "first",
  channelId: "channel",
  authorId: "author",
  content: "Hello",
  createdAt: new Date(2026, 8, 28, 12).getTime() / 1000,
  mentions: [],
  participants: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
};

it("groups adjacent same-author messages through the five-minute boundary", () => {
  for (const seconds of [0, 1, 299, 300]) {
    expect(
      continuesMessageGroup(first, {
        ...first,
        id: "next",
        createdAt: first.createdAt + seconds,
      }),
    ).toBe(true);
  }
});
it("breaks groups at missing history, author/channel changes, time gaps and reversed time", () => {
  expect(continuesMessageGroup(undefined, first)).toBe(false);
  for (const change of [
    { authorId: "other" },
    { channelId: "other" },
    { createdAt: first.createdAt + 301 },
    { createdAt: first.createdAt - 1 },
  ]) {
    expect(continuesMessageGroup(first, { ...first, ...change })).toBe(false);
  }
});
it("breaks at local midnight even within five minutes", () => {
  const before = {
    ...first,
    createdAt: new Date(2026, 8, 28, 23, 59).getTime() / 1000,
  };
  expect(
    continuesMessageGroup(before, {
      ...first,
      createdAt: before.createdAt + 120,
    }),
  ).toBe(false);
});
it("keeps membership events separate on either side", () => {
  const membership = {
    ...first,
    membership: {} as NonNullable<ChannelMessage["membership"]>,
  };
  expect(continuesMessageGroup(first, membership)).toBe(false);
  expect(continuesMessageGroup(membership, first)).toBe(false);
});

it("keeps thread shares separate from adjacent authored messages", () => {
  const shared = { ...first, sentFromThread: { rootId: "a".repeat(64) } };
  expect(continuesMessageGroup(first, shared)).toBe(false);
  expect(continuesMessageGroup(shared, first)).toBe(false);
});

it("keeps a verified relayed message out of its signer's group", () => {
  const relayed = (verified: boolean) => ({
    ...first,
    id: "relayed",
    relayedFrom: { agent: "agent", verified },
  });
  expect(continuesMessageGroup(first, relayed(true))).toBe(false);
  expect(continuesMessageGroup(relayed(true), first)).toBe(false);
  // Unverified, it is the signer's ordinary message.
  expect(continuesMessageGroup(first, relayed(false))).toBe(true);
});

it("keeps automation bylines on every row, even for a common signer and owner", () => {
  const workflow = { ...first, workflowOwnerId: "owner" };
  expect(continuesMessageGroup(first, workflow)).toBe(false);
  expect(continuesMessageGroup(workflow, first)).toBe(false);
  expect(continuesMessageGroup(workflow, { ...workflow, id: "next" })).toBe(
    false,
  );
});

it("continues a reply into activity but starts the next public reply separately", () => {
  const activity = { ...first, id: "activity", audience: "agents" as const };
  expect(continuesMessageGroup(first, activity)).toBe(true);
  expect(continuesMessageGroup(activity, { ...activity, id: "next" })).toBe(
    true,
  );
  expect(continuesMessageGroup(activity, first)).toBe(false);
});

it.each([-1, 1] as const)(
  "does not bridge another author's visible activity in direction %s",
  (direction) => {
    const rows = [
      first,
      { ...first, id: "work", authorId: "agent", audience: "agents" as const },
      { ...first, id: "followup" },
    ];
    const index = direction === 1 ? 0 : 2;
    expect(publicMessageNeighbor(rows, index, direction)).toBeUndefined();
    rows[1] = { ...first, id: "work", audience: "agents" };
    expect(publicMessageNeighbor(rows, index, direction)?.id).toBe(
      direction === 1 ? "followup" : "first",
    );
  },
);

it("finds the newest row that passes, or none", () => {
  const rows = ["a", "b", "c"].map((id) => ({ ...first, id }));
  expect(newestRow(rows, () => true)?.id).toBe("c");
  expect(newestRow(rows, (row) => row.id !== "c")?.id).toBe("b");
  expect(newestRow(rows, () => false)).toBeUndefined();
  expect(newestRow([], () => true)).toBeUndefined();
});

it("folds eligible title runs without breaking the surrounding author's group", () => {
  const titles = [1, 2].map((i) => ({
    ...first,
    id: `title-${i}`,
    threadTitle: true as const,
    createdAt: first.createdAt + i,
  }));
  const last = { ...first, id: "last", createdAt: first.createdAt + 3 };
  const rows = [first, ...titles, last];
  const runs = gutterRuns(rows, (row) => !!row.threadTitle);
  expect(runs.map((run) => run.ids)).toEqual([["title-1", "title-2"]]);
  const ids = new Set(runs.flatMap((run) => run.ids));
  expect(publicMessageNeighbor(rows, 0, 1, ids)).toBe(last);
  expect(publicMessageNeighbor(rows, 3, -1, ids)).toBe(first);
  expect(continuesMessageGroup(first, last)).toBe(true);
  expect(
    gutterRuns(rows, (row) => !!row.threadTitle, "title-2").map(
      (run) => run.ids,
    ),
  ).toEqual([["title-1"], ["title-2"]]);
});

it("keeps adjacent notices with titles up to the next divider or conversation row", () => {
  const title = { ...first, id: "title", threadTitle: true as const };
  const next = { ...title, id: "next" };
  const member = {
    ...first,
    id: "added",
    membership: {
      type: "member_joined" as const,
      actor: "author",
      target: "peer",
    },
  };
  const removed = {
    ...member,
    id: "removed",
    membership: { ...member.membership, type: "member_removed" as const },
  };
  const notice = { ...removed, membershipRows: [member, removed] };
  const eligible = (row: ChannelMessage) => !!row.threadTitle;
  const rows = [title, notice, next];
  const runs = gutterRuns(rows, eligible);
  expect(runs).toHaveLength(1);
  expect(runs[0]?.items).toEqual(rows);
  expect(runs[0]?.gutter).toEqual([title, next]);
  expect(runs[0]?.memberships).toEqual([notice]);
  expect(gutterRuns(rows, eligible, member.id).map((run) => run.ids)).toEqual([
    [title.id],
    [notice.id, next.id],
  ]);
  expect(
    gutterRuns(
      [title, notice, { ...next, createdAt: next.createdAt + 86400 }],
      eligible,
    ).map((run) => run.ids),
  ).toEqual([[title.id, notice.id], [next.id]]);
  expect(
    gutterRuns([notice, first, title], eligible).map((run) => run.ids),
  ).toEqual([[title.id]]);
});

it("stacks a live typing preview only when the sole live agent matches the previous author", () => {
  expect(liveAgentsStackWithPrevious(["agent-a"], "agent-a")).toBe(true);
  expect(liveAgentsStackWithPrevious(["agent-a", "agent-b"], "agent-a")).toBe(
    false,
  );
  expect(liveAgentsStackWithPrevious(["agent-b"], "agent-a")).toBe(false);
  expect(liveAgentsStackWithPrevious([], "agent-a")).toBe(false);
  expect(liveAgentsStackWithPrevious(["agent-a"], undefined)).toBe(false);
});
