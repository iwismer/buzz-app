import { expect, it } from "vitest";
import {
  groupMentionTarget,
  profileMentionParts,
  renderedProfileMentionParts,
} from "./profile-mentions";
import { profileTarget } from "../profiles/target";
import type { ChannelMessage, Profile } from "../relay/contracts";
const alice = "a".repeat(64),
  mic = "b".repeat(64),
  other = "c".repeat(64);
const profiles = new Map([
  [alice, { name: "Mic Smith" }],
  [mic, { name: "Mic" }],
  [other, { name: "Other" }],
]);
const row: ChannelMessage = {
  id: "row",
  channelId: "channel",
  authorId: alice,
  content: "",
  createdAt: 1,
  mentions: [alice, mic],
  participants: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
};
const parts = (content: string, patch: Partial<ChannelMessage> = {}) =>
  profileMentionParts({ ...row, content, ...patch }, profiles);
it("binds only tagged exact names, longest first, and preserves every byte", () => {
  const content = "@Mic Smith, (@Mic)! @Other @Missing @Microscopic";
  const result = parts(content);
  expect(result.filter((part) => part.target)).toEqual([
    { text: "@Mic Smith", target: profileTarget(alice) },
    { text: "@Mic", target: profileTarget(mic) },
  ]);
  expect(result.map((part) => part.text).join("")).toBe(content);
});
it.each([
  "`https://example.test @Mic`",
  "`` a ` @Mic ``",
  "```ts\n@Mic\n```",
  "~~~\n@Mic\n~~~",
  "`unfinished @Mic",
  "email@Mic",
  "https://example.test/@Mic",
  "[label @Mic](https://example.test)",
  "![alt @Mic](https://example.test)",
  "[@Mic][reference]",
  "\\@Mic",
  "@Mic_foo",
  "@Micé",
])("leaves code/link/non-token context literal: %s", (content) => {
  expect(parts(content)).toEqual([{ text: content }]);
});
it.each([
  // Each `[` of a run starts a label that ends at the same `]`.
  ["a link after a run of [", `${"[".repeat(1_000)}@Mic](u) @Mic`, 1],
  ["a run of [ with no link", `${"[".repeat(1_000)}@Mic @Mic`, 2],
  ["a reference link after a run of ![", `${"![".repeat(500)}@Mic][r] @Mic`, 1],
  ["a reference after a run of [", `[a]${"[".repeat(1_000)}@Mic]`, 0],
  ["a second link", "[a](u) [@Mic](v) @Mic", 1],
  ["destinations with no )", `${"[a](".repeat(1_000)}@Mic`, 1],
  ["a destination after a run of [a](", `${"[a](".repeat(1_000)}@Mic)`, 0],
  ["a destination on the next line", "[a]\n(@Mic)", 1],
  ["a destination across a line", "[a](\n@Mic)", 1],
  ["a reference on the next line", "[a]\n[@Mic]", 1],
  ["a reference across a line", "[a][\n@Mic]", 1],
])("binds names after link openers: %s", (_, content, bound) => {
  const result = parts(content);
  expect(result.filter((part) => part.target)).toHaveLength(bound);
  expect(result.map((part) => part.text).join("")).toBe(content);
});
it("recognizes prose after a closed code span even when the span contained HTTPS", () => {
  expect(
    parts("`https://example.test @Mic` then @Mic").filter((p) => p.target),
  ).toEqual([{ text: "@Mic", target: profileTarget(mic) }]);
});
it("ambiguous longer labels cannot become shorter clickable prefixes", () => {
  const result = profileMentionParts(
    { ...row, content: "@Mic Smith and @Mic", mentions: [alice, mic, other] },
    new Map([
      [alice, { name: "Mic Smith" }],
      [mic, { name: "Mic" }],
      [other, { name: "Mic Smith" }],
    ]),
  );
  expect(result).toEqual([
    { text: "@Mic Smith and " },
    { text: "@Mic", target: profileTarget(mic) },
  ]);
});
it("does not bind replacement text to original notification recipients", () => {
  expect(parts("@Mic", { edited: true })).toEqual([{ text: "@Mic" }]);
  expect(parts("@Mic", { mentions: [] })).toEqual([{ text: "@Mic" }]);
  expect(profileMentionParts({ ...row, content: "@Mic" }, undefined)).toEqual([
    { text: "@Mic" },
  ]);
});

it("does not bind the short-name prefix of a legacy full-key-qualified namesake", () => {
  const content = `@Mic (${other})`;
  expect(parts(content, { mentions: [mic, other] })).toEqual([
    { text: content },
  ]);
});

