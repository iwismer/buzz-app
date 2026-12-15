import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { ComposerSession } from "../../features/messages/composer-session";
import type { MentionableGroup } from "../../features/relay/group-mentions";

const none: readonly MentionableGroup[] = Object.freeze([]);
const idle = () => () => {};

/** Mentionable groups whose handle or name starts with the `@` query. Send
 * turns a group's `@handle` into its `g` tag, so choosing one only writes
 * the handle. Without the relay's support there are none. */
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
  return useMemo(() => {
    const prefix = query.trim().toLowerCase();
    if (prefix.includes(" ")) return none;
    return groups.filter(
      (group) =>
        group.handle.toLowerCase().startsWith(prefix) ||
        group.name.toLowerCase().startsWith(prefix),
    );
  }, [groups, query]);
}
