// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { agentAvatars } from "../../features/agents/avatar-packs";
import userEvent from "@testing-library/user-event";
import type { RegisteredPanel } from "../../features/panels/service";
import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import { composerDOMFixture } from "../../features/messages/composer-testing";
import { createAgentChoices } from "../../features/agents/choices";
import { createAgentLibrary } from "../../features/agents/library";
import { localAgentsFixture } from "../../features/agents/local-testing";
import type { Agents } from "../../features/agents/service";
import type { ConversationHostServices } from "../../features/conversation/ConversationHost";
import {
  createNavigationController,
  type Navigation,
} from "../../features/navigation/controller";
import {
  createMemoryHistory,
  homeTarget,
} from "../../features/navigation/history";
import {
  provideNavigation,
  type PageNavigation,
} from "../../features/navigation/service";
import type { RelayData, RelaySnapshot } from "../../features/relay/service";
import { createRelaySession } from "../../features/relay/session";
import {
  keypair,
  message,
  summary,
  bounds,
  metadata,
  roster,
  signed,
} from "../../features/relay/testing";
import type { RelayEvent } from "../../features/relay/events";
import { setDefaultAgent } from "../../features/solo/default-agent";
import { setThreadPlacementPreference } from "../../features/messages/thread-preferences";
import { readView, writeView } from "../../shared/view-state";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { rememberFirstAgent } from "./FirstAgentWelcome";
import { PinnedBestie } from "./PinnedBestie";
import { bestieRoute, bestieThreadTarget } from "./routes";
import { BestieNavigationProvider } from "../../app/shell/BestieNavigation";
import { useBestieConversation } from "../../app/shell/bestie-context";
import type { RegisteredPage } from "../../features/pages/service";
import type { Panels } from "../../features/panels/service";
import { useChannelList } from "../../features/relay/react";
import { ChannelsPage } from "../channels/ChannelsPage";

// jsdom has no virtualized layout. Keep the real rows, thread reader and React
// lifecycle; model only Virtua's imperative layout boundary, not scroll behavior.
vi.mock("virtua", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    Virtualizer: forwardRef(function Virtualizer(
      {
        children,
        data = [],
      }: {
        children: ReactNode | ((row: unknown, index: number) => ReactNode);
        data?: readonly unknown[];
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        cache: undefined,
        findItemIndex: () => 0,
        getItemOffset: () => 0,
        scrollOffset: 0,
        scrollSize: 0,
        viewportSize: 0,
        scrollTo() {},
        scrollToIndex() {},
      }));
      return (
        <div>
          {typeof children === "function" ? data.map(children) : children}
        </div>
      );
    }),
  };
});

/** The navigation Bestie hands its Members dialog. */
const membersDialog = vi.hoisted(() => ({
  onOpenMessage: undefined as ((link: string) => boolean) | undefined,
}));
vi.mock("../channels/ChannelMembersDialog", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../channels/ChannelMembersDialog")>();
  return {
    ...actual,
    ChannelMembersDialog(
      props: Parameters<typeof actual.ChannelMembersDialog>[0],
    ) {
      membersDialog.onOpenMessage = props.onOpenMessage;
      return <actual.ChannelMembersDialog {...props} />;
    },
  };
});

composerDOMFixture();
const disposals: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const dispose of disposals.splice(0)) dispose();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});
const pollen = "b".repeat(64),
  fizz = "c".repeat(64),
  libraryOnly = "e".repeat(64);
