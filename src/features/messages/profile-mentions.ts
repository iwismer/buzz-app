import {
  preparedMarkdown,
  type PreparedMarkdown,
} from "./markdown-preparation";
import type { AgentLibrary } from "../agents/library";
import type { ChannelMessage, Profile } from "../relay/contracts";
import { profileTarget } from "../profiles/target";

/** The username the relay verified for `profile` on a completed check. A
 * cached verification may be stale, so it names nobody ahead of others. */
export const checkedHandle = (profile: Profile | undefined) =>
  profile?.verified?.status === "checked"
    ? profile.verified.username
    : undefined;

/** The names the relay verified for a person on a completed check. */
export const checkedNames = (profile: Profile | undefined) => {
  const checked = profile?.verified;
  return checked?.status === "checked"
    ? [checked.displayName, checked.fullName, checked.username].filter(
        (name): name is string => !!name,
      )
    : [];
};

/** The names a person's signed prose mention binds by: their shown name and,
 * when verified, their verified names and username, so prose written under
 * either name preference, or by an agent tagging their handle, stays a
 * mention. Renderers key their caches on the same list. */
export function profileMentionNames(profile: Profile | undefined) {
  return [
    profile?.name,
    profile?.verified?.displayName,
    profile?.verified?.fullName,
    profile?.verified?.username,
  ];
}

/** Whether `profileMentionParts` can bind a name in `row`. An edited body, or
 * one with no signed identities, binds none: its parts are its text. */
export const bindsProfileMentions = (
  row: Pick<ChannelMessage, "edited" | "mentions" | "mentionReferences"> &
    GroupHandles,
) =>
  !row.edited &&
  (row.mentions.length > 0 ||
    (row.mentionReferences?.length ?? 0) > 0 ||
    (row.groupHandles?.size ?? 0) > 0);

/** Display only: the handles of the mentionable groups a row's signed `g`
 * tags name, as the reader's session knows them. */
export type GroupHandles = { groupHandles?: ReadonlyMap<string, string> };
/** The chip target of a bound group mention; it opens nothing. */
export const groupMentionTarget = (id: string) => `buzz:group:${id}`;

type Part = { text: string; target?: string | undefined };
/** Display only: signed recipients bound by an unedited body's exact known names.
 * This does not infer notification intent or resolve a name against a directory. */
