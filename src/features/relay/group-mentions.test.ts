import { expect, it, vi } from "vitest";
import type { ChannelSummary } from "./contracts";
import {
  createGroupMentions,
  groupMentionsIn,
  unambiguousGroups,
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

it("finds handles that stand alone in prose, not in code, words or addresses", () => {
  const groups = unambiguousGroups([group("a", "design"), group("b", "ops")]);
  const named = (text: string) =>
    groupMentionsIn(text, groups).map(({ id }) => id);
  expect(named("@design please look, cc @OPS.")).toEqual(["a", "b"]);
  expect(named("@designers and @design-team")).toEqual([]);
  expect(named("mail me@design or see a/@design")).toEqual([]);
  expect(named("`@design` and\n```\n@ops\n```")).toEqual([]);
});

it("reads the directory once on demand, keeps it after a failed refresh, and resolves from it", async () => {
  const find = vi
    .fn()
    .mockResolvedValueOnce([group("a", "design")])
    .mockRejectedValueOnce(new Error("offline"));
  const mentions = createGroupMentions(find);
  expect(mentions.resolve("@design")).toEqual([]);
  await mentions.ensure();
  await mentions.ensure();
  expect(find).toHaveBeenCalledOnce();
  expect(mentions.resolve("@design").map(({ id }) => id)).toEqual(["a"]);
  await mentions.ensure(true);
  expect(mentions.snapshot().status).toBe("error");
  expect(mentions.resolve("@design").map(({ id }) => id)).toEqual(["a"]);
  mentions.dispose();
});

it("is unavailable and resolves nothing without the relay's support", async () => {
  const mentions = createGroupMentions(undefined);
  expect(mentions.available).toBe(false);
  await mentions.ensure();
  expect(mentions.resolve("@design")).toEqual([]);
});
