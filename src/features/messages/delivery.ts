import type { ChannelMessage } from "../relay/contracts";
import { OLD_EVENT_NOT_FOUND } from "../relay/outbox";
import { EXPIRED_ERROR } from "../relay/send-queue";

export const DELIVERY_GRACE_MS = 10_000;
export function deliveryFeedback(
  row: Pick<ChannelMessage, "delivery" | "createdAt" | "deliveryError">,
  now: number,
) {
  if (
    !row.delivery ||
    row.delivery === "seen" ||
    // Only an unconfirmed send waits; a failed one is already known.
    (row.delivery !== "failed" &&
      now < row.createdAt * 1000 + DELIVERY_GRACE_MS)
  )
    return undefined;
  if (tooOldToRetry(row)) return TOO_OLD_TO_RETRY;
  // Past its deadline, Retry sends a new copy; say so.
  if (row.delivery === "failed")
    return row.deliveryError === EXPIRED_ERROR ? EXPIRED_ERROR : NOT_SENT;
  return row.deliveryError
    ? `Delivery not yet confirmed. ${row.deliveryError}`
    : "Delivery not yet confirmed.";
}

export const NOT_SENT = "Not sent.";
export const TOO_OLD_TO_RETRY =
  "This message is too old to retry. If it’s not in the conversation, send it again as a new message.";
/** This device refused to resend a message the relay would refuse as too
 * old and could not find, so every later Retry is refused the same way. The
 * relay's own timestamp refusal is left retryable: it also covers a message
 * signed by a clock running ahead, which the relay accepts later. */
export function tooOldToRetry(
  row: Pick<ChannelMessage, "delivery" | "deliveryError">,
) {
  if (row.delivery !== "failed" && row.delivery !== "unknown") return false;
  return row.deliveryError?.includes(OLD_EVENT_NOT_FOUND) ?? false;
}