const pollenArtwork = agentAvatars[0];
if (!pollenArtwork) throw new Error("Fixture needs bundled agent artwork");
const { url: pollenPicture, preview: pollenPreview } = pollenArtwork;
const pollenDM = "11111111-1111-4111-8111-111111111111";
const fizzDM = "22222222-2222-4222-8222-222222222222";
const libraryDM = "33333333-3333-4333-8333-333333333333";
const empty: readonly never[] = [];
const contribution = { snapshot: () => empty, subscribe: () => () => {} };
const extensions = { tools: contribution, inline: contribution };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture({
  failed = false,
  localFailed = false,
  hold = false,
  existing = false,
  badRoster = false,
  archived = false,
  withReply = false,
  hasOlder = false,
  holdHead = false,
  holdThread = false,
  withLink = false,
  olderRoot = false,
  holdOlder = false,
  withActivity = false,
} = {}) {
  // jsdom has no native scrolling; reveals still use this DOM boundary. Rows
  // revealed in the chat history or a thread, in order.
  const scrolled: HTMLElement[] = [];
  HTMLElement.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) {
    scrolled.push(this);
  });
  // The timeline waits for a measurable host before mounting its virtualizer.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  // Inline sheets use the real composer's dock; jsdom otherwise reports no
  // boxes even for mounted, visible elements.
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
    function (this: HTMLElement) {
      return (this.closest('[hidden], [aria-hidden="true"]')
        ? []
        : [new DOMRect(0, 0, 800, 600)]) as unknown as DOMRectList;
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const viewer = keypair(),
    relayKey = keypair();
  const scope = `https://test.example:${viewer.pubkey}`;
  const discovery = new Map<string, RelayEvent[]>();
  function dm(
    agent: string,
    id = agent === pollen ? pollenDM : agent === fizz ? fizzDM : libraryDM,
  ) {
    discovery.set(id, [
      metadata(
        relayKey,
        id,
        agent === pollen ? "Pollen" : agent === fizz ? "Fizz" : "Library only",
        undefined,
        [["t", "dm"]],
      ),
      roster(relayKey, id, [viewer.pubkey, badRoster ? libraryOnly : agent]),
    ]);
    return id;
  }
  const root = message(viewer, pollenDM, "Are you there?", 1_700_000_000);
  const response = message(
    keypair(),
    pollenDM,
    "Yep, here. What’s up?",
    1_700_000_001,
    [["e", root.id, "", "reply"]],
  );
  // A later message linking to the root, as a reply quote or a copied link does.
  const link = message(
    keypair(),
    pollenDM,
    `see buzz://channel/${pollenDM}/${root.id}`,
    1_700_000_002,
  );
  // An agent's update, retired from the chat by its public reply.
  const agent = keypair();
  const step = message(
    agent,
    pollenDM,
    "Checking the calendar…",
    1_700_000_003,
    [["audience", "agents"]],
  );
  const done = message(agent, pollenDM, "Nothing on today.", 1_700_000_004);
  const gate = deferred();
  const olderGate = deferred();
  const olderStarted = vi.fn();
  disposals.push(olderGate.resolve);
  // Hold the DM's head read, its thread read or the older page holding the
  // root, to order their reveals.
  const reads = { head: deferred(), thread: deferred(), older: deferred() };
  const end = (before: RelayEvent) =>
    bounds(relayKey, pollenDM, `${before.created_at}:${before.id}`, {
      has_more: false,
      next_cursor: null,
    });
  if (existing) dm(pollen);
  const open = vi.fn(async (keys: readonly string[], _signal: AbortSignal) => {
    if (hold && keys[0] === pollen) await gate.promise;
    const key = keys[0];
    if (!key) throw new Error("Fixture needs an exact recipient");
    return dm(key);
  });
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relayKey.pubkey,
      ...(archived ? { archiveAuthority: relayKey.pubkey } : {}),
      scope: "https://test.example",
      media: () => undefined,
      query: async (filters) => {
        if (archived && filters.some((filter) => filter.kinds?.includes(13535)))
          return [
            signed(relayKey, {
              kind: 13535,
              created_at: 1_700_000_000,
              content: "",
              tags: [["-"], ["p", pollen]],
            }),
          ];
        if (
          filters.some((f) =>
            f.kinds?.some((kind) => kind === 39000 || kind === 39002),
          )
        )
          return [...discovery.values()].flat();
        const history = filters.find((filter) => filter.top_level);
        if (withReply && olderRoot && history?.until) {
          if (holdOlder) await reads.older.promise;
          return [root, end(link)];
        }
        if (history?.before_id) {
          olderStarted();
          if (hasOlder) await olderGate.promise;
          return [
            bounds(
              relayKey,
              pollenDM,
              `${history.until}:${history.before_id}`,
              {
                has_more: false,
                next_cursor: null,
              },
            ),
          ];
        }
        if (withReply && history) {
          if (holdHead) await reads.head.promise;
          const thread = summary(relayKey, pollenDM, root.id, {
            reply_count: 1,
            participants: [response.pubkey],
          });
          // The root is older than the loaded head, behind the link to it.
          if (olderRoot)
            return [
              link,
              thread,
              bounds(relayKey, pollenDM, "head", {
                has_more: true,
                next_cursor: { created_at: link.created_at, id: link.id },
              }),
            ];
          return [
            root,
            ...(withLink ? [link] : []),
            ...(withActivity ? [step, done] : []),
            thread,
            bounds(relayKey, pollenDM, "head", {
              has_more: hasOlder,
              next_cursor: hasOlder
                ? { created_at: root.created_at, id: root.id }
                : null,
            }),
          ];
        }
        // The link's own thread: a top-level message with no replies.
        if (
          withLink &&
          filters.some(
            (f) => f.ids?.includes(link.id) || f["#e"]?.includes(link.id),
          )
        )
          return [link];
        if (
          withReply &&
          filters.some(
            (f) =>
              f.ids?.includes(root.id) ||
              f.ids?.includes(response.id) ||
              f["#e"]?.includes(root.id),
          )
        ) {
          if (holdThread) await reads.thread.promise;
          return [root, response];
        }
        if (history)
          return [
            bounds(relayKey, history["#h"]?.[0] ?? pollenDM, "head", {
              has_more: false,
              next_cursor: null,
            }),
          ];
        return [];
      },
      openDirectMessage: open,
      writer: {
        kinds: [9, 9000],
        sign: async (event) => signed(viewer, event),
        publish: async () => {},
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  let unavailable = failed;
  const read = vi.fn(async () => {
    if (unavailable) throw new Error("Fixture inventory unavailable");
    return {
      definitions: [],
      identities: [{ pubkey: libraryOnly, name: "Library only" }],
    };
  });
  const library = createAgentLibrary(read);
  const native = localAgentsFixture(
    [
      {
        pubkey: pollen,
        name: "Pollen",
        picture: pollenPicture,
        owner: viewer.pubkey,
        relayUrl: "wss://test.example",
      },
      {
        pubkey: fizz,
        name: "Fizz",
        owner: viewer.pubkey,
        relayUrl: "wss://test.example",
      },
    ],
    localFailed ? "error" : "ready",
  );
  if (localFailed)
    native.set({ status: "error", error: "Local agents unavailable" });
  const lifetime = new AbortController();
  const choices = createAgentChoices({
    scope,
    library: library.queries,
    native,
    ...(archived ? { archives: owner.session.archives } : {}),
    signal: lifetime.signal,
  });
  await choices.refresh();
  let ineligibleSnapshot: ReturnType<typeof choices.snapshot> | undefined;
  const agentChoices = {
    ...choices,
    snapshot: () => ineligibleSnapshot ?? choices.snapshot(),
  };
  native.onRefresh(() => native.set({ status: "ready" }));
  disposals.push(() => {
    lifetime.abort();
    library.dispose();
    owner.dispose();
  });
  const send = vi.fn<typeof owner.session.messages.send>(() => "d".repeat(64));
  let channelListOverride:
    | ReturnType<typeof owner.session.channels.list>
    | undefined;
  const session = {
    ...owner.session,
    channels: {
      ...owner.session.channels,
      list: () => channelListOverride ?? owner.session.channels.list(),
    },
    agentChoices,
    messages: { ...owner.session.messages, send },
  };
  let snapshot = {
    status: "ready" as const,
    generation: 1,
    scope,
    viewer: viewer.pubkey,
    session,
  } as RelaySnapshot;
  const relayListeners = new Set<() => void>();
  const retryConnection = vi.fn();
  const relay: RelayData = {
    snapshot: () => snapshot,
    subscribe(listener) {
      relayListeners.add(listener);
      return () => relayListeners.delete(listener);
    },
    retry() {},
    tryAgain: retryConnection,
    disconnect() {},
    async clearCache() {},
  };
  const controller = createNavigationController(
    createMemoryHistory({
      version: 1,
      kind: "page",
      pluginId: "buzz.bestie",
      pageId: "bestie",
    }),
  );
  disposals.push(controller.dispose);
  const navigator = controller.navigation;
  let panels: readonly RegisteredPanel[] = [];
  const panelListeners = new Set<() => void>();
  const host = {
    relay,
    panels: {
      snapshot: () => panels,
      subscribe: (listener: () => void) => {
        panelListeners.add(listener);
        return () => panelListeners.delete(listener);
      },
      resolve: (target: string) =>
        panels.find((panel) => panel.matches(target)),
    },
    navigation: { open: vi.fn() },
  } as unknown as ConversationHostServices;
  const agents = {
    subscribe: () => () => {},
    snapshot: () => undefined,
    types: () => empty,
    find: () => undefined,
  } as unknown as Agents;
  return {
    setChannelList(next: ReturnType<typeof owner.session.channels.list>) {
      channelListOverride = next;
    },
    setPanels(next: readonly RegisteredPanel[]) {
      panels = next;
      for (const listener of panelListeners) listener();
    },
    viewer: viewer.pubkey,
    scope,
    session,
    relay,
    send,
    read,
    open,
    gate,
    olderGate,
    olderStarted,
    native,
    navigator,
    makePollenIneligible() {
      const current = choices.snapshot();
      ineligibleSnapshot = {
        ...current,
        selectable: current.selectable.filter(
          (choice) => choice.pubkey !== pollen,
        ),
      };
    },
    retryConnection,
    updateRelay(patch: Partial<RelaySnapshot>) {
      snapshot = { ...snapshot, ...patch } as RelaySnapshot;
      for (const listener of relayListeners) listener();
    },
    recover: () => {
      unavailable = false;
    },
    choose: (pubkey: string) => setDefaultAgent(scope, pubkey),
    element: ({
      renderedNavigator = navigator,
      navigation,
    }: {
      renderedNavigator?: Navigation | undefined;
      navigation?: PageNavigation | undefined;
    } = {}) => (
      <ToastProvider>
        <PinnedBestie
          relay={relay}
          host={host}
          extensions={extensions}
          navigator={renderedNavigator}
          agents={agents}
          navigation={navigation}
        />
      </ToastProvider>
    ),
    rootId: root.id,
    replyId: response.id,
    linkId: link.id,
    stepId: step.id,
    release: {
      head: reads.head.resolve,
      thread: reads.thread.resolve,
      older: reads.older.resolve,
    },
    /** The chat history's row for a message, once revealed there. */
    revealed: (messageId: string) =>
      scrolled.find(
        (row) =>
          row.dataset.messageId === messageId &&
          !row.closest('[aria-label="Thread"]'),
      ),
    /** Forgets the rows revealed so far, to assert later reveals alone. */
    forgetReveals: () => {
      scrolled.length = 0;
    },
    mount: () =>
      render(
        <ToastProvider>
          <PinnedBestie
            relay={relay}
            host={host}
            extensions={extensions}
            navigator={navigator}
            agents={agents}
          />
        </ToastProvider>,
        { reactStrictMode: true },
      ),
  };
}

it("opens the actual verified DM and sends plain text without a seeded removable mention", async () => {
  const f = await fixture();
  rememberFirstAgent(f.scope, pollen);
  f.choose(pollen);
  const user = userEvent.setup();
  const view = f.mount();
  const input = await screen.findByRole("textbox", { name: "Message Pollen" });
  expect(f.open).toHaveBeenCalledWith(
    [pollen],
    expect.any(AbortSignal),
    undefined,
  );
  expect(
    f.session.channels.list().channels.find((c) => c.id === pollenDM),
  ).toMatchObject({
    channelType: "dm",
    members: expect.arrayContaining([pollen]),
  });
  const welcome = await screen.findByRole("article", {
    name: "Welcome to Buzz",
  });
  expect(welcome).toHaveTextContent(
    "Ask away, or tell me what you’d like to work on.",
  );
  expect(within(welcome).getByText("Pollen")).toBeVisible();
  expect(
    within(welcome).getByRole("heading", { name: "Welcome to Buzz!" }),
  ).toBeVisible();
  expect(
    within(welcome)
      .getByRole("img", { name: "Pollen avatar" })
      .querySelector("img"),
  ).toHaveAttribute("src", pollenPreview);
  expect(
    within(welcome).queryByText(/Local welcome|not a sent message/),
  ).not.toBeInTheDocument();
  expect(within(welcome).queryByRole("button")).not.toBeInTheDocument();
  expect(screen.queryByText("No messages yet.")).not.toBeInTheDocument();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.session.channels.window(pollenDM).rows).toHaveLength(0);
  expect(input).not.toHaveTextContent("@Pollen");
  expect(
    screen.queryByRole("button", { name: /Remove mention/ }),
  ).not.toBeInTheDocument();
  await user.type(input, "Morning");
  await user.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() =>
    expect(f.send).toHaveBeenCalledWith(pollenDM, "Morning", [], []),
  );
  expect(
    screen.getByRole("article", { name: "Welcome to Buzz" }),
  ).toBeVisible();
  view.unmount();
  f.mount();
  expect(
    await screen.findByRole("article", { name: "Welcome to Buzz" }),
  ).toBeVisible();
  expect(f.send).toHaveBeenCalledTimes(1);
  act(() => f.choose(fizz));
  await screen.findByRole("textbox", { name: "Message Fizz" });
  expect(
    screen.queryByRole("article", { name: "Welcome to Buzz" }),
  ).not.toBeInTheDocument();
  act(() => f.choose(pollen));
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).not.toHaveTextContent("@Pollen");
  expect(
    screen.queryByRole("button", { name: /Remove mention/ }),
  ).not.toBeInTheDocument();
});

