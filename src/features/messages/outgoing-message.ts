import type { ContributionReader, SendGate } from "../conversation/contracts";
import type { UploadedAttachment } from "../relay/attachments";
import type { MentionPicks } from "../relay/messages";
import type { RelaySession } from "../relay/session";
import { composerToken, foreignToken } from "./composer-token";
import { signMessageTokens } from "./message-tokens";

/** A message the composer is about to publish, after its prompts and uploads.
 * Plain JSON, so a send gate can save it and hand it to `publish` later.
 * Gates get a deeply frozen copy, so one gate cannot change what another
 * holds. `attachments`, `picks` and `tokens` are host data to keep unchanged. */
export type OutgoingMessage = Readonly<{
  channelId: string;
  /** A thread reply's root, and the reply it answers when not the root. */
  threadRootId?: string;
  parentId?: string;
  /** Also show this direct reply in its channel. */
  broadcast?: true;
  text: string;
  /** Who it notifies; people sent as references are in `references`. */
  recipients: readonly string[];
  references: readonly string[];
  attachments: readonly UploadedAttachment[];
  picks: MentionPicks;
  mediaTarget?: string;
  tokens?: readonly unknown[];
}>;

const freeze = <T extends object>(item: T) => {
  for (const nested of Object.values(item))
    if (nested && typeof nested === "object") freeze(nested);
  return Object.freeze(item);
};

/** A gate's replacement text and references, for `heldBySendGate`. */
export type SendGateRewrite = Readonly<{
  text: string;
  references: readonly string[];
}>;

const HEX_KEY = /^[0-9a-f]{64}$/;

/** A rewrite the composer can send in place of `message`, or undefined when
 * it is malformed: text that is not a string, blank text with nothing
 * attached, or references that are not at most 32 hex keys. */
function validRewrite(
  rewrite: unknown,
  message: OutgoingMessage,
): SendGateRewrite | undefined {
  if (!rewrite || typeof rewrite !== "object") return undefined;
  const { text, references } = rewrite as Record<string, unknown>;
  if (typeof text !== "string") return undefined;
  if (!text.trim() && !message.attachments.length) return undefined;
  if (
    !Array.isArray(references) ||
    references.length > 32 ||
    references.some((key) => typeof key !== "string" || !HEX_KEY.test(key))
  )
    return undefined;
  return { text, references: [...new Set(references as string[])] };
}

/** The first gate answer other than false: true when a gate keeps the
 * message, `{ refuse }` when one refuses it, `{ rewrite }` when one replaces
 * its text and references. Gates are asked by contribution key; a throwing
 * gate, or a refusal without a reason, is skipped, so the host publishes as
 * before. A malformed rewrite refuses the send. */
export function heldBySendGate(
  gates: ContributionReader<SendGate> | undefined,
  message: OutgoingMessage,
  session: RelaySession,
):
  | boolean
  | Readonly<{ refuse: string }>
  | Readonly<{ rewrite: SendGateRewrite }> {
  const entries = [...(gates?.snapshot() ?? [])].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  if (!entries.length) return false;
  const frozen = freeze(structuredClone(message));
  for (const gate of entries) {
    try {
      const answer = gate.hold(frozen, session);
      if (answer === true) return true;
      if (typeof answer === "object" && answer && "rewrite" in answer) {
        const rewrite = validRewrite(answer.rewrite, message);
        return rewrite
          ? { rewrite }
          : { refuse: `${gate.key}: returned an invalid rewrite.` };
      }
      if (
        typeof answer === "object" &&
        typeof answer?.refuse === "string" &&
        answer.refuse.trim()
      )
        return { refuse: answer.refuse };
    } catch (error) {
      console.warn(`Send gate ${gate.key} failed`, error);
    }
  }
  return false;
}

/** Publishes a held message as the event the composer would have sent, chips
 * included, without repeating the composer's checks. */
export async function publishOutgoing(
  session: RelaySession,
  message: OutgoingMessage,
) {
  // A message held by a newer build may carry chips this one doesn't know.
  const tokens = (message.tokens ?? [])
    .filter((token) => !foreignToken(token))
    .map((token) => {
      const valid = composerToken(token);
      if (!valid) throw new Error("This message has an invalid chip.");
      return valid;
    });
  const publish = () =>
    message.threadRootId
      ? session.messages.reply(
          message.channelId,
          message.threadRootId,
          message.text,
          message.recipients,
          message.attachments,
          message.parentId,
          message.references,
          message.picks,
          message.mediaTarget,
          message.broadcast,
        )
      : session.messages.send(
          message.channelId,
          message.text,
          message.recipients,
          message.attachments,
          undefined,
          message.references,
          message.picks,
        );
  return tokens.length ? signMessageTokens(tokens, publish) : publish();
}
