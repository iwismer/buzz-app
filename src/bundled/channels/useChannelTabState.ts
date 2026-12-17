import type { Navigation } from "../../features/navigation/controller";
import { retainTabVisits } from "../../features/messages/tab-visit-lifetime";
import { threadTabPane } from "../../features/messages/thread-preferences";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { RelaySession } from "../../features/relay/session";
import { readView, writeView } from "../../shared/view-state";
import type { PanelOpening } from "../../features/panels/service";
import type { ChannelDrawerOpening } from "./useChannelPanels";
import {
  profileActivityViewKey,
  profileHistoryActive,
  profileHistoryBase,
  profilePanelKey,
} from "../../features/profiles/target";

export type ConversationTab =
  | {
      id: string;
      kind: "conversation";
      channelId: string;
      /** The message the tab opens at, revealed once per `revealRequest`. */
      messageId?: string | undefined;
      revealRequest?: number | undefined;
      /** False: seeing messages here marks none read; the opener decides. */
      markRead?: false | undefined;
      /** Each new value focuses the composer. */
      focusRequest?: number | undefined;
    }
  | {
      id: string;
      kind: "thread";
      channelId: string;
      messageId: string;
      replyRequest?: number | undefined;
      /** Each new value focuses the reply box, keeping its target. */
      focusRequest?: number | undefined;
      /** Each new value reveals `messageId` again; set only by openings at it. */
      revealRequest?: number | undefined;
      /** Counts the tab's reveals and never resets, so each one is new. */
      revealSequence?: number | undefined;
      /** Transient visual cue when an opening reuses this tab. */
      attentionRequest?: number | undefined;
      /** Each opening that names a read time asks for its divider anew. */
      unreadRequest?: { readThrough: number } | undefined;
      /** Threads live in the side pane unless moved or opened into main. */
      pane?: TabPane | undefined;
      /** The reader's verified root, which may differ from a link's hint. */
      rootId?: string | undefined;
      /** A name given to the tab, shown instead of its root's text. */
      name?: string | undefined;
    };
export type TabPane = "main" | "side";
export const tabPane = (tab: ConversationTab): TabPane =>
  tab.kind === "thread" && tab.pane === "main" ? "main" : "side";
type VisitSelection = {
  selected: string;
  mainSelected?: string | undefined;
  paneOpen: boolean;
};
/** An addressed thread visit. `rootId` is the link's hint until `verified`:
 * a reader confirmed it as `messageId`'s root. */
type RoutedVisit = {
  channelId: string;
  messageId: string;
  rootId: string;
  verified?: boolean | undefined;
};
type State = {
  entries: PanelOpening[];
  /** Panel tabs moved to the main pane, by tab id; the rest are in the side. */
  mainEntries?: string[] | undefined;
  tabs: ConversationTab[];
  selected: string;
  /** Selected main-pane tab; undefined is the channel conversation. */
  mainSelected?: string | undefined;
  /** Addressed thread visits, separate from the bounded layout snapshots. */
  routedVisits?: Record<string, RoutedVisit> | undefined;
  /** The last history visit applied, so remounting never reapplies it. */
  visit?: string | undefined;
  /** Selection each recent visit had when it was left. */
  visits?: Record<string, VisitSelection> | undefined;
  /** Content visits remain identifiable after old layout snapshots are evicted. */
  detailVisits?:
    | Record<string, { channelId: string; target: string }>
    | undefined;
  /** The current visit's selection was already captured as it was left. */
  left?: boolean;
  paneOpen: boolean;
  thread: { channelId: string; messageId: string } | undefined;
  settings:
    | { id: string; channelId: string | undefined; focusRequest?: string }
    | undefined;
  /** A launcher's side panel shows in the pane; the page owns that panel. */
  sidePanel?: boolean;
  /** The launcher side panel left open here, shown again on return until closed. */
  sideDrawer?: ChannelDrawerOpening | undefined;
};
// Apply one history visit once. Leaving a visit remembers its selection, so
// Back/Forward restore which tabs were selected and never close any.
const snapshotOf = (state: State): VisitSelection => ({
  selected: state.selected,
  mainSelected: state.mainSelected,
  // An empty pane is not visible, even if its preferred open flag is true.
  // Restoring it after a new thread arrived must not reveal that later thread.
  paneOpen:
    state.paneOpen &&
    !!(
      state.tabs.some((tab) => tabPane(tab) === "side") ||
      sideEntries(state).length ||
      state.settings ||
      state.thread ||
      state.sideDrawer
    ),
});
const remember = (state: State) => {
  if (!state.visit) return state.visits;
  const visits = { ...state.visits, [state.visit]: snapshotOf(state) };
  const keys = Object.keys(visits);
  for (const key of keys.slice(0, Math.max(0, keys.length - 50)))
    delete visits[key];
  return visits;
};

const empty: State = {
  entries: [],
  tabs: [],
  selected: "thread",
  paneOpen: true,
  thread: undefined,
  settings: undefined,
};
/** Specialized readers opt into native profile history without changing catch-all panels. */
export const profileContentPanel = (entry: PanelOpening) =>
  entry.panel.key === "buzz.profiles/profile" ||
  ((
    entry.panel.component as typeof entry.panel.component & {
      profileHistory?: boolean;
    }
  )?.profileHistory === true &&
    !!(profilePanelKey(entry.target) ?? profileActivityViewKey(entry.target)));

