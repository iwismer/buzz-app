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

/** What the gates' rewrites add up to, for `heldBySendGate`: the last
 * rewrite's text and references, and the recipients none of them dropped. */
export type SendGateRewrite = Readonly<{
  text: string;
  references: readonly string[];
  recipients: readonly string[];
}>;

const HEX_KEY = /^[0-9a-f]{64}$/;

/** A rewrite the composer can send in place of `message`, or undefined when
 * it is malformed: text that is not a string, blank text with nothing
 * attached, or references that are not at most 32 hex keys. */
function validRewrite(
  rewrite: unknown,
  message: OutgoingMessage,
): Readonly<{ text: string; references: readonly string[] }> | undefined {
  if (!rewrite || typeof rewrite !== "object") return undefined;
  const { text, references } = rewrite as Record<string, unknown>;
  if (typeof text !== "string") return undefined;
  if (!text.trim() && !message.attachments.length) return undefined;
  if (!validReferences(references)) return undefined;
  return { text, references: [...new Set(references)] };
}

const validReferences = (references: unknown): references is string[] =>
  Array.isArray(references) &&
  references.length <= 32 &&
  references.every((key) => typeof key === "string" && HEX_KEY.test(key));

/** `message` with a gate's rewrite in place. Its references are no longer
 * recipients, so their model or effort picks go too: a held copy published
 * later must not pick for an agent it doesn't address. */
function applyRewrite(
  message: OutgoingMessage,
  {
    text,
    references,
  }: Readonly<{ text: string; references: readonly string[] }>,
): OutgoingMessage {
  const quieted = message.recipients.filter((key) => references.includes(key));
  return {
    ...message,
    text,
    references,
    recipients: message.recipients.filter((key) => !quieted.includes(key)),
    picks: Object.fromEntries(
      Object.entries(message.picks).filter(([key]) => !quieted.includes(key)),
    ),
  };
}

/** What the conversation requires of who a send notifies, for
 * `heldBySendGate`. */
export type SendGateRules = Readonly<{
  /** Who every message here notifies, tags or not (a one-to-one DM's
   * agent): no rewrite may name them as a reference. */
  alwaysNotified?: readonly string[];
  /** A send must notify someone (a Solo chat with only agents): no rewrite
   * may quiet its last recipient. */
  needsRecipient?: boolean;
  /** The send keeps the audience it was saved with (a scheduled edit),
   * `quiet` being who the saved message names without notifying: a rewrite
   * may name quietly only someone already quiet there, and may not stop
   * naming them. */
  savedAudience?: Readonly<{ quiet: readonly string[] }>;
}>;

/** Why `rewrite`, turning `before` into `after`, breaks `rules`. */
function brokenRule(
  before: OutgoingMessage,
  after: OutgoingMessage,
  rules: SendGateRules,
) {
  if (after.references.some((key) => rules.alwaysNotified?.includes(key)))
    return "A send gate can't quiet the agent in a one-to-one DM.";
  if (
    rules.needsRecipient &&
    before.recipients.length &&
    !after.recipients.length
  )
    return "A send gate can't quiet every agent a message to only agents addresses.";
  const saved = rules.savedAudience;
  if (
    saved &&
    (after.references.some(
      (key) => !before.references.includes(key) && !saved.quiet.includes(key),
    ) ||
      before.references.some(
        (key) => !after.references.includes(key) && saved.quiet.includes(key),
      ))
  )
    return "A send gate can't change who a scheduled message notifies.";
  return undefined;
}

/** What the send gates decide, asked in contribution-key order: true when
 * a gate keeps the message, `{ kept }` with its recipients when a gate keeps
 * a rewritten one, `{ refuse }` when one refuses it, false when none
 * decides. A gate that rewrites hands the next gate the rewritten message
 * (its text and references in place, and its references dropped from the
 * recipients), and when no later gate keeps or refuses it, the answer is
 * `{ rewrite }` with the result. A throwing gate, or a refusal without a
 * reason, is skipped, so the host publishes as before. A malformed rewrite,
 * or one that breaks `rules`, refuses the send before a later gate sees it. */
export function heldBySendGate(
  gates: ContributionReader<SendGate> | undefined,
  message: OutgoingMessage,
  session: RelaySession,
  rules: SendGateRules = {},
):
  | boolean
  | Readonly<{ kept: readonly string[] }>
  | Readonly<{ refuse: string }>
  | Readonly<{ rewrite: SendGateRewrite }> {
  const entries = [...(gates?.snapshot() ?? [])].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  if (!entries.length) return false;
  let current = freeze(structuredClone(message));
  let rewritten = false;
  for (const gate of entries) {
    try {
      const answer = gate.hold(current, session);
      if (answer === true)
        return rewritten ? { kept: current.recipients } : true;
      if (typeof answer === "object" && answer && "rewrite" in answer) {
        const rewrite = validRewrite(answer.rewrite, current);
        if (!rewrite)
          return { refuse: `${gate.key}: returned an invalid rewrite.` };
        const next = applyRewrite(current, rewrite);
        const broken = brokenRule(current, next, rules);
        if (broken) return { refuse: broken };
        current = freeze(next);
        rewritten = true;
        continue;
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
  if (!rewritten) return false;
  const { text, references, recipients } = current;
  return { rewrite: { text, references, recipients } };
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
