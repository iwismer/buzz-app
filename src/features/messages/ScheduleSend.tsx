import {
  useEffect,
  useEffectEvent,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { dueDateLabel } from "../../bundled/reminders/model";
import type {
  ScheduledSend,
  ScheduledSendReason,
  ScheduledSends,
} from "../relay/scheduled-sends";
import { keptGroups } from "../relay/scheduled-sends";
import { writeClipboardText } from "../../shared/clipboard";
import { formatTime } from "../../shared/datetime";
import {
  ClockIcon,
  ClockUpIcon,
  DotsThreeIcon,
  SendIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { DateTimePicker } from "../../shared/design-system/ui/DateTimePicker";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import {
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSection,
  MenuTrailing,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { NavigationCard } from "../../shared/design-system/ui/NavigationItem";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTitle,
} from "../../shared/design-system/ui/Popover";
import type { RelaySession } from "../relay/session";
import { ComposerSheet } from "./ComposerSheet";
import { useComposerHost, useComposerScope } from "./composer-overlay";
import { MessageListRow } from "./MessageListRow";
import { schedulePresets } from "./schedule-presets";
import { ScheduledMessages } from "./ScheduledMessages";
import styles from "./ScheduleSend.module.css";

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** The toast feedback a list gives, with an optional action such as Undo. */
export type ScheduledNotify = (
  title: string,
  tone: "success" | "error" | "info",
  action?: { label: string; onClick(): void },
) => void;

/** "today at 11:19 AM", "Friday at 9:00 AM", "Dec 14 at 9:00 AM": a send
 * time as it reads inside a sentence. */
export function sendTimePhrase(at: number, now = nowSeconds()) {
  const label = dueDateLabel(at, now);
  return /^(Today|Tomorrow|Yesterday) /.test(label)
    ? `${label[0]?.toLowerCase() ?? ""}${label.slice(1)}`
    : label;
}

/** The local time zone's everyday name ("Eastern Time"), or its zone id. */
function zoneName(at: Date) {
  for (const timeZoneName of ["longGeneric", "short"] as const) {
    try {
      const name = new Intl.DateTimeFormat([], { timeZoneName })
        .formatToParts(at)
        .find((part) => part.type === "timeZoneName")?.value;
      if (name) return name;
    } catch {
      // An older engine without this style tries the next one.
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

const STEP_MINUTES = 15;

/** An hour from now, on the next whole `STEP_MINUTES`. */
function defaultTime(now: number) {
  const date = new Date((now + 3600) * 1000);
  const minutes = date.getMinutes() + (date.getSeconds() ? 1 : 0);
  date.setMinutes(Math.ceil(minutes / STEP_MINUTES) * STEP_MINUTES, 0, 0);
  return date;
}

/** Choose a send time, inside a popover anchored to the control that asked. */
export function SchedulePopover({
  anchor,
  side = "top",
  open,
  onOpenChange,
  title,
  confirmLabel,
  initial,
  maxAhead,
  confirm,
}: {
  anchor: Element | null;
  /** Where it opens from its anchor: above the composer, beside a row. */
  side?: "top" | "left";
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  confirmLabel: string;
  /** Kept to the second when it is still in range and left untouched. */
  initial?: number | undefined;
  maxAhead: number;
  /** Closes on success; a thrown error stays in the popover. */
  confirm(at: number): Promise<void> | void;
}) {
  return (
    <PopoverRoot open={open} onOpenChange={onOpenChange}>
      <PopoverPopup
        anchor={anchor}
        side={side}
        align={side === "top" ? "start" : "center"}
        size="fit"
        data-schedule-popover=""
      >
        <ScheduleTimeForm
          title={title}
          confirmLabel={confirmLabel}
          initial={initial}
          maxAhead={maxAhead}
          close={() => onOpenChange(false)}
          confirm={confirm}
        />
      </PopoverPopup>
    </PopoverRoot>
  );
}

function ScheduleTimeForm({
  title,
  confirmLabel,
  initial,
  maxAhead,
  close,
  confirm,
}: {
  title: string;
  confirmLabel: string;
  initial?: number | undefined;
  maxAhead: number;
  close(): void;
  confirm(at: number): Promise<void> | void;
}) {
  const [opened] = useState(nowSeconds);
  const [value, setValue] = useState(() =>
    initial !== undefined && initial > opened && initial <= opened + maxAhead
      ? new Date(initial * 1000)
      : defaultTime(opened),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const min = new Date((opened + 60) * 1000);
  const max = new Date((opened + maxAhead) * 1000);
  const at = Math.floor(value.getTime() / 1000);
  const now = nowSeconds();
  const valid = at > now && at <= now + maxAhead;
  const submit = async () => {
    if (!valid || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await confirm(at);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setPending(false);
    }
  };
  return (
    <form
      className={styles.picker}
      onSubmit={(event) => {
        event.preventDefault();
        // Opened from inside a composer, its submit must not reach the
        // composer's form through the portal and send the draft.
        event.stopPropagation();
        void submit();
      }}
    >
      <PopoverTitle>{title}</PopoverTitle>
      <DateTimePicker
        value={value}
        onChange={(next) => {
          setValue(next);
          setError(undefined);
        }}
        min={min}
        max={max}
        step={STEP_MINUTES}
        label="Send"
        disabled={pending}
      />
      <p role="status" className={`text-body-sm text-subtle ${styles.summary}`}>
        {valid
          ? `Sends ${value.toLocaleString([], {
              weekday: "short",
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            })} · ${zoneName(value)}`
          : `Choose a time in the future, within ${Math.floor(maxAhead / 86_400)} days.`}
      </p>
      {error && (
        <p role="alert" className="text-body-sm text-danger">
          {error}
        </p>
      )}
      <div className={styles.pickerActions}>
        <Button size="sm" disabled={pending} onClick={close}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          variant="prominent"
          loading={pending}
          disabled={pending || !valid}
        >
          {confirmLabel}
        </Button>
      </div>
    </form>
  );
}

export function useScheduled(scheduled: ScheduledSends) {
  return useSyncExternalStore(scheduled.subscribe, scheduled.snapshot);
}

/** The first read of a session's schedules happens once, on demand. */
const loaded = new WeakSet<ScheduledSends>();

const REASONS: Record<ScheduledSendReason, string> = {
  not_permitted: "You can no longer post in this conversation.",
  restricted: "You were timed out when it was due.",
  archived: "The conversation was archived.",
  attachment: "An attachment was no longer available.",
  rejected: "The community refused it.",
  banned: "You were banned from this community.",
  disconnected: "Your access to this community ended.",
  channel_deleted: "The conversation was deleted.",
};

/** Still to send, or ended without sending and not yet recovered. */
export function needsAttention(item: ScheduledSend) {
  return (
    (["pending", "overdue", "failed", "missed"].includes(item.state) ||
      (item.state === "unknown" && !!item.message)) &&
    !item.recovered
  );
}

/** Ended without sending, and not yet scheduled again. */
export function notSent(item: ScheduledSend) {
  return (
    needsAttention(item) && item.state !== "pending" && item.state !== "overdue"
  );
}

/** Soonest first; those without a send time last. */
export function bySendTime(a: ScheduledSend, b: ScheduledSend) {
  return (
    (a.sendAt ?? Number.MAX_SAFE_INTEGER) -
      (b.sendAt ?? Number.MAX_SAFE_INTEGER) || b.createdAt - a.createdAt
  );
}

/** Those that didn't send first, then the rest under their local day
 * ("Today", "Friday"), already in send order. */
function groupsOf(items: ScheduledSend[], now: number) {
  const groups: { day: string; items: ScheduledSend[] }[] = [];
  const failed = items.filter(notSent);
  if (failed.length) groups.push({ day: "Not sent", items: failed });
  for (const item of items) {
    if (notSent(item)) continue;
    const day =
      item.sendAt === undefined
        ? "No send time"
        : dueDateLabel(item.sendAt, now).replace(/ at .*$/, "");
    const last = groups.at(-1);
    if (last?.day === day && last.items[0] && !notSent(last.items[0]))
      last.items.push(item);
    else groups.push({ day, items: [item] });
  }
  return groups;
}

/** Why it didn't send, under its row. */
function problemOf(item: ScheduledSend) {
  switch (item.state) {
    case "missed":
      return "The community couldn't send it on time.";
    case "failed":
      return item.reason
        ? REASONS[item.reason]
        : "The community didn't send it.";
    case "unknown":
      return "Status unknown. Check the conversation.";
    default:
      return undefined;
  }
}

/** Its state in the row's time slot: the send time while it waits. */
function stateLabel(item: ScheduledSend, now: number, failedGroup: boolean) {
  if (item.unconfirmed) return "Saving…";
  switch (item.state) {
    case "pending":
      if (item.sendAt === undefined) return "Scheduled";
      return item.sendAt <= now ? "Sending…" : formatTime(item.sendAt);
    case "overdue":
      return "Sending…";
    case "sent":
      return "Sent";
    case "cancelled":
      return "Cancelled";
    default:
      // Under "Not sent", the row says when it was due.
      return failedGroup && item.sendAt !== undefined
        ? dueDateLabel(item.sendAt, now)
        : "Not sent";
  }
}

function conversationSchedules(
  schedules: readonly ScheduledSend[],
  channelId: string,
  rootId?: string,
) {
  return schedules
    .filter(
      (item) =>
        item.channelId === channelId &&
        (rootId ? item.rootId === rootId : !item.rootId),
    )
    .sort(bySendTime);
}

/**
 * The schedule-send trigger in the composer toolbar: a few clock-time
 * suggestions, or a day and time picked beside the button.
 */
export function ScheduleSend({
  scheduled,
  channelId,
  rootId,
  disabled,
  onSchedule,
}: {
  scheduled: ScheduledSends;
  channelId: string;
  rootId?: string;
  /** Scheduling the current draft is not possible right now. */
  disabled: boolean;
  onSchedule(at: number): void;
}) {
  const state = useScheduled(scheduled);
  const [custom, setCustom] = useState(false);
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const { limits } = scheduled;
  const [, tick] = useState(0);
  const here = conversationSchedules(state.schedules, channelId, rootId);
  const accepting = scheduled.limits.accepting;
  useEffect(() => {
    if (!loaded.has(scheduled)) {
      loaded.add(scheduled);
      void scheduled.refresh();
      return;
    }
    if (channelId && !scheduled.limits.accepting) void scheduled.refresh();
  }, [scheduled, channelId]);
  useEffect(() => {
    if (accepting) return;
    const onFocus = () => void scheduled.refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void scheduled.refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [scheduled, accepting]);
  // Fallback poll a minute after a message here is due, then on each minute
  // after that until its release window has passed, in case a live status
  // frame is missed. The times follow from the rows, so re-renders never
  // postpone one.
  const at = nowSeconds();
  const next = here.reduce((soonest, item) => {
    if (
      (item.state !== "pending" && item.state !== "overdue") ||
      item.sendAt === undefined
    )
      return soonest;
    const due = item.sendAt + 60;
    const read = at < due ? due : due + 60 * (Math.floor((at - due) / 60) + 1);
    return read <= due + scheduled.limits.window
      ? Math.min(soonest, read)
      : soonest;
  }, Number.POSITIVE_INFINITY);
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const delay = Math.min(
      Math.max((next - nowSeconds()) * 1000, 1000),
      2 ** 31 - 1,
    );
    const timer = setTimeout(() => {
      tick((value) => value + 1);
      void scheduled.refresh();
    }, delay);
    return () => clearTimeout(timer);
  }, [next, scheduled]);
  const pendingCount = state.schedules.filter(
    (item) => item.state === "pending",
  ).length;
  const full = pendingCount >= limits.maxPending;
  // Suggestions count from when the menu opens, not from the last render: a
  // draft can sit idle for hours.
  const [openedAt, setOpenedAt] = useState(() => new Date());
  const presets = schedulePresets(openedAt, limits.maxAhead);
  const blocked = !limits.accepting
    ? "Scheduling is turned off in this community right now."
    : full
      ? `You have the most scheduled messages this community allows (${limits.maxPending}).`
      : undefined;
  const cannotSchedule = disabled || !!blocked;
  return (
    <>
      <span className={styles.divider} aria-hidden="true" />
      <MenuRoot onOpenChange={(open) => open && setOpenedAt(new Date())}>
        <MenuTrigger
          disabled={cannotSchedule}
          render={
            <IconButton
              ref={setTrigger}
              size="sm"
              aria-label="Schedule send"
              title={blocked ?? "Schedule send"}
              focusableWhenDisabled={!!blocked || undefined}
              icon={<ClockUpIcon size={16} />}
            />
          }
        />
        <MenuPopup align="start">
          <MenuSection>
            <MenuGroupLabel>Schedule send</MenuGroupLabel>
            {presets.map((preset) => (
              <MenuItem
                key={preset.label}
                disabled={cannotSchedule}
                // From now, even if the menu stayed open a while.
                onClick={() =>
                  onSchedule(
                    schedulePresets(new Date(), limits.maxAhead).find(
                      (fresh) => fresh.label === preset.label,
                    )?.at ?? preset.at,
                  )
                }
              >
                {preset.label}
                <MenuTrailing>{preset.hint}</MenuTrailing>
              </MenuItem>
            ))}
          </MenuSection>
          <MenuSection>
            <MenuItem
              disabled={cannotSchedule}
              // The menu hands focus back to its button first, then the
              // picker opens beside it.
              onClick={() => requestAnimationFrame(() => setCustom(true))}
            >
              Pick date & time…
            </MenuItem>
          </MenuSection>
        </MenuPopup>
      </MenuRoot>
      <SchedulePopover
        anchor={trigger}
        open={custom}
        onOpenChange={setCustom}
        title="Schedule send"
        confirmLabel="Schedule"
        maxAhead={limits.maxAhead}
        confirm={(scheduledAt) => {
          setCustom(false);
          onSchedule(scheduledAt);
        }}
      />
    </>
  );
}

/** "2 scheduled · Next today at 11:19 AM", or what didn't send first. */
function barSummary(visible: ScheduledSend[], now: number) {
  const failed = visible.filter(notSent).length;
  const waiting = visible.length - failed;
  const next = visible.find(
    (item) => item.state === "pending" && item.sendAt !== undefined,
  );
  const when =
    next?.sendAt !== undefined
      ? ` · ${waiting === 1 ? "Sends" : "Next"} ${sendTimePhrase(next.sendAt, now)}`
      : "";
  return {
    failed: failed ? `${failed} not sent` : "",
    waiting: waiting ? `${waiting} scheduled${failed ? "" : when}` : "",
  };
}

/**
 * One quiet line above the composer while this conversation has scheduled
 * messages; it opens them in a sheet over the composer.
 */
export function ComposerScheduledBar({
  scheduled,
  channelId,
  rootId,
  notify,
  session,
}: {
  scheduled: ScheduledSends;
  session: RelaySession;
  channelId: string;
  rootId?: string;
  notify: ScheduledNotify;
}) {
  const state = useScheduled(scheduled);
  const view = useComposerScope();
  const [open, setOpen] = useState(false);
  // Finding the host reads layout, so measure only while the list needs it.
  const host = useComposerHost(open ? view?.handle : undefined);
  const here = conversationSchedules(state.schedules, channelId, rootId);
  const visible = here.filter(needsAttention);
  if (!visible.length && !open) return null;
  const summary = barSummary(visible, nowSeconds());
  const setOpenList = (next: boolean) => {
    setOpen(next);
    if (next) void scheduled.refresh();
  };
  const list = (
    <>
      {state.error && (
        <p role="alert" className="text-body-sm text-danger">
          {state.error}
        </p>
      )}
      <ScheduledMessages
        session={session}
        // As on the Scheduled page: a dismissed or scheduled-again row leaves.
        // A retry that fails lifts its mark, so the row comes back.
        items={here.filter(needsAttention)}
        scheduled={scheduled}
        unavailable={state.unavailable === true}
        loading={state.status === "loading"}
        empty="Nothing is scheduled in this conversation."
        frame="none"
        notify={notify}
        edit={(item) => {
          setOpen(false);
          requestScheduledEdit(item);
        }}
      />
    </>
  );
  return (
    <>
      {visible.length > 0 && (
        <div className={styles.bar} data-scheduled-bar="">
          <Button
            type="button"
            variant="ghost"
            size="inline"
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpenList(true)}
          >
            <ClockIcon size={12} aria-hidden="true" />
            <span className={styles.barText}>
              {summary.failed && (
                <span className="text-danger">{summary.failed}</span>
              )}
              {summary.failed && summary.waiting && " · "}
              {summary.waiting}
              {summary.failed && " · Review"}
            </span>
          </Button>
        </div>
      )}
      {open &&
        (host ? (
          <ComposerSheet
            open
            onOpenChange={setOpenList}
            host={host}
            title="Scheduled messages"
            list
            scrollBehind={view?.rootId === undefined}
          >
            <div className={styles.sheet}>{list}</div>
          </ComposerSheet>
        ) : (
          <Dialog open onOpenChange={setOpenList} title="Scheduled messages">
            {list}
          </Dialog>
        ))}
    </>
  );
}

let editRequest: ScheduledSend | undefined;
const editListeners = new Set<() => void>();
/** How long a request waits for its conversation's composer to mount. */
const EDIT_REQUEST_MS = 5_000;

/** Asks the composer of the message's conversation to load it for editing.
 * A request no composer takes soon is dropped, so it never takes over a
 * composer opened later. */
export function requestScheduledEdit(item: ScheduledSend) {
  editRequest = item;
  for (const listener of editListeners) listener();
  if (editRequest === item)
    setTimeout(() => {
      if (editRequest === item) editRequest = undefined;
    }, EDIT_REQUEST_MS);
}

/** The composer for this conversation takes a waiting edit request, now or
 * once it mounts. */
export function useScheduledEditRequest(
  channelId: string,
  rootId: string | undefined,
  start: (item: ScheduledSend) => void,
) {
  const take = useEffectEvent(() => {
    const item = editRequest;
    if (!item || item.channelId !== channelId || item.rootId !== rootId) return;
    editRequest = undefined;
    start(item);
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: A composer that moves to the requested conversation takes its edit.
  useEffect(() => {
    const listener = () => take();
    listener();
    editListeners.add(listener);
    return () => {
      editListeners.delete(listener);
    };
  }, [channelId, rootId]);
}

/** Who or where a row is shown as: its conversation on the page, or you. */
export type ScheduledRowIdentity = Readonly<{
  avatar: ReactNode;
  title: string;
  /** Read out with the row, such as "Design, thread". */
  where?: string | undefined;
  thread?: boolean | undefined;
}>;

/** Rows in send order: those that didn't send first, then by local day. */
export function ScheduledList({
  items,
  scheduled,
  unavailable,
  loading,
  empty,
  frame = "card",
  notify,
  identity,
  line,
  open,
  edit,
}: {
  items: ScheduledSend[];
  scheduled: ScheduledSends;
  unavailable: boolean;
  loading: boolean;
  /** Says how to schedule one when there is none. */
  empty: string;
  /** `none` inside a surface that already frames the list. */
  frame?: "card" | "none";
  notify: ScheduledNotify;
  identity(item: ScheduledSend): ScheduledRowIdentity;
  /** The message's one-line preview. */
  line(item: ScheduledSend): string;
  /** Opens its conversation, when the list spans conversations. */
  open?(item: ScheduledSend): void;
  /** Loads the message into its conversation's composer. */
  edit(item: ScheduledSend): void;
}) {
  const now = nowSeconds();
  return (
    <LoadingRegion
      pending={loading}
      label="Loading scheduled messages…"
      statusVisibility={loading && !items.length ? "visible" : "screen-reader"}
    >
      {items.length ? (
        <div className={styles.groups}>
          {groupsOf(items, now).map(({ day, items }) => (
            <section key={day} aria-label={day} className={styles.group}>
              <h3
                className={`text-caption ${day === "Not sent" ? "text-danger" : "text-subtle"} ${styles.day}`}
              >
                {day}
              </h3>
              <ul className={styles.list}>
                {items.map((item) => (
                  <ScheduledRow
                    key={item.id}
                    item={item}
                    now={now}
                    scheduled={scheduled}
                    unavailable={unavailable}
                    notify={notify}
                    identity={identity(item)}
                    line={line(item)}
                    failedGroup={day === "Not sent"}
                    // One without a known conversation has nowhere to open.
                    {...(open && item.channelId
                      ? { open: () => open(item) }
                      : {})}
                    edit={() => edit(item)}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      ) : loading ? null : (
        <EmptyState
          icon={<ClockIcon size={24} />}
          title="No scheduled messages"
          description={empty}
          frame={frame}
        />
      )}
    </LoadingRegion>
  );
}

function ScheduledRow({
  item,
  now,
  scheduled,
  unavailable,
  notify,
  identity,
  line,
  failedGroup,
  open,
  edit,
}: {
  item: ScheduledSend;
  now: number;
  scheduled: ScheduledSends;
  unavailable: boolean;
  notify: ScheduledNotify;
  identity: ScheduledRowIdentity;
  line: string;
  failedGroup: boolean;
  open?(): void;
  edit(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [picking, setPicking] = useState<"reschedule" | "again">();
  const [more, setMore] = useState<HTMLElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const { accepting } = scheduled.limits;
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const message = item.message;
  const text = message?.content;
  const pending = item.state === "pending" && !item.unconfirmed;
  // The relay decides whether one past due, or of unknown outcome, still holds.
  // Without a valid NIP-SL descriptor, no kind:30360 (including cancel) may be sent.
  const cancellable =
    !unavailable &&
    (pending ||
      ((item.state === "overdue" || item.state === "unknown") &&
        !item.unconfirmed));
  const recoverable =
    accepting &&
    (item.state === "failed" ||
      item.state === "missed" ||
      item.state === "unknown") &&
    !item.recovered &&
    !!text;
  const editable = pending && accepting && !!message;
  // One that can no longer send leaves the list on this device.
  const dismissable =
    (item.state === "failed" || item.state === "missed") && !item.recovered;
  const problem = error ?? problemOf(item);
  const state = stateLabel(item, now, failedGroup);
  const preview =
    text === undefined ? "Message text is no longer available." : line;
  // A list spanning conversations opens the message's; inside its own
  // conversation, the row edits it.
  const activate = open ?? (editable ? edit : undefined);
  const label = [
    open
      ? `Open ${identity.where ?? "conversation"}`
      : editable
        ? `Edit scheduled message${identity.where ? ` in ${identity.where}` : ""}`
        : `Scheduled message${identity.where ? ` in ${identity.where}` : ""}`,
    `: ${preview}. ${state}`,
    problemOf(item) ? ` ${problemOf(item)}` : "",
  ].join("");
  const cancel = () => {
    const sendAt = item.sendAt;
    // Undo puts back the same message at the same time, while that is ahead.
    const undo =
      message && sendAt !== undefined && sendAt > nowSeconds() + 60
        ? () =>
            void scheduled
              .schedule(
                {
                  kind: 9,
                  content: message.content,
                  tags: message.tags.map((tag) => [...tag]),
                  // It keeps its groups, checked again by id, as an edit
                  // keeps them.
                  ...(keptGroups(message).length
                    ? { groups: keptGroups(message) }
                    : {}),
                },
                Math.max(sendAt, nowSeconds() + 60),
              )
              .then(
                () => notify("Scheduled message restored", "success"),
                (reason: unknown) =>
                  notify(
                    reason instanceof Error
                      ? reason.message
                      : "Couldn't restore the scheduled message.",
                    "error",
                  ),
              )
        : undefined;
    void run(() => scheduled.cancel(item.id)).then(
      (done) =>
        done &&
        notify(
          "Scheduled message cancelled",
          "success",
          undo && { label: "Undo", onClick: undo },
        ),
    );
  };
  const dismiss = () =>
    void run(async () => scheduled.dismiss(item.id)).then(
      (done) =>
        done &&
        notify("Message dismissed", "success", {
          label: "Undo",
          onClick: () => scheduled.restore(item.id),
        }),
    );
  // Scheduling again marks the row handled while it saves, so the row and
  // its time picker leave the list. A failure says so in a toast as well,
  // since the row that would show it may be gone.
  const scheduleAgain = async (at: number) => {
    try {
      await scheduled.scheduleAgain(item.id, at);
    } catch (reason) {
      notify(
        reason instanceof Error
          ? reason.message
          : "Couldn't schedule the message again.",
        "error",
      );
      throw reason;
    }
  };
  const sendNow = () =>
    void run(() =>
      recoverable ? scheduleAgain(nowSeconds()) : scheduled.sendNow(item.id),
    ).then((done) => done && notify("Sending now", "success"));
  return (
    <li
      className={styles.row}
      aria-busy={busy || undefined}
      data-active={picking || menuOpen ? "" : undefined}
    >
      <NavigationCard
        footer={
          problem && (
            <p
              role={error ? "alert" : undefined}
              className={`text-caption text-danger ${styles.problem}`}
            >
              {problem}
            </p>
          )
        }
      >
        <MessageListRow
          aria-label={label}
          // A row with nothing to open or edit isn't a control.
          disabled={!activate}
          avatar={identity.avatar}
          sender={identity.title}
          source={identity.thread ? "· Thread" : undefined}
          time={
            <span
              role="status"
              className={failedGroup ? "text-danger" : undefined}
              title={
                item.sendAt !== undefined
                  ? `Sends ${sendTimePhrase(item.sendAt, now)}`
                  : undefined
              }
            >
              {state}
            </span>
          }
          preview={preview}
          {...(activate ? { onClick: activate } : {})}
        />
        <span className={styles.actions}>
          {((pending && accepting) || recoverable) && (
            <Tooltip content="Send now">
              <IconButton
                variant="bare"
                icon={<SendIcon size={16} aria-hidden="true" />}
                aria-label="Send now"
                disabled={busy}
                onClick={sendNow}
              />
            </Tooltip>
          )}
          {(cancellable || dismissable || text || editable) && (
            <MenuRoot open={menuOpen} onOpenChange={setMenuOpen}>
              <MenuTrigger
                disabled={busy}
                render={
                  <IconButton
                    ref={setMore}
                    variant="bare"
                    aria-label="Message actions"
                    title="Message actions"
                    icon={<DotsThreeIcon size={16} />}
                  />
                }
              />
              <MenuPopup align="end">
                <MenuSection>
                  {editable && <MenuItem onClick={edit}>Edit</MenuItem>}
                  {((pending && accepting) || recoverable) && (
                    <MenuItem
                      // The menu hands focus back to its button first, then
                      // the picker opens beside it.
                      onClick={() =>
                        requestAnimationFrame(() =>
                          setPicking(recoverable ? "again" : "reschedule"),
                        )
                      }
                    >
                      {recoverable ? "Schedule again…" : "Change time…"}
                    </MenuItem>
                  )}
                  {text && (
                    <MenuItem
                      onClick={() =>
                        void run(() => writeClipboardText(text)).then(
                          (done) => done && notify("Copied", "success"),
                        )
                      }
                    >
                      Copy text
                    </MenuItem>
                  )}
                </MenuSection>
                {cancellable && (
                  <MenuSection>
                    <MenuItem tone="danger" onClick={cancel}>
                      Cancel scheduled message
                    </MenuItem>
                  </MenuSection>
                )}
                {dismissable && (
                  <MenuSection>
                    <MenuItem onClick={dismiss}>Dismiss</MenuItem>
                  </MenuSection>
                )}
              </MenuPopup>
            </MenuRoot>
          )}
        </span>
      </NavigationCard>
      <SchedulePopover
        anchor={more}
        side="left"
        open={!!picking}
        onOpenChange={(next) => !next && setPicking(undefined)}
        title={picking === "again" ? "Schedule again" : "Change time"}
        confirmLabel={picking === "again" ? "Schedule" : "Save"}
        initial={
          item.sendAt !== undefined && item.sendAt > now
            ? item.sendAt
            : undefined
        }
        maxAhead={scheduled.limits.maxAhead}
        confirm={async (at) => {
          if (picking === "again") await scheduleAgain(at);
          else await scheduled.reschedule(item.id, at);
          setPicking(undefined);
          notify(`Scheduled for ${sendTimePhrase(at)}`, "success");
        }}
      />
    </li>
  );
}