export function profileMentionParts(
  row: Pick<
    ChannelMessage,
    | "content"
    | "edited"
    | "attachmentSeams"
    | "mentions"
    | "mentionReferences"
    | "mentionLabels"
  > &
    GroupHandles,
  profiles: ReadonlyMap<string, Profile> | undefined,
  agents: AgentLibrary["identities"] = [],
): Part[] {
  const text = row.content;
  if (!bindsProfileMentions(row)) return [{ text }];
  const identities = [...row.mentions, ...(row.mentionReferences ?? [])];
  // Attachment removal must not join text into a name the author never wrote.
  const seams = row.attachmentSeams ?? [];
  const spansSeam = (start: number, end: number) =>
    seams.some((seam) => start < seam && seam < end);
  const names = new Map<string, Set<string>>();
  const handles = new Map<string, Set<string>>();
  // Every username these people go by, checked or not: a hyphen continues a
  // username, so none of them names anyone when one follows it.
  const usernames = new Set<string>();
  // Names the relay verified on a completed check: only these can outrank a
  // verified handle they extend.
  const verifiedNames = new Set<string>();
  // Each verified name in its own case, with the people it was verified for.
  const verifiedHolders = new Map<string, Set<string>>();
  const verify = (name: string, target: string) => {
    verifiedNames.add(name.toLowerCase());
    const holders = verifiedHolders.get(name) ?? new Set<string>();
    holders.add(target);
    verifiedHolders.set(name, holders);
  };
  for (const id of new Set(identities)) {
    const target = profileTarget(id);
    if (!target) continue;
    const frozen = row.mentionLabels?.find((item) => item.id === id);
    const handle = frozen ? frozen.handle : checkedHandle(profiles?.get(id));
    for (const username of [handle, profiles?.get(id)?.verified?.username])
      if (username) usernames.add(username.toLowerCase());
    // A frozen copy's own names are the ones that bound when it was made.
    for (const name of frozen
      ? (frozen.verified ?? frozen.names)
      : checkedNames(profiles?.get(id)))
      verify(name, target);
    if (handle) {
      verify(handle, target);
      const holders = handles.get(handle.toLowerCase()) ?? new Set<string>();
      holders.add(target);
      handles.set(handle.toLowerCase(), holders);
    }
    const labels = frozen?.names ?? [
      ...profileMentionNames(profiles?.get(id)),
      ...agents
        .filter((agent) => agent.pubkey === id)
        .map((agent) => agent.name),
    ];
    for (const name of new Set(labels)) {
      if (!name || /[\r\n]/.test(name)) continue;
      const keys = names.get(name) ?? new Set<string>();
      keys.add(target);
      names.set(name, keys);
    }
  }
  // A group binds by its handle alone: the handle is unique among
  // mentionable groups, and a signed `g` tag names the group.
  for (const [id, handle] of row.groupHandles ?? []) {
    const keys = names.get(handle) ?? new Set<string>();
    keys.add(groupMentionTarget(id));
    names.set(handle, keys);
    // A handle continues through `-` and `.` as a username does: @design
    // never binds inside @design-system.
    usernames.add(handle.toLowerCase());
  }
  // Ambiguous long names must still consume their span, never fall back to a prefix.
  const candidates = [...names].sort(([a], [b]) => b.length - a.length);
  const parts: Part[] = [];
  const linkEnd = linkEnds(text);
  let plain = 0;
  for (let i = 0; i < text.length; ) {
    const protectedEnd = protectedTextEnd(text, i, linkEnd);
    if (protectedEnd > i) {
      i = protectedEnd;
      continue;
    }
    if (
      text[i] !== "@" ||
      (i > 0 && /[\p{L}\p{N}_@/\\]/u.test(text[i - 1] ?? ""))
    ) {
      i++;
      continue;
    }
    // A qualified span names its signed key, so its name may differ in case:
    // mobile keeps the spelling the author typed.
    let bound: { end: number; target: string } | undefined;
    for (const [name, keys] of candidates) {
      if (
        text.slice(i + 1, i + 1 + name.length).toLowerCase() !==
        name.toLowerCase()
      )
        continue;
      const qualifier = QUALIFIER.exec(text.slice(i + 1 + name.length));
      const target = profileTarget(qualifier?.[1] ?? "");
      if (qualifier && target && keys.has(target)) {
        bound = { end: i + 1 + name.length + qualifier[0].length, target };
        break;
      }
    }
    if (bound && !spansSeam(i, bound.end)) {
      if (i > plain) parts.push({ text: text.slice(plain, i) });
      parts.push({ text: text.slice(i, bound.end), target: bound.target });
      plain = i = bound.end;
      continue;
    }
    const fits = (name: string) =>
      !/[\p{L}\p{N}_]/u.test(text[i + 1 + name.length] ?? "") &&
      !(
        /^(-|\.[\p{L}\p{N}_-])/u.test(text.slice(i + 1 + name.length)) &&
        usernames.has(name.toLowerCase())
      ) &&
      !spansSeam(i, i + 1 + name.length);
    const named = candidates.find(
      ([name]) => text.startsWith(name, i + 1) && fits(name),
    );
    const reads = (name: string) =>
      text.slice(i + 1, i + 1 + name.length).toLowerCase() ===
        name.toLowerCase() && fits(name);
    // A verified handle, in any case, names its holders ahead of a namesake's
    // other name, as send resolves it; only a longer name, in any case,
    // outranks it. A handle people share stays as ambiguous as any shared name.
    const handle = [...handles.keys()]
      .filter(reads)
      .sort((a, b) => b.length - a.length)[0];
    // A longer verified name outranks the handle; a longer name people gave
    // themselves never does, so no profile can capture a verified handle.
    // Unqualified names bind in their own case only, so one written in
    // another case stays plain, whole.
    const longer =
      handle &&
      candidates.find(
        ([name]) =>
          name.length > handle.length &&
          verifiedNames.has(name.toLowerCase()) &&
          reads(name),
      );
    // Past the handle, only a verified name written in its own case binds,
    // and only to the people it was verified for.
    const binding = longer
      ? [...verifiedHolders]
          .filter(
            ([name]) =>
              name.length > (handle as string).length &&
              text.startsWith(name, i + 1) &&
              fits(name),
          )
          .sort(([a], [b]) => b.length - a.length)[0]
      : undefined;
    const candidate: readonly [string, ReadonlySet<string>] | undefined = longer
      ? (binding ?? [
          text.slice(i + 1, i + 1 + longer[0].length),
          new Set<string>(),
        ])
      : handle
        ? [
            text.slice(i + 1, i + 1 + handle.length),
            handles.get(handle) as ReadonlySet<string>,
          ]
        : named;
    if (!candidate) {
      i++;
      continue;
    }
    const [name, keys] = candidate;
    const end = i + 1 + name.length;
    // A qualifier no signed key with this name carries stays literal, and a
    // known shorter name cannot claim its prefix.
    const qualifier = QUALIFIER.exec(text.slice(end));
    if (qualifier) {
      i = end + qualifier[0].length;
      continue;
    }
    if (keys.size === 1) {
      if (i > plain) parts.push({ text: text.slice(plain, i) });
      parts.push({ text: text.slice(i, end), target: [...keys][0] });
      plain = end;
    }
    i = end;
  }
  if (plain < text.length) parts.push({ text: text.slice(plain) });
  return parts.length ? parts : [{ text }];
}

