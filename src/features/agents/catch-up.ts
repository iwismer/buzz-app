import { interestPaused } from "./attention";
// Saved catch-up progress for event watches, as Janet keeps it: one stream
// for each watch and channel, which reads the watch's own kinds, and one for
// the agent's mentions. Each window of missed events is read whole, newest
// page first, within a bound, and then delivered oldest first. Only the
// progress is saved, never an event.
import { CHAT_KINDS } from "./attention";
import type { Agent } from "./service";
import type { EventData, ReadFilter } from "../relay/events";
import type { AgentStore } from "./store";
import { AGENT_KEY, type AgentKey, pubkeyOf } from "./membership";
import { CHANNEL_KINDS, LIVE_RESUME_LAG } from "../relay/live";

export const CATCH_UP_KEY = "buzz.agents.catch-up.v1";
/** Events in one read, as Janet's catch-up pages are. */
export const CATCH_UP_PAGE = 16;
/** The most pages one window reads, and its most bytes, as Janet bounds a
 * named channel's window. Past either, the oldest missed events are skipped. */
export const CATCH_UP_PAGES = 256;
export const CATCH_UP_BYTES = 8 * 1024 * 1024;

/** Every event of the stream created at or before `through` was delivered
 * or skipped. While a window (`through`, `upper`] is being delivered, `after`
 * is the last event delivered of it, in delivery order: oldest first, ties by
 * id. A restart goes on after it, up to `upper`. A window read with an
 * overlap has no `after`: it lists what it delivered as heard, and keeps
 * `through` as far behind as the relay can still store an event late, so a
 * later read finds one at any place in that order. `heard` are later ones
 * already heard live or delivered, which catch-up skips too. `read`, when
 * later than `through`, is how far the stream was last read: one read again
 * with an overlap keeps `through` behind it. `hidden` marks one moved while
 * no plugin showed Attention: once one does, even after a restart, it starts
 * from then. */
export type Checkpoint = Readonly<{
  through: number;
  upper?: number;
  read?: number;
  after?: Readonly<{ created_at: number; id: string }>;
  heard?: readonly Readonly<{ created_at: number; id: string }>[];
  hidden?: true;
}>;
/** Events each stream keeps as heard past its checkpoint. A tick moves the
 * checkpoint past them every few seconds while the app listens; past this,
 * `heardOf` moves it past the oldest. */
export const HEARD_LIMIT = 256;
/** The most heard events a stream keeps while it cannot move past them, as
 * when its reads fail while live goes on, or while a window read with an
 * overlap is given: twice the most one window reads. Past it, the oldest go
 * anyway. */
export const HEARD_MOST = 2 * CATCH_UP_PAGES * CATCH_UP_PAGE;
/** Seconds a stream that live does not cover reads again below the top of
 * its last read: as far as live resumes behind a drop. The relay accepts an
 * event whose time is up to its drift behind when it stores it, and the
 * clocks can disagree by a little more, so a later read must still reach it. */
export const POLL_OVERLAP = LIVE_RESUME_LAG;
export type Checkpoints = Readonly<Record<string, Checkpoint>>;
/** One watch's history in one channel, or in every channel it may read; or,
 * with `mentions`, the messages that name that agent anywhere. */
export type Stream = Readonly<{
  key: string;
  slug: string;
  channel?: string;
  mentions?: string;
  /** Mentions in DMs only the agent can read, which it reads as itself. */
  private?: true;
  /** The watch's kinds; a watch of every kind reads those live hears, as a
   * relay read must name its kinds. */
  kinds: readonly number[];
  since: number;
  enabled: boolean;
  /** Its watch follows the owner's muted channels. */
  muted?: true;
}>;
type Position = Pick<EventData, "id" | "created_at">;

const time = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const ID = /^[0-9a-f]{64}$/;
/** Delivery order: oldest first, ties by id. */
export const oldestFirst = (a: Position, b: Position) =>
  a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The slug of an agent's mention stream. Attention slugs have no `@`. */
export const MENTIONS = "@mentions";
export const PRIVATE_MENTIONS = "@private-mentions";
/** Whether `event` is of the stream's kinds and of its channel, and names
 * its agent when it is a mention stream. */