/** A version inspector changes the address within one profile, not its tab. */
export const panelContentTarget = (entry: PanelOpening) =>
  profileContentPanel(entry) &&
  profileHistoryActive(entry.target) &&
  profilePanelKey(entry.target)
    ? (entry.target.split("#")[0] as string)
    : entry.target;
export const panelTabId = (entry: PanelOpening) =>
  `${entry.panel.key}:${panelContentTarget(entry)}`;
/** Which pane a panel tab is in, given its state's main-pane ids. */
export const entryPane = (
  mainEntries: readonly string[] | undefined,
  entry: PanelOpening,
): TabPane => (mainEntries?.includes(panelTabId(entry)) ? "main" : "side");
const sideEntries = (state: State) =>
  state.entries.filter(
    (entry) => entryPane(state.mainEntries, entry) === "side",
  );
// A side pane with nothing in it stays closed when a tab lands there unasked;
// its toggle offers the new tab.
const sideEmpty = (state: State) =>
  !state.sidePanel &&
  !state.sideDrawer &&
  !state.settings &&
  !sideEntries(state).length &&
  !state.tabs.some((tab) => tabPane(tab) === "side");
/** What the person has chosen to see in a channel's panes. */
export type TabSelection = Readonly<{
  side: string;
  /** The side tab shown, which may stand in for a selection that is gone. */
  sideShown: string;
  main: string | undefined;
  /** Whether the side pane shows anything: open, and with something in it. */
  paneShown: boolean;
  sidePanel: boolean;
  sideDrawer: ChannelDrawerOpening | undefined;
}>;
const selectionOf = (state: State): TabSelection => ({
  side: state.selected,
  sideShown: sideSelection(state) || state.selected,
  main: state.mainSelected,
  paneShown: state.paneOpen && !sideEmpty(state),
  sidePanel: !!state.sidePanel,
  sideDrawer: state.sideDrawer,
});
/** Whether the person chose something else to see since `from`: another
 * tab, the side pane shown or hidden, or a side launcher. A selection that
 * settles on the tab already shown in its place, as when a tab opens into a
 * pane whose selection was gone, is no choice. */
export const choseSince = (from: TabSelection, now: TabSelection) =>
  (now.side !== from.side && now.side !== from.sideShown) ||
  now.main !== from.main ||
  now.paneShown !== from.paneShown ||
  now.sidePanel !== from.sidePanel ||
  now.sideDrawer !== from.sideDrawer;
export const selectedTabId = (selected: string, ids: readonly string[]) =>
  ids.includes(selected) ? selected : (ids[0] ?? "");
const sideSelection = (state: State) =>
  selectedTabId(state.selected, [
    ...(state.settings ? ["settings"] : []),
    ...state.tabs.filter((tab) => tabPane(tab) === "side").map((tab) => tab.id),
    ...sideEntries(state).map(panelTabId),
  ]);

/** A channel's open tab for a thread: by its verified root, or until then by
 * the id it was opened with. */
export const threadTab = (
  tabs: readonly ConversationTab[],
  channelId: string,
  rootId: string,
) =>
  tabs.find(
    (tab) =>
      tab.kind === "thread" &&
      tab.channelId === channelId &&
      (tab.rootId
        ? tab.rootId === rootId
        : tab.id === `thread:${channelId}:${rootId}`),
  );

/** Reply asks for the composer; select keeps the tab's requests; reveal asks
 * the reader to show `messageId` again. */
export type ThreadIntent = "reply" | "select" | "reveal" | "focus";

/** Opening a thread selects its existing tab or adds one in `pane`. */
function withThread(
  state: State,
  channelId: string,
  messageId: string,
  rootId: string,
  intent: ThreadIntent | undefined,
  pane: TabPane,
  attention = false,
  relocate = false,
  unreadSince?: number,
): State {
  // A bare message address knows no root yet. Reuse the reader already
  // selected at that message instead of opening a provisional duplicate that
  // later merges over it (and takes focus back from the revealed reply).
  // This chooses only a host: the new visit still needs its own reader proof.
  // Explicit root hints keep their normal lookup and wrong-root diversion.
  const existing =
    threadTab(state.tabs, channelId, rootId) ??
    (rootId === messageId
      ? state.tabs.find(
          (tab) =>
            tab.kind === "thread" &&
            tab.channelId === channelId &&
            tab.messageId === messageId,
        )
      : undefined);
  const baseId = `thread:${channelId}:${rootId}`;
  const id =
    existing?.id ??
    (state.tabs.some((tab) => tab.id === baseId)
      ? `${baseId}:${crypto.randomUUID()}`
      : baseId);
  const prior = existing?.kind === "thread" ? existing : undefined;
  const revealSequence =
    intent === "reveal"
      ? Math.max(prior?.revealSequence ?? 0, prior?.revealRequest ?? 0) + 1
      : prior?.revealSequence;
  const next: ConversationTab = {
    id,
    kind: "thread",
    channelId,
    messageId,
    attentionRequest:
      prior && attention
        ? (prior.attentionRequest ?? 0) + 1
        : prior?.attentionRequest,
    replyRequest:
      intent === "reply"
        ? (prior?.replyRequest ?? 0) + 1
        : intent === "select" || intent === "reveal" || intent === "focus"
          ? prior?.replyRequest
          : undefined,
    // Ordinary user openings resume typing too. Passive restoration and tabs
    // opened by an agent do not claim focus.
    focusRequest:
      intent === "focus" || (attention && intent === undefined)
        ? (prior?.focusRequest ?? 0) + 1
        : prior?.focusRequest,
    // An earlier reveal belongs to its message: an opening at another message,
    // or at a read time, does not carry it.
    revealRequest:
      intent === "reveal"
        ? revealSequence
        : unreadSince === undefined && prior?.messageId === messageId
          ? prior?.revealRequest
          : undefined,
    revealSequence,
    // Detail visits need the source thread in the other pane.
    pane: prior && !relocate ? tabPane(prior) : pane,
    rootId: prior?.rootId,
    name: prior?.name,
    unreadRequest:
      unreadSince === undefined ? undefined : { readThrough: unreadSince },
  };
  const tabs = existing
    ? state.tabs.map((tab) => (tab.id === id ? next : tab))
    : [...state.tabs, next];
  return tabPane(next) === "main"
    ? { ...state, tabs, mainSelected: id }
    : { ...state, tabs, selected: id, paneOpen: true };
}

