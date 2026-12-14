// Agent attention on the relay ("Agent Attention configuration on the relay"):
// each Interest, watch or timer is one NIP-AR artifact of type
// `buzz.agent-attention` in the agent's attention channel, the NIP-AP config
// channel its owner creates for it. This module holds the record codec and
// checks, one writer revision, and the kept-current set. The agents service
// finds the channel, decides which agents use it and keeps the device record
// as their mirror.
import {
  OBJECT_LIMIT,
  type AttentionObject,
  type AttentionValue,
} from "./attention";
import {
  ATTENTION_SCHEMA_V2,
  calendar,
  CONTENT_BYTES,
  recordProblem,
  settleRecords,
  unstorable,
} from "./attention-records";
import {
  ARTIFACT_KIND,
  deliver,
  readHead,
  type Refusal,
  refusal,
  type SnapshotRead,
} from "./agent-config-artifacts";
import { unconfirmedAgentEvent } from "./native";
import { AttentionError, canonical } from "./attention-objects";
import { setAttention, type AgentRecord, type SkippedObject } from "./store";
import type { ConfigChannel } from "./config-channels";
import type { RelayEvent } from "../relay/events";
import type { RelayWriter } from "../relay/transport";
import type {
  ArtifactSyncSnapshot,
  ArtifactSyncView,
} from "../relay/artifact-sync";

export const ATTENTION_TYPE = "buzz.agent-attention";
export const ATTENTION_SCHEMA = "agent-attention/v1";
export { ATTENTION_SCHEMA_V2 };
/** Heads of the type a writer lets the channel hold, valid or not: the
 * relay's sync limit counts every one. */
export const HEAD_LIMIT = 2 * OBJECT_LIMIT;

const encoder = new TextEncoder();
const tag = (event: Pick<RelayEvent, "tags">, name: string) => {
  const found = event.tags.filter((t) => t[0] === name);
  const [only] = found;
  return found.length === 1 && only?.length === 2 ? only[1] : undefined;
};

/** NIP-AR's standard `d`: UUIDv8 of the first 16 bytes of
 * SHA-256("nip-ar-artifact\0" + h + "\0" + type + "\0" + key). */
