import { expect, it, vi } from "vitest";
import type { ChannelSummary, GroupMentionReads } from "./contracts";
import type { RelayEvent } from "./events";
import {
  createGroupMentions,
  GROUP_DIRECTORY_FRESH_MS,
  GroupMentionError,
  unambiguousGroups,
  verifyGroupMentions,
} from "./group-mentions";

const group = (
  id: string,
  handle: string | undefined,
  extra: Partial<ChannelSummary> = {},
): ChannelSummary => ({
  id,
  name: `Group ${id}`,
  members: [`${id}-member`],
  channelType: "group",
  mentionable: true,
  ...(handle ? { handle } : {}),
  ...extra,
});

it("leaves out a handle two mentionable groups share, and groups that aren't mentionable", () => {
  const found = unambiguousGroups([
    group("a", "design"),
    group("b", "ops"),
    group("c", "OPS"),
    (({ mentionable: _off, ...rest }) => rest)(group("d", "eng")),
    group("e", undefined),
  ]);
  expect(found.map(({ id }) => id)).toEqual(["a"]);
});

it("reads the directory on demand, again once a read is stale, and keeps it after a failed refresh", async () => {
  let time = 0;
  const find = vi
    .fn()
    .mockResolvedValueOnce([group("a", "design")])
    .mockResolvedValueOnce([group("a", "design"), group("b", "ops")])
    .mockRejectedValueOnce(new Error("offline"));
  const mentions = createGroupMentions(find, () => time);
  await mentions.ensure();
  time = GROUP_DIRECTORY_FRESH_MS - 1;
  await mentions.ensure();
  expect(find).toHaveBeenCalledOnce();
  time = GROUP_DIRECTORY_FRESH_MS;
  await mentions.ensure();
  expect(mentions.snapshot().groups.map(({ id }) => id)).toEqual(["a", "b"]);
  await mentions.ensure(true);
  expect(mentions.snapshot().status).toBe("error");
  expect(mentions.snapshot().groups.map(({ id }) => id)).toEqual(["a", "b"]);
  mentions.dispose();
});

it("is unavailable without the relay's support", async () => {
  const mentions = createGroupMentions(undefined);
  expect(mentions.available).toBe(false);
  await mentions.ensure();
  expect(mentions.snapshot().groups).toEqual([]);
});

const relay = "r".repeat(64);
/** Relay-signed group metadata: mentionable with `handle` unless `off`. */
const metadata = (
  id: string,
  handle: string,
  { at = 1, eventId = `m-${id}-${handle}`, off = false } = {},
) =>
  ({
    id: eventId,
    kind: 39000,
    pubkey: relay,
    created_at: at,
    content: "",
    sig: "",
    tags: [
      ["d", id],
      ["t", "group"],
      ["handle", handle],
      ...(off ? [] : [["mentionable"], ["t", "mentionable"]]),
    ],
  }) as unknown as RelayEvent;
const roster = (id: string, members: readonly string[]) =>
  ({
    id: `r-${id}`,
    kind: 39002,
    pubkey: relay,
    created_at: 1,
    content: "",
    sig: "",
    tags: [["d", id], ...members.map((key) => ["p", key])],
  }) as unknown as RelayEvent;
const member = (n: number) => n.toString(16).padStart(64, "a");

function checked(found: GroupMentionReads | Error) {
  const read = vi.fn(async () => {
    if (found instanceof Error) throw found;
    return found;
  });
  return (chips: readonly { id: string; handle: string }[]) =>
    verifyGroupMentions(chips, { read });
}

it("checks chosen groups with an exact read and returns their current members", async () => {
  const verify = checked({
    metadata: [metadata("a", "design")],
    rosters: [roster("a", [member(1), member(2)])],
  });
  await expect(
    verify([
      { id: "a", handle: "design" },
      { id: "a", handle: "design" },
    ]),
  ).resolves.toEqual([
    { id: "a", handle: "design", members: [member(1), member(2)] },
  ]);
});

it("refuses a group whose read fails or finds no metadata or roster, that is no longer mentionable, changed handle, or shares its handle", async () => {
  const chip = [{ id: "a", handle: "design" }];
  const members = [roster("a", [member(1)])];
  const cases: [GroupMentionReads | Error, string][] = [
    [new Error("offline"), "Couldn't check the groups you mentioned."],
    [
      { metadata: [metadata("a", "design")], rosters: [] },
      "Couldn't check the groups you mentioned.",
    ],
    [
      { metadata: [], rosters: members },
      "@design is no longer a group you can mention",
    ],
    [
      { metadata: [metadata("a", "design", { off: true })], rosters: members },
      "@design is no longer a group you can mention",
    ],
    [
      { metadata: [metadata("a", "crit")], rosters: members },
      "@design is no longer a group you can mention",
    ],
    // Renamed in the same second: the later event by the replaceable tie
    // break (lower id) is the current one.
    [
      {
        metadata: [
          metadata("a", "design", { eventId: "b" }),
          metadata("a", "crit", { eventId: "a" }),
        ],
        rosters: members,
      },
      "@design is no longer a group you can mention",
    ],
    [
      {
        metadata: [metadata("a", "design"), metadata("b", "design")],
        rosters: members,
      },
      "@design now names more than one group",
    ],
  ];
  for (const [found, refusal] of cases)
    await expect(checked(found)(chip)).rejects.toThrow(refusal);
});

it("names every group that is no longer mentionable or now shares its handle, and no group for any other refusal", async () => {
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error: unknown) => error as GroupMentionError,
    );
  const stale = await refusal(
    checked({
      metadata: [metadata("a", "design", { off: true }), metadata("c", "ux")],
      rosters: [roster("c", [member(1)])],
    })([
      { id: "c", handle: "ux" },
      { id: "a", handle: "design" },
      { id: "b", handle: "crit" },
    ]),
  );
  expect(stale).toBeInstanceOf(GroupMentionError);
  expect(stale?.stale).toEqual([
    { id: "a", handle: "design" },
    { id: "b", handle: "crit" },
  ]);
  const shared = await refusal(
    checked({
      metadata: [metadata("a", "design"), metadata("b", "design")],
      rosters: [roster("a", [member(1)])],
    })([{ id: "a", handle: "design" }]),
  );
  expect(shared?.stale).toEqual([
    { id: "a", handle: "design", reason: "shared" },
  ]);
  // Both kinds at once: one refusal names them all.
  const mixed = await refusal(
    checked({
      metadata: [
        metadata("a", "design"),
        metadata("b", "design"),
        metadata("c", "ux", { off: true }),
      ],
      rosters: [roster("a", [member(1)])],
    })([
      { id: "a", handle: "design" },
      { id: "c", handle: "ux" },
    ]),
  );
  expect(mixed?.stale).toEqual([
    { id: "c", handle: "ux" },
    { id: "a", handle: "design", reason: "shared" },
  ]);
  const unread = await refusal(
    checked(new Error("offline"))([{ id: "a", handle: "design" }]),
  );
  expect(unread?.stale).toEqual([]);
});
