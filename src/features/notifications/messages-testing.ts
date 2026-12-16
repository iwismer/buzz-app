import { createLocalAgentActivity } from "../agents/local-activity";
import { bindNames } from "../identity-names/service";
import { createAgentDirectory } from "../identity-names/testing";
import { Context } from "@deepseek-ai/cordis";
import { PluginRuntime } from "../../plugins/runtime";
import { expect, vi } from "vitest";
import { createRelaySession } from "../relay/session";
import type {
  SidebarDecoder,
  SidebarMuteMutator,
  SidebarPreferences,
} from "../relay/sidebar-preferences";
import type { LiveCallbacks } from "../relay/live";
import type { ReadFilter } from "../relay/events";
import type { Communities } from "../communities/service";
import {
  keypair,
  message,
  metadata,
  roster,
  signed,
  flush,
} from "../relay/testing";
import {
  newReadJournal,
  readJournal,
  type ReadJournal,
} from "../relay/read-state-storage";
import { NotificationsService } from "./service";
import type { QuietAgentRegistry } from "../relay/quiet-agents";
import { createNotificationPreferences } from "./preferences";
import { provideNavigation } from "../navigation/service";
import { bindMessageNotifications, notificationAuthorized } from "./messages";

export const cleanups: (() => unknown)[] = [];
/** A real relay session with message notifications bound to it. */
export async function setup(
  /** Holds each read-state write; a function is asked once per write. */
  readBarrier: Promise<void> | (() => Promise<void>) = Promise.resolve(),
  readFrontier?: number,
  remote?: {
    observation: "bounded" | "snapshot";
    barrier: Promise<void>;
    decodeBarrier?: Promise<void>;
    frontier: number;
    channelsMounted?: boolean;
    deferRoster?: boolean;
  },
  sidebar?: {
    decode: SidebarDecoder;
    write?: SidebarMuteMutator;
    /** Preferences an earlier launch saved on this device. */
    saved?: SidebarPreferences;
  },
  /** A signing host, so visible rows publish read intent as in production. */
  readIntent = false,
  /** Conversations plugins made quiet for agents. */
  quietAgents?: QuietAgentRegistry,
  /** The relay advertises mentionable groups. */
  groupMentions = false,
) {
  const viewer = keypair(),
    peer = keypair(),
    relay = keypair();
  const origin = "https://relay.example.com";
  let callbacks!: LiveCallbacks;
  let readState: ReadJournal | undefined =
    readFrontier === undefined
      ? undefined
      : {
          ...newReadJournal(),
          state: { frontiers: { room: readFrontier }, overrides: {} },
        };
  const markerQuery = vi.fn(async () => {
    await remote?.barrier;
    return [
      signed(viewer, {
        kind: 30078,
        tags: [
          ["d", `read-state:${"a".repeat(32)}`],
          ["t", "read-state"],
        ],
        content: "encrypted remote marker",
      }),
    ];
  });
  const decode = vi.fn(
    async (
      events: readonly ReturnType<typeof message>[],
      signal: AbortSignal,
    ) => {
      await remote?.decodeBarrier;
      signal.throwIfAborted();
      return events.map((event) => ({
        eventId: event.id,
        blob: {
          v: 1,
          client_id: "other-device",
          contexts: { room: remote?.frontier },
        },
      }));
    },
  );
  const query = vi.fn(async (filters: readonly ReadFilter[]) =>
    remote && filters[0]?.kinds?.includes(30078)
      ? markerQuery()
      : ([] as ReturnType<typeof message>[]),
  );
  const saved = sidebar?.saved;
  const identityNames = {
    register() {},
    bind: (source: Parameters<typeof bindNames>[0]) =>
      bindNames(source, {
        snapshot: () => [createAgentDirectory()],
        subscribe: () => () => {},
      }),
  };
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      ...(quietAgents ? { scope: origin } : {}),
      ...(groupMentions
        ? { groups: true as const, mentionableGroups: true as const }
        : {}),
      query,
      ...(remote
        ? {
            readState: {
              decode,
              ...(remote.observation === "snapshot"
                ? { communityId: "test-community" }
                : {}),
            },
            ...(remote.observation === "snapshot"
              ? { readStateSnapshot: markerQuery }
              : {}),
          }
        : readIntent
          ? {
              readState: {
                decode: async () => [],
                sign: async () => {
                  throw new Error("Not publishing in this test");
                },
                publish: async () => {},
              },
            }
          : {}),
      ...(sidebar
        ? {
            decodeSidebarPreferences: sidebar.decode,
            ...(sidebar.write ? { writeSidebarMute: sidebar.write } : {}),
          }
        : {}),
      media: () => undefined,
      subscribe(value) {
        callbacks = value;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      readStateFloor: () => 0,
      ...(quietAgents ? { quietAgents } : {}),
      identityNames,
      ...(readIntent
        ? {
            readPublisherLock: async (
              _signal: AbortSignal,
              work: () => Promise<void>,
            ) => work(),
          }
        : {}),
      readStateStorage: {
        capture: async () => structuredClone(readState),
        async update(change) {
          await (typeof readBarrier === "function"
            ? readBarrier()
            : readBarrier);
          readState = readJournal(change(readState), viewer.pubkey);
          return readState;
        },
        close() {},
      },
      ...(saved
        ? {
            persistence: {
              read: async () => [],
              readStartup: async () => ({
                preferences: { savedAt: Date.now(), data: saved },
              }),
              write: async () => {},
              remove: async () => {},
              retain: async () => {},
              clear: async () => {},
              close() {},
            },
          }
        : {}),
    },
  );
  cleanups.push(owner.dispose);
  const ctx = new Context();
  const runtime = new PluginRuntime(ctx, async () => ({ apply() {} }));
  ctx.effect(() => () => runtime.dispose());
  cleanups.push(() => ctx.fiber.dispose());
  const navigation = provideNavigation(ctx);
  const data = new Map<string, string>();
  const preferences = createNotificationPreferences({
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Window);
  let click = () => {};
  const show = vi.fn(async (_item, activate: () => void) => {
    click = activate;
  });
  const permission = vi.fn(async (): Promise<"granted"> => "granted");
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  // The held list has its own listeners, as in the service: a session
  // starting, stopping or changing state reaches no other subscription.
  const heldListeners = new Set<() => void>();
  const heldChanged = () => {
    for (const listener of heldListeners) listener();
  };
  let selected: string | null = origin;
  const ready = (
    session: typeof owner.session,
    status: "ready" | "connecting" = "ready",
  ) => ({ status, generation: 1, viewer: viewer.pubkey, session });
  // Sessions held, by community: the first one, and any `other` adds.
  const held = new Map([[origin, ready(owner.session)]]);
  // What the service's selected relay reads as when no community is selected,
  // or the selected one's session is not held.
  const unselected = createRelaySession(null, { identityNames });
  cleanups.push(unselected.dispose);
  const disconnected = {
    status: "disconnected" as const,
    generation: 0,
    session: unselected.session,
  };
  const memberships = [{ id: origin, name: "Example" }];
  const communities = {
    snapshot: () => ({
      status: "ready",
      viewer: viewer.pubkey,
      selected,
      memberships,
    }),
    subscribe,
    held: () => [...held.keys()],
    subscribeHeld(listener: () => void) {
      heldListeners.add(listener);
      return () => heldListeners.delete(listener);
    },
    retained: (scope: { viewer: string; communityOrigin: string }) =>
      scope.viewer === viewer.pubkey
        ? held.get(scope.communityOrigin)
        : undefined,
    relay: {
      snapshot: () => (selected && held.get(selected)) || disconnected,
      subscribe,
    },
  } as unknown as Communities;
  const notifications = new NotificationsService(
    ctx,
    navigation.navigation,
    {
      label: "Test platform",
      permission,
      requestPermission: async () => "granted",
      show,
      dispose() {},
    },
    preferences,
    (target) => notificationAuthorized(communities, target),
  );
  const discover = () =>
    callbacks.receive([
      roster(relay, "room", [viewer.pubkey]),
      metadata(relay, "room", "Room", 1_700_000_000, [["t", "stream"]]),
    ]);
  // Channels starts the same shared observation once the roster is ready.
  if (remote?.channelsMounted) {
    discover();
    void owner.session.unread.ensure();
  }
  const activity = createLocalAgentActivity();
  const stop = bindMessageNotifications(
    notifications,
    communities,
    activity.reader,
  );
  cleanups.push(stop);
  await flush();
  // Names retain owner inventory independently of notification/roster startup.
  await vi.waitFor(() =>
    expect(owner.session.agentLibrary.snapshot().status).toBe("ready"),
  );
  notifications.updatePreferences({ sound: false });
  const emit = (
    events: ReturnType<typeof message>[],
    phase?: "replay" | "live",
    channelId = "room",
  ) => callbacks.receive(events, phase ? { phase, channelId } : undefined);
  if (!remote?.channelsMounted && !remote?.deferRoster) discover();
  const make = (text: string, age = 0, author = peer) =>
    message(author, "room", text, Math.floor(Date.now() / 1000) - age, [
      ["p", viewer.pubkey],
    ]);
  return {
    owner,
    activity,
    notifications,
    navigation,
    emit,
    make,
    show,
    permission,
    query,
    markerQuery,
    decode,
    stop,
    discover,
    peer,
    relay,
    viewer,
    click: () => click(),
    /** Selects no community; every session stays held. */
    deselect() {
      selected = null;
      changed();
    },
    /** The selected community's session stops being held, as when it is
     * closed for another's socket. */
    release() {
      held.delete(origin);
      heldChanged();
    },
    /** The first community's connection drops, with its session still held. */
    drop() {
      held.set(origin, ready(owner.session, "connecting"));
      heldChanged();
    },
    /** The first community is ready again: on the same session or, with
     * `replaced`, on a new one. */
    restore(replaced = false) {
      let session = owner.session;
      if (replaced) {
        const replacement = createRelaySession(null, { identityNames });
        cleanups.push(replacement.dispose);
        session = replacement.session;
      }
      held.set(origin, ready(session));
      heldChanged();
    },
    /** A second joined community with a held session that is not selected,
     * and a "room" channel of its own. With `sidebar` it has account
     * preferences to read; nothing asks for them until it is selected or
     * connected. */
    other(sidebar?: { decode: SidebarDecoder }) {
      const otherOrigin = "https://other.example.com";
      let live!: LiveCallbacks;
      let journal: ReadJournal | undefined;
      const channel = [
        roster(relay, "room", [viewer.pubkey]),
        metadata(relay, "room", "Room"),
      ];
      const otherOwner = createRelaySession(
        {
          viewer: viewer.pubkey,
          relayAuthor: relay.pubkey,
          // Its relay knows the channel, so a connection's roster read
          // keeps it.
          query: async (filters) =>
            channel.filter((event) =>
              filters.some((filter) => filter.kinds?.includes(event.kind)),
            ),
          ...(sidebar ? { decodeSidebarPreferences: sidebar.decode } : {}),
          media: () => undefined,
          subscribe(value) {
            live = value;
            return { update() {}, retry() {}, dispose() {} };
          },
        },
        {
          readStateFloor: () => 0,
          identityNames,
          readStateStorage: {
            capture: async () => structuredClone(journal),
            async update(change) {
              journal = readJournal(change(journal), viewer.pubkey);
              return journal;
            },
            close() {},
          },
        },
      );
      cleanups.push(otherOwner.dispose);
      memberships.push({ id: otherOrigin, name: "Other" });
      held.set(otherOrigin, ready(otherOwner.session));
      heldChanged();
      live.receive(channel);
      return {
        origin: otherOrigin,
        session: otherOwner.session,
        emit: (
          events: ReturnType<typeof message>[],
          phase: "replay" | "live" = "live",
        ) => live.receive(events, { phase, channelId: "room" }),
        /** The person switches to this community. */
        select() {
          selected = otherOrigin;
          changed();
        },
        /** Its relay connection is established, as for any held session. */
        connect() {
          live.state({ status: "connected", routes: [] });
          live.established(undefined, {
            route: "membership",
            continuous: false,
          });
        },
        release() {
          held.delete(otherOrigin);
          heldChanged();
        },
      };
    },
  };
}
