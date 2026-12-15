import { useSyncExternalStore } from "react";
import { BellSlashIcon } from "../../shared/design-system/icons";
import { groupMentionsIn } from "../relay/group-mentions";
import { useListedChannel } from "../relay/listed-channel";
import type { ComposerSession } from "./composer-session";
import styles from "./OutsideMentions.module.css";

const idle = () => () => {};
const none = () => undefined;

/** A row above the composer for each mentioned group with people outside
 * the channel: a group mention notifies only members who can read it, so
 * the strip names the group and how many of its people won't hear. */
export function useOutsideGroupMembers({
  session,
  channelId,
  text,
}: {
  session: ComposerSession;
  channelId: string;
  text: string;
}) {
  const directory = session.groupMentions;
  const snapshot = directory ? () => directory.snapshot().groups : none;
  const groups = useSyncExternalStore(
    directory?.subscribe ?? idle,
    snapshot,
    snapshot,
  );
  const members = useListedChannel(
    session.channels,
    channelId,
    (channel) => channel?.members,
  );
  if (!groups?.length || !members) return null;
  const outside = groupMentionsIn(text, groups).flatMap((group) => {
    const missing = group.members.filter((key) => !members.includes(key));
    return missing.length ? [{ group, missing: missing.length }] : [];
  });
  if (!outside.length) return null;
  return (
    <fieldset
      className={`${styles.strip} text-body-sm`}
      aria-label="Group members outside this channel"
      data-outside-groups=""
    >
      {outside.map(({ group, missing }) => (
        <div
          key={group.id}
          className={styles.row}
          data-outside-group={group.id}
        >
          <span className={styles.icon} aria-hidden="true">
            <BellSlashIcon size={16} />
          </span>
          <span className={styles.text}>
            {missing === 1 ? "1 person" : `${missing} people`} in{" "}
            <strong>@{group.handle}</strong>{" "}
            {missing === 1 ? "isn't" : "aren't"} in this channel and won't be
            notified.
          </span>
        </div>
      ))}
    </fieldset>
  );
}
