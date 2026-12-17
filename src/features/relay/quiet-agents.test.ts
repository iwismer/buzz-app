import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import type { Contribution } from "../../plugins/contributions";
import { createRelaySession } from "./session";
import {
  newReadJournal,
  readJournal,
  type ReadJournal,
} from "./read-state-storage";
import { eventDto, type RelayEvent } from "./events";
import {
  createQuietAgentRegistry,
  type QuietAgentConversation,
  type QuietAgentConversations,
} from "./quiet-agents";
import {
  keypair,
  message,
  metadata,
  ownedProfile,
  profile,
  roster,
  flush,
  signed,
} from "./testing";
import { SOLO_LABEL } from "../solo/labels";

const ORIGIN = "https://relay.example.com";
const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
  vi.restoreAllMocks();
});

/** Plugin-shaped lists, without the plugin runtime. */
function contributions() {
  let entries: Contribution<QuietAgentConversations>[] = [];
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of [...listeners]) listener();
  };
  const source = {
    snapshot: () => entries,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    registry: createQuietAgentRegistry(source),
    /** A list a plugin can change; returns its controls. */
    add(
      pluginId: string,
      initial: QuietAgentConversation[],
      mentions: "quiet" | "count" = "quiet",
      hint?: string,
    ) {
      let list = initial;
      let mode = mentions;
      const own = new Set<() => void>();
      const entry = Object.freeze({
        id: "conversations",
        key: `${pluginId}/conversations`,
        pluginId,
        revision: "1",
        conversations: () => list,
        mentionsOfMe: () => mode,
        ...(hint ? { mentionRefusalHint: hint } : {}),
        subscribe(listener: () => void) {
          own.add(listener);
          return () => void own.delete(listener);
        },
      });
      entries = [...entries, entry];
      changed();
      const notify = () => {
        for (const listener of [...own]) listener();
      };
      return {
        set(next: QuietAgentConversation[]) {
          list = next;
          notify();
        },
        mentions(next: "quiet" | "count") {
          mode = next;
          notify();
        },
        remove() {
          entries = entries.filter((item) => item !== entry);
          changed();
        },
      };
    },
  };
}

function setup(
  options: {
    /** The relay's activity read, which Recent alone holds. */
    activity?: (channelIds: readonly string[]) => Promise<RelayEvent[]>;
    /** Messages a read by id finds, as a background lookup asks. */
    stored?: readonly RelayEvent[];
    /** The relay advertises mentionable groups. */
    groupMentions?: boolean;
  } = {},
) {
  const viewer = keypair(),
    relay = keypair(),
    person = keypair(),
    agent = keypair(),
    stranger = keypair(),
    mine = keypair();
  const lists = contributions();
  let journal: ReadJournal | undefined = newReadJournal();
  let receive: (events: readonly RelayEvent[]) => void = () => {};
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      scope: ORIGIN,
      ...(options.groupMentions
        ? { groups: true as const, mentionableGroups: true as const }
        : {}),
      query: async (filters) =>
        (options.stored ?? []).filter((event) =>
          filters.some((filter) => filter.ids?.includes(event.id)),
        ),
      media: () => undefined,
      ...(options.activity ? { channelActivity: options.activity } : {}),
      readState: {
        decode: async () => [],
        sign: async () => {
          throw new Error("Not publishing in this test");
        },
        publish: async () => {},
      },
      subscribe(callbacks) {
        receive = callbacks.receive;
        callbacks.state({ status: "connected", routes: [] });
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      readStateFloor: () => 0,
      quietAgents: lists.registry,
      readStateStorage: {
        capture: async () => journal && readJournal(journal, viewer.pubkey),
        async update(change) {
          journal = readJournal(change(journal), viewer.pubkey);
          return journal;
        },
        close() {},
      },
      readPublisherLock: async (_signal, work) => work(),
    },
  );
  owners.push(owner);
  onTestFinished(() => lists.registry.dispose());
  const emit = (events: readonly RelayEvent[]) => receive(events);
  for (const id of ["room", "elsewhere"])
    emit([
      roster(relay, id, [viewer.pubkey]),
      metadata(relay, id, id, 1_700_000_000, [["t", "stream"]]),
    ]);
  const unread = owner.session.unread;
  return {
    session: owner.session,
    unread,
    lists,
    emit,
    relay,
    viewer,
    person,
    agent,
    stranger,
    mine,
    count: (channelId: string) =>
      unread.snapshot({ kind: "channel", channelId }).observedCount,
    attention: (channelId: string) =>
      unread.snapshot({ kind: "channel", channelId }).attentionCount,
    /** The viewer's own agent and a person and someone else's agent, known. */
    async profiles() {
      emit([
        profile(person, { name: "Pat" }),
        profile(agent, { name: "Builder", is_agent: true }),
        // As a relay read delivers it, so the directory checks its owner.
        eventDto(await ownedProfile(mine, viewer, "Mine")),
      ]);
      // The owner attestation verifies asynchronously.
      await vi.waitFor(() =>
        expect(owner.session.profiles.owner?.(mine.pubkey)).toBe(viewer.pubkey),
      );
      await flush();
    },
  };
}
const relayed = (
  h: ReturnType<typeof setup>,
  channelId: string,
  text: string,
  at: number,
  tags: string[][] = [],
) =>
  message(h.viewer, channelId, text, at, [
    ["relayed-from", h.mine.pubkey],
    ...tags,
  ]);

