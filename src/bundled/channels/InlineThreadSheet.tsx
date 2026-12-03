import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ConfirmedChannel,
  confirmedChannel,
} from "../../features/conversation/ConfirmedChannel";
import {
  ConversationChannel,
  ConversationThread,
  useMediaReview,
} from "../../features/conversation/Conversation";
import type { ConversationExtensions } from "../../features/conversation/contracts";
import {
  ComposerScopeProvider,
  composerHost,
  useComposerDock,
  useComposerScope,
} from "../../features/messages/composer-overlay";
import { ComposerSheet } from "../../features/messages/ComposerSheet";
import {
  INLINE_THREAD_INTRO,
  InlineThreadIntro,
  type InlineThreadIntroStep,
  introducesInlineThreads,
} from "../../features/messages/InlineThreadIntro";
import { LayerReader } from "../../features/messages/LayerReader";
import { ThreadLinkOffer } from "../../features/messages/thread-link-offer";
import { holdsMessageLinkOffer } from "../../features/messages/use-message-link-offer";
import { MessageManagementStatus } from "../../features/messages/MessageManagement";
import type { MessageLinkOrigin } from "../../features/messages/MessageRow";
import type { ThreadPanelProps } from "../../features/messages/ThreadPanel";
import type { PageNavigation } from "../../features/navigation/service";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import type { Seen } from "../../features/seen/service";
import { Button } from "../../shared/design-system/ui/Button";

/** The reply box's placeholder, guessed from the root's row in the
 * view so the view's composer can turn into it as the sheet opens. The reply
 * box corrects it once it mounts. */
function guessPlaceholder(rootId: string) {
  const row = document.querySelector(
    `[data-message-id="${CSS.escape(rootId)}"]`,
  );
  const author = row?.querySelector("strong")?.textContent?.trim();
  return author ? `Reply in thread to ${author}` : "Reply in thread";
}

/** What a thread of another conversation needs to be read here. */
export type LinkedConversation = Readonly<{
  scope: string;
  extensions?: ConversationExtensions | undefined;
  openLink(url: string, origin?: MessageLinkOrigin): boolean;
  canOpenLink(target: string): boolean;
}>;

/** The thread's own conversation, when it is not the one on screen: its
 * reply box, mentions, read state and media review are that channel's, as a
 * thread tab's are. */
function LinkedChannel({
  session,
  channel,
  linked,
  children,
}: {
  session: RelaySession;
  channel: ChannelSummary;
  linked: LinkedConversation;
  children: ReactNode;
}) {
  const media = useMediaReview();
  // Rows are memoized: one stable opener reads the page's latest when chosen.
  const latest = useRef(linked.openLink);
  useLayoutEffect(() => {
    latest.current = linked.openLink;
  });
  const onOpenLink = useCallback(
    (url: string, origin?: MessageLinkOrigin) => latest.current(url, origin),
    [],
  );
  return (
    <ConversationChannel
      session={session}
      scope={linked.scope}
      extensions={linked.extensions}
      channel={channel}
      interactions={{
        onOpenLink,
        canOpenLink: linked.canOpenLink,
        onOpenMediaReview: media.open,
      }}
      mediaReview={media.review}
    >
      <MessageManagementStatus />
      {children}
    </ConversationChannel>
  );
}

/** The conversation's inline thread: a dialog drawn over the conversation's
 * composer, with the thread's own reply box in its place. The address owns
 * whether it is open; this only presents it. The viewer's first one
 * introduces itself. The thread and its layers mount once the relay has
 * confirmed the channel, as a thread tab's do; until then the sheet waits.
 * The thread may be another conversation's, opened by a link to it: `linked`
 * then gives it that conversation, and `parent` names it in the header. */
