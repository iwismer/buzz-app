import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import type { RelaySession } from "../relay/session";
import type { ChannelMessage } from "../relay/contracts";
import type { TypingEntry } from "../relay/typing";
import {
  channelTyping,
  useChannelTypingSubscription,
} from "../relay/use-channel-typing";
import { useChannelActivitySubscription } from "../agents/use-channel-agent-activity";
import { currentActivity, workingRequests } from "../agents/current-activity";
import { localWorkMatchesThread } from "../agents/local-activity";
import { useActivityTypingReplacement } from "../conversation/typing-presentation";
import { effectiveMessageAuthor } from "./activity-groups";

/** A current, rendered activity row owns the live signal for its exact scope. */
export function useActivityIndicator(
  session: RelaySession | undefined,
  row: ChannelMessage,
  eligible: boolean,
  participants?: readonly string[],
  requestId?: string,
) {
  // Only the row that owns the live signal reads it; other rows must not
  // re-render on every typing pulse or activity step.
  const source = eligible ? session?.typing : undefined;
  const activitySource = eligible ? session?.agentActivity : undefined;
  const subscribeTyping = useChannelTypingSubscription(source, row.channelId);
  const subscribeActivity = useChannelActivitySubscription(
    activitySource,
    row.channelId,
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = [subscribeTyping(listener), subscribeActivity(listener)];
      return () => {
        for (const stop of stops) stop();
      };
    },
    [subscribeTyping, subscribeActivity],
  );
  // A step or pulse that leaves the live agents as they were keeps this key,
  // so the row renders again only when what it shows changes.
  const reader = useMemo(
    () =>
      eligible
        ? liveKeyReader({
            source,
            activitySource,
            row,
            participants,
            requestId,
          })
        : idleReader,
    [eligible, source, activitySource, row, participants, requestId],
  );
  // Suspense disconnects layout effects when a visible row suspends. When
  // React reveals the same row again, its reader can cache new snapshots.
  useLayoutEffect(() => {
    reader.open();
    return reader.release;
  }, [reader]);
  const key = useSyncExternalStore(subscribe, reader.read, reader.read);
  const { live, liveAgents } = useMemo(
    () => JSON.parse(key) as LiveSignal,
    [key],
  );
  useActivityTypingReplacement(
    session
      ? {
          session,
          channelId: row.channelId,
          threadRootId: row.threadRootId,
          pubkey: effectiveMessageAuthor(row),
        }
      : undefined,
    live,
    liveAgents,
  );
  return live;
}

/**
 * Reads a row's live key for one eligible scope. React can read the key more
 * than once for one change; the same inputs reuse the last key. Typing
 * elsewhere, or in another thread of a thread row's conversation, keeps the
 * same list, so the key needs no new work for it. React can keep a replaced
 * reader reachable, and can keep a render that read and then suspended, so
 * the reader caches only between `open`, after its commit, and `release`, when
 * its scope is replaced, the row hides or it unmounts. Outside that, it still
 * reads, but keeps nothing.
 */
function liveKeyReader(scope: ReaderScope) {
  const { source, activitySource, row } = scope;
  let caching = false;
  let scoped = noTyping;
  let last = noKey;
  const readTyping = () => {
    const entries = channelTyping(source, row.channelId);
    if (!row.threadRootId) return entries;
    const next = entries.filter(
      (entry) => entry.threadRootId === row.threadRootId,
    );
    if (sameItems(scoped, next)) return scoped;
    if (caching) scoped = next;
    return next;
  };
  return {
    read() {
      const activity = activitySource?.snapshot(row.channelId);
      const typing = readTyping();
      const inputs = [activity, typing];
      if (sameItems(last.inputs, inputs)) return last.key;
      const key = JSON.stringify(liveSignal(activity, typing, scope));
      if (caching) last = { inputs, key };
      return key;
    },
    open() {
      caching = true;
    },
    release() {
      caching = false;
      scoped = noTyping;
      last = noKey;
    },
  };
}

/** Whether a row owns live work or typing now, and the agents whose work is
 * only in its scope. */
