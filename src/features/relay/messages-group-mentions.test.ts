import { expect, it, vi } from "vitest";
import { signGroupMentions } from "./group-mentions";
import { createMessages } from "./messages";
import type { Outbox } from "./outbox";

const viewer = "1".repeat(64);
const person = "2".repeat(64);
const root = "f".repeat(64);
const design = "33333333-3333-4333-8333-333333333333";
const key = (n: number) => n.toString(16).padStart(64, "a");

function setup(mentionable = true) {
  const send = vi.fn(
    (_template: { tags: string[][]; groups?: readonly unknown[] }) => "id",
  );
  const outbox = { supports: () => true, send } as unknown as Outbox;
  const messages = createMessages(
    outbox,
    viewer,
    () => undefined,
    () => [],
    () => {},
    () => true,
    undefined,
    undefined,
    undefined,
    undefined,
    () => [],
    () => [],
    undefined,
    undefined,
    undefined,
    mentionable,
  );
  const tags = () => send.mock.calls.at(-1)?.[0].tags ?? [];
  const groups = () => send.mock.calls.at(-1)?.[0].groups;
  return { messages, tags, groups, send };
}

it.each(["send", "reply"] as const)(
  "sends one g tag for a signed group, with its chip for the outbox, and no p tags for its members, %s",
  (verb) => {
    const { messages, tags, groups } = setup();
    signGroupMentions(
      [{ id: design, handle: "design", members: [key(1), key(2)] }],
      () =>
        verb === "send"
          ? messages.send("c", "@design take a look", [person])
          : messages.reply("c", root, "@design take a look", [person]),
    );
    expect(tags().filter(([name]) => name === "g")).toEqual([["g", design]]);
    expect(tags().filter(([name]) => name === "p")).toEqual([["p", person]]);
    expect(groups()).toEqual([{ id: design, handle: "design" }]);
  },
);

it("sends no g tag for a handle in the text that no chip chose", () => {
  const { messages, tags } = setup();
  messages.send("c", "@design take a look");
  expect(tags().some(([name]) => name === "g")).toBe(false);
});

it("counts everyone in the signed groups toward the 32 people a message may notify", () => {
  // 31 members plus the mentioned person, who is also a member: 31 people.
  const members = Array.from({ length: 31 }, (_, n) => key(n));
  const fits = setup();
  signGroupMentions([{ id: design, handle: "design", members }], () =>
    fits.messages.send("c", "@design", [members[0] as string]),
  );
  expect(fits.send).toHaveBeenCalledOnce();
  const over = setup();
  expect(() =>
    signGroupMentions(
      [{ id: design, handle: "design", members: [...members, key(99)] }],
      () => over.messages.send("c", "@design", [person]),
    ),
  ).toThrow(/at most 32 people/);
  expect(over.send).not.toHaveBeenCalled();
});

it("refuses a group mention where the relay doesn't support them", () => {
  const { messages, send } = setup(false);
  expect(() =>
    signGroupMentions(
      [{ id: design, handle: "design", members: [key(1)] }],
      () => messages.send("c", "@design"),
    ),
  ).toThrow("This relay doesn't support group mentions.");
  expect(send).not.toHaveBeenCalled();
});