export async function attentionD(channel: string, slug: string) {
  const input = encoder.encode(
    `nip-ar-artifact\0${channel}\0${ATTENTION_TYPE}\0${slug}`,
  );
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x80;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...hash.slice(0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** One record's current revision, and its tags outside the envelope (client
 * tags and `root`), which an edit over it keeps (NIP-AR Client behavior). */
export type RelayHead = Readonly<{
  id: string;
  d: string;
  tags?: readonly (readonly string[])[];
}>;
/** Tags each revision sets itself: NIP-AR's envelope, and the signer's own
 * NIP-OA `auth` and `ms`, which the relay checks against that signer. */
const ENVELOPE = new Set([
  "ar",
  "d",
  "h",
  "type",
  "title",
  "op",
  "prev",
  "auth",
  "ms",
]);
const annotations = (event: Pick<RelayEvent, "tags">) =>
  event.tags.filter(([name]) => name === undefined || !ENVELOPE.has(name));
const headOf = (event: Pick<RelayEvent, "id" | "tags">, d: string) => {
  const tags = annotations(event);
  return tags.length ? { id: event.id, d, tags } : { id: event.id, d };
};
/** One complete set of the channel's records, checked. */
export type AttentionSet = Readonly<{
  channel: string;
  attention: Readonly<Record<string, AttentionObject>>;
  skipped: Readonly<Record<string, SkippedObject>>;
  /** Each record's head, by its key in `attention` or `skipped`. */
  heads: Readonly<Record<string, RelayHead>>;
  /** Heads of the type, valid or not. */
  count: number;
}>;

export const emptySet = (channel: string): AttentionSet => ({
  channel,
  attention: {},
  skipped: {},
  heads: {},
  count: 0,
});

/** Throws when `value` can't be written as an `agent-attention/v1` record.
 * `existing` says whether the record it replaces is a calendar timer, which
 * this build can remove or change to an interval timer, but not save. */
const assertStorable = (
  slug: string,
  value: AttentionValue,
  existing = false,
) => {
  if (unstorable(value))
    throw new AttentionError(
      "invalid",
      `${slug}: This build can't save calendar timers in a community yet.${existing ? " Remove it, or change it from a newer build." : ""}`,
    );
};

/** The set that `events`, the channel's current heads, describe (Reading
 * attention, step 3): a record that fails its checks is skipped and reported, the others
 * apply. Over a count limit, each group applies its first records by slug. */
export async function attentionSet(
  channel: string,
  events: readonly RelayEvent[],
): Promise<AttentionSet> {
  const skipped: Record<string, SkippedObject> = {};
  const heads: Record<string, RelayHead> = {};
  const valid: AttentionObject[] = [];
  let count = 0;
  for (const event of events) {
    if (
      event.kind !== ARTIFACT_KIND ||
      tag(event, "type") !== ATTENTION_TYPE ||
      tag(event, "h") !== channel
    )
      continue;
    count++;
    const d = tag(event, "d");
    if (!d) continue;
    const modifiedAt = event.created_at;
    let body: unknown;
    try {
      body = JSON.parse(event.content);
    } catch {
      body = undefined;
    }
    const fields =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : undefined;
    const named = typeof fields?.slug === "string" ? fields.slug : undefined;
    // The slug is trusted only when `d` derives from it; a record that names
    // another slug is kept under its own `d`, so it can't hide that slug.
    const slug =
      named && (await attentionD(channel, named)) === d ? named : undefined;
    const problem =
      tag(event, "ar") !== "1"
        ? "Unsupported artifact envelope"
        : recordProblem(body, slug, event.content);
    const key = slug ?? `invalid/${d}`;
    if (key in heads) continue;
    heads[key] = headOf(event, d);
    if (problem !== undefined)
      skipped[key] = {
        slug: key,
        value: fields?.value ?? event.content,
        modifiedAt,
        problem,
      };
    else
      valid.push({
        slug: key,
        value: fields?.value as AttentionValue,
        modifiedAt,
      });
  }
  const settled = settleRecords(valid, skipped);
  return { channel, ...settled, heads, count };
}

const sameValue = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** `record` showing `set` (Reading attention). Each changed object goes through
 * `setAttention`, so the runtime state rules are a local edit's; an object
 * whose value is unchanged stays the same object, so work in flight for it
 * goes on. The objects' times are their revisions'. */
export function mirrored(
  record: AgentRecord,
  set: AttentionSet,
  now = Math.floor(Date.now() / 1000),
): AgentRecord {
  let next = record;
  for (const slug of Object.keys(record.attention))
    if (!set.attention[slug]) next = setAttention(next, slug, null, now);
  for (const [slug, object] of Object.entries(set.attention)) {
    const current = next.attention[slug];
    if (current && sameValue(current.value, object.value)) continue;
    next = setAttention(next, slug, object.value, now);
    next = {
      ...next,
      attention: { ...next.attention, [slug]: object },
    };
  }
  const skipped = record.skipped ?? {};
  const same =
    Object.keys(skipped).length === Object.keys(set.skipped).length &&
    Object.entries(set.skipped).every(([slug, object]) =>
      sameValue(skipped[slug], object),
    );
  return same ? next : { ...next, skipped: set.skipped };
}

export type AttentionEdit = Readonly<{
  slug: string;
  value: AttentionValue | null;
}>;

/** The objects an edit changes, from `before` to `after`, one revision each
 * (Writing attention, "Order"), in an order that never leaves a watch without its
 * Interest: removed watches, then Interests, then watches, then removed
 * Interests. A skipped record's removal counts. */
export function attentionChanges(
  before: AgentRecord,
  after: AgentRecord,
): readonly AttentionEdit[] {
  const changed = new Set<string>();
  for (const slug of new Set([
    ...Object.keys(before.attention),
    ...Object.keys(after.attention),
  ])) {
    const was = before.attention[slug];
    const now = after.attention[slug];
    if (!!was !== !!now || (was && now && !sameValue(was.value, now.value)))
      changed.add(slug);
  }
  for (const slug of Object.keys(before.skipped ?? {}))
    if (!after.skipped?.[slug] && !after.attention[slug]) changed.add(slug);
  const rank = ({ slug, value }: AttentionEdit) => {
    const interest = slug.startsWith("interest/");
    if (value === null) return interest ? 3 : 0;
    return interest ? 1 : 2;
  };
  return [...changed]
    .sort()
    .map((slug) => ({ slug, value: after.attention[slug]?.value ?? null }))
    .sort((a, b) => rank(a) - rank(b));
}

/** What a write did, by slug: the head it revised (undefined for a create)
 * and the head it published (undefined for a delete). */
export type Replaced = ReadonlyMap<
  string,
  Readonly<{ prior: string | undefined; head: string | undefined }>
>;
/** What this device's writes replaced, by slug, until a set shows them: the
 * heads they revised, the head the last one published, and when. */
export type Written = ReadonlyMap<
  string,
  Readonly<{
    heads: readonly (string | undefined)[];
    head: string | undefined;
    at: number;
  }>
>;

/** `written` with `replaced`, written `at`, added. */
export const addWritten = (
  written: Written | undefined,
  replaced: Replaced,
  at: number,
) => {
  const next = new Map(written);
  for (const [slug, { prior, head }] of replaced)
    next.set(slug, {
      heads: [...(next.get(slug)?.heads ?? []), prior],
      head,
      at,
    });
  return next;
};

/** Publishes `changes` over `set`, the writer's fresh read, one revision at a
 * time (Writing attention, steps 3 to 5). Stops at the first that fails; those before it
 * stay published. Returns the heads each replaced. */
export async function publishChanges(
  io: Readonly<{ send: RevisionSender; read: SnapshotRead }>,
  set: AttentionSet,
  changes: readonly AttentionEdit[],
  removed?: (slug: string, revision: string) => Promise<void>,
): Promise<Replaced> {
  const replaced = new Map<
    string,
    { prior: string | undefined; head: string | undefined }
  >();
  // Every change is checked first, so a refused one leaves none published.
  for (const { slug, value } of changes)
    if (value)
      assertStorable(slug, value, calendar(set.attention[slug]?.value));
  let current = set;
  for (const change of changes) {
    const prior = current.heads[change.slug];
    const head = await publishChange(
      io,
      current,
      change,
      removed && ((revision) => removed(change.slug, revision)),
    );
    replaced.set(change.slug, { prior: prior?.id, head: head?.id });
    const { [change.slug]: _, ...heads } = current.heads;
    current = {
      ...current,
      heads: head ? { ...heads, [change.slug]: head } : heads,
      // A deleted head is no longer live, so it no longer counts.
      count:
        current.count + (head && !prior ? 1 : 0) - (prior && !head ? 1 : 0),
    };
  }
  return replaced;
}

/** `set` with the objects of `record` this device wrote kept, while `set`
 * still holds a head those writes replaced: a set made before a write
 * landed must not undo it. Returns the slugs whose writes `set` shows. */
export function pendingSet(
  set: AttentionSet,
  record: AgentRecord,
  written: Written,
): Readonly<{ set: AttentionSet; settled: readonly string[] }> {
  const settled: string[] = [];
  let attention = set.attention;
  let skipped = set.skipped;
  for (const [slug, { heads }] of written) {
    if (!heads.includes(set.heads[slug]?.id)) {
      settled.push(slug);
      continue;
    }
    const { [slug]: _a, ...otherAttention } = attention;
    const { [slug]: _s, ...otherSkipped } = skipped;
    const object = record.attention[slug];
    const skip = record.skipped?.[slug];
    attention = object ? { ...otherAttention, [slug]: object } : otherAttention;
    skipped = skip ? { ...otherSkipped, [slug]: skip } : otherSkipped;
  }
  return { set: { ...set, attention, skipped }, settled };
}

/** The revision to sign: a complete snapshot, or a deletion. A snapshot
 * keeps `tags`, the annotations of the head it revises; a deletion keeps
 * only their `root` (NIP-AR Deletion). */
export function revision(input: {
  channel: string;
  d: string;
  slug: string;
  op: "create" | "update" | "restore" | "delete";
  prev?: string | undefined;
  value?: AttentionValue | undefined;
  tags?: readonly (readonly string[])[] | undefined;
}) {
  const { channel, d, slug, op, prev, value, tags = [] } = input;
  if ((op === "create") !== (prev === undefined))
    throw new Error("Only a create has no previous revision");
  if (op !== "delete" && value) assertStorable(slug, value);
  const content =
    op === "delete"
      ? ""
      : JSON.stringify({ schema: ATTENTION_SCHEMA, slug, value });
  if (encoder.encode(content).length > CONTENT_BYTES)
    throw new AttentionError("invalid", `${slug} is too large to store`);
  return {
    kind: ARTIFACT_KIND,
    content,
    tags: [
      ["ar", "1"],
      ["d", d],
      ["h", channel],
      ["type", ATTENTION_TYPE],
      ...(op === "delete" ? [] : [["title", slug]]),
      ["op", op],
      ...(prev ? [["prev", prev]] : []),
      ...tags
        .filter(([name]) => op !== "delete" || name === "root")
        .map((tag) => [...tag]),
    ],
  };
}
export type Revision = ReturnType<typeof revision>;

/** One send's answer: a send whose answer was lost is `uncertain`, with the
 * id of what was signed when it is known. */
export type Sent =
  | Readonly<{ status: "accepted"; id: string }>
  | Readonly<{ status: "refused"; refusal: Refusal; message: string }>
  | Readonly<{ status: "uncertain"; id?: string; message: string }>;
/** Signs and sends one revision as the agent or its owner. Sending the same
 * `event` again may sign it again. */
export type RevisionSender = (event: Revision) => Promise<Sent>;

/** An owner's send through its session's artifact writer: a resend sends the
 * same signed event (Writing attention, step 4). */
export function ownerSender(
  writer: RelayWriter,
  signal: AbortSignal,
): RevisionSender {
  const signed = new WeakMap<Revision, RelayEvent>();
  return async (event) => {
    let sent = signed.get(event);
    if (!sent) {
      sent = await writer.sign(
        { ...event, created_at: Math.floor(Date.now() / 1000) },
        signal,
      );
      signed.set(event, sent);
    }
    const delivery = await deliver(writer, sent, signal);
    return delivery.status === "accepted"
      ? { status: "accepted", id: delivery.event.id }
      : delivery.status === "uncertain"
        ? {
            status: "uncertain",
            id: delivery.event.id,
            message: delivery.message,
          }
        : delivery;
  };
}

/** The agent's send through its custody, which signs each send anew. */
export function agentSender(
  publish: (event: Revision) => Promise<Pick<RelayEvent, "id">>,
): RevisionSender {
  return async (event) => {
    try {
      return { status: "accepted", id: (await publish(event)).id };
    } catch (error) {
      return agentDelivery(error, unconfirmedAgentEvent(error));
    }
  };
}

/** A relay answer the agent's signed post refused, as a typed refusal. */
export function agentDelivery(error: unknown, unconfirmed?: string): Sent {
  const message = error instanceof Error ? error.message : String(error);
  if (unconfirmed) return { status: "uncertain", id: unconfirmed, message };
  const reason = message.replace(
    /^The community refused the agent event: /,
    "",
  );
  const kind = refusal(reason);
  return kind === "unknown"
    ? { status: "uncertain", message }
    : { status: "refused", refusal: kind, message: reason };
}

/** Publishes the one change of an edit (Writing attention, steps 3 to 5) over `set`, the
 * writer's fresh read. Settles with the record's new head, or null once it
 * is deleted; throws a conflict when another writer changed it first. */
export async function publishChange(
  io: Readonly<{ send: RevisionSender; read: SnapshotRead }>,
  set: AttentionSet,
  change: Readonly<{ slug: string; value: AttentionValue | null }>,
  removed?: (revision: string) => Promise<void>,
): Promise<RelayHead | null> {
  const { slug, value } = change;
  // It can't check what a record it skipped holds, so only a removal may
  // replace one (Writing attention).
  if (value !== null && set.skipped[slug])
    throw new AttentionError(
      "invalid-operation",
      `${slug} is stored in a form this app cannot read; remove it first`,
    );
  const head = set.heads[slug];
  const d = head?.d ?? (await attentionD(set.channel, slug));
  const changed = () =>
    new AttentionError(
      "conflict",
      `${slug} changed since it was read; show it again`,
    );
  /** Sends once more when the first answer was lost, as long as the head
   * is still the one it revises; the head then tells what happened. */
  const send = async (event: Revision, prev: string | undefined) => {
    let sent = await io.send(event);
    for (
      let attempt = 0;
      sent.status === "uncertain" && attempt < 2;
      attempt++
    ) {
      const current = await readHead(io.read, set.channel, d).catch(() => null);
      // An unread head tells nothing: no conflict, and no second send.
      if (current === null) break;
      if (sent.id && current?.id === sent.id)
        return { status: "accepted" as const, id: sent.id };
      if (current?.id !== prev && !(prev === undefined && !current))
        throw changed();
      sent = await io.send(event);
    }
    if (sent.status === "accepted") return sent;
    if (sent.status === "uncertain")
      throw new Error(
        `${slug} may not have been saved; show it again. ${sent.message}`,
      );
    return sent;
  };
  if (value === null) {
    if (!head) return null;
    const sent = await send(
      revision({
        channel: set.channel,
        d,
        slug,
        op: "delete",
        prev: head.id,
        tags: head.tags,
      }),
      head.id,
    );
    if (sent.status === "accepted") {
      await removed?.(sent.id);
      return null;
    }
    if (sent.refusal === "conflict") throw changed();
    throw new Error(`${slug} was not removed: ${sent.message}`);
  }
  if (head) {
    const sent = await send(
      revision({
        channel: set.channel,
        d,
        slug,
        op: "update",
        prev: head.id,
        value,
        tags: head.tags,
      }),
      head.id,
    );
    if (sent.status === "accepted") return { ...head, id: sent.id };
    if (sent.refusal === "conflict") throw changed();
    throw new Error(`${slug} was not saved: ${sent.message}`);
  }
  // An added object: the ensure flow.
  if (set.count >= HEAD_LIMIT)
    throw new AttentionError(
      "invalid",
      `The attention channel already holds ${HEAD_LIMIT} records; remove some first`,
    );
  const created = await send(
    revision({ channel: set.channel, d, slug, op: "create", value }),
    undefined,
  );
  if (created.status === "accepted") return { id: created.id, d };
  if (created.refusal !== "conflict" && created.refusal !== "duplicate")
    throw new Error(`${slug} was not saved: ${created.message}`);
  const current = await readHead(io.read, set.channel, d);
  if (!current)
    throw new AttentionError(
      "invalid-operation",
      `${slug} was retired on the relay; choose another ID`,
    );
  if (tag(current, "op") === "delete") {
    const deleted = headOf(current, d);
    const restored = await send(
      revision({
        channel: set.channel,
        d,
        slug,
        op: "restore",
        prev: current.id,
        value,
        tags: deleted.tags,
      }),
      current.id,
    );
    if (restored.status === "accepted") return { ...deleted, id: restored.id };
    if (restored.refusal === "conflict") throw changed();
    throw new Error(`${slug} was not saved: ${restored.message}`);
  }
  const found = (await attentionSet(set.channel, [current])).attention[slug];
  if (found && sameValue(found.value, value)) return headOf(current, d);
  throw new AttentionError("conflict", `${slug} already exists; show it again`);
}

/** The sync filter for one attention channel (Writing attention, step 1). */
export const syncFilter = (channel: string) => ({
  artifact: "current" as const,
  kinds: [ARTIFACT_KIND] as const,
  "#h": [channel],
  "#type": [ATTENTION_TYPE],
});

/** One complete set from a new sync, then closed (Writing attention, step 1). Anything
 * but EOSE fails the read. */
export function readOnce(
  sync: (filter: unknown) => ArtifactSyncView,
  channel: string,
  timeoutMs = 15_000,
): Promise<AttentionSet> {
  return new Promise((resolve, reject) => {
    const view = sync(syncFilter(channel));
    let done = false;
    const finish = (result?: readonly RelayEvent[], error?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop();
      view.dispose();
      if (result) void attentionSet(channel, result).then(resolve, reject);
      else reject(new Error(`Attention could not be read: ${error}`));
    };
    const check = (snapshot: ArtifactSyncSnapshot) => {
      if (snapshot.status === "live") finish(snapshot.events);
      // A CLOSED before EOSE fails the read now, even one the view retries.
      else if (snapshot.status !== "loading" || snapshot.error)
        finish(undefined, snapshot.error ?? snapshot.status);
    };
    const timer = setTimeout(() => finish(undefined, "timed out"), timeoutMs);
    let stop = () => {};
    stop = view.subscribe(() => check(view.snapshot()));
    check(view.snapshot());
  });
}

/** One agent's attention on the relay while its community is live: its
 * channel, found from its owner, and the set its owner's session keeps
 * current (Reading attention, steps 1, 2 and 5, and Lost access). */
export type RelayAttention = Readonly<{
  /** The last complete set; undefined before the first, and while access
   * to the channel is checked again. */
  current(): AttentionSet | undefined;
  /** Why there is no set, or why the last one may be old. */
  problem(): string | undefined;
  /** Whether the agent has no attention channel it can use: the community
   * can't store attention, none was found, it is not a member, or the channel
   * can't be read. Nothing runs then. */
  lost(): boolean;
  /** A fresh complete set from a fresh find, for a writer. */
  read(): Promise<AttentionSet>;
  dispose(): void;
}>;

/** No usable attention channel, as a complete lookup showed. */
class LostChannel extends Error {
  /** The channel Find found without the agent in it, if it found one. */
  constructor(
    message: string,
    readonly channel?: string,
  ) {
    super(message);
  }
}

/** The longest wait before Find runs again after failures in a row. */
const RETRY_MAX_MS = 10 * 60_000;

export function relayAttention(input: {
  agent: string;
  /** NIP-AP Discovery of the agent's attention channel, from its owner:
   * undefined when a complete lookup found none. */
  find(signal: AbortSignal): Promise<ConfigChannel | undefined>;
  /** The relay advertises NIP-AR sync. */
  artifactSync: boolean;
  /** NIP-AR sync on the owner's session. */
  sync(filter: unknown): ArtifactSyncView;
  /** The channel's relay-signed metadata and roster as they change, and
   * that the session lost access to it. Returns the stop. */
  follow(
    channel: string,
    changed: (events: readonly RelayEvent[]) => void,
    revoked: () => void,
  ): () => void;
  /** Each new complete set, and each set a live change makes. */
  changed(set: AttentionSet): void;
  /** Reports a problem, that it cleared, or that the set was dropped. */
  reported(): void;
  signal: AbortSignal;
  retryMs?: number;
}): RelayAttention {
  const { signal, retryMs = 30_000 } = input;
  let set: AttentionSet | undefined;
  const unsupported = input.artifactSync
    ? undefined
    : "This community can't store attention";
  let problem = unsupported;
  let lost = false;
  let channel: string | undefined;
  let view: ArtifactSyncView | undefined;
  let stopView = () => {};
  let stopFollow = () => {};
  /** The channel `stopFollow` follows. */
  let followed: string | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let checks = 0;
  let resyncs = 0;
  let misses = 0;
  const report = (next: string | undefined) => {
    if (next === problem) return;
    problem = next;
    input.reported();
  };
  /** With `keepFollow`, the channel's metadata and roster are still heard,
   * so lost access is checked again at once when they change. */
  const close = (keepFollow = false) => {
    stopView();
    stopView = () => {};
    if (!keepFollow) {
      stopFollow();
      stopFollow = () => {};
      followed = undefined;
    }
    view?.dispose();
    view = undefined;
    channel = undefined;
  };
  const message = (error: unknown) =>
    String(error instanceof Error ? error.message : error);
  /** The channel to read, from a fresh find (Find): only a private one its
   * owner made, with the agent in it. The agent never creates one. */
  const locate = async () => {
    if (unsupported) throw new Error(unsupported);
    const found = await input.find(signal);
    if (!found)
      throw new LostChannel(
        "This agent has no attention channel on its community",
      );
    if (!found.members?.includes(input.agent))
      throw new LostChannel(
        "This agent is not a member of its attention channel",
        found.id,
      );
    return found.id;
  };
  /** From Find again after `delay`. With `suspend`, nothing runs from the
   * last set until Find and a new set verify it. */
  const later = (
    reason: string,
    delay: number,
    suspend = false,
    keepFollow = false,
  ) => {
    generation++;
    close(keepFollow);
    const dropped = suspend && set !== undefined;
    if (suspend) set = undefined;
    if (reason !== problem) report(reason);
    else if (dropped) input.reported();
    clearTimeout(retry);
    // Equal jitter: never sooner than half the delay.
    if (!signal.aborted)
      retry = setTimeout(start, delay * (0.5 + Math.random() / 2));
  };
  /** The wait before the next try, growing with each failure in a row
   * until a complete set resets it (NIP-AR rule 7). */
  const backoff = () => Math.min(RETRY_MAX_MS, retryMs * 2 ** misses++);
  /** Lost access: nothing runs until a later Find finds a channel again,
   * at once when the channel's metadata or roster changes, else after the
   * backoff. */
  const loseAccess = (reason: string, found?: string) => {
    lost = true;
    later(reason, backoff(), true, true);
    // Find saw the channel without the agent: its roster tells when the
    // agent is back, even when nothing followed it before.
    if (found && found !== followed && !signal.aborted)
      try {
        follow(found, generation);
      } catch (error) {
        console.warn("Attention channel not followed", error);
      }
  };
  const failed = (run: number, error: unknown) => {
    if (run !== generation || signal.aborted) return;
    if (error instanceof LostChannel) loseAccess(error.message, error.channel);
    // Still lost: the kept follow goes on hearing the channel.
    else
      later(
        `Attention channel unavailable: ${message(error)}`,
        backoff(),
        false,
        lost,
      );
  };
  /** Follows `id`'s metadata and roster for the run `run`: Find runs again
   * when they change, at once while access is lost. */
  const follow = (id: string, run: number) => {
    stopFollow();
    stopFollow = () => {};
    followed = undefined;
    stopFollow = input.follow(
      id,
      (events) => {
        if (
          !events.some((event) => event.kind === 39000 || event.kind === 39002)
        )
          return;
        if (run === generation && channel) recheck();
        // Kept while access is lost: Find again now, not at the backoff.
        else if (lost && !channel && !signal.aborted) {
          clearTimeout(retry);
          void start();
        }
      },
      () => {
        if (run === generation && channel) recheck();
      },
    );
    followed = id;
  };
  /** Find again after the channel's metadata or roster changed: the same
   * channel goes on, another one starts over, and none stops it. */
  const recheck = () => {
    const run = generation;
    const check = ++checks;
    locate().then(
      (id) => {
        if (run !== generation || check !== checks || signal.aborted) return;
        if (id !== channel) void start();
      },
      (error) => {
        if (check === checks) failed(run, error);
      },
    );
  };
  async function start() {
    const run = ++generation;
    let id: string;
    try {
      id = await locate();
    } catch (error) {
      failed(run, error);
      return;
    }
    if (run !== generation || signal.aborted) return;
    close();
    let opened: ArtifactSyncView;
    try {
      opened = input.sync(syncFilter(id));
    } catch (error) {
      later(`Attention can't sync: ${message(error)}`, backoff());
      return;
    }
    view = opened;
    channel = id;
    try {
      follow(id, run);
    } catch (error) {
      later(`Attention can't follow its channel: ${message(error)}`, backoff());
      return;
    }
    let applied = Promise.resolve();
    const seen = () => {
      const snapshot = opened.snapshot();
      if (snapshot.status === "live") {
        const events = snapshot.events;
        applied = applied
          .then(async () => {
            const next = await attentionSet(id, events);
            if (run !== generation || view !== opened) return;
            set = next;
            lost = false;
            resyncs = 0;
            misses = 0;
            report(undefined);
            input.changed(next);
          })
          // One bad set never stops the sets after it.
          .catch((error) => console.warn("Attention set not applied", error));
      } else if (snapshot.error?.startsWith("resync:"))
        // Access may have changed (NIP-AR Resync): nothing runs from the
        // last set until Find and a new set verify it (Reading attention, step 5). Soon,
        // backing off when it repeats.
        later(
          "Attention may be out of date; reading it again",
          Math.min(retryMs, 1000 * 2 ** resyncs++),
          true,
          true,
        );
      else if (snapshot.status === "stale")
        report("Attention may be out of date; reconnecting");
      else if (snapshot.status === "restricted")
        loseAccess("The attention channel can't be read");
      else if (snapshot.status === "unsupported" || snapshot.status === "error")
        later(
          `Attention can't sync: ${snapshot.error ?? snapshot.status}`,
          backoff(),
        );
    };
    stopView = opened.subscribe(seen);
    seen();
  }
  const stop = () => {
    generation++;
    clearTimeout(retry);
    close();
  };
  signal.addEventListener("abort", stop, { once: true });
  if (!unsupported) void start();
  return {
    current: () => set,
    problem: () => problem,
    lost: () => lost || !!unsupported,
    read: async () => readOnce(input.sync, await locate()),
    dispose: stop,
  };
}
