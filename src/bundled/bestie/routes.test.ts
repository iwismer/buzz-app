import { expect, it } from "vitest";
import {
  bestieBaseTarget,
  bestieRoute,
  bestieMessageRoute,
  bestieMessageTarget,
  bestieThreadTarget,
  bestieDetailRoute,
  bestieDetailTarget,
  bestieInlineRoute,
  bestieInlineTarget,
} from "./routes";

const page = {
  version: 1,
  kind: "page",
  pluginId: "buzz.bestie",
  pageId: "bestie",
} as const;
const route = {
  channelId: "11111111-1111-4111-8111-111111111111",
  messageId: "a".repeat(64),
  threadRootId: "b".repeat(64),
};

it("round-trips an exact Bestie thread route", () => {
  const target = bestieThreadTarget(page, route);
  expect(bestieRoute(target.route?.params)).toEqual(route);
  expect(bestieBaseTarget(target)).toEqual(page);
});

it.each([
  undefined,
  {},
  { messageId: route.messageId },
  { messageId: route.messageId, threadRootId: route.threadRootId },
  { ...route, channelId: "" },
  { ...route, channelId: "../another-channel" },
  { ...route, channelId: "a".repeat(257) },
  { ...route, extra: true },
  { ...route, messageId: "not-an-event" },
  { ...route, threadRootId: "A".repeat(64) },
])("rejects an invalid Bestie thread route", (value) => {
  expect(bestieRoute(value)).toBeUndefined();
});

it("round-trips an exact Bestie message route, distinct from a thread's", () => {
  const { channelId, messageId } = route;
  const target = bestieMessageTarget(page, { channelId, messageId });
  expect(bestieMessageRoute(target.route?.params)).toEqual({
    channelId,
    messageId,
  });
  expect(bestieRoute(target.route?.params)).toBeUndefined();
  expect(
    bestieMessageRoute(bestieThreadTarget(page, route).route?.params),
  ).toBeUndefined();
  for (const invalid of [
    undefined,
    {},
    { channelId },
    { channelId: "../other", messageId },
    { channelId, messageId: "A".repeat(64) },
    { channelId, messageId, extra: true },
  ])
    expect(bestieMessageRoute(invalid)).toBeUndefined();
});

it("round-trips a panel address without accepting malformed detail routes", () => {
  const detail = {
    channelId: route.channelId,
    detail: `profile://${"a".repeat(64)}`,
    rootId: route.threadRootId,
  };
  const target = bestieDetailTarget(page, detail);
  expect(bestieDetailRoute(target.route?.params)).toEqual(detail);
  expect(bestieBaseTarget(target)).toEqual(page);
  expect(bestieRoute(target.route?.params)).toBeUndefined();
  for (const invalid of [
    undefined,
    {},
    { ...detail, channelId: "../other" },
    { ...detail, detail: "" },
    { ...detail, detail: "x".repeat(8193) },
    { ...detail, rootId: "invalid" },
    { ...detail, extra: true },
  ]) {
    expect(bestieDetailRoute(invalid)).toBeUndefined();
  }
});

it("round-trips an inline thread address that no other route reads", () => {
  const inline = { channelId: route.channelId, inline: route.threadRootId };
  const target = bestieInlineTarget(page, inline);
  expect(bestieInlineRoute(target.route?.params)).toEqual(inline);
  expect(bestieBaseTarget(target)).toEqual(page);
  expect(bestieRoute(target.route?.params)).toBeUndefined();
  expect(bestieDetailRoute(target.route?.params)).toBeUndefined();
  // A reply the address named stays with it.
  const atReply = { ...inline, inlineMessage: route.messageId };
  expect(
    bestieInlineRoute(bestieInlineTarget(page, atReply).route?.params),
  ).toEqual(atReply);
  for (const invalid of [
    undefined,
    { channelId: route.channelId },
    { ...inline, channelId: "../other" },
    { ...inline, inline: "invalid" },
    { ...inline, inlineMessage: "invalid" },
    { ...inline, extra: true },
  ]) {
    expect(bestieInlineRoute(invalid)).toBeUndefined();
  }
});
