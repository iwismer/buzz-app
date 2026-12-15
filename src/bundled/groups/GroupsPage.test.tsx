// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import type { PageNavigation } from "../../features/navigation/service";
import type { RelayEvent } from "../../features/relay/events";
import { matchesEvent } from "../../features/relay/projection";
import type { RelayData } from "../../features/relay/service";
import { createRelaySession } from "../../features/relay/session";
import { keypair, profile, signed } from "../../features/relay/testing";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { addPeople, GroupsPage, groupRoute, isGroupsRoute } from "./GroupsPage";
import type { RelaySession } from "../../features/relay/session";

const relay = keypair();
const avery = keypair();
const taylor = keypair();
const jordan = keypair();
const priya = keypair();
const release = "22222222-2222-4222-8222-222222222222";
const design = "33333333-3333-4333-8333-333333333333";
const ops = "44444444-4444-4444-8444-444444444444";
const stops: (() => void)[] = [];
// Events a test adds to the relay after the page first reads.
const later: RelayEvent[] = [];
// What the relay stores for each write the page publishes.
let relayed: (event: RelayEvent) => RelayEvent[] = () => [];
const published: RelayEvent[] = [];

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // jsdom has no top layer; browser tests own popup paint and hit testing.
  HTMLElement.prototype.showPopover = function () {
    this.style.display = "block";
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  for (const stop of stops.splice(0)) stop();
  later.length = 0;
  published.length = 0;
  relayed = () => [];
});

// The relay's own group events: open, admin_adds, typed `group` first.
function group(
  id: string,
  name: string,
  owner: string,
  members: readonly string[],
  created: number,
): RelayEvent[] {
  return [
    signed(relay, {
      kind: 39000,
      content: "",
      tags: [
        ["d", id],
        ["name", name],
        ["about", `About ${name}`],
        ["public"],
        // Admin-only adds, as the relay states them.
        ["restricted"],
        ["admin_adds"],
        ["closed"],
        ["t", "group"],
        ["P", owner],
        ["created_at", String(created)],
      ],
    }),
    ...roster(id, owner, [
      [owner, "owner"],
      ...members.map((member) => [member, "member"] as const),
    ]),
  ];
}

/** A group's roles and roster as the relay states them, at `at`. */
function roster(
  id: string,
  creator: string,
  roles: readonly (readonly [string, string])[],
  at?: number,
): RelayEvent[] {
  const tags = [
    ["d", id],
    ["t", "group"],
    ["P", creator],
  ];
  const time = at ? { created_at: at } : {};
  return [
    signed(relay, {
      kind: 39001,
      content: "",
      ...time,
      tags: [
        ...tags,
        ...roles
          .filter(([, role]) => role === "owner" || role === "admin")
          .map(([key, role]) => ["p", key, role]),
      ],
    }),
    signed(relay, {
      kind: 39002,
      content: "",
      ...time,
      tags: [...tags, ...roles.map(([key, role]) => ["p", key, "", role])],
    }),
  ];
}

/** A group's metadata after a rename: the same but for its name. */
function renamed(id: string, name: string) {
  const metadata = events.find(
    (event) =>
      event.kind === 39000 && event.tags.some(([, value]) => value === id),
  );
  return signed(relay, {
    kind: 39000,
    content: "",
    created_at: 1_700_000_100,
    tags: (metadata?.tags ?? []).map((tag) =>
      tag[0] === "name" ? ["name", name] : tag,
    ),
  });
}

/** A group's metadata with extra tags added. */
function withMetadata(id: string, extra: string[][], at = 1_700_000_200) {
  const metadata = events.find(
    (event) =>
      event.kind === 39000 && event.tags.some(([, value]) => value === id),
  );
  return signed(relay, {
    kind: 39000,
    content: "",
    created_at: at,
    tags: [...(metadata?.tags ?? []), ...extra],
  });
}

/** The relay keeps only the newest of each group record. */
function current(stored: readonly RelayEvent[]) {
  const newest = new Map<string, RelayEvent>();
  for (const event of stored) {
    if (event.kind < 39000 || event.kind > 39002) continue;
    const key = `${event.kind}:${event.tags.find(([name]) => name === "d")?.[1]}`;
    const held = newest.get(key);
    if (!held || held.created_at < event.created_at) newest.set(key, event);
  }
  return stored.filter(
    (event) =>
      event.kind < 39000 ||
      event.kind > 39002 ||
      [...newest.values()].includes(event),
  );
}

