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
  LockIcon,
  UsersIcon,
  UsersPlusIcon,
} from "../../shared/design-system/icons";
import { Switch } from "../../shared/design-system/ui/Switch";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import type { ComposerSession } from "./composer-session";
import type { GroupChip } from "./mention-draft";
import styles from "./OutsideMentions.module.css";

const idle = () => () => {};
const none = () => undefined;
/** Each group switched on, with the people the sender saw it would add. */
type Agreed = Readonly<Record<string, readonly string[]>>;
const noGroups: Agreed = Object.freeze({});

const count = (n: number) => (n === 1 ? "1 person" : `${n} people`);
const message = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "Try again.";

/**
 * Members of a mentioned group who aren't in the channel or DM: a row names
 * the group and how many of its people are missing. Where the viewer can add
 * channel members, an "Add when I send" switch, off by default, adds them
 * before the message goes out, each confirmed by the relay, and only the
 * people the row showed when it was switched on. The switch decides who
 * joins, not who is notified: the relay notifies a group's members wherever
 * they are.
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
  const members = useListedChannel(
    session.channels,
    channelId,
    (channel) => channel?.members,
  );
  const dm = useListedChannel(
    session.channels,
    channelId,
    (channel) => channel?.channelType === "dm",
  );
  // A DM adds people in its own Access dialog, never from a mention.
  const canAdd = useListedChannel(
    session.channels,
    channelId,
    (channel) =>
      !!channel &&
      channel.channelType !== "dm" &&
      canAddMembers(session, channel),
  );
  const isPrivate = useListedChannel(
    session.channels,
    channelId,
    (channel) => !!channel?.private,
  );
  // Choices belong to this destination and this composer only.
  const [choice, setChoice] = useState<{
    channelId: string;
    agreed: Agreed;
  }>({ channelId, agreed: noGroups });
  const agreed = choice.channelId === channelId ? choice.agreed : noGroups;
  const agreedRef = useRef(agreed);
  agreedRef.current = agreed;
  // A group's members as send last read them, ahead of the directory's
  // until the directory publishes again.
  const [fresh, setFresh] = useState<
    Readonly<Record<string, readonly string[]>>
  >({});
  const [readGroups, setReadGroups] = useState(groups);
  if (readGroups !== groups) {
    setReadGroups(groups);
    setFresh({});
  }
  const pointer = useRef(false);
  const id = useId();

  // Each chosen group once, with its members as the directory last read
  // them; send checks them again.
  const outside =
    groups?.length && members && chips?.length
      ? groups.flatMap((group) => {
          if (!chips.some((chip) => chip.id === group.id)) return [];
          const missing = (fresh[group.id] ?? group.members).filter(
            (key) => !members.includes(key),
          );
          return missing.length ? [{ group, missing }] : [];
        })
      : [];
  // A group taken out of the draft forgets its choice.
  const gone = Object.keys(agreed).filter(
    (group) => !outside.some((row) => row.group.id === group),
  );
  if (gone.length) setChoice({ channelId, agreed: without(agreed, gone) });

  function choose(group: string, on: boolean, missing: readonly string[]) {
    setChoice((current) => {
      const before =
        current.channelId === channelId ? current.agreed : noGroups;
      return {
        channelId,
        agreed: on ? { ...before, [group]: missing } : without(before, [group]),
      };
    });
    if (pointer.current) requestAnimationFrame(focusComposer);
    pointer.current = false;
  }
  /** Enter sends; it never flips a switch. Space still toggles. */
  function refuseEnter(event: KeyboardEvent) {
    if (event.key === "Enter") event.preventDefault();
  }

  /** Who send would add for `group`, as send just checked it. */
  function joining(
    group: VerifiedGroupMention,
    channelMembers: readonly string[] | undefined,
  ) {
    return group.members.filter((key) => !channelMembers?.includes(key));
  }

  /**
   * Before anyone is added for a send: refuses, keeping the draft, when a
   * group switched on would now add someone its row didn't show. The row
   * then shows the group as send read it, switched off, to agree to again.
   */
  function confirm(verified: readonly VerifiedGroupMention[]) {
    const current = agreedRef.current;
    const channel = session.channels
      .list()
      .channels.find((item) => item.id === channelId);
    const changed = verified.filter((group) => {
      const seen = current[group.id];
      // Someone new would join, or someone the row promised left the group.
      return (
        seen &&
        (joining(group, channel?.members).some((key) => !seen.includes(key)) ||
          seen.some(
            (key) =>
              !channel?.members?.includes(key) && !group.members.includes(key),
          ))
      );
    });
    if (!changed.length) return;
    setFresh((before) => ({
      ...before,
      ...Object.fromEntries(changed.map((group) => [group.id, group.members])),
    }));
    setChoice({
      channelId,
      agreed: without(
        current,
        changed.map((group) => group.id),
      ),
    });
    void session.groupMentions?.ensure(true);
    const names = changed
      .map(
        (group) =>
          `@${chips?.find((chip) => chip.id === group.id)?.handle ?? group.handle}`,
      )
      .join(", ");
    throw new Error(
      `${names} ${changed.length === 1 ? "has" : "have"} changed since you switched on adding them. Check who will be added, then send again.`,
    );
  }

  /**
   * At send: adds the missing members of every group switched on, as send
   * just checked them (`verified`), together, each confirmed by the relay,
   * and never anyone the sender didn't see (`confirm` asks first). Throws,
   * keeping the draft, when an addition fails or the draft or its switches
   * change meanwhile.
   */
  async function prepare(
    signal: AbortSignal,
    current: () => boolean,
    verified: readonly VerifiedGroupMention[],
  ) {
    const captured = agreedRef.current;
    if (!Object.keys(captured).length) return;
    const channel = session.channels
      .list()
      .channels.find((item) => item.id === channelId);
    if (!channel || channel.channelType === "dm") return;
    if (!canAddMembers(session, channel)) return;
    const join = [
      ...new Set(
        verified.flatMap((group) =>
          joining(group, channel.members).filter((key) =>
            captured[group.id]?.includes(key),
          ),
        ),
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
    setChoice({ channelId, agreed: noGroups });
  }

  const strip = outside.length ? (
    <fieldset
      className={`${styles.strip} text-body-sm`}
      aria-label={
        dm
          ? "Group members outside this DM"
          : "Group members outside this channel"
      }
      data-outside-groups=""
    >
      {outside.map(({ group, missing }) => {
        const on = canAdd && !!agreed[group.id];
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
                <UsersIcon size={16} />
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
                  {missing.length === 1 ? "isn't" : "aren't"} in this{" "}
                  {dm ? "DM" : "channel"}.
                  {canAdd || dm ? null : " You can't add members here."}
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
                  onCheckedChange={(next) => choose(group.id, next, missing)}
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
    /** The people the groups switched on will add, as their rows showed. */
    adds: [...new Set(Object.values(agreed).flat())],
    /** Some group is switched on, so send must add its people first. */
    adding: Object.keys(agreed).length > 0,
    confirm,
    prepare,
    reset() {
      setChoice({ channelId, agreed: noGroups });
      setFresh({});
    },
  };
}

function without(agreed: Agreed, groups: readonly string[]): Agreed {
  return Object.fromEntries(
    Object.entries(agreed).filter(([group]) => !groups.includes(group)),
  );
}
