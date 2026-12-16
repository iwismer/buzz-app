import type { ChannelMessage } from "../../features/relay/contracts";
import type { Reminders } from "../../features/relay/reminders";
import type { RelaySession } from "../../features/relay/session";
import { AlarmIcon } from "../../shared/design-system/icons/index";
import {
  MenuIcon,
  MenuItem,
  MenuSeparator,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
  MenuTrailing,
} from "../../shared/design-system/ui/Menu";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import {
  TIME_PRESETS,
  closedForMessage,
  labelOf,
  messageTarget,
  nowSeconds,
  presetHint,
  savedForMessages,
} from "./model";
import { ItemEditor } from "./ItemEditor";
import { createFor, savingMessage } from "./saving";

/** A due time, or undefined for none, with a note, and a label when it
 * changes too. */
type MessageChange = Readonly<{
  notBefore: number | undefined;
  note?: string;
  label?: string | undefined;
}>;

/** Gives the message's item the change: one saved already, one done or
 * dismissed before (reopened in one write), or one whose save is still
 * landing. Otherwise saves a new item. Read at choice time, since the menu may
 * have opened before a save landed. */
async function changeForMessage(
  reminders: Reminders,
  message: ChannelMessage,
  change: MessageChange,
  onSaved: ((id: string) => void) | undefined,
) {
  const { notBefore, note } = change;
  const update = (id: string) =>
    note === undefined
      ? reminders.snooze(id, notBefore)
      : reminders.edit(id, change);
  const state = reminders.snapshot();
  const saved = savedForMessages(state).get(message.id);
  const closed = closedForMessage(state, message.id);
  const landing = savingMessage(reminders, message.id);
  if (saved?.length) await Promise.all(saved.map(({ id }) => update(id)));
  else if (closed) {
    await update(closed.id);
    if (closed.label === undefined && change.label === undefined)
      onSaved?.(closed.id);
  }
  // The label that save asked for still lands on it.
  else if (landing) await update(await landing);
  else {
    const id = await createFor(reminders, message.id, () =>
      reminders.create(messageTarget(message), notBefore, note, change.label),
    );
    // A label the user chose needs no suggestion.
    if (change.label === undefined) onSaved?.(id);
  }
}

/** The editor for a message's item, opening on its values with Remind me on. */
export function RemindEditor({
  message,
  session,
  onSaved,
  close,
}: {
  message: ChannelMessage;
  session: RelaySession;
  onSaved?: (id: string) => void;
  close(): void;
}) {
  const reminders = session.reminders;
  if (!reminders) return null;
  const state = reminders.snapshot();
  const item =
    savedForMessages(state).get(message.id)?.[0] ??
    closedForMessage(state, message.id);
  return (
    <ItemEditor
      notBefore={item?.status === "pending" ? item.notBefore : undefined}
      note={item?.note}
      label={item && labelOf(item)?.id}
      remind
      save={(change) => changeForMessage(reminders, message, change, onSaved)}
      close={close}
    />
  );
}

/** "Remind me" for one message: a submenu of preset times, saved on choice. */
export function RemindMenu({
  message,
  session,
  onSaved,
  openPopover,
}: {
  message: ChannelMessage;
  session: RelaySession;
  /** Runs after a save lands with no label, new or reopened, with its id. */
  onSaved?: (id: string) => void;
  /** Opens the editor beside the item that asked; without it there is no
   * Custom…. */
  openPopover?: ((from: Element) => void) | undefined;
}) {
  const notify = useToastNotification();
  const reminders = session.reminders;
  if (!reminders) return null;
  const now = nowSeconds();
  const remind = (at: number) => {
    // The menu closes on choice, so a toast reports the outcome.
    void changeForMessage(reminders, message, { notBefore: at }, onSaved).then(
      () =>
        notify(`Reminder set for ${presetHint(at, nowSeconds())}`, "success"),
      () => notify("The reminder could not be saved. Try again.", "error"),
    );
  };
  return (
    <MenuSubmenu>
      <MenuSubmenuTrigger>
        <MenuIcon>
          <AlarmIcon size={16} aria-hidden="true" />
        </MenuIcon>
        Remind me
      </MenuSubmenuTrigger>
      <MenuSubmenuPopup aria-label="Remind me">
        {TIME_PRESETS.map((preset) => {
          // Save the time shown; recompute only if it has already passed.
          const at = preset.at();
          return (
            <MenuItem
              key={preset.label}
              onClick={() => remind(at > nowSeconds() ? at : preset.at())}
            >
              {preset.label}
              <MenuTrailing>{presetHint(at, now)}</MenuTrailing>
            </MenuItem>
          );
        })}
        {openPopover && (
          <>
            <MenuSeparator />
            <MenuItem onClick={(event) => openPopover(event.currentTarget)}>
              Custom…
            </MenuItem>
          </>
        )}
      </MenuSubmenuPopup>
    </MenuSubmenu>
  );
}
