// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { ComposerSession } from "./composer-session";
import { useOutsideGroupMembers } from "./useOutsideGroupMembers";

afterEach(cleanup);

const key = (n: number) => n.toString(16).padStart(64, "0");
const directory = {
  status: "ready",
  groups: [
    {
      id: "33333333-3333-4333-8333-333333333333",
      name: "Design",
      handle: "design",
      members: [key(1), key(2), key(3)],
    },
    {
      id: "44444444-4444-4444-8444-444444444444",
      name: "Ops",
      handle: "ops",
      members: [key(1)],
    },
  ],
};
const list = {
  status: "ready",
  channels: [{ id: "room", name: "Room", members: [key(1)] }],
};
const session = {
  groupMentions: {
    available: true,
    snapshot: () => directory,
    subscribe: () => () => {},
    ensure: async () => {},
  },
  channels: {
    list: () => list,
    subscribeList: () => () => {},
    get: () => undefined,
  },
} as unknown as ComposerSession;

function Strip({ text }: { text: string }) {
  return useOutsideGroupMembers({ session, channelId: "room", text });
}

it("names each mentioned group with people outside the channel, and how many", () => {
  const { rerender } = render(<Strip text="@design and @ops, look" />);
  expect(screen.getByRole("group")).toHaveTextContent(
    "2 people in @design aren't in this channel and won't be notified.",
  );
  // Everyone in @ops is here, so it gets no row.
  expect(screen.getAllByText(/won't be notified/)).toHaveLength(1);
  rerender(<Strip text="no groups here" />);
  expect(screen.queryByRole("group")).toBeNull();
});