const events = [
  ...group(
    release,
    "Release captains",
    taylor.pubkey,
    [avery.pubkey, jordan.pubkey],
    100,
  ),
  ...group(design, "Design reviews", avery.pubkey, [priya.pubkey], 200),
  ...group(ops, "Ops", taylor.pubkey, [jordan.pubkey, priya.pubkey], 300),
  profile(avery, { name: "Avery Kim" }),
  profile(taylor, { name: "Taylor Brooks" }),
  profile(jordan, { name: "Jordan Park" }),
  profile(priya, { name: "Priya Raman" }),
];

const writer = {
  sign: async (template: Parameters<typeof signed>[1]) =>
    signed(avery, template),
  publish: async (event: RelayEvent) => {
    published.push(event);
    later.push(...relayed(event));
  },
};

function setup(
  route?: string,
  { groups = true, mentionableGroups = false } = {},
) {
  const reads: Record<string, unknown>[] = [];
  const owner = createRelaySession(
    {
      viewer: avery.pubkey,
      relayAuthor: relay.pubkey,
      ...(groups ? { groups: true as const } : {}),
      ...(mentionableGroups ? { mentionableGroups: true as const } : {}),
      media: () => undefined,
      async query(filters) {
        reads.push(...filters);
        return current([...events, ...later]).filter((event) =>
          filters.some(({ search, ...filter }) =>
            // The people picker's directory search: profiles by name.
            search
              ? event.kind === 0 &&
                matchesEvent(event, filter) &&
                event.content.toLowerCase().includes(search.toLowerCase())
              : matchesEvent(event, filter),
          ),
        );
      },
      memberAdministration: writer,
      channelLifecycle: writer,
      channelDetails: writer,
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  stops.push(owner.dispose);
  const snapshot = Object.freeze({
    status: "ready",
    generation: 1,
    viewer: avery.pubkey,
    scope: "fixture",
    session: owner.session,
  });
  const relayData = {
    subscribe: () => () => {},
    snapshot: () => snapshot,
  } as unknown as RelayData;
  const navigator = {
    open: vi.fn(async () => ({ status: "opened" }) as never),
  };
  const page = (route?: string) => {
    const navigation = {
      target: {
        version: 1,
        kind: "page",
        pluginId: "buzz.groups",
        pageId: "groups",
        ...(route ? { route: { version: 1, params: { group: route } } } : {}),
      },
    } as unknown as PageNavigation;
    return (
      <ToastProvider>
        <GroupsPage
          relay={relayData}
          navigator={navigator}
          navigation={navigation}
        />
      </ToastProvider>
    );
  };
  const { rerender } = render(page(route));
  /** Moves the page to a group's route, or the list without one. */
  const show = (to?: string) => rerender(page(to));
  return { navigator, reads, show };
}

it("lists the viewer's groups apart from the community's other groups", async () => {
  const user = userEvent.setup();
  const { navigator } = setup();
  const yours = (
    await screen.findByRole("heading", { name: "Your groups" })
  ).closest(".buzz-content-header")?.parentElement as HTMLElement;
  expect(
    await within(yours).findByRole("button", { name: /Release captains/ }),
  ).toHaveTextContent("3 people");
  expect(
    within(yours).getByRole("button", { name: /Design reviews/ }),
  ).toHaveTextContent("2 people");
  const others = screen
    .getByRole("heading", { name: "Other groups" })
    .closest(".buzz-content-header")?.parentElement as HTMLElement;
  // Anyone may see who is in a group, so its count is right for outsiders.
  expect(within(others).getByRole("button", { name: /Ops/ })).toHaveTextContent(
    "3 people",
  );
  expect(
    within(others).queryByRole("button", { name: /Release captains/ }),
  ).toBeNull();
  await user.click(screen.getByRole("button", { name: /Release captains/ }));
  expect(navigator.open).toHaveBeenCalledWith({
    version: 1,
    kind: "page",
    pluginId: "buzz.groups",
    pageId: "groups",
    route: { version: 1, params: { group: release } },
  });
});

it("lets a group's owner add and manage people", async () => {
  const user = userEvent.setup();
  setup(design);
  expect(
    await screen.findByRole("heading", { name: "Design reviews" }),
  ).toBeVisible();
  expect(await screen.findByText("Priya Raman")).toBeVisible();
  expect(screen.getByRole("button", { name: /Add people/ })).toBeVisible();
  await user.click(
    screen.getByRole("button", { name: "Options for Priya Raman" }),
  );
  expect(
    await screen.findByRole("menuitem", { name: "Make owner" }),
  ).toBeVisible();
  expect(screen.getByRole("menuitem", { name: "Make admin" })).toBeVisible();
  expect(
    screen.getByRole("menuitem", { name: "Remove from group" }),
  ).toBeVisible();
});

it("asks before removing someone, and removes them once confirmed", async () => {
  const user = userEvent.setup();
  setup(design);
  relayed = (event) =>
    event.kind === 9001
      ? roster(design, avery.pubkey, [[avery.pubkey, "owner"]], 1_700_000_100)
      : [];
  await user.click(
    await screen.findByRole("button", { name: "Options for Priya Raman" }),
  );
  await user.click(
    await screen.findByRole("menuitem", { name: "Remove from group" }),
  );
  const dialog = await screen.findByRole("alertdialog", {
    name: "Remove Priya Raman from Design reviews?",
  });
  expect(dialog).toHaveTextContent("Priya Raman stays in any chat channels.");
  // Cancel sends nothing.
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(published).toEqual([]);
  await user.click(
    screen.getByRole("button", { name: "Options for Priya Raman" }),
  );
  await user.click(
    await screen.findByRole("menuitem", { name: "Remove from group" }),
  );
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Remove",
    }),
  );
  await vi.waitFor(() => expect(screen.queryByText("Priya Raman")).toBeNull());
  expect(published.map(({ kind, tags }) => ({ kind, tags }))).toEqual([
    {
      kind: 9001,
      tags: [
        ["h", design],
        ["p", priya.pubkey],
      ],
    },
  ]);
});

