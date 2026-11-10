import {
  memo,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
} from "react";
import {
  ConversationTimeline,
  useConversation,
} from "../../features/conversation/Conversation";
import {
  type ConversationWorkspaceProps,
  WORKSPACE_BODY_RECENT_ROWS,
} from "../../features/conversation/contracts";
import type { ChannelTimelineProps } from "../../features/messages/ChannelTimeline";
import type { PageNavigation } from "../../features/navigation/service";
import { useKnownAgentPubkeys } from "../../features/agents/use-known";
import {
  membershipRows,
  withoutStartingAgents,
} from "../../features/messages/membership-rows";
import type { ChannelWindow } from "../../features/relay/contracts";
import { useChannelWindow, useRowProfiles } from "../../features/relay/react";
import {
  useRecoverableRead,
  useRecoveryOwns,
} from "../../features/relay/RecoveryNotice";
import { headRecovering } from "../../features/relay/live-recovery";
import { clientMetrics } from "../../features/developer/client-metrics";
import { MessageLoading } from "../../features/messages/MessageLoading";
import { Button } from "../../shared/design-system/ui/Button";
import styles from "./Channels.module.css";

export const ChannelBody = memo(function ChannelBody({
  cached,
  intro,
  body,
  trailing,
  latestRequest,
  viewer,
  revealMessageId,
  openThreadRootId,
  inlineTarget,
  marksRead,
  offerMessageLinks,
  holding,
  onOpenThread,
  navigation,
  onContentReady,
}: {
  onContentReady?(channelId: string): void;
  cached: boolean;
  intro?: ReactNode;
  body?: ConversationWorkspaceProps["body"];
  trailing?: ChannelTimelineProps["trailing"];
  latestRequest?: AbortSignal | undefined;
  viewer?: string | undefined;
  navigation?: PageNavigation | undefined;
  revealMessageId?: string | undefined;
  openThreadRootId?: string | undefined;
  /** One exact visit to a loaded message, without a page navigation. */
  inlineTarget?: ChannelTimelineProps["inlineTarget"];
  /** False: viewing rows marks nothing read. */
  marksRead?: boolean | undefined;
  offerMessageLinks?: boolean | undefined;
  /** Show the loading notice instead of the list, as while a message is sought. */
  holding?: boolean | undefined;
  onOpenThread?:
    | ((messageId: string, threadRootId: string, intent?: "reply") => void)
    | undefined;
}) {
  // The owner's Solo chat is a chat-style timeline that loads history on scroll.
  const {
    session: queries,
    channelId,
    ownSoloConversation: solo,
  } = useConversation();
  // ChannelWorkspace already keys this lifetime by viewer/scope/generation.
  const continuityKey = useId();
  const window = useChannelWindow(queries.channels, channelId);
  useLayoutEffect(() => {
    clientMetrics.channelMounted(channelId);
    return () => clientMetrics.channelUnmounted(channelId);
  }, [channelId]);
  const headRecovers = useRecoveryOwns(queries, (live) =>
    headRecovering(live, channelId),
  );
  // A first read that failed for connectivity joins session recovery, which
  // retries it on its own, so nothing here offers Retry or repeats the reason.
  const { quiet } = useRecoverableRead(
    queries.recovery,
    {
      status: window.status,
      error: window.error,
      transient: window.transient === true,
    },
    () => queries.channels.ensure(channelId),
  );
  const newest = window.rows.at(-1)?.id;
  const settled = window.status === "ready" || window.status === "error";
  useEffect(() => {
    if (newest || settled) onContentReady?.(channelId);
  }, [channelId, newest, settled, onContentReady]);
  useLayoutEffect(() => {
    // Repeat calls for the same open are ignored; only the first rows count.
    // Any row counts as content, since a saved scroll position may keep the
    // newest one unmounted.
    if (newest)
      clientMetrics.channelRendered(
        channelId,
        () =>
          !!document.querySelector(
            `[data-channel-timeline="${CSS.escape(channelId)}"] [data-message-id]`,
          ),
      );
    else if (settled) clientMetrics.channelEmpty(channelId);
  }, [channelId, newest, settled]);
  useEffect(() => {
    // Only the normalized conversation attempt can acknowledge its channel.
    // A warm child effect runs before the parent's default resolution effect.
    if (
      navigation?.target.kind !== "conversation" ||
      navigation.target.messageId
    )
      return;
    if (window.status === "ready") navigation?.complete({ status: "opened" });
    // The timeline shows this failure in place, beside its own Retry.
    else if (!cached && window.status === "error")
      navigation?.complete({
        status: "failed",
        reason: "unavailable",
        presented: true,
      });
  }, [cached, navigation, window.status]);
  // While recovery retries this timeline's read, its notice is the one report,
  // after the quiet delay; the empty timeline waits, loading.
  const failure = window.status === "error" &&
    !window.rows.length &&
    !headRecovers &&
    !quiet && (
      <div
        className={`${styles.empty} ${styles.timelinePlaceholder}`}
        role="alert"
      >
        <p>{window.error}</p>
        <Button
          type="button"
          onClick={() => queries.channels.ensure(channelId)}
        >
          Retry messages
        </Button>
      </div>
    );
  if (body && !holding)
    return (
      <>
        <WorkspaceBody body={body} window={window} />
        {failure}
      </>
    );
  if (failure) return failure;
  if (holding || (window.status !== "ready" && !window.rows.length))
    return (
      <div
        className={`${styles.empty} ${styles.timelinePlaceholder} ${styles.timelineLoading}`}
        data-buzz-launch-pending={!cached ? "required" : undefined}
      >
        <MessageLoading />
      </div>
    );
  return (
    <ConversationTimeline
      continuityKey={continuityKey}
      intro={intro}
      trailing={trailing}
      latestRequest={latestRequest}
      viewer={viewer}
      window={window}
      launchPending={
        !cached &&
        !window.error &&
        (window.status === "idle" ||
          window.status === "loading" ||
          (window.status === "ready" && window.freshness === "cached"))
      }
      {...(onOpenThread ? { onOpenThread } : {})}
      revealMessageId={revealMessageId}
      openThreadRootId={openThreadRootId}
      inlineTarget={inlineTarget}
      marksRead={marksRead}
      offerMessageLinks={offerMessageLinks}
      navigation={navigation}
      chatPresentation={solo}
      historyControl={solo ? "scroll" : "button"}
    />
  );
});

