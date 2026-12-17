import { viewerMember } from "../relay/membership";
import {
  REPLY_CORRELATION_MS,
  type LocalAgentSource,
} from "../agents/local-activity";
import type { Communities } from "../communities/service";
import { communityDestination } from "../communities/destination";
import type { OpenTarget } from "../navigation/targets";
import type { IncomingListener, IncomingMessage } from "../relay/incoming";
import { relayPartition } from "../relay/partition";
import { LIVE_ALERT_WINDOW_SECONDS } from "../relay/unread";
import type { RelaySession } from "../relay/session";
import type { NotificationsService } from "./service";
import { OWN_AGENT_MESSAGES } from "./preferences";
import { messageNotificationText } from "./content";

/** How long before a live alert's window ends a message still waiting on
 * the viewer's groups goes through as it is. */
const FALLBACK_MARGIN_SECONDS = 10;

const labels = {
  mention: "Mentions",
  direct: "Direct messages",
  thread: "Thread replies",
};
/** A local Solo run owns its completion feedback; its reply is not a mention alert. */
export function localSoloAgentReply(
  activity: LocalAgentSource | undefined,
  message: {
    channelId: string;
    messageId: string;
    authorId: string;
    workflowOwnerId?: string | undefined;
    createdAt: number;
  },
  scope?: string,
): "reply" | "pending" | undefined {
  const author = message.workflowOwnerId ?? message.authorId;
  const candidates =
    activity
      ?.work()
      .filter(
        (item) =>
          item.soloChat &&
          (!scope || item.scope === scope) &&
          item.channelId === message.channelId &&
          item.agent === author,
      ) ?? [];
  const now = Date.now();
  if (
    candidates.some((item) =>
      item.replyMessages?.some(
        (reply) =>
          reply.id === message.messageId &&
          now - reply.acknowledgedAt <= REPLY_CORRELATION_MS,
      ),
    )
  )
    return "reply";
  if (candidates.some((item) => item.publishing)) return "pending";
}
export type MessageSender = "person" | "own-agent" | "other-agent";
/** Who sent a message, for its alert. "Agent" is the profile's `isAgent`; an
 * agent is the viewer's when its signed profile's verified owner is the
 * viewer. A claimed but not yet verified owner waits for verification. An
 * author whose profile is not held is read once, and the alert waits for that
 * read; an author still unknown after it is a person, so a person is never
 * silenced. */
export function messageSender(
  profiles: Pick<RelaySession["profiles"], "snapshot" | "ensure" | "owner">,
  author: string,
  viewer: string,
  /** The read finished without a profile, so nothing else reports it. */
  settled: () => void,
) {
  let read: "none" | "reading" | "done" = "none";
  return (): MessageSender | "wait" => {
    const profile = profiles.snapshot().get(author);
    if (profile) {
      if (!profile.isAgent) return "person";
      if (profiles.owner?.(author) === viewer) return "own-agent";
      return profile.ownerPubkey === viewer ? "wait" : "other-agent";
    }
    if (read === "none") {
      read = "reading";
      const done = () => {
        read = "done";
        settled();
      };
      profiles.ensure([author], "background").then(done, done);
    }
    return read === "done" ? "person" : "wait";
  };
}
/** A conversation alert needs its channel in the session already held for the
 * target's own community, selected or not. No new sessions or subscriptions. */
export function notificationAuthorized(
  communities: Communities,
  target: OpenTarget,
) {
  if (!("scope" in target) || !target.scope) return true;
  const client = communities.snapshot();
  const scope = target.scope;
  if (
    client.viewer !== scope.viewer ||
    !client.memberships.some(
      (item) => communityDestination(item.id).url === scope.communityOrigin,
    )
  )
    return false;
  if (target.kind !== "conversation") return true;
  const relay = communities.retained(scope);
  return (
    relay?.status === "ready" &&
    relay.viewer === scope.viewer &&
    relay.session.channels
      .list()
      .channels.some(
        (channel) =>
          channel.id === target.channelId &&
          !channel.huddle &&
          !channel.metadataPending &&
          viewerMember(channel, scope.viewer),
      )
  );
}