it("agents' messages are quiet only in a named conversation; people and unknown senders count", async () => {
  const h = setup();
  h.lists.add("example-ci", [{ channelId: "room" }]);
  await h.profiles();
  const sent = (channelId: string) => [
    message(h.person, channelId, "person", 11),
    message(h.agent, channelId, "agent", 12),
    message(h.stranger, channelId, "no profile", 13),
    relayed(h, channelId, "relayed for my agent", 14),
  ];
  const room = sent("room");
  const [, agentMessage] = room;
  h.emit([...room, ...sent("elsewhere")]);
  // The person and the unknown sender count; the agent's message doesn't,
  // and the viewer-signed relay never counted.
  expect(h.count("room")).toBe(2);
  expect(h.count("elsewhere")).toBe(3);
  expect(h.unread.attention("room", agentMessage?.id ?? "")).toMatchObject({
    status: "ineligible",
    unread: false,
  });
  expect(h.unread.activity("room").items).toEqual([]);
});

it("a thread covers its root and replies, not the rest of its channel", async () => {
  const h = setup();
  await h.profiles();
  const root = message(h.agent, "room", "agent root", 11);
  const reply = message(h.agent, "room", "agent reply", 12, [
    ["e", root.id, "", "reply"],
    ["p", h.viewer.pubkey],
  ]);
  const nested = message(h.agent, "room", "agent in a subthread", 13, [
    ["e", root.id, "", "root"],
    ["e", reply.id, "", "reply"],
    ["p", h.viewer.pubkey],
  ]);
  // Marks only its parent: its thread is the root its ancestry resolves to.
  const deeper = message(h.agent, "room", "agent deeper down", 15, [
    ["e", nested.id, "", "reply"],
    ["p", h.viewer.pubkey],
  ]);
  const other = message(h.agent, "room", "agent elsewhere", 14);
  h.lists.add("example-review", [{ channelId: "room", rootId: root.id }]);
  h.emit([root, reply, nested, deeper, other]);
  // Only the top-level post outside the thread counts.
  expect(h.count("room")).toBe(1);
  expect(h.attention("room")).toBe(0);
});

it("a conversation named after indexing quiets its agents, and leaving every list never un-quiets them", async () => {
  const h = setup();
  await h.profiles();
  h.emit([
    message(h.agent, "room", "agent", 11),
    message(h.person, "room", "person", 12),
  ]);
  expect(h.count("room")).toBe(2);
  const list = h.lists.add("example-ci", []);
  list.set([{ channelId: "room" }]);
  expect(h.count("room")).toBe(1);
  list.remove();
  expect(h.count("room")).toBe(1);
  // A later agent message counts again once nothing names the channel.
  h.emit([message(h.agent, "room", "after", 13)]);
  expect(h.count("room")).toBe(2);
});

it("an agent's profile arriving late quiets the messages it sent", async () => {
  const h = setup();
  h.lists.add("example-ci", [{ channelId: "room" }]);
  const said = message(h.person, "room", "person", 10);
  const agentSaid = message(h.agent, "room", "agent, not yet known", 11);
  h.emit([said, agentSaid]);
  await h.unread.markMessageRead("room", said.id);
  // Unknown is a person until the profile says otherwise.
  expect(h.count("room")).toBe(1);
  h.emit([profile(h.agent, { name: "Builder", is_agent: true })]);
  await flush();
  expect(h.count("room")).toBe(0);
});