// Pages mount and unmount during navigation; their tab descriptors belong to
// the community session. Weak ownership retires them with that session.
const sessions = new WeakMap<RelaySession, ReturnType<typeof createTabStore>>();
// History outlives a relay session. Retain only dismissal identities per
// account/community, never layout, panel objects, editors or callbacks.
type Retirement = Pick<State, "routedVisits" | "detailVisits">;
const visitOwners = new Map<string, { channels: Record<string, Retirement> }>();
const forgetVisits = (scope: string) => {
  visitOwners.delete(scope);
};
// A thread tab's name lasts until the tab is closed, across channel switches
// and restarts, unlike the layout: a thread's tab takes its name again when
// it reopens. One record per account/community keeps the 256 newest names,
// keyed `<channel>:<root>`, "" for a cleared one, oldest first. Leaving the
// community clears it with its other view state.
type ThreadTab = Extract<ConversationTab, { kind: "thread" }>;
const NAMES = "tab-names";
const MAX_NAMES = 256;
const nameKey = (tab: ThreadTab) => `${tab.channelId}:${rootOfTab(tab)}`;
const savedNames = (scope: string) => {
  const names = readView<unknown>(scope, NAMES, undefined);
  return new Map(
    names && typeof names === "object" && !Array.isArray(names)
      ? Object.entries(names)
      : [],
  );
};
/** A thread's saved name, "" once cleared, or undefined if never named. */
const readThreadTabName = (scope: string, key: string) => {
  const name = savedNames(scope).get(key);
  return typeof name === "string" ? name : undefined;
};
/** Saves a name as the newest; undefined forgets it. */
const saveThreadTabName = (
  scope: string,
  key: string,
  name: string | undefined,
) => {
  const names = savedNames(scope);
  const existed = names.delete(key);
  if (name !== undefined) names.set(key, name);
  if (existed || name !== undefined)
    writeView(scope, NAMES, Object.fromEntries([...names].slice(-MAX_NAMES)));
};
function withSavedNames(
  scope: string,
  previous: State,
  next: State,
  /** The session's other workspaces' tabs, read only when a thread leaves. */
  elsewhere: () => readonly ConversationTab[],
): State {
  if (next.tabs === previous.tabs) return next;
  let restored = false;
  const tabs = next.tabs.map((tab) => {
    if (tab.kind !== "thread") return tab;
    const prior = previous.tabs.find(
      (item): item is ThreadTab => item.kind === "thread" && item.id === tab.id,
    );
    const key = nameKey(tab);
    if (prior && nameKey(prior) === key) {
      // A cleared name is kept as "" so a stale provisional name cannot
      // replace it later.
      if (prior.name !== tab.name)
        saveThreadTabName(scope, key, tab.name ?? "");
      return tab;
    }
    if (tab.name) {
      // A provisional tab's name moves to the root its reader verified,
      // unless that root has its own name or clear, as when it merges into
      // its tab. Another copy's newer name or clear of the provisional root
      // wins over this tab's.
      if (prior) {
        const saved = readThreadTabName(scope, key);
        const name =
          saved ?? readThreadTabName(scope, nameKey(prior)) ?? tab.name;
        if (saved === undefined) saveThreadTabName(scope, key, name);
        if (name !== tab.name) {
          restored = true;
          return { ...tab, name: name || undefined };
        }
      }
      return tab;
    }
    const name = readThreadTabName(scope, key);
    if (!name) return tab;
    restored = true;
    return { ...tab, name };
  });
  // A thread no tab shows any more forgets its name: a closed tab, a
  // provisional tab merged into its root's tab or retargeted to its root.
  // Another tab of the same thread, in any workspace, keeps it.
  const held = (tabs: readonly ConversationTab[]) =>
    new Set(
      tabs.flatMap((tab) => (tab.kind === "thread" ? [nameKey(tab)] : [])),
    );
  const kept = held(next.tabs);
  const released = [...held(previous.tabs)].filter((key) => !kept.has(key));
  if (released.length) {
    const open = held(elsewhere());
    for (const key of released)
      if (!open.has(key)) saveThreadTabName(scope, key, undefined);
  }
  return restored ? { ...next, tabs } : next;
}
function createTabStore(scope?: string) {
  const owner = { channels: (scope && visitOwners.get(scope)?.channels) || {} };
  let channels: Record<string, State> = Object.fromEntries(
    Object.entries(owner.channels).map(([key, visits]) => [
      key,
      { ...empty, ...visits },
    ]),
  );
  if (scope) {
    visitOwners.set(scope, owner);
    retainTabVisits(scope, forgetVisits);
  }
  const listeners = new Set<() => void>();
  const mounts = new Map<string, number>();
  return {
    visible: (key: string) => mounts.has(key),
    mount(key: string) {
      mounts.set(key, (mounts.get(key) ?? 0) + 1);
      return () => {
        const remaining = (mounts.get(key) ?? 1) - 1;
        if (remaining) mounts.set(key, remaining);
        else mounts.delete(key);
      };
    },
    prune(ids: ReadonlySet<string>) {
      for (const [key, state] of Object.entries(channels)) {
        const filter = <T>(
          records: Record<string, T> | undefined,
          layout = false,
        ) => {
          if (!records) return records;
          const kept = Object.entries(records).filter(([id]) =>
            ids.has(layout ? id.slice(0, id.lastIndexOf(":")) : id),
          );
          return kept.length === Object.keys(records).length
            ? records
            : Object.fromEntries(kept);
        };
        const routedVisits = filter(state.routedVisits);
        const detailVisits = filter(state.detailVisits);
        const visits = filter(state.visits, true);
        if (
          routedVisits !== state.routedVisits ||
          detailVisits !== state.detailVisits ||
          visits !== state.visits
        )
          this.update(key, (current) => ({
            ...current,
            routedVisits,
            detailVisits,
            visits,
          }));
      }
    },
    /** A thread's saved name, "" once cleared, or undefined if never named. */
    savedName: (tab: ThreadTab) =>
      scope ? readThreadTabName(scope, nameKey(tab)) : undefined,
    snapshot: () => channels,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Changes one page's channel workspace. */
    update(key: string, change: (previous: State) => State) {
      const previous = channels[key] ?? empty;
      const changed = change(previous);
      if (changed === previous) return;
      const next = scope
        ? withSavedNames(scope, previous, changed, () =>
            Object.entries(channels).flatMap(([other, state]) =>
              other === key ? [] : state.tabs,
            ),
          )
        : changed;
      channels = { ...channels, [key]: next };
      // A stale session may still update its own store, but cannot overwrite
      // the successor's retirement metadata. Records are copy-on-write.
      if (scope && visitOwners.get(scope) === owner)
        owner.channels = {
          ...owner.channels,
          [key]: {
            routedVisits: next.routedVisits,
            detailVisits: next.detailVisits,
          },
        };
      for (const listener of listeners) listener();
    },
  };
}
const keyOf = (page: string, channelId: string) =>
  JSON.stringify([page, channelId]);
