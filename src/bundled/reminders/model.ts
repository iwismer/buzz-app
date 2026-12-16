import type { ChannelMessage } from "../../features/relay/contracts";
import type {
  Reminder,
  RemindersState,
  ReminderTarget,
} from "../../features/relay/reminders";
import { messagePreview } from "../../features/notifications/content";
import { relativeTimestamp } from "../../shared/relative-timestamp";

export const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A pending reminder whose due time has arrived. */
export const isDue = (reminder: Reminder, now: number) =>
  reminder.status === "pending" &&
  reminder.notBefore !== undefined &&
  reminder.notBefore <= now;

export const countDue = (reminders: readonly Reminder[], now: number) =>
  reminders.filter((reminder) => isDue(reminder, now)).length;

/**
 * Pending reminders that came due in `(watermark, now]`. The strict lower bound
 * keeps reminders already overdue at launch from notifying again.
 */
export const dueSince = (
  reminders: readonly Reminder[],
  watermark: number,
  now: number,
) =>
  reminders.filter(
    (reminder) => isDue(reminder, now) && (reminder.notBefore ?? 0) > watermark,
  );

/** setTimeout fires at once past 2^31-1 ms, so long delays are re-checked. */
export const MAX_DELAY_MS = 2 ** 31 - 1;

/** Milliseconds until the next pending reminder comes due, capped. */
export function nextDelay(reminders: readonly Reminder[], now: number) {
  let next: number | undefined;
  for (const { status, notBefore } of reminders)
    if (status === "pending" && notBefore !== undefined && notBefore > now)
      next = Math.min(next ?? notBefore, notBefore);
  return next === undefined
    ? undefined
    : Math.min((next - now) * 1000, MAX_DELAY_MS);
}

const pendingByMessage = new WeakMap<
  RemindersState,
  ReadonlyMap<string, readonly Reminder[]>
>();
/** Pending saved items by message id, derived once per reminders snapshot. */
export function savedForMessages(state: RemindersState) {
  let saved = pendingByMessage.get(state);
  if (!saved) {
    const byId = new Map<string, Reminder[]>();
    for (const reminder of state.reminders)
      if (reminder.status === "pending" && reminder.target)
        byId.set(reminder.target.eventId, [
          ...(byId.get(reminder.target.eventId) ?? []),
          reminder,
        ]);
    saved = byId;
    pendingByMessage.set(state, saved);
  }
  return saved;
}

/** The newest done or dismissed item for a message: saving the message again
 * reopens it, so each message keeps one entry and its label. */
export const closedForMessage = (state: RemindersState, messageId: string) =>
  completedItems(state.reminders).find(
    (reminder) => reminder.target?.eventId === messageId,
  );

/** Characters of message text a saved item keeps: about 45 words, enough
 * for three lines on the Saved page. */
export const PREVIEW_LIMIT = 320;

/** Characters of a note the Saved page shows before "…". */
export const NOTE_LIMIT = 200;
/** The longest note a save may write, from the form or an agent. */
export const NOTE_MAX_LENGTH = 4096;

/** A note cut to `NOTE_LIMIT` characters, whole code points, with "…" when
 * cut. */
export function shortNote(note: string) {
  const points = Array.from(note);
  if (points.length <= NOTE_LIMIT) return note;
  return `${points.slice(0, NOTE_LIMIT).join("").trimEnd()}…`;
}

/** The target a saved item keeps for a message. */
export const messageTarget = (message: ChannelMessage): ReminderTarget => ({
  eventId: message.id,
  channelId: message.channelId,
  preview: messagePreview(message.content, { limit: PREVIEW_LIMIT }),
  authorPubkey: message.authorId,
});

export type SavedLabel = Readonly<{
  /** The stable id stored on the reminder. */
  id: string;
  name: string;
  /** A few words under the name in the label picker, for people. */
  hint: string;
  /** When a message belongs here, for the Decision Model. Tuned against an
   * eval set: change it with a test run, not only for copy. */
  description: string;
  /** The categorical hue of the label's dot. */
  color: "orange" | "blue" | "purple" | "green" | "amber";
}>;

/** The labels every saved message can be filed under, by who owes whom. */
export const DEFAULT_LABELS: readonly SavedLabel[] = [
  {
    id: "to-do",
    name: "To-do",
    hint: "You owe someone",
    description:
      "I owe someone something: answer their question, make a decision, review or approve their work, or do a task they asked of me.",
    color: "orange",
  },
  {
    id: "follow-up",
    name: "Follow up",
    hint: "Someone owes you",
    description:
      "Someone else owes me something: I asked a question, sent a PR or request, or handed off work, and I want to check it got done.",
    color: "blue",
  },
  {
    id: "keep",
    name: "Keep",
    hint: "Read or look up later",
    description:
      "Nothing is owed either way: an update, analysis, decision, fact, link, command or how-to to read or look up later.",
    color: "purple",
  },
];

/** The label a reminder is filed under, or undefined when unlabeled or the
 * label is one this build doesn't offer, such as a retired default. */
export const labelOf = (reminder: Reminder) =>
  DEFAULT_LABELS.find((label) => label.id === reminder.label);

/** `all` and label ids show pending items; `completed` shows done and dismissed ones. */
export type SavedFilter = "all" | "completed" | (string & {});

export type ReminderGroup = Readonly<{ label: string; reminders: Reminder[] }>;

const closed = (reminder: Reminder) => reminder.status !== "pending";

/** Done and dismissed items, newest first, one per message: older closes of
 * the same message, and messages saved again, stay out of Completed. */