it("a relayed agent message is the agent's only in a quiet conversation", async () => {
  const h = setup();
  await h.profiles();
  const teammate = keypair();
  const theirs = keypair();
  h.emit([
    profile(teammate, { name: "Sam" }),
    eventDto(await ownedProfile(theirs, teammate, "Theirs")),
  ]);
  await vi.waitFor(() =>
    expect(h.session.profiles.owner?.(theirs.pubkey)).toBe(teammate.pubkey),
  );
  h.lists.add("example-ci", [{ channelId: "room" }], "count");
  const sent = (channelId: string, at: number) => [
    message(teammate, channelId, "relayed by a teammate", at, [
      ["relayed-from", theirs.pubkey],
    ]),
    relayed(h, channelId, "@you relayed by me", at + 1, [
      ["p", h.viewer.pubkey],
    ]),
  ];
  h.emit([...sent("room", 11), ...sent("elsewhere", 21)]);
  // Elsewhere the teammate's relay is the teammate's message, and the
  // viewer's own relay stays the viewer's: it never counts.
  expect(h.count("elsewhere")).toBe(1);
  expect(h.unread.activity("elsewhere").mentions ?? []).toEqual([]);
  // In the quiet conversation the teammate's relay is their agent's, and the
  // viewer's relayed mention counts as the viewer's agent's.
  expect(h.count("room")).toBe(1);
  expect(
    h.unread.activity("room").mentions?.map(({ authorId }) => authorId),
  ).toEqual([h.mine.pubkey]);
});

it("agent mentions stay quiet unless an overlapping list counts them, then count as the agent's", async () => {
  const h = setup();
  await h.profiles();
  const quietList = h.lists.add("example-ci", [{ channelId: "room" }]);
  const mention = message(h.agent, "room", "@you from an agent", 11, [
    ["p", h.viewer.pubkey],
  ]);
  const relay = relayed(h, "room", "@you relayed", 12, [
    ["p", h.viewer.pubkey],
  ]);
  h.emit([mention, relay]);
  expect(h.count("room")).toBe(0);
  expect(h.unread.attention("room", mention.id).mentioned).toBeUndefined();

  const countList = h.lists.add("example-review", [{ channelId: "room" }]);
  countList.mentions("count");
  expect(h.count("room")).toBe(2);
  expect(h.attention("room")).toBe(2);
  expect(h.unread.attention("room", relay.id)).toMatchObject({
    status: "eligible",
    category: "mention",
  });
  // The viewer signed the relay; Activity names the agent that wrote it.
  expect(
    h.unread
      .activity("room")
      .mentions?.map(({ messageId, authorId }) => [messageId, authorId]),
  ).toEqual([
    [relay.id, h.mine.pubkey],
    [mention.id, h.agent.pubkey],
  ]);
  await h.unread.markMessageRead("room", relay.id);
  expect(h.count("room")).toBe(1);

  countList.remove();
  quietList.mentions("quiet");
  expect(h.count("room")).toBe(0);
});

it("the viewer's relay of their agent's group mention counts as the agent's, as a p mention does", async () => {
  const h = setup({ groupMentions: true });
  await h.profiles();
  h.lists.add("example-ci", [{ channelId: "room" }]);
  h.lists.add("example-review", [{ channelId: "room" }]).mentions("count");
  // Live, before the viewer's groups load: it waits on them rather than
  // passing as the viewer's own message.
  const relay = relayed(
    h,
    "room",
    "@team relayed",
    Math.floor(Date.now() / 1000),
    [["g", "team"]],
  );
  h.emit([relay]);
  expect(h.unread.attention("room", relay.id)).toMatchObject({
    status: "unknown",
    groupPending: true,
  });
  h.emit([
    roster(h.relay, "team", [h.viewer.pubkey], 11),
    metadata(h.relay, "team", "Team", 11, [
      ["t", "group"],
      ["handle", "team"],
      ["mentionable"],
    ]),
  ]);
  expect(h.unread.attention("room", relay.id)).toMatchObject({
    status: "eligible",
    category: "mention",
    viaGroup: true,
  });
});

