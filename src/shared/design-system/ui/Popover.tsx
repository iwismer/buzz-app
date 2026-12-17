import { Popover as BasePopover } from "@base-ui/react/popover";
import type { ComponentProps } from "react";
import { useFinalFocusUnlessMoved } from "./finalFocus";
import { hoverOpenTiming, type HoverOpen } from "./hoverIntent";
import {
  bool,
  derive,
  node,
  oneOf,
  pluginProps,
  str,
  valueFn,
} from "../plugin-props";

export const PopoverRoot = BasePopover.Root;
export type PopoverHandle<Payload = unknown> = BasePopover.Handle<Payload>;
/** Connects one PopoverRoot to detached PopoverTriggers, such as a list's rows. */
export const createPopoverHandle = BasePopover.createHandle;

type PopoverTriggerProps<Payload> = Omit<
  BasePopover.Trigger.Props<Payload>,
  "openOnHover" | "delay" | "closeDelay"
> & {
  /** Opening on hover takes its timing from a DESIGN.md "Hover timing" bucket. */
  openOnHover?: HoverOpen | false | undefined;
};

export function PopoverTrigger<Payload>({
  openOnHover,
  ...props
}: PopoverTriggerProps<Payload>) {
  return (
    <BasePopover.Trigger
      {...props}
      {...(openOnHover && {
        openOnHover: true,
        ...hoverOpenTiming[openOnHover],
      })}
    />
  );
}
export const PopoverClose = BasePopover.Close;

// The feature retains its content and state; this frame owns material, motion,
// viewport constraints and stacking. Base UI owns focus, dismissal and placement.
type PopoverPopupProps = Omit<
  ComponentProps<typeof BasePopover.Popup>,
  "className"
> &
  Pick<
    ComponentProps<typeof BasePopover.Positioner>,
    | "side"
    | "align"
    | "sideOffset"
    | "alignOffset"
    | "collisionBoundary"
    | "collisionPadding"
    | "collisionAvoidance"
    | "anchor"
    | "sticky"
  > & {
    /** Preserve an explicitly themed surface across the portal. */
    colorMode?: "light" | "dark" | undefined;
    /** Compact account/action surfaces use 8px corners as well as a narrower width.
     * Fit takes the width its content asks for, up to the space available. */
    size?: "compact" | "default" | "wide" | "fit";
    /** Cards wrap inset rows with matching corners. Embedded pickers use none. */
    padding?: "content" | "list" | "cards" | "none";
    /** Overlay lifts a surface above the whole app, such as a tour. */
    elevation?: "default" | "overlay";
  };

export function PopoverPopup({
  side = "bottom",
  align = "start",
  sideOffset = 8,
  alignOffset,
  collisionBoundary,
  collisionPadding = 8,
  collisionAvoidance,
  anchor,
  sticky,
  size = "default",
  padding = "content",
  elevation = "default",
  colorMode,
  finalFocus,
  ref,
  ...props
}: PopoverPopupProps) {
  const focus = useFinalFocusUnlessMoved(finalFocus, ref);
  return (
    <BasePopover.Portal>
      <BasePopover.Positioner
        className="buzz-popover-positioner"
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionBoundary={collisionBoundary}
        collisionPadding={collisionPadding}
        collisionAvoidance={collisionAvoidance}
        anchor={anchor}
        sticky={sticky}
      >
        <BasePopover.Popup
          {...props}
          ref={focus.ref}
          finalFocus={focus.finalFocus}
          data-buzz-ui=""
          data-size={size}
          data-padding={padding}
          data-elevation={elevation}
          data-color-mode={colorMode}
          className={`buzz-popover-popup text-body ${colorMode ?? ""}`}
        />
      </BasePopover.Positioner>
    </BasePopover.Portal>
  );
}

export function PopoverTitle(
  props: Omit<ComponentProps<typeof BasePopover.Title>, "className">,
) {
  return (
    <BasePopover.Title {...props} className="buzz-popover-title text-label" />
  );
}

export function PopoverDescription(
  props: Omit<ComponentProps<typeof BasePopover.Description>, "className">,
) {
  return (
    <BasePopover.Description
      {...props}
      className="buzz-popover-description text-body-sm"
    />
  );
}

/** Whether a title or description renders anything. */
const shown = (value: unknown): boolean => {
  const content = node(value);
  if (Array.isArray(content)) return content.some(shown);
  if (typeof content === "string") return content.trim() !== "";
  return (
    content !== undefined && content !== null && typeof content !== "boolean"
  );
};

/**
 * A plugin's popover: its root's state and its popup. The adapter makes the
 * trigger from `label`, `aria-label`, `icon` and `disabled`.
 */
export const plugin = pluginProps<
  ComponentProps<typeof PopoverRoot> & PopoverPopupProps
>()({
  open: bool,
  defaultOpen: bool,
  onOpenChange: valueFn,
  side: oneOf("top", "right", "bottom", "left").or("bottom"),
  align: oneOf("start", "center", "end").or("start"),
  size: oneOf("compact", "default", "wide", "fit").or("default"),
  // A title names the popup itself; otherwise it takes the trigger's name.
  "aria-label": derive(["title", "label", "aria-label"], (props) =>
    shown(props.title)
      ? undefined
      : (str(props["aria-label"]) ?? str(props.label)),
  ),
  children: derive(["title", "description", "children"], (props) => {
    const { title, description } = props;
    return (
      <>
        {shown(title) && <PopoverTitle>{node(title)}</PopoverTitle>}
        {shown(description) && (
          <PopoverDescription>{node(description)}</PopoverDescription>
        )}
        {node(props.children)}
      </>
    );
  }),
});
