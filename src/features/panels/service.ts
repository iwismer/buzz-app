// FOUNDATION: Target-based panel contributions, independent of page layout.
import { Service, type Context } from "@deepseek-ai/cordis";
import type { ComponentType } from "react";
import {
  PanelWorkspace,
  usePanelTabTitle,
  type PanelWorkspaceProps as HostPanelWorkspaceProps,
  type PanelWorkspaceItem as HostPanelWorkspaceItem,
} from "./PanelWorkspace";
import { usePluginPanelSplit } from "./usePanelSplit";
import type { Attachment, ChannelSummary } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import {
  createContributions,
  resolveMatch,
  type Contribution,
  type MatchOrder,
} from "../../plugins/contributions";

/** Plugin tab data; host opening, drag and menu lifetimes stay private. */
export type PanelWorkspaceItem = Pick<
  HostPanelWorkspaceItem,
  "id" | "label" | "icon" | "content" | "close" | "toolbar"
>;
export type PanelWorkspaceProps = Pick<
  HostPanelWorkspaceProps,
  "value" | "select" | "actions" | "label" | "focusOnMount"
> & { items: PanelWorkspaceItem[] };

export type PanelContext = Readonly<{
  /** Originating conversation, not a claim of thread-level scope or access. */
  channelId: string;
  /** Thread root of the message the panel was opened from, when there is one. */
  rootId?: string;
  /** Open an image or video in the host conversation viewer. False when retired. */
  openMedia?(messageId: string, attachment: Attachment): boolean;
  canOpen(target: string): boolean;
  /**
   * Open a target through the host. A tab replaces itself; a channel drawer or
   * side column opens the target as a tab. False after this opening is retired.
   */
  open(target: string): boolean;
  /** Drill into a child while the channel host retains the previous view. */
  push?(target: string): boolean;
}>;
/** Public presentation context, not authentication or a live selection service. */
export type ChannelPanelContext = Readonly<{
  scope: string;
  channelId: string;
  channelName: string;
  viewer: string;
  relayUrl: string;
  threadId?: string;
}>;
export type ChannelLauncherProps = {
  context: ChannelPanelContext;
  pressed: boolean;
  /** Open the current conversation’s host-owned member picker. */
  openMembers?: (() => void) | undefined;
  /** Toggles this exact contribution in the page-owned channel panel. */
  toggle(target: string): void;
  /** False after this page binding or exact contribution is retired. */
  available(): boolean;
  /** Presentation only; the page re-resolves targets when opening. */
  canOpen(target: string): boolean;
  /** Open another target, such as a panel URL, as a tab in this channel.
   * False after this page binding or exact contribution is retired. */
  open(target: string): boolean;
};
export type PanelProps = {
  /** Supplied only by a channel presentation; sessions decide when to capture it. */
  channelContext?: ChannelPanelContext | undefined;
  close(): void;
  target: string;
  context?: PanelContext | undefined;
  /** Counts the times a link opened this tab again. Each change asks the
   * panel to show `target` again, as a page it has moved on from. */
  openRequest?: number | undefined;
};
export type Panel = Readonly<{
  id: string;
  title: string;
  /** Optional decorative icon for channel tabs. */
  tabIcon?: ComponentType;
  matches: (url: string) => boolean;
  /** Claim strength when several panels match a target; see `MatchOrder`. */
  order?: MatchOrder | undefined;
  // Optional host launcher; placement stays with the current page or host fallback.
  launcher?: Readonly<{ icon: string; target: string }>;
  /** Optional live controls beside shell search; lifetime remains plugin-owned. */
  toolbar?: ComponentType;
  // Optional channel-header launcher. The page supplies context and owns placement.
  channelLauncher?: ComponentType<ChannelLauncherProps>;
  /** Optional Channels menu placement; eligibility is presentation-only, not access. */
  channelMenu?: Readonly<{
    label: string;
    eligible(channel: ChannelSummary, session: RelaySession): boolean;
    /** Optional button on the selected channel's sidebar row, shown while
     * the row is pointed at or holds focus. The host draws a plus before
     * `text`; `label` stays its accessible name. It opens like the item and
     * shows only where both `eligible` and its own `eligible` (default true)
     * hold. */
    rowButton?: Readonly<{
      text: string;
      eligible?(channel: ChannelSummary, session: RelaySession): boolean;
    }>;
  }>;
  /** Optional context menu action for links to this panel. */
  linkMenu?: Readonly<{
    label: string;
    icon?: ComponentType;
  }>;
  /**
   * Channel launchers default to the bottom drawer; side reuses the companion
   * column; tab uses the channel's side pane unless placement opens the panel
   * inline.
   */
  channelPlacement?: "bottom" | "side" | "tab";
  /** Tabs opened from links stay until closed, like a channel tool's, instead
   * of giving way to the next link or thread. */
  keepOpen?: boolean;
  /** Opt into conversation detail addresses and Back/Forward/Close behavior. */
  addressable?: true;
  /**
   * False keeps it a tab when the viewer opens things inline. A dialog
   * unmounts on Back and Close. Use false for panels that must stay mounted
   * when their view closes, such as a call or a running app.
   */
  inline?: false;
  /** Mount tab content on first selection, then retain it for the workspace visit.
   * Component-provided titles and local detail tabs are also deferred. */
  deferUntilShown?: boolean;
  component: ComponentType<PanelProps>;
}>;
export type RegisteredPanel = Contribution<Panel>;
export type PanelOpening = {
  /** The conversation it was opened in, where the panel acts. */
  channelId: string;
  /** Thread root of the message the opening link was in. */
  rootId?: string;
  /** The conversation its tab is beside, and its visit addresses, when that
   * is not the one it was opened in; see `panelBeside`. */
  beside?: string;
  panel: RegisteredPanel;
  target: string;
  channelContext?: ChannelPanelContext;
  /** See `PanelProps.openRequest`. */
  openRequest?: number;
};
/** The panel a link opens, kept in the thread it was opened from. */
export const panelOpening = (
  panels: Pick<Panels, "resolve">,
  channelId: string,
  target: string,
  rootId?: string,
): PanelOpening | undefined => {
  const panel = panels.resolve(target);
  return panel && { channelId, ...(rootId && { rootId }), panel, target };
};
/** `opening` as a tab beside `channelId`'s conversation, the one on screen.
 * A panel opened in a thread of another conversation, read inline over this
 * one, keeps the reader here: its tab, and the visit that addresses it,
 * belong to the conversation it is beside. It still acts where it was
 * opened, in that thread. */
