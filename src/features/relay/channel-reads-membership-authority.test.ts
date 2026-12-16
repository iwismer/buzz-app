import { expect, it, vi } from "vitest";
import { createMemberAdministration } from "../channel-members/administration";
import { createChannelDetails } from "./channel-details";
import {
  ChannelLifecycleUnconfirmed,
  createChannelLifecycle,
} from "./channel-lifecycle";
import type { ReadFilter, RelayEvent } from "./events";
import { matchesEvent } from "./projection";
import { createRelaySession } from "./session";
import { flush, keypair, metadata, signed } from "./testing";

const viewer = keypair(),
  relay = keypair(),
  authority = keypair();
const id = "44444444-4444-4444-8444-444444444444";

/** A NIP-MA channel: relay metadata and admins, the authority's roster. */
const events: RelayEvent[] = [
  signed(relay, {
    kind: 39000,
    content: "",
    tags: [
      ["d", id],
      ["t", "stream"],
      ["name", "decided"],
      ["private"],
      ["membership_authority", authority.pubkey],
    ],
  }),
  signed(relay, {
    kind: 39001,
    content: "",
    tags: [
      ["d", id],
      ["p", authority.pubkey, "owner"],
      ["p", viewer.pubkey, "admin"],
    ],
  }),
  signed(authority, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_100,
    tags: [
      ["d", id],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["valid_until", "1700003700"],
      ["p", authority.pubkey, "", "owner"],
      ["p", viewer.pubkey, "", "admin"],
    ],
  }),
];
/** A relay that serves what each filter's `authors` names, as relays do. */
const reader = {
  async read(filters: readonly ReadFilter[]) {
    return events.filter((event) =>
      filters.some(
        (filter) =>
          filter.kinds?.includes(event.kind) &&
          (!filter.authors || filter.authors.includes(event.pubkey)) &&
          (!filter["#p"] ||
            event.tags.some(
              ([name, value]) =>
                name === "p" && filter["#p"]?.includes(value ?? ""),
            )),
      ),
    );
  },
};
const writer = {
  sign: async () => {
    throw new Error("unused");
  },
  publish: async () => {},
};
const common = {
  reader,
  viewer: viewer.pubkey,
  relayAuthor: relay.pubkey,
  rosterSigner: async (channel: string) =>
    channel === id ? authority.pubkey : relay.pubkey,
  canAccess: () => true,
  acceptDiscovery: () => {},
};

it("reads channel actions, details and roles from the authority's roster", async () => {
  const lifecycle = createChannelLifecycle({
    ...common,
    writer,
    removed: () => {},
  }).capability;
  await expect(lifecycle.load(id)).resolves.toMatchObject({
    channelId: id,
    canLeave: true,
  });

  const details = createChannelDetails({ ...common, writer }).capability;
  await expect(details.load(id)).resolves.toBeDefined();

  const admin = createMemberAdministration({ ...common }).capability;
  await admin.refresh(id);
  expect(admin.snapshot(id)).toMatchObject({
    status: "ready",
    authority: {
      roles: { [authority.pubkey]: "owner", [viewer.pubkey]: "admin" },
    },
  });
});

it("joins nothing when the authority's roster already lists the viewer", async () => {
  const sign = vi.fn(async () => {
    throw new Error("nothing to send");
  });
  const lifecycle = createChannelLifecycle({
    ...common,
    writer: { sign, publish: async () => {} },
    removed: () => {},
  }).capability;
  await expect(lifecycle.run("join", id)).resolves.toBeUndefined();
  expect(sign).not.toHaveBeenCalled();
});

it("confirms a leave only from the authority's roster", async () => {
  const removed = vi.fn();
  const lifecycle = createChannelLifecycle({
    ...common,
    writer: {
      sign: async (template) => signed(viewer, template),
      // The relay took the leave but the authority has not dropped the viewer.
      publish: async () => {},
    },
    removed,
  }).capability;
  await expect(lifecycle.run("leave", id)).rejects.toBeInstanceOf(
    ChannelLifecycleUnconfirmed,
  );
  expect(removed).not.toHaveBeenCalled();
});

