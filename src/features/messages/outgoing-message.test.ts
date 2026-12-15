import { describe, expect, it, vi } from "vitest";
import type { SendGate } from "../conversation/contracts";
import type { RelaySession } from "../relay/session";
import { heldBySendGate, type OutgoingMessage } from "./outgoing-message";

const ann = "a".repeat(64);
const bob = "b".repeat(64);
const cat = "c".repeat(64);
const session = {} as RelaySession;
const message: OutgoingMessage = {
  channelId: "channel",
  text: "Hi Ann and Bob",
  recipients: [ann, bob],
  references: [],
  attachments: [],
  picks: {},
};

const gates = (...holds: SendGate["hold"][]) => {
  const entries = holds.map((hold, index) => ({
    id: `gate${index}`,
    key: `test/gate${index}`,
    pluginId: "test",
    revision: "1",
    hold,
  }));
  return { snapshot: () => entries, subscribe: () => () => {} };
};

describe("heldBySendGate", () => {
  it("chains rewrites in key order, each gate seeing the one before's result", () => {
    const second = vi.fn<SendGate["hold"]>((seen) => ({
      rewrite: { text: `${seen.text}!`, references: [cat] },
    }));
    const answer = heldBySendGate(
      gates(
        () => ({ rewrite: { text: "Hi Ann and @Bob", references: [bob] } }),
        second,
      ),
      message,
      session,
    );
    expect(second.mock.calls[0]?.[0]).toMatchObject({
      text: "Hi Ann and @Bob",
      recipients: [ann],
      references: [bob],
    });
    expect(Object.isFrozen(second.mock.calls[0]?.[0])).toBe(true);
    // The later references replace the earlier ones, and recipients only shrink.
    expect(answer).toEqual({
      rewrite: {
        text: "Hi Ann and @Bob!",
        references: [cat],
        recipients: [ann],
      },
    });
  });

  it("lets a later gate keep or refuse a rewritten message", () => {
    const rewrite = () => ({
      rewrite: { text: "Hi Ann and @Bob", references: [bob] },
    });
    const keep = vi.fn<SendGate["hold"]>(() => true);
    const picked = {
      ...message,
      picks: { [ann]: { effort: "high" }, [bob]: { effort: "low" } },
    };
    expect(heldBySendGate(gates(rewrite, keep), picked, session)).toBe(true);
    // The kept copy stays publishable: no pick for the agent it quieted.
    expect(keep.mock.calls[0]?.[0]).toMatchObject({
      text: "Hi Ann and @Bob",
      recipients: [ann],
      picks: { [ann]: { effort: "high" } },
    });
    expect(keep.mock.calls[0]?.[0].picks).not.toHaveProperty(bob);
    expect(
      heldBySendGate(
        gates(rewrite, () => ({ refuse: "No." })),
        message,
        session,
      ),
    ).toEqual({ refuse: "No." });
  });

  it("refuses at once on a malformed rewrite, even after a good one", () => {
    const later = vi.fn<SendGate["hold"]>(() => false);
    expect(
      heldBySendGate(
        gates(
          () => ({ rewrite: { text: "Hi", references: [] } }),
          () => ({ rewrite: { text: "Hi", references: ["nope"] } }),
          later,
        ),
        message,
        session,
      ),
    ).toEqual({ refuse: "test/gate1: returned an invalid rewrite." });
    expect(later).not.toHaveBeenCalled();
  });

  it("answers false when no gate decides or rewrites", () => {
    expect(
      heldBySendGate(
        gates(() => false),
        message,
        session,
      ),
    ).toBe(false);
  });
});