export const panelBeside = (
  opening: PanelOpening,
  channelId: string,
): PanelOpening => {
  const { beside: _beside, ...origin } = opening;
  return origin.channelId === channelId
    ? origin
    : { ...origin, beside: channelId };
};
/** The conversation `opening`'s tab is beside. */
export const panelSide = (
  opening: Pick<PanelOpening, "channelId" | "beside">,
) => opening.beside ?? opening.channelId;
/** A target to open beside a conversation, as if the viewer clicked a link
 * to it there. */
export type PanelOpenRequest = Readonly<{
  target: string;
  channelId: string;
  /** The thread it is opened from, absent at the channel's top level. */
  rootId?: string;
}>;
export type Panels = {
  /** Host presentation, available to installed modules through injection. */
  ui: {
    Workspace: ComponentType<PanelWorkspaceProps>;
    /** Stable names should include the plugin ID; scope is the session workspace. */
    useSplit: typeof usePluginPanelSplit;
  };
  register(panel: Panel): void;
  resolve(target: string): RegisteredPanel | undefined;
  snapshot(): readonly RegisteredPanel[];
  subscribe(listener: () => void): () => void;
  /** Opens `request.target` beside its conversation if a page shows that
   * channel now; false when none does or no panel handles the target. */
  requestOpen(request: PanelOpenRequest): boolean;
  /** A page showing conversations answers open requests while it does. */
  handleOpenRequests(
    handler: (request: PanelOpenRequest) => boolean,
  ): () => void;
  /** React hook for a panel component: names its tab, in place of the static
   * `title`, while mounted, with an optional icon. Also works in a host workspace.
   * Does nothing outside a tab. Absent on hosts
   * that predate it, so feature-detect before calling. */
  useTabTitle?: typeof usePanelTabTitle;
};
declare module "@deepseek-ai/cordis" {
  interface Context {
    panels: Panels;
  }
}
export class PanelsService extends Service implements Panels {
  readonly ui: Panels["ui"] = Object.freeze({
    Workspace: PanelWorkspace,
    useSplit: usePluginPanelSplit,
  });
  private readonly panels;
  constructor(ctx: Context) {
    super(ctx, "panels");
    this.panels = createContributions<Panel>(ctx);
  }
  private readonly openHandlers = new Set<
    (request: PanelOpenRequest) => boolean
  >();
  useTabTitle = usePanelTabTitle;
  snapshot = () => this.panels.snapshot();
  subscribe = (listener: () => void) => this.panels.subscribe(listener);
  requestOpen = (request: PanelOpenRequest) => {
    if (!this.resolve(request.target)) return false;
    for (const handler of this.openHandlers) if (handler(request)) return true;
    return false;
  };
  handleOpenRequests = (handler: (request: PanelOpenRequest) => boolean) => {
    this.openHandlers.add(handler);
    return () => {
      this.openHandlers.delete(handler);
    };
  };
  resolve = (target: string) => resolveMatch(this.panels.snapshot(), target);
  register(panel: Panel) {
    if (
      !panel ||
      typeof panel.id !== "string" ||
      !/^[a-z0-9][a-z0-9._-]*$/.test(panel.id) ||
      typeof panel.title !== "string" ||
      !panel.title.trim() ||
      typeof panel.matches !== "function" ||
      typeof panel.component !== "function"
    ) {
      throw new Error("A panel needs an id, title, matcher, and component");
    }
    if (
      panel.order !== undefined &&
      typeof panel.order !== "number" &&
      typeof panel.order !== "function"
    )
      throw new Error("A panel order must be a number or function");
    if (
      panel.launcher !== undefined &&
      (!panel.launcher ||
        typeof panel.launcher.icon !== "string" ||
        !panel.launcher.icon.trim() ||
        typeof panel.launcher.target !== "string")
    ) {
      throw new Error("A panel launcher needs an icon and target string");
    }
    if (panel.toolbar !== undefined && typeof panel.toolbar !== "function")
      throw new Error("A panel toolbar needs a component");
    if (
      panel.channelLauncher !== undefined &&
      typeof panel.channelLauncher !== "function"
    )
      throw new Error("A channel launcher needs a component");
    if (
      panel.channelMenu !== undefined &&
      (!panel.channelMenu ||
        typeof panel.channelMenu.label !== "string" ||
        !panel.channelMenu.label.trim() ||
        typeof panel.channelMenu.eligible !== "function")
    )
      throw new Error(
        "A channel menu launcher needs a label and eligibility predicate",
      );
    const rowButton = panel.channelMenu?.rowButton;
    if (
      rowButton !== undefined &&
      (!rowButton ||
        typeof rowButton.text !== "string" ||
        !rowButton.text.trim() ||
        [...rowButton.text].length > 40 ||
        /[\p{Cc}\p{Bidi_Control}]/u.test(rowButton.text) ||
        (rowButton.eligible !== undefined &&
          typeof rowButton.eligible !== "function"))
    )
      throw new Error(
        "A channel menu row button needs short, plain text and an optional eligibility predicate",
      );
    const { linkMenu, ...definition } = panel;
    let menuAction: Panel["linkMenu"];
    if (linkMenu !== undefined) {
      const { label, icon } = linkMenu ?? {};
      if (
        typeof label !== "string" ||
        !label.trim() ||
        [...label].length > 120 ||
        /[\p{Cc}\p{Bidi_Control}]/u.test(label) ||
        (icon !== undefined && typeof icon !== "function")
      )
        throw new Error(
          "A link menu action needs a short, plain-text label and optional icon component",
        );
      menuAction = Object.freeze({ label, ...(icon && { icon }) });
    }
    if (
      panel.channelPlacement !== undefined &&
      panel.channelPlacement !== "bottom" &&
      panel.channelPlacement !== "side" &&
      panel.channelPlacement !== "tab"
    )
      throw new Error("A channel placement must be bottom, side or tab");
    if (panel.keepOpen !== undefined && typeof panel.keepOpen !== "boolean")
      throw new Error("A panel's keepOpen must be a boolean");
    if (panel.addressable !== undefined && panel.addressable !== true)
      throw new Error("A panel's addressable must be true when set");
    if (
      panel.deferUntilShown !== undefined &&
      typeof panel.deferUntilShown !== "boolean"
    )
      throw new Error("A panel's deferUntilShown must be a boolean");
    this.panels.register(this.ctx, {
      ...definition,
      ...(menuAction && { linkMenu: menuAction }),
      ...(panel.launcher && { launcher: Object.freeze({ ...panel.launcher }) }),
      ...(panel.channelMenu && {
        channelMenu: Object.freeze({
          ...panel.channelMenu,
          ...(rowButton && {
            rowButton: Object.freeze({
              text: rowButton.text,
              ...(rowButton.eligible && { eligible: rowButton.eligible }),
            }),
          }),
        }),
      }),
    });
  }
}
