import { expect, it } from "vitest";
import { quietRefusal } from "./quiet-mentions";

const ada = { pubkey: "a".repeat(64), name: "Ada" },
  bea = { pubkey: "b".repeat(64), name: "Bea" };

it.each([
  [
    "a one-to-one DM's other member",
    [ada],
    { partner: ada.pubkey },
    "Quiet mention: “Ada” gets every message in this DM anyway.",
  ],
  [
    "an agent the Solo toolbar sends to",
    [ada],
    { toolbar: [ada.pubkey] },
    "Quiet mention: “Ada” is selected for this message in the agent picker, so they'd be notified anyway. Deselect them to name them quietly.",
  ],
  [
    "two toolbar agents",
    [ada, bea],
    { toolbar: [ada.pubkey, bea.pubkey] },
    "Quiet mention: “Ada”, “Bea” are selected for this message in the agent picker, so they'd be notified anyway. Deselect them to name them quietly.",
  ],
  [
    "more than 32 people",
    Array.from({ length: 33 }, (_, i) => ({
      pubkey: i.toString(16).padStart(64, "0"),
      name: `P${i}`,
    })),
    {},
    "Quiet mention: at most 32 people per message.",
  ],
  [
    "someone no one notifies anyway",
    [ada, bea],
    { partner: "c".repeat(64) },
    undefined,
  ],
])(
  "decides whether a quiet name can go to %s",
  (_, quiet, context, refusal) => {
    expect(quietRefusal(quiet, context)).toBe(refusal);
  },
);
