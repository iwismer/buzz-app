import { useChannelIdentityNames } from "../identity-names/react";
import {
  createContext,
  isValidElement,
  memo,
  useContext,
  useMemo,
  useState,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from "react";
import type { RelaySession } from "../relay/session";
import type { ComposerSession } from "./composer-session";
import { MessageLink } from "../conversation/MessageLink";
import { LinkMessageIdContext } from "../conversation/LinkLabelContext";
import { remarkLinkForms } from "./link-forms";
import { parseBuzzLink } from "../navigation/buzz-links";
import { splitPartition } from "../relay/partition";
import { bareHostParts, messageLinkParts } from "./message-link-parts";
import { labelText } from "./label-text";
import { placeholder } from "./placeholder-characters";
import {
  ReferenceText,
  channelForLink,
  channelLinkLabel,
  emptyReferenceDirectory,
  ProfileMention,
} from "./ReferenceText";
import { profileKey } from "../profiles/target";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import remarkBreaks from "remark-breaks";
import { remarkSpoilers } from "./remark-spoilers";
import type {
  ConversationExtensions,
  LinkWritten,
} from "../conversation/contracts";
import {
  CodeFence,
  OverflowBatchContext,
  observeTableOverflow,
  observeTableOverflowBatched,
} from "../markdown/code-blocks";
import { DOCUMENT_RENDER_CELLS } from "../markdown/document-profile";
import {
  isMarkdownTooDeep,
  isOverCellBudget,
  MAX_MARKDOWN_DEPTH,
  measureGfmWithoutAutolinks,
  peekGfm,
  remarkCachedTree,
  remarkSingletonGfm,
} from "../markdown/parse-cache";
import {
  inlineWork,
  MAX_INLINE_WORK,
  mayHoldAutolink,
} from "../markdown/parse-cost";
import { InlineText } from "../conversation/InlineText";
import type { ChannelMessage, Profile } from "../relay/contracts";
import {
  emojiMatches,
  isNumericTimeShortcode,
  linkPart,
  messageParts,
} from "../relay/emoji";
import {
  MAX_MARKDOWN_LENGTH,
  safeLinkUrl,
  scanMarkdown,
  visibleHtmlSource,
} from "../relay/message-content";
import styles from "./Messages.module.css";
import {
  checkedHandle,
  type GroupHandles,
  profileMentionNames,
  renderedProfileMentionParts,
} from "./profile-mentions";
import { useGroupHandles } from "./use-group-handles";
import {
  isLiteralMarkdownContext,
  isPlainProse,
  plainProseTree,
  preparedMarkdown,
  recentResults,
  type PreparedMarkdown,
} from "./markdown-preparation";
import type { MediaSize } from "../relay/transport";

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  title?: string;
  alt?: string;
  identifier?: string;
  label?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: {
    hName?: string;
    hProperties?: Record<string, string>;
  };
};

type InlinePart = {
  text: string;
  target?: string | undefined;
  literal?: boolean;
};
export type ProtectedContent = {
  content: string;
  prefix: string;
  parts: InlinePart[];
};

/** Bind exact names on the FULL signed body, before Markdown decodes escapes or
 * divides emphasis. Reference labels must also survive unchanged for resolution. */