it("the host ignores a listed DM: an agent's messages there count as usual", async () => {
  const h = setup();
  await h.profiles();
  h.emit([
    roster(h.relay, "dm", [h.viewer.pubkey, h.agent.pubkey]),
    metadata(h.relay, "dm", "DM", 1_700_000_000, [["t", "dm"]]),
  ]);
  h.lists.add("example-ci", [{ channelId: "dm" }, { channelId: "room" }]);
  const lastActivity = (channelId: string) =>
    h.session.channels.list().channels.find((item) => item.id === channelId)
      ?.lastActivityAt;
  // A DM tags its recipient.
  const inDm = message(h.agent, "dm", "for you", 11, [["p", h.viewer.pubkey]]);
  const inRoom = message(h.agent, "room", "status", 12);
  h.emit([inDm, inRoom]);
  expect(h.count("dm")).toBe(1);
  expect(h.count("room")).toBe(0);
  const activity = h.unread.inbox().items.map((item) => item.channelId);
  expect(activity).toContain("dm");
  expect(activity).not.toContain("room");
  // What alerts and recency ask.
  expect(
    h.session.quietAgentIncoming({
      channelId: "dm",
      messageId: inDm.id,
      createdAt: 11,
      authorId: h.agent.pubkey,
      previewContent: inDm.content,
    }),
  ).toBe(false);
  expect(h.session.quietAgentEvent(inDm)).toBe(false);
  expect(lastActivity("dm")).toBe(11);
  // What the mention refusal asks: an agent may mention its owner in a DM.
  expect(h.session.quietAgentMatch("dm")).toBeUndefined();
  expect(h.session.quietAgentMatch("room")).toEqual({ mentions: "quiet" });
  // Still a DM once it leaves the channel list.
  h.emit([roster(h.relay, "dm", [h.agent.pubkey], 1_700_000_001)]);
  await vi.waitFor(() => expect(lastActivity("dm")).toBeUndefined());
  expect(h.session.quietAgentMatch("dm")).toBeUndefined();
  expect(h.session.quietAgentEvent(inDm)).toBe(false);
});

it("a listed channel stays unquiet until its metadata rules out a DM", async () => {
  const h = setup();
  await h.profiles();
  h.lists.add("example-ci", [{ channelId: "dm" }, { channelId: "board" }]);
  // Membership first; each channel's type arrives later.
  h.emit([
    roster(h.relay, "dm", [h.viewer.pubkey, h.agent.pubkey]),
    roster(h.relay, "board", [h.viewer.pubkey, h.agent.pubkey]),
    // Metadata that names no type settles nothing, as when a read omits it.
    metadata(h.relay, "dm", "DM", 1_699_999_000),
  ]);
  await flush();
  // The refusal asks before any message: an agent may still mention its owner.
  expect(h.session.quietAgentMatch("dm")).toBeUndefined();
  const inDm = message(h.agent, "dm", "status", 11);
  const onBoard = message(h.agent, "board", "status", 12);
  h.emit([inDm, onBoard]);
  expect(h.count("dm")).toBe(1);
  expect(h.count("board")).toBe(1);
  h.emit([
    metadata(h.relay, "dm", "DM", 1_700_000_000, [["t", "dm"]]),
    metadata(h.relay, "board", "Board", 1_700_000_000, [["t", "stream"]]),
  ]);
  await flush();
  expect(h.count("dm")).toBe(1);
  expect(h.session.quietAgentEvent(inDm)).toBe(false);
  expect(h.session.quietAgentMatch("dm")).toBeUndefined();
  expect(
    h.session.channels.list().channels.find((item) => item.id === "dm")
      ?.lastActivityAt,
  ).toBe(11);
  // A stream is quiet once known, retained messages included.
  expect(h.count("board")).toBe(0);
  expect(h.session.quietAgentMatch("board")).toEqual({ mentions: "quiet" });
});

it("a counted mention keeps counting when its list goes, and a quiet one stays quiet", async () => {
  const h = setup();
  await h.profiles();
  const counting = h.lists.add(
    "example-review",
    [{ channelId: "room" }],
    "count",
  );
  const quiet = h.lists.add("example-ci", [{ channelId: "elsewhere" }]);
  const tagged = (channelId: string, at: number) =>
    message(h.agent, channelId, "@you", at, [["p", h.viewer.pubkey]]);
  h.emit([tagged("room", 11), tagged("elsewhere", 12)]);
  expect(h.count("room")).toBe(1);
  expect(h.count("elsewhere")).toBe(0);
  counting.remove();
  quiet.remove();
  expect(h.count("room")).toBe(1);
  expect(h.count("elsewhere")).toBe(0);
});

