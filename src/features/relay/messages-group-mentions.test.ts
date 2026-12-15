import { expect, it, vi } from "vitest";
import { groupMentionsIn, unambiguousGroups } from "./group-mentions";
import { createMessages } from "./messages";
import type { Outbox } from "./outbox";

const viewer = "1".repeat(64);
const person = "2".repeat(64);
const root = "f".repeat(64);
const design = "33333333-3333-4333-8333-333333333333";
const key = (n: number) => n.toString(16).padStart(64, "a");

function setup(members: readonly string[]) {
  const send = vi.fn((_template: { tags: string[][] }) => "id");
  const outbox = { supports: () => true, send } as unknown as Outbox;
  const groups = unambiguousGroups([
    {
      id: design,
      name: "Design",
      handle: "design",
      mentionable: true,
      channelType: "group",
      members,
    },
  ]);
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
    (content) => groupMentionsIn(content, groups),
  );
  const tags = () => send.mock.calls.at(-1)?.[0].tags ?? [];
  return { messages, tags, send };
}

it.each(["send", "reply"] as const)(
  "sends one g tag for a mentioned group and no p tags for its members, %s",
  (verb) => {
    const { messages, tags } = setup([key(1), key(2)]);
    if (verb === "send") messages.send("c", "@design take a look", [person]);
    else messages.reply("c", root, "@design take a look", [person]);
    expect(tags().filter(([name]) => name === "g")).toEqual([["g", design]]);
    expect(tags().filter(([name]) => name === "p")).toEqual([["p", person]]);
  },
);

it("counts everyone in the mentioned groups toward the 32 people a message may notify", () => {
  // 31 members plus the mentioned person, who is also a member: 31 people.
  const members = Array.from({ length: 31 }, (_, n) => key(n));
  const fits = setup(members);
  fits.messages.send("c", "@design", [members[0] as string]);
  expect(fits.send).toHaveBeenCalledOnce();
  // One more person makes 32 + 1.
  const over = setup([...members, key(99)]);
  expect(() => over.messages.send("c", "@design", [person])).toThrow(
    /at most 32 people/,
  );
  expect(over.send).not.toHaveBeenCalled();
});

it("sends no g tag for text that only looks like a handle", () => {
  const { messages, tags } = setup([key(1)]);
  messages.send("c", "`@design` and @designers");
  expect(tags().some(([name]) => name === "g")).toBe(false);
});
