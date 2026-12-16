import { groupHandle, groupMentionable } from "./channel-details-protocol";
import { exactLifecycleTag } from "./channel-lifecycle-protocol";
import type {
  ChannelQueries,
  ChannelReadOptions,
  ChannelSummary,
  GroupMentionReads,
} from "./contracts";
import { rosterKeys } from "./discovery";
import { newer, type RelayEvent, tag } from "./events";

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
 * send: its id, the handle its chip showed, and its current members. */
export type VerifiedGroupMention = Readonly<{
  id: string;
  handle?: string;
  members: readonly string[];
}>;

let signing: readonly VerifiedGroupMention[] = [];
/** Host composers only: the first message `send`, `reply`, `forward` or
 * template that `publish` makes synchronously carries a `g` tag for each of
 * these groups. A message made any other way carries none: `g` tags come
 * only from group chips the composer checked. Throws when `publish` made no
 * message that took them, so they are never dropped unnoticed. */
export function signGroupMentions<T>(
  groups: readonly VerifiedGroupMention[],
  publish: () => T,
): T {
  const previous = signing;
  signing = groups;
  try {
    const result = publish();
    // A send path that built its message without taking the groups is a
    // bug. The message is already out, so say so instead of throwing: a
    // throw here would make the caller send it again.
    if (groups.length && signing === groups)
      console.error("Group mentions were not added to the sent message.");
    return result;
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

/** A group a send refused because it is no longer one anyone may mention:
 * its id, and the handle its chip showed. */
export type StaleGroupMention = Readonly<{
  id: string;
  handle?: string;
  /** `shared`: its handle now names more than one mentionable group. */
  reason?: "shared";
}>;

/** Group refusals a send shows as they are, keeping the draft. `stale` lists
 * the groups refused for no longer being mentionable, if that is why. */
export class GroupMentionError extends Error {
  readonly stale: readonly StaleGroupMention[];
  constructor(message: string, stale: readonly StaleGroupMention[] = []) {
    super(message);
    this.stale = stale;
  }
}

/**
 * Checks groups against `found`, the relay's strong exact reads of their
 * relay-signed metadata and rosters, never what the session holds. Each must
 * still be an unarchived mentionable group with a roster, and where a chip
 * names a handle, still carry it, with no other mentionable group the read
 * found carrying it too. Throws a `GroupMentionError` when one doesn't.
 *
 * The relay stores a unique handle when a group turns mentionable, so a shared
 * handle is a leftover the read can show but not rule out: a group past the
 * mentionable read's one page is never refused for being missing from it.
 */
export function checkGroupMentions(
  chips: readonly Readonly<{ id: string; handle?: string }>[],
  found: GroupMentionReads,
): readonly VerifiedGroupMention[] {
  // The latest event per group, ties broken as every replaceable read is.
  const latest = (events: readonly RelayEvent[], kind: number) => {
    const byGroup = new Map<string, RelayEvent>();
    for (const event of events) {
      const id = tag(event, "d");
      if (event.kind === kind && id)
        byGroup.set(id, newer(byGroup.get(id), event));
    }
    return byGroup;
  };
  const metadata = latest(found.metadata, 39000);
  const rosters = latest(found.rosters, 39002);
  const handleOf = (event: RelayEvent) =>
    tag(event, "t") === "group" &&
    groupMentionable(event) &&
    exactLifecycleTag(event, "archived") !== "true"
      ? groupHandle(event)
      : undefined;
  const chosen = [...new Map(chips.map((chip) => [chip.id, chip])).values()];
  // Every group that stopped being mentionable is named at once, so a send
  // that turns them into text needs no second refusal for another.
  const stale = chosen.filter(({ id, handle }) => {
    const current = metadata.get(id);
    const now = current && handleOf(current);
    return !now || (handle !== undefined && now !== handle);
  });
  // A handle another mentionable group now carries names neither: like a
  // group that stopped being mentionable, its chip can only become text.
  const gone = new Set(stale.map(({ id }) => id));
  const shared = chosen.filter(
    ({ id, handle }) =>
      !gone.has(id) &&
      handle !== undefined &&
      [...metadata].some(
        ([other, event]) =>
          other !== id && handleOf(event)?.toLowerCase() === handle,
      ),
  );
  // One refusal names every chip that can only become text.
  const refused: StaleGroupMention[] = [
    ...stale.map(({ id, handle }) =>
      Object.freeze({ id, ...(handle !== undefined ? { handle } : {}) }),
    ),
    ...shared.map(({ id, handle }) =>
      Object.freeze({
        id,
        ...(handle !== undefined ? { handle } : {}),
        reason: "shared" as const,
      }),
    ),
  ];
  const [first] = refused;
  if (first)
    throw new GroupMentionError(
      first.reason === "shared"
        ? `@${first.handle} now names more than one group, so it wasn't sent.`
        : `${first.handle ? `@${first.handle}` : "A group this message mentioned"} is no longer a group you can mention, so it wasn't sent.`,
      refused,
    );
  return chosen.map(({ id, handle }) => {
    const roster = rosters.get(id);
    if (!roster)
      throw new GroupMentionError(
        "Couldn't check the groups you mentioned. Your draft is kept; try again.",
      );
    return Object.freeze({
      id,
      ...(handle !== undefined ? { handle } : {}),
      members: rosterKeys(roster),
    });
  });
}

/** Reads the groups a draft's chips name from the relay just before send
 * and checks them (`checkGroupMentions`). Throws a `GroupMentionError` when
 * the read fails or a group no longer qualifies. */
export async function verifyGroupMentions(
  chips: readonly Readonly<{ id: string; handle: string }>[],
  {
    read,
    signal,
  }: {
    read: ChannelQueries["readGroupMentions"];
    signal?: AbortSignal;
  },
): Promise<readonly VerifiedGroupMention[]> {
  if (!chips.length) return [];
  if (!read)
    throw new GroupMentionError(
      "Group mentions aren't available here. Remove them to send.",
    );
  let found: GroupMentionReads;
  try {
    found = await read(
      [...new Set(chips.map((chip) => chip.id))],
      signal ? { signal } : undefined,
    );
  } catch {
    signal?.throwIfAborted();
    throw new GroupMentionError(
      "Couldn't check the groups you mentioned. Your draft is kept; try again.",
    );
  }
  signal?.throwIfAborted();
  return checkGroupMentions(chips, found);
}

/** The most people a message may notify: its `p` tags and the current
 * members of every group it mentions, each counted once. */
export const MESSAGE_RECIPIENT_LIMIT = 32;

/** Throws when `recipients` and the groups' members together pass
 * `MESSAGE_RECIPIENT_LIMIT`. */
export function checkRecipientLimit(
  recipients: readonly string[],
  groups: readonly VerifiedGroupMention[],
) {
  const notified = new Set(recipients);
  for (const group of groups)
    for (const member of group.members) notified.add(member);
  if (notified.size > MESSAGE_RECIPIENT_LIMIT)
    throw new GroupMentionError(
      "A message can notify at most 32 people, counting everyone in the groups it mentions.",
    );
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