it("shows the local welcome only at known history start and keeps real history intact", async () => {
  const f = await fixture({ existing: true, withReply: true, hasOlder: true });
  rememberFirstAgent(f.scope, pollen);
  f.choose(pollen);
  f.mount();
  try {
    // Main fills a short viewport automatically. Hold that real session read
    // so the assertion observes pending history, not a race with its response.
    await waitFor(() => expect(f.olderStarted).toHaveBeenCalledOnce());
    expect(await screen.findByText("Are you there?")).toBeVisible();
    expect(
      screen.queryByRole("article", { name: "Welcome to Buzz" }),
    ).not.toBeInTheDocument();
    await act(async () => f.olderGate.resolve());
    expect(
      await screen.findByRole("article", { name: "Welcome to Buzz" }),
    ).toBeVisible();
    expect(screen.getByText("Are you there?")).toBeVisible();
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    f.olderGate.resolve();
  }
});

it("reuses an existing DM and its ordinary draft after leaving and reopening Bestie", async () => {
  const f = await fixture({ existing: true });
  writeView(f.scope, `draft:${pollenDM}`, "Existing DM draft");
  f.choose(pollen);
  const view = f.mount();
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).toHaveTextContent("Existing DM draft");
  expect(f.open).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("article", { name: "Welcome to Buzz" }),
  ).not.toBeInTheDocument();
  view.unmount();
  f.mount();
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).toHaveTextContent("Existing DM draft");
  expect(f.open).not.toHaveBeenCalled();
});

it("keeps the promoted verified DM usable through discovery failure until absence is confirmed", async () => {
  const f = await fixture({ existing: true });
  const agents = f.native.snapshot().agents;
  f.choose(pollen);
  writeView(f.scope, `draft:${pollenDM}`, "Keep the existing draft");
  const page: RegisteredPage = {
    id: "bestie",
    key: "buzz.bestie/bestie",
    pluginId: "buzz.bestie",
    revision: "bundled",
    title: "Bestie",
    component: () => null,
  };
  function Promotion() {
    return (
      <output aria-label="promoted DM">
        {useBestieConversation(f.session) ?? "none"}
      </output>
    );
  }
  render(
    <BestieNavigationProvider pages={[page]} relay={f.relay}>
      <Promotion />
      {f.element()}
    </BestieNavigationProvider>,
    { reactStrictMode: true },
  );
  const input = await screen.findByRole("textbox", { name: "Message Pollen" });
  expect(input).toHaveTextContent("Keep the existing draft");
  expect(screen.getByLabelText("promoted DM")).toHaveTextContent(pollenDM);
  act(() => {
    f.native.set({
      status: "error",
      agents: [],
      error: "Local agents unavailable",
    });
  });
  expect(f.session.agentChoices.snapshot()).toMatchObject({ complete: false });
  expect(
    f.session.agentChoices.snapshot().selectable.map((agent) => agent.pubkey),
  ).not.toContain(pollen);
  expect(await screen.findByRole("textbox", { name: "Message Bestie" })).toBe(
    input,
  );
  expect(input).toHaveTextContent("Keep the existing draft");
  expect(screen.getByLabelText("promoted DM")).toHaveTextContent(pollenDM);
  act(() => f.native.set({ status: "ready", agents }));
  expect(await screen.findByRole("textbox", { name: "Message Pollen" })).toBe(
    input,
  );
  act(() => f.native.set({ status: "ready", agents: [] }));
  expect(await screen.findByText("Bestie is no longer here")).toBeVisible();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(screen.getByLabelText("promoted DM")).toHaveTextContent("none");
  expect(f.open).not.toHaveBeenCalled();
});

// The "In DM" link on a thread tab opened from Activity, a notification or a
// permalink is a Messages visit. Messages omits the promoted DM, so the visit
// opens on Bestie's page with its thread, as Bestie's own thread links do.
// A link to the promoted DM from another page, as App's page switch shows it:
// Messages takes conversation visits and hands the promoted DM's to Bestie.
async function linkedVisit(
  visit: (ids: {
    rootId: string;
    replyId: string;
    linkId: string;
    stepId: string;
  }) => {
    messageId: string;
    threadRootId?: string;
  },
  hold: {
    placement?: "side" | "inline";
    holdHead?: boolean;
    holdThread?: boolean;
    olderRoot?: boolean;
    holdOlder?: boolean;
    withLink?: boolean;
    withActivity?: boolean;
  } = {},
) {
  if (!localStorage.getItem("buzz-thread-placement.v1"))
    setThreadPlacementPreference(hold.placement ?? "side");
  const f = await fixture({ existing: true, withReply: true, ...hold });
  f.choose(pollen);
  // Browser history outlives the previous test's host; start at Home.
  window.history.replaceState(null, "", "/");
  sessionStorage.clear();
  const { Context } = await import("@deepseek-ai/cordis");
  const ctx = new Context();
  const host = provideNavigation(ctx);
  disposals.push(() => void ctx.fiber.dispose());
  const page: RegisteredPage = {
    id: "bestie",
    key: "buzz.bestie/bestie",
    pluginId: "buzz.bestie",
    revision: "bundled",
    title: "Bestie",
    component: () => null,
  };
  const panels = {
    snapshot: () => empty,
    subscribe: () => () => {},
    resolve: () => undefined,
    handleOpenRequests: () => () => {},
  } as unknown as Panels;
  function Pages() {
    const { attempt, entry } = useSyncExternalStore(
      host.navigation.subscribe,
      host.navigation.snapshot,
    );
    const navigation = useMemo(
      () =>
        host.request(attempt, { valid: () => true, subscribe: () => () => {} })
          .request,
      [attempt],
    );
    // The shell's sidebar has already read the channel list.
    useChannelList(f.session.channels);
    const promoted = useBestieConversation(f.session);
    if (entry.target.kind === "conversation")
      return (
        <ToastProvider>
          <ChannelsPage
            relay={f.relay}
            panels={panels}
            navigation={navigation}
            navigator={host.navigation}
          />
        </ToastProvider>
      );
    if (entry.target.kind === "page" && entry.target.pluginId === "buzz.bestie")
      return f.element({ renderedNavigator: host.navigation, navigation });
    return <output aria-label="promoted DM">{promoted ?? "none"}</output>;
  }
  render(
    <BestieNavigationProvider pages={[page]} relay={f.relay}>
      <Pages />
    </BestieNavigationProvider>,
    { reactStrictMode: true },
  );
  await waitFor(() =>
    expect(screen.getByLabelText("promoted DM")).toHaveTextContent(pollenDM),
  );
  const scope = { viewer: f.viewer, communityOrigin: "https://test.example" };
  act(() => {
    void host.navigation.open({
      version: 1,
      kind: "conversation",
      scope,
      channelId: pollenDM,
      ...visit(f),
    });
  });
  return { f, host, scope, revealed: f.revealed };
}

/** Resolves after `count` animation frames queued from now. A reveal runs two
 * frames after its effect, so frames queued after a visit's render run after
 * any reveal that visit could have started. */
const frames = (count: number) =>
  new Promise<void>((resolve) => {
    const step = (left: number) =>
      left ? requestAnimationFrame(() => step(left - 1)) : resolve();
    step(count);
  });
/** The chat history's own element for a selector, never the thread's. */
const inChat = (selector: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(
    (element) => !element.closest('[aria-label="Thread"]'),
  );
/** The chat history's row for a message, in or out of view. */
const chatRow = (messageId: string) =>
  inChat(`[data-message-scroller] [data-message-id="${messageId}"]`);

/** Bestie's page target for a handed-off visit, at one of its routes. */
const bestieTarget = (
  h: Awaited<ReturnType<typeof linkedVisit>>,
  route?: Record<string, string>,
) => ({
  version: 1,
  kind: "page",
  pluginId: "buzz.bestie",
  pageId: "bestie",
  scope: h.scope,
  ...(route && {
    route: { version: 1, params: { channelId: pollenDM, ...route } },
  }),
});
function bestieVisit(
  h: Awaited<ReturnType<typeof linkedVisit>>,
  route: Record<string, string>,
) {
  expect(
    screen.getByRole("textbox", { name: "Message Pollen" }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "Channels" })).toBeNull();
  expect(h.host.navigation.snapshot().entry.target).toEqual(
    bestieTarget(h, route),
  );
}

