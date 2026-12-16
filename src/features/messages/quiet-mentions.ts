import type { MentionRecipient } from "./mention-draft";

/** The most people one message can name as references. */
const MAX_QUIET = 32;

const quoted = (people: readonly MentionRecipient[]) =>
  [...new Set(people.map((person) => `“${person.name}”`))].join(", ");

/**
 * Why a send can't name `quiet` people without notifying them, or undefined.
 * `partner` is the other member of a one-to-one DM, whom every message there
 * notifies; `toolbar` are the agents a Solo chat's toolbar sends this message
 * to, whom no tag can quiet.
 */
export function quietRefusal(
  quiet: readonly MentionRecipient[],
  {
    partner,
    toolbar = [],
  }: { partner?: string | undefined; toolbar?: readonly string[] },
): string | undefined {
  if (!quiet.length) return undefined;
  const addressed = quiet.filter((person) => person.pubkey === partner);
  if (addressed.length)
    return `Quiet mention: ${quoted(addressed)} gets every message in this DM anyway.`;
  const picked = quiet.filter((person) => toolbar.includes(person.pubkey));
  if (picked.length)
    return `Quiet mention: ${quoted(picked)} ${
      new Set(picked.map((person) => person.pubkey)).size > 1 ? "are" : "is"
    } selected for this message in the agent picker, so they'd be notified anyway. Deselect them to name them quietly.`;
  if (new Set(quiet.map((person) => person.pubkey)).size > MAX_QUIET)
    return `Quiet mention: at most ${MAX_QUIET} people per message.`;
  return undefined;
}