it("a list change reaches a cached count after the index went stale", async () => {
  const h = setup();
  await h.profiles();
  h.emit([message(h.agent, "room", "agent", 11)]);
  const target = { kind: "channel", channelId: "room" } as const;
  const stop = h.unread.subscribe(target, () => {});
  onTestFinished(stop);
  expect(h.count("room")).toBe(1);
  // An edit elsewhere invalidates the whole index without reaching Recent,
  // which then reads the index first when the list names "room".
  const original = message(h.person, "elsewhere", "theirs", 12);
  h.emit([original]);
  expect(h.count("elsewhere")).toBe(1);
  h.emit([
    signed(h.person, {
      kind: 40003,
      created_at: 13,
      content: "edited",
      tags: [
        ["h", "elsewhere"],
        ["e", original.id],
      ],
    }),
  ]);
  h.lists.add("example-ci", [{ channelId: "room" }]);
  expect(h.count("room")).toBe(0);
});

it("a mention keeps the setting last in effect when its list goes after the index went stale", async () => {
  const h = setup();
  await h.profiles();
  const list = h.lists.add("example-ci", [{ channelId: "room" }]);
  // A newer post of the viewer's own first, so Recent's scan never reads the
  // mention.
  h.emit([message(h.viewer, "room", "mine", 15)]);
  h.emit([message(h.agent, "room", "@you", 11, [["p", h.viewer.pubkey]])]);
  expect(h.count("room")).toBe(0);
  const original = message(h.person, "elsewhere", "theirs", 12);
  h.emit([original]);
  // An edit elsewhere leaves the index stale for the list change.
  h.emit([
    signed(h.person, {
      kind: 40003,
      created_at: 13,
      content: "edited",
      tags: [
        ["h", "elsewhere"],
        ["e", original.id],
      ],
    }),
  ]);
  list.mentions("count");
  expect(h.count("room")).toBe(1);
  // Back to quiet with the index stale again, and gone before anything reads.
  h.emit([
    signed(h.person, {
      kind: 40003,
      created_at: 14,
      content: "edited again",
      tags: [
        ["h", "elsewhere"],
        ["e", original.id],
      ],
    }),
  ]);
  list.mentions("quiet");
  list.remove();
  expect(h.count("room")).toBe(0);
});

it("a Solo chat's row never shows a quiet agent message", async () => {
  const h = setup();
  await h.profiles();
  h.emit([
    roster(h.relay, "solo", [h.viewer.pubkey, h.agent.pubkey]),
    metadata(h.relay, "solo", "Solo", 1_700_000_000, [
      ["t", "stream"],
      ["t", SOLO_LABEL],
    ]),
  ]);
  h.lists.add("example-ci", [{ channelId: "solo" }]);
  const said = message(h.person, "solo", "from a person", 11);
  h.emit([said, message(h.agent, "solo", "from the agent", 12)]);
  const row = h.unread.inbox().items.find((item) => item.channelId === "solo");
  expect(row).toMatchObject({ authorId: h.person.pubkey, createdAt: 11 });
});

it("Activity names the verified agent behind a relayed thread reply, the viewer's or a teammate's", async () => {
  const h = setup();
  await h.profiles();
  const teammate = keypair();
  const theirs = keypair();
  h.emit([
    profile(teammate, { name: "Sam" }),
    eventDto(await ownedProfile(theirs, teammate, "Theirs")),
  ]);
  await vi.waitFor(() =>
    expect(h.session.profiles.owner?.(theirs.pubkey)).toBe(teammate.pubkey),
  );
  h.lists.add("example-review", [{ channelId: "room" }], "count");
  const root = message(h.person, "room", "root", 10);
  const reply = (key: typeof teammate, agent: string, at: number) =>
    message(key, "room", "@you", at, [
      ["e", root.id, "", "reply"],
      ["p", h.viewer.pubkey],
      ["relayed-from", agent],
    ]);
  h.emit([root, reply(h.viewer, h.mine.pubkey, 11)]);
  const authors = () =>
    h.unread.activity("room").items?.map((item) => item.authorId);
  expect(authors()).toEqual([h.mine.pubkey]);
  h.emit([reply(teammate, theirs.pubkey, 12)]);
  expect(authors()).toEqual([theirs.pubkey]);
});

