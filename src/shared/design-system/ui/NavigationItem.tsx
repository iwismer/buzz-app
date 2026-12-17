import { Button as BaseButton } from "@base-ui/react/button";
import type { ComponentProps, ReactNode } from "react";
import {
  bool,
  derive,
  element,
  fn,
  node,
  oneOf,
  pluginProps,
  str,
} from "../plugin-props";

/** One navigation surface for a primary row and independent sibling controls.
 * The primary NavigationItem still owns focus and aria-current. */
export function NavigationCard({
  className,
  children,
  footer,
  body,
  tone = "default",
  ...props
}: ComponentProps<"div"> & {
  footer?: ReactNode;
  body?: ReactNode;
  tone?: "default" | "tonal" | "inset";
}) {
  return (
    <div
      {...props}
      data-buzz-ui=""
      data-navigation-card=""
      data-tone={tone}
      className={`navigation-card ${className ?? ""}`}
    >
      <div className="navigation-card-row">{children}</div>
      {footer && <div className="navigation-card-footer">{footer}</div>}
      {body && <div className="navigation-card-body">{body}</div>}
    </div>
  );
}

export function NavigationItem({
  label,
  icon,
  trailing,
  selected = false,
  highlighted = false,
  inset = false,
  variant = "row",
  multiline = false,
  ...props
}: {
  label: ReactNode;
  icon?: ReactNode;
  trailing?: ReactNode;
  selected?: boolean;
  /** Transient picker focus; persistent navigation selection stays separate. */
  highlighted?: boolean;
  inset?: boolean;
  /** `avatar` is an identity tile: its label stays the accessible name only. */
  variant?: "row" | "pill" | "option" | "search" | "text" | "avatar" | "tile";
  /** Stacked labels grow the row without clipping its primary target. */
  multiline?: boolean;
} & Omit<ComponentProps<typeof BaseButton>, "className" | "children">) {
  return (
    <BaseButton
      {...props}
      type={props.type ?? "button"}
      data-variant={variant}
      data-multiline={multiline || undefined}
      data-buzz-ui=""
      className="navigation-item"
      data-selected={selected || undefined}
      data-highlighted={highlighted || undefined}
      data-inset={inset || undefined}
      aria-current={props["aria-current"] ?? (selected ? "page" : undefined)}
    >
      {icon}
      <span className="navigation-item-label">{label}</span>
      {trailing ? (
        <span className="navigation-item-trailing">{trailing}</span>
      ) : null}
    </BaseButton>
  );
}

/**
 * What a plugin's row shares with every navigation row: the plugin, not a
 * router, says which one is current. `current` refines what `aria-current`
 * reads while it is `selected`.
 */
export const pluginNavigationRow = {
  selected: bool.or(false),
  "aria-current": derive(["selected", "current"], (props) =>
    props.selected === true
      ? (oneOf("page", "location", "step", "true")(props.current) ?? "page")
      : undefined,
  ),
  onClick: fn,
  disabled: bool.or(false),
  "aria-label": str,
};

export const plugin = {
  NavigationItem: pluginProps<ComponentProps<typeof NavigationItem>>()({
    ...pluginNavigationRow,
    label: node.or(null),
    icon: element,
    trailing: node,
    variant: oneOf("row", "pill").or("row"),
    multiline: bool.or(false),
  }),
};