it("opens a thread linked from another page in Bestie's page, at its root, not Messages", async () => {
  const h = await linkedVisit(({ rootId, replyId }) => ({
    messageId: replyId,
    threadRootId: rootId,
  }));
  const thread = await screen.findByLabelText("Thread");
  expect(
    await within(thread).findByText("Yep, here. What’s up?"),
  ).toBeVisible();
  // The chat history shows the thread's root beside it.
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  expect(h.revealed(h.f.rootId)).toHaveTextContent("Are you there?");
  bestieVisit(h, { messageId: h.f.replyId, threadRootId: h.f.rootId });
});

it("opens a message linked from another page at that message in Bestie's page", async () => {
  const h = await linkedVisit(({ rootId }) => ({ messageId: rootId }));
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  expect(h.revealed(h.f.rootId)).toHaveTextContent("Are you there?");
  expect(screen.queryByLabelText("Thread")).toBeNull();
  bestieVisit(h, { messageId: h.f.rootId });
});

it.each(["side", "inline"] as const)(
  "opens a reply linked without its thread %s in Bestie's page",
  async (placement) => {
    const h = await linkedVisit(({ replyId }) => ({ messageId: replyId }), {
      placement,
    });
    await waitFor(() => {
      const thread = screen.getByRole("complementary", { name: "Thread" });
      expect(within(thread).getByText("Yep, here. What’s up?")).toBeVisible();
      if (placement === "inline")
        expect(thread.closest('[role="dialog"]')).not.toBeNull();
    });
    bestieVisit(h, { messageId: h.f.replyId });
  },
);

// A link's thread hint is not trusted: the root marked in the chat history is
// the one the thread's reader verifies, so an unrelated hinted message is
// never revealed, and the reply's real thread opens.
it.each(["side", "inline"] as const)(
  "reveals a reply's verified root %s, not the unrelated message its link hinted",
  async (placement) => {
    const h = await linkedVisit(
      ({ replyId, linkId }) => ({ messageId: replyId, threadRootId: linkId }),
      { placement, withLink: true, holdThread: true },
    );
    const thread = await screen.findByLabelText("Thread");
    await waitFor(() => expect(chatRow(h.f.linkId)).toBeDefined());
    await act(() => frames(2));
    expect(h.revealed(h.f.linkId)).toBeUndefined();
    expect(h.revealed(h.f.rootId)).toBeUndefined();
    await act(async () => h.f.release.thread());
    expect(
      await within(thread).findByText("Yep, here. What’s up?"),
    ).toBeVisible();
    expect(within(thread).getByText("Are you there?")).toBeVisible();
    await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
    expect(h.revealed(h.f.rootId)).toHaveTextContent("Are you there?");
    expect(h.revealed(h.f.linkId)).toBeUndefined();
    bestieVisit(h, { messageId: h.f.replyId, threadRootId: h.f.linkId });
  },
);

// An open thread's earlier verification is no evidence for a new link into
// it: its tab takes the reply before its reader agrees, so the hinted root
// stays unmarked until the reply's own ancestry is verified.
it("never reveals an open hinted thread's root while a reply linked into it is looked up", async () => {
  const h = await linkedVisit(
    ({ linkId }) => ({ messageId: linkId, threadRootId: linkId }),
    { withLink: true, holdThread: true },
  );
  // The hinted thread is open and verified: its own visit revealed its root.
  expect(await screen.findByLabelText("Thread")).toBeVisible();
  await waitFor(() => expect(h.revealed(h.f.linkId)).toBeDefined());
  h.f.forgetReveals();
  act(() => {
    void h.host.navigation.open({
      version: 1,
      kind: "conversation",
      scope: h.scope,
      channelId: pollenDM,
      messageId: h.f.replyId,
      threadRootId: h.f.linkId,
    });
  });
  await waitFor(() =>
    bestieVisit(h, { messageId: h.f.replyId, threadRootId: h.f.linkId }),
  );
  // The hinted root is loaded, but the held reply is not yet verified under
  // any root: nothing is revealed.
  expect(chatRow(h.f.linkId)).toBeDefined();
  await act(() => frames(2));
  expect(h.revealed(h.f.linkId)).toBeUndefined();
  await act(async () => h.f.release.thread());
  // The reply's real thread opens in its own tab beside the hinted one, and
  // only its verified root is marked in the chat.
  const reply = await screen.findByText("Yep, here. What’s up?");
  expect(reply.closest('[aria-label="Thread"]')).not.toBeNull();
  await waitFor(() =>
    expect(
      within(screen.getByLabelText("Bestie panel tabs")).getByRole("tab", {
        selected: true,
      }),
    ).toHaveTextContent("Are you there?"),
  );
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  expect(h.revealed(h.f.rootId)).toHaveTextContent("Are you there?");
  expect(h.revealed(h.f.linkId)).toBeUndefined();
});

// A fresh link to the message a retained thread already shows retargets its
// reader without changing its root or message. The new visit still has its
// own record to verify, so its root is revealed once the reader confirms it.
it("reveals the root for a fresh link to the message its retained thread shows", async () => {
  const h = await linkedVisit(({ rootId, replyId }) => ({
    messageId: replyId,
    threadRootId: rootId,
  }));
  expect(await screen.findByLabelText("Thread")).toBeVisible();
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  // The plain Bestie destination keeps the thread tab, and its reader.
  const bestie = {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
    scope: h.scope,
  } as const;
  act(() => {
    void h.host.navigation.open(bestie);
  });
  await waitFor(() =>
    expect(h.host.navigation.snapshot().entry.target).toEqual(bestieTarget(h)),
  );
  expect(screen.getByLabelText("Thread")).toBeInTheDocument();
  h.f.forgetReveals();
  // A chat permalink to the reply opens this page's own address in place,
  // as openLink does, without remounting the page or its retained reader.
  const route = { messageId: h.f.replyId, threadRootId: h.f.rootId };
  act(() => {
    void h.host.navigation.open({
      ...bestie,
      route: { version: 1, params: { channelId: pollenDM, ...route } },
    });
  });
  await waitFor(() => bestieVisit(h, route));
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  expect(h.revealed(h.f.rootId)).toHaveTextContent("Are you there?");
  // The thread keeps focus, on the reply the link named; the root in the chat
  // is context, revealed without taking it.
  await waitFor(() =>
    expect(
      document.activeElement?.closest('[aria-label="Thread"]'),
    ).not.toBeNull(),
  );
  expect(document.activeElement).not.toBe(h.revealed(h.f.rootId));
});

// The linked reply keeps focus whichever reveal finishes last; the root in the
// chat history is context, shown without taking focus.
it("keeps focus in the thread when its root is revealed as the thread arrives", async () => {
  const h = await linkedVisit(
    ({ rootId, replyId }) => ({ messageId: replyId, threadRootId: rootId }),
    { holdThread: true },
  );
  const thread = await screen.findByLabelText("Thread");
  // The loaded history holds the root, but it is only a hint until the held
  // thread verifies it: nothing is revealed yet.
  await waitFor(() => expect(chatRow(h.f.rootId)).toBeDefined());
  await act(() => frames(2));
  expect(h.revealed(h.f.rootId)).toBeUndefined();
  await act(async () => h.f.release.thread());
  expect(
    await within(thread).findByText("Yep, here. What’s up?"),
  ).toBeVisible();
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  expect(document.activeElement).not.toBe(h.revealed(h.f.rootId));
  await waitFor(() => expect(inThreadPane()).toBe(true));
});

/** Whether focus is in the side pane that holds the thread. */
const inThreadPane = () =>
  !!document.activeElement?.closest('[aria-label="Bestie panel tabs"]');

it("keeps focus in the thread when its root is revealed last", async () => {
  const h = await linkedVisit(
    ({ rootId, replyId }) => ({ messageId: replyId, threadRootId: rootId }),
    { holdHead: true },
  );
  const thread = await screen.findByLabelText("Thread");
  expect(
    await within(thread).findByText("Yep, here. What’s up?"),
  ).toBeVisible();
  await waitFor(() => expect(inThreadPane()).toBe(true));
  await act(async () => h.f.release.head());
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  expect(inThreadPane()).toBe(true);
  expect(document.activeElement).not.toBe(h.revealed(h.f.rootId));
});

/** A thread link whose root is behind the loaded head: the chat shows the
 * head and reads the older page, held, while the thread opens. */
async function olderRootVisit() {
  const h = await linkedVisit(
    ({ rootId, replyId }) => ({ messageId: replyId, threadRootId: rootId }),
    { olderRoot: true, holdOlder: true },
  );
  const thread = await screen.findByLabelText("Thread");
  expect(
    await within(thread).findByText("Yep, here. What’s up?"),
  ).toBeVisible();
  expect(await screen.findByRole("link", { name: "Pollen" })).toBeVisible();
  expect(await screen.findByText("Loading older…")).toBeVisible();
  expect(chatRow(h.f.rootId)).toBeUndefined();
  return h;
}