/** The renderer and forwarded metadata share the same Markdown exclusions. */
export function renderedProfileMentionParts(
  row: Parameters<typeof profileMentionParts>[0],
  profiles: Parameters<typeof profileMentionParts>[1],
  agents: AgentLibrary["identities"] = [],
  prepared: PreparedMarkdown = preparedMarkdown(row.content),
): Part[] {
  if (prepared.kind === "plain") return [{ text: prepared.content }];
  const normalized = {
    ...row,
    content: prepared.content,
    // Seams index the folded body, before link normalization.
    ...(row.edited || (row.attachmentSeams && prepared.content !== row.content)
      ? { edited: true as const }
      : {}),
  };
  let offset = 0;
  let rangeIndex = 0;
  return profileMentionParts(normalized, profiles, agents).map((part) => {
    const start = offset;
    offset += part.text.length;
    while ((prepared.literalRanges[rangeIndex]?.end ?? Infinity) <= start)
      rangeIndex++;
    return part.target &&
      (prepared.literalRanges[rangeIndex]?.start ?? Infinity) < offset
      ? { text: part.text }
      : part;
  });
}

/** Where a mention can start in `content` as the renderer reads it: each `@`
 * outside code, links and other literal Markdown, in the prepared text
 * returned with them. None in a body the renderer shows as plain text. */
export function mentionStarts(content: string) {
  const prepared = preparedMarkdown(content);
  if (prepared.kind === "plain")
    return { text: prepared.content, starts: [] as number[] };
  const text = prepared.content;
  const linkEnd = linkEnds(text);
  const starts: number[] = [];
  for (let i = 0; i < text.length; ) {
    const protectedEnd = protectedTextEnd(text, i, linkEnd);
    if (protectedEnd > i) {
      i = protectedEnd;
      continue;
    }
    if (
      text[i] === "@" &&
      !(i > 0 && /[\p{L}\p{N}_@/\\]/u.test(text[i - 1] ?? "")) &&
      !prepared.literalRanges.some(({ start, end }) => start <= i && i < end)
    )
      starts.push(i);
    i++;
  }
  return { text, starts };
}

const QUALIFIER = /^ \(([a-f0-9]{64})\)/i;

// Evaluate exclusions on the full body BEFORE splitting link/emoji rendering.
// Deliberately conservative for incomplete code/link syntax; not a Markdown parser.
function protectedTextEnd(
  text: string,
  start: number,
  linkEnd: ReturnType<typeof linkEnds>,
): number {
  const char = text[start];
  const rest = text.slice(start);
  if (start === 0 || text[start - 1] === "\n") {
    const lineEnd = text.indexOf("\n", start);
    // A tab reaches the fourth column too. Mask the whole line even when the
    // surrounding syntax would make its indentation ambiguous in Markdown.
    if (/^(?: {4}| {0,3}\t)/.test(rest))
      return lineEnd < 0 ? text.length : lineEnd + 1;
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(rest)?.[1];
    if (fence) {
      if (lineEnd < 0) return text.length;
      // Fences close only on a delimiter-only line, with the same character
      // and at least the opening length. Inline delimiter strings are code.
      const closing = new RegExp(
        `^ {0,3}${fence[0]}{${fence.length},}[\\t ]*\\r?$`,
        "gm",
      );
      closing.lastIndex = lineEnd + 1;
      const match = closing.exec(text);
      return match ? match.index + match[0].length : text.length;
    }
  }
  const boundary = start === 0 || /[\s<([]/.test(text[start - 1] ?? "");
  if (char !== "`" && char !== "~" && char !== "[" && char !== "!" && !boundary)
    return start;
  const span = /^(?:`+|~{3,})/.exec(rest)?.[0];
  if (span) {
    const end = text.indexOf(span, start + span.length);
    return end < 0 ? text.length : end + span.length;
  }
  if (rest.startsWith("[") || rest.startsWith("![")) {
    const end = linkEnd(start);
    if (end !== undefined) return end;
  }
  const url = /^(?:[a-z][a-z\d+.-]*:\/\/|mailto:|nostr:)[^\s<>`]+/i.exec(
    rest,
  )?.[0];
  return url ? start + url.length : start;
}

/** The end of the inline or reference link at an index of `text`
 * (`[label](destination)` or `[label][reference]`, also after `!`), or
 * `undefined`. A label ends at the first `]` on its line and a destination at
 * the first `)`. Each search keeps its last answer, which also holds for a
 * later index before that answer, so a scan of the text in order stays linear
 * in its length, also through a long run of `[`. */
function linkEnds(text: string) {
  const search = (pattern: RegExp) => {
    let from = Number.POSITIVE_INFINITY;
    let found = -1;
    return (index: number) => {
      if (index < from || index > found) {
        pattern.lastIndex = index;
        found = pattern.exec(text)?.index ?? text.length;
        from = index;
      }
      return found;
    };
  };
  const labelEnd = search(/[\]\n]/g);
  const referenceEnd = search(/[\]\n]/g);
  const destinationEnd = search(/[)\n]/g);
  return (start: number) => {
    const label = labelEnd(start + (text[start] === "!" ? 2 : 1));
    if (text[label] !== "]") return undefined;
    if (text[label + 1] === "(") {
      const end = destinationEnd(label + 2);
      return text[end] === ")" ? end + 1 : undefined;
    }
    if (text[label + 1] === "[") {
      const end = referenceEnd(label + 2);
      return text[end] === "]" ? end + 1 : undefined;
    }
    return undefined;
  };
}
