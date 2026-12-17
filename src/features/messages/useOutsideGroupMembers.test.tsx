// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import type { ComposerSession } from "./composer-session";
import { useOutsideGroupMembers } from "./useOutsideGroupMembers";

afterEach(cleanup);

const key = (n: number) => n.toString(16).padStart(64, "0");
const viewer = key(1);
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

// Send checked the groups again: @design gained key(4) since the directory
// read.
const verified = [
  {
    id: "33333333-3333-4333-8333-333333333333",
    handle: "design",
    members: [key(1), key(2), key(3), key(4)],
  },
  {
    id: "44444444-4444-4444-8444-444444444444",
    handle: "ops",
    members: [key(1)],
  },
];

function setup(canAdd = true, channelType = "stream") {
  const list = {
    status: "ready",
    channels: [
      {
        id: "room",
        name: "room",
        channelType,
        members: [viewer],
        viewerMembership: { pubkey: viewer, joined: true },
      },
    ],
  };
  const add = vi.fn(async () => {});
  const session = {
    viewer,
    outbox: { supports: () => canAdd },
    memberAdditions: { add },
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
  let api!: ReturnType<typeof useOutsideGroupMembers>;
  function Strip() {
    api = useOutsideGroupMembers({
      session,
      channelId: "room",
      channelName: "room",
      groups: directory.groups.map(({ id, handle }) => ({ id, handle })),
      sending: false,
      focusComposer() {},
    });
    return api.strip;
  }
  const view = render(
    <ToastProvider>
      <Strip />
    </ToastProvider>,
  );
  return { add, view, api: () => api, Strip };
}

it("names a mentioned group's people outside the channel, and adds only the people it showed, asking again when the group grew", async () => {
  const user = userEvent.setup();
  const h = setup();
  expect(screen.getByRole("group")).toHaveTextContent(
    "2 people in @design aren't in this channel.",
  );
  // Everyone in @ops is here, so it gets no row.
  expect(screen.getAllByText(/aren't in this channel/)).toHaveLength(1);
  // Off by default: send adds nobody.
  await act(() =>
    h.api().prepare(new AbortController().signal, () => true, verified),
  );
  expect(h.add).not.toHaveBeenCalled();
  await user.click(
    screen.getByRole("switch", {
      name: "Add the people in @design when I send",
    }),
  );
  expect(screen.getByRole("group")).toHaveTextContent(
    "2 people in @design will be added to this channel when you send.",
  );
  // The relay has a third person the row didn't show: nobody is added, and
  // the row shows all three, switched off, to agree to again.
  act(() =>
    expect(() => h.api().confirm(verified)).toThrow(
      "@design has changed since you switched on adding them. Check who will be added, then send again.",
    ),
  );
  expect(h.add).not.toHaveBeenCalled();
  expect(screen.getByRole("group")).toHaveTextContent(
    "3 people in @design aren't in this channel.",
  );
  await user.click(
    screen.getByRole("switch", {
      name: "Add the people in @design when I send",
    }),
  );
  h.api().confirm(verified);
  await act(() =>
    h.api().prepare(new AbortController().signal, () => true, verified),
  );
  expect(h.add.mock.calls).toEqual([
    ["room", key(2)],
    ["room", key(3)],
    ["room", key(4)],
  ]);
});

it("asks again when someone its row promised to add has left the group, adding no one", async () => {
  const user = userEvent.setup();
  const h = setup();
  await user.click(
    screen.getByRole("switch", {
      name: "Add the people in @design when I send",
    }),
  );
  // key(2) left @design since its row was switched on.
  const shrunk = [
    {
      id: "33333333-3333-4333-8333-333333333333",
      handle: "design",
      members: [key(1), key(3)],
    },
  ];
  act(() =>
    expect(() => h.api().confirm(shrunk)).toThrow(
      "@design has changed since you switched on adding them. Check who will be added, then send again.",
    ),
  );
  expect(h.add).not.toHaveBeenCalled();
  expect(screen.getByRole("group")).toHaveTextContent(
    "1 person in @design isn't in this channel.",
  );
  expect(
    screen.getByRole("switch", {
      name: "Add the people in @design when I send",
    }),
  ).not.toBeChecked();
});

it("keeps the draft when an addition fails, and offers no switch to someone who can't add members", async () => {
  const user = userEvent.setup();
  const h = setup();
  h.add.mockRejectedValueOnce(new Error("Not allowed."));
  await user.click(screen.getByRole("switch"));
  await expect(
    h.api().prepare(new AbortController().signal, () => true, verified),
  ).rejects.toThrow("Couldn't add 1 person: Not allowed. Your draft is kept.");
  cleanup();
  setup(false);
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByRole("group")).toHaveTextContent(
    "You can't add members here.",
  );
});

it("names a group's people outside a DM, which adds no one from a mention", () => {
  setup(true, "dm");
  expect(
    screen.getByRole("group", { name: "Group members outside this DM" }),
  ).toHaveTextContent("2 people in @design aren't in this DM.");
  expect(screen.queryByRole("switch")).toBeNull();
});