it("reveals a thread's root found in older history beside the thread", async () => {
  const h = await olderRootVisit();
  await act(async () => h.f.release.older());
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  expect(h.revealed(h.f.rootId)).toHaveTextContent("Are you there?");
});

// Pulling the reader to the root seconds after they moved on would take them
// from where they scrolled, or stop the chat following new messages.
it.each([
  [
    "scrolled",
    () =>
      fireEvent.wheel(inChat("[data-message-scroller]") as HTMLElement, {
        deltaY: -40,
      }),
  ],
  [
    "sent",
    async () => {
      const composer = screen.getByRole("textbox", { name: "Message Pollen" });
      await userEvent.type(composer, "Still here");
      await userEvent.click(
        within(composer.closest("form") as HTMLElement).getByRole("button", {
          name: "Send message",
        }),
      );
      // The composer clears once the send is reported.
      await waitFor(() => expect(composer).not.toHaveTextContent("Still here"));
    },
  ],
])(
  "leaves the chat where the reader %s while a thread's older root was sought",
  async (_, interact) => {
    const h = await olderRootVisit();
    await interact();
    await act(async () => h.f.release.older());
    await waitFor(() => expect(chatRow(h.f.rootId)).toBeDefined());
    await act(() => frames(2));
    expect(h.revealed(h.f.rootId)).toBeUndefined();
  },
);

// A message visit's reveal is the visit itself: the chat shows a retired agent
// update only as the revealed message, so it must outlast the reader's gestures.
it("keeps a revealed retired agent update, and its focus, through the reader's first gesture", async () => {
  const h = await linkedVisit(({ stepId }) => ({ messageId: stepId }), {
    withActivity: true,
  });
  await waitFor(() => expect(h.revealed(h.f.stepId)).toBeDefined());
  const row = h.revealed(h.f.stepId) as HTMLElement;
  expect(row).toHaveTextContent("Checking the calendar…");
  await waitFor(() => expect(document.activeElement).toBe(row));
  fireEvent.wheel(inChat("[data-message-scroller]") as HTMLElement, {
    deltaY: -40,
  });
  await act(() => frames(2));
  expect(row).toBeInTheDocument();
  expect(document.activeElement).toBe(row);
});

it("returns to a reply's thread after leaving Bestie for another page", async () => {
  // In the main pane, the thread shows only while its visit selects it.
  localStorage.setItem("buzz-thread-placement.v1", "main");
  const h = await linkedVisit(({ replyId }) => ({ messageId: replyId }));
  const selected = () =>
    within(screen.getByLabelText("Bestie conversation tabs")).getByRole("tab", {
      selected: true,
    });
  expect(
    await within(await screen.findByLabelText("Thread")).findByText(
      "Yep, here. What’s up?",
    ),
  ).toBeVisible();
  expect(selected()).toHaveTextContent("Are you there?");
  act(() => {
    void h.host.navigation.open(homeTarget);
  });
  await waitFor(() => expect(screen.queryByLabelText("Thread")).toBeNull());
  act(() => h.host.navigation.back());
  // The remounted page reads how the visit resolved from the tab store.
  await waitFor(() => expect(selected()).toHaveTextContent("Are you there?"));
  expect(
    within(screen.getByLabelText("Thread")).getByText("Yep, here. What’s up?"),
  ).toBeVisible();
  expect(h.host.navigation.snapshot().entry.target).toEqual(
    bestieTarget(h, { messageId: h.f.replyId }),
  );
});

it("returns to a reply's thread after leaving Bestie before history answered", async () => {
  const h = await linkedVisit(({ replyId }) => ({ messageId: replyId }), {
    holdHead: true,
  });
  expect(await screen.findByText("Loading messages…")).toBeVisible();
  act(() => {
    void h.host.navigation.open(homeTarget);
  });
  expect(await screen.findByLabelText("promoted DM")).toBeInTheDocument();
  act(() => h.host.navigation.back());
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).toBeInTheDocument();
  // Back enters the visit once history says where the message is.
  await act(async () => h.f.release.head());
  expect(
    await within(await screen.findByLabelText("Thread")).findByText(
      "Yep, here. What’s up?",
    ),
  ).toBeVisible();
  expect(h.host.navigation.snapshot().entry.target).toEqual(
    bestieTarget(h, { messageId: h.f.replyId }),
  );
});

it("resolves message visits with no stored resolution on Back, without revealing them", async () => {
  // In the main pane, each visit's resolution shows in the selected tab.
  localStorage.setItem("buzz-thread-placement.v1", "main");
  const f = await threadHistoryFixture();
  const { navigator, rerender, bestie } = f;
  const selected = () =>
    within(screen.getByLabelText("Bestie conversation tabs")).getByRole("tab", {
      selected: true,
    });
  expect(await screen.findByText("Are you there?")).toBeVisible();
  const message = (messageId: string) =>
    ({
      ...bestie,
      route: { version: 1, params: { channelId: pollenDM, messageId } },
    }) as const;
  // Visits this page never presented, as after a reload: the tab store has
  // no record of how they resolved.
  void navigator.open(message(f.rootId));
  void navigator.open(message(f.replyId));
  void navigator.open(f.previous);
  act(() => navigator.back());
  rerender();
  expect(
    await within(await screen.findByLabelText("Thread")).findByText(
      "Yep, here. What’s up?",
    ),
  ).toBeVisible();
  expect(selected()).toHaveTextContent("Are you there?");
  act(() => navigator.back());
  rerender();
  expect(navigator.snapshot().entry.target).toEqual(message(f.rootId));
  await waitFor(() => expect(selected()).toHaveTextContent("Pollen"));
  await act(() => frames(2));
  expect(f.revealed(f.rootId)).toBeUndefined();
  expect(screen.queryByText("Loading messages…")).toBeNull();
});

it.each(["side", "inline"] as const)(
  "leaves the chat history in place for %s View thread and for Back and Forward",
  async (placement) => {
    setThreadPlacementPreference(placement);
    const f = await threadHistoryFixture();
    const { navigator, rerender } = f;
    const row = (await screen.findByText("Are you there?")).closest(
      "[data-message-id]",
    );
    expect(row).not.toBeNull();
    await userEvent.click(
      await screen.findByRole("button", { name: "View thread: 1 reply" }),
    );
    rerender();
    const thread = await screen.findByRole("complementary", { name: "Thread" });
    expect(
      await within(thread).findByText("Yep, here. What’s up?"),
    ).toBeVisible();
    if (placement === "inline")
      expect(thread.closest('[role="dialog"]')).not.toBeNull();
    await act(() => frames(2));
    expect(f.revealed(f.rootId)).toBeUndefined();
    expect(row).toBeInTheDocument();
    expect(screen.queryByText("Loading messages…")).toBeNull();
    act(() => navigator.back());
    rerender();
    expect(
      await screen.findByRole("textbox", { name: "Message Pollen" }),
    ).toBeVisible();
    act(() => navigator.forward());
    rerender();
    const restored = await screen.findByRole("complementary", {
      name: "Thread",
    });
    expect(
      await within(restored).findByText("Yep, here. What’s up?"),
    ).toBeVisible();
    await act(() => frames(2));
    expect(f.revealed(f.rootId)).toBeUndefined();
    expect(row).toBeInTheDocument();
    expect(screen.queryByText("Loading messages…")).toBeNull();
  },
);

it("leaves the chat history in place when View thread opens its shown thread again", async () => {
  setThreadPlacementPreference("side");
  const f = await threadHistoryFixture();
  const { navigator, rerender } = f;
  const viewThread = await screen.findByRole("button", {
    name: "View thread: 1 reply",
  });
  await userEvent.click(viewThread);
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();
  const visit = navigator.snapshot().entry.id;
  const attempt = navigator.snapshot().attempt.id;
  fireEvent.wheel(inChat("[data-message-scroller]") as HTMLElement, {
    deltaY: -40,
  });
  await userEvent.click(viewThread);
  rerender();
  // The same visit restarts under its id; it is still this page's own.
  expect(navigator.snapshot().entry.id).toBe(visit);
  expect(navigator.snapshot().attempt.id).not.toBe(attempt);
  await act(() => frames(2));
  expect(f.revealed(f.rootId)).toBeUndefined();
  expect(screen.queryByText("Loading messages…")).toBeNull();
});

it("keeps a message visit that showed the chat when its View thread tab closes", async () => {
  setThreadPlacementPreference("side");
  const f = await threadHistoryFixture();
  const { navigator, rerender, bestie } = f;
  const message = {
    ...bestie,
    route: {
      version: 1,
      params: { channelId: pollenDM, messageId: f.rootId },
    },
  } as const;
  void navigator.open(message);
  rerender();
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).toBeVisible();
  expect(screen.queryByLabelText("Thread")).toBeNull();
  await userEvent.click(
    await screen.findByRole("button", { name: "View thread: 1 reply" }),
  );
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Close Are you there? tab" }),
  );
  rerender();
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  // Close retires the thread's visit only; the message visit remains a stop.
  act(() => navigator.back());
  expect(navigator.snapshot().entry.target).toEqual(message);
});

