import type { SavedLabel } from "./model";
import styles from "./Reminders.module.css";

/** A label's colored dot. Decorative: the label's name always sits beside it. */
export function LabelDot({ label }: { label: SavedLabel }) {
  return (
    <span className={styles.dot} data-color={label.color} aria-hidden="true" />
  );
}
