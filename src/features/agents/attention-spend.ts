// What each of an agent's watches spent over the last week, for the attention
// tools: how many times it woke the agent on this device, and the estimated
// cost of the turns it ran on its own, as Usage's By routine counts them.
//
// Wakes come from a record kept here as each wake is handed to the harness,
// Usage on or off: one `[slug, at]` per wake, in one value per UTC day, kept
// `WAKE_DAYS` days. A catch-up of many events is one wake. The record began
// when this device first ran a build that keeps it, so it also keeps when
// that was: wakes before then are unknown, not none. Days spent on an older
// build after that read as no wakes, and an older build that removes the
// agent leaves these few keys behind.
//
// Cost comes from the agent type's own `usage` read. Only a turn that a watch
// ran on its own, in a session of its own whose key was kept (see
// `standalone-sessions.ts`: kept only while Usage is on), can be told apart.
// A watch that delivers into a conversation adds to that conversation's
// session, which this does not split by watch, so its wakes have no cost
// here. Cost reads Usage's history, which can begin before the wake record;
// `cost_turns` says how many turns the cost covers. The read runs only when
// one of the agent's one-off sessions in the week kept its turn's key, so
// with Usage off, or a harness that keeps none, nothing is read; and the
// tools wait for it at most `READ_TIMEOUT_MS`, whatever the harness does.
import { loadPrices } from "../../bundled/usage/pricing";
import {
  DEFAULT_DAYS,
  lastDays,
  since as usageSince,
  stats,
} from "../../bundled/usage/stats";
import { parseSlug, type AttentionObject } from "./attention";
import type { AgentKey } from "./membership";
import type { Agent, RegisteredAgentType } from "./service";
import { STANDALONE_PREFIX } from "./standalone-sessions";
import {
  attentionActivityFile,
  attentionActivityKey,
  attentionActivityPrefix,
  readAttentionGeneration,
  WAKES_PREFIX,
  type AgentStore,
} from "./store";

/** The days the attention tools report: today and the six before it, from
 * local midnight, as Usage's Last 7 days. */
export const SPEND_DAYS = 7;
/** Longer than `SPEND_DAYS` from local midnight, in any time zone. */
const WAKE_DAYS = SPEND_DAYS + 1;
const DAY = 86_400_000;
/** How long a tool waits for the cost read. A first read of a month of
 * transcripts can take a while; the harness keeps what it read, so a later
 * call finds it done. */
const READ_TIMEOUT_MS = 15_000;

/** One watch's wakes in the period, and the cost of the `cost_turns` turns
 * it ran on its own, when known, unrounded; `cost_partial` when a request
 * among them had no known price. */
export type WatchSpend = Readonly<{
  wakes: number;
  cost_usd?: number;
  cost_turns?: number;
  cost_partial?: true;
}>;
/** The period's spend, by watch slug. `since` is the period's start, in Unix
 * seconds; `wakes_since`, when later, is when wakes began to be counted.
 * `note` says why no cost could be read. */
export type AttentionSpend = Readonly<{
  since: number;
  wakes_since?: number;
  watches: Readonly<Record<string, WatchSpend>>;
  note?: string;
}>;

type Entry = [string, number, string?];
type Stored = { version: 1; wakes: Entry[] };

export type RemovalSource = Readonly<{
  actor: "agent" | "owner" | "automatic";
  channel?: string;
  root?: string;
  invocation_root?: string;
  session?: string;
  reason?: string;
}>;

type ActivityIdentity = Readonly<{
  id: string;
  type: AttentionObject["value"]["type"];
  interest_id: string;
  at: number;
}>;
type ActivityEvent =
  | { event: "fired"; wake: string; started_turn?: true }
  | { event: "completed" }
  | ({ event: "removed"; revision?: string } & RemovalSource);
type StoredActivity = ActivityIdentity &
  (ActivityEvent & {
    /** The watch's last delivery address, separate from the remover's. */
    delivery?: Readonly<{ channel: string; root?: string }>;
  });