export const inStream = (
  stream: Pick<Stream, "kinds" | "channel" | "mentions">,
  event: Pick<EventData, "kind" | "tags">,
) =>
  stream.kinds.includes(event.kind) &&
  (stream.channel === undefined ||
    event.tags.some(
      ([key, value]) => key === "h" && value === stream.channel,
    )) &&
  (stream.mentions === undefined ||
    event.tags.some(
      ([key, value]) => key === "p" && value === stream.mentions,
    ));
/** The key of a membership's watch's stream in one channel, or in every
 * channel. */
export const streamKey = (agent: AgentKey, slug: string, channel?: string) =>
  JSON.stringify([agent, slug, channel ?? null]);
/** Whether `event` of a stream is past its checkpoint: not delivered or
 * skipped yet. */
export const undelivered = (checkpoint: Checkpoint, event: Position) =>
  event.created_at > checkpoint.through &&
  (!checkpoint.after || oldestFirst(event, checkpoint.after) > 0) &&
  !checkpoint.heard?.some(({ id }) => id === event.id);

/** `checkpoint` with `heard` as what it heard past it: each once, oldest
 * first. Past `HEARD_LIMIT` of them the oldest go, and `through` moves up to
 * the newest of those, so none is given again after a restart; but never
 * past what was read, nor into the second of a window's last delivered
 * event, so no event left to read is passed over. Those it cannot move past
 * stay, up to `HEARD_MOST`: a later read or tick moves past them. */
export function heardOf(
  checkpoint: Checkpoint,
  heard: readonly Position[],
): Checkpoint {
  const { heard: _, read, ...rest } = checkpoint;
  let through = checkpoint.through;
  const past = (list: readonly Position[]) =>
    list.filter((event) => event.created_at > through);
  const done = past([
    ...new Map(
      heard.map(({ created_at, id }) => [id, { created_at, id }]),
    ).values(),
  ]).sort(oldestFirst);
  const over = done.length - HEARD_LIMIT;
  if (over > 0) {
    const bound =
      checkpoint.upper === undefined
        ? Math.max(through, read ?? through)
        : checkpoint.after
          ? checkpoint.after.created_at - 1
          : through;
    through = Math.max(
      through,
      Math.min(bound, (done[over - 1] as Position).created_at),
    );
  }
  const kept = past(done).slice(-HEARD_MOST);
  return {
    ...rest,
    through,
    ...(read !== undefined && read > through ? { read } : {}),
    ...(kept.length ? { heard: kept } : {}),
  };
}

/** `checkpoint`, which `heardOf` made, once it heard `event`, which is past
 * it (see `undelivered`): what `heardOf` gives with `event` added. An event
 * newer than all it heard, with room for it, is put last as it would be
 * sorted there, without making and sorting the whole list again. */
export function heardAfter(
  checkpoint: Checkpoint,
  event: Position,
): Checkpoint {
  const { heard } = checkpoint;
  const last = heard?.at(-1);
  if (
    heard &&
    last &&
    heard.length < HEARD_LIMIT &&
    oldestFirst(event, last) > 0
  )
    return {
      ...checkpoint,
      heard: [...heard, { created_at: event.created_at, id: event.id }],
    };
  return heardOf(checkpoint, [...(heard ?? []), event]);
}

/** Each agent membership's catch-up progress has its own key, so programs
 * that run different agents and share this storage never write over each
 * other's progress. */
export const CATCH_UP_PREFIX = "buzz.agents.catch-up.v1:";
export const catchUpKey = (agent: AgentKey) => `${CATCH_UP_PREFIX}${agent}`;

const owners = new Map<string, AgentKey | undefined>();
const OWNERS_KEPT = 8192;
/** The membership a stream key belongs to, or undefined for a malformed key. */
function ownerOf(key: string): AgentKey | undefined {
  if (owners.has(key)) return owners.get(key);
  let owner: AgentKey | undefined;
  try {
    const [agent] = JSON.parse(key) as unknown[];
    owner =
      typeof agent === "string" && AGENT_KEY.test(agent) ? agent : undefined;
  } catch {
    owner = undefined;
  }
  // A stream its watch no longer has must not stay for the life of the page.
  if (owners.size >= OWNERS_KEPT) owners.clear();
  owners.set(key, owner);
  return owner;
}