function storeOf(session: RelaySession) {
  let store = sessions.get(session);
  if (!store) {
    store = createTabStore(session.viewer ? session.scope : undefined);
    sessions.set(session, store);
  }
  return store;
}

/** A blank name restores the tab's automatic title. */
const named = (tab: ConversationTab, name: string): ConversationTab =>
  tab.kind === "thread" ? { ...tab, name: name.trim() || undefined } : tab;
// Until its reader verifies the root, a tab's id holds the root it was opened
// with, before any disambiguating suffix.
export const rootOfTab = (tab: Extract<ConversationTab, { kind: "thread" }>) =>
  tab.rootId ??
  (tab.id.slice(`thread:${tab.channelId}:`.length).split(":")[0] as string);
/** A channel's own thread tabs in its workspace, changed from outside the
 * page. Tabs the viewer opened for other channels' threads are left alone.
 * Opening never moves the viewer's selection or focus, and closing refuses
 * the tab the viewer sees, so no selection needs repair. */
export function channelTabs(session: RelaySession, navigation?: Navigation) {
  const store = storeOf(session);
  const stateOf = (channelId: string) =>
    store.snapshot()[keyOf("messages", channelId)] ?? empty;
  const threads = (channelId: string) => {
    const state = stateOf(channelId);
    const visible = store.visible(keyOf("messages", channelId));
    const selected = sideSelection(state);
    return state.tabs.flatMap((tab) =>
      tab.kind === "thread" && tab.channelId === channelId
        ? [
            {
              tab,
              root: rootOfTab(tab),
              pane: tabPane(tab),
              name: tab.name,
              shown:
                visible &&
                (tabPane(tab) === "main"
                  ? state.mainSelected === tab.id
                  : state.paneOpen && selected === tab.id),
            },
          ]
        : [],
    );
  };
  return {
    list: (channelId: string) =>
      threads(channelId).map(({ tab: _, ...thread }) => thread),
    /** The channel's existing details tab, opened after navigation permits entry. */
    openSettings(channelId: string, focusRequest: string) {
      store.update(keyOf("messages", channelId), (state) => ({
        ...state,
        settings: {
          ...(state.settings ?? { id: crypto.randomUUID(), channelId }),
          focusRequest,
        },
        selected: "settings",
        paneOpen: true,
      }));
    },
    /** Opens thread `rootId` of `channelId` in its workspace; false when it
     * already has a tab there. */
    open(channelId: string, rootId: string) {
      const channel = session.channels
        .list()
        .channels.find((item) => item.id === channelId);
      if (
        !channel ||
        (channel.readOnly && channel.viewerRole !== "guest") ||
        channel.archived ||
        channel.cached
      )
        throw new Error("Your owner cannot open threads in this channel.");
      if (threads(channelId).some((thread) => thread.root === rootId))
        return false;
      store.update(keyOf("messages", channelId), (state) => {
        // Solo chats have no main tab workspace.
        const pane = channel.channelType === "solo" ? "side" : threadTabPane();
        const opened = withThread(
          state,
          channelId,
          rootId,
          rootId,
          undefined,
          pane,
        );
        return {
          ...opened,
          selected: sideSelection(state) || state.selected,
          mainSelected: state.mainSelected,
          paneOpen:
            pane === "side" && sideEmpty(state) ? false : state.paneOpen,
        };
      });
      return true;
    },
    close(channelId: string, rootId: string): "closed" | "missing" | "shown" {
      const thread = threads(channelId).find((item) => item.root === rootId);
      if (!thread) return "missing";
      if (thread.shown) return "shown";
      const visits = Object.entries(
        stateOf(channelId).routedVisits ?? {},
      ).flatMap(([id, visit]) =>
        visit.channelId === channelId && visit.rootId === rootId ? [id] : [],
      );
      store.update(keyOf("messages", channelId), (state) => ({
        ...state,
        tabs: state.tabs.filter((tab) => tab !== thread.tab),
      }));
      // Exact session-owned visit IDs cannot retire a different scope. Inactive
      // close preserves the current destination and its presentation authority.
      if (navigation) {
        navigation.dismiss(visits, navigation.snapshot().entry.target);
        const retained = navigation.snapshot().retainedVisits;
        if (retained) store.prune(new Set(retained));
      }
      return "closed";
    },
    /** Names thread `rootId`'s tab; an empty name restores its automatic
     * title. False when it has no tab there. */
    rename(channelId: string, rootId: string, name: string) {
      const thread = threads(channelId).find((item) => item.root === rootId);
      if (!thread) return false;
      store.update(keyOf("messages", channelId), (state) => ({
        ...state,
        tabs: state.tabs.map((tab) =>
          tab === thread.tab ? named(tab, name) : tab,
        ),
      }));
      return true;
    },
  };
}