it("retires a message visit that opened as its thread when that thread closes", async () => {
  // A message history no longer holds opens as its thread.
  const h = await linkedVisit(() => ({ messageId: "f".repeat(64) }));
  const pane = await screen.findByLabelText("Bestie panel tabs");
  await userEvent.click(
    within(pane).getByRole("button", { name: /^Close .* tab$/ }),
  );
  // Close retires the visit that showed this thread, whatever its address.
  await waitFor(() =>
    expect(h.host.navigation.snapshot().entry.target).toEqual(bestieTarget(h)),
  );
  act(() => h.host.navigation.back());
  await waitFor(() =>
    expect(h.host.navigation.snapshot().entry.target).toEqual(homeTarget),
  );
});

it("opens a chat link into this DM as its own visit, without a Messages stop", async () => {
  const f = await threadHistoryFixture({ withLink: true });
  const { navigator, rerender, bestie } = f;
  // The chat link renders under the DM's name.
  await userEvent.click(await screen.findByRole("link", { name: "Pollen" }));
  rerender();
  expect(navigator.snapshot().entry.target).toEqual({
    ...bestie,
    scope: { viewer: f.viewer, communityOrigin: "https://test.example" },
    route: {
      version: 1,
      params: { channelId: pollenDM, messageId: f.rootId },
    },
  });
  act(() => navigator.back());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
});

it("follows a bestie changed elsewhere without carrying the old DM draft or modifying the Solo draft", async () => {
  const f = await fixture();
  const user = userEvent.setup();
  writeView(f.scope, "solo:new-draft", "Untouched Solo notes");
  f.choose(pollen);
  f.mount();
  await user.type(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
    "Keep these notes",
  );
  expect(
    screen.queryByRole("button", { name: /Change.*bestie/i }),
  ).not.toBeInTheDocument();
  act(() => {
    f.choose(fizz);
  });
  expect(
    await screen.findByRole("textbox", { name: "Message Fizz" }),
  ).not.toHaveTextContent("Keep these notes");
  act(() => {
    f.choose(pollen);
  });
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).toHaveTextContent("Keep these notes");
  expect(readView(f.scope, "solo:new-draft", "")).toBe("Untouched Solo notes");
});

it("does not display a stale open after the selection changes, and aborts it on unmount", async () => {
  const f = await fixture({ hold: true });
  f.choose(pollen);
  const view = f.mount();
  await waitFor(() => expect(f.open).toHaveBeenCalled());
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  act(() => {
    f.choose(fizz);
  });
  await screen.findByRole("textbox", { name: "Message Fizz" });
  await act(async () => {
    f.gate.resolve();
  });
  expect(
    screen.queryByRole("textbox", { name: "Message Pollen" }),
  ).not.toBeInTheDocument();
  expect(
    f.open.mock.calls
      .filter(([keys]) => keys[0] === pollen)
      .every(([, signal]) => signal.aborted),
  ).toBe(true);
  view.unmount();
});

it("reports an open failure and retries through the same DM owner", async () => {
  const f = await fixture();
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  // StrictMode abandons its initial effect; both initial opens must fail.
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  f.choose(pollen);
  f.mount();
  await screen.findByText("DM temporarily unavailable");
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("textbox", { name: "Message Pollen" });
});

it("keeps a failed DM retry focused and announces another failure", async () => {
  const f = await fixture();
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  // StrictMode abandons its initial effect; both initial opens must fail.
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  let rejectRetry!: (reason: unknown) => void;
  f.open.mockImplementationOnce(
    () =>
      new Promise<string>((_resolve, reject) => {
        rejectRetry = reject;
      }),
  );
  f.choose(pollen);
  f.mount();
  await screen.findByText("DM temporarily unavailable");
  const retry = screen.getByRole("button", { name: "Try again" });
  await userEvent.click(retry);
  expect(retry).toHaveFocus();
  await waitFor(() => expect(retry).toHaveAttribute("aria-busy", "true"));
  await act(async () => rejectRetry(new Error("DM still unavailable")));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "DM still unavailable",
  );
  expect(screen.getByRole("button", { name: "Try again" })).toBe(retry);
  expect(retry).toHaveFocus();
});

async function threadHistoryFixture({
  resolves = false,
  withLink = false,
} = {}) {
  const f = await fixture({ existing: true, withReply: true, withLink });
  f.choose(pollen);
  const previous = {
    version: 1,
    kind: "page",
    pluginId: "buzz.channels",
    pageId: "channels",
  } as const;
  const bestie = {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
  } as const;
  const controller = createNavigationController(createMemoryHistory(previous));
  disposals.push(controller.dispose);
  const navigator = controller.navigation;
  void navigator.open(bestie);
  const pageNavigation = (): PageNavigation => {
    const { entry, attempt } = navigator.snapshot();
    const request: PageNavigation = {
      entryId: entry.id,
      openingId: entry.id,
      target: entry.target,
      signal: attempt.signal,
      ...(attempt.focus ? { focus: attempt.focus } : {}),
      ...(attempt.traversal ? { traversal: true } : {}),
      position: () => undefined,
      savePosition() {},
      passThrough: () => () => {},
      forSession: () => request,
      // A page that hasn't settled its visit can still resolve it in place.
      resolve: (target) => resolves && controller.resolve(attempt, target),
      complete: () => true,
    };
    return request;
  };
  const view = render(
    f.element({ renderedNavigator: navigator, navigation: pageNavigation() }),
    { reactStrictMode: true },
  );
  const rerender = () =>
    view.rerender(
      f.element({ renderedNavigator: navigator, navigation: pageNavigation() }),
    );

  return { ...f, navigator, bestie, previous, rerender, view, pageNavigation };
}

it("restores Bestie threads with Back and Forward and retires every explicitly closed visit", async () => {
  setThreadPlacementPreference("side");
  const f = await threadHistoryFixture();
  const { navigator, rerender, bestie } = f;
  await userEvent.click(
    await screen.findByRole("button", { name: "View thread: 1 reply" }),
  );
  const threadTarget = navigator.snapshot().entry.target;
  expect(
    threadTarget.kind === "page"
      ? bestieRoute(threadTarget.route?.params)
      : undefined,
  ).toEqual({
    channelId: pollenDM,
    messageId: f.rootId,
    threadRootId: f.rootId,
  });
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();

  act(() => navigator.back());
  rerender();
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).toBeVisible();
  act(() => navigator.forward());
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();

  const other = {
    version: 1,
    kind: "page",
    pluginId: "buzz.agents",
    pageId: "agents",
  } as const;
  void navigator.open(other);
  rerender();
  void navigator.open(bestie);
  rerender();
  void navigator.open(threadTarget);
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();

  await userEvent.click(
    screen.getByRole("button", { name: "Close Are you there? tab" }),
  );
  rerender();
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  act(() => navigator.back());
  expect(navigator.snapshot().entry.target).toEqual(other);
  act(() => navigator.back());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  act(() => navigator.forward());
  expect(navigator.snapshot().entry.target).toEqual(other);
  act(() => navigator.forward());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
});

it("reads a Bestie thread's original address inline after the page settled its visit", async () => {
  setThreadPlacementPreference("inline");
  const f = await threadHistoryFixture();
  const { navigator, rerender, bestie } = f;
  const target = bestieThreadTarget(bestie, {
    channelId: pollenDM,
    messageId: f.replyId,
    threadRootId: f.rootId,
  });
  act(() => void navigator.open(target));
  rerender();
  const thread = await screen.findByLabelText("Thread");
  expect(
    await within(thread).findByText("Yep, here. What’s up?"),
  ).toBeVisible();
  expect(thread.closest('[role="dialog"]')).not.toBeNull();
  expect(navigator.snapshot().entry.target).toEqual(target);
  expect(
    screen.queryByRole("tab", { name: "Are you there?" }),
  ).not.toBeInTheDocument();
});

