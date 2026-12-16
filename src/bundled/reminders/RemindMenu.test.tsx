// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, assert, expect, it, vi } from "vitest";
import type { ChannelMessage } from "../../features/relay/contracts";
import { eventDto } from "../../features/relay/events";
import { foldMessages } from "../../features/relay/fold";
import type { RelaySession } from "../../features/relay/session";
import { keypair, signed } from "../../features/relay/testing";
import { MenuPopup, MenuRoot } from "../../shared/design-system/ui/Menu";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { RemindEditor, RemindMenu } from "./RemindMenu";
import { SaveToggle } from "./SaveToggle";
import { nowSeconds } from "./model";

const unsaved = () => ({ status: "ready", hydrated: true, reminders: [] });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const message = (content: string) =>
  ({ id: "m", channelId: "c", authorId: "a", content }) as ChannelMessage;

/** Opens a rendered Remind me submenu and chooses `preset`. */
async function choose(preset = "In 1 hour", beforeChoosing?: () => void) {
  const trigger = screen.getByRole("menuitem", { name: "Remind me" });
  act(() => trigger.focus());
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
  const times = await screen.findByRole("menu", { name: "Remind me" });
  beforeChoosing?.();
  fireEvent.click(
    within(times).getByRole("menuitem", { name: new RegExp(`^${preset}`) }),
  );
}

function open(
  target: ChannelMessage,
  reminders: Record<string, unknown>,
  onSaved?: (id: string) => void,
  session = {
    reminders: { snapshot: unsaved, ...reminders },
  } as unknown as RelaySession,
) {
  render(
    <ToastProvider>
      <MenuRoot open>
        <MenuPopup>
          <RemindMenu
            message={target}
            session={session}
            {...(onSaved ? { onSaved } : {})}
          />
        </MenuPopup>
      </MenuRoot>
    </ToastProvider>,
  );
  return session;
}

/** Opens the message menu's Remind me submenu and chooses `preset`. */
async function remind(
  target: ChannelMessage,
  create: (...args: unknown[]) => Promise<string>,
  preset = "In 1 hour",
  beforeChoosing?: () => void,
) {
  open(target, { create });
  await choose(preset, beforeChoosing);
}

async function savedPreview(target: ChannelMessage) {
  const create = vi.fn(async () => "r1");
  await remind(target, create);
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  const [{ preview }] = create.mock.calls[0] as unknown as [
    { preview: string },
  ];
  // No lone surrogate, which the native bridge's JSON parser rejects.
  expect(() => encodeURIComponent(preview)).not.toThrow();
  return preview;
}

it("saves the chosen preset for the message, with no note, files it, and confirms", async () => {
  const create = vi.fn(async () => "r1");
  const saved = vi.fn();
  const before = nowSeconds();
  open(message("Review release"), { create }, saved);
  await choose("In 1 hour");
  expect(create).toHaveBeenCalledExactlyOnceWith(
    {
      eventId: "m",
      channelId: "c",
      authorPubkey: "a",
      preview: "Review release",
    },
    expect.any(Number),
    undefined,
    undefined,
  );
  const [, at] = create.mock.calls[0] as unknown as [unknown, number];
  expect(at - before).toBeGreaterThanOrEqual(3600);
  expect(at - before).toBeLessThanOrEqual(3602);
  expect(await screen.findByText(/^Reminder set for /)).toBeVisible();
  expect(saved).toHaveBeenCalledExactlyOnceWith("r1");
});

it("sets the time on a message saved or closed already instead of saving it twice", async () => {
  const create = vi.fn(async () => "new");
  const snooze = vi.fn(async () => {});
  // A pending item gets the due time; a done one reopens at it, and asks for
  // a label only when it has none.
  for (const [status, label, files] of [
    ["pending", undefined, false],
    ["done", undefined, true],
    ["done", "keep", false],
  ] as const) {
    cleanup();
    snooze.mockClear();
    const saved = vi.fn();
    const item = {
      id: "r1",
      status,
      label,
      createdAt: 1,
      target: { eventId: "m", channelId: "c" },
    };
    const snapshot = () => ({
      status: "ready",
      hydrated: true,
      reminders: [item],
    });
    open(message("x"), { create, snooze, snapshot }, saved);
    await choose();
    await vi.waitFor(() =>
      expect(snooze).toHaveBeenCalledExactlyOnceWith("r1", expect.any(Number)),
    );
    expect(saved).toHaveBeenCalledTimes(files ? 1 : 0);
  }
  expect(create).not.toHaveBeenCalled();
});

it("gives a save still landing the time instead of writing a second item, also from a reopened menu", async () => {
  let land: (id: string) => void = () => {};
  const create = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        land = resolve;
      }),
  );
  const snooze = vi.fn(async () => {});
  const target = message("hi");
  const savedFromToggle = vi.fn();
  const savedFromMenu = vi.fn();
  // The bookmark's save is still in flight when a time is chosen, twice.
  const session = open(target, { create, snooze }, savedFromMenu);
  render(
    <SaveToggle
      message={target}
      session={session}
      close={() => {}}
      onSaved={savedFromToggle}
    />,
  );
  await choose();
  cleanup();
  open(target, {}, savedFromMenu, session);
  await choose();
  await act(async () => land("r1"));
  expect(create).toHaveBeenCalledOnce();
  expect(snooze).toHaveBeenCalledTimes(2);
  expect(snooze).toHaveBeenCalledWith("r1", expect.any(Number));
  // Only the save that wrote the item asks for its label.
  expect(savedFromToggle).toHaveBeenCalledExactlyOnceWith("r1");
  expect(savedFromMenu).not.toHaveBeenCalled();
});