it("has an only owner make someone else owner before leaving", async () => {
  const user = userEvent.setup();
  const { navigator } = setup(design);
  relayed = (event) =>
    event.kind === 9000
      ? roster(
          design,
          avery.pubkey,
          [
            [avery.pubkey, "owner"],
            [priya.pubkey, "owner"],
          ],
          1_700_000_100,
        )
      : event.kind === 9022
        ? roster(design, avery.pubkey, [[priya.pubkey, "owner"]], 1_700_000_200)
        : [];
  await screen.findByText("Priya Raman");
  await user.click(screen.getByRole("button", { name: "Group options" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Leave group" }),
  );
  const blocked = await screen.findByRole("alertdialog", {
    name: "Make someone else owner first",
  });
  expect(blocked).toHaveTextContent(
    "You're the only owner of Design reviews. Make another member owner, then you can leave.",
  );
  await user.click(within(blocked).getByRole("button", { name: "Got it" }));
  expect(published).toEqual([]);
  // Making Priya an owner keeps the viewer one too.
  await user.click(
    screen.getByRole("button", { name: "Options for Priya Raman" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Make owner" }));
  await vi.waitFor(() => expect(screen.getAllByText("Owner")).toHaveLength(2));
  expect(published.at(-1)?.tags).toEqual([
    ["h", design],
    ["p", priya.pubkey],
    ["role", "owner"],
  ]);
  await user.click(screen.getByRole("button", { name: "Group options" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Leave group" }),
  );
  const leave = await screen.findByRole("alertdialog", {
    name: "Leave Design reviews?",
  });
  await user.click(within(leave).getByRole("button", { name: "Leave group" }));
  await vi.waitFor(() =>
    expect(navigator.open).toHaveBeenCalledWith(
      expect.not.objectContaining({ route: expect.anything() }),
    ),
  );
  expect(published.at(-1)).toMatchObject({ kind: 9022, tags: [["h", design]] });
});

it("lets an owner rename a group, keeps its description, and checks an unconfirmed rename", async () => {
  const user = userEvent.setup();
  setup(design);
  // The relay takes the rename, but the first readback doesn't show it.
  await screen.findByText("Priya Raman");
  await user.click(screen.getByRole("button", { name: "Group options" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Rename group" }),
  );
  const dialog = await screen.findByRole("dialog", { name: "Rename group" });
  const field = within(dialog).getByRole("textbox", { name: "Name" });
  await user.clear(field);
  await user.type(field, "Design crit");
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  // Checking reads it back, never sending it again.
  const check = await within(dialog).findByRole("button", {
    name: "Check rename",
  });
  expect(within(dialog).getByRole("status")).toHaveTextContent(
    "The rename may have been saved.",
  );
  later.push(renamed(design, "Design crit"));
  await user.click(check);
  expect(
    await screen.findByRole("heading", { name: "Design crit" }),
  ).toBeVisible();
  expect(screen.queryByRole("dialog", { name: "Rename group" })).toBeNull();
  expect(published.filter(({ kind }) => kind === 9002)).toHaveLength(1);
  expect(published.at(-1)).toMatchObject({
    kind: 9002,
    tags: [
      ["h", design],
      ["name", "Design crit"],
      ["about", "About Design reviews"],
    ],
  });
});

it("offers mention settings only where the relay advertises them", async () => {
  const user = userEvent.setup();
  setup(design);
  await screen.findByText("Priya Raman");
  await user.click(screen.getByRole("button", { name: "Group options" }));
  await screen.findByRole("menuitem", { name: "Rename group" });
  expect(
    screen.queryByRole("menuitem", { name: "Mention settings" }),
  ).toBeNull();
});

it("lets an owner make a group mentionable with a handle, and checks an unconfirmed change", async () => {
  const user = userEvent.setup();
  // The relay publishes every group's handle; the page never makes one up.
  later.push(
    withMetadata(design, [["handle", "design-reviews"]], 1_700_000_150),
  );
  setup(design, { mentionableGroups: true });
  await screen.findByText("Priya Raman");
  await user.click(screen.getByRole("button", { name: "Group options" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Mention settings" }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Mention settings",
  });
  const handle = await within(dialog).findByRole("textbox", {
    name: "Handle",
  });
  expect(handle).toHaveValue("design-reviews");
  const toggle = within(dialog).getByRole("switch", {
    name: "Anyone can mention this group",
  });
  expect(toggle).not.toBeChecked();
  await user.clear(handle);
  await user.type(handle, "Design crit");
  expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
  // A pasted `@Handle` is taken bare and lowercase, as the relay stores it.
  await user.clear(handle);
  await user.type(handle, "@Design-Crit");
  await user.click(toggle);
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  // The relay took it, but the first readback doesn't show it.
  const check = await within(dialog).findByRole("button", {
    name: "Check change",
  });
  expect(published.filter(({ kind }) => kind === 9002)).toHaveLength(1);
  expect(published.at(-1)?.tags).toContainEqual(["handle", "design-crit"]);
  later.push(
    withMetadata(design, [["handle", "design-crit"], ["mentionable"]]),
  );
  await user.click(check);
  await vi.waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Mention settings" }),
    ).toBeNull(),
  );
  expect(published.filter(({ kind }) => kind === 9002)).toHaveLength(1);
  // Opened again, it shows what the relay holds.
  await user.click(screen.getByRole("button", { name: "Group options" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Mention settings" }),
  );
  const again = await screen.findByRole("dialog", { name: "Mention settings" });
  expect(
    await within(again).findByRole("textbox", { name: "Handle" }),
  ).toHaveValue("design-crit");
  expect(
    within(again).getByRole("switch", {
      name: "Anyone can mention this group",
    }),
  ).toBeChecked();
});

it("sends only the mention setting the form changed", async () => {
  const user = userEvent.setup();
  later.push(
    withMetadata(
      design,
      [["handle", "design-reviews"], ["mentionable"]],
      1_700_000_150,
    ),
  );
  setup(design, { mentionableGroups: true });
  await screen.findByText("Priya Raman");
  await user.click(screen.getByRole("button", { name: "Group options" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Mention settings" }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Mention settings",
  });
  const handle = await within(dialog).findByRole("textbox", {
    name: "Handle",
  });
  await user.clear(handle);
  await user.type(handle, "design-crit");
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  await vi.waitFor(() =>
    expect(published.some(({ kind }) => kind === 9002)).toBe(true),
  );
  const tags = published.filter(({ kind }) => kind === 9002).at(-1)?.tags;
  expect(tags).toContainEqual(["handle", "design-crit"]);
  // Another admin may have turned mentions off meanwhile; this never resends it.
  expect(tags?.some(([key]) => key === "mentionable")).toBe(false);
});

it("says so when turning mentions on gives the group another handle", async () => {
  const user = userEvent.setup();
  later.push(
    withMetadata(design, [["handle", "design-reviews"]], 1_700_000_150),
  );
  // The relay keeps handles unique: it stores another one for this group.
  const publish = writer.publish;
  writer.publish = async (event) => {
    published.push(event);
    later.push(
      withMetadata(
        design,
        [["handle", "design-reviews-2"], ["mentionable"]],
        1_700_000_300,
      ),
    );
  };
  try {
    setup(design, { mentionableGroups: true });
    await screen.findByText("Priya Raman");
    await user.click(screen.getByRole("button", { name: "Group options" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Mention settings" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Mention settings",
    });
    await within(dialog).findByRole("textbox", { name: "Handle" });
    await user.click(
      within(dialog).getByRole("switch", {
        name: "Anyone can mention this group",
      }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("status")).toHaveTextContent(
      "@design-reviews-2",
    );
    expect(within(dialog).getByRole("textbox", { name: "Handle" })).toHaveValue(
      "design-reviews-2",
    );
  } finally {
    writer.publish = publish;
  }
});

it("shows the group as it is now when Check finds another admin replaced a lost save", async () => {
  const user = userEvent.setup();
  later.push(
    withMetadata(design, [["handle", "design-reviews"]], 1_700_000_150),
  );
  const publish = writer.publish;
  // The relay takes the change but the acknowledgement is lost.
  writer.publish = async (event) => {
    published.push(event);
    throw new Error("connection lost");
  };
  try {
    setup(design, { mentionableGroups: true });
    await screen.findByText("Priya Raman");
    await user.click(screen.getByRole("button", { name: "Group options" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Mention settings" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Mention settings",
    });
    await within(dialog).findByRole("textbox", { name: "Handle" });
    const toggle = within(dialog).getByRole("switch", {
      name: "Anyone can mention this group",
    });
    await user.click(toggle);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    const check = await within(dialog).findByRole("button", {
      name: "Check change",
    });
    // Another admin then changed the handle; mentions stay off.
    later.push(withMetadata(design, [["handle", "crit"]], 1_700_000_400));
    await user.click(check);
    expect(await within(dialog).findByRole("alert")).toBeVisible();
    await vi.waitFor(() =>
      expect(
        within(dialog).getByRole("textbox", { name: "Handle" }),
      ).toHaveValue("crit"),
    );
    expect(
      within(dialog).getByRole("switch", {
        name: "Anyone can mention this group",
      }),
    ).not.toBeChecked();
    expect(published.filter(({ kind }) => kind === 9002)).toHaveLength(1);
  } finally {
    writer.publish = publish;
  }
});

it("doesn't offer mention settings to a member", async () => {
  const user = userEvent.setup();
  setup(release, { mentionableGroups: true });
  await screen.findByText("Taylor Brooks");
  const options = screen.queryByRole("button", { name: "Group options" });
  if (options) {
    await user.click(options);
    await screen.findByRole("menuitem", { name: "Leave group" });
  }
  expect(
    screen.queryByRole("menuitem", { name: "Mention settings" }),
  ).toBeNull();
});

it("shows another person's rename and removal when the group opens again", async () => {
  const { show } = setup(design);
  expect(await screen.findByText("Priya Raman")).toBeVisible();
  // Meanwhile someone else renamed the group and removed Priya.
  later.push(
    renamed(design, "Design crit"),
    ...roster(design, avery.pubkey, [[avery.pubkey, "owner"]], 1_700_000_100),
  );
  show();
  expect(
    await screen.findByRole("button", { name: /Design crit/ }),
  ).toHaveTextContent("1 person");
  show(design);
  expect(
    await screen.findByRole("heading", { name: "Design crit" }),
  ).toBeVisible();
  await vi.waitFor(() => expect(screen.queryByText("Priya Raman")).toBeNull());
});

it("shows a member the group's people read-only", async () => {
  setup(release);
  expect(
    await screen.findByRole("heading", { name: "Release captains" }),
  ).toBeVisible();
  expect(await screen.findByText("Taylor Brooks")).toBeVisible();
  expect(screen.getByText("Jordan Park")).toBeVisible();
  expect(screen.getByText("Owner")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Add people/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Options for/ })).toBeNull();
  expect(screen.queryByText("Want to join?")).toBeNull();
  // A member may only leave.
  await userEvent.click(screen.getByRole("button", { name: "Group options" }));
  expect(
    await screen.findByRole("menuitem", { name: "Leave group" }),
  ).toBeVisible();
  expect(screen.queryByRole("menuitem", { name: "Rename group" })).toBeNull();
});

it("reads a group from the page's route", () => {
  const target = (params: unknown) =>
    ({
      target: {
        version: 1,
        kind: "page",
        pluginId: "buzz.groups",
        pageId: "groups",
        route: { version: 1, params },
      },
    }) as unknown as PageNavigation;
  expect(groupRoute(target({ group: release }))).toBe(release);
  expect(groupRoute(target({ group: "" }))).toBeUndefined();
  expect(groupRoute(target(["x"]))).toBeUndefined();
  expect(groupRoute(undefined)).toBeUndefined();
  expect(isGroupsRoute({})).toBe(true);
  expect(isGroupsRoute({ group: release })).toBe(true);
  expect(isGroupsRoute({ group: release, extra: "x" })).toBe(false);
  expect(isGroupsRoute(["x"])).toBe(false);
});

it("shows a group route as unavailable on a relay without groups", async () => {
  setup(release, { groups: false });
  await vi.waitFor(() =>
    expect(
      screen.getByRole("heading", { name: "Group unavailable" }),
    ).toBeVisible(),
  );
  expect(
    screen.getByText("Groups aren't available in this community."),
  ).toBeVisible();
  expect(screen.queryByText(/^Members/)).toBeNull();
  // Nothing to retry, and nowhere to add a group.
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  cleanup();
  setup(undefined, { groups: false });
  expect(
    await screen.findByRole("heading", { name: "Groups couldn't load" }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.queryByRole("button", { name: /New group/ })).toBeNull();
});

it("opens a direct link to a group the viewer isn't in by its exact id", async () => {
  const { reads } = setup(ops);
  expect(await screen.findByRole("heading", { name: "Ops" })).toBeVisible();
  // Members load once the group is known.
  expect(await screen.findByText("Priya Raman")).toBeVisible();
  expect(screen.getByText("Jordan Park")).toBeVisible();
  // Someone outside it learns whom to ask.
  expect(
    screen.getByText(
      "Ask Taylor Brooks. Owners and admins add people to this group.",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Group options" })).toBeNull();
  await userEvent.type(
    screen.getByRole("searchbox", { name: "Search members" }),
    "jor",
  );
  expect(screen.getByText("Jordan Park")).toBeVisible();
  expect(screen.queryByText("Priya Raman")).toBeNull();
  const lookups = reads.filter(
    (filter) =>
      (filter.kinds as number[] | undefined)?.includes(39000) &&
      (filter["#t"] as string[] | undefined)?.includes("group"),
  );
  expect(lookups.length).toBeGreaterThan(0);
  for (const lookup of lookups) expect(lookup["#d"]).toEqual([ops]);
});

it("keeps the members shown and clears added people when an add is unconfirmed", async () => {
  const user = userEvent.setup();
  setup(design);
  await user.click(await screen.findByRole("button", { name: /Add people/ }));
  const dialog = await screen.findByRole("dialog", { name: "Add people" });
  // The picker names its field as the dialog does, not as a message's.
  expect(within(dialog).queryByText("To:")).toBeNull();
  const picker = within(dialog).getByRole("combobox", { name: "People" });
  await user.type(picker, "Jordan");
  await user.click(await chooseable("Jordan Park"));
  // The relay accepts the add, but the readback never shows it.
  await user.click(within(dialog).getByRole("button", { name: "Add" }));
  expect(
    await within(dialog).findByText(/Some additions are unconfirmed/),
  ).toBeVisible();
  // Jordan went out already: trying again must not send them twice.
  expect(within(dialog).getByRole("button", { name: "Add" })).toBeDisabled();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.getByText("Priya Raman")).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent(/may have taken effect/);
});

it("fails a role change someone else made first instead of reporting it done", async () => {
  const user = userEvent.setup();
  setup(design);
  await user.click(
    await screen.findByRole("button", { name: "Options for Priya Raman" }),
  );
  // Meanwhile another admin made Priya an admin.
  const promoted = Math.floor(Date.now() / 1000) + 60;
  const tags = [
    ["d", design],
    ["t", "group"],
    ["P", avery.pubkey],
  ];
  later.push(
    signed(relay, {
      kind: 39001,
      content: "",
      created_at: promoted,
      tags: [
        ...tags,
        ["p", avery.pubkey, "owner"],
        ["p", priya.pubkey, "admin"],
      ],
    }),
    signed(relay, {
      kind: 39002,
      content: "",
      created_at: promoted,
      tags: [
        ...tags,
        ["p", avery.pubkey, "", "owner"],
        ["p", priya.pubkey, "", "admin"],
      ],
    }),
  );
  await user.click(
    await screen.findByRole("menuitem", { name: "Remove from group" }),
  );
  await user.click(
    within(
      await screen.findByRole("alertdialog", {
        name: "Remove Priya Raman from Design reviews?",
      }),
    ).getByRole("button", { name: "Remove" }),
  );
  // The member list stays, with the error beside it.
  expect(
    await screen.findByRole("alert", {}, { timeout: 4000 }),
  ).toHaveTextContent(/Membership or permissions changed/);
  expect(screen.getByText("Priya Raman")).toBeVisible();
});

/** A person the open people picker offers. */
async function chooseable(name: string) {
  return vi.waitFor(
    () => {
      const option = document.querySelector<HTMLElement>(
        `[role="option"][aria-label="${name}"]`,
      );
      assert.exists(option);
      return option;
    },
    { timeout: 4000 },
  );
}

it("lets forward Tab leave the people picker once someone is chosen", async () => {
  const user = userEvent.setup();
  setup(design);
  await user.click(await screen.findByRole("button", { name: /Add people/ }));
  const dialog = await screen.findByRole("dialog", { name: "Add people" });
  const picker = within(dialog).getByRole("combobox");
  await user.type(picker, "Jordan");
  await user.click(await chooseable("Jordan Park"));
  expect(picker).toHaveFocus();
  await user.tab();
  expect(picker).not.toHaveFocus();
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
});

it("lets forward Tab leave the people picker in a new group", async () => {
  const user = userEvent.setup();
  setup();
  await user.click(await screen.findByRole("button", { name: "New group" }));
  const dialog = await screen.findByRole("dialog", { name: "New group" });
  const picker = within(dialog).getByRole("combobox");
  await user.click(picker);
  await user.type(picker, "Jordan");
  await user.click(await chooseable("Jordan Park"));
  expect(picker).toHaveFocus();
  await user.tab();
  expect(picker).not.toHaveFocus();
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
});

it("keeps the unconfirmed warning when some adds fail and others are unconfirmed", async () => {
  const failed = jordan.pubkey;
  let operation: unknown;
  const memberAdministration = {
    refresh: async () => {},
    snapshot: () => ({
      status: "ready",
      authority: { roles: {} },
      operation,
    }),
    run: async (_group: string, change: { pubkey: string }) => {
      if (change.pubkey === failed) throw new Error("Relay said no.");
      // The relay never confirms this one.
      operation = undefined;
    },
  };
  const result = await addPeople(
    { memberAdministration } as unknown as RelaySession,
    design,
    [failed, priya.pubkey],
  );
  expect(result?.missed).toEqual([failed]);
  expect(result?.error).toContain("Couldn't add 1 of 2 people.");
  expect(result?.error).toContain("Some additions are unconfirmed.");
});