export function protectInlineContent(
  row: Pick<
    ChannelMessage,
    | "content"
    | "edited"
    | "attachmentSeams"
    | "mentions"
    | "mentionReferences"
    | "mentionLabels"
    | "emoji"
  > &
    GroupHandles,
  profiles: ReadonlyMap<string, Profile> | undefined,
  prepared: Extract<ReturnType<typeof preparedMarkdown>, { kind: "markdown" }>,
  agents: typeof emptyReferenceDirectory.agents,
  spoilerDelimiters: readonly number[],
): ProtectedContent {
  const { literalRanges } = prepared;
  let rangeIndex = 0;
  const isLiteral = (start: number, end: number) => {
    while (
      literalRanges[rangeIndex] &&
      (literalRanges[rangeIndex]?.end ?? 0) <= start
    )
      rangeIndex++;
    return (literalRanges[rangeIndex]?.start ?? Infinity) < end;
  };

  // Numeric entities can manufacture private-use characters during parsing too.
  // Choose an unused prefix in that decoded source; never trust a fixed marker.
  const decoded = prepared.content.replace(
    /&#(x[a-f\d]{1,6}|\d{1,7});/gi,
    (entity, number: string) => {
      const code =
        number[0]?.toLowerCase() === "x"
          ? Number.parseInt(number.slice(1), 16)
          : Number.parseInt(number, 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    },
  );
  const nonces = new RegExp(
    `[${placeholder.start}${placeholder.mention}](\\d+)${placeholder.separator}`,
    "g",
  );
  const used = new Set([...decoded.matchAll(nonces)].map((match) => match[1]));
  let nonce = 0;
  while (used.has(String(nonce))) nonce++;
  const prefix = `${placeholder.start}${nonce}${placeholder.separator}`;
  const parts: InlinePart[] = [];
  const token = (part: InlinePart) => {
    parts.push(part);
    // Mention edges must keep their punctuation class for emphasis flanking:
    // @Honey* beside italic ! is punctuation on both sides, not a word. The
    // wire itself holds no emphasis there for a parser that does not split
    // out the mention first, since the name's star and the delimiter merge
    // into one run; the exact signed name was kept over italics that other
    // clients could read.
    // U+FFFC is a Unicode symbol, not Markdown syntax. Keep it inside the
    // nonce-protected token so restoration removes only generated characters.
    const start = part.target
      ? `${placeholder.mention}${nonce}${placeholder.separator}`
      : prefix;
    const end =
      part.target && /[\p{P}\p{S}]$/u.test(part.text)
        ? placeholder.mention
        : placeholder.end;
    return `${start}${parts.length - 1}${end}`;
  };
  let offset = 0;
  const content = renderedProfileMentionParts(row, profiles, agents, prepared)
    .map((segment) => {
      const start = offset;
      offset += segment.text.length;
      if (segment.target) return token(segment);
      let partOffset = start;
      return messageParts(segment.text)
        .map((part) => {
          const partStart = partOffset;
          partOffset += part.length;
          const urlPart = linkPart(part);
          let result = "";
          let end = 0;
          // Protect explicitly encoded URL punctuation before GFM's fallback
          // autolinker decodes it. Restore as literal text, not another URL scan.
          const encoded = [...part.matchAll(/&#(58|46|64|x3a|x2e|x40);/gi)].map(
            (match) => ({
              start: match.index,
              end: match.index + match[0].length,
              literal: String.fromCodePoint(
                match[1]?.toLowerCase().startsWith("x")
                  ? Number.parseInt(match[1].slice(1), 16)
                  : Number(match[1]),
              ),
            }),
          );
          const replacements = [
            ...(urlPart
              ? []
              : Array.from(emojiMatches(part, row.emoji ?? []), (match) => ({
                  ...match,
                  // Preserve the full-source boundary after mention segmentation,
                  // including during the inline plugin's later text scan.
                  literal: isNumericTimeShortcode(
                    prepared.content,
                    partStart + match.start,
                    match.emoji.shortcode,
                  )
                    ? part.slice(match.start, match.end)
                    : undefined,
                }))),
            ...(urlPart ? [] : encoded),
            ...spoilerDelimiters
              .filter(
                (start) =>
                  start >= partStart && start + 2 <= partStart + part.length,
              )
              .map((start) => ({
                start: start - partStart,
                end: start - partStart + 2,
                literal: undefined,
                spoiler: true,
              })),
          ].sort((a, b) => a.start - b.start);
          for (const match of replacements) {
            if (
              match.start < end ||
              isLiteral(partStart + match.start, partStart + match.end)
            )
              continue;
            result += part.slice(end, match.start);
            // Angle punctuation preserves the pipes' emphasis flanking while
            // `<` terminates GFM autolinks. The private-use first character is
            // not an HTML/autolink opener, so this remains a text delimiter.
            result +=
              "spoiler" in match
                ? `<${prefix}spoiler${placeholder.end}>`
                : token(
                    match.literal
                      ? { text: match.literal, literal: true }
                      : { text: part.slice(match.start, match.end) },
                  );
            end = match.end;
          }
          return result + part.slice(end);
        })
        .join("");
    })
    .join("");
  return { content, prefix, parts };
}

export const placeholderPattern = (protectedContent: ProtectedContent) =>
  new RegExp(
    `[${placeholder.start}${placeholder.mention}]${protectedContent.prefix.slice(1)}(\\d+)[${placeholder.end}${placeholder.mention}]`,
    "g",
  );

function inlineProtectionKey(
  row: ChannelMessage & GroupHandles,
  profiles: ReadonlyMap<string, Profile> | undefined,
  agents: typeof emptyReferenceDirectory.agents,
) {
  const identities = [...row.mentions, ...(row.mentionReferences ?? [])];
  const mentions = identities.map((id) => [
    id,
    ...profileMentionNames(profiles?.get(id)),
    // Only a checked handle outranks namesakes, so its status rebinds.
    checkedHandle(profiles?.get(id)),
  ]);
  const mentioned = new Set(identities);
  const agentNames = agents
    .filter((agent) => mentioned.has(agent.pubkey))
    .map((agent) => [agent.pubkey, agent.name]);
  const emoji = row.emoji?.map(({ shortcode, url }) => [shortcode, url]);
  return JSON.stringify([
    row.edited === true,
    row.mentionLabels,
    row.attachmentSeams,
    mentions,
    agentNames,
    emoji,
    [...(row.groupHandles ?? [])],
  ]);
}

/** Containers whose children are blocks. Raw HTML anywhere else is inline,
 * including plugin nodes such as `spoiler`, so it stays inline as text. */
const flowParents = new Set([
  "root",
  "blockquote",
  "listItem",
  "footnoteDefinition",
]);

/** Chat never renders raw HTML, but `<harness>` is still something the author
 * typed. Show the exact source as text, with chat line breaks, instead of
 * dropping it. Complete HTML comments stay hidden (`visibleHtmlSource`).
 * Run last: the source is literal, so no mention, emoji or autolink
 * processing applies. */
function remarkLiteralHtml() {
  const literal = (value: string): MarkdownNode[] =>
    value
      .split(/\r?\n|\r/)
      .flatMap((line, index) => [
        ...(index ? [{ type: "break" }] : []),
        ...(line ? [{ type: "text", value: line }] : []),
      ]);
  return (tree: MarkdownNode) => {
    const visit = (parent: MarkdownNode) => {
      if (!parent.children) return;
      parent.children = parent.children.flatMap((child) => {
        if (child.type !== "html") {
          visit(child);
          return [child];
        }
        const source = visibleHtmlSource(child.value ?? "");
        if (!source.trim()) return [];
        const text = literal(source);
        return !flowParents.has(parent.type)
          ? text
          : [
              {
                type: "paragraph",
                children: text,
                ...(child.position ? { position: child.position } : {}),
              },
            ];
      });
    };
    visit(tree);
  };
}

type HtmlNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HtmlNode[];
  value?: string;
};
const blockTags = new Set([
  ...["p", "ul", "ol", "li", "blockquote", "pre", "hr", "section"],
  ...["table", "h1", "h2", "h3", "h4", "h5", "h6"],
]);
const isBlock = (node: HtmlNode | undefined) =>
  node?.type === "root" || blockTags.has(node?.tagName ?? "");
/** Bodies keep authored spaces (`white-space: pre-wrap`), so drop the newlines
 * the renderer writes only as markup: between blocks and after a `<br>`. */
function rehypeMarkupNewlines() {
  return function visit(node: HtmlNode) {
    const children = node.children;
    if (!children) return;
    node.children = children.flatMap((child, index) => {
      if (child.type !== "text") {
        visit(child);
        return [child];
      }
      const before = index ? children[index - 1] : node;
      const after = children[index + 1] ?? node;
      let value = child.value ?? "";
      if (before?.tagName === "br" || isBlock(before))
        value = value.replace(/^\n/, "");
      if (isBlock(after)) value = value.replace(/\n$/, "");
      return value ? [{ ...child, value }] : [];
    });
  };
}
/** Lists and quotes the slot descends into, so their last line keeps it. */
const editedSlotContainers = new Set(["ul", "ol", "li", "blockquote"]);
/** Leave a slot after the body's last rendered line for the edited marker:
 * inside a closing paragraph, list item or quote line, else after the last
 * block, including generated footnotes. Parses are cached by content alone, so
 * every body has the slot and rendering decides whether to fill it. */
function rehypeEditedSlot() {
  return (tree: HtmlNode) => {
    let parent = tree;
    for (;;) {
      const last = parent.children
        ?.filter((child) => child.type === "element")
        .at(-1);
      if (last?.tagName === "p") parent = last;
      else if (last && editedSlotContainers.has(last.tagName ?? "")) {
        parent = last;
        continue;
      }
      break;
    }
    parent.children = [
      ...(parent.children ?? []),
      {
        type: "element",
        tagName: "span",
        properties: { dataEditedSlot: "" },
        children: [],
      },
    ];
  };
}

/** GFM ends a bare URL only at whitespace. End it where bare message links end;
 * `<url>` and `[url](url)` keep their destination. */
function remarkBareLinkEnd(content: string) {
  return function visit(parent: MarkdownNode) {
    if (!parent.children) return;
    parent.children = parent.children.flatMap((child) => {
      const text = child.url;
      const { start, end } = child.position ?? {};
      if (
        child.type !== "link" ||
        !text ||
        child.children?.[0]?.value !== text ||
        (start && content.slice(start.offset, end?.offset) !== text)
      ) {
        visit(child);
        return [child];
      }
      const parts = messageLinkParts(text).filter((part) => part.text);
      if (parts.length < 2) return [child];
      return parts.map(({ text: value, url }) => {
        const node = { type: "text", value };
        return url ? { type: "link", url, children: [node] } : node;
      });
    });
  };
}

/** Offer only Markdown prose to profile controls and inline plugins. */
function remarkInlineContent(protectedContent: ProtectedContent) {
  const restore = (value: string) =>
    value.replace(
      placeholderPattern(protectedContent),
      (match, index: string) =>
        protectedContent.parts[Number(index)]?.text ?? match,
    );
  const restoreLiteral = (node: MarkdownNode) => {
    for (const key of [
      "value",
      "url",
      "title",
      "alt",
      "identifier",
      "label",
    ] as const) {
      const value = node[key];
      if (typeof value === "string") node[key] = restore(value);
    }
    for (const child of node.children ?? []) restoreLiteral(child);
  };
  return (tree: MarkdownNode) => {
    const visit = (parent: MarkdownNode) => {
      if (isLiteralMarkdownContext(parent.type)) {
        restoreLiteral(parent);
        return;
      }
      if (!parent.children) return;
      parent.children = parent.children.flatMap((child) => {
        if (child.type !== "text" || typeof child.value !== "string") {
          visit(child);
          return [child];
        }
        const parts: InlinePart[] = [];
        let plain = "";
        let end = 0;
        for (const match of child.value.matchAll(
          placeholderPattern(protectedContent),
        )) {
          plain += child.value.slice(end, match.index);
          const part = protectedContent.parts[Number(match[1])];
          if (part?.target || part?.literal) {
            if (plain) parts.push({ text: plain });
            parts.push(part);
            plain = "";
          } else {
            plain += part?.text ?? match[0];
          }
          end = match.index + match[0].length;
        }
        plain += child.value.slice(end);
        if (plain) parts.push({ text: plain });
        return parts.map((part) => ({
          type: "buzzInlineContent",
          data: {
            hName: "span",
            hProperties: {
              "data-inline-text": part.text,
              ...(part.literal ? { "data-literal-text": "true" } : {}),
              ...(part.target ? { "data-profile-target": part.target } : {}),
            },
          },
        }));
      });
    };
    visit(tree);
  };
}

type MessageComponents = {
  [Tag in "p" | "a" | "img" | "span" | "pre"]: (
    props: ComponentPropsWithoutRef<Tag> & ExtraProps,
  ) => ReactNode;
};
const MESSAGE_CODE_CLASSES = {
  frame: styles.codeBlock,
  actions: styles.codeActions,
};
const MessageComponentsContext = createContext<MessageComponents | null>(null);
function useMessageComponents() {
  const components = useContext(MessageComponentsContext);
  if (!components) throw new Error("Missing message rendering context");
  return components;
}
// Keep component types stable: profile/directory updates must not remount a
// focused link or discard its pending preview timer.
const markdownComponents: Components = {
  p: (props) => useMessageComponents().p(props),
  a: (props) => useMessageComponents().a(props),
  img: (props) => useMessageComponents().img(props),
  span: (props) => useMessageComponents().span(props),
  pre: (props) => useMessageComponents().pre(props),
  table: function MessageTable({ node: _node, ...props }) {
    const batched = useContext(OverflowBatchContext);
    return (
      <table
        ref={batched ? observeTableOverflowBatched : observeTableOverflow}
        {...props}
      />
    );
  },
};

export function MessageMarkdown({
  row,
  directory = emptyReferenceDirectory,
  session,
  scope,
  communityOrigin,
  extensions,
  media,
  onOpenLink,
  canOpenLink,
  participantProfiles,
  largeEmoji = false,
  interactive = true,
  edited = false,
}: {
  row: ChannelMessage;
  directory?: typeof emptyReferenceDirectory;
  session?: RelaySession | ComposerSession | undefined;
  scope?: string | undefined;
  communityOrigin?: string | undefined;
  extensions?: ConversationExtensions | undefined;
  media(url: string, size?: MediaSize): string | undefined;
  onOpenLink(url: string): boolean;
  canOpenLink?: ((target: string) => boolean) | undefined;
  participantProfiles?: ReadonlyMap<string, Profile> | undefined;
  largeEmoji?: boolean | undefined;
  interactive?: boolean;
  /** Mark the body as replaced by an edit, after its last line. */
  edited?: boolean | undefined;
}) {
  const resolveName = useChannelIdentityNames(session, row.channelId);
  const prepared = useMemo(() => preparedMarkdown(row.content), [row.content]);
  if (prepared.kind === "plain")
    return (
      <div key={prepared.content} className={styles.plainText}>
        {renderPlainFallback(
          prepared.content,
          unparsedSpoilerSpans(prepared.content),
          interactive,
        )}
        {edited && <EditedMarker />}
      </div>
    );
  return (
    <LinkMessageIdContext value={interactive ? row.id : undefined}>
      <PreparedMessageMarkdown
        row={row}
        prepared={prepared}
        directory={directory}
        session={session}
        scope={scope}
        communityOrigin={communityOrigin}
        extensions={extensions}
        media={media}
        onOpenLink={onOpenLink}
        canOpenLink={canOpenLink}
        participantProfiles={participantProfiles}
        resolveName={resolveName}
        largeEmoji={largeEmoji}
        interactive={interactive}
        edited={edited}
      />
    </LinkMessageIdContext>
  );
}

/** Metadata, not prose: selection copy omits it like the byline's clock. */
export function EditedMarker() {
  return <span className={`${styles.edited} select-none`}> (edited)</span>;
}

const PreparedMessageMarkdown = memo(function PreparedMessageMarkdown({
  row: sourceRow,
  prepared,
  directory = emptyReferenceDirectory,
  session,
  scope,
  communityOrigin,
  extensions,
  media,
  onOpenLink,
  canOpenLink,
  participantProfiles,
  resolveName,
  largeEmoji = false,
  interactive = true,
  edited = false,
}: Parameters<typeof MessageMarkdown>[0] & {
  prepared: Extract<PreparedMarkdown, { kind: "markdown" }>;
  resolveName: (pubkey: string, fallback: string) => string;
}) {
  const verbatim = prepared.content === sourceRow.content;
  const row = useMemo(
    () =>
      prepared.content === sourceRow.content
        ? sourceRow
        : { ...sourceRow, content: prepared.content },
    [prepared.content, sourceRow],
  );
  const profiles = participantProfiles ?? directory.profiles;
  const groupHandles = useGroupHandles(session, sourceRow.mentionGroups);
  const groupedSource = useMemo(
    () => (groupHandles ? { ...sourceRow, groupHandles } : sourceRow),
    [sourceRow, groupHandles],
  );
  const protectionKey = inlineProtectionKey(
    groupedSource,
    profiles,
    directory.agents,
  );
  // The key contains every row/profile/agent/emoji value consumed below. It
  // avoids reparsing for equivalent folded rows without hiding live inputs.
  // biome-ignore lint/correctness/useExhaustiveDependencies: semantic key
  const protectedContent = useMemo(
    () =>
      protectInlineContent(
        groupedSource,
        profiles,
        prepared,
        directory.agents,
        prepared.spoilerDelimiters,
      ),
    [
      prepared.content,
      prepared.literalRanges,
      prepared.spoilerDelimiters,
      protectionKey,
    ],
  );
  const frozenHandles = useMemo(
    () =>
      new Map(
        (sourceRow.mentionLabels ?? []).flatMap(({ id, handle }) =>
          handle ? [[id, handle] as const] : [],
        ),
      ),
    [sourceRow.mentionLabels],
  );
  const components = useMemo<MessageComponents>(() => {
    const resolvedCommunityOrigin =
      communityOrigin ??
      splitPartition(scope ?? session?.scope ?? "")?.communityOrigin;
    const renderLink = (
      url: string,
      label?: string,
      children?: ReactNode,
      form?: {
        written: LinkWritten;
        source?: { url: string; occurrence: number } | undefined;
      },
    ) => {
      const channel = channelForLink(
        url,
        directory.channels,
        resolvedCommunityOrigin,
      );
      return (
        <MessageLink
          url={url}
          label={label}
          directoryLabel={channelLinkLabel(
            url,
            directory.channels,
            resolvedCommunityOrigin,
          )}
          registry={extensions?.links}
          panels={extensions?.linkPanels}
          onOpenLink={onOpenLink}
          canOpenLink={canOpenLink}
          session={session}
          scope={scope}
          communityOrigin={resolvedCommunityOrigin}
          interactive={interactive}
          channelPrivate={!!channel?.private}
          channelSolo={channel?.channelType === "solo"}
          {...form}
        >
          {children}
        </MessageLink>
      );
    };
    const renderInline = (text: string) =>
      extensions ? (
        <InlineText
          registry={extensions.inline}
          content={{ text, message: row }}
          media={media}
        />
      ) : (
        text
      );
    const renderText = (text: string) => {
      let offset = 0;
      return messageLinkParts(text)
        .flatMap((part) => (part.url ? [part] : bareHostParts(part.text)))
        .map((part) => {
          // A trailing bare link yields two empty text parts at the same offset.
          if (!part.url && !part.text) return null;
          const key = `${offset}:${part.text}`;
          offset += part.text.length;
          return part.url ? (
            <span key={key}>{renderLink(part.url, part.label)}</span>
          ) : (
            <ReferenceText
              channelId={row.channelId}
              key={key}
              text={part.text}
              mentions={[]}
              directory={directory}
              renderText={renderInline}
              onOpenLink={onOpenLink}
              extensions={extensions}
              session={session}
              scope={scope}
              interactive={interactive}
            />
          );
        });
    };
    // Explicit profile links are identity locators, not signed notification intent.
    // Reuse the same control and availability gate as bound prose mentions.
    const renderProfile = (text: unknown, target: unknown, signed = false) => {
      if (typeof text !== "string" || typeof target !== "string")
        return undefined;
      const clickable = interactive && !!canOpenLink?.(target);
      const key = profileKey(target);
      return (
        <ProfileMention
          text={text}
          target={target}
          reference={
            // A forwarded copy's names are all display labels: not this case.
            // Nor is a thread reply's channel copy, which keeps every name as
            // a reference so it notifies nobody twice.
            signed &&
            !row.mentionLabels &&
            !row.sentFromThread &&
            !!key &&
            !row.mentions.includes(key) &&
            !!row.mentionReferences?.includes(key)
          }
          groupReach={!!row.mentionGroups?.length}
          profiles={profiles}
          agents={directory.agents}
          viewer={session?.viewer}
          resolveName={resolveName}
          onOpen={clickable ? onOpenLink : undefined}
          signed={signed}
          handles={frozenHandles}
          media={media}
        />
      );
    };
    return {
      p: ({ node: _node, ...props }) => (
        <p
          {...props}
          className={largeEmoji ? styles.text : undefined}
          data-single-emoji={largeEmoji || undefined}
        />
      ),
      a: (props) => {
        const { href: target, children } = props;
        const written = props["data-link-written" as keyof typeof props] as
          | LinkWritten
          | undefined;
        const sourceUrl = props["data-link-source" as keyof typeof props] as
          | string
          | undefined;
        const position = Number(
          props["data-link-occurrence" as keyof typeof props],
        );
        const href =
          target &&
          (parseBuzzLink(target, resolvedCommunityOrigin) ||
          profileKey(target) ||
          (interactive &&
            !/^(?:https?|buzz|nostr):/i.test(target) &&
            canOpenLink?.(target))
            ? target
            : safeLinkUrl(target));
        if (href && profileKey(href)) {
          const label = labelText(children);
          return renderProfile(
            label.startsWith("@") ? label : `@${label}`,
            href,
          );
        }
        const plain = labelText(children) === href;
        return href ? (
          renderLink(
            href,
            plain ? undefined : labelText(children),
            plain ? undefined : children,
            written && {
              written,
              source:
                verbatim &&
                written !== "angle" &&
                sourceUrl !== undefined &&
                (written === "bare" || labelText(children) === sourceUrl)
                  ? { url: sourceUrl, occurrence: position }
                  : undefined,
            },
          )
        ) : (
          <span>{children}</span>
        );
      },
      img: ({ node: _node, alt }) =>
        alt ? <span className={styles.imageAlt}>{alt}</span> : null,
      span: ({ node: _node, children, ...props }) => {
        if ("data-edited-slot" in props)
          return edited ? <EditedMarker /> : null;
        if ((props as Record<string, unknown>)["data-spoiler"] === "true")
          return (
            <MessageSpoiler key={row.content} interactive={interactive}>
              {children}
            </MessageSpoiler>
          );
        const {
          "data-inline-text": text,
          "data-profile-target": target,
          "data-literal-text": literalText,
        } = props as typeof props & {
          "data-inline-text"?: unknown;
          "data-profile-target"?: unknown;
          "data-literal-text"?: unknown;
        };
        const profile = renderProfile(text, target, true);
        if (profile) return profile;
        return typeof text === "string" ? (
          literalText === "true" ? (
            text
          ) : (
            renderText(text)
          )
        ) : (
          <span {...props}>{children}</span>
        );
      },
      // Previews are not interactive, so they keep the plain code.
      pre: (props) => (
        <CodeFence
          {...props}
          copy={interactive}
          focusable={interactive}
          registry={interactive ? extensions?.codeBlocks : undefined}
          classes={MESSAGE_CODE_CLASSES}
        />
      ),
    };
  }, [
    row,
    directory,
    session,
    scope,
    communityOrigin,
    extensions,
    media,
    onOpenLink,
    canOpenLink,
    profiles,
    resolveName,
    frozenHandles,
    verbatim,
    largeEmoji,
    interactive,
    edited,
  ]);

  const body = useMemo(
    () => parsedMarkdownBody(protectedContent),
    [protectedContent],
  );
  const fallbackSpoilerSpans = useMemo(
    () =>
      body === null && prepared.spoilerDelimiters.length >= 2
        ? spoilerSpans(prepared.content, prepared.spoilerDelimiters)
        : [],
    [body, prepared.content, prepared.spoilerDelimiters],
  );
  if (body === null)
    return (
      <div key={prepared.content} className={styles.plainText}>
        {renderPlainFallback(
          prepared.content,
          fallbackSpoilerSpans,
          interactive,
        )}
        {edited && <EditedMarker />}
      </div>
    );
  const markdown = (
    <MessageComponentsContext value={components}>
      {body}
    </MessageComponentsContext>
  );
  return largeEmoji ? markdown : <div className={styles.text}>{markdown}</div>;
});

function elementCount(node: ReactNode): number {
  if (Array.isArray(node))
    return node.reduce<number>((sum, child) => sum + elementCount(child), 0);
  return isValidElement<{ children?: ReactNode }>(node)
    ? 1 + elementCount(node.props.children)
    : 0;
}
// A parsed body keeps ~2 KB, ~1 KB per element and ~2 bytes per character of
// its key and text. Dense markup has an element every few characters, so weigh
// both: ~4 MB in all. The elements depend only on the protected content; their
// components still read the rendering row's context. `null` marks GFM nesting
// beyond `MAX_MARKDOWN_DEPTH` so the caller renders the same plain-text
// fallback as `prepared.kind === "plain"`.
const parsedBodies = recentResults<ReactElement | null>(
  4_000,
  (key, body) =>
    2 + (body ? elementCount(body) : 0) + Math.ceil(key.length / 500),
);
const parsedBodyKey = (protectedContent: ProtectedContent) =>
  JSON.stringify([
    protectedContent.content,
    protectedContent.prefix,
    protectedContent.parts,
  ]);
// Whether chat shows a parsed body as its text, for Edit and Copy. A verdict
// keeps its key: ~1M characters (~2 MB) in all. Unlike the elements, it stays
// for a body with many elements, such as a large table.
const shownAsText = recentResults<boolean>(
  1_000_000,
  (key) => 100 + key.length,
);
/** Whether only GFM tells if chat shows a protected body as its text. Without
 * GFM syntax, GFM's tree is CommonMark's, which the preparation scanned, with
 * literal autolinks added. */
const needsGfmVerdict = (content: string) =>
  !isPlainProse(content) && mayNestOrTabulate(content);

const MarkdownParagraph = markdownComponents.p as (
  props: ComponentPropsWithoutRef<"p"> & ExtraProps,
) => ReactNode;
const MarkdownSpan = markdownComponents.span as (
  props: ComponentPropsWithoutRef<"span"> &
    ExtraProps &
    Record<string, unknown>,
) => ReactNode;

/** Direct React elements for `isPlainProse` content, matching the exact DOM
 * output of `plainProseTree` + `remarkBreaks` + `remarkInlineContent` +
 * `rehypeEditedSlot` without creating a `unified` / `react-markdown` pipeline. */
function renderPlainProse(content: string): ReactElement {
  const paragraphs = plainProseTree(content).children;
  if (!paragraphs.length) {
    return <MarkdownSpan data-edited-slot="" />;
  }
  const lastIndex = paragraphs.length - 1;
  const blocks: ReactNode[] = [];
  for (let pIndex = 0; pIndex < paragraphs.length; pIndex++) {
    const value = paragraphs[pIndex]?.children[0]?.value ?? "";
    const lines = value.split(/\r?\n|\r/);
    const children: ReactNode[] = [];
    let key = 0;
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) children.push(<br key={key++} />);
      const line = lines[i];
      if (line)
        children.push(<MarkdownSpan key={key++} data-inline-text={line} />);
    }
    if (pIndex === lastIndex)
      children.push(<MarkdownSpan key={key++} data-edited-slot="" />);
    blocks.push(
      <MarkdownParagraph key={`p-${pIndex}`}>{children}</MarkdownParagraph>,
    );
  }
  return <>{blocks}</>;
}