it.each([
  "    @Mic",
  "\t@Mic",
  "   \t@Mic",
  "intro\n    @Mic\n\t@Mic",
  '```js\nconst marker = "```";\n@Mic\n```',
  "````\n```\n@Mic\n````",
  "```\n``` not a closer\n@Mic\n```",
  "```\n    ```\n@Mic\n```",
  "```\n@Mic",
])("keeps indented and entire fenced code literal: %s", (content) => {
  expect(parts(content)).toEqual([{ text: content }]);
});
it.each([
  "    @Mic\n\n@Mic",
  '```js\nconst marker = "```";\n@Mic\n```\n@Mic',
  "  ~~~txt\n@Mic\n   ~~~~  \n@Mic",
  "```\r\n@Mic\r\n```\r\n@Mic",
])(
  "recognizes prose after block code, never the code inside: %s",
  (content) => {
    const result = parts(content);
    expect(result).toEqual([
      { text: content.slice(0, -4) },
      { text: "@Mic", target: profileTarget(mic) },
    ]);
    expect(result.map((part) => part.text).join("")).toBe(content);
  },
);

it("binds signed references without making them notification recipients", () => {
  const reference = { mentions: [], mentionReferences: [mic] };
  expect(parts("@Mic", reference)).toEqual([
    { text: "@Mic", target: profileTarget(mic) },
  ]);
  expect(parts("@Mic", { ...reference, edited: true })).toEqual([
    { text: "@Mic" },
  ]);
});
it("binds a verified person's prose written under either name preference", () => {
  const reader = "d".repeat(64);
  const verified = {
    displayName: "reader",
    username: "reader",
    fullName: "Reader Full",
  } as NonNullable<Profile["verified"]>;
  const content = "@reader and @Reader Full";
  for (const name of ["reader", "Reader Full"]) {
    const result = profileMentionParts(
      { ...row, content, mentions: [reader] },
      new Map([[reader, { name, username: "reader", verified }]]),
    );
    expect(result.filter((part) => part.target)).toEqual([
      { text: "@reader", target: profileTarget(reader) },
      { text: "@Reader Full", target: profileTarget(reader) },
    ]);
  }
});
it("does not bind by an unverified kind-0 handle", () => {
  const sam = "e".repeat(64);
  const handle = "f".repeat(64);
  const result = profileMentionParts(
    { ...row, content: "hi @sam", mentions: [sam, handle] },
    new Map([
      [sam, { name: "Sam Lee", username: "sam" }],
      [handle, { name: "sam" }],
    ]),
  );
  expect(result.filter((part) => part.target)).toEqual([
    { text: "@sam", target: profileTarget(handle) },
  ]);
});

it("binds a full-key-qualified namesake span to the key it names, ignoring case", () => {
  const twin = "d".repeat(64);
  const twins = new Map([
    [mic, { name: "Mic" }],
    [twin, { name: "Mic" }],
  ]);
  const content = `@MIC (${mic}) and @mic (${twin.toUpperCase()}), not @Mic`;
  const result = profileMentionParts(
    { ...row, content, mentions: [mic, twin] },
    twins,
  );
  expect(result.filter((part) => part.target)).toEqual([
    { text: `@MIC (${mic})`, target: profileTarget(mic) },
    { text: `@mic (${twin.toUpperCase()})`, target: profileTarget(twin) },
  ]);
  expect(result.map((part) => part.text).join("")).toBe(content);
});
it("keeps a qualified span literal when its key is unsigned, lacks the name or the span crosses a seam", () => {
  const twin = "d".repeat(64);
  const twins = new Map([
    [mic, { name: "Mic" }],
    [twin, { name: "Mic" }],
    [other, { name: "Other" }],
  ]);
  const literal = (content: string, patch: Partial<ChannelMessage> = {}) =>
    expect(
      profileMentionParts(
        { ...row, content, mentions: [mic, twin, other], ...patch },
        twins,
      ),
    ).toEqual([{ text: content }]);
  literal(`@Mic (${"e".repeat(64)})`);
  literal(`@Mic (${other})`);
  literal(`@Mic (${twin})`, { mentions: [mic, other] });
  const content = `@Mic (${twin})`;
  literal(content, { attachmentSeams: [content.indexOf("(") + 3] });
});
it("uses normalized Markdown offsets and suppresses bindings across stale seams", () => {
  const content = "[Link]\\(https://example.org\\) @Mic";
  const normalized = renderedProfileMentionParts({ ...row, content }, profiles);
  expect(normalized.filter((part) => part.target)).toEqual([
    { text: "@Mic", target: profileTarget(mic) },
  ]);
  expect(
    renderedProfileMentionParts(
      { ...row, content, attachmentSeams: [1] },
      profiles,
    ).some((part) => part.target),
  ).toBe(false);
});
it("does not freeze bindings when Markdown falls back to plain text", () => {
  const content = "> ".repeat(20000) + "@Mic";
  expect(renderedProfileMentionParts({ ...row, content }, profiles)).toEqual([
    { text: content },
  ]);
});

