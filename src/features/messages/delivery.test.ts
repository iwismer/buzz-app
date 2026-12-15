import { expect, it } from "vitest";
import { OLD_EVENT_NOT_FOUND } from "../relay/outbox";
import { READ_STATE_TIMESTAMP_REFUSAL } from "../relay/read-state-host";
import { EXPIRED_ERROR } from "../relay/send-queue";
import { deliveryFeedback, tooOldToRetry } from "./delivery";

it("keeps unconfirmed optimistic messages quiet for ten seconds", () => {
  for (const delivery of ["sending", "accepted", "unknown"] as const) {
    expect(
      deliveryFeedback({ delivery, createdAt: 100 }, 109999),
    ).toBeUndefined();
    expect(deliveryFeedback({ delivery, createdAt: 100 }, 110000)).toBeTruthy();
  }
});
it("shows a failed send at once, inside the grace", () => {
  expect(
    deliveryFeedback({ delivery: "failed", createdAt: 100 }, 100_000),
  ).toBe("Not sent.");
});
it("says Retry sends a new copy when a send expired before any attempt", () => {
  expect(
    deliveryFeedback(
      { delivery: "failed", deliveryError: EXPIRED_ERROR, createdAt: 100 },
      100_000,
    ),
  ).toBe(EXPIRED_ERROR);
});
it("never adds success labels to confirmed or remote messages", () => {
  expect(
    deliveryFeedback({ delivery: "seen", createdAt: 100 }, 999999),
  ).toBeUndefined();
  expect(deliveryFeedback({ createdAt: 100 }, 999999)).toBeUndefined();
});
it("distinguishes rejection from delayed confirmation", () => {
  expect(deliveryFeedback({ delivery: "failed", createdAt: 100 }, 110000)).toBe(
    "Not sent.",
  );
  expect(
    deliveryFeedback({ delivery: "accepted", createdAt: 100 }, 110000),
  ).toBe("Delivery not yet confirmed.");
});

it("calls only this device's not-found refusal too old to retry", () => {
  const unknown = { delivery: "unknown" as const };
  expect(
    tooOldToRetry({
      ...unknown,
      deliveryError: `Retry blocked: ${OLD_EVENT_NOT_FOUND}`,
    }),
  ).toBe(true);
  // The relay refuses a clock running ahead the same way, and accepts the
  // same event later, so its refusal never removes Retry.
  expect(
    tooOldToRetry({
      ...unknown,
      deliveryError: `Retry blocked: ${READ_STATE_TIMESTAMP_REFUSAL}`,
    }),
  ).toBe(false);
});
