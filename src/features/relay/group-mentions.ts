import type { ChannelReadOptions, ChannelSummary } from "./contracts";

/** A group anyone may mention, as the picker and send resolve it. */
export type MentionableGroup = Readonly<{
  id: string;
  name: string;
  handle: string;
  members: readonly string[];
}>;

export type GroupMentionsSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  /** Groups whose handle names exactly one mentionable group. */
  groups: readonly MentionableGroup[];
}>;

const idle: GroupMentionsSnapshot = Object.freeze({
  status: "idle",
  groups: Object.freeze([]),
});

/** Mentionable groups whose handle no other mentionable group shares. A
 * handle two groups carry is ambiguous: it names neither, so it binds no
 * `g` tag and offers no picker row. */
export function unambiguousGroups(
  found: readonly ChannelSummary[],
): MentionableGroup[] {
  const byHandle = new Map<string, ChannelSummary[]>();
  for (const group of found) {
    if (!group.mentionable || !group.handle) continue;
    const key = group.handle.toLowerCase();
    byHandle.set(key, [...(byHandle.get(key) ?? []), group]);
  }
  return [...byHandle.values()].flatMap((groups) => {
    const [group] = groups;
    return groups.length === 1 && group?.handle
      ? [
          Object.freeze({
            id: group.id,
            name: group.name,
            handle: group.handle,
            members: group.members ?? [],
          }),
        ]
      : [];
  });
}

/** The groups a message's text mentions by `@handle`: each handle must stand
 * alone (not part of a longer word, address or handle) and name one
 * mentionable group. Code spans and blocks name nobody. */
export function groupMentionsIn(
  content: string,
  groups: readonly MentionableGroup[],
): MentionableGroup[] {
  if (!groups.length || !content.includes("@")) return [];
  const prose = content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ");
  const byHandle = new Map(
    groups.map((group) => [group.handle.toLowerCase(), group]),
  );
  const found = new Map<string, MentionableGroup>();
  for (const match of prose.matchAll(
    /(^|[^\p{L}\p{N}_@/\\.])@([a-z0-9-]{1,64})(?![\p{L}\p{N}_-])/giu,
  )) {
    const group = byHandle.get((match[2] ?? "").toLowerCase());
    if (group) found.set(group.id, group);
  }
  return [...found.values()];
}

/** The session's directory of mentionable groups: read once on demand, and
 * again when asked, never on a timer. */
export function createGroupMentions(
  find:
    | ((options?: ChannelReadOptions) => Promise<readonly ChannelSummary[]>)
    | undefined,
) {
  let snapshot = idle;
  let work: Promise<void> | undefined;
  let closed = false;
  const lifetime = new AbortController();
  const listeners = new Set<() => void>();
  const publish = (next: GroupMentionsSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return Object.freeze({
    available: !!find,
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Reads the directory unless a read is running; `refresh` reads again
     * after an earlier one finished. */
    ensure(refresh = false): Promise<void> {
      if (!find || closed) return Promise.resolve();
      if (work) return work;
      if (snapshot.status === "ready" && !refresh) return Promise.resolve();
      publish({ ...snapshot, status: "loading" });
      work = find({ signal: lifetime.signal })
        .then((found) => {
          if (!closed)
            publish({
              status: "ready",
              groups: Object.freeze(unambiguousGroups(found)),
            });
        })
        .catch(() => {
          // Keep what an earlier read found; the next ensure tries again.
          if (!closed) publish({ ...snapshot, status: "error" });
        })
        .finally(() => {
          work = undefined;
        });
      return work;
    },
    /** What a message's text mentions, from the groups read so far. */
    resolve(content: string) {
      return groupMentionsIn(content, snapshot.groups);
    },
    dispose() {
      closed = true;
      lifetime.abort();
      listeners.clear();
    },
  });
}
export type GroupMentions = ReturnType<typeof createGroupMentions>;
