import { expect, it } from "vitest";
import { DiscoveryState } from "./discovery";
import type { RelayEvent } from "./events";
import { keypair, signed } from "./testing";

const systemChannel = (
  relay: ReturnType<typeof keypair>,
  id: string,
  member: string,
): [RelayEvent, RelayEvent] => [
  signed(relay, {
    kind: 39000,
    content: "",
    tags: [
      ["d", id],
      ["name", "For You records"],
      ["private"],
      ["hidden"],
      ["t", "system"],
      ["t", "for-you"],
    ],
  }),
  signed(relay, {
    kind: 39002,
    content: "",
    tags: [
      ["d", id],
      ["t", "system"],
      ["p", member],
    ],
  }),
];

it("reads a system channel by id but never lists it", () => {
  const viewer = keypair(),
    relay = keypair();
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  for (const event of systemChannel(relay, "records", viewer.pubkey))
    state.accept(event);
  expect(state.get("records")).toMatchObject({
    id: "records",
    channelType: "system",
    labels: ["for-you"],
  });
  expect(state.channels()).toEqual([]);
});

it("loses a system channel when a complete read omits it", () => {
  const viewer = keypair(),
    relay = keypair();
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  const [metadata, members] = systemChannel(relay, "records", viewer.pubkey);
  state.accept(metadata);
  state.accept(members);
  // A NIP-CL pass reads system rosters into the complete set, so their
  // absence from it proves loss, as for any other channel.
  state.retain(new Set(), new Map([["records", members]]));
  expect(state.get("records")).toBeUndefined();
});

it("reads an open group by id but never lists it, even for its members", () => {
  const viewer = keypair(),
    relay = keypair();
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  state.accept(
    signed(relay, {
      kind: 39000,
      content: "",
      tags: [
        ["d", "design"],
        ["name", "Design"],
        ["public"],
        ["restricted"],
        ["admin_adds"],
        ["t", "group"],
      ],
    }),
  );
  state.accept(
    signed(relay, {
      kind: 39002,
      content: "",
      tags: [
        ["d", "design"],
        ["t", "group"],
        ["p", viewer.pubkey],
      ],
    }),
  );
  expect(state.get("design")).toMatchObject({
    id: "design",
    name: "Design",
    channelType: "group",
    members: [viewer.pubkey],
  });
  expect(state.channels()).toEqual([]);
});

it("leaves groups out of the startup roster that older builds restore", () => {
  const viewer = keypair(),
    relay = keypair();
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  const channel = (id: string, type: string, label?: string) => {
    // Labels follow the type, so the first `t` is the type.
    const types = [["t", type], ...(label ? [["t", label]] : [])];
    return [
      signed(relay, {
        kind: 39000,
        content: "",
        tags: [["d", id], ["name", id], ["public"], ...types],
      }),
      signed(relay, {
        kind: 39002,
        content: "",
        tags: [["d", id], ...types, ["p", viewer.pubkey]],
      }),
    ];
  };
  // A group whose roster arrived before its metadata is a group too.
  const [, earlyRoster] = channel("early", "group");
  // A stream labeled `group` before the label was reserved stays a stream.
  const [, labeledRoster] = channel("labeled-early", "stream", "group");
  for (const event of [
    ...channel("design", "group"),
    ...channel("general", "stream"),
    earlyRoster,
    ...channel("labeled", "stream", "group"),
    labeledRoster,
  ] as RelayEvent[])
    state.accept(event);
  // One row per channel, and none for a group, whether saved in full or
  // as a change.
  const saved = state.savedChannels();
  expect([...saved.keys()]).toEqual(["general", "labeled", "labeled-early"]);
  expect([...state.savedChannels(["design", "early"]).keys()]).toEqual([]);
  // A build from before groups lists every restored channel it can read
  // except system ones, and types a group as nothing, so what's readable
  // here would be listed there.
  const restored = new DiscoveryState(viewer.pubkey, relay.pubkey);
  for (const row of saved.values())
    for (const event of row.events) restored.accept(event, true);
  expect(restored.readable().map((channel) => channel.id)).toEqual([
    "general",
    "labeled",
    "labeled-early",
  ]);
});
