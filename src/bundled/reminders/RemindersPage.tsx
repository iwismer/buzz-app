import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type Ref,
} from "react";
import {
  AnimatePresence,
  LayoutGroup,
  MotionConfig,
  motion,
  useIsPresent,
  useReducedMotion,
} from "motion/react";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import type { Reminder, Reminders } from "../../features/relay/reminders";
import type { Navigation } from "../../features/navigation/controller";
import {
  useChannelRoster,
  useProfileGeneration,
} from "../../features/relay/react";
import { selectProfiles } from "../../features/relay/profile-selection";
import { useIdentityNames } from "../../features/identity-names/react";
import { messagePreview } from "../../features/notifications/content";
import { formatPublicKey } from "../../shared/identity/public-key";
import {
  relativeTimestamp,
  shortRelativeTimestamp,
} from "../../shared/relative-timestamp";
import {
  AlarmIcon,
  ArrowCounterClockwiseIcon,
  CircleCheckBigIcon,
  ArrowSquareOutIcon,
  BookmarkIcon,
  ChatCircleIcon,
  CheckIcon,
  DotsThreeIcon,
  PencilSimpleIcon,
  XIcon,
} from "../../shared/design-system/icons/index";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { FullPageSurface } from "../../shared/design-system/ui/FullPageSurface";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { Tabs } from "../../shared/design-system/ui/Tabs";
import {
  MenuIcon,
  MenuNote,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
  MenuTrailing,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTitle,
} from "../../shared/design-system/ui/Popover";
import {
  DEFAULT_LABELS,
  PREVIEW_LIMIT,
  TIME_PRESETS,
  dueDateLabel,
  dueLabel,
  isDisplayable,
  labelOf,
  shortNote,
  navigableTarget,
  presetHint,
  savedCounts,
  savedGroups,
  type ReminderGroup,
  type SavedFilter,
  type SavedLabel,
} from "./model";
import { ItemEditor } from "./ItemEditor";
import { LabelDot } from "./LabelDot";
import { scopeOf, useReminders } from "./react";
import styles from "./Reminders.module.css";
import listRowStyles from "../../features/messages/MessageListRow.module.css";
import { avatarMedia } from "../../shared/avatar-source";
import { channelText } from "../../features/channels/channel-icon";

type Clock = { subscribe(listener: () => void): () => void; read(): number };

export function RemindersPage({
  relay,
  navigator,
  clock,
}: {
  relay: RelayData;
  navigator: Navigation;
  clock: Clock;
}) {
  const { connection, reminders, state } = useReminders(relay);
  const now = useSyncExternalStore(clock.subscribe, clock.read, clock.read);
  const [error, setError] = useState<string>();
  // The store whose Retry read is pending; a replaced store's never counts.
  const [retrying, setRetrying] = useState<Reminders>();
  const page = useRef<HTMLDivElement>(null);
  const retryFocus = useRef(false);
  const retryButton = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    // Capture ownership before removal, not after focus has fallen to body.
    return () => {
      retryFocus.current = document.activeElement === button;
    };
  }, []);
  const scope = scopeOf(connection);
  const [filter, setFilter] = useState<SavedFilter>("all");
  const groups = savedGroups(state.reminders, now, filter);
  const counts = savedCounts(state.reminders);
  const run = (action: Promise<unknown>) => {
    setError(undefined);
    action.catch(() => setError("The item could not be updated. Try again."));
  };
  const open = (reminder: Reminder, conversation = false) => {
    const target = reminder.target;
    if (!target?.channelId || (!conversation && !target.eventId) || !scope)
      return;
    void navigator
      .open({
        version: 1,
        kind: "conversation",
        scope,
        channelId: target.channelId,
        ...(conversation ? {} : { messageId: target.eventId }),
      })
      .then((result) => {
        if (result.status === "failed")
          setError(
            conversation
              ? "This conversation could not be opened."
              : "This message could not be opened.",
          );
      });
  };
  const status = !reminders
    ? connection.status === "error"
      ? (connection.error ?? "Could not connect.")
      : "Connect to a community to see what you've saved."
    : state.status === "loading" && !state.hydrated
      ? "Loading saved items…"
      : undefined;
  // Any failed read, first or later, keeps Retry up beside whatever list we
  // have until a read succeeds; live arrivals never clear it.
  const failed =
    reminders && state.error !== undefined && state.status !== "loading";
  // Retry stays mounted, busy and focusable, while its own store's read is
  // pending.
  const busy = reminders !== undefined && retrying === reminders;
  const showRetry = failed || busy;
  const retry = (reminders: Reminders) => {
    setRetrying(reminders);
    void reminders
      .refresh()
      .finally(() =>
        setRetrying((current) => (current === reminders ? undefined : current)),
      );
  };
  // When Retry goes away while it had focus, the page takes it, unless the user
  // moved on or another control claimed focus in the same commit.
  useLayoutEffect(() => {
    if (showRetry || !retryFocus.current) return;
    retryFocus.current = false;
    if (document.activeElement === document.body) page.current?.focus();
  }, [showRetry]);
  return (
    <div className="h-full min-h-0">
      <FullPageSurface aria-label="Saved">
        <div ref={page} tabIndex={-1} data-buzz-ui="" className={styles.page}>
          <PanelHeader
            title={
              <PanelHeaderLabel
                title="Saved"
                icon={<BookmarkIcon size="1rem" />}
              />
            }
          />
          {error && (
            <p role="alert" className={styles.notice}>
              {error}
            </p>
          )}
          {reminders && showRetry && (
            <div role="alert" className={styles.notice}>
              <p>Some saved items could not be loaded.</p>
              <Button
                ref={retryButton}
                loading={busy}
                onClick={() => retry(reminders)}
              >
                Retry
              </Button>
            </div>
          )}
          {status || !reminders ? (
            <p role="status" className={styles.notice}>
              {status}
            </p>
          ) : (failed && !state.hydrated && !state.reminders.length) ||
            connection.status !== "ready" ? null : (
            <ReminderSections
              session={connection.session}
              reminders={reminders}
              groups={groups}
              counts={counts}
              filter={filter}
              onFilterChange={setFilter}
              now={now}
              open={scope ? open : undefined}
              run={run}
            />
          )}
        </div>
      </FullPageSurface>
    </div>
  );
}