it("a retained agent message keeps its classification after its list goes, for recency and live delivery", async () => {
  const h = setup();
  await h.profiles();
  const teammate = keypair();
  const theirs = keypair();
  h.emit([
    profile(teammate, { name: "Sam" }),
    eventDto(await ownedProfile(theirs, teammate, "Theirs")),
  ]);
  await vi.waitFor(() =>
    expect(h.session.profiles.owner?.(theirs.pubkey)).toBe(teammate.pubkey),
  );
  const list = h.lists.add("example-ci", [{ channelId: "room" }], "count");
  const said = message(h.agent, "room", "agent", 11);
  // A teammate's relay of their agent's counted mention.
  const relay = message(teammate, "room", "@you", 12, [
    ["p", h.viewer.pubkey],
    ["relayed-from", theirs.pubkey],
  ]);
  h.emit([said, relay]);
  const incoming = (event: RelayEvent) => ({
    channelId: "room",
    messageId: event.id,
    createdAt: event.created_at,
    authorId: event.pubkey,
    previewContent: event.content,
    ...(event === relay ? { relayedFrom: theirs.pubkey } : {}),
  });
  expect(h.session.quietAgentEvent(said)).toBe(true);
  expect(h.session.quietRelayedAgent(incoming(relay))).toBe(theirs.pubkey);
  list.remove();
  expect(h.session.quietAgentEvent(said)).toBe(true);
  // A live copy after replay stays quiet, and a mention stays the agent's.
  expect(h.session.quietAgentIncoming(incoming(said))).toBe(true);
  expect(h.session.quietAgentIncoming(incoming(relay), true)).toBe(false);
  expect(h.session.quietRelayedAgent(incoming(relay))).toBe(theirs.pubkey);
});

it("a thread reply whose ancestry arrives later steps recency back", async () => {
  const h = setup();
  await h.profiles();
  const lastActivity = () =>
    h.session.channels.list().channels.find((item) => item.id === "room")
      ?.lastActivityAt;
  const root = message(h.agent, "room", "agent root", 11);
  const reply = message(h.agent, "room", "agent reply", 12, [
    ["e", root.id, "", "reply"],
  ]);
  h.lists.add("example-review", [{ channelId: "room", rootId: root.id }]);
  h.emit([message(h.person, "room", "person", 10)]);
  // Marks only its parent, which isn't retained yet.
  const deeper = message(h.agent, "room", "agent deeper down", 13, [
    ["e", reply.id, "", "reply"],
  ]);
  h.emit([deeper]);
  expect(lastActivity()).toBe(13);
  h.emit([root, reply]);
  await vi.waitFor(() => expect(lastActivity()).toBe(10));
});

it("a reply only Recent holds steps back once people's messages place it in a quiet thread", async () => {
  const root = message(keypair(), "room", "root", 10);
  const parent = message(keypair(), "room", "parent", 11, [
    ["e", root.id, "", "reply"],
  ]);
  const h = setup({ activity: async () => [reply] });
  // Marks only its parent, which nothing retains yet.
  const reply = message(h.agent, "room", "agent reply", 12, [
    ["e", parent.id, "", "reply"],
  ]);
  await h.profiles();
  h.lists.add("example-review", [{ channelId: "room", rootId: root.id }]);
  const lastActivity = () =>
    h.session.channels.list().channels.find((item) => item.id === "room")
      ?.lastActivityAt;
  const release = h.session.channels.demandActivity?.();
  assert(release);
  onTestFinished(release);
  await vi.waitFor(() => expect(lastActivity()).toBe(12));
  h.emit([root, parent]);
  await vi.waitFor(() => expect(lastActivity()).toBe(11));
});

