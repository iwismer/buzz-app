import type { RelayEvent } from "./events";

/** What discovery holds for a channel's roster once a response was applied:
 * the roster it took, and whether its answer about the channel is final. */
export type HeldAnswer = (id: string) =>
  | Readonly<{
      status: "settled" | "transition" | "unknown";
      roster: RelayEvent | undefined;
    }>
  | undefined;

export const MEMBERSHIP_UNCONFIRMED =
  "Channel membership is changing; refresh and retry";

/** The roster discovery holds for `id`, signed by `signer`, if its answer is
 * final: `undefined` when discovery refused newer evidence, is following a
 * handoff, or holds another signer's list. A caller that decides from a
 * response (an action's permissions, "already a member", "no longer a member")
 * applies it first and reads this; `undefined` is unconfirmed, never a "no". */
export function settledRoster(
  held: HeldAnswer,
  id: string,
  signer: string,
): RelayEvent | undefined {
  const answer = held(id);
  return answer?.status === "settled" && answer.roster?.pubkey === signer
    ? answer.roster
    : undefined;
}

/** Applies a response's metadata and roster, then returns its events with the
 * roster replaced by the one discovery holds, or throws if the answer isn't
 * final. Without `held` (nothing to ask) the response stands. */
export function decidedFrom(
  held: HeldAnswer | undefined,
  apply: (events: readonly RelayEvent[]) => void,
  id: string,
  signer: string,
  events: readonly RelayEvent[],
): readonly RelayEvent[] {
  if (!held) return events;
  apply(events.filter((event) => event.kind === 39000 || event.kind === 39002));
  const roster = settledRoster(held, id, signer);
  if (!roster) throw new Error(MEMBERSHIP_UNCONFIRMED);
  return events.map((event) => (event.kind === 39002 ? roster : event));
}
