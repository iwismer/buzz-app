import type { ChannelReadOptions, ChannelSummary } from "./contracts";

/** A group anyone may mention, as the picker offers it. */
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
 * handle two groups carry is ambiguous: it names neither, so it offers no
 * picker row and send refuses a chip for it. */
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

/** A group a message mentions, as checked against the relay just before
 * send: its id and its current members. */
export type VerifiedGroupMention = Readonly<{
  id: string;
  members: readonly string[];
}>;

let signing: readonly VerifiedGroupMention[] = [];
/** Host composers only: the first message `send`, `reply`, `forward` or
 * template that `publish` makes synchronously carries a `g` tag for each of
 * these groups. A message made any other way carries none: `g` tags come
 * only from group chips the composer checked. */
export function signGroupMentions<T>(
  groups: readonly VerifiedGroupMention[],
  publish: () => T,
): T {
  const previous = signing;
  signing = groups;
  try {
    return publish();
  } finally {
    signing = previous;
  }
}
/** The groups `signGroupMentions` is publishing, if any. The first caller
 * takes them. */
export function signedGroupMentions() {
  const groups = signing;
  signing = [];
  return groups;
}

/** Group refusals a send shows as they are, keeping the draft. */
export class GroupMentionError extends Error {}

/**
 * Checks the groups a draft's chips name against the relay just before send:
 * an exact read of each group's current metadata and members, and a fresh
 * directory read for handles. Each must still be a mentionable group with the
 * chip's handle, a handle no other mentionable group shares. Throws a
 * `GroupMentionError` when a read fails or a group no longer qualifies.
 */
export async function verifyGroupMentions(
  chips: readonly Readonly<{ id: string; handle: string }>[],
  {
    findGroups,
    directory,
    signal,
  }: {
    findGroups:
      | ((
          options?: ChannelReadOptions & { ids?: readonly string[] },
        ) => Promise<readonly ChannelSummary[]>)
      | undefined;
    directory: Pick<GroupMentions, "ensure" | "snapshot"> | undefined;
    signal?: AbortSignal;
  },
): Promise<readonly VerifiedGroupMention[]> {
  const chosen = [...new Map(chips.map((chip) => [chip.id, chip])).values()];
  if (!chosen.length) return [];
  if (!findGroups || !directory)
    throw new GroupMentionError(
      "Group mentions aren't available here. Remove them to send.",
    );
  const unreadable = () =>
    new GroupMentionError(
      "Couldn't check the groups you mentioned. Your draft is kept; try again.",
    );
  let fresh: readonly ChannelSummary[];
  try {
    [fresh] = await Promise.all([
      findGroups({
        ids: chosen.map((chip) => chip.id),
        ...(signal ? { signal } : {}),
      }),
      directory.ensure(true),
    ]);
  } catch {
    signal?.throwIfAborted();
    throw unreadable();
  }
  signal?.throwIfAborted();
  const listed = directory.snapshot();
  if (listed.status !== "ready") throw unreadable();
  return chosen.map((chip) => {
    const group = fresh.find((item) => item.id === chip.id);
    if (!group?.mentionable || group.handle !== chip.handle)
      throw new GroupMentionError(
        `@${chip.handle} is no longer a group you can mention. Remove it to send.`,
      );
    if (
      !listed.groups.some(
        (item) => item.id === chip.id && item.handle === chip.handle,
      )
    )
      throw new GroupMentionError(
        `@${chip.handle} no longer names just one group. Remove it to send.`,
      );
    if (!group.members) throw unreadable();
    return Object.freeze({ id: group.id, members: group.members });
  });
}

/** How long a directory read stays fresh enough that opening a composer
 * doesn't read it again. */
export const GROUP_DIRECTORY_FRESH_MS = 5 * 60_000;

/** The session's directory of mentionable groups: read on demand, again when
 * asked or when a read is older than `GROUP_DIRECTORY_FRESH_MS`, never on a
 * timer. */
export function createGroupMentions(
  find:
    | ((options?: ChannelReadOptions) => Promise<readonly ChannelSummary[]>)
    | undefined,
  now: () => number = Date.now,
) {
  let snapshot = idle;
  let readAt = Number.NEGATIVE_INFINITY;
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
    /** Reads the directory unless a read is running or the last one is still
     * fresh; `refresh` reads again after an earlier one finished. */
    ensure(refresh = false): Promise<void> {
      if (!find || closed) return Promise.resolve();
      if (work) return work;
      if (
        snapshot.status === "ready" &&
        !refresh &&
        now() - readAt < GROUP_DIRECTORY_FRESH_MS
      )
        return Promise.resolve();
      publish({ ...snapshot, status: "loading" });
      work = find({ signal: lifetime.signal })
        .then((found) => {
          readAt = now();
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
    dispose() {
      closed = true;
      lifetime.abort();
      listeners.clear();
    },
  });
}
export type GroupMentions = ReturnType<typeof createGroupMentions>;