it("binds a verified handle to its holder over a tagged namesake, in any case", () => {
  const handleHolder = new Map<string, Profile>([
    [
      alice,
      {
        name: "Alice Canonical",
        verified: {
          displayName: "Alice Canonical",
          username: "asmith",
          status: "checked",
        },
      } as Profile,
    ],
    [mic, { name: "asmith" }],
    [other, { name: "asmith jones" }],
  ]);
  const bound = (content: string, patch: Partial<ChannelMessage> = {}) =>
    profileMentionParts(
      { ...row, content, mentions: [alice, mic, other], ...patch },
      handleHolder,
    ).filter((part) => part.target);
  expect(bound("@asmith and @ASmith, with @asmith jones")).toEqual([
    { text: "@asmith", target: profileTarget(alice) },
    { text: "@ASmith", target: profileTarget(alice) },
    { text: "@asmith", target: profileTarget(alice) },
  ]);
  // A longer name someone gave themselves never captures a verified handle
  // it starts with, in any case: send resolves it the same way.
  for (const mentions of [
    [alice, mic, other],
    [alice, other],
  ])
    for (const content of ["@ASmith jones", "@asmith Jones", "@asmith jones"])
      expect(bound(content, { mentions })).toEqual([
        { text: content.slice(0, 7), target: profileTarget(alice) },
      ]);
  // A longer name the relay verified still outranks the handle.
  const verifiedLonger = new Map(handleHolder).set(other, {
    name: "asmith jones",
    verified: {
      displayName: "asmith jones",
      username: "ajones",
      status: "checked",
    },
  } as Profile);
  expect(
    profileMentionParts(
      { ...row, content: "@asmith jones", mentions: [alice, other] },
      verifiedLonger,
    ).filter((part) => part.target),
  ).toEqual([{ text: "@asmith jones", target: profileTarget(other) }]);
  // Past the handle, a longer unverified name never binds, even beside a
  // longer verified one it extends.
  const captor = new Map(verifiedLonger)
    .set(other, {
      name: "Asmith Jones",
      verified: {
        displayName: "Asmith Jones",
        username: "ajones",
        status: "checked",
      },
    } as Profile)
    .set(mic, { name: "asmith jones please" });
  const captured = (content: string) =>
    profileMentionParts(
      { ...row, content, mentions: [alice, other, mic] },
      captor,
    ).filter((part) => part.target);
  expect(captured("@Asmith Jones please")).toEqual([
    { text: "@Asmith Jones", target: profileTarget(other) },
  ]);
  expect(captured("@asmith jones please")).toEqual([]);
  // A namesake in another case shares the lowercased verified name, but only
  // the verified name's own holders bind, in its own case.
  const kai = new Map<string, Profile>([
    [
      alice,
      {
        name: "Kai",
        verified: { displayName: "Kai", username: "kai", status: "checked" },
      } as Profile,
    ],
    [
      other,
      {
        name: "Kai Rivers",
        verified: {
          displayName: "Kai Rivers",
          username: "krivers",
          status: "checked",
        },
      } as Profile,
    ],
    [mic, { name: "kai rivers" }],
  ]);
  const kaiBound = (content: string, captor = "kai rivers") =>
    profileMentionParts(
      { ...row, content, mentions: [alice, other, mic] },
      new Map(kai).set(mic, { name: captor } as Profile),
    ).filter((part) => part.target);
  expect(kaiBound("@Kai Rivers please")).toEqual([
    { text: "@Kai Rivers", target: profileTarget(other) },
  ]);
  expect(kaiBound("@kai rivers please")).toEqual([]);
  expect(kaiBound("@Kai Rivers please", "Kai Rivers please")).toEqual([
    { text: "@Kai Rivers", target: profileTarget(other) },
  ]);
  // A hyphen continues a username, so a longer handle-like word binds no one,
  // even when the handle's holder is the only person tagged.
  expect(bound("@asmith-jones")).toEqual([]);
  expect(bound("@asmith-jones", { mentions: [alice] })).toEqual([]);
  // So does a period followed by more of the word, but not one ending a sentence.
  expect(bound("@asmith.jones", { mentions: [alice] })).toEqual([]);
  expect(bound("Ask @asmith.", { mentions: [alice] })).toEqual([
    { text: "@asmith", target: profileTarget(alice) },
  ]);
  // An exact hyphenated handle still binds its holder; a longer word does not.
  const hyphenated = new Map<string, Profile>([
    [
      alice,
      {
        name: "Alice Canonical",
        verified: {
          displayName: "Alice Canonical",
          username: "asmith-jones",
          status: "checked",
        },
      } as Profile,
    ],
  ]);
  const alone = (content: string) =>
    profileMentionParts(
      { ...row, content, mentions: [alice] },
      hyphenated,
    ).filter((part) => part.target);
  expect(alone("@asmith-jones, hi")).toEqual([
    { text: "@asmith-jones", target: profileTarget(alice) },
  ]);
  expect(alone("@asmith-jones-extra")).toEqual([]);
  // A cached verification may be stale, so it gives the handle no lead.
  expect(
    profileMentionParts(
      { ...row, content: "@asmith", mentions: [alice, mic] },
      new Map([
        ...handleHolder,
        [
          alice,
          {
            name: "Alice Canonical",
            verified: {
              displayName: "Alice Canonical",
              username: "asmith",
              status: "cached",
            },
          } as Profile,
        ],
      ]),
    ).filter((part) => part.target),
  ).toEqual([]);
  expect(
    bound("@asmith", {
      mentionLabels: [
        { id: alice, names: ["Alice Canonical", "asmith"], handle: "asmith" },
        { id: mic, names: ["asmith"] },
      ],
    }),
  ).toEqual([{ text: "@asmith", target: profileTarget(alice) }]);
});

