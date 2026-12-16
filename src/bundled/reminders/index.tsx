import { useSyncExternalStore } from "react";
import type { PluginModule } from "../../plugins/api";
import type { RelaySession } from "../../features/relay/session";
import type { Reminder, Reminders } from "../../features/relay/reminders";
import type { OpenTarget } from "../../features/navigation/targets";
import { plainText } from "../../features/markdown/plain-text";
import { CountBadge } from "../../shared/design-system/ui/CountBadge";
import {
  AlarmIcon,
  BookmarkFilledIcon,
  BookmarkIcon,
} from "../../shared/design-system/icons/index";
import {
  countDue,
  dueSince,
  navigableTarget,
  nextDelay,
  nowSeconds,
  savedForMessages,
} from "./model";
import { RemindEditor, RemindMenu } from "./RemindMenu";
import { RemindersPage } from "./RemindersPage";
import { SaveToggle } from "./SaveToggle";
import { suggestFor } from "./suggest";
import type { Decisions } from "../../features/decisions/service";
import type { ChannelMessage } from "../../features/relay/contracts";
import { canMarkMessageUnread } from "../../features/messages/MessageManagement";
import styles from "./Reminders.module.css";
import { noState, noSubscribe, scopeOf, useReminders } from "./react";
import { savedItemAddTool } from "./tools";

export const inject = [
  "pages",
  "relay",
  "navigation",
  "conversation",
  "notifications",
];

// The last check time per `<origin>:<viewer>`, so reminders that came due
// while the app was closed notify on the next launch.
const CHECKED_KEY = "buzz-reminders-checked.v1";
/** Labels change by the minute, so half a minute keeps them current. */
const PAGE_TICK_MS = 30_000;
const storage = () =>
  typeof localStorage === "undefined" ? undefined : localStorage;
function readChecked(scope: string) {
  try {
    const raw = storage()?.getItem(`${CHECKED_KEY}:${scope}`);
    return raw && /^\d{1,12}$/.test(raw) ? Number(raw) : undefined;
  } catch {
    return undefined;
  }
}
function writeChecked(scope: string, at: number) {
  try {
    storage()?.setItem(`${CHECKED_KEY}:${scope}`, String(at));
  } catch {
    // The in-memory time still prevents repeats while this window runs.
  }
}

/** Whether a save in this channel goes to the decisions provider for a
 * label. Direct messages, Solo chats and system channels stay on the device,
 * and so does a channel not in the list yet or whose metadata hasn't arrived
 * (its type is unknown until then): their saves are filed by hand. */
export function suggestsIn(session: RelaySession, channelId: string) {
  const channel = session.channels
    .list()
    .channels.find((item) => item.id === channelId);
  return (
    channel !== undefined &&
    !channel.metadataPending &&
    !["dm", "solo", "system"].includes(channel.channelType ?? "stream")
  );
}