it("a quiet forum's agent posts and comments, and agents-only posts, leave Recent alone", async () => {
  const forum = (key: ReturnType<typeof keypair>, kind: number, at: number) =>
    signed(key, {
      kind,
      created_at: at,
      content: "forum",
      tags: [["h", "board"]],
    });
  const h = setup({
    // Each channel's newest activity, as the relay's read returns it.
    activity: async (ids) =>
      ids.flatMap((id) =>
        id === "board"
          ? [forum(h.agent, 45001, 12), forum(h.agent, 45003, 13)]
          : id === "desk"
            ? [
                message(h.agent, "desk", "coordination", 14, [
                  ["audience", "agents"],
                  ["p", h.viewer.pubkey],
                ]),
              ]
            : id === "room"
              ? [message(h.person, "room", "person", 20)]
              : [],
      ),
  });
  await h.profiles();
  h.emit([
    roster(h.relay, "board", [h.viewer.pubkey]),
    metadata(h.relay, "board", "Board", 1_700_000_000, [["t", "forum"]]),
  ]);
  h.emit([
    roster(h.relay, "desk", [h.viewer.pubkey]),
    metadata(h.relay, "desk", "Desk", 1_700_000_000, [["t", "stream"]]),
  ]);
  h.lists.add("example-ci", [{ channelId: "board" }]);
  // Mentions count here, but no mention makes an agents-only post count.
  h.lists.add("example-review", [{ channelId: "desk" }], "count");
  const lastActivity = (id: string) =>
    h.session.channels.list().channels.find((item) => item.id === id)
      ?.lastActivityAt;
  const release = h.session.channels.demandActivity?.();
  assert(release);
  onTestFinished(release);
  await vi.waitFor(() => expect(lastActivity("room")).toBe(20));
  expect(lastActivity("board")).toBeUndefined();
  expect(lastActivity("desk")).toBeUndefined();
});

it("people's messages that place an agent's mention in a counting thread move recency up to it", async () => {
  const h = setup();
  await h.profiles();
  const root = message(h.person, "room", "root", 10);
  const parent = message(h.person, "room", "parent", 11, [
    ["e", root.id, "", "reply"],
  ]);
  h.lists.add("example-ci", [{ channelId: "room" }]);
  h.lists.add(
    "example-review",
    [{ channelId: "room", rootId: root.id }],
    "count",
  );
  const lastActivity = () =>
    h.session.channels.list().channels.find((item) => item.id === "room")
      ?.lastActivityAt;
  // Marks only its parent, which nothing retains yet, so the channel's
  // quiet list holds it for now.
  h.emit([
    message(h.agent, "room", "@you", 13, [
      ["e", parent.id, "", "reply"],
      ["p", h.viewer.pubkey],
    ]),
  ]);
  expect(lastActivity()).toBeUndefined();
  h.emit([root, parent]);
  await vi.waitFor(() => expect(lastActivity()).toBe(13));
});

it("a background parent lookup that places a reply only Recent holds in a quiet thread steps recency back", async () => {
  const root = message(keypair(), "room", "root", 9);
  const parent = message(keypair(), "room", "parent", 10, [
    ["e", root.id, "", "reply"],
  ]);
  const h = setup({ activity: async () => [reply], stored: [parent] });
  // Both mark only the parent, which nothing retains yet.
  const reply = message(h.agent, "room", "agent reply", 12, [
    ["e", parent.id, "", "reply"],
  ]);
  await h.profiles();
  h.lists.add("example-review", [{ channelId: "room", rootId: root.id }]);
  h.emit([root]);
  const lastActivity = () =>
    h.session.channels.list().channels.find((item) => item.id === "room")
      ?.lastActivityAt;
  const release = h.session.channels.demandActivity?.();
  assert(release);
  onTestFinished(release);
  await vi.waitFor(() => expect(lastActivity()).toBe(12));
  // Whether a person's sibling reply counts depends on its conversation, so
  // reading the count makes unread fetch the parent in the background.
  h.emit([
    message(h.person, "room", "sibling", 11, [["e", parent.id, "", "reply"]]),
  ]);
  h.count("room");
  await vi.waitFor(() => expect(lastActivity()).toBe(11));
});

it("recency follows unread: back to the newest person's message when a sender turns out an agent, up when its mention starts counting", async () => {
  const h = setup();
  const lastActivity = () =>
    h.session.channels.list().channels.find((item) => item.id === "room")
      ?.lastActivityAt;
  const list = h.lists.add("example-ci", [{ channelId: "room" }]);
  h.emit([message(h.person, "room", "person", 10)]);
  h.emit([message(h.agent, "room", "agent, not yet known", 20)]);
  // Older than the agent's message, so it can't advance Recent.
  h.emit([message(h.person, "room", "person, replayed", 15)]);
  expect(lastActivity()).toBe(20);
  h.emit([profile(h.agent, { name: "Builder", is_agent: true })]);
  await vi.waitFor(() => expect(lastActivity()).toBe(15));
  h.emit([message(h.agent, "room", "@you", 30, [["p", h.viewer.pubkey]])]);
  expect(lastActivity()).toBe(15);
  list.mentions("count");
  await vi.waitFor(() => expect(lastActivity()).toBe(30));
});