export function completedItems(reminders: readonly Reminder[]) {
  const open = new Set<string>();
  for (const reminder of reminders)
    if (!closed(reminder) && reminder.target) open.add(reminder.target.eventId);
  const seen = new Set<string>();
  return reminders
    .filter(closed)
    .sort((a, b) => b.createdAt - a.createdAt)
    .filter((reminder) => {
      const message = reminder.target?.eventId;
      if (message === undefined) return true;
      if (open.has(message) || seen.has(message)) return false;
      seen.add(message);
      return true;
    });
}

/** How many items each filter shows. */
export function savedCounts(reminders: readonly Reminder[]) {
  const counts: Record<SavedFilter, number> = {
    all: 0,
    completed: completedItems(reminders).length,
  };
  for (const label of DEFAULT_LABELS) counts[label.id] = 0;
  for (const reminder of reminders) {
    if (closed(reminder)) continue;
    counts.all = (counts.all ?? 0) + 1;
    const label = labelOf(reminder);
    if (label) counts[label.id] = (counts[label.id] ?? 0) + 1;
  }
  return counts;
}

/**
 * The groups a filter shows. Pending items split into Due now (oldest due
 * first) and Later: scheduled ones soonest first, then undated ones newest
 * first. Completed lists done and dismissed items as `completedItems` does.
 */
export function savedGroups(
  reminders: readonly Reminder[],
  now: number,
  filter: SavedFilter,
): ReminderGroup[] {
  if (filter === "completed")
    return [
      {
        label: "Completed",
        reminders: completedItems(reminders),
      },
    ].filter((group) => group.reminders.length);
  const due: Reminder[] = [];
  const later: Reminder[] = [];
  for (const reminder of reminders) {
    if (closed(reminder)) continue;
    if (filter !== "all" && labelOf(reminder)?.id !== filter) continue;
    (isDue(reminder, now) ? due : later).push(reminder);
  }
  due.sort((a, b) => (a.notBefore ?? 0) - (b.notBefore ?? 0));
  later.sort((a, b) =>
    a.notBefore !== undefined && b.notBefore !== undefined
      ? a.notBefore - b.notBefore
      : a.notBefore !== undefined
        ? -1
        : b.notBefore !== undefined
          ? 1
          : b.createdAt - a.createdAt,
  );
  return [
    { label: "Due now", reminders: due },
    { label: "Later", reminders: later },
  ].filter((group) => group.reminders.length);
}

/** The given day offset at 9am local, rolled forward a day if already past. */
function nextDayAt9am(dayOffset: number) {
  const now = new Date();
  const target = new Date(now);
  target.setDate(target.getDate() + dayOffset);
  target.setHours(9, 0, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return Math.floor(target.getTime() / 1000);
}

export type TimePreset = Readonly<{ label: string; at(): number }>;
/** The presets by a stable name, so code never finds one by its text. */
export const PRESETS = {
  in30Minutes: { label: "In 30 minutes", at: () => nowSeconds() + 30 * 60 },
  in1Hour: { label: "In 1 hour", at: () => nowSeconds() + 60 * 60 },
  in3Hours: { label: "In 3 hours", at: () => nowSeconds() + 3 * 60 * 60 },
  tomorrow: { label: "Tomorrow at 9am", at: () => nextDayAt9am(1) },
  nextMonday: {
    label: "Next Monday at 9am",
    at: () => nextDayAt9am((8 - new Date().getDay()) % 7 || 7),
  },
} as const satisfies Record<string, TimePreset>;
export const TIME_PRESETS: readonly TimePreset[] = Object.values(PRESETS);

const localDateString = (day: Date) =>
  `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;

/** Today as local `YYYY-MM-DD`, for a custom date input. */
export const todayDateString = () => localDateString(new Date());

/** True when the clock skipped the entered local time (a DST gap) and `at` moved. */
export const shiftedFrom = (time: string, at: number) =>
  new Date(at * 1000).toTimeString().slice(0, 5) !== time.slice(0, 5);

/** Relay-valid not_before values can exceed JavaScript's Date range. */
export const isDisplayable = (at: number) =>
  !Number.isNaN(new Date(at * 1000).getTime());

export const formatDue = (at: number) =>
  new Date(at * 1000).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
  });

/** Beta may store empty target fields; those reminders cannot open a message. */
export const navigableTarget = (reminder: Reminder) =>
  reminder.target?.channelId && reminder.target.eventId
    ? reminder.target
    : undefined;

const timeOf = (date: Date) =>
  date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** Slack-style due copy: relative when overdue, otherwise the day and time. */
export function dueLabel(at: number, now: number) {
  if (at <= now) return `Overdue · ${relativeTimestamp(at, now)}`;
  return dueDateLabel(at, now);
}

/** Original scheduled day and time, including dates that are already overdue. */
export function dueDateLabel(at: number, now: number) {
  const due = new Date(at * 1000);
  const today = new Date(now * 1000);
  const days = Math.round(
    (new Date(due).setHours(0, 0, 0, 0) -
      new Date(today).setHours(0, 0, 0, 0)) /
      86_400_000,
  );
  const day =
    days === 0
      ? "Today"
      : days === 1
        ? "Tomorrow"
        : days === -1
          ? "Yesterday"
          : days > 1 && days < 7
            ? due.toLocaleDateString([], { weekday: "long" })
            : due.toLocaleDateString([], {
                month: "short",
                day: "numeric",
                ...(due.getFullYear() !== today.getFullYear()
                  ? { year: "numeric" }
                  : {}),
              });
  return `${day} at ${timeOf(due)}`;
}

/** Where a snooze preset lands: its time, with a short weekday unless today. */
export function presetHint(at: number, now: number) {
  const due = new Date(at * 1000);
  return due.toDateString() === new Date(now * 1000).toDateString()
    ? timeOf(due)
    : `${due.toLocaleDateString([], { weekday: "short" })} ${timeOf(due)}`;
}