export const apply: PluginModule["apply"] = (ctx) => {
  const relay = ctx.relay;
  // Where agents run here, they can save to their owner's list.
  ctx.inject(["agents"], ({ agents }) => {
    agents.addTool(savedItemAddTool((key) => agents.relay(key)));
  });
  // Checks, and a tick while the page is open, advance `now` for the badge and
  // page.
  let now = nowSeconds();
  const clock = new Set<() => void>();
  const subscribeClock = (listener: () => void) => {
    clock.add(listener);
    return () => void clock.delete(listener);
  };
  const readClock = () => now;
  const tick = () => {
    now = nowSeconds();
    for (const listener of clock) listener();
  };
  // The page's relative due and done labels age without a due-time event, so
  // the clock also ticks while the page is open.
  const subscribePageClock = (listener: () => void) => {
    const off = subscribeClock(listener);
    const timer = setInterval(tick, PAGE_TICK_MS);
    return () => {
      clearInterval(timer);
      off();
    };
  };
  const notify = ctx.notifications.register({
    id: "reminders",
    label: "Reminders",
  });
  const page = { pluginId: "buzz.reminders", pageId: "reminders" };

  ctx.effect(() => {
    // Per community, across sessions: reminders due at or before the baseline
    // (the saved time when first bound) stay on the page; any later due time
    // notifies once, however late its reminder arrives. `notified` holds the
    // keys shown since the baseline.
    const baselines = new Map<string, number>();
    const notified = new Map<string, Set<string>>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let bound: Reminders | undefined;
    let boundScope = "";
    let unbind: (() => void) | undefined;
    const check = () => {
      clearTimeout(timer);
      tick();
      const connection = relay.snapshot();
      // Only the session this window was bound for may advance it.
      if (
        !bound ||
        connection.status !== "ready" ||
        connection.session.reminders !== bound
      )
        return;
      const { hydrated, reminders } = bound.snapshot();
      // Nothing notifies before the first page of a history read lands; later
      // pages notify as they arrive, and the saved time below waits for `ready`.
      if (!hydrated) return;
      // Notification access is judged against the channel list, so hold the
      // window until a full roster read has verified it rather than spend it
      // on refusals for channels that are not listed yet.
      const list = connection.session.channels.list();
      if (
        list.status !== "ready" ||
        connection.session.live.snapshot().roster.state !== "verified"
      )
        return;
      const scope = scopeOf(connection);
      const baseline = baselines.get(boundScope) ?? now;
      const shown = notified.get(boundScope) ?? new Set<string>();
      notified.set(boundScope, shown);
      const keyOf = (reminder: Reminder) =>
        `${reminder.id}:${reminder.notBefore}`;
      // Every reminder notification opens in the community it came from.
      if (scope) {
        const { channels } = list;
        const home: OpenTarget = { version: 1, kind: "page", ...page, scope };
        for (const reminder of dueSince(reminders, baseline, now)) {
          const sourceKey = keyOf(reminder);
          if (shown.has(sourceKey)) continue;
          shown.add(sourceKey);
          const message = navigableTarget(reminder);
          const channel =
            message && channels.find((item) => item.id === message.channelId);
          const target: OpenTarget = message
            ? {
                version: 1,
                kind: "conversation",
                scope,
                channelId: message.channelId,
                messageId: message.eventId,
              }
            : home;
          const alert = (to: OpenTarget) =>
            notify.submit({
              sourceKey,
              target: to,
              title:
                channel && channel.channelType !== "dm" && channel.name
                  ? `Reminder due · #${channel.name}`
                  : "Reminder due",
              body:
                [
                  plainText(reminder.target?.preview ?? "", {
                    storedPreview: true,
                  }),
                  plainText(reminder.note ?? ""),
                ].find(Boolean) || "A reminder is waiting",
            });
          // Access refuses the message when the viewer isn't in its channel, so
          // that reminder opens Reminders instead of never alerting. The retry
          // follows any refusal, so it relies on every other one refusing the
          // page too: a closed service, a missing or different viewer, a stale
          // category, the `seen` key (it ignores the target kind), the pending
          // cap, the development pause, alerts or this category off, and the
          // Focus gate; denied permission drops both at delivery. So a page
          // alert appears only when access refused the message. A future gate
          // that allows pages but blocks conversations would be routed around.
          void alert(target)
            .then((admitted) => admitted || !message || alert(home))
            .catch(() => {});
        }
      }
      // The saved time is what the next launch treats as seen, so it moves only
      // while the live connection is up and the latest read started during that
      // connection, succeeded, and has none pending (`ready`), or the list was
      // complete at the drop and this connection's continuous replay carried
      // every edit since. Reads made before the first connection, or before or
      // during an outage, never count, since live events could not reach them.
      // Limit: a reminder decoded after the saved time passed its due time
      // still notifies this session via `notified`, but is lost if the app
      // quits before then.
      const read = bound.snapshot();
      if (
        read.status === "ready" &&
        read.error === undefined &&
        connection.session.live.snapshot().status === "connected"
      ) {
        writeChecked(boundScope, now);
      }
      // After sleep the timer fires late; the baseline still covers the gap.
      const delay = nextDelay(reminders, now);
      if (delay !== undefined) timer = setTimeout(check, delay);
    };
    const bind = () => {
      const connection = relay.snapshot();
      const next =
        connection.status === "ready"
          ? connection.session.reminders
          : undefined;
      if (next !== bound) {
        unbind?.();
        bound = next;
        boundScope = connection.scope ?? "";
        if (next && !baselines.has(boundScope)) {
          const checked = readChecked(boundScope) ?? nowSeconds();
          baselines.set(boundScope, checked);
          writeChecked(boundScope, checked);
        }
        const offReminders = next?.subscribe(check);
        const offLive =
          next && connection.status === "ready"
            ? connection.session.live.subscribe(check)
            : undefined;
        unbind = () => {
          offReminders?.();
          offLive?.();
        };
        void next?.refresh();
        check();
      }
    };
    const stop = relay.subscribe(bind);
    bind();
    return () => {
      stop();
      unbind?.();
      clearTimeout(timer);
    };
  });

  function Badge() {
    const { state } = useReminders(relay);
    const at = useSyncExternalStore(subscribeClock, readClock, readClock);
    const due = countDue(state.reminders, at);
    return <CountBadge count={due} label={`${due} due`} />;
  }

  ctx.pages.register({
    id: "reminders",
    title: "Saved",
    layout: "workspace",
    primary: true,
    badge: Badge,
    component: () => (
      <RemindersPage
        relay={relay}
        navigator={ctx.navigation}
        clock={{ subscribe: subscribePageClock, read: readClock }}
      />
    ),
  });

  // Saves are filed by the decisions provider while one can answer; without
  // one, or when it fails, they stay unlabeled under All. Not in `inject`,
  // where a device without a provider would fail its startup.
  let decisions: Decisions | undefined;
  ctx.inject(["decisions", "decisionsAnswerable"], (scope) => {
    scope.effect(() => {
      decisions = scope.decisions;
      return () => {
        decisions = undefined;
      };
    });
  });
  /** Files a new save under the suggested label, written after the save so
   * saving never waits on the model. */
  const file =
    (session: RelaySession, message: ChannelMessage) => (id: string) => {
      const reminders = session.reminders;
      const item = reminders?.snapshot().reminders.find((r) => r.id === id);
      if (!decisions || !reminders || !item) return;
      if (!suggestsIn(session, message.channelId)) return;
      const connection = relay.snapshot();
      void suggestFor(decisions, {
        content: message.content,
        own: message.authorId === session.viewer,
        dated: item.notBefore !== undefined,
        community:
          connection.session === session ? connection.origin : undefined,
      })
        .then(
          (suggestion) =>
            suggestion && reminders.suggest(id, item.eventId, suggestion),
        )
        .catch(() => {
          // The save stands unlabeled; the user can still file it by hand.
        });
    };
  function SaveAction(props: Parameters<typeof SaveToggle>[0]) {
    return (
      <SaveToggle {...props} onSaved={file(props.session, props.message)} />
    );
  }
  function SaveUnreadAction(props: Parameters<typeof SaveToggle>[0]) {
    return (
      <SaveToggle
        {...props}
        markUnread
        onSaved={file(props.session, props.message)}
      />
    );
  }
  function RemindAction(props: Parameters<typeof RemindMenu>[0]) {
    return (
      <RemindMenu {...props} onSaved={file(props.session, props.message)} />
    );
  }
  function RemindPopover(props: Parameters<typeof RemindEditor>[0]) {
    return (
      <RemindEditor {...props} onSaved={file(props.session, props.message)} />
    );
  }

  /** A saved message's mark: an alarm while it has a due time. */
  function Marker({
    message,
    session,
  }: {
    message: { id: string };
    session: RelaySession;
  }) {
    const reminders = session.reminders;
    const state = useSyncExternalStore(
      reminders?.subscribe ?? noSubscribe,
      reminders?.snapshot ?? noState,
      reminders?.snapshot ?? noState,
    );
    const saved = savedForMessages(state).get(message.id);
    if (!saved) return null;
    const dated = saved.some((item) => item.notBefore !== undefined);
    const label = dated ? "Saved with a reminder" : "Saved";
    const Icon = dated ? AlarmIcon : BookmarkFilledIcon;
    return (
      <span
        className={styles.marker}
        role="img"
        title={label}
        aria-label={label}
      >
        <Icon size={14} aria-hidden="true" />
      </span>
    );
  }

  const isSaved = (message: { id: string }, session: RelaySession) =>
    !!session.reminders &&
    savedForMessages(session.reminders.snapshot()).has(message.id);
  // Rows read the saved state again whenever the ready session's list changes.
  const subscribeSaved = (listener: () => void) => {
    let bound: Reminders | undefined;
    let off: (() => void) | undefined;
    const bind = () => {
      const connection = relay.snapshot();
      const next =
        connection.status === "ready"
          ? connection.session.reminders
          : undefined;
      if (next === bound) return;
      off?.();
      bound = next;
      off = next?.subscribe(listener);
      if (stop) listener();
    };
    let stop: (() => void) | undefined;
    bind();
    stop = relay.subscribe(bind);
    return () => {
      stop?.();
      off?.();
    };
  };

  ctx.conversation.registerMessageAction({
    id: "save",
    title: "Save",
    placement: "toolbar",
    order: -1,
    icon: ({ pressed }) =>
      pressed ? (
        <BookmarkFilledIcon size={16} aria-hidden="true" />
      ) : (
        <BookmarkIcon size={16} aria-hidden="true" />
      ),
    matches: (_message, session) => !!session.reminders,
    pressed: isSaved,
    subscribe: subscribeSaved,
    component: SaveAction,
    marker: Marker,
  });

  ctx.conversation.registerMessageAction({
    id: "save-unread",
    title: "Save and mark unread",
    group: "primary",
    icon: () => <BookmarkIcon size={16} aria-hidden="true" />,
    // Only messages the host's Mark as unread accepts, so the mark can't fail
    // after the save lands.
    matches: (message, session) =>
      !!session.reminders && canMarkMessageUnread(message, session),
    component: SaveUnreadAction,
  });

  ctx.conversation.registerMessageAction({
    id: "remind-me",
    title: "Remind me",
    group: "primary",
    placement: "menu",
    matches: (_message, session) => !!session.reminders,
    component: RemindAction,
    popover: { title: "Add a note or custom time", component: RemindPopover },
  });
};