it("offers Custom… only where the host can open the editor beside the message", async () => {
  const openPopover = vi.fn();
  render(
    <MenuRoot open>
      <MenuPopup>
        <RemindMenu
          message={message("x")}
          session={
            { reminders: { snapshot: unsaved } } as unknown as RelaySession
          }
          openPopover={openPopover}
        />
      </MenuPopup>
    </MenuRoot>,
  );
  await choose("Custom…");
  // With the item chosen, which the editor opens beside.
  expect(openPopover).toHaveBeenCalledOnce();
  expect(openPopover.mock.calls[0]?.[0]).toHaveTextContent("Custom…");
  cleanup();
  open(message("x"), {});
  const trigger = screen.getByRole("menuitem", { name: "Remind me" });
  act(() => trigger.focus());
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
  const times = await screen.findByRole("menu", { name: "Remind me" });
  expect(within(times).queryByRole("menuitem", { name: "Custom…" })).toBeNull();
});

it("saves a message with a note and a time from the editor, and edits a saved one in place", async () => {
  const create = vi.fn(async () => "r1");
  const saved = vi.fn();
  const close = vi.fn();
  const editor = (reminders: Record<string, unknown>) =>
    render(
      <RemindEditor
        message={message("Review release")}
        session={
          {
            reminders: { snapshot: unsaved, ...reminders },
          } as unknown as RelaySession
        }
        onSaved={saved}
        close={close}
      />,
    );
  editor({ create });
  expect(screen.getByRole("checkbox", { name: "Remind me" })).toBeChecked();
  fireEvent.change(screen.getByRole("textbox", { name: /^Note/ }), {
    target: { value: "Check the numbers" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ eventId: "m" }),
    expect.any(Number),
    "Check the numbers",
    undefined,
  );
  expect(saved).toHaveBeenCalledExactlyOnceWith("r1");
  cleanup();
  // A saved item opens on its own note and keeps its item.
  const item = {
    id: "r1",
    status: "pending",
    createdAt: 1,
    note: "Check the numbers",
    target: { eventId: "m", channelId: "c" },
  };
  const state = { status: "ready", hydrated: true, reminders: [item] };
  const edit = vi.fn(async () => {});
  editor({ create, edit, snapshot: () => state });
  expect(screen.getByRole("textbox", { name: /^Note/ })).toHaveValue(
    "Check the numbers",
  );
  fireEvent.click(screen.getByRole("checkbox", { name: "Remind me" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() =>
    expect(edit).toHaveBeenCalledExactlyOnceWith("r1", {
      notBefore: undefined,
      note: "Check the numbers",
    }),
  );
  expect(create).toHaveBeenCalledOnce();
});

it("files a message under the label chosen in the editor, without asking for one", async () => {
  const user = userEvent.setup();
  const create = vi.fn(async () => "r1");
  const saved = vi.fn();
  const close = vi.fn();
  render(
    <RemindEditor
      message={message("Review release")}
      session={
        { reminders: { snapshot: unsaved, create } } as unknown as RelaySession
      }
      onSaved={saved}
      close={close}
    />,
  );
  await user.click(screen.getByRole("combobox", { name: "Label" }));
  await user.click(await screen.findByRole("option", { name: /^To-do/ }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ eventId: "m" }),
    expect.any(Number),
    "",
    "to-do",
  );
  expect(saved).not.toHaveBeenCalled();
});

it("saves the time the menu showed, even after the clock passes midnight", async () => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date(2030, 5, 19, 23, 59, 30),
  });
  const create = vi.fn(async () => "r1");
  await remind(message("Review release"), create, "Tomorrow at 9am", () =>
    vi.setSystemTime(new Date(2030, 5, 20, 0, 0, 30)),
  );
  const [, at] = create.mock.calls[0] as unknown as [unknown, number];
  expect(new Date(at * 1000)).toEqual(new Date(2030, 5, 20, 9, 0));
});

it("says so when the reminder can't be saved", async () => {
  await remind(
    message("Review release"),
    vi.fn(async () => {
      throw new Error("offline");
    }),
  );
  expect(
    await screen.findByText("The reminder could not be saved. Try again."),
  ).toBeVisible();
});

it("redacts spoilers before handing the preview to reminder storage", async () => {
  expect(await savedPreview(message("The answer is ||Rosebud||"))).toBe(
    "The answer is [Spoiler]",
  );
});

it("saves a preview that never splits an emoji at the cap", async () => {
  // The emoji straddle UTF-16 unit 280, which a unit-based cut would halve.
  const preview = await savedPreview(message(`x${"😀".repeat(150)}`));
  expect(preview.startsWith(`x${"😀".repeat(100)}`)).toBe(true);
});

it("saves a well-formed preview when an emoji lands on the source cut after a stripped link", async () => {
  const link = `[a](https://example.com/${"x".repeat(4000)})`;
  const content = `${link}${" ".repeat(4095 - link.length)}😀`;
  expect(await savedPreview(message(content))).toBe("a");
});

it("saves a well-formed preview from a signed agent message holding a lone surrogate", async () => {
  // The signed wire text is well formed; its JSON body escapes a lone half
  // emoji, which decoding turns into real message text.
  const key = keypair();
  const wire = eventDto(
    JSON.parse(
      JSON.stringify(
        signed(key, {
          kind: 40002,
          tags: [["h", "room"]],
          content: JSON.stringify({ content: "a \ud83d" }),
        }),
      ),
    ),
  );
  const [folded] = foldMessages("room", key.pubkey, [wire]);
  assert(folded);
  expect(folded.content).toBe("a \ud83d");
  expect(await savedPreview(folded)).toBe("a �");
});