function WorkspaceBody({
  body,
  window: { rows, hasMore, historyLimited },
}: {
  body: NonNullable<ConversationWorkspaceProps["body"]>;
  window: ChannelWindow;
}) {
  const { session, ownSoloConversation } = useConversation();
  // Eight ordinary messages already fill the preview, even if every
  // intervening membership event is hidden or grouped with another.
  const tail = useMemo(() => {
    let remaining = WORKSPACE_BODY_RECENT_ROWS;
    for (let i = rows.length - 1; i > 0; i--) {
      if (!rows[i]?.membership && --remaining === 0) return rows.slice(i);
    }
    return rows;
  }, [rows]);
  const owner = ownSoloConversation ? session.viewer : undefined;
  const complete = tail === rows && !hasMore && !historyLimited;
  // Only the initial membership run can contain starting agents. Avoid
  // subscribing a preview to profiles for the whole loaded history.
  const initial = useMemo(() => {
    if (!owner || !complete) return [];
    const first = rows.findIndex((row) => !row.membership);
    return first < 0 ? rows : rows.slice(0, first);
  }, [owner, rows, complete]);
  const profiles = useRowProfiles(session.profiles, initial);
  const agents = useKnownAgentPubkeys(session, profiles);
  const recent = useMemo(() => {
    const visible = withoutStartingAgents(tail, owner, agents, complete);
    return membershipRows(visible).slice(-WORKSPACE_BODY_RECENT_ROWS);
  }, [tail, owner, agents, complete]);
  return body(recent);
}