export function InlineThreadSheet({
  session,
  channelId,
  channel,
  linked,
  parent,
  rootId,
  messageId,
  linkNavigation,
  revealsFocus = true,
  composerOpening,
  navigation,
  tall,
  seen,
  close,
  leavesFocus,
  moveToTab,
  onResolvedRoot,
}: {
  session: RelaySession;
  /** The thread's conversation. */
  channelId: string;
  /** That conversation as it is listed, which may be from saved membership,
   * or not at all once access to it is lost. */
  channel: ChannelSummary | undefined;
  /** Set when that conversation is not the one on screen. */
  linked?: LinkedConversation | undefined;
  /** Where the thread lives, when that is not the conversation on screen. */
  parent?: ThreadPanelProps["parent"];
  rootId: string;
  /** The reply a link named, which the thread opens at. */
  messageId?: string | undefined;
  linkNavigation?: PageNavigation | undefined;
  /** False when the sheet draws behind something the person chose while it
   * was held: neither its reply box nor a linked reply takes focus as it is
   * revealed. */
  revealsFocus?: boolean | undefined;
  composerOpening?: ThreadPanelProps["composerOpening"];
  /** The addressed thread visit, independent of inline placement. */
  navigation?: PageNavigation | undefined;
  /** A layer sits over it: it grows to fit that layer until it closes. */
  tall: boolean;
  /** Records that the viewer has been shown the intro. */
  seen?: Seen | undefined;
  /** Explicit close: ✕, Escape or the scrim. */
  close(): void;
  /** True when the sheet's owner closes it and moves focus itself. */
  leavesFocus?: (() => boolean) | undefined;
  /** Moves the thread to a side-pane tab. */
  moveToTab(): void;
  /** The thread's verified root and the message the reader confirmed under it. */
  onResolvedRoot?: ((rootId: string, messageId: string) => void) | undefined;
}) {
  const view = useComposerScope();
  const dock = useComposerDock(view?.handle);
  // Decided once per thread opening; a thread closed mid-intro shows it again.
  const [intro, setIntro] = useState<InlineThreadIntroStep | undefined>(() =>
    introducesInlineThreads(seen) ? 1 : undefined,
  );
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [placeholder] = useState(() => guessPlaceholder(rootId));
  // The reply box takes focus once the thread is drawn, not while hidden.
  const [focusRequest, setFocusRequest] = useState(0);
  const revealFocus = useRef(revealsFocus);
  revealFocus.current = revealsFocus;
  // A visit a page may claim is offered before the sheet draws: the view
  // beneath stays as it is until no page takes it, so a claimed thread opens
  // straight to its page.
  const [heldFor, setHeldFor] = useState(() =>
    holdsMessageLinkOffer(linkNavigation) ? linkNavigation : undefined,
  );
  const held = !!linkNavigation && heldFor === linkNavigation;
  const release = useCallback(() => setHeldFor(undefined), []);
  // Let the sheet paint before the thread mounts and positions its rows.
  const [threadMounted, setThreadMounted] = useState(false);
  useEffect(() => {
    if (held) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => startTransition(() => setThreadMounted(true)));
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timer) clearTimeout(timer);
    };
  }, [held]);
  if (held)
    return (
      <ThreadLinkOffer
        key={linkNavigation.openingId}
        session={session}
        confirmed={!!confirmedChannel("thread", channel, session.viewer)}
        channelId={channelId}
        messageId={messageId ?? rootId}
        threadRootId={rootId}
        navigation={linkNavigation}
        onSettled={release}
      />
    );
  const host = dock ? composerHost(view?.handle) : null;
  if (!host) return null;
  return (
    <>
      <ComposerSheet
        open
        onOpenChange={(next) => {
          if (!next) close();
        }}
        host={host}
        leavesFocus={leavesFocus}
        title="Thread"
        // The reader runs beneath the header, so the header names where the
        // thread lives, as a thread tab does above its history.
        // A long name ends in an ellipsis inside its own button, which keeps
        // the button's focus ring whole.
        description={
          parent && (
            <span className="flex min-w-0 items-baseline whitespace-pre text-caption [&>button]:shrink">
              in{" "}
              <Button variant="link" size="inline" onClick={parent.open}>
                <span className="truncate">{parent.label}</span>
              </Button>
            </span>
          )
        }
        containsComposer
        tall={tall}
        quick={{
          placeholder,
          onReveal: () => {
            if (revealFocus.current) setFocusRequest(1);
          },
        }}
        spotlight={intro}
        onSpotlightAnchor={setAnchor}
        onMoveToTab={() => {
          if (intro) seen?.mark(INLINE_THREAD_INTRO);
          moveToTab();
        }}
      >
        {threadMounted && (
          <ConfirmedChannel
            session={session}
            view="thread"
            channelId={channelId}
            channel={channel}
          >
            {(confirmed) => {
              const thread = (
                // The thread's own view, for the details and panels its rows open.
                <ComposerScopeProvider rootId={rootId}>
                  <ConversationThread
                    messageId={messageId ?? rootId}
                    revealSelected={messageId !== undefined}
                    revealFocus={revealsFocus}
                    linkNavigation={linkNavigation}
                    composerOpening={composerOpening}
                    navigation={navigation}
                    focusRequest={focusRequest}
                    onResolvedRoot={onResolvedRoot}
                    threadRootId={rootId}
                  />
                  <LayerReader channelId={confirmed.id} />
                </ComposerScopeProvider>
              );
              return linked ? (
                <LinkedChannel
                  session={session}
                  channel={confirmed}
                  linked={linked}
                >
                  {thread}
                </LinkedChannel>
              ) : (
                thread
              );
            }}
          </ConfirmedChannel>
        )}
      </ComposerSheet>
      {intro && (
        <InlineThreadIntro
          seen={seen}
          step={intro}
          anchor={anchor}
          onNext={() => setIntro(2)}
          onDone={() => setIntro(undefined)}
        />
      )}
    </>
  );
}