export type AttentionActivity =
  | Exclude<StoredActivity, { event: "fired" }>
  | (ActivityIdentity & { event: "fired"; started_turn: boolean });

// Each store instance appends to its own daily values. An owner and a runner
// can otherwise both replace a day from their independent startup copies.
// High-volume fires never evict removals in the same value.
const ACTIVITY_LIMIT = 1024;
type ActivityWriter = {
  id: string;
  pending: Map<AgentKey, Promise<void>>;
};
const writers = new WeakMap<AgentStore, ActivityWriter>();
const wakePrefix = (agent: AgentKey) => `${WAKES_PREFIX}${agent}:`;
const activityDay = (at: number) => Math.floor((at - SPEND_DAYS * DAY) / DAY);

export async function pruneAttentionActivity(storage: AgentStore, at: number) {
  const firstDay = activityDay(at);
  try {
    for (const key of Object.keys(await storage.scan(WAKES_PREFIX))) {
      const file = attentionActivityFile(key);
      if (file && file.day < firstDay) await storage.set(key, null);
    }
  } catch (error) {
    console.warn("Expired Attention activity was not removed", error);
  }
}

function readActivity(text: string | null): StoredActivity[] {
  try {
    const entries: unknown = JSON.parse(text ?? "null");
    if (Array.isArray(entries))
      return entries.filter(
        (entry): entry is StoredActivity =>
          entry &&
          typeof entry.id === "string" &&
          typeof entry.interest_id === "string" &&
          ["interest", "event", "timer", "source"].includes(entry.type) &&
          Number.isFinite(entry.at) &&
          (entry.event === "completed" ||
            (entry.event === "fired" && typeof entry.wake === "string") ||
            (entry.event === "removed" &&
              ["agent", "owner", "automatic"].includes(entry.actor))),
      );
  } catch {}
  return [];
}

/** A handoff follows the same writer's fire even when the file is still pending. */
async function queueActivity(
  writer: ActivityWriter,
  agent: AgentKey,
  save: () => Promise<void>,
) {
  const next = (writer.pending.get(agent) ?? Promise.resolve()).then(save);
  const settled = next.catch(() => {});
  writer.pending.set(agent, settled);
  try {
    await next;
  } finally {
    if (writer.pending.get(agent) === settled) writer.pending.delete(agent);
  }
}

async function readAttentionFiles(storage: AgentStore, agent: AgentKey) {
  await writers.get(storage)?.pending.get(agent);
  return storage.scan(wakePrefix(agent));
}

const dayKey = (agent: AgentKey, day: number) =>
  `${WAKES_PREFIX}${agent}:${day}`;
/** When the agent's wakes began to be recorded on this device. */
const beganKey = (agent: AgentKey) => `${WAKES_PREFIX}${agent}:began`;

function read(text: string | null): Entry[] {
  try {
    const stored = JSON.parse(text ?? "null") as Partial<Stored> | null;
    if (stored?.version === 1 && Array.isArray(stored.wakes))
      return stored.wakes.filter(
        (entry): entry is Entry =>
          Array.isArray(entry) &&
          typeof entry[0] === "string" &&
          Number.isFinite(entry[1]),
      );
  } catch {}
  return [];
}