function liveSignal(
  activity: ChannelActivity,
  typing: TypingList,
  scope: SignalScope,
): LiveSignal {
  const { row, participants } = scope;
  const represented = new Set(participants ?? [effectiveMessageAuthor(row)]);
  const detail = currentActivity(
    activity,
    typing,
    represented,
    row.channelId,
    row.threadRootId,
  );
  const matches = rootMatcher(scope);
  const owns = requestOwner(activity, scope);
  const liveDetails = [...(detail ?? [])].filter(
    ([agent, value]) =>
      represented.has(agent) && value.roots.some(matches) && owns(agent),
  );
  const liveAgents = liveDetails
    .filter(([, value]) => value.roots.every(matches))
    .map(([agent]) => agent);
  return { live: liveDetails.length > 0, liveAgents };
}

/** Top-level harness work uses its triggering request as the root, while its
 * published channel activity has no thread root. Match that known request,
 * never an arbitrary working thread in the same channel. */
function rootMatcher({ row, requestId }: SignalScope) {
  return (root: string | null | undefined) =>
    root === (row.threadRootId ?? null) ||
    (!row.threadRootId && !!requestId && root === requestId);
}

/** Whether an agent's work in the row's scope is for the row's request. */
function requestOwner(activity: ChannelActivity, scope: SignalScope) {
  const { row, requestId } = scope;
  if (!requestId) return () => true;
  const requestIds = rowRequests(activity, row, requestId);
  return (agent: string) => {
    // Known local requests take precedence over conversation-only typing.
    // Yesterday's last activity row must not represent today's different turn.
    const local = scopedLocalWork(activity, agent, row);
    if (local.length)
      return local.some(
        (work) => requestIds.has(work.messageId) && running(work),
      );
    // Likewise a known remote turn binds to its triggers; only work with no
    // known request falls back to the conversation's scope.
    const turns = workingRequests(
      activity,
      agent,
      row.channelId,
      row.threadRootId,
    ).filter((ids) => ids.length);
    return (
      !turns.length || turns.some((ids) => ids.some((id) => requestIds.has(id)))
    );
  };
}

function scopedLocalWork(
  activity: ChannelActivity,
  agent: string,
  row: ChannelMessage,
) {
  return (activity?.local ?? []).filter(
    (work) =>
      work.agent === agent &&
      work.channelId === row.channelId &&
      (!row.threadRootId || localWorkMatchesThread(work, row.threadRootId)),
  );
}
const running = (work: { state: string }) =>
  work.state === "waiting" || work.state === "working";

/** The requests a row answers. A proven cause (the local run that published
 * this row, or its honored signed claim) outranks a contradictory, possibly
 * flattened, reply link. */
function rowRequests(
  activity: ChannelActivity,
  row: ChannelMessage,
  requestId: string,
) {
  const author = effectiveMessageAuthor(row);
  const proven =
    row.request === requestId ||
    (activity?.local ?? []).some(
      (work) =>
        work.agent === author &&
        work.channelId === row.channelId &&
        work.messageId === requestId &&
        !!work.publishedMessageIds?.includes(row.id),
    );
  return new Set([row.id, requestId, ...(proven ? [] : [row.replyParentId])]);
}

type SignalScope = {
  row: ChannelMessage;
  participants: readonly string[] | undefined;
  requestId: string | undefined;
};
type ReaderScope = SignalScope & {
  source: RelaySession["typing"] | undefined;
  activitySource: RelaySession["agentActivity"] | undefined;
};
type LiveSignal = { live: boolean; liveAgents: string[] };
type ChannelActivity = Parameters<typeof currentActivity>[0];
type TypingList = readonly TypingEntry[];
const idleKey = JSON.stringify({ live: false, liveAgents: [] });
const noTyping: TypingList = [];
const noKey = { inputs: [] as readonly unknown[], key: idleKey };
const idleReader: ReturnType<typeof liveKeyReader> = {
  read: () => idleKey,
  open() {},
  release() {},
};
/** The same items, by identity, in the same order. */
const sameItems = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((item, i) => Object.is(item, b[i]));
