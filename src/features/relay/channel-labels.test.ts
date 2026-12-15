import { expect, it } from "vitest";
import { channelIdentity } from "./channel-labels";
import { keypair, metadata } from "./testing";

it("reads a mentionable group's marker as no label, and keeps the label elsewhere", () => {
  const relay = keypair();
  const read = (type: string) =>
    channelIdentity(
      metadata(relay, "id", "name", 1, [
        ["t", type],
        ["t", "mentionable"],
        ["t", "eng"],
      ]),
    ).labels;
  expect(read("group")).toEqual(["eng"]);
  expect(read("stream")).toEqual(["mentionable", "eng"]);
});