/** The wakes one agent's watches have handed to its harness on this device. */
export function attentionWakes(
  storage: AgentStore,
  agent: AgentKey,
  now: () => number = Date.now,
) {
  const prefix = wakePrefix(agent);
  const lifecycle = attentionActivityPrefix(agent);
  const wakeDay = (key: string) => {
    if (!key.startsWith(prefix)) return undefined;
    const day = key.slice(prefix.length);
    return /^\d{1,9}$/.test(day) ? Number(day) : undefined;
  };
  const days = () =>
    storage.keys().flatMap((key) => {
      const day = wakeDay(key);
      return day === undefined ? [] : [{ key, day }];
    });
  const began = () => {
    const at = Number(storage.get(beganKey(agent)));
    return Number.isFinite(at) && at > 0 ? at : undefined;
  };
  const markStarted = async (wake: string) => {
    const writer = writers.get(storage);
    if (!writer) return;
    try {
      await queueActivity(writer, agent, async () => {
        const generation = await readAttentionGeneration(storage, agent);
        if (generation === undefined) return;
        for (const key of storage.keys()) {
          if (!key.startsWith(lifecycle)) continue;
          const file = attentionActivityFile(key);
          if (file?.writer !== writer.id || file.generation !== generation)
            continue;
          const entries = readActivity(await storage.read(key));
          const index = entries.findIndex(
            (entry) => entry.event === "fired" && entry.wake === wake,
          );
          const fire = entries[index];
          if (fire?.event !== "fired") continue;
          entries[index] = { ...fire, started_turn: true };
          await storage.set(key, JSON.stringify(entries));
          return;
        }
      });
    } catch (error) {
      console.warn("Attention handoff was not saved", error);
    }
  };
  return {
    async activity(object: AttentionObject, event: ActivityEvent) {
      const parsed = parseSlug(object.slug);
      if (!parsed) return;
      const at = now();
      const { value } = object;
      const entry: StoredActivity = {
        ...event,
        ...(event.event === "removed" &&
        value.type !== "interest" &&
        value.channel
          ? {
              delivery: {
                channel: value.channel,
                ...(value.root ? { root: value.root } : {}),
              },
            }
          : {}),
        id: parsed.id,
        interest_id: value.type === "interest" ? parsed.id : value.interest_id,
        type: value.type,
        at,
      };
      try {
        const writer = writers.get(storage) ?? {
          id: crypto.randomUUID(),
          pending: new Map(),
        };
        writers.set(storage, writer);
        await queueActivity(writer, agent, async () => {
          const generation = await (!storage.readEntry &&
          storage.ensureLocalAttentionGeneration
            ? storage.ensureLocalAttentionGeneration(agent)
            : readAttentionGeneration(storage, agent));
          if (generation === undefined) return;
          const key = attentionActivityKey(
            agent,
            Math.floor(at / DAY),
            writer.id,
            generation,
          );
          const entries = readActivity(await storage.read(key));
          const same = entries.filter((prior) => prior.event === entry.event);
          const excess = same.length - ACTIVITY_LIMIT + 1;
          const evicted = new Set(same.slice(0, Math.max(0, excess)));
          await storage.set(
            key,
            JSON.stringify([
              ...entries.filter((prior) => !evicted.has(prior)),
              entry,
            ]),
          );
        });
      } catch (error) {
        console.warn("Attention activity was not saved", error);
      }
    },
    async recentActivity(): Promise<AttentionActivity[]> {
      const at = now();
      const since = at - SPEND_DAYS * DAY;
      const firstDay = activityDay(at);
      let saved: Record<string, string>;
      let generation: string | undefined;
      try {
        saved = await readAttentionFiles(storage, agent);
        generation = await readAttentionGeneration(storage, agent);
      } catch (error) {
        console.warn("Attention activity could not be read", error);
        return [];
      }
      if (generation === undefined) return [];
      const handedOff = new Set(
        Object.entries(saved).flatMap(([key, value]) => {
          const day = wakeDay(key);
          return day !== undefined && day >= firstDay
            ? read(value).flatMap(([, , wake]) => (wake ? [wake] : []))
            : [];
        }),
      );
      return Object.entries(saved)
        .filter(([key]) => {
          const file = attentionActivityFile(key);
          return (
            file !== undefined &&
            file.generation === generation &&
            file.day >= firstDay
          );
        })
        .flatMap(([, value]) => readActivity(value).reverse())
        .filter((entry) => entry.at >= since)
        .sort((a, b) => b.at - a.at)
        .map((entry) => {
          if (entry.event !== "fired") return entry;
          const { wake, started_turn, ...fire } = entry;
          return {
            ...fire,
            started_turn: started_turn === true || handedOff.has(wake),
          };
        });
    },
    /** When wakes began to be recorded, marked now on first use. Wakes
     * before it are unknown. */
    async began() {
      const at = began();
      if (at !== undefined) return at;
      const start = now();
      // Best effort: a read tool must not fail on a failed save.
      await storage.set(beganKey(agent), String(start)).catch((error) => {
        console.error("When wakes began was not recorded", error);
      });
      return start;
    },
    /** How many wakes each watch slug had from `since` (milliseconds). */
    count(since: number) {
      const counts = new Map<string, number>();
      for (const { key, day } of days())
        if ((day + 1) * DAY > since)
          for (const [slug, at] of read(storage.get(key)))
            if (at >= since) counts.set(slug, (counts.get(slug) ?? 0) + 1);
      return counts;
    },
    /** Records one wake of `slug`, then removes the days past keeping. A
     * failed save is logged, never thrown, so the agent keeps working. */
    async add(slug: string, wake?: string) {
      const started = wake ? markStarted(wake) : undefined;
      try {
        // Read, changed and written with no wait between, so adds never
        // drop each other's wakes.
        const at = now();
        const key = dayKey(agent, Math.floor(at / DAY));
        const wakes = read(storage.get(key));
        wakes.push(wake ? [slug, at, wake] : [slug, at]);
        const after = at - WAKE_DAYS * DAY;
        const past = days().filter(({ day }) => (day + 1) * DAY <= after);
        await storage.set(
          key,
          JSON.stringify({ version: 1, wakes } satisfies Stored),
        );
        if (began() === undefined)
          await storage.set(beganKey(agent), String(at));
        for (const { key } of past) await storage.set(key, null);
      } catch (error) {
        console.error("A watch's wake was not recorded", error);
      }
      await started;
    },
  };
}