it("brings the conversation forward for an original thread address presented inline", async () => {
  setThreadPlacementPreference("main");
  const f = await threadHistoryFixture({ resolves: true, withLink: true });
  const { navigator, rerender, bestie } = f;
  await userEvent.click(
    await screen.findByRole("button", { name: "View thread: 1 reply" }),
  );
  rerender();
  const conversation = () =>
    document.querySelector('[role="tab"][data-tab-value="conversation"]');
  await waitFor(() =>
    expect(conversation()).toHaveAttribute("aria-selected", "false"),
  );
  setThreadPlacementPreference("inline");
  // Another thread, not the retained main-pane tab, opens over the chat.
  const target = bestieThreadTarget(bestie, {
    channelId: pollenDM,
    messageId: f.linkId,
    threadRootId: f.linkId,
  });
  act(() => void navigator.open(target));
  rerender();
  await waitFor(() =>
    expect(conversation()).toHaveAttribute("aria-selected", "true"),
  );
  const dialog = await screen.findByRole("dialog", { name: "Thread" });
  expect(await within(dialog).findByLabelText("Thread")).toBeVisible();
  expect(
    await within(dialog).findByRole("textbox", { name: "Reply to thread" }),
  ).toBeVisible();
  expect(navigator.snapshot().entry.target).toEqual(target);
});

it("yields an inline reply's verified thread to its existing side tab", async () => {
  const h = await linkedVisit(
    ({ rootId }) => ({ messageId: rootId, threadRootId: rootId }),
    { withLink: true },
  );
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  setThreadPlacementPreference("inline");
  h.f.forgetReveals();
  act(() => {
    void h.host.navigation.open({
      version: 1,
      kind: "conversation",
      scope: h.scope,
      channelId: pollenDM,
      messageId: h.f.replyId,
      threadRootId: h.f.linkId,
    });
  });
  await waitFor(() =>
    bestieVisit(h, { messageId: h.f.replyId, threadRootId: h.f.rootId }),
  );
  const tabs = screen.getByLabelText("Bestie panel tabs");
  expect(within(tabs).getAllByRole("tab")).toHaveLength(1);
  expect(within(tabs).getByRole("tab", { selected: true })).toHaveTextContent(
    "Are you there?",
  );
  const thread = screen.getByRole("complementary", { name: "Thread" });
  expect(within(thread).getByText("Yep, here. What’s up?")).toBeVisible();
  expect(screen.queryByRole("dialog", { name: "Thread" })).toBeNull();
  expect(h.revealed(h.f.linkId)).toBeUndefined();
});

it("keeps a verified inline visit when closing the thread its link only hinted", async () => {
  const h = await linkedVisit(
    ({ replyId, linkId }) => ({ messageId: replyId, threadRootId: linkId }),
    { placement: "inline", withLink: true },
  );
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  const replyVisit = h.host.navigation.snapshot().entry.target;
  act(() => {
    void h.host.navigation.open({
      version: 1,
      kind: "conversation",
      scope: h.scope,
      channelId: pollenDM,
      messageId: h.f.linkId,
      threadRootId: h.f.linkId,
    });
  });
  await waitFor(() =>
    bestieVisit(h, { messageId: h.f.linkId, threadRootId: h.f.linkId }),
  );
  await waitFor(() => expect(h.revealed(h.f.linkId)).toBeDefined());
  const dialog = screen.getByRole("dialog", { name: "Thread" });
  expect(within(dialog).queryByText("Yep, here. What’s up?")).toBeNull();
  await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  await waitFor(() =>
    expect(h.host.navigation.snapshot().entry.target).toEqual(bestieTarget(h)),
  );
  act(() => h.host.navigation.back());
  await waitFor(() =>
    expect(h.host.navigation.snapshot().entry.target).toEqual(replyVisit),
  );
  const restored = await screen.findByRole("dialog", { name: "Thread" });
  expect(
    await within(restored).findByText("Yep, here. What’s up?"),
  ).toBeVisible();
  expect(within(restored).getByText("Are you there?")).toBeVisible();
});

it("moves a linked inline reply to the side with its message and verified root", async () => {
  const h = await linkedVisit(
    ({ replyId, linkId }) => ({ messageId: replyId, threadRootId: linkId }),
    { placement: "inline", withLink: true },
  );
  await waitFor(() => {
    const dialog = screen.getByRole("dialog", { name: "Thread" });
    expect(within(dialog).getByText("Yep, here. What’s up?")).toBeVisible();
  });
  await waitFor(() => expect(h.revealed(h.f.rootId)).toBeDefined());
  const dialog = screen.getByRole("dialog", { name: "Thread" });
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Move to side panel" }),
  );
  await waitFor(() =>
    bestieVisit(h, { messageId: h.f.replyId, threadRootId: h.f.rootId }),
  );
  const tabs = await screen.findByLabelText("Bestie panel tabs");
  expect(within(tabs).getByRole("tab", { selected: true })).toHaveTextContent(
    "Are you there?",
  );
  const thread = await screen.findByRole("complementary", { name: "Thread" });
  expect(
    await within(thread).findByText("Yep, here. What’s up?"),
  ).toBeVisible();
  expect(within(thread).getByText("Are you there?")).toBeVisible();
  expect(screen.queryByRole("dialog", { name: "Thread" })).toBeNull();
  expect(h.revealed(h.f.linkId)).toBeUndefined();
});

it.each(["side", "inline"] as const)(
  "does not reveal a %s linked root after reader intent before proof",
  async (placement) => {
    const h = await linkedVisit(
      ({ rootId, replyId }) => ({ messageId: replyId, threadRootId: rootId }),
      { placement, holdThread: true },
    );
    await screen.findByLabelText("Thread");
    await waitFor(() => expect(chatRow(h.f.rootId)).toBeDefined());
    fireEvent.wheel(inChat("[data-message-scroller]") as HTMLElement, {
      deltaY: -40,
    });
    await act(async () => h.f.release.thread());
    await waitFor(() =>
      expect(
        within(screen.getByRole("complementary", { name: "Thread" })).getByText(
          "Yep, here. What’s up?",
        ),
      ).toBeVisible(),
    );
    await act(() => frames(2));
    expect(h.revealed(h.f.rootId)).toBeUndefined();
  },
);

it("retires an old Bestie's thread visits instead of reading them in the replacement DM", async () => {
  setThreadPlacementPreference("side");
  const f = await threadHistoryFixture();
  const { navigator, rerender, bestie, previous } = f;
  await userEvent.click(
    await screen.findByRole("button", { name: "View thread: 1 reply" }),
  );
  const threadTarget = navigator.snapshot().entry.target;
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();
  // Repeated visits to A's thread must all retire, not only the current one.
  act(() => void navigator.open(bestie));
  rerender();
  act(() => void navigator.open(threadTarget));
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();
  const agents = {
    version: 1,
    kind: "page",
    pluginId: "buzz.agents",
    pageId: "agents",
  } as const;
  act(() => void navigator.open(agents));
  // The page is not mounted while the owner changes Bestie in Agents.
  f.view.unmount();
  const readThread = vi.spyOn(f.session, "thread");
  act(() => f.choose(fizz));
  act(() => navigator.back());
  const restored = render(
    f.element({
      renderedNavigator: navigator,
      navigation: f.pageNavigation(),
    }),
    { reactStrictMode: true },
  );
  expect(
    await screen.findByRole("textbox", { name: "Message Fizz" }),
  ).toBeVisible();
  await waitFor(() =>
    expect(navigator.snapshot().entry.target).toEqual(bestie),
  );
  expect(screen.queryByLabelText("Thread")).not.toBeInTheDocument();
  expect(readThread).not.toHaveBeenCalled();
  restored.unmount();
  act(() => navigator.back());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  act(() => navigator.back());
  expect(navigator.snapshot().entry.target).toEqual(previous);
  act(() => navigator.forward());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  act(() => navigator.forward());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  act(() => navigator.forward());
  expect(navigator.snapshot().entry.target).toEqual(agents);
});

it("never renders a DM whose signed membership does not match the chosen agent", async () => {
  const f = await fixture({ badRoster: true });
  f.choose(pollen);
  f.mount();
  await screen.findByText(
    "The conversation’s participants could not be confirmed. Try again.",
  );
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
});

it("keeps the saved Bestie visible through reconnect and offers connection recovery", async () => {
  const f = await fixture({ existing: true });
  f.choose(pollen);
  f.mount();
  await screen.findByRole("textbox", { name: "Message Pollen" });
  act(() => f.updateRelay({ status: "connecting" }));
  expect(screen.getByRole("heading", { name: "Pollen" })).toBeVisible();
  expect(screen.getByText("Connecting…")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Set up Bestie" }),
  ).not.toBeInTheDocument();
  act(() =>
    f.updateRelay({ status: "error", error: "Community temporarily offline" }),
  );
  expect(screen.getByText("Community temporarily offline")).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Retry connection" }),
  );
  expect(f.retryConnection).toHaveBeenCalledOnce();
});

it("recovers a saved agent missing from a partial inventory through refresh", async () => {
  const f = await fixture({ localFailed: true });
  f.choose(pollen);
  f.mount();
  expect(await screen.findByText("Local agents unavailable")).toBeVisible();
  expect(f.session.agentChoices.snapshot()).toMatchObject({
    status: "ready",
    complete: false,
    error: "Local agents unavailable",
  });
  expect(f.open).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("textbox", { name: "Message Pollen" });
  expect(f.session.agentChoices.snapshot()).toMatchObject({
    status: "ready",
    complete: true,
  });
  expect(f.session.agentChoices.snapshot()).not.toHaveProperty("error");
});