/** A note cut to `NOTE_LIMIT` on screen, read in full by screen readers. */
function NoteText({ note }: { note: string }) {
  const short = shortNote(note);
  if (short === note) return note;
  return (
    <>
      <span aria-hidden="true">{short}</span>
      <span className="sr-only">{note}</span>
    </>
  );
}

const FILTERS: readonly {
  value: SavedFilter;
  label: string;
  dot?: SavedLabel;
}[] = [
  { value: "all", label: "All" },
  ...DEFAULT_LABELS.map((label) => ({
    value: label.id,
    label: label.name,
    dot: label,
  })),
  { value: "completed", label: "Completed" },
];

function ReminderSections({
  session,
  reminders,
  groups,
  counts,
  filter,
  onFilterChange,
  now,
  open,
  run,
}: {
  session: RelaySession;
  reminders: Reminders;
  groups: readonly ReminderGroup[];
  counts: Readonly<Record<SavedFilter, number>>;
  filter: SavedFilter;
  onFilterChange(filter: SavedFilter): void;
  now: number;
  open: ((reminder: Reminder, conversation?: boolean) => void) | undefined;
  run(action: Promise<unknown>): void;
}) {
  const reducedMotion = useReducedMotion();
  const [pointerMotion, setPointerMotion] = useState(false);
  const animate = pointerMotion && !reducedMotion;
  const sections = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const keyboardCompletion = useRef<HTMLElement | undefined>(undefined);
  const completionKeyHeld = useRef(false);
  const restoreCompletionFocus = useCallback(() => {
    if (completionKeyHeld.current) return;
    const trigger = keyboardCompletion.current;
    if (!trigger || (trigger.isConnected && !trigger.closest("[inert]")))
      return;
    // Keep repeated keyboard completion inside the list, without stealing
    // focus if the user has moved elsewhere while the save was pending.
    if (
      document.activeElement === document.body ||
      document.activeElement === trigger
    ) {
      const next = Array.from(
        sections.current?.querySelectorAll<HTMLElement>("[data-row-toggle]") ??
          [],
      ).find(
        (item) =>
          !item.closest("[inert]") &&
          !item.matches(":disabled") &&
          item.getAttribute("aria-disabled") !== "true",
      );
      (
        next ??
        toolbar.current?.querySelector<HTMLElement>(
          '[role="tab"][aria-selected="true"]',
        )
      )?.focus();
    }
    keyboardCompletion.current = undefined;
  }, []);
  useLayoutEffect(restoreCompletionFocus);
  useEffect(() => {
    let frame = 0;
    const released = (event: KeyboardEvent) => {
      if (event.key !== " ") return;
      completionKeyHeld.current = false;
      // Let Space's native activation finish before focusing another row.
      frame = requestAnimationFrame(restoreCompletionFocus);
    };
    document.addEventListener("keyup", released);
    return () => {
      document.removeEventListener("keyup", released);
      cancelAnimationFrame(frame);
    };
  }, [restoreCompletionFocus]);
  const all = groups.flatMap((group) => group.reminders);
  const authorKey = [
    ...new Set(all.flatMap((item) => item.target?.authorPubkey || [])),
  ]
    .sort()
    .join(":");
  const authorIds = useMemo(
    () => (authorKey ? authorKey.split(":") : []),
    [authorKey],
  );
  const { channels } = useChannelRoster(session.channels);
  const profiles = useProfiles(session, authorIds);
  const name = useIdentityNames(session.names);
  const row = (reminder: Reminder) => {
    const target = reminder.target;
    const channel = target?.channelId
      ? channels.find((item) => item.id === target.channelId)
      : undefined;
    const author = target?.authorPubkey;
    const profile = author ? profiles.get(author) : undefined;
    const sender = author
      ? name(
          author,
          profile?.name ?? formatPublicKey(author) ?? "Unknown sender",
          channel?.members,
        )
      : "Reminder";
    const context =
      channel?.channelType === "dm"
        ? "Direct message"
        : channel?.name
          ? channelText(channel)
          : undefined;
    return (
      <ReminderRow
        key={reminder.id}
        reminder={reminder}
        reminders={reminders}
        showLabel={filter === "all" || filter === "completed"}
        now={now}
        sender={sender}
        context={context}
        avatar={
          author ? (
            <Avatar
              size="fill"
              alt=""
              fallback={sender}
              src={avatarMedia(profile?.picture, session.media)}
              shape={profile?.isAgent ? "squircle" : "circle"}
            />
          ) : (
            <Avatar
              size="fill"
              alt=""
              fallback="Reminder"
              fallbackContent={<AlarmIcon size={18} />}
              shape="squircle"
            />
          )
        }
        open={
          open && navigableTarget(reminder) ? () => open(reminder) : undefined
        }
        openConversation={
          open && target?.channelId ? () => open(reminder, true) : undefined
        }
        run={run}
      />
    );
  };
  return (
    <MotionConfig
      transition={{ duration: animate ? 0.18 : 0, ease: [0.23, 1, 0.32, 1] }}
    >
      <div ref={toolbar} className={styles.toolbar}>
        <div className={styles.typeTabs}>
          <Tabs
            variant="panel"
            size="sm"
            label="Filter saved items"
            value={filter}
            onValueChange={onFilterChange}
            items={FILTERS.map((item) => ({
              value: item.value,
              label: item.label,
              ...(item.dot ? { icon: <LabelDot label={item.dot} /> } : {}),
              // Completed only grows, so it shows no count. The space keeps
              // the count apart from the label when read aloud.
              ...(item.value !== "completed"
                ? {
                    trailing: (
                      <>
                        {" "}
                        <span className="text-caption text-subtle">
                          {counts[item.value] ?? 0}
                        </span>
                      </>
                    ),
                  }
                : {}),
            }))}
          />
        </div>
      </div>
      <motion.div
        layoutScroll
        ref={sections}
        className={styles.sections}
        onPointerDownCapture={() => {
          keyboardCompletion.current = undefined;
          completionKeyHeld.current = false;
          setPointerMotion(true);
        }}
        onKeyDownCapture={(event) => {
          setPointerMotion(false);
          // Mark done and Restore take their row away; focus moves on to the
          // next row's. Space acts on release, Enter on press.
          keyboardCompletion.current =
            (event.key === " " || event.key === "Enter") &&
            event.target instanceof HTMLElement &&
            event.target.matches("[data-row-toggle]")
              ? event.target
              : undefined;
          completionKeyHeld.current =
            keyboardCompletion.current !== undefined && event.key === " ";
        }}
      >
        <LayoutGroup>
          {/* A new filter swaps the list at once; rows animate only within one. */}
          <AnimatePresence key={filter} initial={false} mode="popLayout">
            {groups.length ? (
              groups.map((group) => (
                <motion.section
                  layout="position"
                  initial={false}
                  exit={{ opacity: 0 }}
                  key={group.label}
                  aria-label={group.label}
                  className={styles.group}
                >
                  {filter !== "completed" && (
                    <InlineHeader
                      title={
                        <span className={styles.groupHeading}>
                          {group.label}
                          <span className="text-caption text-subtle">
                            {group.reminders.length}
                          </span>
                        </span>
                      }
                    />
                  )}
                  <ul className={styles.list}>
                    <AnimatePresence initial={false} mode="popLayout" propagate>
                      {group.reminders.map(row)}
                    </AnimatePresence>
                  </ul>
                </motion.section>
              ))
            ) : (
              <motion.div key={`empty-${filter}`} initial={false}>
                <EmptyState
                  icon={<BookmarkIcon size={24} />}
                  {...emptyCopy(filter, counts)}
                />
              </motion.div>
            )}
          </AnimatePresence>
        </LayoutGroup>
      </motion.div>
    </MotionConfig>
  );
}

