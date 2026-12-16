import { useState } from "react";
import {
  FutureTimePicker,
  FutureTimeSummary,
  useFutureTime,
} from "../../features/messages/FutureTime";
import { Button } from "../../shared/design-system/ui/Button";
import { Field } from "../../shared/design-system/ui/Field";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { NOTE_MAX_LENGTH, PRESETS } from "./model";
import styles from "./Reminders.module.css";

/** What the editor saves: a due time and a note. */
export type ItemChange = Readonly<{
  notBefore: number;
  note: string;
}>;

/** When to be reminded of a saved item, and its note.
 * Opens with the item's own values; a due time that has passed stays as it is
 * until it is changed, so editing the note never moves it. */
export function ItemEditor({
  notBefore,
  note: initialNote = "",
  save,
  close,
}: {
  notBefore?: number | undefined;
  note?: string | undefined;
  /** Closes on success; a thrown error stays in the editor. */
  save(change: ItemChange): Promise<unknown>;
  close(): void;
}) {
  // Without a due time yet, it starts where the Tomorrow at 9am preset would.
  const time = useFutureTime({
    initial: notBefore ?? PRESETS.tomorrow.at(),
    keepInitial: true,
  });
  const [note, setNote] = useState(initialNote);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const valid = time.valid;
  const submit = async () => {
    if (!valid || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await save({
        notBefore: time.at,
        note,
      });
      close();
    } catch {
      setError("The item could not be saved. Try again.");
      setPending(false);
    }
  };
  return (
    <form
      className={styles.editor}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      // Enter adds a line to the note, so ⌘Enter saves from any field.
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          void submit();
        }
      }}
    >
      <Field label="Note" optional>
        <Textarea
          value={note}
          maxLength={NOTE_MAX_LENGTH}
          disabled={pending}
          onChange={(event) => {
            setNote(event.target.value);
            setError(undefined);
          }}
        />
      </Field>
      <Field label="Remind me" nativeLabel={false}>
        <FutureTimePicker
          time={time}
          label="Remind me"
          layout="compact"
          disabled={pending}
          onChange={() => setError(undefined)}
        />
      </Field>
      {/* Last, just above Save, so it reads as what Save sets. */}
      <FutureTimeSummary time={time} verb="Due" />
      {error && (
        <p role="alert" className="text-body-sm text-danger">
          {error}
        </p>
      )}
      <div className={styles.editorActions}>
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
          Save
        </Button>
      </div>
    </form>
  );
}