/** Removes a membership's wake record. */
export async function removeAttentionWakes(
  storage: AgentStore,
  agent: AgentKey,
) {
  const saved = await readAttentionFiles(storage, agent);
  for (const key of Object.keys(saved)) await storage.set(key, null);
}

/** Whether any of the agent's one-off sessions of its current type that started
 * from `since` kept the key of the turn that started it: only those can be
 * priced by watch. */
function keyedSince(
  storage: AgentStore,
  type: string,
  agent: AgentKey,
  since: number,
) {
  for (const key of storage.keys()) {
    if (!key.startsWith(STANDALONE_PREFIX)) continue;
    // `type:agent:day`, under the runtime's bare type id; an agent key's
    // host is percent-encoded, so holds no colon.
    const [kind, owner, day] = key.slice(STANDALONE_PREFIX.length).split(":");
    if (
      kind !== type ||
      owner !== agent ||
      !/^\d{1,9}$/.test(day ?? "") ||
      (Number(day) + 1) * DAY <= since
    )
      continue;
    try {
      const stored = JSON.parse(storage.get(key) ?? "null") as {
        sessions?: unknown;
      } | null;
      if (
        Array.isArray(stored?.sessions) &&
        stored.sessions.some(
          (entry) =>
            Array.isArray(entry) &&
            Number(entry[1]) >= since &&
            typeof entry[2] === "string" &&
            entry[2].length > 0 &&
            entry[2].length <= 256,
        )
      )
        return true;
    } catch {}
  }
  return false;
}

type Sessions = Awaited<ReturnType<NonNullable<RegisteredAgentType["usage"]>>>;
/** Each agent's cost read in flight, by type and agent: calls that come
 * while one runs wait for it rather than starting another, as a harness
 * that keeps no cache would read everything again. One that outlasts a
 * call's wait is no longer shared, so a read that never ends holds up only
 * the calls of that wait, and at most one read starts each wait. */