function emptyCopy(
  filter: SavedFilter,
  counts: Readonly<Record<SavedFilter, number>>,
) {
  if (filter === "completed")
    return {
      title: "Nothing completed yet",
      description: "Items you mark done or dismiss show here.",
    };
  const label = DEFAULT_LABELS.find((item) => item.id === filter);
  if (label)
    return {
      title: `Nothing in ${label.name}`,
      description: `Items you file under ${label.name} show here.`,
    };
  return {
    title: counts.completed ? "You're all caught up" : "Nothing saved yet",
    description:
      "Save a message with the bookmark that appears when you hover it, or from its menu.",
  };
}

function useProfiles(session: RelaySession, ids: readonly string[]) {
  const selection = useMemo(
    () => selectProfiles(session.profiles, ids),
    [session, ids],
  );
  const profiles = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  const profileGeneration = useProfileGeneration(session.profiles);
  useEffect(() => {
    void profileGeneration;
    if (ids.length)
      void session.profiles.ensure(ids, "background").catch(() => {});
  }, [session, ids, profileGeneration]);
  return profiles;
}

function ReminderRow({
  ref,
  reminder,
  reminders,
  showLabel,
  now,
  sender,
  context,
  avatar,
  open,
  openConversation,
  run,
}: {
  ref?: Ref<HTMLLIElement>;
  reminder: Reminder;
  reminders: Reminders;
  showLabel: boolean;
  now: number;
  sender: string;
  context: string | undefined;
  avatar: ReactElement;
  open: (() => void) | undefined;
  openConversation: (() => void) | undefined;
  run(action: Promise<unknown>): void;
}) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [more, setMore] = useState<HTMLElement | null>(null);
  const present = useIsPresent();
  const update = (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    run(action().finally(() => setBusy(false)));
  };
  const pending = reminder.status === "pending";
  const overdue =
    pending && reminder.notBefore !== undefined && reminder.notBefore <= now;
  const preview = reminder.target?.preview
    ? messagePreview(reminder.target.preview, {
        storedPreview: true,
        limit: PREVIEW_LIMIT,
      })
    : reminder.note;
  const note = reminder.target?.preview ? reminder.note : undefined;
  const fullDue =
    pending &&
    reminder.notBefore !== undefined &&
    isDisplayable(reminder.notBefore)
      ? dueLabel(reminder.notBefore, now)
      : pending
        ? undefined
        : `${closedLabel(reminder)} ${relativeTimestamp(reminder.createdAt, now)}`;
  const due =
    pending &&
    reminder.notBefore !== undefined &&
    isDisplayable(reminder.notBefore) ? (
      <time
        className={`text-caption ${styles.due}`}
        data-overdue={overdue || undefined}
        dateTime={new Date(reminder.notBefore * 1000).toISOString()}
      >
        {`Due ${dueDateLabel(reminder.notBefore, now)
          .replace(/^Today /, "")
          .replace(/^Tomorrow/, "tomorrow")
          .replace(/^Yesterday/, "yesterday")}`}
      </time>
    ) : null;
  // A label this build doesn't offer, such as a retired default or one a
  // newer build added, reads as no label until the user files it again.
  const label = labelOf(reminder);
  const labelName = label?.name ?? "No label";
  const snoozeItems = TIME_PRESETS.map((preset) => (
    <MenuItem
      key={preset.label}
      disabled={busy}
      onClick={() => update(() => reminders.snooze(reminder.id, preset.at()))}
    >
      {preset.label}
      <MenuTrailing>{presetHint(preset.at(), now)}</MenuTrailing>
    </MenuItem>
  ));
  // Activity's row: the sender's avatar, then who and where above the text.
  const avatarSlot = <span className={listRowStyles.rowAvatar}>{avatar}</span>;
  const body = (
    <span className={listRowStyles.content}>
      <span className={listRowStyles.heading}>
        <span className={listRowStyles.identity}>
          <strong
            className={`text-label-sm text-standard ${listRowStyles.sender}`}
          >
            {sender}
          </strong>
          {context && (
            <span className={`text-caption ${listRowStyles.source}`}>
              {context}
            </span>
          )}
          {!pending && (
            // How it closed, quietly: the row's description reads it aloud,
            // on rows without a link too, so this copy is hidden from it.
            <span
              aria-hidden="true"
              className={`text-caption text-subtle ${styles.closed}`}
            >
              {`${closedLabel(reminder)} · ${shortRelativeTimestamp(reminder.createdAt, now)}`}
            </span>
          )}
        </span>
      </span>
      <span
        id={`${id}-preview`}
        className={`text-body ${pending ? "text-standard" : "text-subtle"} ${styles.preview}`}
        data-message={reminder.target?.preview ? "" : undefined}
        title={
          !reminder.target?.preview && preview && shortNote(preview) !== preview
            ? preview
            : undefined
        }
      >
        {reminder.target?.preview ? (
          preview || sender
        ) : preview ? (
          <NoteText note={preview} />
        ) : (
          sender
        )}
      </span>
      {note && (
        <span
          id={`${id}-note`}
          className={`text-caption text-subtle ${styles.note}`}
          title={shortNote(note) !== note ? note : undefined}
        >
          <NoteText note={note} />
        </span>
      )}
    </span>
  );
  // The label tabs hide the chip, so the row menu offers the same choices.
  const labelItems = (
    <>
      {DEFAULT_LABELS.map((item) => (
        <MenuItem
          key={item.id}
          disabled={busy || item.id === label?.id}
          onClick={() => update(() => reminders.relabel(reminder.id, item.id))}
          aria-describedby={`${id}-hint-${item.id}`}
        >
          <span className={styles.optionDot} aria-hidden="true">
            <LabelDot label={item} />
          </span>
          <span className={styles.option}>
            {item.name}
            {/* The item's description, so its name stays the label's name. */}
            <span
              id={`${id}-hint-${item.id}`}
              aria-hidden="true"
              className={`text-caption ${styles.hint}`}
            >
              {item.hint}
            </span>
          </span>
          {item.id === label?.id && (
            <MenuTrailing>
              <CheckIcon size={16} />
              <span className="sr-only">Current label</span>
            </MenuTrailing>
          )}
        </MenuItem>
      ))}
      {label && (
        <>
          <MenuSeparator />
          <MenuItem
            disabled={busy}
            onClick={() =>
              update(() => reminders.relabel(reminder.id, undefined))
            }
          >
            Remove label
          </MenuItem>
        </>
      )}
    </>
  );
  return (
    <motion.li
      ref={ref}
      layout="position"
      initial={false}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className={styles.row}
      data-status={reminder.status}
      aria-hidden={!present || undefined}
    >
      {fullDue && (
        <span id={`${id}-due`} data-reminder-due="" className="sr-only">
          {fullDue}
        </span>
      )}
      <div className={styles.rowSurface} aria-busy={busy}>
        <span className={styles.completion}>
          {/* A check, not an empty box: it marks this item done, never
              selects rows. Restore takes its place once the item closes.
              Both use the larger artwork, as the checkbox's box was. */}
          {pending ? (
            <IconButton
              data-row-toggle=""
              size="md"
              disabled={busy}
              aria-label={`Mark done: ${sender}`}
              title="Mark done"
              icon={<CircleCheckBigIcon stroke="1.5" />}
              onClick={() => update(() => reminders.complete(reminder.id))}
            />
          ) : (
            <IconButton
              data-row-toggle=""
              size="md"
              disabled={busy}
              aria-label={`Restore: ${sender}`}
              title="Restore"
              icon={<ArrowCounterClockwiseIcon stroke="1.5" />}
              onClick={() => update(() => reminders.restore(reminder.id))}
            />
          )}
        </span>
        {(open ?? openConversation) ? (
          <NavigationItem
            multiline
            icon={avatarSlot}
            aria-label={`${open ? "Open message" : "Open conversation"} from ${sender}${context ? ` in ${context}` : ""}`}
            aria-describedby={[
              preview && `${id}-preview`,
              note && `${id}-note`,
              fullDue && `${id}-due`,
            ]
              .filter(Boolean)
              .join(" ")}
            label={body}
            onClick={open ?? openConversation}
          />
        ) : (
          <div className={styles.static}>
            {avatarSlot}
            {body}
          </div>
        )}
        <span className={styles.rowActions}>
          {showLabel && (
            <MenuRoot>
              <MenuTrigger
                render={
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={`${labelName}, change label: ${sender}`}
                    title="Change label"
                  >
                    {label && <LabelDot label={label} />}
                    <span className="text-caption text-subtle">
                      {labelName}
                    </span>
                  </Button>
                }
              />
              <MenuPopup align="end">{labelItems}</MenuPopup>
            </MenuRoot>
          )}
          <MenuRoot>
            <MenuTrigger
              render={
                <Button
                  size="sm"
                  variant={overdue ? "attention" : "ghost"}
                  disabled={busy}
                  aria-label={`${reminderAction(reminder)}: ${sender}`}
                  title={reminderAction(reminder)}
                >
                  {due ?? <AlarmIcon size={16} aria-hidden="true" />}
                </Button>
              }
            />
            <MenuPopup align="end">
              {pending &&
                reminder.notBefore !== undefined &&
                isDisplayable(reminder.notBefore) && (
                  <MenuNote>{dueDateLabel(reminder.notBefore, now)}</MenuNote>
                )}
              {snoozeItems}
              {pending && reminder.notBefore !== undefined && (
                <>
                  <MenuSeparator />
                  <MenuItem
                    disabled={busy}
                    onClick={() =>
                      update(() => reminders.snooze(reminder.id, undefined))
                    }
                  >
                    Remove due time
                  </MenuItem>
                </>
              )}
            </MenuPopup>
          </MenuRoot>
          <MenuRoot>
            <MenuTrigger
              render={
                <IconButton
                  ref={setMore}
                  hint="familiar"
                  disabled={busy}
                  aria-label={`More actions: ${sender}`}
                  title="More actions"
                  icon={<DotsThreeIcon size={16} />}
                />
              }
            />
            <MenuPopup align="end">
              <MenuNote>
                {[sender, context].filter(Boolean).join(" · ")}
              </MenuNote>
              {open && (
                <MenuItem onClick={open}>
                  <MenuIcon>
                    <ArrowSquareOutIcon size={16} />
                  </MenuIcon>
                  Open message
                </MenuItem>
              )}
              {openConversation && (
                <MenuItem onClick={openConversation}>
                  <MenuIcon>
                    <ChatCircleIcon size={16} />
                  </MenuIcon>
                  Open conversation
                </MenuItem>
              )}
              {(open ?? openConversation) && <MenuSeparator />}
              {!showLabel && (
                <MenuSubmenu>
                  <MenuSubmenuTrigger>
                    <MenuIcon>{label && <LabelDot label={label} />}</MenuIcon>
                    Label
                  </MenuSubmenuTrigger>
                  <MenuSubmenuPopup>{labelItems}</MenuSubmenuPopup>
                </MenuSubmenu>
              )}
              {pending && (
                <MenuItem
                  disabled={busy}
                  // The menu hands focus back to its button first, then the
                  // editor opens beside it.
                  onClick={() => requestAnimationFrame(() => setEditing(true))}
                >
                  <MenuIcon>
                    <PencilSimpleIcon size={16} />
                  </MenuIcon>
                  Edit…
                </MenuItem>
              )}
              {pending && (
                <MenuItem
                  disabled={busy}
                  onClick={() => update(() => reminders.cancel(reminder.id))}
                >
                  <MenuIcon>
                    <XIcon size={16} />
                  </MenuIcon>
                  Dismiss
                </MenuItem>
              )}
            </MenuPopup>
          </MenuRoot>
        </span>
      </div>
      <PopoverRoot open={editing} onOpenChange={setEditing}>
        <PopoverPopup anchor={more} side="left">
          <div className="flex flex-col gap-3">
            <PopoverTitle>Edit saved item</PopoverTitle>
            <ItemEditor
              notBefore={reminder.notBefore}
              note={reminder.note}
              label={label?.id}
              needsNote={!reminder.target}
              save={(change) => reminders.edit(reminder.id, change)}
              close={() => setEditing(false)}
            />
          </div>
        </PopoverPopup>
      </PopoverRoot>
    </motion.li>
  );
}

const closedLabel = (reminder: Reminder) =>
  reminder.status === "done" ? "Done" : "Dismissed";

/** The due-time button's action: set, change or bring back a reminder. */
const reminderAction = (reminder: Reminder) =>
  reminder.status !== "pending"
    ? "Remind me again"
    : reminder.notBefore === undefined
      ? "Set reminder"
      : "Snooze";
