// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RelayEvent } from "../../features/relay/events";
import {
  createReminders,
  type Reminder,
  type Reminders,
} from "../../features/relay/reminders";
import type { RelayData } from "../../features/relay/service";
import type { Navigation } from "../../features/navigation/controller";
import userEvent from "@testing-library/user-event";
import { RemindersPage } from "./RemindersPage";
import { apply } from "./index";
import { mediaUrl } from "../../features/relay/transport";

afterEach(cleanup);

const viewer = "v";
const now = 1_000_000;
const reminder = (
  id: string,
  status: Reminder["status"],
  createdAt: number,
  notBefore?: number,
): Reminder => ({
  id,
  eventId: `${id}-event`,
  createdAt,
  status,
  ...(notBefore !== undefined ? { notBefore } : {}),
  target: {
    eventId: `${id}-message`,
    channelId: "c",
    preview: id,
    authorPubkey: "a",
  },
});

/** The session reads the page makes beside reminders: channel names, author profiles. */
const channelList = {
  status: "ready",
  channels: [{ id: "c", name: "general", channelType: "stream" }],
};
const authorPicture = `https://community/media/${"a".repeat(64)}.png`;
const authors = new Map([["a", { name: "Ada", picture: authorPicture }]]);
const sessionParts = {
  channels: {
    ensureList: () => () => {},
    subscribeList: () => () => {},
    list: () => channelList,
  },
  profiles: {
    snapshot: () => authors,
    subscribe: () => () => {},
    ensure: () => Promise.resolve(),
  },
  media: (url: string, size?: "small") =>
    mediaUrl(url, (target) => target, "https://community", size),
};

it.each([
  "The answer is ||Rosebud||",
  "The answer is ||Rosebud…",
  "The answer is ||decoy || Rosebud || more||",
])("redacts the old saved preview: %s", (preview) => {
  const state = {
    status: "ready",
    reminders: [reminder(preview, "pending", 1, now + 600)],
  };
  page({
    snapshot: () => state,
    subscribe: () => () => {},
  } as unknown as Reminders);
  const row = screen.getByRole("listitem");
  expect(row).toHaveTextContent("The answer is [Spoiler]");
  expect(row).not.toHaveTextContent("Rosebud");
});

it("lists done and dismissed items newest first under Completed", async () => {
  const user = userEvent.setup();
  const state = {
    status: "ready" as const,
    reminders: [
      reminder("overdue item", "pending", 1, now - 60),
      reminder("older done", "done", 10),
      reminder("newer done", "done", 20),
      reminder("cancelled item", "cancelled", 30),
    ],
  };
  const reminders = {
    snapshot: () => state,
    subscribe: () => () => {},
    snooze: vi.fn(() => Promise.resolve()),
  } as unknown as Reminders;
  const connection = {
    status: "ready",
    scope: `https://community:${viewer}`,
    viewer,
    session: { reminders, ...sessionParts },
  };
  const relay = {
    snapshot: () => connection,
    subscribe: () => () => {},
  } as unknown as RelayData;
  const open = vi.fn(() => Promise.resolve({ status: "opened" }));
  render(
    <RemindersPage
      relay={relay}
      navigator={{ open } as unknown as Navigation}
      clock={{ subscribe: () => () => {}, read: () => now }}
    />,
  );
  const overdue = screen.getByRole("region", { name: "Due now" });
  // Like Activity, the row names the author and the conversation.
  expect(within(overdue).getByText("Ada")).toBeVisible();
  expect(within(overdue).getByText("#general")).toBeVisible();
  expect(
    within(overdue).getByRole("button", { name: "More actions: Ada" }),
  ).toBeVisible();
  expect(
    within(overdue).getByText(
      `Due at ${new Date((now - 60) * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`,
      { selector: "time" },
    ),
  ).toBeVisible();
  expect(overdue.querySelector("img")).toHaveAttribute(
    "src",
    authorPicture.replace(/\.png$/, ".thumb.webp"),
  );
  // The row's open action still conveys what the reminder is and when.
  expect(
    within(overdue).getByRole("button", {
      name: "Open message from Ada in #general",
    }),
  ).toHaveAccessibleDescription("overdue item Overdue · 1 minute ago");
  expect(screen.queryByText("newer done")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Completed" }));
  expect(screen.queryByText("overdue item")).toBeNull();
  const done = screen.getByRole("region", { name: "Completed" });
  const rows = within(done).getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringContaining("Dismissed"),
    expect.stringContaining("newer done"),
    expect.stringContaining("older done"),
  ]);
  // Finished items can be opened, relabeled or brought back, never completed again.
  expect(
    within(rows[1] as HTMLElement)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual([
    "Restore: Ada",
    "Open message from Ada in #general",
    "No label, change label: Ada",
    "Remind me again: Ada",
    "More actions: Ada",
  ]);
  fireEvent.click(
    within(rows[1] as HTMLElement).getByRole("button", {
      name: "Open message from Ada in #general",
    }),
  );
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ messageId: "newer done-message" }),
  );
  await user.click(
    within(rows[1] as HTMLElement).getByRole("button", {
      name: "More actions: Ada",
    }),
  );
  await user.click(
    await screen.findByRole("menuitem", { name: "Open conversation" }),
  );
  expect(open).toHaveBeenLastCalledWith({
    version: 1,
    kind: "conversation",
    scope: { communityOrigin: "https://community", viewer },
    channelId: "c",
  });
});

