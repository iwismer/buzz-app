import { describe, expect, it } from "vitest";
import type { EventTemplate } from "nostr-tools";
import type { SendGate } from "../conversation/contracts";
import { createMessages } from "../relay/messages";
import type { Outbox } from "../relay/outbox";
import type { RelaySession } from "../relay/session";
import {
  heldBySendGate,
  publishOutgoing,
  type OutgoingMessage,
} from "./outgoing-message";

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

/** A session that builds messages for real; `sent` is what its outbox took. */
function publishingSession() {
  const sent: EventTemplate[] = [];
  const outbox = {
    supports: () => true,
    send: (template: EventTemplate) => {
      sent.push(template);
      return "id";
    },
  } as unknown as Outbox;
  const messages = createMessages(
    outbox,
    "d".repeat(64),
    () => undefined,
    () => [],
    () => {},
  );
  return { session: { messages } as unknown as RelaySession, sent };
}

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
    let seen: OutgoingMessage | undefined;
    const second: SendGate["hold"] = (message) => {
      seen = message;
      return { rewrite: { text: `${message.text}!`, references: [cat] } };
    };
    const answer = heldBySendGate(
      gates(
        () => ({ rewrite: { text: "Hi Ann and @Bob", references: [bob] } }),
        second,
      ),
      message,
      session,
    );
    // The next gate is handed the rewritten message, frozen.
    expect(seen).toMatchObject({
      text: "Hi Ann and @Bob",
      recipients: [ann],
      references: [bob],
    });
    expect(Object.isFrozen(seen)).toBe(true);
    // The later references replace the earlier ones, and recipients only shrink.
    expect(answer).toEqual({
      rewrite: {
        text: "Hi Ann and @Bob!",
        references: [cat],
        recipients: [ann],
      },
    });
  });

  it("lets a later gate keep or refuse a rewritten message, and a kept copy publishes as rewritten", async () => {
    const rewrite = () => ({
      rewrite: { text: "Hi Ann and @Bob", references: [bob] },
    });
    let kept: OutgoingMessage | undefined;
    const keep: SendGate["hold"] = (message) => {
      kept = message;
      return true;
    };
    const picked = {
      ...message,
      picks: { [ann]: { effort: "high" }, [bob]: { effort: "low" } },
    };
    // The answer says who the kept copy still addresses.
    expect(heldBySendGate(gates(rewrite, keep), picked, session)).toEqual({
      kept: [ann],
    });
    // The kept copy publishes as the rewrite: Bob is named, not notified, and
    // only Ann keeps a pick.
    const { session: publishing, sent } = publishingSession();
    await publishOutgoing(publishing, kept as OutgoingMessage);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.content).toBe("Hi Ann and @Bob");
    expect(sent[0]?.tags.filter(([name]) => name !== "h")).toEqual([
      ["p", ann],
      ["mention", bob],
      ["effort", ann, "high"],
    ]);
    expect(
      heldBySendGate(
        gates(rewrite, () => ({ refuse: "No." })),
        message,
        session,
      ),
    ).toEqual({ refuse: "No." });
  });

  it("refuses at once on a malformed rewrite, even after a good one", () => {
    // A later gate that keeps would decide, had it been asked.
    const later: SendGate["hold"] = () => true;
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
