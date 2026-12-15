import { expect, it, vi } from "vitest";
import type { ChannelSummary } from "./contracts";
import {
  createGroupMentions,
  GROUP_DIRECTORY_FRESH_MS,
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

function checked(
  listed: readonly ChannelSummary[],
  fresh: readonly ChannelSummary[] | Error,
) {
  const directory = createGroupMentions(async () => listed);
  const findGroups = vi.fn(async () => {
    if (fresh instanceof Error) throw fresh;
    return fresh;
  });
  return (chips: readonly { id: string; handle: string }[]) =>
    verifyGroupMentions(chips, { findGroups, directory });
}

it("checks chosen groups with an exact read and returns their current members", async () => {
  const verify = checked(
    [group("a", "design")],
    [group("a", "design", { members: ["x", "y"] })],
  );
  await expect(
    verify([
      { id: "a", handle: "design" },
      { id: "a", handle: "design" },
    ]),
  ).resolves.toEqual([{ id: "a", members: ["x", "y"] }]);
});

it("refuses a group whose read fails, that is no longer mentionable, changed handle, or shares its handle", async () => {
  const chip = [{ id: "a", handle: "design" }];
  await expect(
    checked([group("a", "design")], new Error("offline"))(chip),
  ).rejects.toThrow("Couldn't check the groups you mentioned.");
  await expect(
    checked(
      [group("a", "design")],
      [(({ mentionable: _off, ...rest }) => rest)(group("a", "design"))],
    )(chip),
  ).rejects.toThrow("@design is no longer a group you can mention.");
  await expect(
    checked([group("a", "design")], [group("a", "crit")])(chip),
  ).rejects.toThrow("@design is no longer a group you can mention.");
  await expect(
    checked(
      [group("a", "design"), group("b", "design")],
      [group("a", "design")],
    )(chip),
  ).rejects.toThrow("@design no longer names just one group.");
});