/** Message alerts for every community a session is already held for, selected
 * or not. It follows those sessions and never opens, promotes or keeps one,
 * so a community with no session gets no alert. */
export function bindMessageNotifications(
  notifications: NotificationsService,
  communities: Communities,
  localActivity?: LocalAgentSource,
) {
  let closed = false;
  type Bound = { session: RelaySession; viewer: string; stop: () => void };
  const bound = new Map<string, Bound>();
  let selection = "";
  let selected: RelaySession | undefined;
  // Every session's connection reads its sidebar preferences once it is
  // established, and the session's recovery retries a read that failed for a
  // reason a retry can fix. Only the selected community asks ahead of that,
  // so the others add no read.
  const askAhead = (session: RelaySession) => {
    if (
      communities.relay.snapshot().session === session &&
      session.sidebarPreferences.snapshot().status === "idle"
    )
      void session.sidebarPreferences.ensure();
  };
  const bind = (
    id: string,
    origin: string,
    viewer: string,
    owned: RelaySession,
  ) => {
    const scope = { viewer, communityOrigin: origin };
    const entry: Bound = { session: owned, viewer, stop: () => {} };
    bound.set(id, entry);
    // Still the session held for this community.
    const valid = () =>
      !closed &&
      bound.get(id) === entry &&
      communities.retained(scope)?.session === owned;
    const unsettled = new Map<string, IncomingMessage>();
    // If the groups never load (a failed or partial discovery), a waiting
    // message still goes through as it is, shortly before its window ends.
    const fallbacks = new Map<string, ReturnType<typeof setTimeout>>();
    const settling = new Set<string>();
    const settleLater = (message: IncomingMessage) => {
      if (fallbacks.has(message.messageId)) return;
      const due =
        message.createdAt * 1000 +
        (LIVE_ALERT_WINDOW_SECONDS - FALLBACK_MARGIN_SECONDS) * 1000 -
        Date.now();
      fallbacks.set(
        message.messageId,
        setTimeout(
          () => {
            fallbacks.delete(message.messageId);
            if (!unsettled.has(message.messageId)) return;
            settling.add(message.messageId);
            try {
              receive([message]);
            } finally {
              settling.delete(message.messageId);
            }
          },
          Math.max(0, due),
        ),
      );
    };
    const receive: IncomingListener = (messages) => {
      for (const message of messages) {
        if (!valid()) return;
        unsettled.delete(message.messageId);
        const age = Date.now() - message.createdAt * 1000;
        // Coordination between agents never alerts people.
        if (
          age < -30000 ||
          age > LIVE_ALERT_WINDOW_SECONDS * 1000 ||
          message.audience
        )
          continue;
        const attention = owned.unread.attention(
          message.channelId,
          message.messageId,
        );
        // A message naming a group waits until the viewer's groups have
        // loaded, then goes through once with what they settle. The live
        // window bounds the wait.
        if (attention.groupPending && !settling.has(message.messageId)) {
          unsettled.set(message.messageId, message);
          settleLater(message);
          continue;
        }
        clearTimeout(fallbacks.get(message.messageId));
        fallbacks.delete(message.messageId);
        // Nor does an agent where a plugin made agents quiet, apart from a
        // mention of the viewer it still counts.
        if (owned.quietAgentIncoming(message, !!attention.mentioned)) continue;
        // A reply whose conversation lookup is pending may become thread
        // attention; admission waits until the lookup decides it.
        const category =
          attention.category ?? (attention.pending ? "thread" : undefined);
        const soloReply =
          category === "mention"
            ? localSoloAgentReply(
                localActivity,
                message,
                relayPartition(origin, viewer),
              )
            : undefined;
        if (
          !category ||
          (attention.status !== "eligible" && !attention.pending) ||
          soloReply === "reply"
        )
          continue;
        // Where a plugin made agents quiet, a relayed message is the verified
        // agent's: the viewer's own relay reaches here only as that agent's
        // counted mention. Elsewhere it stays the signer's, as before. An
        // attestation can verify while the alert waits, so each check asks
        // again.
        const author = () =>
          owned.quietRelayedAgent(message) ?? message.authorId;
        const senders = new Map<string, () => MessageSender | "wait">();
        const check = (id: string) => {
          let read = senders.get(id);
          if (!read) {
            read = messageSender(owned.profiles, id, viewer, () =>
              notifications.revalidate(),
            );
            senders.set(id, read);
          }
          return read();
        };
        // Workflow output is the community's, not an agent's.
        const sender = message.workflowOwnerId
          ? () => "person" as const
          : () => check(author());
        void notifications.admit(
          category,
          labels[category],
          {
            sourceKey: message.messageId,
            target: {
              version: 1,
              kind: "conversation",
              scope,
              channelId: message.channelId,
              messageId: message.messageId,
              // A reply opens its thread, which a page may claim as it may a
              // link to it; one whose root is still unknown is placed when it
              // opens. A top-level message opens in the timeline, even before
              // the conversation's rows are fresh.
              ...(attention.rootId
                ? {
                    threadRootId: attention.rootId,
                    messageLink: "thread" as const,
                  }
                : attention.reply
                  ? {}
                  : { context: "channel" as const }),
            },
          },
          valid,
          () => {
            if (
              !valid() ||
              Date.now() - message.createdAt * 1000 >
                LIVE_ALERT_WINDOW_SECONDS * 1000
            )
              return false;
            // Before any wait: a plugin quieting the conversation, or its
            // mentions, meanwhile cancels the alert for good, as does
            // anything else that leaves the message ineligible.
            const attention = owned.unread.attention(
              message.channelId,
              message.messageId,
            );
            if (
              attention.status === "ineligible" ||
              owned.quietAgentIncoming(message, !!attention.mentioned)
            )
              return false;
            if (category === "mention") {
              const current = localSoloAgentReply(
                localActivity,
                message,
                relayPartition(origin, viewer),
              );
              if (current === "reply") return false;
              if (current === "pending") return "wait";
            }
            // The viewer's relay kept as its agent's mention is never the
            // viewer's own: it waits on the agent's ownership and is dropped
            // once that no longer verifies.
            const relay = owned.quietRelayUnverified(message);
            if (relay === "lost") return false;
            if (relay === "wait") {
              // An agent profile the cache dropped is read again once; still
              // absent after that read, nothing can verify the relay.
              const agent = message.relayedFrom;
              return agent &&
                !owned.profiles.snapshot().get(agent) &&
                check(agent) === "person"
                ? false
                : "wait";
            }
            // Other people's agents never alert; the viewer's own agents
            // alert unless "Messages from your agents" is off.
            const from = sender();
            if (from === "wait") return "wait";
            if (
              from === "other-agent" ||
              (from === "own-agent" &&
                notifications.snapshot().preferences.categories[
                  OWN_AGENT_MESSAGES
                ] === false)
            )
              return false;
            const sync = owned.unread.sync();
            // Explicit mentions bypass channel mute, as in the legacy policy —
            // including p-tagged messages in DM channels, whose category is
            // "direct". Unknown preferences must not briefly release ordinary
            // alerts at startup; a display-only saved copy cannot cancel them.
            if (!attention.mentioned) {
              const preferences = owned.sidebarPreferences.snapshot();
              if (
                !preferences.cached &&
                preferences.data?.muted.includes(message.channelId)
              )
                return false;
              if (
                preferences.status !== "ready" &&
                preferences.status !== "unsupported"
              )
                return "wait";
            }
            const whileViewing =
              notifications.snapshot().preferences.notifyWhileViewing;
            if (
              (!attention.pending && attention.category !== category) ||
              (!whileViewing && attention.viewing)
            )
              return false;
            if (
              sync.status === "loading" ||
              sync.status === "error" ||
              (sync.capability !== "unsupported" &&
                sync.completeness === "unknown") ||
              attention.status === "unknown"
            )
              return "wait";
            // The open view's reading dwell can mark the row read before
            // presentation settles. With Notify while viewing, that read must
            // not cancel the alert; a read row no longer in view stays quiet.
            return attention.unread || (whileViewing && attention.viewing);
          },
          () =>
            messageNotificationText(
              message,
              category,
              owned.channels
                .list()
                .channels.find((item) => item.id === message.channelId),
              owned.profiles
                .snapshot()
                .get(message.workflowOwnerId ?? author()),
              owned.names.resolve(
                message.workflowOwnerId ?? author(),
                undefined,
                owned.channels
                  .list()
                  .channels.find((item) => item.id === message.channelId)
                  ?.members ?? [],
              ),
              owned.unread.attention(message.channelId, message.messageId)
                .viaGroup,
            ),
        );
      }
    };
    const stopIncoming = owned.subscribeIncoming(receive);
    // Only reconsider retained live candidates; readiness is not an event source.
    const stopSync = owned.unread.subscribeSync(() =>
      notifications.revalidate(),
    );
    const preferencesChanged = () => {
      notifications.revalidate();
      askAhead(owned);
    };
    const stopSidebar = owned.sidebarPreferences.subscribe(preferencesChanged);
    // A sender's profile or verified owner arriving releases or drops the
    // alerts waiting on it.
    const stopProfiles = owned.profiles.subscribe(() =>
      notifications.revalidate(),
    );
    // A plugin quieting a conversation, or its mentions, drops alerts
    // waiting there; restoring the setting doesn't bring them back.
    const stopQuietAgents = owned.subscribeQuietAgentPolicy(() =>
      notifications.revalidate(),
    );
    // App-global ownership: Channels may not be mounted, and a session opened
    // for an agent has no badge observer. Start the shared observation only
    // after discovery, so an empty startup roster cannot consume the unread
    // owner's one-shot evidence repair.
    const accessChanged = () => {
      // The viewer's groups may have settled what waiting messages mean.
      if (unsettled.size) receive([...unsettled.values()]);
      notifications.revalidate();
      // The Dock badge counts the selected community only.
      if (communities.relay.snapshot().session === owned)
        notifications.revalidateDockBadge();
      if (
        owned.channels.list().status === "ready" &&
        owned.unread.sync().capability !== "unsupported"
      )
        void owned.unread.ensure();
    };
    const stopAccess = owned.channels.subscribeList(accessChanged);
    entry.stop = () => {
      for (const timer of fallbacks.values()) clearTimeout(timer);
      fallbacks.clear();
      unsettled.clear();
      stopIncoming();
      stopSync();
      stopSidebar();
      stopProfiles();
      stopQuietAgents();
      stopAccess();
    };
    // Both run only now, so anything they reach can already stop this entry.
    preferencesChanged();
    accessChanged();
  };
  const update = () => {
    const client = communities.snapshot();
    void notifications.selectViewer(client.viewer);
    const viewer = client.viewer;
    const relay = communities.relay.snapshot();
    const next = `${viewer ?? ""}:${client.selected ?? ""}:${relay.status}`;
    const reselected = selected !== relay.session;
    // The Dock badge counts the selected community only, so it follows that
    // community's session and connection, not the other held sessions.
    const dock = reselected || selection !== next;
    let changed = dock;
    selected = relay.session;
    selection = next;
    const held = new Set<string>();
    if (!closed && viewer)
      for (const id of communities.held()) {
        const origin = communityDestination(id).url;
        const state = communities.retained({ viewer, communityOrigin: origin });
        if (state?.status !== "ready" || state.viewer !== viewer) continue;
        held.add(id);
        const entry = bound.get(id);
        if (entry?.session === state.session && entry.viewer === viewer)
          continue;
        entry?.stop();
        bind(id, origin, viewer, state.session);
        changed = true;
      }
    for (const [id, entry] of bound) {
      if (held.has(id)) continue;
      entry.stop();
      bound.delete(id);
      changed = true;
    }
    // A community bound while it was not selected has not asked yet.
    const current = client.selected ? bound.get(client.selected) : undefined;
    if (reselected && current) askAhead(current.session);
    if (!changed) return;
    notifications.revalidate();
    if (dock) notifications.revalidateDockBadge();
  };
  const stopHeld = communities.subscribeHeld(update);
  const stopCommunities = communities.subscribe(update);
  const stopActivity =
    localActivity?.subscribeWork(() => notifications.revalidate()) ??
    (() => {});
  update();
  return () => {
    closed = true;
    stopHeld();
    stopCommunities();
    stopActivity();
    for (const entry of bound.values()) entry.stop();
    bound.clear();
  };
}