/** What `checkpointOf` found for each checkpoint it was given. A stream's
 * checkpoint is replaced, never changed in place, so the same object is the
 * same answer, and a save does not check again what it checked before. */
const validated = new WeakMap<object, Checkpoint | undefined>();

/** A valid checkpoint, with its fields in one order; undefined otherwise. */
function checkpointOf(value: unknown): Checkpoint | undefined {
  if (typeof value !== "object" || value === null) return checkedOf(value);
  if (validated.has(value)) return validated.get(value);
  const checkpoint = checkedOf(value);
  validated.set(value, checkpoint);
  return checkpoint;
}

function checkedOf(value: unknown): Checkpoint | undefined {
  const { through, upper, read, after, heard, hidden } = (value ??
    {}) as Checkpoint;
  if (
    !time(through) ||
    (upper !== undefined && !(time(upper) && upper > through))
  )
    return undefined;
  const valid =
    after === undefined ||
    (upper !== undefined &&
      time(after.created_at) &&
      after.created_at > through &&
      after.created_at <= upper &&
      ID.test(after.id));
  if (!valid) return undefined;
  const live = (Array.isArray(heard) ? heard : []).filter(
    (event) =>
      time(event?.created_at) &&
      typeof event.id === "string" &&
      ID.test(event.id),
  );
  return heardOf(
    {
      through,
      ...(upper !== undefined ? { upper } : {}),
      ...(time(read) && read > through ? { read } : {}),
      ...(after
        ? { after: { created_at: after.created_at, id: after.id } }
        : {}),
      ...(hidden === true ? { hidden } : {}),
    },
    live,
  );
}

/** The valid checkpoints of one stored value, of `agent`'s streams only when
 * it is given. */
function parseStreams(text: string | null, agent?: string) {
  let stored: unknown;
  try {
    stored = JSON.parse(text ?? "null");
  } catch {
    return {};
  }
  const streams =
    (stored as { version?: unknown; streams?: unknown } | null)?.version === 1
      ? (stored as { streams: unknown }).streams
      : undefined;
  if (!streams || typeof streams !== "object") return {};
  const checkpoints: Record<string, Checkpoint> = {};
  for (const [key, value] of Object.entries(streams)) {
    if (agent !== undefined && ownerOf(key) !== agent) continue;
    const checkpoint = checkpointOf(value);
    if (checkpoint) checkpoints[key] = checkpoint;
  }
  return checkpoints;
}

/** The text of each checkpoint, made once: a save's agent has the same
 * checkpoints, but those it moved. */
const checkpointTexts = new WeakMap<object, string>();

/** One stored value, the same text for the same progress. Its streams, whose
 * keys are lists and never indexes, are in the order of their keys. */
const serialize = (checkpoints: Checkpoints) =>
  `{"version":1,"streams":{${Object.entries(checkpoints)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, checkpoint]) => {
      const text =
        checkpointTexts.get(checkpoint) ?? JSON.stringify(checkpoint);
      checkpointTexts.set(checkpoint, text);
      return `${JSON.stringify(key)}:${text}`;
    })
    .join(",")}}}`;

/** The text last made of each agent's streams, with the checkpoints it was
 * made of: a save compares the new progress with what was saved, which is
 * most often what the save before made its text of. */
const texts = new Map<
  string,
  { streams: Readonly<Record<string, Checkpoint>>; text: string }
>();
const TEXTS_KEPT = 1024;

/** `serialize` of one agent's `streams`, which is made once for the same
 * checkpoints; `keep` remembers it for the next save to compare with. */
function textOf(
  agent: string,
  streams: Readonly<Record<string, Checkpoint>>,
  keep: boolean,
) {
  const last = texts.get(agent);
  const entries = Object.entries(streams);
  if (
    last &&
    Object.keys(last.streams).length === entries.length &&
    entries.every(([key, checkpoint]) => last.streams[key] === checkpoint)
  )
    return last.text;
  const text = serialize(streams);
  if (keep) {
    if (texts.size >= TEXTS_KEPT) texts.clear();
    texts.set(agent, { streams, text });
  }
  return text;
}