const reading = new Map<string, Promise<Sessions>>();
function shared(id: string, read: () => Promise<Sessions>) {
  const running = reading.get(id);
  if (running) return running;
  const started = read().finally(() => {
    if (reading.get(id) === started) reading.delete(id);
  });
  reading.set(id, started);
  return started;
}

/** The slug of the watch a standalone turn's key names: `watch/ID`,
 * `catch-up/ID`, `timer/ID` and `source/ID` are all watch `ID`. */
const slugOf = (wake: string) => {
  const match = /^(?:watch|catch-up|timer|source)\/(.+)$/.exec(wake);
  return match ? `watch/${match[1]}` : undefined;
};

/** The agent's spend over the last `SPEND_DAYS` days. Never rejects for
 * cost: a failed read leaves cost out and says why in `note`. */
export async function attentionSpend(
  storage: AgentStore,
  key: AgentKey,
  agent: Agent | undefined,
  type: RegisteredAgentType | undefined,
  signal: AbortSignal,
  now = Date.now(),
): Promise<AttentionSpend> {
  const period = lastDays(now, SPEND_DAYS);
  const { start } = period;
  const wakes = attentionWakes(storage, key, () => now);
  const began = await wakes.began();
  const watches: Record<string, WatchSpend> = Object.fromEntries(
    [...wakes.count(start)].map(([slug, wakes]) => [slug, { wakes }]),
  );
  const result = (note?: string): AttentionSpend => ({
    since: Math.floor(start / 1000),
    ...(began > start ? { wakes_since: Math.floor(began / 1000) } : {}),
    watches,
    ...(note ? { note } : {}),
  });
  if (agent?.place !== "here" || !type?.usage)
    return result(
      "This agent's type reports no usage here, so cost is unknown.",
    );
  // A turn can answer a day after it started.
  if (!keyedSince(storage, type.id, key, start - DAY)) return result();
  const { usage } = type;
  let sessions: Sessions;
  try {
    // Usage's window, not just the week: a harness that shares one read
    // between concurrent callers keeps only what the first one asked for.
    // The harness reads for the run's lifetime, so a read that outlasts
    // this wait still finishes and warms its cache for the next call; the
    // wait ends here on its own, as not every harness stops when asked.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | undefined;
    const id = `${type.key}:${key}`;
    const read = shared(id, () =>
      usage(agent, {
        since: usageSince(lastDays(now, DEFAULT_DAYS)),
        signal,
      }),
    );
    [sessions] = await Promise.race([
      Promise.all([read, loadPrices().catch(() => {})]),
      new Promise<never>((_, reject) => {
        const unshare = () => {
          if (reading.get(id) === read) reading.delete(id);
        };
        timer = setTimeout(() => {
          unshare();
          reject(new Error(`no answer in ${READ_TIMEOUT_MS / 1000} s`));
        }, READ_TIMEOUT_MS);
        stop = () => {
          unshare();
          reject(signal.reason);
        };
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      }),
    ]).finally(() => {
      clearTimeout(timer);
      if (stop) signal.removeEventListener("abort", stop);
    });
  } catch (error) {
    signal.throwIfAborted();
    return result(
      `Cost could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const week = stats([{ agent, harness: type.key, sessions }], period);
  for (const routine of week.routines) {
    const slug = routine.wake && slugOf(routine.wake);
    if (!slug) continue;
    const prior = watches[slug] ?? { wakes: 0 };
    const usd = (prior.cost_usd ?? 0) + (routine.cost.value ?? 0);
    watches[slug] = {
      wakes: prior.wakes,
      ...(routine.cost.value !== undefined || prior.cost_usd !== undefined
        ? { cost_usd: usd }
        : {}),
      cost_turns: (prior.cost_turns ?? 0) + routine.sessions,
      ...(routine.cost.partial || prior.cost_partial
        ? { cost_partial: true as const }
        : {}),
    };
  }
  return result();
}
