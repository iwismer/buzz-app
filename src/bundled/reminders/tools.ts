import type { AddedTool } from "../../buzz-mcp/session-tools";
import { parseBuzzLink } from "../../features/navigation/buzz-links";
import { messagePreview } from "../../features/notifications/content";
import { hasEventProof, type RelayEvent } from "../../features/relay/events";
import { channelRowChannel, hasMember } from "../../features/relay/membership";
import type { ChannelSummary } from "../../features/relay/contracts";
import type {
  ReminderTarget,
  Reminders,
  WriteGuard,
} from "../../features/relay/reminders";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import {
  DEFAULT_LABELS,
  PREVIEW_LIMIT,
  closedForMessage,
  NOTE_MAX_LENGTH,
  savedForMessages,
} from "./model";
import { createFor, savingMessage } from "./saving";

const MAX_DUE_AT = 253_402_300_799; // Last second of year 9999.
const LABELS = DEFAULT_LABELS.map(({ id }) => id);
const privateChatRequired =
  "Save to Saved from a private chat with only you and your owner.";

/** `saved_item_add`: an agent saves a note or message to its owner's Saved,
 * optionally as a reminder, from a private chat with only the two of them. It
 * runs in the owner's app and writes through the owner's own list, as Save
 * and Remind me do. */
export function savedItemAddTool(
  relayFor: (agent: string) => RelayData | undefined,
): AddedTool {
  return {
    name: "saved_item_add",
    description:
      "Save a message or note to your owner's Saved; optionally add a due time to remind them then (a reminder) and a label.\nUse only when your owner asks, from your private chat with them; a message already in Saved is updated, not duplicated.",
    inputSchema: {
      type: "object",
      properties: {
        note: { type: "string", maxLength: NOTE_MAX_LENGTH },
        message_url: {
          type: "string",
          description: "A Buzz message link in this community.",
        },
        due_at: {
          type: "integer",
          minimum: 1,
          maximum: MAX_DUE_AT,
          description:
            "When to remind your owner, in Unix seconds; convert local times with your owner's time zone. Omit to save without a reminder.",
        },
        label: {
          type: "string",
          enum: LABELS,
          description: `From your owner's side: ${DEFAULT_LABELS.map(
            ({ id, hint }) => `${id} (${hint.toLowerCase()})`,
          ).join(", ")}.`,
        },
      },
      anyOf: [{ required: ["note"] }, { required: ["message_url"] }],
      additionalProperties: false,
    },
    async call(client, { channel }, args) {
      const { owner, relayAuthor, signal } = client;
      if (!owner || !relayAuthor || !channel)
        throw new Error(privateChatRequired);
      const { due_at: dueAt, note, message_url: messageUrl, label } = args;
      if (
        dueAt !== undefined &&
        (typeof dueAt !== "number" ||
          !Number.isSafeInteger(dueAt) ||
          dueAt <= Math.floor(Date.now() / 1000) ||
          dueAt > MAX_DUE_AT)
      )
        throw new Error("due_at must be a future time in Unix seconds.");
      if (
        note !== undefined &&
        (typeof note !== "string" || note.length > NOTE_MAX_LENGTH)
      )
        throw new Error(`note must be at most ${NOTE_MAX_LENGTH} characters.`);
      if (label !== undefined && !LABELS.includes(label as string))
        throw new Error(`label must be one of ${LABELS.join(", ")}.`);
      const link =
        typeof messageUrl === "string"
          ? parseBuzzLink(messageUrl, client.communityOrigin)
          : null;
      const message =
        link?.format === "legacy" && link.messageId ? link : undefined;
      if (messageUrl !== undefined && !message)
        throw new Error("message_url must be a Buzz message link.");
      if (!message && !note?.trim())
        throw new Error("Provide a note or a Buzz message link.");

      const current = () => relayFor(client.key)?.snapshot();
      const connection = current();
      const session =
        connection?.status === "ready" ? connection.session : undefined;
      const reminders = session?.reminders;
      if (
        !session ||
        !reminders ||
        connection?.viewer !== owner ||
        session.relayAuthor !== relayAuthor
      )
        throw new Error("Saved needs your owner's connected Buzz community.");

      // The owner's own view of the chat: private, and only them and this
      // agent on its relay-confirmed roster, so nobody else can ask for a save.
      const assertPrivateChat = () => {
        const chat = confirmed(channelOf(session, channel));
        const members = new Set(chat?.members);
        if (
          chat?.visibility !== "private" ||
          members.size !== 2 ||
          !members.has(owner) ||
          !members.has(client.pubkey)
        )
          throw new Error(privateChatRequired);
      };
      assertPrivateChat();

      let target: ReminderTarget | undefined;
      if (message) {
        const { messageId, channelId } = message;
        // A save shows the message's text, so the owner must be able to read
        // its channel.
        if (!ownerReads(channelOf(session, channelId), owner))
          throw new Error("Your owner cannot access that message's channel.");
        // With its author's edits, so the preview shows the text the owner
        // sees now, as the timeline and the agent's own reads do.
        const found = (await client.query(
          [
            { kinds: [9], ids: [messageId], "#h": [channelId], limit: 1 },
            { kinds: [40003], "#e": [messageId], limit: 100 },
          ],
          { signal },
        )) as RelayEvent[];
        const event = found.find((item) => item.kind === 9);
        if (
          !event ||
          !hasEventProof(event) ||
          event.id !== messageId ||
          event.kind !== 9 ||
          channelRowChannel(event) !== channelId
        )
          throw new Error("That message could not be read in this community.");
        target = {
          eventId: event.id,
          channelId,
          preview: messagePreview(latestText(event, found), {
            limit: PREVIEW_LIMIT,
          }),
          authorPubkey: event.pubkey,
        };
      }

      // Stop, the community, members and the owner's access to the linked
      // channel can all change while the message is read or an edit waits
      // behind the owner's own, so each write checks them again before it
      // signs and before it publishes.
      const linked = target;
      const guard = () => {
        signal?.throwIfAborted();
        const latest = current();
        if (
          latest?.status !== "ready" ||
          latest.session !== session ||
          latest.viewer !== owner
        )
          throw new Error(
            "Your owner's Buzz community changed. Ask in the current chat and try again.",
          );
        assertPrivateChat();
        if (linked && !ownerReads(channelOf(session, linked.channelId), owner))
          throw new Error("Your owner cannot access that message's channel.");
      };
      guard();
      const status = await save(
        reminders,
        target,
        dueAt as number | undefined,
        note as string | undefined,
        label as string | undefined,
        guard,
      );
      return JSON.stringify({
        status,
        ...(dueAt !== undefined ? { due_at: dueAt } : {}),
        ...(label !== undefined ? { label } : {}),
      });
    },
  };
}

