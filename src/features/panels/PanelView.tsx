import {
  Component,
  memo,
  type ReactNode,
  useCallback,
  useInsertionEffect,
  useMemo,
  useRef,
} from "react";
import type { Attachment } from "../relay/contracts";
import type { PanelProps, RegisteredPanel } from "./service";

type ViewProps = PanelProps & {
  panel: RegisteredPanel;
  /** Host-owned identity when several addresses inspect the same content. */
  contentKey?: string | undefined;
  /** Host-owned opening identity; changing it retires earlier callbacks. */
  opening?: unknown;
};

// Pages own placement and closing; this boundary contains a plugin's render errors.
// Hosts rebuild `close` and event handlers on every render, as when tabs change.
// The panel gets stable stand-ins for event callbacks scoped to the current
// opening while passing `canOpen` directly (since panels read it during render),
// so a panel re-renders for its own state or a real change of target, panel
// availability, or context without letting a retired opening act on its replacement.
export function PanelView({
  panel,
  contentKey,
  opening,
  target,
  close,
  context,
  channelContext,
  openRequest,
}: ViewProps) {
  const channelId = context?.channelId;
  const rootId = context?.rootId;
  const canOpen = context?.canOpen;
  const push = !!context?.push;
  const openMedia = !!context?.openMedia;
  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening gets its own token so retired callbacks go inert.
  const epoch = useMemo(
    () => ({}),
    [panel, contentKey, opening, target, channelId, rootId],
  );
  const latest = useRef<{
    close: ViewProps["close"];
    context: ViewProps["context"];
    epoch: object | undefined;
  }>({ close, context, epoch });
  useInsertionEffect(() => {
    latest.current = { close, context, epoch };
    return () => {
      if (latest.current.epoch === epoch) latest.current.epoch = undefined;
    };
  });
  const stableClose = useCallback(() => {
    if (latest.current.epoch !== epoch) return;
    latest.current.close();
  }, [epoch]);
  const stableContext = useMemo(
    () =>
      channelId === undefined || !canOpen
        ? undefined
        : {
            channelId,
            ...(rootId !== undefined && { rootId }),
            canOpen,
            open: (next: string) =>
              latest.current.epoch === epoch &&
              (latest.current.context?.open(next) ?? false),
            ...(push && {
              push: (next: string) =>
                latest.current.epoch === epoch &&
                (latest.current.context?.push?.(next) ?? false),
            }),
            ...(openMedia && {
              openMedia: (messageId: string, attachment: Attachment) =>
                latest.current.epoch === epoch &&
                (latest.current.context?.openMedia?.(messageId, attachment) ??
                  false),
            }),
          },
    [epoch, channelId, rootId, canOpen, push, openMedia],
  );
  // Compared by value: hosts may build this object inline.
  const scope = channelContext?.scope;
  const channel = channelContext?.channelId;
  const channelName = channelContext?.channelName;
  const viewer = channelContext?.viewer;
  const relayUrl = channelContext?.relayUrl;
  const threadId = channelContext?.threadId;
  const stableChannel = useMemo(
    () =>
      scope === undefined ||
      channel === undefined ||
      channelName === undefined ||
      viewer === undefined ||
      relayUrl === undefined
        ? undefined
        : {
            scope,
            channelId: channel,
            channelName,
            viewer,
            relayUrl,
            ...(threadId !== undefined && { threadId }),
          },
    [scope, channel, channelName, viewer, relayUrl, threadId],
  );
  return (
    <PanelContent
      panel={panel}
      contentKey={contentKey}
      target={target}
      close={stableClose}
      context={stableContext}
      channelContext={stableChannel}
      openRequest={openRequest}
    />
  );
}

const PanelContent = memo(function PanelContent({
  panel,
  contentKey,
  ...props
}: ViewProps) {
  const Content = panel.component;
  return (
    <PanelBoundary
      key={`${panel.key}:${panel.revision}:${contentKey ?? props.target}`}
    >
      <Content {...props} />
    </PanelBoundary>
  );
});

class PanelBoundary extends Component<
  { children: ReactNode },
  { error: string | null }
> {
  state: { error: string | null } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error: String(error) };
  }
  render() {
    return this.state.error ? (
      <div role="alert" className="notice">
        <h3>This panel couldn’t open</h3>
        <p>{this.state.error}</p>
      </div>
    ) : (
      this.props.children
    );
  }
}