/** Every agent's progress: its own key's, or else the old shared value's. */
export function readCheckpoints(storage: AgentStore): Checkpoints {
  const legacy = parseStreams(storage.get(CATCH_UP_KEY));
  const own: Record<string, Checkpoints> = {};
  for (const key of storage.keys()) {
    if (!key.startsWith(CATCH_UP_PREFIX)) continue;
    const agent = key.slice(CATCH_UP_PREFIX.length);
    own[agent] = parseStreams(storage.get(key), agent);
  }
  return Object.assign(
    Object.fromEntries(
      Object.entries(legacy).filter(([key]) => {
        const agent = ownerOf(key);
        return agent !== undefined && !own[agent];
      }),
    ),
    ...Object.values(own),
  );
}

/** Valid checkpoints by agent, of the `only` agents when they are given. */
function byAgent(checkpoints: Checkpoints, only?: ReadonlySet<string>) {
  const agents = new Map<string, Record<string, Checkpoint>>();
  for (const [key, value] of Object.entries(checkpoints)) {
    const agent = ownerOf(key);
    if (agent === undefined || (only && !only.has(agent))) continue;
    const checkpoint = checkpointOf(value);
    if (!checkpoint) continue;
    const streams = agents.get(agent) ?? {};
    streams[key] = checkpoint;
    agents.set(agent, streams);
  }
  return agents;
}

/** Saves the progress of each agent whose progress changed since `saved`,
 * this program's last save or read, in its own key, and removes the key of
 * an agent with none left. An agent this program did not move is never
 * written, so it keeps what the program that runs it saved, even when this
 * program's copy of it is older. Settles once every write is saved. */
export async function writeCheckpoints(
  storage: AgentStore,
  checkpoints: Checkpoints,
  saved: Checkpoints,
) {
  // A stream's checkpoint is replaced, never changed in place, so an
  // identical one is unchanged and its agent need not be compared.
  const changed = new Set<string>();
  const compare = (key: string) => {
    const agent = checkpoints[key] === saved[key] ? undefined : ownerOf(key);
    if (agent !== undefined) changed.add(agent);
  };
  for (const key of Object.keys(checkpoints)) compare(key);
  for (const key of Object.keys(saved))
    if (!Object.hasOwn(checkpoints, key)) compare(key);
  const next = byAgent(checkpoints, changed);
  const last = byAgent(saved, changed);
  const writes: Promise<void>[] = [];
  for (const agent of new Set([...next.keys(), ...last.keys()])) {
    const streams = next.get(agent);
    const before = last.get(agent);
    // What was saved first, as what is saved now replaces it.
    const was = before && textOf(agent, before, false);
    const text = streams && textOf(agent, streams, true);
    if (text === was) continue;
    if (text === undefined) texts.delete(agent);
    writes.push(storage.set(catchUpKey(agent), text ?? null));
  }
  const failed = (await Promise.allSettled(writes)).find(
    (write) => write.status === "rejected",
  );
  if (failed) throw failed.reason;
}

/** Moves progress from the old value that held every agent's into one key
 * per agent, then removes it, as `splitLegacyRecords` does records. A key
 * is only added where none is saved: a program that starts from the old
 * value after another moved it, and ran its agents on, keeps their newer
 * progress. */
export async function splitLegacyCheckpoints(storage: AgentStore) {
  if (storage.get(CATCH_UP_KEY) === null) return;
  const agents = byAgent(readCheckpoints(storage));
  try {
    await Promise.all(
      [...agents].map(([agent, streams]) =>
        storage.add(catchUpKey(agent), serialize(streams)),
      ),
    );
    await storage.set(CATCH_UP_KEY, null);
  } catch (error) {
    // This must not stop startup. The shared value stays, so the progress is
    // read from it and the move is tried again at the next start.
    console.error("Agent catch-up progress was not split", error);
  }
}