/** No credentials, page callbacks, or DOM elements are retained. */
export function useChannelTabState(
  session: RelaySession,
  channelId: string | undefined,
  page = "messages",
  navigation?: Navigation,
  cached = false,
) {
  const store = storeOf(session);
  const channels = useSyncExternalStore(store.subscribe, store.snapshot);
  useLayoutEffect(() => {
    if (!navigation?.snapshot().retainedVisits) return;
    const prune = () => {
      const retained = navigation.snapshot().retainedVisits;
      if (retained) store.prune(new Set(retained));
    };
    prune();
    return navigation.subscribe(prune);
  }, [navigation, store]);
  const snapshot = store.snapshot;
  const key = keyOf(page, channelId ?? "");
  const presented = useRef<{
    session: RelaySession;
    cached: boolean;
    key: string;
  }>(undefined);
  useLayoutEffect(() => {
    const previous = presented.current;
    presented.current = { session, cached, key };
    // The workspace stays mounted during cached-to-live hydration, but data
    // sessions (and their callbacks/editors) do not. Reopen only declarative
    // Settings intent against the live session, never across an account,
    // community, channel or deliberate workspace reset.
    if (
      !previous?.cached ||
      cached ||
      previous.session === session ||
      previous.key !== key ||
      !session.viewer ||
      !session.scope ||
      previous.session.viewer !== session.viewer ||
      previous.session.scope !== session.scope
    )
      return;
    const prior = storeOf(previous.session).snapshot()[key];
    const settings = prior?.settings;
    if (!settings) return;
    store.update(key, (state) =>
      state.settings
        ? state
        : {
            ...state,
            settings: {
              id: crypto.randomUUID(),
              channelId: settings.channelId,
            },
            ...(prior.selected === "settings"
              ? { selected: "settings", paneOpen: prior.paneOpen }
              : // Settings retained behind a hidden pane must not become
                // the only tab of a pane that opens over the conversation.
                !prior.paneOpen && sideEmpty(state)
                ? { paneOpen: false }
                : {}),
          },
    );
  }, [session, store, key, cached]);
  // Retain descriptors across navigation, but protect only a mounted workspace.
  useLayoutEffect(() => store.mount(key), [key, store]);
  const state = channels[key] ?? empty;
  const update = useCallback(
    (change: (previous: State) => State) => store.update(key, change),
    [key, store],
  );
  const setEntries = useCallback(
    (entries: PanelOpening[]) =>
      update((s) => {
        // A closed panel tab forgets its pane.
        const ids = new Set(entries.map(panelTabId));
        const mainEntries = s.mainEntries?.filter((id) => ids.has(id));
        return {
          ...s,
          entries,
          mainEntries: mainEntries?.length ? mainEntries : undefined,
        };
      }),
    [update],
  );
  const setTabs = useCallback(
    (change: (tabs: ConversationTab[]) => ConversationTab[]) =>
      update((s) => ({ ...s, tabs: change(s.tabs) })),
    [update],
  );
  // Opening and selection are one channel-store update. The caller owns
  // current access/visit checks; no navigation request is retained here.
  const openThreadTab = useCallback(
    (
      channelId: string,
      messageId: string,
      rootId: string,
      intent?: ThreadIntent,
      pane: TabPane = threadTabPane(),
      unreadSince?: number,
    ) =>
      update((state) =>
        withThread(
          state,
          channelId,
          messageId,
          rootId,
          intent,
          pane,
          true,
          false,
          unreadSince,
        ),
      ),
    [update],
  );
  // An action that starts a new visit (opening a thread) captures the current
  // one first, before it changes any selection.
  const leaveVisit = useCallback(
    () =>
      update((state) =>
        state.visit && !state.left
          ? { ...state, visits: remember(state), left: true }
          : state,
      ),
    [update],
  );
  // A hint addressed an existing tab, but its verified reader rejected that
  // ancestry. Preserve its editor and let a provisional tab resolve the link.
  const divertThread = useCallback(
    (id: string, requested: string, kept: string) =>
      update((state) => {
        const tab = state.tabs.find((item) => item.id === id);
        if (tab?.kind !== "thread" || tab.messageId !== requested) return state;
        const visible =
          tabPane(tab) === "main"
            ? state.mainSelected === id
            : state.selected === id && state.paneOpen;
        const restored = {
          ...state,
          tabs: state.tabs.map((item) =>
            item === tab ? { ...tab, messageId: kept } : item,
          ),
        };
        const next = withThread(
          restored,
          tab.channelId,
          requested,
          requested,
          "select",
          tabPane(tab),
        );
        return visible
          ? next
          : { ...next, ...snapshotOf(state), paneOpen: state.paneOpen };
      }),
    [update],
  );
  // Apply one history visit once. Thread visits select their thread; other
  // visits restore the tabs they last had. Nothing is ever closed. A layer
  // read over a thread tab the visit doesn't name selects that `host` last,
  // in the pane it is in, reopening it if gone. The host is never recorded
  // as the visit's thread, so closing its tab retires no visit.
  const enterVisit = useCallback(
    (
      visit: string,
      routed?: {
        channelId: string;
        messageId: string;
        rootId: string;
        pane?: TabPane | undefined;
        /** Open its tab behind the selection the person has since chosen. */
        behind?: boolean | undefined;
      },
      /** A new visit keeps the current selection instead of the conversation. */
      keep = false,
      detail?: { channelId: string; target: string },
      host?: { channelId: string; messageId: string; rootId: string },
      /** The addressed thread is read inline, not in a workspace tab. */
      inlineThread = false,
    ) =>
      update((state) => {
        if (state.visit === visit) return state;
        const entryId = visit.includes(":")
          ? visit.slice(0, visit.lastIndexOf(":"))
          : visit;
        const retained = state.routedVisits?.[entryId];
        // Reconstruct the same address without downgrading its verified root
        // to the route hint while the successor reader is still resolving.
        const record =
          routed &&
          (retained?.channelId === routed.channelId &&
          retained.messageId === routed.messageId
            ? retained
            : {
                channelId: routed.channelId,
                messageId: routed.messageId,
                rootId: routed.rootId,
              });
        const thread =
          routed && record ? { ...routed, rootId: record.rootId } : routed;
        const visits = state.left ? state.visits : remember(state);
        const next: State = {
          ...state,
          visit,
          visits,
          left: false,
          detailVisits: detail
            ? {
                ...state.detailVisits,
                [visit.slice(0, -":detail".length)]: detail,
              }
            : state.detailVisits,
          routedVisits:
            record && (visit.endsWith(":thread") || inlineThread)
              ? {
                  ...state.routedVisits,
                  [entryId]: record,
                }
              : state.routedVisits,
        };
        const saved = visits?.[visit];
        const entered =
          thread && !inlineThread
            ? withThread(
                next,
                thread.channelId,
                thread.messageId,
                thread.rootId,
                "select",
                thread.pane ?? threadTabPane(),
                false,
                !!detail && thread.pane === "main",
              )
            : saved
              ? { ...next, ...saved }
              : !inlineThread && (keep || host)
                ? next
                : { ...next, mainSelected: undefined };
        if (routed?.behind)
          return {
            ...entered,
            // The side tab shown now, which may be a fallback for a selection
            // that is gone.
            selected: sideSelection(state) || state.selected,
            mainSelected: state.mainSelected,
            paneOpen:
              (thread?.pane ?? threadTabPane()) === "side" && sideEmpty(state)
                ? false
                : state.paneOpen,
          };
        return host && !inlineThread
          ? withThread(
              entered,
              host.channelId,
              host.messageId,
              host.rootId,
              "select",
              threadTabPane(),
            )
          : entered;
      }),
    [update],
  );
  // Relocate one tab to a position within a pane's own order. The tab's
  // identity and mounted content are unchanged; only placement moves.
  const moveTab = useCallback(
    (id: string, pane: TabPane, index: number) =>
      update((state) => {
        const moving = state.tabs.find((tab) => tab.id === id);
        if (moving?.kind !== "thread") return state;
        const rest = state.tabs.filter((tab) => tab.id !== id);
        const inPane = rest.filter((tab) => tabPane(tab) === pane);
        const before = inPane[Math.max(0, index)];
        const placed = { ...moving, pane };
        const at = before ? rest.indexOf(before) : rest.length;
        const tabs = [...rest.slice(0, at), placed, ...rest.slice(at)];
        const left = tabPane(moving) !== pane;
        return {
          ...state,
          tabs,
          ...(pane === "main"
            ? {
                mainSelected: id,
                ...(left && state.selected === id ? { selected: "" } : {}),
              }
            : {
                selected: id,
                paneOpen: true,
                ...(left && state.mainSelected === id
                  ? { mainSelected: undefined }
                  : {}),
              }),
        };
      }),
    [update],
  );
  // A panel tab keeps its place in the entry list; only its pane changes.
  const moveEntry = useCallback(
    (id: string, pane: TabPane) =>
      update((state) => {
        const entry = state.entries.find((item) => panelTabId(item) === id);
        if (!entry) return state;
        const left = entryPane(state.mainEntries, entry) !== pane;
        const others = (state.mainEntries ?? []).filter((item) => item !== id);
        const placed = pane === "main" ? [...others, id] : others;
        const mainEntries = placed.length ? placed : undefined;
        return {
          ...state,
          mainEntries,
          ...(pane === "main"
            ? {
                mainSelected: id,
                // The side pane shows its next tab instead.
                ...(left && state.selected === id
                  ? { selected: sideSelection({ ...state, mainEntries }) }
                  : {}),
              }
            : {
                selected: id,
                paneOpen: true,
                ...(left && state.mainSelected === id
                  ? { mainSelected: undefined }
                  : {}),
              }),
        };
      }),
    [update],
  );
  // Inline readers have no tab. Verify only the entry and message they read,
  // so late evidence cannot retarget another visit or a replacement address.
  const verifyThreadVisit = useCallback(
    (entryId: string, channelId: string, rootId: string, messageId: string) =>
      update((state) => {
        const visit = state.routedVisits?.[entryId];
        if (
          !visit ||
          visit.channelId !== channelId ||
          visit.messageId !== messageId ||
          (visit.rootId === rootId && visit.verified)
        )
          return state;
        return {
          ...state,
          routedVisits: {
            ...state.routedVisits,
            [entryId]: { ...visit, rootId, verified: true },
          },
        };
      }),
    [update],
  );
  // Once a reader verifies its root, a tab opened from a wrong hint merges
  // into the tab already holding that thread instead of duplicating it.
  // `messageId` is the message the reader confirmed under `rootId`, not the
  // tab's, which a link into an open thread changes before its reader agrees.
  const resolveThreadRoot = useCallback(
    (id: string, rootId: string, messageId: string) =>
      update((previous) => {
        let state = previous;
        const tab = state.tabs.find((item) => item.id === id);
        if (tab?.kind !== "thread") return state;
        // A link's root is a hint. Record the verified root for visits to the
        // confirmed message, retiring them under the verified thread without
        // also retiring visits to a different thread named by that hint.
        const unverified = (visit: RoutedVisit) =>
          visit.channelId === tab.channelId &&
          visit.messageId === messageId &&
          (visit.rootId !== rootId || !visit.verified);
        if (Object.values(state.routedVisits ?? {}).some(unverified)) {
          state = {
            ...state,
            routedVisits: Object.fromEntries(
              Object.entries(state.routedVisits ?? {}).map(([id, visit]) => [
                id,
                unverified(visit)
                  ? { ...visit, rootId, verified: true }
                  : visit,
              ]),
            ),
          };
        }
        if (tab.rootId === rootId) return state;
        const owner = state.tabs.find(
          (item) =>
            item.kind === "thread" &&
            item !== tab &&
            item.channelId === tab.channelId &&
            (item.rootId
              ? item.rootId === rootId
              : item.id === `thread:${tab.channelId}:${rootId}`),
        );
        if (owner?.kind !== "thread")
          return {
            ...state,
            tabs: state.tabs.map((item) =>
              item === tab ? { ...tab, rootId } : item,
            ),
          };
        const selected =
          tabPane(tab) === "main"
            ? state.mainSelected === tab.id
            : state.selected === tab.id;
        // Late identity evidence deduplicates, never overrides newer selection
        // or retargets another reader after the user has left this provisional tab.
        const foreground =
          selected && (tabPane(tab) === "main" || state.paneOpen);
        // A name given to the provisional tab, or saved for it since by
        // another copy, survives an owner never named.
        const saved = store.savedName(owner);
        const name =
          owner.name ??
          ((saved ?? store.savedName(tab) ?? tab.name) || undefined);
        const merged = foreground
          ? { ...owner, messageId: tab.messageId, rootId, name }
          : { ...owner, name };
        const tabs = state.tabs
          .filter((item) => item !== tab)
          .map((item) => (item === owner ? merged : item));
        if (!foreground)
          return {
            ...state,
            tabs,
            ...(selected
              ? { selected: tabPane(owner) === "side" ? owner.id : "" }
              : {}),
          };
        return tabPane(merged) === "main"
          ? {
              ...state,
              tabs,
              mainSelected: merged.id,
              ...(state.selected === tab.id ? { selected: "" } : {}),
            }
          : {
              ...state,
              tabs,
              selected: merged.id,
              paneOpen: true,
              ...(state.mainSelected === tab.id
                ? { mainSelected: undefined }
                : {}),
            };
      }),
    [store, update],
  );
  const selectMain = useCallback(
    (mainSelected: string | undefined) =>
      update((s) =>
        s.mainSelected === mainSelected ? s : { ...s, mainSelected },
      ),
    [update],
  );
  const select = useCallback(
    (selected: string) =>
      update((s) => ({
        ...s,
        selected,
        ...(selected ? { paneOpen: true } : {}),
      })),
    [update],
  );
  const setThread = useCallback(
    (thread: State["thread"]) =>
      update((s) =>
        s.thread?.channelId === thread?.channelId &&
        s.thread?.messageId === thread?.messageId
          ? s
          : { ...s, thread },
      ),
    [update],
  );
  const setSettings = useCallback(
    (settings: { channelId: string | undefined } | undefined) =>
      update((s) => ({
        ...s,
        settings: settings
          ? s.settings && s.settings.channelId === settings.channelId
            ? s.settings
            : { ...settings, id: crypto.randomUUID() }
          : undefined,
        ...(settings ? { selected: "settings", paneOpen: true } : {}),
      })),
    [update],
  );
  /** Closes this channel's tabs in both panes, except `keep` if given, which
   * stays open and selected. */
  const closeTabs = useCallback(
    (keep?: string) =>
      update((s) => {
        const tab = s.tabs.find((item) => item.id === keep);
        const entry = s.entries.find((item) => panelTabId(item) === keep);
        const settings = keep === "settings" ? s.settings : undefined;
        const main =
          (!!tab && tabPane(tab) === "main") ||
          (!!entry && entryPane(s.mainEntries, entry) === "main");
        // The channel conversation is not stored: keeping it closes them all.
        const side = !main && !!(tab || entry || settings);
        return {
          ...s,
          entries: entry ? [entry] : [],
          mainEntries: entry && main ? [panelTabId(entry)] : undefined,
          tabs: tab ? [tab] : [],
          selected: (side && keep) || "",
          mainSelected: main ? keep : undefined,
          // A launcher's side panel is not a tab, so a pane showing one stays.
          paneOpen: side || (s.paneOpen && !!s.sidePanel),
          thread: undefined,
          settings,
        };
      }),
    [update],
  );
  const setPaneOpen = useCallback(
    (paneOpen: boolean) => update((s) => ({ ...s, paneOpen })),
    [update],
  );
  // Select an open thread's tab in the pane it is in, asking nothing of it.
  const selectThread = useCallback(
    (channelId: string, rootId: string) =>
      update((s) => {
        const tab = threadTab(s.tabs, channelId, rootId);
        if (!tab) return s;
        return tabPane(tab) === "main"
          ? { ...s, mainSelected: tab.id }
          : { ...s, selected: tab.id, paneOpen: true };
      }),
    [update],
  );
  // Only visits whose address selected this thread are retired. A channel
  // visit that happened to keep its tab visible remains a real destination.
  const threadVisits = useCallback(
    (channelId: string, rootId: string) => {
      const state = snapshot()[key] ?? empty;
      return Object.entries(state.routedVisits ?? {}).flatMap(
        ([visit, thread]) =>
          thread.channelId === channelId && thread.rootId === rootId
            ? [visit]
            : [],
      );
    },
    [key, snapshot],
  );
  const detailVisits = useCallback(
    (channelId: string, target: string) => {
      const profile = profilePanelKey(target) ?? profileActivityViewKey(target);
      const address = profile ? profileHistoryBase(target) : target;
      return Object.entries(snapshot()[key]?.detailVisits ?? {}).flatMap(
        ([id, detail]) =>
          detail.channelId === channelId &&
          (profile ? profileHistoryBase(detail.target) : detail.target) ===
            address
            ? [id]
            : [],
      );
    },
    [key, snapshot],
  );
  const renameTab = useCallback(
    (id: string, name: string) =>
      update((s) => ({
        ...s,
        tabs: s.tabs.map((tab) => (tab.id === id ? named(tab, name) : tab)),
      })),
    [update],
  );
  const setSidePanel = useCallback(
    (sidePanel: boolean) =>
      update((s) => (!!s.sidePanel === sidePanel ? s : { ...s, sidePanel })),
    [update],
  );
  const setSideDrawer = useCallback(
    (sideDrawer: ChannelDrawerOpening | undefined) =>
      update((s) => (s.sideDrawer === sideDrawer ? s : { ...s, sideDrawer })),
    [update],
  );
  // Selection reads stay synchronous and stable for navigation handoff effects.
  const getSelected = useCallback(
    () => snapshot()[key]?.selected ?? empty.selected,
    [key, snapshot],
  );
  const getMainSelected = useCallback(
    () => snapshot()[key]?.mainSelected,
    [key, snapshot],
  );
  const getSelection = useCallback(
    () => selectionOf(snapshot()[key] ?? empty),
    [key, snapshot],
  );
  // Workspace callbacks list this object as a dependency; a fresh object per
  // render would recreate them and re-render every memoized message row.
  return useMemo(
    () => ({
      ...state,
      storeKey: key,
      selection: selectionOf(state),
      // Synchronous actions need the selection before React rerenders.
      getSelected,
      getMainSelected,
      getSelection,
      threadVisits,
      detailVisits,
      setEntries,
      setTabs,
      openThreadTab,
      moveTab,
      moveEntry,
      resolveThreadRoot,
      verifyThreadVisit,
      divertThread,
      enterVisit,
      leaveVisit,
      selectMain,
      select,
      setThread,
      setSettings,
      setPaneOpen,
      selectThread,
      setSidePanel,
      setSideDrawer,
      renameTab,
      closeTabs,
    }),
    [
      state,
      key,
      getSelected,
      getMainSelected,
      getSelection,
      threadVisits,
      detailVisits,
      setEntries,
      setTabs,
      openThreadTab,
      moveTab,
      moveEntry,
      resolveThreadRoot,
      verifyThreadVisit,
      divertThread,
      enterVisit,
      leaveVisit,
      selectMain,
      select,
      setThread,
      setSettings,
      setPaneOpen,
      selectThread,
      setSidePanel,
      setSideDrawer,
      renameTab,
      closeTabs,
    ],
  );
}
