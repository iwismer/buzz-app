import { useId, useRef, useState } from "react";
import { Calendar } from "./Calendar";
import { Field } from "./Field";
import { FieldButton } from "./FieldButton";
import {
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuTrigger,
} from "./Menu";
import { PopoverPopup, PopoverRoot, PopoverTrigger } from "./Popover";

const MINUTES_PER_DAY = 24 * 60;

const startOfDay = (date: Date) => {
  const day = new Date(date);
  day.setHours(0, 0, 0, 0);
  return day;
};

const timeLabel = (date: Date) =>
  date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const slotKey = (date: Date) =>
  `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

/** `date`'s day at every `step` minutes. A time daylight saving skips is
 * left out rather than offered twice. */
function slotsOf(date: Date, step: number) {
  const day = startOfDay(date);
  const slots = new Map<string, Date>();
  for (let i = 0; i < Math.ceil(MINUTES_PER_DAY / step); i++) {
    const slot = new Date(day);
    slot.setMinutes(i * step);
    if (slot.getDate() === day.getDate() && !slots.has(slotKey(slot)))
      slots.set(slotKey(slot), slot);
  }
  return [...slots.values()];
}

/** `slots`, with `value`'s own minute in order when it is off the step,
 * such as a suggestion at the current minute, so it shows as chosen. */
function withValue(slots: Date[], value: Date) {
  if (slots.some((slot) => slotKey(slot) === slotKey(value))) return slots;
  const own = new Date(value);
  own.setSeconds(0, 0);
  return [...slots, own].sort((a, b) => a.getTime() - b.getTime());
}

/** `date`, moved inside `[min, max]` onto a whole `step` when it falls out. */
function clamp(date: Date, step: number, min?: Date, max?: Date) {
  if (min && date < min) {
    const next = new Date(min);
    const minutes = next.getHours() * 60 + next.getMinutes();
    const rounded = Math.ceil((minutes + (next.getSeconds() ? 1 : 0)) / step);
    next.setHours(0, rounded * step, 0, 0);
    return max && next > max ? new Date(max) : next;
  }
  if (max && date > max) {
    const next = new Date(max);
    const minutes = next.getHours() * 60 + next.getMinutes();
    next.setHours(0, Math.floor(minutes / step) * step, 0, 0);
    return min && next < min ? new Date(min) : next;
  }
  return date;
}

type Range = Readonly<{
  min?: Date | undefined;
  max?: Date | undefined;
  step: number;
}>;

/** The calendar of days in range, keeping `value`'s time on a new day. */
function DayCalendar({
  value,
  onChange,
  range,
  label,
  disabled,
  autoFocus = false,
}: {
  value: Date;
  onChange(value: Date): void;
  range: Range;
  label: string;
  disabled: boolean;
  autoFocus?: boolean;
}) {
  const { min, max, step } = range;
  return (
    <Calendar
      mode="single"
      required
      autoFocus={autoFocus}
      selected={value}
      defaultMonth={value}
      // Always six rows, so the picker keeps its size from month to month.
      fixedWeeks
      aria-label={`${label} date`}
      disabled={[
        ...(disabled ? [() => true] : []),
        ...(min ? [{ before: startOfDay(min) }] : []),
        ...(max ? [{ after: max }] : []),
      ]}
      onSelect={(day) => {
        const next = new Date(day);
        next.setHours(value.getHours(), value.getMinutes(), 0, 0);
        onChange(clamp(next, step, min, max));
      }}
    />
  );
}

/** A button showing `value`'s day that opens the calendar. */
function DayButton(props: {
  value: Date;
  onChange(value: Date): void;
  range: Range;
  label: string;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const day = props.value.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={props.disabled}
        render={<FieldButton aria-label={`${props.label} date: ${day}`} />}
      >
        {day}
      </PopoverTrigger>
      <PopoverPopup size="fit" padding="list" sideOffset={4}>
        <DayCalendar
          {...props}
          autoFocus
          onChange={(next) => {
            props.onChange(next);
            setOpen(false);
          }}
        />
      </PopoverPopup>
    </PopoverRoot>
  );
}

/** A button showing `value`'s time that opens the times in range. */
function TimeButton({
  value,
  onChange,
  range,
  label,
  disabled,
  id,
}: {
  value: Date;
  onChange(value: Date): void;
  range: Range;
  label: string;
  disabled: boolean;
  id?: string;
}) {
  const { min, max, step } = range;
  const options = useRef<HTMLDivElement>(null);
  // Set on opening until the first item takes focus or the pointer moves in.
  const landing = useRef(false);
  const selected = slotKey(value);
  const slots = withValue(slotsOf(value, step), value);
  const outOfRange = (date: Date) =>
    (!!min && date < min) || (!!max && date > max);
  return (
    <MenuRoot
      onOpenChange={(open) => {
        landing.current = open;
        if (!open) return;
        // Open on the chosen time rather than at midnight.
        requestAnimationFrame(() =>
          options.current
            ?.querySelector('[aria-checked="true"]')
            ?.scrollIntoView?.({ block: "center" }),
        );
      }}
    >
      <MenuTrigger
        disabled={disabled}
        render={
          <FieldButton
            id={id}
            aria-label={`${label} time: ${timeLabel(value)}`}
          />
        }
      >
        {timeLabel(value)}
      </MenuTrigger>
      <MenuPopup align="start">
        <div ref={options} className="buzz-date-time-options">
          <MenuRadioGroup
            value={selected}
            aria-label={`${label} time`}
            onPointerMove={() => {
              landing.current = false;
            }}
            onFocus={(event) => {
              // The menu highlights its first time when opened from the
              // keyboard. Move that to the chosen one, so the arrows go on
              // from it. Focusing an item highlights it.
              if (!landing.current) return;
              landing.current = false;
              const chosen = options.current?.querySelector<HTMLElement>(
                '[aria-checked="true"]:not([data-disabled])',
              );
              if (chosen && chosen !== event.target) chosen.focus();
            }}
            onValueChange={(key: string) => {
              const slot = slots.find((entry) => slotKey(entry) === key);
              if (slot) onChange(slot);
            }}
          >
            {slots.map((slot) => (
              <MenuRadioItem
                key={slotKey(slot)}
                value={slotKey(slot)}
                disabled={outOfRange(slot)}
                closeOnClick
              >
                {timeLabel(slot)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </div>
      </MenuPopup>
    </MenuRoot>
  );
}

/**
 * Choose a day on a calendar and a time from a list, inside `[min, max]`.
 * Days and times out of range can't be chosen, so there is no late error.
 * Inline shows the calendar; compact puts the day and the time side by side
 * as buttons, and the calendar opens from the day. The caller owns presets,
 * confirmation and the summary of what was chosen.
 */
export function DateTimePicker({
  value,
  onChange,
  min,
  max,
  step = 30,
  label = "Date and time",
  disabled = false,
  layout = "inline",
}: {
  value: Date;
  onChange(value: Date): void;
  min?: Date | undefined;
  max?: Date | undefined;
  /** Minutes between the times offered. */
  step?: number;
  /** Names the calendar and time controls, such as "Send time". */
  label?: string;
  disabled?: boolean;
  layout?: "inline" | "compact";
}) {
  const timeId = useId();
  const fields = {
    value,
    onChange,
    range: { min, max, step },
    label,
    disabled,
  };
  if (layout === "compact")
    return (
      <div
        className="buzz-date-time-picker"
        data-layout="compact"
        data-buzz-ui=""
      >
        <DayButton {...fields} />
        <TimeButton {...fields} />
      </div>
    );
  return (
    <div className="buzz-date-time-picker" data-buzz-ui="">
      <DayCalendar {...fields} />
      <Field label="Time" controlId={timeId}>
        <TimeButton {...fields} id={timeId} />
      </Field>
    </div>
  );
}
