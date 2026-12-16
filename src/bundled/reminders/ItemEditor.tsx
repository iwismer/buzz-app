import { useState } from "react";
import {
  FutureTimePicker,
  FutureTimeSummary,
  useFutureTime,
} from "../../features/messages/FutureTime";
import { Button } from "../../shared/design-system/ui/Button";
import { Checkbox } from "../../shared/design-system/ui/Checkbox";
import { Field } from "../../shared/design-system/ui/Field";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import styles from "./Reminders.module.css";

/** What the editor saves: a due time, or undefined for none, and a note. */
export type ItemChange = Readonly<{
  notBefore: number | undefined;
  note: string;
}>;

/** Whether and when to be reminded of a saved item, and its note.
 * Opens with the item's own values; a due time that has passed stays as it is
 * until it is changed, so editing the note never moves it. */
export function ItemEditor({
  notBefore,
  note: initialNote = "",
  remind = notBefore !== undefined,
  save,
  close,
}: {
  notBefore?: number | undefined;
  note?: string | undefined;
  /** Starts with Remind me on, even for an item without a due time. */
  remind?: boolean;
  /** Closes on success; a thrown error stays in the editor. */
  save(change: ItemChange): Promise<unknown>;
  close(): void;
}) {
  const [reminding, setReminding] = useState(remind);
  const time = useFutureTime({ initial: notBefore, keepInitial: true });
  const [note, setNote] = useState(initialNote);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const valid = !reminding || time.valid;
  const submit = async () => {
    if (!valid || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await save({
        notBefore: reminding ? time.at : undefined,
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
    >
      <Checkbox
        label="Remind me"
        checked={reminding}
        disabled={pending}
        onCheckedChange={(checked) => {
          setReminding(checked);
          setError(undefined);
        }}
      />
      {/* Off, the picker stays in place disabled, so the form keeps its size. */}
      <FutureTimePicker
        time={time}
        label="Remind me"
        disabled={pending || !reminding}
        onChange={() => setError(undefined)}
      />
      <Field label="Note" optional>
        <Textarea
          rows={3}
          value={note}
          disabled={pending}
          onChange={(event) => {
            setNote(event.target.value);
            setError(undefined);
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              void submit();
            }
          }}
        />
      </Field>
      {/* Last, just above Save, so it reads as what Save sets. */}
      <FutureTimeSummary
        time={time}
        verb="Due"
        off={reminding ? undefined : "No reminder"}
      />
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