it("a reply unread doesn't hold yet is placed in its thread through retained ancestors", async () => {
  const h = setup();
  await h.profiles();
  const root = message(h.agent, "room", "agent root", 11);
  const child = message(h.agent, "room", "agent reply", 12, [
    ["e", root.id, "", "reply"],
  ]);
  h.lists.add("example-review", [{ channelId: "room", rootId: root.id }]);
  h.emit([root, child]);
  const later = message(h.agent, "room", "agent, newer", 13, [
    ["e", child.id, "", "reply"],
  ]);
  expect(h.session.quietAgentEvent(later)).toBe(true);
});

it("Mark unread still works on a quiet agent message, never on one between agents", async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const h = setup();
  await h.profiles();
  h.lists.add("example-ci", [{ channelId: "room" }]);
  const quiet = message(h.agent, "room", "agent", 11);
  const coordination = message(h.agent, "room", "between agents", 12, [
    ["audience", "agents"],
  ]);
  h.emit([quiet, coordination]);
  expect(h.count("room")).toBe(0);
  await h.unread.markUnreadLocal({
    kind: "message",
    channelId: "room",
    messageId: quiet.id,
  });
  expect(h.count("room")).toBe(1);
  await expect(
    h.unread.markUnreadLocal({
      kind: "message",
      channelId: "room",
      messageId: coordination.id,
    }),
  ).rejects.toThrow("Messages between agents cannot be marked unread");
});

it("overlapping lists: count wins, the first quiet hint by key is kept, and a throwing list names nothing", () => {
  const lists = contributions();
  onTestFinished(() => lists.registry.dispose());
  lists.add("b-plugin", [{ channelId: "room" }], "quiet", "Hint B");
  lists.add(
    "a-plugin",
    [{ channelId: "room", rootId: "a".repeat(64) }],
    "quiet",
    "Hint A",
  );
  const view = lists.registry.view({ viewer: "v", communityOrigin: ORIGIN });
  expect(view.match("room")).toEqual({ mentions: "quiet", hint: "Hint B" });
  // The lower contribution key's hint wins, whichever list names it.
  expect(view.match("room", "a".repeat(64))).toEqual({
    mentions: "quiet",
    hint: "Hint A",
  });
  const counting = lists.add("c-plugin", [{ channelId: "room" }], "count");
  expect(view.match("room")?.mentions).toBe("count");
  counting.set([]);
  expect(view.match("room")?.mentions).toBe("quiet");
  const broken = lists.add("d-plugin", [{ channelId: "elsewhere" }]);
  broken.set(null as never);
  expect(view.match("elsewhere")).toBeUndefined();
  expect(view.names("room")).toBe(true);
});

it("a list whose subscribe or unsubscribe throws is still read, then released with its plugin", () => {
  let entries: Contribution<QuietAgentConversations>[] = [];
  const changed = new Set<() => void>();
  const registry = createQuietAgentRegistry({
    snapshot: () => entries,
    subscribe(listener) {
      changed.add(listener);
      return () => void changed.delete(listener);
    },
  });
  onTestFinished(() => registry.dispose());
  const list = (pluginId: string, channelId: string, subscribe: () => never) =>
    Object.freeze({
      id: "conversations",
      key: `${pluginId}/conversations`,
      pluginId,
      revision: "1",
      conversations: () => [{ channelId }],
      subscribe,
    });
  const unsubscribed = vi.fn(() => {
    throw new Error("Example unsubscribe failure");
  });
  entries = [
    list("a-plugin", "room", () => {
      throw new Error("Example subscribe failure");
    }),
    list("b-plugin", "elsewhere", (() => unsubscribed) as never),
  ];
  for (const listener of [...changed]) listener();
  const view = registry.view({ viewer: "v", communityOrigin: ORIGIN });
  expect(view.names("room")).toBe(true);
  expect(view.names("elsewhere")).toBe(true);
  entries = [];
  expect(() => {
    for (const listener of [...changed]) listener();
  }).not.toThrow();
  expect(unsubscribed).toHaveBeenCalledTimes(1);
  expect(view.names("room")).toBe(false);
  expect(view.names("elsewhere")).toBe(false);
});