it("leaves a handle two tagged people share unbound, whichever is tagged first", () => {
  const shared = (name: string) =>
    ({
      name,
      verified: { displayName: name, username: "shared", status: "checked" },
    }) as Profile;
  const sharing = new Map<string, Profile>([
    [alice, shared("Carol")],
    [mic, shared("Dave")],
  ]);
  const labels = [
    { id: alice, names: ["Carol", "shared"], handle: "shared" },
    { id: mic, names: ["Dave", "shared"], handle: "shared" },
  ];
  for (const mentions of [
    [alice, mic],
    [mic, alice],
  ]) {
    const content = `@shared and @Shared, then @shared (${mic})`;
    const expected = [
      { text: `@shared and @Shared, then ` },
      { text: `@shared (${mic})`, target: profileTarget(mic) },
    ];
    expect(profileMentionParts({ ...row, content, mentions }, sharing)).toEqual(
      expected,
    );
    expect(
      profileMentionParts(
        { ...row, content, mentions, mentionLabels: labels },
        undefined,
      ),
    ).toEqual(expected);
  }
});

it("lets frozen labels' verified names outrank a handle without profiles", () => {
  const parts = (labels: NonNullable<ChannelMessage["mentionLabels"]>) =>
    profileMentionParts(
      {
        ...row,
        content: "@Kai Rivers please",
        mentions: [alice, mic],
        mentionLabels: labels,
      },
      undefined,
    ).filter((part) => part.target);
  const kai = { id: alice, names: ["kai"], handle: "kai", verified: ["kai"] };
  // A preview carries the checked names; a forwarded copy, the bound ones.
  for (const rivers of [
    { id: mic, names: ["Kai Rivers"], verified: ["Kai Rivers"] },
    { id: mic, names: ["Kai Rivers"] },
  ])
    expect(parts([kai, rivers])).toEqual([
      { text: "@Kai Rivers", target: profileTarget(mic) },
    ]);
  // A preview's unverified longer name still loses to the handle.
  expect(
    parts([kai, { id: mic, names: ["Kai Rivers"], verified: [] }]),
  ).toEqual([{ text: "@Kai", target: profileTarget(alice) }]);
});

it("binds frozen labels by their own names, not a live renamed profile", () => {
  const labels = [
    { id: alice, names: ["kai"], handle: "kai" },
    { id: mic, names: ["Kai Rivers"] },
  ];
  const live = (displayName: string) =>
    new Map<string, Profile>([
      [
        alice,
        {
          name: displayName,
          verified: { displayName, username: "kai", status: "checked" },
        } as Profile,
      ],
    ]);
  const parts = (content: string, name: string) =>
    profileMentionParts(
      { ...row, content, mentions: [alice, mic], mentionLabels: labels },
      live(name),
    ).filter((part) => part.target);
  expect(parts("@Kai Rivers Jr", "Kai Rivers Jr")).toEqual([
    { text: "@Kai Rivers", target: profileTarget(mic) },
  ]);
  expect(parts("@Kai Rivers", "Kai Rivers")).toEqual([
    { text: "@Kai Rivers", target: profileTarget(mic) },
  ]);
});

it("binds a mentioned group's handle to the group, and leaves other handles text", () => {
  const group = "33333333-3333-4333-8333-333333333333";
  const groupHandles = new Map([[group, "design"]]);
  const bound = profileMentionParts(
    {
      ...row,
      mentions: [],
      content: "@design and @designers, @design-system, cc @ops",
      groupHandles,
    },
    profiles,
  );
  expect(bound).toEqual([
    { text: "@design", target: groupMentionTarget(group) },
    { text: " and @designers, @design-system, cc @ops" },
  ]);
  // Without the reader knowing the group, its handle stays text.
  expect(
    profileMentionParts({ ...row, mentions: [], content: "@design" }, profiles),
  ).toEqual([{ text: "@design" }]);
});