/** A message's text after its author's latest edit, as the timeline shows it. */
function latestText(message: RelayEvent, events: readonly RelayEvent[]) {
  let latest: RelayEvent | undefined;
  for (const edit of events)
    if (
      edit.kind === 40003 &&
      edit.pubkey === message.pubkey &&
      hasEventProof(edit) &&
      edit.tags.find(([name]) => name === "e")?.[1] === message.id &&
      (!latest || edit.created_at > latest.created_at)
    )
      latest = edit;
  return (latest ?? message).content;
}

function channelOf(session: RelaySession, id: string) {
  return (
    session.channels.get?.(id) ??
    session.channels.list().channels.find((channel) => channel.id === id)
  );
}

/** A channel whose roster and metadata the relay has confirmed this session.
 * One only loaded from disk, or not read yet, decides nothing, as for the
 * agent runtime's own access checks: it may have changed since. */
const confirmed = (channel: ChannelSummary | undefined) =>
  channel &&
  !channel.cached &&
  !channel.metadataCached &&
  !channel.metadataPending
    ? channel
    : undefined;

/** Whether the owner may read `channel`, decided as the agent runtime decides
 * it for an agent: a member, or a public channel that is neither hidden nor a
 * DM. */
function ownerReads(channel: ChannelSummary | undefined, owner: string) {
  const known = confirmed(channel);
  return (
    !!known &&
    (hasMember(known.members, owner) ||
      (known.visibility === "public" &&
        !known.hidden &&
        known.channelType !== "dm"))
  );
}

/** Saves as Save and Remind me do: a message keeps one item, so one already
 * saved, done before or still landing takes the due time and label instead
 * of a second item. A note on its own is always a new item. */
async function save(
  reminders: Reminders,
  target: ReminderTarget | undefined,
  notBefore: number | undefined,
  note: string | undefined,
  label: string | undefined,
  guard: WriteGuard,
) {
  const create = () => reminders.create(target, notBefore, note, label, guard);
  if (!target) {
    await create();
    return "saved";
  }
  // Only a complete list can show the message isn't saved yet: an item on a
  // page still loading, or one that failed, would otherwise get a twin.
  const state = reminders.snapshot();
  if (state.status !== "ready" || !state.hydrated || state.error)
    throw new Error(
      "Your owner's Saved list is still loading. Try again in a moment.",
    );
  const saved = savedForMessages(state).get(target.eventId) ?? [];
  const closed = closedForMessage(state, target.eventId)?.id;
  const landing = savingMessage(reminders, target.eventId);
  const ids = saved.length
    ? saved.map(({ id }) => id)
    : closed
      ? [closed]
      : landing
        ? [await landing]
        : undefined;
  if (!ids) {
    await createFor(reminders, target.eventId, create);
    return "saved";
  }
  if (note?.trim())
    throw new Error(
      "That message is already in Saved, which keeps one item per message. Save the note without the link.",
    );
  for (const id of ids) {
    // A due time reopens a done or dismissed item in the same write.
    if (notBefore !== undefined) await reminders.snooze(id, notBefore, guard);
    else if (id === closed) await reminders.restore(id, guard);
    if (label !== undefined) await reminders.relabel(id, label, guard);
  }
  return "updated";
}