it("joins when the next authority's list doesn't list the viewer, though the old authority's handoff still does", async () => {
  const next = keypair();
  const open = (key: ReturnType<typeof keypair>, created_at: number) =>
    metadata(relay, id, "open", created_at, [
      ["public"],
      ["t", "stream"],
      ["membership_authority", key.pubkey],
    ]);
  const roster = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    withViewer: boolean,
    extra: readonly string[][] = [],
  ) =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ["d", id],
        ["t", "stream"],
        ["P", authority.pubkey],
        ["p", authority.pubkey, "", "owner"],
        ...(withViewer ? [["p", viewer.pubkey, "", "member"]] : []),
        ...extra,
      ],
    });
  let events: RelayEvent[] = [
    open(authority, 1_700_000_050),
    roster(authority, 1_700_000_100, true),
  ];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gated = false;
  const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
    signed(viewer, template),
  );
  const publish = vi.fn(async () => {});
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    channelLifecycle: { sign, publish },
    query: async (filters) => {
      // The background follow of the old authority's handoff.
      if (
        gated &&
        filters.some(
          (filter) =>
            filter.kinds?.includes(39002) &&
            !filter["#p"] &&
            filter.consistency !== "strong",
        )
      )
        await gate;
      return filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      );
    },
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The authority removed the viewer unseen (a viewer-scoped scan omits the
    // channel), and handed off; the metadata says so before any list does.
    events = [
      open(next, 1_700_000_300),
      roster(authority, 1_700_000_150, false),
      roster(next, 1_700_000_400, false),
    ];
    channels.refreshList?.();
    await vi.waitFor(() => expect(channels.list().channels).toEqual([]));
    gated = true;
    await channels.resolve?.([id], { consistency: "strong" });
    expect(channels.membership?.(id)?.status).toBe("transition");
    // Now the handoff is served, and it still names the viewer.
    events = [
      ...events.slice(0, 1),
      roster(authority, 1_700_000_200, true, [
        ["membership_authority", next.pubkey],
      ]),
      events[2] as RelayEvent,
    ];
    const joining = owner.session.channelLifecycle?.run("join", id).then(
      () => "resolved",
      () => "rejected",
    );
    for (let tick = 0; tick < 10; tick++) await flush();
    release();
    // Following the handoff can cancel the action it was waiting on; what
    // it must never do is finish having found the viewer listed by the old
    // authority's handoff, and send nothing.
    const outcome = await joining;
    if (outcome === "resolved") expect(sign).toHaveBeenCalled();
    // The next authority's list is the roster: it doesn't list the viewer,
    // so a retry has a join to send.
    owner.session.channelLifecycle?.run("join", id).catch(() => {});
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    expect(sign).toHaveBeenCalled();
  } finally {
    owner.dispose();
  }
});

// A response is applied before anything is decided from it, and what is decided
// reads what discovery took. A roster it refused (the wrong community, say) is
// unconfirmed, never a "yes" that suppresses a join or grants a permission.
const COMMUNITY = "55555555-5555-4555-8555-555555555555";
const OTHER_COMMUNITY = "66666666-6666-4666-8666-666666666666";
const channelMetadata = (extra: readonly string[][] = []) =>
  metadata(relay, id, "open", 1_700_000_050, [
    ["public"],
    ["t", "stream"],
    ["membership_authority", authority.pubkey],
    ["community", COMMUNITY],
    ...extra,
  ]);
const communityRoster = (
  created_at: number,
  community: string,
  members: readonly [string, string][],
) =>
  signed(authority, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", id],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["community", community],
      ["p", authority.pubkey, "", "owner"],
      ...members.map(([key, role]) => ["p", key, "", role]),
    ],
  });

it("joins when the only list naming the viewer is one discovery refused", async () => {
  let served: RelayEvent[] = [channelMetadata()];
  const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
    signed(viewer, template),
  );
  const publish = vi.fn(async () => {});
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    channelLifecycle: { sign, publish },
    query: async (filters) =>
      filters.flatMap((filter) =>
        served
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  try {
    await owner.session.channels.resolve?.([id]);
    // The authority's list names the viewer, for another community: discovery
    // refuses it, so "already a member" is unconfirmed.
    served = [
      channelMetadata(),
      communityRoster(1_700_000_100, OTHER_COMMUNITY, [
        [viewer.pubkey, "member"],
      ]),
    ];
    owner.session.channelLifecycle?.run("join", id).catch(() => {});
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
  } finally {
    owner.dispose();
  }
});

