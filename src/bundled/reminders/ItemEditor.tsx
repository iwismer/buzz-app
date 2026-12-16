import { useState } from "react";
import {
  FutureTimePicker,
  FutureTimeSummary,
  useFutureTime,
} from "../../features/messages/FutureTime";
import { Button } from "../../shared/design-system/ui/Button";
import { Checkbox } from "../../shared/design-system/ui/Checkbox";
import { Field } from "../../shared/design-system/ui/Field";
import { Select } from "../../shared/design-system/ui/Select";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { LabelDot } from "./LabelDot";
import { DEFAULT_LABELS } from "./model";
import styles from "./Reminders.module.css";

const LABEL_OPTIONS = [
  { value: "", label: "No label" },
  ...DEFAULT_LABELS.map((label) => ({
    value: label.id,
    label: label.name,
    description: label.hint,
    leading: <LabelDot label={label} />,
  })),
];

/** What the editor saves: a due time, or undefined for none, a note, and a
 * label only when it was changed, undefined for none. */
export type ItemChange = Readonly<{
  notBefore: number | undefined;
  note: string;
  label?: string | undefined;
}>;

/** Whether and when to be reminded of a saved item, its note and label.
 * Opens with the item's own values; a due time that has passed stays as it is
 * until it is changed, so editing the note never moves it. */
export function ItemEditor({
  notBefore,
  note: initialNote = "",
  label: initialLabel,
  remind = notBefore !== undefined,
  needsNote = false,
  save,
  close,
}: {
  notBefore?: number | undefined;
  note?: string | undefined;
  /** A label this build offers, or undefined for none. */
  label?: string | undefined;
  /** Starts with Remind me on, even for an item without a due time. */
  remind?: boolean;
  /** An item without a message is its note, so the note can't be blank. */
  needsNote?: boolean;
  /** Closes on success; a thrown error stays in the editor. */
  save(change: ItemChange): Promise<unknown>;
  close(): void;
}) {
  const [reminding, setReminding] = useState(remind);
  const time = useFutureTime({ initial: notBefore, keepInitial: true });
  const [note, setNote] = useState(initialNote);
  const [label, setLabel] = useState(initialLabel ?? "");
  const chosen = DEFAULT_LABELS.find((item) => item.id === label);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const valid = (!reminding || time.valid) && (!needsNote || !!note.trim());
  const submit = async () => {
    if (!valid || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await save({
        notBefore: reminding ? time.at : undefined,
        note,
        ...(label !== (initialLabel ?? "")
          ? { label: label || undefined }
          : {}),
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
      <Select
        variant="field"
        label="Label"
        value={label}
        leading={chosen && <LabelDot label={chosen} />}
        disabled={pending}
        groups={[{ label: "Label", options: LABEL_OPTIONS }]}
        onValueChange={(next) => {
          setLabel(next);
          setError(undefined);
        }}
      />
      <Field label="Note" optional={!needsNote}>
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