/** The streams of each membership for the attention they were made of, which
 * is replaced, never changed in place, when it is edited. */
const streamsKept = new WeakMap<object, Map<AgentKey, readonly Stream[]>>();

function hasEntries(record: object) {
  for (const key in record) if (Object.hasOwn(record, key)) return true;
  return false;
}

/** The membership's streams: its mentions, which it answers with attention
 * on or off, and one for each channel of each event watch, enabled or not.
 * Non-empty attention caches its streams, which are not to be changed; empty
 * attention skips the cache because memberships without records share a
 * frozen singleton. */
export function streamsOf(
  agent: Pick<Agent, "key" | "attention">,
): readonly Stream[] {
  if (!hasEntries(agent.attention)) return streamsMade(agent);
  let kept = streamsKept.get(agent.attention);
  if (!kept) {
    kept = new Map();
    streamsKept.set(agent.attention, kept);
  }
  let streams = kept.get(agent.key);
  if (!streams) {
    streams = streamsMade(agent);
    kept.set(agent.key, streams);
  }
  return streams;
}

function streamsMade(agent: Pick<Agent, "key" | "attention">) {
  const streams: Stream[] = [
    {
      key: streamKey(agent.key, PRIVATE_MENTIONS),
      slug: PRIVATE_MENTIONS,
      mentions: pubkeyOf(agent.key),
      private: true,
      kinds: CHAT_KINDS,
      since: 0,
      enabled: true,
    },
    {
      key: streamKey(agent.key, MENTIONS),
      slug: MENTIONS,
      mentions: pubkeyOf(agent.key),
      kinds: CHAT_KINDS,
      since: 0,
      enabled: true,
    },
  ];
  for (const { slug, value } of Object.values(agent.attention)) {
    if (value.type !== "event") continue;
    for (const channel of Array.isArray(value.channels)
      ? value.channels
      : [undefined])
      streams.push({
        key: streamKey(agent.key, slug, channel),
        slug,
        ...(channel ? { channel } : {}),
        kinds: value.kinds.length ? value.kinds : CHANNEL_KINDS,
        since: value.since,
        ...(value.channels === "muted" ? { muted: true as const } : {}),
        enabled:
          value.enabled && !interestPaused(agent.attention, value.interest_id),
      });
  }
  return streams;
}

/** A stream's missed events to deliver, oldest first, and the checkpoint
 * that says what of its window is already done. */
export type Window<Event extends Position> = Readonly<{
  events: readonly Event[];
  /** The window's upper bound. */
  upper: number;
  /** Delivered or skipped so far; saved before any event is delivered. */
  checkpoint: Checkpoint;
  /** Older missed events were skipped: the window passed its bounds. */
  skipped: boolean;
  /** Every event read of the window, delivered now or before. */
  read: readonly Position[];
}>;

/** Reads the stream's missed events through `upper`, or undefined when there
 * are none to read. A window read only in part before goes on after the last
 * event it delivered, up to its own upper bound, which may be older than
 * `upper`. Pages are read newest first; past `CATCH_UP_PAGES` pages or
 * `CATCH_UP_BYTES` bytes the read stops, and the oldest second it reached is
 * skipped with everything older, so no event of a second is left half
 * delivered. Only `#h` and `#p` are sent, which the relay pages by index: it
 * applies most other tag filters after its page limit, so a page could come
 * back empty with older matches left. */