it("won't load a channel's permissions from a list discovery refused", async () => {
  let rejected = false;
  const mine: [string, string][] = [[viewer.pubkey, "admin"]];
  const served = () => [
    channelMetadata(),
    signed(relay, {
      kind: 39001,
      content: "",
      tags: [
        ["d", id],
        ["p", authority.pubkey, "owner"],
        ["p", viewer.pubkey, "admin"],
      ],
    }),
    rejected
      ? communityRoster(1_700_000_200, OTHER_COMMUNITY, mine)
      : communityRoster(1_700_000_100, COMMUNITY, mine),
  ];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        served()
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    await expect(owner.session.channelDetails?.load(id)).resolves.toBeDefined();
    rejected = true;
    await expect(owner.session.channelDetails?.load(id)).rejects.toThrow(
      /changing/,
    );
  } finally {
    owner.dispose();
  }
});

// A leave's readback asks the signer it knew, for lists naming the viewer. If
// an owner upgrades the channel to another key meanwhile, the old signer's
// list no longer names the viewer and the new one's does: an empty answer from
// the outgoing signer is not the viewer's removal.
// `upgrade`: an owner moves the channel to another key, whose list names the
// viewer, after the relay applied the leave. `teach`: the session learns of it
// while the readback is in flight; otherwise it never sees it.
async function leave(upgrade: boolean, teach: boolean) {
  const next = keypair();
  const owned = (created_at: number, named?: string) =>
    metadata(relay, id, "stream", created_at, [
      ["private"],
      ["t", "stream"],
      ...(named ? [["membership_authority", named]] : []),
    ]);
  const members = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    withViewer: boolean,
    extra: readonly string[][] = [],
  ) =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ["d", id],
        ["t", "stream"],
        ["P", authority.pubkey],
        ["p", authority.pubkey, "", "owner"],
        ...(withViewer ? [["p", viewer.pubkey, "", "admin"]] : []),
        ...extra,
      ],
    });
  const roles = signed(relay, {
    kind: 39001,
    content: "",
    tags: [
      ["d", id],
      ["p", authority.pubkey, "owner"],
      ["p", viewer.pubkey, "admin"],
    ],
  });
  let served: RelayEvent[] = [
    owned(1_700_000_050),
    roles,
    members(relay, 1_700_000_100, true),
  ];
  let readback = "idle" as "idle" | "armed" | "done";
  const publish = vi.fn(async () => {
    // The relay applies the leave; an owner may then upgrade the channel, and
    // the new authority's list names the viewer.
    served = upgrade
      ? [
          owned(1_700_000_300, next.pubkey),
          roles,
          members(relay, 1_700_000_250, false),
          members(next, 1_700_000_400, true),
        ]
      : [owned(1_700_000_050), roles, members(relay, 1_700_000_250, false)];
    readback = "armed";
  });
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    channelLifecycle: {
      sign: async (template) => signed(viewer, template),
      publish,
    },
    query: async (filters) => {
      const leaving = filters.some(
        (filter) =>
          filter.kinds?.includes(39002) &&
          filter["#p"] &&
          filter.consistency === "strong",
      );
      const answer = filters.flatMap((filter) =>
        served
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      );
      if (leaving && readback === "armed") {
        readback = "done";
        // The session learns of the upgrade while this read is in flight.
        if (teach)
          await owner.session.channels.resolve?.([id], {
            consistency: "strong",
          });
      }
      return answer;
    },
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    const outcome = await owner.session.channelLifecycle?.run("leave", id).then(
      () => "left" as const,
      (error: unknown) => error,
    );
    return { outcome, channels };
  } finally {
    owner.dispose();
  }
}

it("completes an ordinary leave from the writer's current roster", async () => {
  const { outcome, channels } = await leave(false, false);
  expect(outcome).toBe("left");
  expect(channels.list().channels).toEqual([]);
}, 20_000);

it("keeps a channel after a leave when the channel moved to another authority during the readback", async () => {
  const { outcome, channels } = await leave(true, true);
  expect(outcome).toBeInstanceOf(ChannelLifecycleUnconfirmed);
  expect(channels.get?.(id)).toBeDefined();
}, 20_000);

it("keeps a channel after a leave when an upgrade restored the viewer that the session never saw", async () => {
  const { outcome, channels } = await leave(true, false);
  expect(outcome).toBeInstanceOf(ChannelLifecycleUnconfirmed);
  expect(channels.get?.(id)).toBeDefined();
}, 20_000);
