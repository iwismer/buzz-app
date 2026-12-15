import { useMemo, useSyncExternalStore } from "react";
import type { RelaySession } from "../relay/session";
import type { ComposerSession } from "./composer-session";

const idle = () => () => {};
const none = () => undefined;

/** The handles of the mentionable groups a row's signed `g` tags name, from
 * the session's mentionable-group directory and the groups the reader is in.
 * A group known by neither stays text. */
export function useGroupHandles(
  session: RelaySession | ComposerSession | undefined,
  ids: readonly string[] | undefined,
): ReadonlyMap<string, string> | undefined {
  const directory = ids?.length ? session?.groupMentions : undefined;
  const snapshot = directory ? () => directory.snapshot().groups : none;
  const groups = useSyncExternalStore(
    directory?.subscribe ?? idle,
    snapshot,
    snapshot,
  );
  return useMemo(() => {
    if (!ids?.length) return undefined;
    const handles = new Map<string, string>();
    for (const id of ids) {
      // Only the directory: it exists only where the relay advertises group
      // mentions, and it already leaves out handles two groups share.
      const handle = groups?.find((group) => group.id === id)?.handle;
      if (handle) handles.set(id, handle);
    }
    return handles.size ? handles : undefined;
  }, [ids, groups]);
}
