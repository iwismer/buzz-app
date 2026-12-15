import {
  type KeyboardEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { canAddMembers } from "../channel-members/members";
import { channelText } from "../channels/channel-icon";
import type { VerifiedGroupMention } from "../relay/group-mentions";
import { useListedChannel } from "../relay/listed-channel";
import {
  BellSlashIcon,
  LockIcon,
  UsersPlusIcon,
} from "../../shared/design-system/icons";
import { Switch } from "../../shared/design-system/ui/Switch";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import type { ComposerSession } from "./composer-session";
import type { GroupChip } from "./mention-draft";
import styles from "./OutsideMentions.module.css";

const idle = () => () => {};
const none = () => undefined;
const noGroups: readonly string[] = Object.freeze([]);

const count = (n: number) => (n === 1 ? "1 person" : `${n} people`);
const message = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "Try again.";

/**
 * Members of a mentioned group who aren't in the channel, handled as people
 * outside the channel are (Mention rules §7): a row names the group and how
 * many of its people are missing, and they aren't notified. Where the viewer
 * can add members, an "Add when I send" switch, off by default, adds them
 * before the message goes out, each confirmed by the relay.
 */
export function useOutsideGroupMembers({
  session,
  channelId,
  channelName,
  groups: chips,
  sending,
  focusComposer,
}: {
  session: ComposerSession;
  channelId: string;
  channelName: string;
  /** The draft's group chips. */
  groups: readonly GroupChip[] | undefined;
  /** A send is preparing: the switches it read are fixed until it ends. */
  sending: boolean;
  focusComposer(): void;
}) {
  const notify = useToastNotification();
  const directory = session.groupMentions;
  const snapshot = directory ? () => directory.snapshot().groups : none;
  const groups = useSyncExternalStore(
    directory?.subscribe ?? idle,
    snapshot,
    snapshot,
  );
  const members = useListedChannel(session.channels, channelId, (channel) =>
    channel && channel.channelType !== "dm" ? channel.members : undefined,
  );
  const canAdd = useListedChannel(
    session.channels,
    channelId,
    (channel) => !!channel && canAddMembers(session, channel),
  );
  const isPrivate = useListedChannel(
    session.channels,
    channelId,
    (channel) => !!channel?.private,
  );
  // Choices belong to this destination and this composer only.
  const [choice, setChoice] = useState<{
    channelId: string;
    ids: readonly string[];
  }>({ channelId, ids: noGroups });
  const chosen = choice.channelId === channelId ? choice.ids : noGroups;
  const chosenRef = useRef(chosen);
  chosenRef.current = chosen;
  const pointer = useRef(false);
  const id = useId();

  // Each chosen group once, with its members as the directory last read
  // them; send checks them again.
  const outside =
    groups?.length && members && chips?.length
      ? groups.flatMap((group) => {
          if (!chips.some((chip) => chip.id === group.id)) return [];
          const missing = group.members.filter((key) => !members.includes(key));
          return missing.length ? [{ group, missing }] : [];
        })
      : [];
  // A group taken out of the draft forgets its choice.
  const kept = chosen.filter((group) =>
    outside.some((row) => row.group.id === group),
  );
  if (kept.length !== chosen.length) setChoice({ channelId, ids: kept });

  function choose(group: string, on: boolean) {
    setChoice((current) => {
      const ids = current.channelId === channelId ? current.ids : noGroups;
      return {
        channelId,
        ids: on
          ? [...ids.filter((item) => item !== group), group]
          : ids.filter((item) => item !== group),
      };
    });
    if (pointer.current) requestAnimationFrame(focusComposer);
    pointer.current = false;
  }
  /** Enter sends; it never flips a switch. Space still toggles. */
  function refuseEnter(event: KeyboardEvent) {
    if (event.key === "Enter") event.preventDefault();
  }

  /**
   * At send: adds the missing members of every group switched on, as send
   * just checked them (`verified`), together, each confirmed by the relay.
   * Throws, keeping the draft, when an addition fails or the draft or its
   * switches change meanwhile.
   */
  async function prepare(
    signal: AbortSignal,
    current: () => boolean,
    verified: readonly VerifiedGroupMention[],
  ) {
    const captured = chosenRef.current;
    if (!captured.length) return;
    const channel = session.channels
      .list()
      .channels.find((item) => item.id === channelId);
    if (!channel || channel.channelType === "dm") return;
    if (!canAddMembers(session, channel)) return;
    const join = [
      ...new Set(
        verified
          .filter((group) => captured.includes(group.id))
          .flatMap((group) => group.members)
          .filter((key) => !channel.members?.includes(key)),
      ),
    ];
    if (!join.length) return;
    const changed = () => {
      signal.throwIfAborted();
      if (!current())
        throw new Error(
          "The draft changed while adding people. Review it and send again.",
        );
    };
    changed();
    // Requested together, so they go to the relay together; each add
    // resolves once the relay confirms the membership.
    const results = await Promise.allSettled(
      join.map((key) => session.memberAdditions.add(channelId, key)),
    );
    const failed = results.filter((result) => result.status === "rejected");
    const where = channelText({ ...channel, name: channelName });
    const added = join.length - failed.length;
    if (added) notify(`Added ${count(added)} to ${where}`, "success");
    const reason = failed[0];
    if (reason?.status === "rejected")
      throw new Error(
        `Couldn't add ${count(failed.length)}: ${message(reason.reason)} Your draft is kept.`,
      );
    changed();
    setChoice({ channelId, ids: noGroups });
  }

  const strip = outside.length ? (
    <fieldset
      className={`${styles.strip} text-body-sm`}
      aria-label="Group members outside this channel"
      data-outside-groups=""
    >
      {outside.map(({ group, missing }) => {
        const on = canAdd && chosen.includes(group.id);
        const control = `${id}-${group.id}`;
        const people = count(missing.length);
        return (
          <div
            key={group.id}
            className={styles.row}
            data-outside-group={group.id}
            data-on={on || undefined}
          >
            <span className={styles.icon} aria-hidden="true">
              {on ? (
                isPrivate ? (
                  <LockIcon size={16} />
                ) : (
                  <UsersPlusIcon size={16} />
                )
              ) : (
                <BellSlashIcon size={16} />
              )}
            </span>
            <span className={styles.text}>
              {on ? (
                <>
                  {people} in <strong>@{group.handle}</strong> will be added to
                  this channel when you send.
                  {isPrivate ? (
                    <span className={styles.warning}>
                      {" "}
                      This channel is private, so they'll see its full history.
                    </span>
                  ) : null}
                </>
              ) : (
                <>
                  {people} in <strong>@{group.handle}</strong>{" "}
                  {missing.length === 1 ? "isn't" : "aren't"} in this channel
                  and won't be notified.
                  {canAdd ? null : " You can't add members here."}
                </>
              )}
            </span>
            {canAdd ? (
              <span
                className={styles.toggle}
                onPointerDown={() => {
                  pointer.current = true;
                }}
              >
                <label htmlFor={control}>Add when I send</label>
                <Switch
                  id={control}
                  aria-label={`Add the people in @${group.handle} when I send`}
                  checked={on}
                  disabled={sending}
                  onKeyDown={refuseEnter}
                  onCheckedChange={(next) => choose(group.id, next)}
                />
              </span>
            ) : null}
          </div>
        );
      })}
    </fieldset>
  ) : null;

  return {
    strip,
    /** Some group is switched on, so send must add its people first. */
    adding: chosen.length > 0,
    prepare,
    reset() {
      setChoice({ channelId, ids: noGroups });
    },
  };
}