it("marks done, snoozes, relabels and dismisses a pending item from its row", async () => {
  const user = userEvent.setup();
  const state = {
    status: "ready" as const,
    reminders: [reminder("due soon", "pending", 1, now + 600)],
  };
  const reminders = {
    snapshot: () => state,
    subscribe: () => () => {},
    complete: vi.fn(() => Promise.resolve()),
    snooze: vi.fn(() => Promise.resolve()),
    relabel: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(() => Promise.resolve()),
  } as unknown as Reminders;
  page(reminders);
  const row = screen.getByRole("listitem");
  expect(within(row).getByText("due soon")).toBeVisible();
  await user.click(
    within(row).getByRole("button", { name: "No label, change label: Ada" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Keep" }));
  expect(reminders.relabel).toHaveBeenCalledWith("due soon", "keep");
  await user.click(within(row).getByRole("button", { name: "Mark done: Ada" }));
  expect(reminders.complete).toHaveBeenCalledWith("due soon");
  await user.click(within(row).getByRole("button", { name: "Snooze: Ada" }));
  await user.click(await screen.findByRole("menuitem", { name: /^In 1 hour/ }));
  expect(reminders.snooze).toHaveBeenCalledWith("due soon", expect.any(Number));
  await user.click(within(row).getByRole("button", { name: "Snooze: Ada" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Remove due time" }),
  );
  expect(reminders.snooze).toHaveBeenLastCalledWith("due soon", undefined);
  await user.click(
    within(row).getByRole("button", { name: "More actions: Ada" }),
  );
  expect(await screen.findByText("Ada · #general")).toBeVisible();
  await user.click(await screen.findByRole("menuitem", { name: "Dismiss" }));
  expect(reminders.cancel).toHaveBeenCalledWith("due soon");
});

it("edits a pending item's note from its row without moving an overdue due time", async () => {
  const user = userEvent.setup();
  const overdue = now - 60;
  const item = { ...reminder("call back", "pending", 1, overdue), note: "Ask" };
  const state = { status: "ready", reminders: [item] };
  const reminders = {
    snapshot: () => state,
    subscribe: () => () => {},
    edit: vi.fn(() => Promise.resolve()),
  } as unknown as Reminders;
  page(reminders);
  const more = screen.getByRole("button", { name: "More actions: Ada" });
  await user.click(more);
  await user.click(await screen.findByRole("menuitem", { name: "Edit…" }));
  const editor = await screen.findByRole("dialog", { name: "Edit saved item" });
  expect(
    within(editor).getByRole("checkbox", { name: "Remind me" }),
  ).toBeChecked();
  const note = within(editor).getByRole("textbox", { name: /^Note/ });
  expect(note).toHaveValue("Ask");
  await user.type(note, "{Enter}about the launch");
  await user.click(within(editor).getByRole("button", { name: "Save" }));
  expect(reminders.edit).toHaveBeenCalledExactlyOnceWith("call back", {
    notBefore: overdue,
    note: "Ask\nabout the launch",
  });
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(more).toHaveFocus();
  // Without Remind me it stays saved, undated; ⌘Enter saves from the note.
  await user.click(more);
  await user.click(await screen.findByRole("menuitem", { name: "Edit…" }));
  const again = await screen.findByRole("dialog", { name: "Edit saved item" });
  await user.click(within(again).getByRole("checkbox", { name: "Remind me" }));
  // The picker stays, turned off.
  expect(
    within(again).getByRole("button", { name: /^Remind me time/ }),
  ).toBeDisabled();
  expect(within(again).getByText("No reminder")).toBeVisible();
  await user.type(
    within(again).getByRole("textbox", { name: /^Note/ }),
    "{Meta>}{Enter}{/Meta}",
  );
  expect(reminders.edit).toHaveBeenLastCalledWith("call back", {
    notBefore: undefined,
    note: "Ask",
  });
});

it("keeps a note-only item's note from being cleared", async () => {
  const user = userEvent.setup();
  page([
    {
      id: "note",
      eventId: "note-event",
      createdAt: 1,
      status: "pending",
      note: "stand-up",
    },
  ]);
  await user.click(
    screen.getByRole("button", { name: "More actions: Reminder" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Edit…" }));
  const editor = await screen.findByRole("dialog", { name: "Edit saved item" });
  await user.clear(within(editor).getByRole("textbox", { name: /^Note/ }));
  expect(within(editor).getByRole("button", { name: "Save" })).toBeDisabled();
});

it("shows a note-only reminder without an open action", () => {
  page([
    {
      id: "note",
      eventId: "note-event",
      createdAt: 1,
      status: "pending",
      notBefore: now + 600,
      note: "stand-up",
    },
    {
      id: "old note",
      eventId: "old-note-event",
      createdAt: 1,
      status: "done",
      note: "retro",
    },
  ]);
  const row = screen.getByRole("listitem");
  expect(
    within(row).getByRole("button", { name: "More actions: Reminder" }),
  ).toBeVisible();
  expect(within(row).getByText("stand-up")).toBeVisible();
  expect(
    within(row).queryByRole("button", { name: /^Open message/ }),
  ).toBeNull();
  // A finished note has nothing to open, but can still be restored.
  fireEvent.click(screen.getByRole("tab", { name: "Completed" }));
  const done = within(
    screen.getByRole("region", { name: "Completed" }),
  ).getByRole("listitem");
  expect(
    within(done)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual([
    "Restore: Reminder",
    "No label, change label: Reminder",
    "Remind me again: Reminder",
    "More actions: Reminder",
  ]);
});

it("recovers a failed first history read through Retry, then notifies", async () => {
  vi.useFakeTimers({ now: now * 1000 });
  try {
    const live = {
      id: "live",
      pubkey: viewer,
      kind: 30300,
      created_at: now,
      tags: [
        ["d", "live"],
        ["not_before", String(now + 3)],
      ],
      content: JSON.stringify({ note: "stand-up", status: "pending" }),
      sig: "",
    } as unknown as RelayEvent;
    const query = vi
      .fn<() => Promise<RelayEvent[]>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue([]);
    const model = createReminders({
      viewer,
      signal: new AbortController().signal,
      host: {
        decode: async (events) =>
          events.map((e) => ({
            eventId: e.id,
            content: JSON.parse(e.content),
          })),
        sign: vi.fn(),
      },
      query,
      publish: async () => {},
    });
    const connection = {
      status: "ready",
      scope: `https://community.example:${viewer}`,
      viewer,
      session: {
        reminders: model.capability,
        ...sessionParts,
        live: {
          subscribe: () => () => {},
          snapshot: () => ({ roster: { state: "verified" } }),
        },
      },
    };
    const submit = vi.fn(() => Promise.resolve());
    let Page: () => ReactNode = () => null;
    apply({
      relay: { snapshot: () => connection, subscribe: () => () => {} },
      notifications: { register: () => ({ submit }) },
      pages: {
        register: (page: { component: () => ReactNode }) => {
          Page = page.component;
        },
      },
      navigation: {},
      conversation: { registerMessageAction: vi.fn() },
      inject: vi.fn(),
      effect: (body: () => void) => body(),
    } as unknown as Parameters<typeof apply>[0]);
    render(<Page />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    const retry = screen.getByRole("button", { name: "Retry" });
    act(() => model.receive([live]));
    await act(() => vi.advanceTimersByTimeAsync(0));
    // The live arrival fills the list, but history is still incomplete.
    expect(screen.getByText("stand-up")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Some saved items could not be loaded.",
    );
    fireEvent.click(retry);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(query).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sourceKey: `live:${now + 3}` }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("ages due labels while open, with no reminder or live events", async () => {
  // 11:55 PM local, so the run crosses an overdue boundary and midnight.
  const start = new Date(2026, 0, 5, 23, 55).getTime();
  vi.useFakeTimers({ now: start });
  try {
    const at = Math.floor(start / 1000);
    const state = {
      status: "ready" as const,
      hydrated: true,
      reminders: [
        reminder("came due", "pending", 1, at - 30),
        reminder("morning", "pending", 1, at + 9 * 3600 + 5 * 60),
      ],
    };
    const connection = {
      status: "ready",
      scope: `https://community.example:${viewer}`,
      viewer,
      session: {
        reminders: {
          snapshot: () => state,
          subscribe: () => () => {},
          refresh: () => Promise.resolve(),
        },
        ...sessionParts,
        live: {
          subscribe: () => () => {},
          snapshot: () => ({ roster: { state: "verified" } }),
        },
      },
    };
    let Page: () => ReactNode = () => null;
    apply({
      relay: { snapshot: () => connection, subscribe: () => () => {} },
      notifications: { register: () => ({ submit: () => Promise.resolve() }) },
      pages: {
        register: (page: { component: () => ReactNode }) => {
          Page = page.component;
        },
      },
      navigation: {},
      conversation: { registerMessageAction: vi.fn() },
      inject: vi.fn(),
      effect: (body: () => void) => body(),
    } as unknown as Parameters<typeof apply>[0]);
    render(<Page />);
    // Rows move between day groups as the clock crosses midnight.
    const labels = () =>
      screen
        .getAllByRole("listitem")
        .map((row) => row.querySelector("[data-reminder-due]")?.textContent);
    expect(labels()).toEqual([
      "Overdue · just now",
      expect.stringMatching(/^Tomorrow at /),
    ]);
    await act(() => vi.advanceTimersByTimeAsync(11 * 60_000));
    expect(labels()).toEqual([
      "Overdue · 11 minutes ago",
      expect.stringMatching(/^Today at /),
    ]);
  } finally {
    vi.useRealTimers();
  }
});

function page(source: Reminder[] | Reminders) {
  const state = { status: "ready" as const, reminders: source };
  const reminders = Array.isArray(source)
    ? ({
        snapshot: () => state,
        subscribe: () => () => {},
      } as unknown as Reminders)
    : source;
  const connection = {
    status: "ready",
    scope: `https://community:${viewer}`,
    viewer,
    session: { reminders, ...sessionParts },
  };
  render(
    <RemindersPage
      relay={
        {
          snapshot: () => connection,
          subscribe: () => () => {},
        } as unknown as RelayData
      }
      navigator={{ open: vi.fn() } as unknown as Navigation}
      clock={{ subscribe: () => () => {}, read: () => now }}
    />,
  );
}

it("renders a reminder due past JavaScript's Date range without its due label", () => {
  // The relay accepts any safe-integer not_before; this one has no Date.
  page([reminder("far future", "pending", 1, 8_640_000_000_001)]);
  const row = screen.getByRole("listitem");
  expect(within(row).getByText("far future")).toBeVisible();
  expect(
    within(row).getByRole("button", {
      name: "Open message from Ada in #general",
    }),
  ).toHaveAccessibleDescription("far future");
});

const hint =
  "Save a message with the bookmark that appears when you hover it, or from its menu.";

it("says the list is caught up when only completed items exist", () => {
  page([reminder("finished", "done", 1)]);
  expect(screen.getByText("You're all caught up")).toBeVisible();
  expect(screen.getByRole("tab", { name: "Completed" })).toBeVisible();
});

it("filters by label, leaving unlabeled items under All", async () => {
  const user = userEvent.setup();
  page([
    { ...reminder("to-do item", "pending", 3), label: "to-do" },
    { ...reminder("keep item", "pending", 2), label: "keep" },
    reminder("unlabeled item", "pending", 1),
  ]);
  expect(screen.getByRole("tab", { name: "All 3" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(
    screen.getByRole("button", { name: "To-do, change label: Ada" }),
  ).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "To-do 1" }));
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(
    [expect.stringContaining("to-do item")],
  );
  // The filter already names the label, so rows don't repeat it.
  expect(screen.queryByRole("button", { name: /change label/ })).toBeNull();
  await user.click(screen.getByRole("tab", { name: "Keep 1" }));
  expect(screen.getByText("keep item")).toBeVisible();
  expect(screen.queryByText("unlabeled item")).toBeNull();
});

it("reads a label this build doesn't offer as no label", async () => {
  const user = userEvent.setup();
  page([{ ...reminder("old item", "pending", 1), label: "reply" }]);
  const chip = screen.getByRole("button", {
    name: "No label, change label: Ada",
  });
  expect(screen.getByRole("tab", { name: "All 1" })).toBeVisible();
  await user.click(chip);
  const keep = await screen.findByRole("menuitem", { name: "Keep" });
  // The hint is the item's description, so the name stays the label's.
  expect(keep).toHaveAccessibleDescription("Read or look up later");
  expect(screen.queryByRole("menuitem", { name: "Remove label" })).toBeNull();
});

it("cuts a long note on screen and keeps it whole for screen readers", () => {
  const note = `${"word ".repeat(50)}end`;
  page([{ ...reminder("noted", "pending", 1), note }]);
  const row = screen.getByRole("listitem");
  expect(within(row).getByTitle(note)).toBeVisible();
  expect(within(row).getByText(/…$/)).toHaveAttribute("aria-hidden", "true");
  expect(within(row).getByText(note.trim())).toHaveClass("sr-only");
});

it("restores a dismissed item from Completed", async () => {
  const user = userEvent.setup();
  const restore = vi.fn(() => Promise.resolve());
  const state = {
    status: "ready" as const,
    reminders: [reminder("dismissed", "cancelled", 1)],
  };
  page({
    snapshot: () => state,
    subscribe: () => () => {},
    restore,
  } as unknown as Reminders);
  await user.click(screen.getByRole("tab", { name: "Completed" }));
  // How it closed shows quietly beside the source.
  expect(screen.getByText(/^Dismissed · /)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Restore: Ada" }));
  expect(restore).toHaveBeenCalledWith("dismissed");
});

it("explains how to save a message on an empty page", () => {
  page([]);
  expect(screen.getByText("Nothing saved yet")).toBeVisible();
  expect(screen.getByText(hint)).toBeVisible();
});

it.each([
  ["an empty", [] as RelayEvent[], "Nothing saved yet"],
  [
    "a populated",
    [
      {
        id: "kept",
        pubkey: viewer,
        kind: 30300,
        created_at: 1,
        tags: [
          ["d", "kept"],
          ["not_before", String(now + 600)],
        ],
        content: JSON.stringify({ note: "kept note", status: "pending" }),
        sig: "",
      } as unknown as RelayEvent,
    ],
    "kept note",
  ],
])(
  "keeps %s list through a later refresh and offers Retry after it fails",
  async (_, history, visible) => {
    let answer: ((events: RelayEvent[]) => void) | undefined;
    let fail: ((error: Error) => void) | undefined;
    const query = vi.fn(
      () =>
        new Promise<RelayEvent[]>((resolve, reject) => {
          answer = resolve;
          fail = reject;
        }),
    );
    const model = createReminders({
      viewer,
      signal: new AbortController().signal,
      host: {
        decode: async (events) =>
          events.map((e) => ({
            eventId: e.id,
            content: JSON.parse(e.content),
          })),
        sign: vi.fn(),
      },
      query,
      publish: async () => {},
    });
    const connection = {
      status: "ready",
      scope: `https://community:${viewer}`,
      viewer,
      session: { reminders: model.capability, ...sessionParts },
    };
    render(
      <RemindersPage
        relay={
          {
            snapshot: () => connection,
            subscribe: () => () => {},
          } as unknown as RelayData
        }
        navigator={{ open: vi.fn() } as unknown as Navigation}
        clock={{ subscribe: () => () => {}, read: () => now }}
      />,
    );
    const read = (settle: () => void) =>
      act(async () => {
        const done = model.capability.refresh();
        await Promise.resolve();
        settle();
        await done;
      });
    await read(() => answer?.(history));
    // Never connected, so not safe to save, yet the loaded list shows.
    expect(model.capability.snapshot().status).toBe("loading");
    expect(screen.queryByText("Loading reminders…")).toBeNull();
    expect(screen.getByText(visible)).toBeVisible();
    // A refresh in flight, such as reconnect recovery, keeps the list on screen.
    const pending = model.capability.refresh();
    act(() => model.stale());
    expect(screen.queryByText("Loading reminders…")).toBeNull();
    expect(screen.getByText(visible)).toBeVisible();
    await act(async () => {
      fail?.(new Error("offline"));
      await pending;
    });
    const failing = model.capability.refresh();
    await act(async () => {
      fail?.(new Error("offline"));
      await failing;
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Some saved items could not be loaded.",
    );
    expect(screen.getByText(visible)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => {
      answer?.(history);
      await Promise.resolve();
    });
    await act(() => Promise.resolve());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(visible)).toBeVisible();
  },
);

it("keeps keyboard focus on Retry through a pending and failed read, then hands it to the page", async () => {
  const reads: {
    resolve(events: RelayEvent[]): void;
    reject(error: Error): void;
  }[] = [];
  const model = createReminders({
    viewer,
    signal: new AbortController().signal,
    host: { decode: async () => [], sign: vi.fn() },
    query: () =>
      new Promise<RelayEvent[]>((resolve, reject) =>
        reads.push({ resolve, reject }),
      ),
    publish: async () => {},
  });
  void model.recover();
  const connection = {
    status: "ready",
    scope: `https://community:${viewer}`,
    viewer,
    session: { reminders: model.capability, ...sessionParts },
  };
  render(
    <RemindersPage
      relay={
        {
          snapshot: () => connection,
          subscribe: () => () => {},
        } as unknown as RelayData
      }
      navigator={{ open: vi.fn() } as unknown as Navigation}
      clock={{ subscribe: () => () => {}, read: () => now }}
    />,
  );
  await act(async () => reads.shift()?.reject(new Error("offline")));
  const retry = screen.getByRole("button", { name: "Retry" });
  const user = userEvent.setup();
  retry.focus();
  await user.keyboard("{Enter}");
  // Pending: the same control stays, busy and focused.
  expect(retry).toHaveAttribute("aria-busy", "true");
  expect(retry).toHaveFocus();
  await act(async () => reads.shift()?.reject(new Error("offline")));
  expect(retry).not.toHaveAttribute("aria-busy", "true");
  expect(retry).toHaveFocus();
  await user.keyboard("{Enter}");
  await act(async () => reads.shift()?.resolve([]));
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(
    screen.getByRole("region", { name: "Saved" }).firstElementChild,
  ).toHaveFocus();
});

type Read = { resolve(events: RelayEvent[]): void; reject(error: Error): void };

/** A recovered store whose every read waits on `reads`. */
function heldStore() {
  const reads: Read[] = [];
  const model = createReminders({
    viewer,
    signal: new AbortController().signal,
    host: { decode: async () => [], sign: vi.fn() },
    query: () =>
      new Promise<RelayEvent[]>((resolve, reject) =>
        reads.push({ resolve, reject }),
      ),
    publish: async () => {},
  });
  void model.recover();
  return { model, reads };
}

/** Mount the page on a failed first read, then start Retry from the keyboard. */
async function pendingRetry() {
  const first = heldStore();
  let reminders = first.model.capability;
  const listeners = new Set<() => void>();
  let connection = {
    status: "ready",
    scope: `https://community:${viewer}`,
    viewer,
    session: { reminders, ...sessionParts },
  };
  render(
    <RemindersPage
      relay={
        {
          snapshot: () => connection,
          subscribe(listener: () => void) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
          },
        } as unknown as RelayData
      }
      navigator={{ open: vi.fn() } as unknown as Navigation}
      clock={{ subscribe: () => () => {}, read: () => now }}
    />,
  );
  await act(async () => first.reads.shift()?.reject(new Error("offline")));
  const user = userEvent.setup();
  screen.getByRole("button", { name: "Retry" }).focus();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("button", { name: "Retry" })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  return {
    user,
    /** Settle the first store's pending Retry read. */
    settle: (outcome: "success" | "failure") =>
      act(async () => {
        const read = first.reads.shift();
        if (outcome === "success") read?.resolve([]);
        else read?.reject(new Error("offline"));
      }),
    /** Same community, new session: its store's first read has settled. */
    async swap(outcome: "success" | "failure") {
      const next = heldStore();
      await act(async () => {
        const read = next.reads.shift();
        if (outcome === "success") read?.resolve([]);
        else read?.reject(new Error("offline"));
        reminders = next.model.capability;
        connection = { ...connection, session: { reminders, ...sessionParts } };
        for (const listener of listeners) listener();
      });
      return next;
    },
  };
}

function elsewhere() {
  const button = document.createElement("button");
  button.textContent = "Community navigation";
  document.body.append(button);
  return button;
}

it("leaves focus where the user moved it when a pending Retry succeeds", async () => {
  const app = await pendingRetry();
  const other = elsewhere();
  try {
    other.focus();
    await app.settle("success");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(other).toHaveFocus();
  } finally {
    other.remove();
  }
});

it("shows no stale failure after a swap to a healthy replacement session", async () => {
  const app = await pendingRetry();
  await app.swap("success");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("lets a failed replacement session retry while the retired Retry is pending", async () => {
  const app = await pendingRetry();
  const next = await app.swap("failure");
  const retry = screen.getByRole("button", { name: "Retry" });
  expect(retry).not.toHaveAttribute("aria-busy", "true");
  expect(retry).toBeEnabled();
  retry.focus();
  await app.user.keyboard("{Enter}");
  expect(retry).toHaveAttribute("aria-busy", "true");
  await act(async () => next.reads.shift()?.resolve([]));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("does not let the retired session's Retry completion move focus or end a newer Retry", async () => {
  const app = await pendingRetry();
  await app.swap("failure");
  const retry = screen.getByRole("button", { name: "Retry" });
  retry.focus();
  await app.user.keyboard("{Enter}");
  await app.settle("success");
  expect(retry).toHaveFocus();
  expect(retry).toHaveAttribute("aria-busy", "true");
});

/** Renders a control that focuses itself when opened, before the page. */
function withClaim(page: () => ReactNode) {
  let open = false;
  function Claim() {
    const ref = useRef<HTMLButtonElement>(null);
    useLayoutEffect(() => {
      if (open) ref.current?.focus();
    });
    return open ? (
      <button type="button" ref={ref}>
        Newly opened control
      </button>
    ) : null;
  }
  const tree = () => (
    <>
      <Claim />
      {page()}
    </>
  );
  return {
    tree,
    open() {
      open = true;
    },
  };
}

function staticPage(connection: () => unknown) {
  return (
    <RemindersPage
      relay={
        {
          snapshot: connection,
          subscribe: () => () => {},
        } as unknown as RelayData
      }
      navigator={{ open: vi.fn() } as unknown as Navigation}
      clock={{ subscribe: () => () => {}, read: () => now }}
    />
  );
}

it("keeps focus on a control that claims it in the commit that removes Retry", () => {
  // A store that changes only when the test re-renders, so the failure clears
  // and the claim opens in one commit.
  let state: unknown = {
    status: "ready",
    hydrated: true,
    error: "offline",
    reminders: [],
  };
  const reminders = {
    snapshot: () => state,
    subscribe: () => () => {},
    refresh: async () => {},
  } as unknown as Reminders;
  const connection = {
    status: "ready",
    scope: `https://community:${viewer}`,
    viewer,
    session: { reminders, ...sessionParts },
  };
  const claim = withClaim(() => staticPage(() => connection));
  const app = render(claim.tree());
  screen.getByRole("button", { name: "Retry" }).focus();
  state = { status: "ready", hydrated: true, reminders: [] };
  claim.open();
  app.rerender(claim.tree());
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "Newly opened control" }),
  ).toHaveFocus();
});

it("keeps focus on a control that claims it as a healthy session replaces a keyboard-started Retry", async () => {
  const first = heldStore();
  await act(async () => first.reads.shift()?.reject(new Error("offline")));
  const next = heldStore();
  await act(async () => next.reads.shift()?.resolve([]));
  let connection = {
    status: "ready",
    scope: `https://community:${viewer}`,
    viewer,
    session: { reminders: first.model.capability, ...sessionParts },
  };
  const claim = withClaim(() => staticPage(() => connection));
  const app = render(claim.tree());
  screen.getByRole("button", { name: "Retry" }).focus();
  const user = userEvent.setup();
  await user.keyboard("{Enter}");
  connection = {
    ...connection,
    session: { reminders: next.model.capability, ...sessionParts },
  };
  claim.open();
  await act(async () => {
    app.rerender(claim.tree());
  });
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "Newly opened control" }),
  ).toHaveFocus();
  await act(async () => first.reads.shift()?.resolve([]));
});

it("blocks competing row updates while saving and recovers after failure", async () => {
  const user = userEvent.setup();
  let reject!: (reason: Error) => void;
  const complete = vi.fn(
    () =>
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
  );
  const state = {
    status: "ready",
    reminders: [reminder("follow up", "pending", 1, now + 600)],
  };
  page({
    snapshot: () => state,
    subscribe: () => () => {},
    complete,
  } as unknown as Reminders);
  const markDone = screen.getByRole("button", { name: "Mark done: Ada" });
  await user.click(markDone);
  expect(markDone).toBeDisabled();
  expect(screen.getByRole("button", { name: "Snooze: Ada" })).toBeDisabled();
  expect(
    screen.getByRole("button", { name: "More actions: Ada" }),
  ).toBeDisabled();
  expect(complete).toHaveBeenCalledOnce();
  await act(async () => reject(new Error("offline")));
  expect(screen.getByRole("alert")).toHaveTextContent("could not be updated");
  expect(markDone).toBeEnabled();
  complete.mockImplementationOnce(async () => {});
  await user.click(markDone);
  expect(complete).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});
