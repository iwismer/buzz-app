import { useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { GroupMentionsContext } from "../../features/messages/selected-mention-context";
import type { ComposerSession } from "../../features/messages/composer-session";
import type { MentionableGroup } from "../../features/relay/group-mentions";
import { normalizeName } from "../../features/search/person-match";

const none: readonly MentionableGroup[] = Object.freeze([]);
const idle = () => () => {};

/** Mentionable groups whose handle or name starts with the `@` query.
 * Choosing one inserts its chip, whose group send tags. Without the relay's
 * support, or in a composer that can't send a group chip
 * (`GroupMentionsContext`), there are none. */
export function useGroupMentions(
  session: ComposerSession,
  query: string,
): readonly MentionableGroup[] {
  const directory = session.groupMentions;
  const snapshot = () => directory?.snapshot().groups ?? none;
  const groups = useSyncExternalStore(
    directory?.subscribe ?? idle,
    snapshot,
    snapshot,
  );
  useEffect(() => {
    void directory?.ensure();
  }, [directory]);
  const allowed = useContext(GroupMentionsContext);
  return useMemo(() => {
    if (!allowed) return none;
    const prefix = query.trim().toLowerCase();
    if (prefix.includes(" ")) return none;
    return groups.filter(
      (group) =>
        group.handle.toLowerCase().startsWith(prefix) ||
        group.name.toLowerCase().startsWith(prefix),
    );
  }, [allowed, groups, query]);
}

/**
 * The group Space or closing punctuation selects (README §5), as it selects a
 * person: only when the typed name is exactly one group's handle, no other
 * group's handle continues it, and no other known name (`names`: people,
 * agents, teams) is or continues it. Typed text that this doesn't select
 * stays text.
 */
export function spaceGroup(
  groups: readonly MentionableGroup[],
  query: string,
  names: readonly string[],
): MentionableGroup | undefined {
  const needle = query.trim().toLowerCase();
  if (!/^[a-z0-9-]{1,64}$/.test(needle)) return;
  const continuing = groups.filter((group) =>
    group.handle.toLowerCase().startsWith(needle),
  );
  const [group] = continuing;
  if (continuing.length !== 1 || group?.handle.toLowerCase() !== needle) return;
  // Names compare as the mention rules compare them, without accents or
  // case: José Luis continues `jose`.
  if (names.some((name) => normalizeName(name).startsWith(needle))) return;
  return group;
}