it("replaces a missing saved Bestie from the chooser in place", async () => {
  const f = await fixture();
  f.choose(pollen);
  f.makePollenIneligible();
  f.mount();
  expect(
    await screen.findByRole("heading", { name: "Pollen is no longer here" }),
  ).toBeVisible();
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("combobox", {
      name: "Choose an eligible agent or create a new one:",
    }),
  );
  await user.click(await screen.findByRole("option", { name: /^Fizz / }));
  expect(
    await screen.findByRole("textbox", { name: "Message Fizz" }),
  ).toBeVisible();
  expect(f.open).toHaveBeenCalledWith(
    [fizz],
    expect.any(AbortSignal),
    undefined,
  );
});

it("does not use a known-archived identity's DM during partial discovery", async () => {
  const f = await fixture({
    existing: true,
    localFailed: true,
    archived: true,
  });
  await f.session.archives.refresh();
  expect(f.session.agentChoices.snapshot().archives.archived).toContain(pollen);
  // Keep both source reads settled and failed while archive evidence stays ready.
  f.native.onRefresh(() => {});
  f.choose(pollen);
  f.mount();
  await waitFor(() =>
    expect(screen.getByText("Local agents unavailable")).toBeVisible(),
  );
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(f.open).not.toHaveBeenCalled();
});

it("rechecks eligibility before retrying a failed DM open", async () => {
  const f = await fixture();
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  f.choose(pollen);
  f.mount();
  await screen.findByText("DM temporarily unavailable");
  const attempts = f.open.mock.calls.length;
  f.makePollenIneligible();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(
    await screen.findByText(
      "This agent is no longer available in this community.",
    ),
  ).toBeVisible();
  expect(f.open).toHaveBeenCalledTimes(attempts);
});

// Mounted without a page visit, which an inline thread needs: the thread
// opens as a tab under the default inline placement too.
it("keeps the welcome, DM and draft mounted beside a thread and retains the reply draft while collapsing its pane", async () => {
  const f = await fixture({ existing: true, withReply: true });
  rememberFirstAgent(f.scope, pollen);
  f.choose(pollen);
  f.mount();
  const user = userEvent.setup();
  const composer = await screen.findByRole("textbox", {
    name: "Message Pollen",
  });
  const welcome = await screen.findByRole("article", {
    name: "Welcome to Buzz",
  });
  await user.type(composer, "Main draft");
  await user.click(
    await screen.findByRole("button", { name: "View thread: 1 reply" }),
  );
  expect(await screen.findByLabelText("Thread")).toBeVisible();
  expect(screen.getByRole("article", { name: "Welcome to Buzz" })).toBe(
    welcome,
  );
  expect(screen.getByRole("textbox", { name: "Message Pollen" })).toBe(
    composer,
  );
  expect(composer).toHaveTextContent("Main draft");
  const reply = screen.getByRole("textbox", { name: "Reply to thread" });
  await user.type(reply, "Reply draft");
  await user.click(screen.getByRole("button", { name: "Toggle tab pane" }));
  expect(composer).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Toggle tab pane" }));
  expect(await screen.findByRole("textbox", { name: "Reply to thread" })).toBe(
    reply,
  );
  expect(reply).toHaveTextContent("Reply draft");
  await user.click(
    screen.getByRole("button", { name: "Close Are you there? tab" }),
  );
  expect(composer).toHaveTextContent("Main draft");
  expect(screen.queryByLabelText("Thread")).not.toBeInTheDocument();
  expect(screen.getByRole("article", { name: "Welcome to Buzz" })).toBe(
    welcome,
  );
  expect(f.send).not.toHaveBeenCalled();
});

it.each(["side", "bottom", "tab"] as const)(
  "offers DM plugin controls and opens their %s content in Bestie",
  async (placement) => {
    const f = await fixture({ existing: true });
    f.choose(pollen);
    const user = userEvent.setup();
    f.setPanels([
      {
        id: "test",
        key: "test/control",
        pluginId: "test",
        revision: "1",
        title: "Call control",
        matches: (target) => target === "test:call",
        channelPlacement: placement,
        channelLauncher: ({ context, toggle, available }) => (
          <button
            type="button"
            onClick={() => {
              if (available()) toggle("test:call");
            }}
          >
            Call {context.channelId}
          </button>
        ),
        component: ({ close }) => (
          <button type="button" onClick={close}>
            Close call content
          </button>
        ),
      } satisfies RegisteredPanel,
    ]);
    f.mount();
    await user.click(
      await screen.findByRole("button", { name: `Call ${pollenDM}` }),
    );
    expect(
      await screen.findByRole("button", { name: "Close call content" }),
    ).toBeVisible();
    expect(
      screen.getByRole("textbox", { name: "Message Pollen" }),
    ).toBeInTheDocument();
    await act(async () => f.setPanels([]));
    expect(
      screen.queryByRole("button", { name: `Call ${pollenDM}` }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Close call content" }),
    ).toBeNull();
  },
);

it("offers the shared DM actions and channel details in Bestie", async () => {
  const f = await fixture({ existing: true });
  f.choose(pollen);
  const user = userEvent.setup();
  f.mount();
  await user.click(
    await screen.findByRole("button", { name: "Channel actions" }),
  );
  await user.click(
    await screen.findByRole("menuitem", { name: "View channel details" }),
  );
  expect(
    await screen.findByRole("tab", { name: "Channel settings" }),
  ).toBeVisible();
  expect(
    screen.getByRole("textbox", { name: "Message Pollen" }),
  ).toBeInTheDocument();
});

it.each([
  "legacy roster",
  "joined without peers",
  "denied with retained peers",
])(
  "opens eligible Bestie menu panels using viewer authority: %s",
  async (membership) => {
    const f = await fixture({ existing: true });
    f.choose(pollen);
    const user = userEvent.setup();
    f.setPanels([
      {
        id: "canvas",
        key: "test/canvas",
        pluginId: "test",
        revision: "1",
        title: "Canvas",
        matches: () => false,
        channelMenu: {
          label: "View canvas",
          eligible: (channel) => channel.id === pollenDM,
        },
        component: ({ channelContext }) => (
          <p>Canvas for {channelContext?.channelId}</p>
        ),
      } satisfies RegisteredPanel,
    ]);
    f.mount();
    await user.click(
      await screen.findByRole("button", { name: "Channel actions" }),
    );
    const action = await screen.findByRole("menuitem", { name: "View canvas" });
    // Change only the authoritative read at click time. The rendered menu is
    // already open, so denial must be rechecked by the Bestie handler itself.
    const list = f.session.channels.list();
    const current = list.channels.find((channel) => channel.id === pollenDM);
    if (!current) throw new Error("Fixture needs the selected DM");
    if (membership !== "legacy roster") {
      const { members: _peers, ...withoutPeers } = current;
      const updated =
        membership === "joined without peers"
          ? {
              ...withoutPeers,
              viewerMembership: { pubkey: f.viewer, joined: true },
            }
          : {
              ...current,
              viewerMembership: { pubkey: f.viewer, joined: false },
            };
      f.setChannelList({
        ...list,
        channels: list.channels.map((channel) =>
          channel.id === pollenDM ? updated : channel,
        ),
      });
    }
    await user.click(action);
    if (membership === "denied with retained peers") {
      expect(screen.queryByText(`Canvas for ${pollenDM}`)).toBeNull();
    } else {
      expect(await screen.findByText(`Canvas for ${pollenDM}`)).toBeVisible();
    }
    expect(
      screen.getByRole("textbox", { name: "Message Pollen" }),
    ).toBeInTheDocument();
  },
);

it("opens the DM an addition lands in, when Bestie's Members starts or finds another", async () => {
  const f = await fixture();
  f.choose(pollen);
  const user = userEvent.setup();
  f.mount();
  await screen.findByRole("textbox", { name: "Message Pollen" });
  await user.click(screen.getByRole("button", { name: "Channel actions" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "View channel details" }),
  );
  await user.click(await screen.findByRole("button", { name: "View members" }));
  await waitFor(() => expect(membersDialog.onOpenMessage).toBeDefined());
  let opened: boolean | undefined;
  act(() => {
    opened = membersDialog.onOpenMessage?.(
      `buzz://channel/${encodeURIComponent(fizzDM)}`,
    );
  });
  expect(opened).toBe(true);
  await waitFor(() =>
    expect(f.navigator.snapshot().entry.target).toMatchObject({
      kind: "conversation",
      channelId: fizzDM,
    }),
  );
});