export async function readWindow<Event extends Position>(
  stream: Stream,
  saved: Checkpoint | undefined,
  upper: number,
  read: (filter: ReadFilter) => Promise<readonly Event[]>,
): Promise<Window<Event> | undefined> {
  const checkpoint = saved ?? { through: stream.since - 1 };
  const floor = Math.max(stream.since, checkpoint.through + 1);
  const window = checkpoint.upper ?? upper;
  if (floor > window) return undefined;
  // Read through `upper` already, keeping an overlap open behind it.
  if (checkpoint.upper === undefined && (checkpoint.read ?? -1) >= upper)
    return undefined;
  const after = checkpoint.after;
  const pending = (events: Event[]) =>
    events.sort(oldestFirst).filter((event) => undelivered(checkpoint, event));
  const events: Event[] = [];
  let bytes = 0;
  let cursor: Position | undefined;
  for (let pages = 0; ; pages++) {
    const bounded = pages === CATCH_UP_PAGES || bytes > CATCH_UP_BYTES;
    const filter: ReadFilter = {
      kinds: [...stream.kinds],
      ...(stream.channel ? { "#h": [stream.channel] } : {}),
      ...(stream.mentions ? { "#p": [stream.mentions] } : {}),
      since: floor,
      until: cursor?.created_at ?? window,
      ...(cursor ? { before_id: cursor.id } : {}),
      // At its bounds, only whether anything older is left.
      limit: bounded ? 1 : CATCH_UP_PAGE,
    };
    const page = await read(filter);
    if (!page.length) break;
    const last = page.at(-1) as Position;
    // The relay returns the newest first, ties by id ascending; a page that
    // does not move below the cursor is refused, so a bad relay cannot loop.
    const below =
      last.created_at < (filter.until as number) ||
      (last.created_at === filter.until &&
        (filter.before_id === undefined || last.id > filter.before_id));
    if (!below || last.created_at < floor)
      throw new Error("The relay returned a page out of order");
    if (bounded) {
      // The oldest second reached may go on below: it is skipped whole.
      const reached = (cursor as Position).created_at;
      return {
        events: pending(events.filter((event) => event.created_at > reached)),
        read: events.filter((event) => event.created_at > reached),
        upper: window,
        checkpoint: {
          through: Math.max(reached, checkpoint.through),
          upper: window,
          ...(after && after.created_at > reached ? { after } : {}),
        },
        skipped: true,
      };
    }
    for (const event of page) {
      events.push(event);
      bytes += JSON.stringify(event).length;
    }
    cursor = last;
  }
  return {
    events: pending(events),
    read: events,
    upper: window,
    checkpoint: {
      through: checkpoint.through,
      upper: window,
      ...(after ? { after } : {}),
    },
    skipped: false,
  };
}

/** The checkpoint once `last`, the newest event delivered of the window, and
 * every one before it are; or, with no `last`, once all of it is. */
export function delivered(window: number, last?: Position): Checkpoint {
  if (!last) return { through: window };
  return {
    through: last.created_at - 1,
    upper: window,
    after: { created_at: last.created_at, id: last.id },
  };
}

/** The checkpoint once `given`, the window's events delivered so far, oldest
 * first, are. One with an `overlap` saves no cursor: it lists them as heard,
 * with what it `heard` before, and moves `through` only to where the relay
 * can no longer store an event late, so a read after an interruption still
 * finds one stored late anywhere among them. */
export function admitted(
  window: Window<Position>,
  given: readonly Position[],
  heard: readonly Position[] = [],
  overlap = 0,
): Checkpoint {
  const last = given.at(-1);
  const cursor = delivered(window.upper, last);
  if (overlap <= 0 || !last) return cursor;
  // A cursor saved without an overlap passed what it delivered of its
  // second, and lists none of it: those are listed now, in its place.
  const { through, after } = window.checkpoint;
  const passed = after
    ? window.read.filter(
        (event) =>
          event.created_at === after.created_at &&
          oldestFirst(event, after) <= 0,
      )
    : [];
  return heardOf(
    {
      through: Math.max(
        through,
        Math.min(last.created_at - 1, window.upper - overlap),
      ),
      upper: window.upper,
    },
    [...heard, ...passed, ...given],
  );
}

/** The checkpoint once all of `window` is delivered, keeping its last
 * `overlap` seconds open so the next read finds an event the relay stores
 * late with an older time. Every event read of them, and every one already
 * `heard`, stays heard, so none is given twice. Past `HEARD_LIMIT` of them,
 * the overlap shrinks to keep the newest. */
export function finished(
  window: Window<Position>,
  heard: readonly Position[] = [],
  overlap = 0,
): Checkpoint {
  if (overlap <= 0) return { through: window.upper };
  const through = Math.max(window.checkpoint.through, window.upper - overlap);
  return heardOf({ through, read: window.upper }, [...heard, ...window.read]);
}