type CommonMarkNode = {
  type: string;
  children?: readonly CommonMarkNode[] | undefined;
  position?:
    | {
        start: { offset?: number | undefined };
        end: { offset?: number | undefined };
      }
    | undefined;
};

function lowerBound(values: readonly number[], target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((values[mid] ?? 0) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Pair authored spoiler delimiters within each CommonMark parent node,
 * matching `remarkSpoilers` so the fallback row agrees with previews. */
function spoilerSpans(
  content: string,
  delimiters: readonly number[],
): readonly [number, number][] {
  const scan = scanMarkdown(content);
  if (scan.tooDeep) return [];
  const spans: [number, number][] = [];
  const pending: CommonMarkNode[] = [scan.tree as unknown as CommonMarkNode];
  while (pending.length) {
    const node = pending.pop();
    if (
      !node?.children ||
      node.type === "code" ||
      node.type === "inlineCode" ||
      node.type === "html"
    )
      continue;
    const nodeDelimiters: number[] = [];
    for (const child of node.children) {
      if (child.type === "text") {
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        if (start === undefined || end === undefined) continue;
        for (
          let index = lowerBound(delimiters, start);
          index < delimiters.length;
          index++
        ) {
          const offset = delimiters[index];
          if (offset === undefined || offset + 2 > end) break;
          nodeDelimiters.push(offset);
        }
      } else if (child.children) {
        pending.push(child);
      }
    }
    for (let index = 0; index + 1 < nodeDelimiters.length; index += 2) {
      const open = nodeDelimiters[index];
      const close = nodeDelimiters[index + 1];
      if (open !== undefined && close !== undefined && close > open + 2)
        spans.push([open, close]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  return spans;
}

/** In a body that is shown as its text because it is past the parse limits,
 * the text from its first `||` to its last. With no parse to tell a spoiler
 * delimiter from code, an escape or an unpaired `||`, pairs in order can mask
 * the wrong text, so one span covers each spoiler that the body can hold. It
 * masks more than the author marked, never less. A body past the length limit
 * shows all of its text, as before. */
function unparsedSpoilerSpans(content: string): readonly [number, number][] {
  if (content.length > MAX_MARKDOWN_LENGTH) return [];
  const open = content.indexOf("||");
  const close = content.lastIndexOf("||");
  return open >= 0 && close > open + 2 ? [[open, close]] : [];
}

/** Render raw text for a GFM-too-deep body while still masking any authored
 * `||spoiler||` pairs already verified by `prepareMarkdown` so the row agrees
 * with previews. */
function renderPlainFallback(
  preparedContent: string,
  spans: readonly [number, number][],
  interactive: boolean,
): ReactNode {
  if (!spans.length) return preparedContent;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const [open, close] of spans) {
    if (open < cursor) continue;
    if (open > cursor) nodes.push(preparedContent.slice(cursor, open));
    nodes.push(
      <MessageSpoiler key={open} interactive={interactive}>
        {preparedContent.slice(open + 2, close)}
      </MessageSpoiler>,
    );
    cursor = close + 2;
  }
  if (cursor < preparedContent.length)
    nodes.push(preparedContent.slice(cursor));
  return nodes;
}

/** GFM builds a table only on a delimiter row, which has a `-` and a `|` or,
 * with no pipes, a `:`. A footnote definition needs `[^`, and strikethrough a
 * `~`. Without them, GFM's tree is CommonMark's with literal autolinks
 * added. */
const mayNestOrTabulate = (content: string) =>
  (content.includes("-") && (content.includes("|") || content.includes(":"))) ||
  content.includes("[^") ||
  content.includes("~");

// A verdict keeps its key, the protected body: ~1M characters (~2 MB) in
// all, enough for the largest body that protection can make.
const messageBudgets = recentResults<boolean>(
  1_000_000,
  (content) => 100 + content.length,
);
/** Whether `parsedMarkdownBody` renders a protected body as Markdown, not as
 * text, without rendering it: for previews, which must not chip a body that
 * the conversation shows as text. Without GFM syntax, a CommonMark depth
 * scan decides; a preview's flatten reads that same scan. With GFM syntax,
 * GFM without literal autolinks decides, because their parse can take
 * seconds on crafted text. A preview binds a body that nobody opened, so it
 * does not pay for a long inline parse either: past `MAX_INLINE_WORK`, the
 * answer is "text", also where the conversation shows chips. When the body
 * can hold a literal autolink, the tree must leave a level for the link, and
 * a body at the limit can show as text here and as Markdown in the
 * conversation. This does not find text
 * that GFM nests more than one level deeper: a `www.` or `http(s)://`
 * autolink takes the text up to the next space, also characters that would
 * start other inline syntax, such as a backtick, a backslash or a `[`. Then
 * the text after them can nest differently: the text of a code span or a link
 * title, or an escaped `*` or `~`, can become emphasis or strikethrough. */
export const fitsMessageBudget = (content: string) =>
  isPlainProse(content) ||
  messageBudgets(content, () => {
    const maxDepth = mayHoldAutolink(content)
      ? MAX_MARKDOWN_DEPTH - 1
      : MAX_MARKDOWN_DEPTH;
    if (!mayNestOrTabulate(content))
      return scanMarkdown(content).depth <= maxDepth;
    // The flatten reads the CommonMark scan, but nothing else reads this
    // parse. GFM also reads a footnote definition as text, where CommonMark
    // can read a link definition with a title, so it can cost far more.
    if (inlineWork(content) > MAX_INLINE_WORK) return false;
    const measured = measureGfmWithoutAutolinks(content, maxDepth);
    return (
      measured !== undefined &&
      !measured.tooDeep &&
      measured.tableCells <= DOCUMENT_RENDER_CELLS
    );
  });

/** Whether the conversation shows a row's body as its text, with no chips:
 * past the parse limits, or when GFM nests it deeper than
 * `MAX_MARKDOWN_DEPTH` or its tables have more than `DOCUMENT_RENDER_CELLS`
 * cells. Edit and Copy read it, so that they turn names into profile links
 * only where the conversation shows chips. As for previews, GFM without
 * literal autolinks decides, so no autolink parse runs. Literal autolinks do
 * not change tables, so tables over the budget give "text" at any depth. They
 * can change the depth (see `fitsMessageBudget`). So past the depth limit,
 * the answer is "text" only when the body cannot hold a literal autolink. A
 * name that Edit keeps as text in a body that chat shows with chips loses its
 * mention when the edit is saved. A name that Edit links in a body that chat
 * shows as text keeps its mention, and chat shows the link syntax, as it does
 * on main. Before that parse, chat's own result for the same protected body
 * decides, when chat keeps one: then the answer is what chat shows, and no
 * parse runs. Edit and Copy open from a row that chat shows, so it usually
 * has one; one that chat has evicted gets the parse. `scan` is the caller's
 * scan of `row.content`, if it made one. */
export function rendersAsText(
  row: Parameters<typeof protectInlineContent>[0],
  profiles: ReadonlyMap<string, Profile> | undefined,
  agents: typeof emptyReferenceDirectory.agents,
  scan?: Parameters<typeof preparedMarkdown>[2],
) {
  const prepared = preparedMarkdown(row.content, undefined, scan);
  if (prepared.kind === "plain") return true;
  const protectedContent = protectInlineContent(
    row,
    profiles,
    prepared,
    agents,
    prepared.spoilerDelimiters,
  );
  const { content } = protectedContent;
  if (!needsGfmVerdict(content)) return false;
  // When chat has parsed this body, its result is the answer, and no parse
  // runs.
  const shown = shownAsText.peek(parsedBodyKey(protectedContent));
  if (shown) return shown.value;
  const measured = measureGfmWithoutAutolinks(content, MAX_MARKDOWN_DEPTH);
  // Chat's parse has the same cost check.
  if (!measured || measured.tableCells > DOCUMENT_RENDER_CELLS) return true;
  // Past the depth limit, a literal autolink can take the characters that
  // start deeper syntax, so GFM can nest less deeply and chat can show chips.
  return measured.tooDeep && !mayHoldAutolink(content);
}

/** Single GFM depth boundary for message rendering: returns `null` when GFM
 * nesting exceeds `MAX_MARKDOWN_DEPTH` (either from a cached `parseGfm` result
 * or a `TOO_DEEP` throw from `remarkSingletonGfm`), and caches that decision
 * so repeated renders do not re-parse. The same parse holds tables to
 * `DOCUMENT_RENDER_CELLS`: GFM pads every row to its header's width, so a
 * short sparse table can expand to millions of cells. */
function parsedMarkdownBody(
  protectedContent: ProtectedContent,
): ReactElement | null {
  const key = parsedBodyKey(protectedContent);
  const body = parsedBodies(
    key,
    // The default export is a hook-free function: calling it keeps its result.
    () => {
      if (isPlainProse(protectedContent.content))
        return renderPlainProse(protectedContent.content);
      const cachedGfm =
        protectedContent.parts.length === 0 &&
        !protectedContent.content.includes(placeholder.start)
          ? peekGfm(protectedContent.content)
          : undefined;
      if (
        cachedGfm &&
        (cachedGfm.tooDeep || cachedGfm.tableCells > DOCUMENT_RENDER_CELLS)
      )
        return null;
      const parserPlugin = cachedGfm
        ? [remarkCachedTree, cachedGfm.tree]
        : [remarkSingletonGfm, { cells: DOCUMENT_RENDER_CELLS }];
      const bodyText = protectedContent.content;
      const spoilerTag = `<${protectedContent.prefix}spoiler${placeholder.end}>`;
      const remarkPlugins: NonNullable<
        Parameters<typeof Markdown>[0]["remarkPlugins"]
      > = [
        parserPlugin as never,
        [remarkBareLinkEnd, bodyText] as never,
        remarkBreaks,
      ];
      if (bodyText.includes(spoilerTag))
        remarkPlugins.push([remarkSpoilers, spoilerTag] as never);
      remarkPlugins.push([remarkInlineContent, protectedContent] as never);
      if (bodyText.includes("<"))
        remarkPlugins.push(remarkLiteralHtml as never);
      remarkPlugins.push([remarkLinkForms, bodyText] as never);
      try {
        return Markdown({
          remarkPlugins,
          rehypePlugins: [rehypeMarkupNewlines, rehypeEditedSlot],
          components: markdownComponents,
          skipHtml: true,
          // The live anchor renderer validates URLs. Cached parsing cannot decide
          // whether a panel contribution is still registered.
          urlTransform: (value) => value,
          children: bodyText,
        });
      } catch (error) {
        if (isMarkdownTooDeep(error) || isOverCellBudget(error)) return null;
        throw error;
      }
    },
  );
  if (needsGfmVerdict(protectedContent.content))
    shownAsText(key, () => body === null);
  return body;
}

function MessageSpoiler({
  children,
  interactive,
}: {
  children: ReactNode;
  interactive: boolean;
}) {
  const [revealed, setRevealed] = useState(false);
  return (
    // `data-spoiler` is the mark the composer parses; selection copy reads it.
    <span className={styles.spoiler} data-spoiler="" data-revealed={revealed}>
      {interactive ? (
        <button
          type="button"
          className={styles.spoilerMask}
          aria-label={revealed ? "Hide spoiler" : "Reveal spoiler"}
          aria-expanded={revealed}
          onClick={(event) => {
            event.stopPropagation();
            setRevealed(!revealed);
          }}
        />
      ) : (
        <span className={styles.spoilerMask} aria-hidden="true" />
      )}
      <span
        className={styles.spoilerContent}
        aria-hidden={!revealed}
        inert={!revealed}
      >
        {children}
      </span>
    </span>
  );
}
