// The agent runner: one queue per agent, its rate limit, mention and watch
// matching, due timers, the run deadline and the claim that lets exactly one
// host run each agent. It knows nothing of where it runs: everything it needs
// of the device, community and storage comes through its RunnerHost, so the
// desktop app and a standalone host run agents with the same code.

import { interestPaused } from "./attention";
import {
  hasInvocationIntent,
  type AgentSessionAssociation,
  type AgentSessionSource,
} from "./session-admission";
import { onAutomatic } from "./recommended";
import { bytesToHex } from "nostr-tools/utils";
import type {
  Agent,
  WatchReadFailure,
  AgentVoicePipe,
  AgentType,
  AgentHandle,
  RegisteredAgentType,
  SessionPlace,
  Trigger,
  TurnPlace,
  Agents,
} from "./types";
import {
  channelOf,
  createRunnerHandle,
  guarded,
  requireCustody,
  rootInChannel,
  seconds,
  type Revision,
  type RunnerHandleHost,
} from "./runner-handle";
export type { Revision };
import type { RoutedPick, TurnPick } from "./model-routes";
import type {
  LocalAgentActivity,
  StepOrigin,
  WorkOutcome,
} from "./local-activity";
import { mayDirect, type MentionRefusal } from "./owner-attestation";
import { isTurnFolderErrorCode, TurnFolderError } from "./turn-folder-fallback";
import type { MentionPlacement } from "./mention-placement";
import { actualTurnNotes } from "./mention-context";
import { threadReference } from "../relay/thread-reference";
import {
  hasEventProof,
  type ReadFilter,
  type RelayEvent,
} from "../relay/events";
import { wake, wakePrompt } from "../agent-harness/wakes";
import {
  type PluginTrigger,
  type ConversationWake,
  placeOf,
  turnChannel,
  unframed,
  wakeAnchor,
  wakeLands,
} from "../agent-harness/plugin-wake";
import { STANDALONE_DEADLINE_MS } from "../agent-harness/standalone";
import { EFFORT_TAG, MODEL_TAG } from "../relay/messages";
import type { LiveBatch } from "../relay/incoming";
import { CHANNEL_KINDS, LIVE_REPLAY_LIMIT } from "../relay/live";
import type { RelaySession } from "../relay/session";
import {
  addressedTo,
  CHAT_KINDS,
  watchable,
  watchMatches,
  type AttentionObject,
  sourceCompleted,
  sourceSignature,
  nextOccurrence,
  timerSpent,
  timerState,
  type TimerState,
  type TimerWatch,
} from "./attention";
import {
  AttentionError,
  type WakeFilter,
  type WakeList,
  type WakeSummary,
} from "./attention-objects";
import {
  classify,
  notRun,
  type ClassifierContext,
  textless,
  type ClassifierOutcome,
  type ClassifierInput,
} from "./classifier";
import { MAX_TIMEOUT_MS, type Decisions } from "../decisions/service";
import { readErrorKind } from "../relay/errors";
import type { EventWatch } from "./attention";
import type { AgentsNative, Membership } from "./native";
import { type AgentKey, pubkeyOf } from "./membership";
import { setAttention, type AgentRecord, type TimerProgress } from "./store";
import type { Start } from "./agent-start";
import { type Pulses, pulseTyping } from "./typing";
import {
  admitted,
  CATCH_UP_PAGES,
  finished,
  heardAfter,
  heardOf,
  inStream,
  MENTIONS,
  oldestFirst,
  PRIVATE_MENTIONS,
  POLL_OVERLAP,
  readWindow,
  streamKey,
  streamsOf,
  undelivered,
  type Checkpoint,
  type Stream,
} from "./catch-up";
import {
  interruptedChannels,
  type Interrupted,
  type InterruptedMention,
  type InterruptedTurns,
  interruptedBySwitch,
  interruptedMentionOf,
  interruptedNative,
  switchedEntry,
} from "./interrupted";
import { AUTO_RESUME_MAX_AGE_SECONDS } from "./auto-resume";
import {
  fallbackNotice,
  gatewayRoutes,
  TURN_READINESS_WAIT_MS,
  SELECTION_PENDING_NOTICE,
  unattributedNotice,
} from "./gateway/route";
import { turnContextFor } from "./gateway/turn";

/** Jobs waiting in each lane: mentions, and watch work (catch-up included),
 * so watches can never fill the room mentions need, as in Janet. */
const QUEUE_LIMIT = 32;
/** The longest run deadline an agent type may ask for. */
export const TIMEOUT_LIMIT_MS = 30 * 60_000;
/** Janet's lanes for attention work: an Interest's turns run one at a time,
 * in order, and at most this many Interests run at once, beside mentions. */
const INTEREST_LANES = 8;
/** Attention jobs one Interest can have waiting, of the QUEUE_LIMIT, as in
 * Janet, so one busy Interest cannot fill the queue. */
const INTEREST_LIMIT = 8;
/** The spec asks for at least the agent's 2,048 most recent events. */
const SEEN_LIMIT = 2_048;
/** Watched events each agent keeps while their channel's roster is only the one
 * saved on disk, until the relay confirms it. */
const HELD_LIMIT = 256;
/** Delivered mentions remembered per agent. */
const DELIVERED_LIMIT = 2000;
/** The id wake_list gives a timer occurrence, which its turn keeps. */
const timerWakeId = (slug: string, due: number) =>
  `${slug.replace(/^watch\//, "timer/")}@${due}`;
const remember = (ids: Set<string>, id: string) => {
  ids.add(id);
  if (ids.size > DELIVERED_LIMIT)
    ids.delete(ids.values().next().value as string);
};
type TurnNote = { text: string; startup?: symbol };
type StartupContext = { taken?: symbol };

/** `handle` for one turn whose own `notes` come first, whatever
 * conversation its harness asks for, and come back to it, not to that
 * conversation, when the harness puts them back. */
function withNotes(
  handle: AgentHandle,
  notes: readonly string[],
  startup?: {
    state: StartupContext;
    read(
      channel: string,
      replyRoot?: string,
      restored?: string,
    ): string | undefined;
  },
) {
  // A plugin's note cannot pose as the turn's event or steer section.
  let pending: TurnNote[] = notes.map((text) => ({ text: unframed(text) }));
  const taken: TurnNote[] = [];
  let restoredContext: string | undefined;
  const take = (channelId: string, root?: string, replyRoot?: string) => {
    const own = pending;
    pending = [];
    if (startup && !startup.state.taken) {
      const context = startup.read(channelId, replyRoot, restoredContext);
      if (context) {
        const token = Symbol();
        startup.state.taken = token;
        own.push({
          text: restoredContext ?? unframed(context),
          startup: token,
        });
        restoredContext = undefined;
      }
    }
    taken.push(...own);
    return [
      ...own.map(({ text }) => text),
      ...(handle.notes?.(channelId, root) ?? []),
    ];
  };
  return Object.freeze({
    ...handle,
    notes: (channelId: string, root?: string) => take(channelId, root),
    [actualTurnNotes]: take,
    restoreNotes: (
      channelId: string,
      back: readonly string[],
      root?: string,
    ) => {
      const others: string[] = [];
      const own: TurnNote[] = [];
      for (const text of back) {
        const at = taken.findIndex((note) => note.text === text);
        const note = taken[at];
        if (!note) others.push(text);
        else {
          taken.splice(at, 1);
          if (!note.startup) own.push(note);
          // Only returning this take can make the request eligible again.
          else if (startup?.state.taken === note.startup) {
            delete startup.state.taken;
            restoredContext = note.text;
          }
        }
      }
      pending = [...own, ...pending];
      handle.restoreNotes?.(channelId, others, root);
    },
  });
}
/** Replayed events each agent keeps until it has room for them. A replay sends
 * minutes of traffic at once, which the queue and rate limit would otherwise
 * drop; past this, one is left unseen, so a later replay or catch-up can still
 * deliver it. */
const BACKLOG_LIMIT = 512;
/** Channels whose recent ids each agent keeps for replay dedup, the most
 * recently active first. */
const SEEN_CHANNELS = 128;
/** Runs per agent per minute in each lane; bounds two agents that answer
 * each other. */
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60_000;
/** Seconds a mention stays worth answering once missed: catch-up and replay
 * pass over older ones rather than answer stale asks. */
const MISSED_MENTION_MAX_AGE = 60 * 60;
/** How long catch-up waits for room in a full queue before it looks again. */
const CATCH_UP_WAIT_MS = 1_000;
/** Missed events one catch-up turn holds at most, and their most JSON
 * characters. The size is the bound that matters: 64 Ki characters is about
 * 16k–32k tokens of chat, well inside a model's context with the system
 * prompt. A lone larger event still goes; its turn shortens its text. */
const CATCH_UP_BATCH = 64;
const CATCH_UP_BATCH_CHARS = 64 * 1024;
/** Live events each watch keeps while it catches up, as Janet stages them. */
const WAITING_LIMIT = 512;
const WAITING_BYTES = 4 * 1024 * 1024;
/** How long a failed catch-up waits before it is tried again. */
const CATCH_UP_RETRY_MS = 30_000;
/** Failed reads after which turns resuming without the owner's click ask
 * the owner instead. */
const AUTO_RESUME_TRIES = 3;
/** Failure waits grow to four minutes, plus up to 25% jitter: five minutes. */
const CATCH_UP_RETRY_BASE_MAX_MS = 240_000;
/** How often a stream live does not cover is read again, and how many
 * seconds that read stays behind now, for events the relay stores late. */
const CATCH_UP_POLL_MS = 30_000;
/** Events one muted-channels watch keeps waiting on for the owner's mutes. */
const PENDING_LIMIT = 256;
const CATCH_UP_POLL_LAG = 10;
/** How often a checkpoint that only moved up to now, with nothing heard, is
 * saved. Heard events save at once, so a restart replays at most this much
 * more of a quiet stream, and what it heard there stays deduped. */
const CHECKPOINT_ADVANCE_SAVE_MS = 60_000;

/** Classifier calls in flight per agent. */
const CLASSIFY_LIMIT = 32;

const bounded = (set: Set<string>, id: string, limit = SEEN_LIMIT) => {
  set.add(id);
  if (set.size > limit) set.delete(set.values().next().value as string);
};

/** The model and effort the triggering message asks of this agent. Only the
 * owner picks them, so nobody else in a channel can run the agent at their
 * level, and only ones the type lists: effort from the model the run uses. */
async function pickFor(
  trigger: Trigger,
  agent: Agent,
  type: RegisteredAgentType,
): Promise<{ model?: string; effort?: string }> {
  if (
    (trigger.type !== "mention" && trigger.type !== "watch") ||
    trigger.event.pubkey !== agent.owner
  )
    return {};
  // An agent on Automatic runs on the recommendation; a pick for it, as one
  // saved before it switched, is ignored.
  if (onAutomatic(agent.config, type.id)) return {};
  const asked = (name: string) =>
    trigger.event.tags.find(
      (tag) => tag[0] === name && tag[1] === agent.pubkey,
    )?.[2];
  const model = asked(MODEL_TAG);
  const effort = asked(EFFORT_TAG);
  if (!model && !effort) return {};
  try {
    const offered = await type.models?.(agent);
    const picked = offered?.models.find((item) => item.id === model);
    const runs =
      picked ?? offered?.models.find((item) => item.id === offered.current);
    return {
      ...(picked ? { model: picked.id } : {}),
      ...(effort && runs?.efforts.some((level) => level.id === effort)
        ? { effort }
        : {}),
    };
  } catch (error) {
    console.warn(`Agent type ${type.key} could not list its models`, error);
    return {};
  }
}

type WakeOutcome = Awaited<ReturnType<Agents["wake"]>>;
export type GuardedWakeOptions = Readonly<{
  signal?: AbortSignal;
  current: () => boolean | "pending";
}>;
export type GuardedWakeOutcome = WakeOutcome | Readonly<{ status: "pending" }>;
type WakeAvailability = "available" | "reconnecting" | "unavailable";
export type MentionDelivery =
  | Readonly<{ status: "delivered" }>
  | Readonly<{
      status: "dropped";
      reason: "unavailable" | "not-owner" | "tagged" | "delivered" | "busy";
    }>;
type WakeDropReason = Extract<WakeOutcome, { status: "dropped" }>["reason"];
type Job = {
  work?: ReturnType<LocalAgentActivity["begin"]>;
  trigger: Trigger;
  channelId?: string;
  /** Shared across in-memory retries. A resumed request has no startup context. */
  startupContext?: StartupContext | null | undefined;
  /** This request already has native placement. */
  nativePlacement?: true;
  /** Private text a plugin added to a mention it delivered
   * (`Agents.deliverMention`), for that turn. */
  note?: string;
  /** A resumed mention's place and notes, as its first turn was given
   * them; the placer is not asked again. */
  placed?: InterruptedMention;
  /** For a watch or timer: the object and attention epoch it was matched or
   * found due under. It runs only while both are still current, so a watch or
   * timer edited, disabled, rearmed, replaced or turned off and on again since
   * then does not run it. `revision` is the relay head it was found under,
   * when its attention is on the relay: a runtime removal applies only to it. */
  matched?: {
    object: AttentionObject;
    epoch: number;
    revision?: string | undefined;
  };
  sourceCurrent?: () => boolean;
  /** The id wake_list gave it; its copies keep it, from queue to turn. */
  wake?: string;
  guardedWake?: {
    current(): boolean;
    accepted(): void;
    drop(reason?: WakeDropReason): void;
    settle(): void;
  };
};
type WatchTrigger = Extract<Trigger, { type: "watch" }>;
type CatchUpTrigger = Extract<Trigger, { type: "catch-up" }>;
type SourceTrigger = Extract<Trigger, { type: "source" }>;
/** Mentions and watch work queue and are rate limited apart; a plugin's wake
 * goes with mentions. */
type Lane = "mention" | "watch";
const addressed = (trigger: Trigger) =>
  trigger.type === "mention" ||
  trigger.type === "plugin" ||
  trigger.type === "attention";
const laneOf = (trigger: Trigger): Lane =>
  addressed(trigger) ? "mention" : "watch";
/** The Interest whose lane runs the attention job, or undefined for a mention. */
const interestOf = (trigger: Trigger) =>
  addressed(trigger)
    ? undefined
    : (trigger.type === "timer" ? trigger.timer : trigger.watch).interest_id;
/** Conversation delivery is independent of what produced the wake. */
function conversationWake(
  trigger: Trigger,
  text: string,
): ConversationWake | undefined {
  if (trigger.type === "plugin" || trigger.type === "attention") return trigger;
  const target =
    trigger.type === "timer"
      ? trigger.timer
      : !addressed(trigger)
        ? trigger.watch
        : undefined;
  if (!target?.channel) return;
  return {
    type: "attention",
    channel: target.channel,
    ...(target.root ? { root: target.root } : { topLevel: true }),
    text,
    id: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
    at: Date.now(),
  };
}
/** The key of the catch-up stream that `trigger`'s event is in. */
const streamOf = (
  key: AgentKey,
  { watch, slug, event }: Pick<WatchTrigger, "watch" | "slug" | "event">,
) =>
  streamKey(
    key,
    slug,
    Array.isArray(watch.channels) ? channelOf(event) : undefined,
  );
/** Classifier calls a trigger's job makes before it queues. */
const classifications = (trigger: Trigger) =>
  trigger.type === "watch" && trigger.watch.classifier
    ? 1
    : trigger.type === "catch-up" && trigger.watch.classifier
      ? trigger.events.length
      : 0;
const sizeOf = (event: RelayEvent) => JSON.stringify(event).length;
type CompiledWatch = Omit<WatchTrigger, "type" | "event">;
type PendingEvent = {
  event: RelayEvent;
  channelId?: string;
  done?: ReadonlySet<string>;
  /** Whether it arrived as it would have with no watch keeping channels live
   * (`unattended`), kept from arrival so a channel closed while it waits does
   * not change what it wakes. */
  addressable: boolean;
  /** Replayed history: it wakes no watch whose stream starts after it. */
  replay?: true;
};
type Heard = {
  triggers: Trigger[];
  held?: true;
  discarded?: string[];
  /** Muted-channels watches that would take it but for mutes not known. */
  pending?: string[];
};
/** What wake_list says of a watch or timer job, or undefined for others. */
const summary = (
  trigger: Trigger,
): Omit<WakeSummary, "id" | "state"> | undefined => {
  if (addressed(trigger)) return undefined;
  const { slug, interest_id } =
    trigger.type === "timer"
      ? { slug: trigger.slug, interest_id: trigger.timer.interest_id }
      : { slug: trigger.slug, interest_id: trigger.watch.interest_id };
  const watch = slug.replace(/^watch\//, "");
  switch (trigger.type) {
    case "watch":
      return { watch, interest_id, kind: "event", events: [trigger.event.id] };
    case "catch-up":
      return {
        watch,
        interest_id,
        kind: "catch-up",
        events: trigger.events.map(({ event }) => event.id),
      };
    case "source":
      return { watch, interest_id, kind: "source" };
    default:
      return { watch, interest_id, kind: "timer" };
  }
};

/** One agent's runtime in one of its communities, for as long as it is a
 * member there. Edits do not replace it: each job reads the agent as it is
 * when the job starts, and the watches are recompiled only when its attention
 * changes. */
type Runner = {
  /** Whether recovery began before this agent's harness was available. */
  recoveringHarness: boolean;
  /** When a harness delayed during restart could first hear live events. */
  recoveredHarnessAt?: number;
  /** Highest timestamp received before the harness could hear the relay. */
  missedLiveThrough?: number;
  /** Its membership's key. */
  readonly key: AgentKey;
  /** The agent there, as custody signs and reads in that community. */
  readonly member: Membership;
  /** The partition its community's activity is kept under. */
  readonly scope: string;
  /** Every scope its work was begun under. */
  readonly worked: Set<string>;
  /** The registration whose `run` it calls; a new one aborts the in-flight run. */
  type: RegisteredAgentType | undefined;
  protectionRevision: number;
  /** Its type or protection changed since its community was last ready, so
   * a reload in place no longer holds its custody. */
  changed?: true;
  controller: AbortController;
  /** Ends its turns, but not its Attention commands, when aborted. */
  turns: AbortController;
  /** Events waiting to run in each lane, mentions first; due timers are found
   * when a run starts instead. */
  readonly queues: Record<Lane, Job[]>;
  running: boolean;
  /** Each lane's runs in the current minute. */
  readonly rates: Record<Lane, { windowStart: number; admitted: number }>;
  /** Watches catching up now, whose live events wait in `waiting` until they
   * have, so the older events come first. */
  catching: ReadonlySet<string>;
  readonly waiting: Map<string, { jobs: Job[]; bytes: number }>;
  /** Failed history streams keep their deadlines across reconnects. */
  readonly readRetries: Map<
    string,
    { object: AttentionObject; delay: number; failure: WatchReadFailure }
  >;
  /** Watch jobs released from `waiting`, oldest first, going into the queue
   * as it has room. */
  readonly later: Job[];
  /** Events seen. */
  readonly seen: Set<string>;
  /** Events seen in each channel, as many as a reconnect replays of it, so
   * other channels' traffic cannot push out one a replay sends again. Only the
   * `SEEN_CHANNELS` most recently active channels are kept. */
  readonly seenIn: Map<string, Set<string>>;
  /** Mentions it was given, with their times, kept while a read can find
   * them again, and seen as long. Any traffic pushes ids out of the seen
   * sets, which only hold a count, and one pass can read a mention another
   * gave. */
  readonly mentioned: Map<string, number>;
  /** Owner messages plugins delivered as mentions (`deliverMention`), so
   * each reaches the agent once, and never also as a watch. */
  readonly delivered: Set<string>;
  /** Replayed events waiting, oldest first, until the agent has room for the
   * jobs each makes. */
  readonly backlog: PendingEvent[];
  /** A missed event catch-up is still giving out, with delivered and rejected
   * matches retained while its other watches wait. */
  fanning?: { id: string; done: ReadonlySet<string> };
  /** Turns still counted as working, which a change of type waits out. */
  working: number;
  /** Its typing pulses, one per conversation it is working in. */
  readonly typing: Pulses;
  /** A provider/config transition owns the idle runner and pauses its queue. */
  transitioning: boolean;
  /** Watched events whose channel roster is not confirmed yet, by id: they are
   * matched again once it is (see `RunnerHost.member`). */
  readonly held: Map<string, PendingEvent>;
  /** Events each muted-channels watch waits on for the owner's mutes, by
   * slug: its catch-up reads them again though they were seen. Past
   * PENDING_LIMIT, when the last one came instead: its catch-up rereads all
   * it saw until its checkpoint passes that. */
  readonly pending: Map<string, Set<string> | number>;
  /** Classifier jobs of muted-channels watches parked for the mutes. */
  readonly parked: Job[];
  /** Notes plugins left for its next turn, grouped by channel and targeted root. */
  readonly notes: Map<
    string,
    readonly { text: string; root: string | undefined }[]
  >;
  /** Whether native may hold the agent for this copy; true at first, since
   * native outlives a page reload. */
  mayHold: boolean;
  activityClaimed?: boolean;
  /** Advances each time attention is seen off, which voids queued watch work. */
  epoch: number;
  /** Whether a claim has been answered, so `mayHold` is known rather than
   * assumed. */
  asked?: boolean;
  /** Whether the last claim failed, so `mayHold` is false but another copy
   * may not hold the agent either. */
  custodyUnknown?: boolean;
  /** Classified watch events not yet queued or dropped, against
   * CLASSIFY_LIMIT. */
  classifying: number;
  /** Classified jobs not yet queued or dropped, by the Interest they go to.
   * Each holds the queue, rate and Interest room it will take when it
   * passes, so work admitted later cannot drop it. */
  readonly classifyingIn: Map<string, number>;
  /** Lanes running a job now: "mention", or an attention job's Interest. */
  readonly busy: Set<string>;
  /** The job each attention lane in `busy` runs, and when it started. */
  readonly active: Map<string, { job: Job; at: number }>;
  /** Jobs waiting on their classifier, counted in `classifyingIn`: whether
   * its result can still queue, and how to give back the queue and Interest
   * room it holds when it is cancelled. */
  readonly classifyingJobs: Map<Job, { live(): boolean; release(): void }>;
  /** The last classified event's release: results queue in arrival order. */
  classified: Promise<void>;
  compiled?: {
    attention: Agent["attention"];
    watches: readonly CompiledWatch[];
  };
};
/** Whether a runner has a job in a lane or a turn still working. */
const hasWork = (runner: Runner) => runner.busy.size > 0 || runner.working > 0;

/** The session's live connection: `since` is when it last connected, and is
 * absent while it is down; `epoch` counts its connects; `start` is when its
 * listener started, from which live events, replay included, are heard. */
export type Connection = {
  epoch: number;
  start: number;
  /** The prior document's listener boundary, only for mention catch-up. */
  mentionStart?: number;
  since?: number | undefined;
};
/** An agent's community while it is live: one object for as long as its
 * session lasts. */
export type LiveCommunity = {
  readonly session: Pick<RelaySession, "readRemote" | "live" | "attendPending">;
  /** Aborts when the session is replaced, so no work outlives it. */
  readonly controller: AbortController;
  readonly connection: Connection;
};
/** One agent's catch-up, for the community and connect it started under, and
 * for its watches, the attention; any of them changing starts another. The
 * mention pass has no attention: an edit does not change what it reads. */
type Pass = {
  attention?: Agent["attention"];
  community: LiveCommunity;
  epoch: number;
  controller: AbortController;
  done?: boolean;
  /** When it was done, so a stream live does not cover is read again. */
  doneAt?: number;
  failedAt?: number;
};

const liveCovers = (stream: Stream): stream is Stream & { channel: string } =>
  stream.channel !== undefined &&
  stream.kinds.every((kind) => CHANNEL_KINDS.includes(kind));
/** Since when a stream's live route has covered it. A tick advances only a
 * checkpoint read up to that time, so the stream never skips the gap. */
const coveredSince = (stream: Stream, live: ReadonlyMap<string, number>) =>
  liveCovers(stream) ? live.get(stream.channel) : undefined;

/** Streams without continuous live coverage can still receive late events. */
const overlapOf = (live: ReadonlyMap<string, number>) => (stream: Stream) =>
  coveredSince(stream, live) === undefined ? POLL_OVERLAP : 0;

/** Never publish the relay's response text or error cause to plugins. */
function watchReadErrorSummary(error: unknown): string {
  switch (readErrorKind(error)) {
    case "denied":
      return "Channel history access was denied";
    case "invalid-response":
      return "The relay returned invalid channel history";
    case "cancelled":
      return "The channel history read was interrupted";
    default:
      return "Channel history could not be read";
  }
}

/** The key of an agent's mention or watch catch-up pass. */
/** Catch-up lanes, each its own pass: neither mentions nor private mentions
 * wait behind the other's backlog, nor behind watch work. */
const PASSES = ["mentions", "private", "watches"] as const;
type PassLane = (typeof PASSES)[number];
const passOf = (stream: Stream): PassLane =>
  stream.private ? "private" : stream.mentions ? "mentions" : "watches";
const passKey = (agent: AgentKey, lane: PassLane) => `${agent}:${lane}`;
const message = (error: unknown) =>
  String(error instanceof Error ? error.message : error);

/** An agent's membership in a community, which has a runner of its own. */
export type RunnerMember = Readonly<{
  key: AgentKey;
  pubkey: string;
  relay: string;
  type: string;
  protectionRevision?: number | undefined;
  /** The partition its community's activity is kept under. */
  scope: string;
}>;

/** What the runner needs of its host. Each agent it names is a membership,
 * by its key. */
export type RunnerHost = RunnerHandleHost & {
  startupRecovery?: "page" | "restart" | undefined;
  /** Session controls refresh when this copy gains or loses native custody. */
  ownershipChanged?(): void;
  /** A failed watch read set or cleared its retry status. */
  watchReadFailuresChanged(): void;
  transitionChanged?(pubkey: string): void;
  /** The agent, while its community is live to run it in. */
  ready(key: AgentKey): Agent | undefined;
  /** Whether the agent's community is reloading in place: it starts nothing
   * new until ready, but keeps custody and its turn meanwhile. */
  reloading?(key: AgentKey): boolean;
  /** Whether discovery has decided the agent's membership of `channel`. */
  known?(agent: Agent, channel: string): boolean;
  /** Whether the agent's live socket is connected and proven: after a sleep
   * it may still look connected until it answers a probe. */
  online?(agent: Agent): boolean;
  /** Resolves once the agent's live socket answers a fresh probe or
   * reconnects, and the agent's membership of `channel` is known; rejects
   * when `signal` aborts. */
  recheck?(agent: Agent, channel: string, signal: AbortSignal): Promise<void>;
  /** The membership's saved Attention, even while it is disconnected. */
  savedAttention(key: AgentKey): Agent["attention"];
  /** Whether the agent's own read of DMs its owner cannot read is due: false
   * while it backs off, undefined when it has none here. */
  privateMentionsDue?(agent: Agent): boolean | undefined;
  /** Reads the agent's mentions as itself, failing while any DM they are in
   * is only partly known. */
  readPrivateMentions?(
    agent: Agent,
    filter: ReadFilter,
    signal: AbortSignal,
  ): Promise<readonly RelayEvent[]>;
  /** Reads as the agent itself what the owner's session cannot, resolving
   * the channels of what it returns, or undefined when the agent has no read
   * of its own here. */
  readAsAgent?(
    agent: Agent,
    filter: ReadFilter,
    signal: AbortSignal,
  ): Promise<readonly RelayEvent[]> | undefined;
  /** Whether the event is in a DM only the agent, not its owner, can read. */
  ownerHidden?(agent: Agent, event: RelayEvent): boolean;
  /** A profile the agent's community has already read, with no new read. */
  profile?(agent: Agent, pubkey: string): RelayEvent | undefined;
  /** Whether the event's channel is a DM between the agent and one other. */
  dm(agent: Agent, event: RelayEvent): boolean;
  /** Whether the event came as it would have with no watch keeping channels
   * live or looking them up; one heard `live`, or read by catch-up. */
  unattended(agent: Agent, event: RelayEvent, live: boolean): boolean;
  /** Whether the channel is flat, with no threads: a DM of any size or a
   * Solo chat. */
  flat(agent: Agent, channelId: string): boolean;
  /** Its community, while live. */
  community(agent: Agent): LiveCommunity | undefined;
  /** Arms saved composer follow-ups behind these exact interrupted requests. */
  resumeFollowUps?(agent: Agent, turns: Readonly<Record<string, string>>): void;
  /** Settles once the agent's session discovered its channels and confirmed
   * `channels`: false when one could not be confirmed. */
  confirmChannels?(
    agent: Agent,
    channels: readonly string[],
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Whether the owner's choice to resume without asking is still saved:
   * false when it is off or could not be read. */
  autoResumes?(): Promise<boolean>;
  /** False when the agent's session is gone, so nothing was released. */
  abandonFollowUps?(
    agent: Agent,
    turns: Readonly<Record<string, string>>,
  ): boolean | undefined;
  /** Every saved record, whose watches' catch-up progress is kept. */
  records(): readonly AgentRecord[];
  /** Catch-up progress, as saved. */
  checkpoints: {
    read(): Readonly<Record<string, Checkpoint>>;
    /** Rejects when storage refuses it. */
    write(checkpoints: Readonly<Record<string, Checkpoint>>): Promise<void>;
  };
  /** Mention turns working when the page went away, as saved. */
  interrupted: {
    read(): Interrupted;
    /** Saves the agent's turns. Rejects when storage refuses it. */
    write(key: AgentKey, turns: InterruptedTurns): Promise<void>;
    /** This copy began or stopped holding an agent with saved turns. */
    changed(): void;
    /** Turns of the agent resumed without asking. */
    resumed?(key: AgentKey): void;
    /** These agents, with no other turns offered, have turns that failed
     * signed out offered now: they may resume without asking once more. */
    renewed?(keys: readonly AgentKey[]): void;
  };
  /** The partition its community's activity is kept under, while live. */
  scope(agent: Agent): string | undefined;
  /** Whether plugins have finished starting. */
  pluginsSettled(): boolean;
  /** The relay head of `slug` in its attention set, when its attention is on
   * the relay. */
  revision?(key: AgentKey, slug: string): string | undefined;
  /** Whether a change other than timer progress is waiting or saving. Its
   * timers wait for it, since it may rearm, restart or remove one. */
  changing(key: AgentKey): boolean;
  /** Its timers' run state, with progress still being saved. */
  timers(key: AgentKey): Readonly<Record<string, TimerState>>;
  /** Saves a timer pass's progress. Its timers see it at once, and it stays
   * in memory even if the save fails, so a timer does not run again at once. */
  progress(key: AgentKey, progress: TimerProgress): void;
  /** The team sections of its prompt; empty without a team. */
  team(key: AgentKey): string;
  /** When the agent runs on a model route for this turn, given the owner's
   * `pick` for it: what chooses the model and effort of a turn it starts. */
  route?(
    agent: Agent,
    type: RegisteredAgentType,
    trigger: Trigger,
    place: SessionPlace | undefined,
    pick: Readonly<{ model?: string; effort?: string }>,
    signal: AbortSignal,
  ): Promise<((signal: AbortSignal) => Promise<RoutedPick>) | undefined>;
  /** What its next run starts with, from this device's storage only. */
  start(agent: Agent): Start<unknown> | Promise<Start<unknown>>;
  prepareSession?(
    agent: Agent,
    type: RegisteredAgentType,
    trigger: Trigger,
    placement: Readonly<{
      source: AgentSessionSource;
      conversation: AgentSessionSource;
    }>,
    signal: AbortSignal,
  ): Promise<
    | Readonly<{
        session: AgentSessionAssociation;
        context?: string;
        acknowledged(): void;
      }>
    | undefined
  >;
  /** Where a plugin places this top-level mention's reply; see
   * `Agents.registerMentionPlacement`. */
  placeMention?(
    agent: Agent,
    channel: string,
    event: RelayEvent,
    signal: AbortSignal,
  ): Promise<import("./mention-placement").PlacedMention>;
  mentionContext?(
    agent: Agent,
    channel: string,
    event: RelayEvent,
  ): string | undefined;
  routeConversation?(
    agent: Agent,
    type: RegisteredAgentType,
    trigger: Extract<Trigger, { type: "mention" | "plugin" | "attention" }>,
    placement: Readonly<{
      source: AgentSessionSource;
      conversation: AgentSessionSource;
    }>,
    signal: AbortSignal,
    nativePlacement?: true,
    pinNativePlacement?: () => Promise<void> | undefined,
  ): ReturnType<NonNullable<import("./types").Delivery["routeConversation"]>>;
  /** The decisions service that runs classifiers, where there is one. */
  decisions(): Decisions | undefined;
  /** The event's surroundings for the classifier. */
  context(agent: Agent, event: RelayEvent): Promise<ClassifierContext>;
  /** A person's name as the agent's community shows it. */
  displayName(agent: Agent, pubkey: string): string | null;
  /** Signs, reads and claims as each agent; absent where agents cannot run. */
  custody:
    | (NonNullable<RunnerHandleHost["custody"]> &
        Pick<AgentsNative, "claim" | "release">)
    | undefined;
  /** This device's view of each agent's work. */
  activity: LocalAgentActivity;
  /** Whether a mention in `channel` continues the agent's owner's Solo chat,
   * so its turn answers, and shows typing, at channel top level. */
  soloChat(
    agent: Agent,
    channel: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Whether the channel's turns are at its top level (a Solo chat), when
   * its community knows the channel's kind now; undefined when it doesn't. */
  flatChannel?(agent: Agent, channel: string): boolean | undefined;
  woke?(
    key: AgentKey,
    object: AttentionObject,
    events?: readonly RelayEvent[],
  ): void;
  /** A run of the agent ended, with everything it handed to `workingUntil`. */
  finished(key: AgentKey): void;
  /** A harness's title for the conversation a mention started; may name a Solo chat. */
  named(agent: Agent, event: RelayEvent, title: string): void;
};

export class AgentRunners {
  /** Whether each event catch-up read may address its agent, as `unattended`
   * said when it was read: one waiting for room keeps what it arrived as. */
  private readonly readAddressable = new WeakMap<RelayEvent, boolean>();
  private readonly sourceJobs = new Map<Job, string>();
  private readonly failedSources = new WeakSet<AttentionObject>();
  /** Wakes whose failure to start was reported, until one of their turns
   * starts again, so a failing repeat reports once. */
  private readonly reportedWakes = new Set<string>();
  /** Jobs wake_cancel dropped while their classifier ran. */
  private readonly cancelled = new WeakSet<Job>();
  /** The rate window each queued watch job was charged to. */
  private readonly charged = new WeakMap<Job, number>();
  /** A terminal producer retains its registration until every queued turn settles. */
  async completeSource(
    key: AgentKey,
    object: AttentionObject,
    revision: string | undefined,
  ) {
    let remove = false;
    // Its completion is saved here first, as run state: a removal that its
    // attention's store then refuses never runs the producer again.
    await this.host.change(key, (record) => {
      if (record.attention[object.slug] !== object) return record;
      const pending =
        [...this.sourceJobs].some(
          ([job, agent]) => agent === key && job.matched?.object === object,
        ) ||
        this.runners
          .get(key)
          ?.queues.watch.some((job) => job.matched?.object === object);
      remove = !pending && !this.failedSources.has(object);
      return {
        ...record,
        sourceRuns: {
          ...record.sourceRuns,
          [object.slug]: sourceSignature(object),
        },
      };
    });
    if (remove)
      await this.host.change(
        key,
        (record) =>
          record.attention[object.slug] === object
            ? setAttention(record, object.slug, null)
            : record,
        false,
        { slug: object.slug, head: revision },
      );
  }

  private readonly runners = new Map<string, Runner>();
  /** Holds newly joined memberships while their global provider/policy changes. */
  private readonly transitions = new Set<string>();
  /** Voice seats opening or live, by agent key. */
  private readonly seats = new Map<string, number>();
  /** Each agent's last claim or release, which its next waits for. */
  private readonly custody = new Map<string, Promise<void>>();
  /** Agents whose community was live at the last resume. */
  private connected = new Set<string>();
  /** Runners whose custody a reload in place holds, as of `resume`. */
  private reloads = new Set<string>();
  /** Catch-up progress of each watch stream, as saved. */
  private checkpoints: Readonly<Record<string, Checkpoint>>;
  /** Whether `checkpoints` is the record the host read or was given, which it
   * keeps as what is saved and compares with the next: the first change after
   * that copies it, and the rest change the copy. */
  private checkpointsShared = true;
  /** `checkpoints` as last saved, which a restart starts from. */
  private savedCheckpoints: Readonly<Record<string, Checkpoint>>;
  private batchingCheckpoints = false;
  private heardCheckpointDirty = false;
  private checkpointFlushQueued = false;
  private readonly checkpointWrites = new Set<Promise<void>>();
  private checkpointsSavedAt = 0;
  /** Recent positions of live-covered watches, kept in memory until a restart
   * needs to replay a late event from before their normal checkpoints. */
  private readonly restartCoverage = new Map<string, Checkpoint>();
  /** By agent, its catch-up running or last run. */
  private passes = new Map<string, Pass>();
  /** By community, for its connect, when each channel's route was first seen
   * live since it last was not. A route that comes back covers only what is
   * sent after that, not what it missed while down. */
  private liveSince = new WeakMap<
    LiveCommunity,
    { epoch: number; channels: Map<string, number> }
  >();
  /** Streams seen off (their watch disabled or the agent's attention off)
   * since the host started. One turned on starts from then, so it wakes
   * nothing from the time it was off; across a restart, its saved
   * checkpoint, moved while it was off, does the same. */
  private quiet = new Set<string>();
  /** When each stream started in this copy: turned on, added, or shown. A
   * route its watch's channel then gets replays a few minutes from before
   * that, which must not wake it. */
  private started = new Map<string, number>();
  /** Whether startup is over for Attention: plugins have finished starting,
   * or Attention has been shown, since this copy started. */
  private settled = false;
  /** Recovery in progress while the initial plugins load. */
  private startupRecovery: RunnerHost["startupRecovery"];
  /** Whether Attention is still waiting for startup, so neither its checkpoints
   * nor the live events it would hear can be decided yet. */
  private starting() {
    this.settled ||= this.host.attentionShown() || this.host.pluginsSettled();
    return !this.settled;
  }
  /** Whether live events are held until startup ends. */
  private heldForStartup = false;
  /** The agents holding live events until their attention on the relay is
   * read. */
  private heldPending = new Set<AgentKey>();
  /** Mention turns working now, which closing or reloading the app would
   * stop, and those the app left working last time until they are given
   * again or forgotten, as saved. */
  private turns: Interrupted;
  /** The turns the app left working last time, by agent, until the owner
   * forgets them, or resumes them and each agent's are read again. */
  private left: Interrupted;
  /** When each agent's turns a failed read left are read again while the same
   * session stays connected, backing off as catch-up does; a reconnect or a
   * replacement session tries now. */
  private readonly resumeRetries = new Map<
    AgentKey,
    { delay: number; at: number; connection: Connection; epoch: number }
  >();
  /** The turns the app left working last time, as this page started: only
   * Resume gives them again, never a replay or live delivery. */
  private readonly stopped: Interrupted;
  /** The agents whose `left` the owner chose to resume. */
  private resuming = new Set<string>();
  /** Those resuming without asking, as the owner chose in Settings: a turn
   * whose sender can no longer direct the agent, or that is old, is left for
   * the owner to answer. */
  private readonly automatic = new Set<string>();
  /** Failed automatic tries of each agent, until it settles or asks. */
  private readonly autoTries = new Map<string, number>();
  /** Automatic agents a try already gave turns to, and ones a try left
   * turns for the owner, until the agent settles. */
  private readonly autoKept = new Set<string>();
  private readonly autoAsked = new Set<string>();
  /** Agents whose follow-ups wait for their stopped turns, as given then. */
  private readonly followUpHolds = new Map<string, Agent>();
  /** Turns that failed as their harness was signed out: they stay saved, as
   * if the app closed, and join `left` once the harness can sign in again
   * (`AgentType.credentialsRenewed`) or a later turn of the agent works. */
  private readonly signedOut = new Map<
    AgentKey,
    { ids: Set<string>; at: number; type: string | undefined }
  >();
  /** Those offered so, for the notice's wording. */
  private readonly offeredSignedIn = new Set<string>();
  private readonly renewals = new Map<RegisteredAgentType, () => void>();
  private turnCount = 0;
  /** Per pubkey: native custody is one lock for an agent in every
   * community. */
  private readonly custodyLosses = new Map<string, number>();
  private workingNow = false;
  private startHolds = 0;
  private restartHeld = false;
  private pendingWakeClaims = 0;
  private readonly workingListeners = new Set<() => void>();
  constructor(private readonly host: RunnerHost) {
    this.startupRecovery = host.startupRecovery;
    this.checkpoints = this.savedCheckpoints = host.checkpoints.read();
    this.turns = this.left = this.stopped = host.interrupted.read();
  }

  /** Whether any agent has a job in a lane or a turn still working. */
  isWorking() {
    return this.workingNow;
  }
  /** Work already admitted, including live jobs waiting behind catch-up. */
  hasPendingWork() {
    return (
      this.pendingWakeClaims > 0 ||
      [...this.runners.values()].some(
        (runner) =>
          hasWork(runner) ||
          runner.classifying > 0 ||
          runner.later.length > 0 ||
          runner.waiting.size > 0 ||
          runner.queues.mention.length > 0 ||
          runner.queues.watch.length > 0,
      )
    );
  }
  /** An admitted wake can leave a durable claim even before its turn queues. */
  holdWakeClaim() {
    if (this.restartHeld) return null;
    this.pendingWakeClaims++;
    return () => {
      this.pendingWakeClaims--;
    };
  }
  /** Pauses starts during an install while new work can still queue. */
  holdStarts() {
    this.startHolds++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--this.startHolds > 0) return;
      for (const runner of this.runners.values()) void this.drain(runner);
    };
  }
  /** Freezes relay progress and refuses new wakes until Quit or release. */
  async holdForRestart() {
    if (this.restartHeld || this.hasPendingWork()) return null;
    this.restartHeld = true;
    const releaseStarts = this.holdStarts();
    for (const pass of this.passes.values()) pass.controller.abort();
    this.passes.clear();
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      this.restartHeld = false;
      // Repair the gap before the live routes can advance the checkpoints.
      this.liveSince = new WeakMap();
      for (const runner of this.runners.values()) this.admit(runner);
      this.catchUp(false);
      if (this.heardCheckpointDirty) this.saveCheckpoints();
      releaseStarts();
    };
    try {
      // The storage baseline can include optimistic changes from these writes.
      for (const result of await Promise.allSettled(this.checkpointWrites)) {
        if (result.status === "rejected") throw result.reason;
      }
      for (const [key, { read: _, ...recent }] of this.restartCoverage) {
        const checkpoint = this.checkpoints[key];
        if (
          checkpoint &&
          !checkpoint.hidden &&
          recent.through < checkpoint.through
        )
          this.changeCheckpoints()[key] = recent;
      }
      await this.writeCheckpoints();
    } catch (error) {
      release();
      throw error;
    }
    return release;
  }
  /** The plugins whose agent types have a job in a lane or a turn working. */
  workingPlugins() {
    const plugins = new Set<string>();
    for (const runner of this.runners.values())
      if (runner.type && hasWork(runner)) plugins.add(runner.type.pluginId);
    return plugins;
  }
  /** Whether an agent holds a voice seat, opening or live. */
  inVoiceCall() {
    return this.seats.size > 0;
  }
  subscribeWorking(listener: () => void) {
    this.workingListeners.add(listener);
    return () => void this.workingListeners.delete(listener);
  }
  private noteWorking() {
    const working = [...this.runners.values()].some(hasWork);
    if (working === this.workingNow) return;
    this.workingNow = working;
    for (const listener of this.workingListeners) listener();
  }

  /** Agents with turns the app left working last time, until the owner
   * resumes or forgets them. */
  interrupted(): ReadonlySet<string> {
    return new Set(
      Object.keys(this.left).filter((key) => !this.resuming.has(key)),
    );
  }
  /** Whether a change of harness stopped some of `key`'s interrupted turns. */
  interruptedBySwitch(key: AgentKey) {
    return Object.values(this.left[key] ?? {}).some(interruptedBySwitch);
  }
  /** Whether `key`'s interrupted turns failed as their harness signed out. */
  interruptedBySignIn(key: AgentKey) {
    return Object.keys(this.left[key] ?? {}).some((id) =>
      this.offeredSignedIn.has(`${key}:${id}`),
    );
  }
  /** The mentions the app left `key` working on, each with its channel or
   * "" without one. */
  interruptedTurns(key: AgentKey): Readonly<Record<string, string>> {
    return interruptedChannels(this.left[key]);
  }
  /** Gives each of `keys` again the turns it was left working on, once
   * its community is connected. `automatic` gives only the turns that may
   * resume without asking (`autoResumable`); the others wait for the owner. */
  resumeInterrupted(keys: readonly AgentKey[], automatic = false) {
    for (const key of keys) {
      this.resuming.add(key);
      if (automatic) this.automatic.add(key);
      else this.automatic.delete(key);
    }
    this.holdFollowUps(keys);
    for (const runner of this.runners.values()) this.resumeTurns(runner);
  }
  /** Follow-ups queued in the chats of `keys`' stopped turns wait for those
   * turns, until each settles or is forgotten: seeded for every agent of one
   * decision before any reads. */
  holdFollowUps(keys: readonly AgentKey[], chats?: ReadonlySet<string>) {
    for (const key of keys) {
      const agent = this.host.agent(key);
      const turns = Object.fromEntries(
        Object.entries(interruptedChannels(this.left[key])).filter(
          ([, channel]) => !chats || chats.has(channel),
        ),
      );
      if (!agent || !Object.keys(turns).length) continue;
      if (!this.runners.get(key)?.type?.resumes) continue;
      this.followUpHolds.set(key, agent);
      this.host.resumeFollowUps?.(agent, turns);
    }
  }
  /** Follow-ups queued in `chats` before the restart wait for the owner's
   * Send instead of going once another agent's turn there ends: `keys`'
   * stopped turns there still ask. */
  pauseFollowUps(keys: readonly AgentKey[], chats: ReadonlySet<string>) {
    for (const key of keys) {
      const agent = this.host.agent(key);
      const turns = Object.fromEntries(
        Object.entries(interruptedChannels(this.left[key])).filter(
          ([, channel]) => chats.has(channel),
        ),
      );
      if (agent && Object.keys(turns).length)
        this.host.abandonFollowUps?.(agent, turns);
    }
  }
  /** Lets follow-ups go that waited for `key`'s turns still unanswered, as
   * this copy will not resume or forget them: the agent is gone, or another
   * copy holds it now. */
  private releaseFollowUps(key: AgentKey) {
    const agent = this.followUpHolds.get(key);
    const turns = this.left[key];
    if (!agent) return;
    if (
      !turns ||
      this.host.abandonFollowUps?.(agent, interruptedChannels(turns)) !== false
    )
      this.followUpHolds.delete(key);
  }
  /** How many times another copy was confirmed to hold `key`'s agent:
   * work started before a change may be stale even if this copy holds it
   * again. */
  custodyGeneration(key: AgentKey) {
    return this.custodyLosses.get(pubkeyOf(key)) ?? 0;
  }
  /** Another copy holds the agent now, in every community, and may run its
   * turns: none resumes without asking, read in flight or waiting. */
  private lostTo(pubkey: string) {
    this.custodyLosses.set(pubkey, (this.custodyLosses.get(pubkey) ?? 0) + 1);
    // Turns kept for a sign-in are offered now, as a restart would offer
    // them: held again, they are checked against what is saved like any
    // interrupted turn, before this copy saves the agent's turns again.
    const kept = [...this.signedOut.keys()].filter(
      (key) => pubkeyOf(key) === pubkey,
    );
    if (kept.length) this.renewed(kept);
    const keys = new Set([
      ...Object.keys(this.left),
      ...this.resuming,
      ...this.automatic,
      ...this.autoTries.keys(),
      ...this.resumeRetries.keys(),
      ...this.autoKept,
      ...this.autoAsked,
    ]);
    for (const key of keys)
      if (pubkeyOf(key as AgentKey) === pubkey) this.forgetResume(key);
  }
  /** Drops the choice to resume `key`'s turns, as another copy holds it
   * now and may run them: if this copy holds it again, the notice asks. */
  private forgetResume(key: AgentKey) {
    this.resuming.delete(key);
    this.automatic.delete(key);
    this.autoTries.delete(key);
    this.resumeRetries.delete(key);
    this.autoKept.delete(key);
    this.autoAsked.delete(key);
  }
  /** Forgets the turns the app left `keys` working on last time. */
  dismissInterrupted(keys: readonly AgentKey[]) {
    for (const key of keys) {
      const { [key]: turns, ...rest } = this.left;
      if (!turns || !this.runs(key)) continue;
      const agent = this.host.agent(key);
      if (agent)
        this.host.abandonFollowUps?.(agent, interruptedChannels(turns));
      this.unmark(key, Object.keys(turns));
      this.left = rest;
    }
  }

  /** Keeps one runner for each saved agent: a deleted one's is retired, and a
   * replaced type aborts its run. Hiding Attention voids the watch work it
   * queued, even if it is shown again before that work would run. */
  reconcile(
    identities: readonly RunnerMember[],
    types: ReadonlyMap<string, RegisteredAgentType>,
  ) {
    for (const [key, runner] of this.runners)
      if (!identities.some((identity) => identity.key === key)) {
        this.retire(runner);
        this.runners.delete(key);
      }
    for (const identity of identities) {
      const type = types.get(identity.type);
      const runner = this.runners.get(identity.key);
      if (runner && !this.host.attentionShown()) {
        runner.epoch++;
        this.dropWatchWork(runner);
      }
      if (!runner) this.runners.set(identity.key, this.runner(identity, type));
      else if (
        runner.type !== type ||
        runner.protectionRevision !== (identity.protectionRevision ?? 0)
      ) {
        runner.protectionRevision = identity.protectionRevision ?? 0;
        if (!this.host.ready(identity.key)) runner.changed = true;
        this.endRuns(runner);
        runner.type = type;
        if (type?.run && runner.recoveringHarness) {
          if (this.startupRecovery === "restart")
            runner.recoveredHarnessAt = seconds();
          runner.recoveringHarness = false;
        }
        void this.drain(runner);
      }
    }
    // Kept turns wait for the harness their agents run on now.
    if (this.signedOut.size) {
      this.switchSignedOut();
      this.listenForRenewals();
    }
  }
  /** Resumes runners whose queue paused while their community was not live,
   * and claims or releases each agent as its community goes live or not, so
   * another host takes over without waiting for an event or tick. `ready` is
   * the agents whose community is live now. */
  resume(ready: ReadonlySet<string>) {
    const connected = new Set<string>();
    const reloads = new Set<string>();
    for (const runner of this.runners.values()) {
      const retained =
        ready.has(runner.key) &&
        !this.host.ready(runner.key) &&
        this.retained(runner);
      const live =
        ready.has(runner.key) && (!!this.host.ready(runner.key) || retained);
      if (live) connected.add(runner.key);
      if (retained) reloads.add(runner.key);
      else if (!live && this.reloads.has(runner.key)) {
        // A reload that settles without its community ends the turns it kept
        // before custody goes, so no other copy takes over one still running.
        this.endRuns(runner);
      }
      if (
        runner.queues.mention.length ||
        runner.queues.watch.length ||
        live !== this.connected.has(runner.key)
      )
        void this.drain(runner);
    }
    this.connected = connected;
    this.reloads = reloads;
  }
  /** Whether a reload in place holds the runner's custody: only while its
   * type and protection are those it had when its community was last ready. */
  private retained(runner: Runner) {
    return !runner.changed && !!this.host.reloading?.(runner.key);
  }
  /** Wakes each runner, which starts any timer that is due. */
  tick() {
    for (const key of this.runners.keys()) this.wake(key);
  }
  /** Wakes the agent's runner, as when the changes its timers wait for are
   * saved: one due meanwhile starts now, not at the next tick. */
  wake(key: AgentKey) {
    const runner = this.runners.get(key);
    if (!runner) return;
    this.admit(runner);
    void this.drain(runner);
  }
  /** Queues a plugin's wake in the agent's mention lane. Throws when this
   * copy does not run the agent, or the lane is full. */
  /** Delivers one of the owner's own messages to the agent as if the owner
   * had tagged it: an ordinary mention from then on, placed like any other.
   * Nothing is published. The caller checked the event is the owner's,
   * signed. */
  deliverMention(
    key: AgentKey,
    event: RelayEvent,
    channelId: string,
    note: string | undefined,
  ): MentionDelivery {
    const runner = this.runners.get(key);
    const agent = this.host.ready(key);
    if (!runner || !this.runs(key) || !agent)
      return { status: "dropped", reason: "unavailable" };
    if (event.pubkey !== agent.owner)
      return { status: "dropped", reason: "not-owner" };
    if (addressedTo(event, agent.pubkey))
      return { status: "dropped", reason: "tagged" };
    if (runner.mentioned.has(event.id) || runner.delivered.has(event.id))
      return { status: "dropped", reason: "delivered" };
    // Even when a watch already woke it for this message: like a tag, the
    // mention is owed a reply, which a watch turn never is.
    const queued =
      !this.restartHeld &&
      this.enqueue(runner, {
        trigger: { type: "mention", event },
        channelId,
        ...(note ? { note } : {}),
      });
    // Refused: a later try may still deliver it.
    if (!queued) {
      runner.mentioned.delete(event.id);
      return { status: "dropped", reason: "busy" };
    }
    remember(runner.delivered, event.id);
    return { status: "delivered" };
  }
  /** Where an addressed turn lives, by `placeOf`; undefined when it has no
   * conversation, or the channel's kind can't be read and the harness is
   * left to decide by the same rule. */
  private async placeTurn(
    agent: Agent,
    job: Job,
    placement: import("./mention-placement").MentionPlacement | undefined,
    signal: AbortSignal,
  ) {
    const { trigger } = job;
    if (
      trigger.type !== "mention" &&
      trigger.type !== "plugin" &&
      trigger.type !== "attention"
    )
      return undefined;
    const channel = turnChannel(
      trigger,
      job.channelId ? { channelId: job.channelId } : {},
    );
    if (!channel) return undefined;
    signal.throwIfAborted();
    const flat = this.host.flatChannel?.(agent, channel);
    return flat === undefined
      ? undefined
      : placeOf(trigger, channel, flat, placement);
  }
  wakeIn(key: AgentKey, trigger: PluginTrigger) {
    const runner = this.runners.get(key);
    if (!runner || !this.runs(key) || !this.host.ready(key))
      throw new Error("This copy of Buzz does not run that agent");
    if (
      this.restartHeld ||
      !this.enqueue(runner, { trigger, channelId: trigger.channel })
    )
      throw new Error("The agent is busy and could not take this wake");
  }
  wakeGuarded(
    key: AgentKey,
    trigger: PluginTrigger,
    options: GuardedWakeOptions &
      Readonly<{ durable?: { custodyGeneration: number } }>,
    availability: () => WakeAvailability,
    lifetime: AbortSignal,
  ): Promise<GuardedWakeOutcome> {
    const runner = this.runners.get(key);
    if (!runner || !this.runs(key) || !this.host.ready(key))
      return Promise.resolve({ status: "dropped", reason: "unavailable" });
    if (runner.type?.supportsGuardedWake !== true)
      return Promise.resolve({ status: "dropped", reason: "refused" });
    const controller = runner.controller.signal;
    return new Promise((resolve) => {
      let outcome: GuardedWakeOutcome | undefined;
      const signals = [
        controller,
        lifetime,
        ...(options.signal ? [options.signal] : []),
      ];
      const finish = (result: GuardedWakeOutcome) => {
        if (outcome) return;
        outcome = result;
        for (const signal of signals)
          signal.removeEventListener("abort", cancel);
        if (result.status !== "delivered") {
          const index = runner.queues.mention.indexOf(job);
          if (index >= 0) runner.queues.mention.splice(index, 1);
          job.work?.remove();
        }
        resolve(result);
      };
      const drop = (reason: WakeDropReason = "refused") =>
        finish({ status: "dropped", reason });
      const state = (): WakeAvailability => {
        const lostCustody =
          options.durable &&
          options.durable.custodyGeneration !== this.custodyGeneration(key);
        return controller.aborted ||
          lifetime.aborted ||
          lostCustody ||
          !this.runs(key)
          ? "unavailable"
          : availability();
      };
      const canCheck = (state: WakeAvailability) => {
        if (
          state === "unavailable" ||
          (state === "reconnecting" && !options.durable)
        ) {
          drop("unavailable");
          return false;
        }
        if (!options.signal?.aborted) return true;
        drop(state === "available" ? "aborted" : "unavailable");
        return false;
      };
      const current = (beforeHandoff = true) => {
        if (outcome && outcome.status !== "delivered") return false;
        try {
          const before = state();
          if (!canCheck(before)) return false;
          const valid = options.current();
          const after = state();
          if (!canCheck(after)) return false;
          const reconnecting =
            before === "reconnecting" || after === "reconnecting";
          if (valid === true && !reconnecting) return true;
          if (beforeHandoff && (valid === true || valid === "pending"))
            finish({ status: "pending" });
          else drop("stale");
        } catch {
          drop("guard-error");
        }
        return false;
      };
      const job: Job = {
        trigger,
        channelId: trigger.channel,
        guardedWake: {
          current,
          accepted: () => finish({ status: "delivered" }),
          drop,
          settle: () => {
            // Cleanup can follow a transport attempt with no handoff result.
            current(false);
            drop();
          },
        },
      };
      const cancel = () => {
        // An active harness owns its last guard and transport handoff. Let it
        // settle that race; only work still in this queue can be removed here.
        if (runner.queues.mention.includes(job)) current();
      };
      for (const signal of signals)
        signal.addEventListener("abort", cancel, { once: true });
      if (!current()) return;
      if (
        !this.restartHeld &&
        this.enqueue(runner, job, options.durable ? "defer" : "drop")
      )
        return;
      if (options.durable) finish({ status: "pending" });
      else drop();
    });
  }
  wakeSource(
    key: AgentKey,
    trigger: Extract<Trigger, { type: "source" }>,
    object: AttentionObject,
    sourceCurrent: () => boolean,
    /** The relay head its producer's run started from: a job it emits
     * after the watch was replaced still removes only the old one. */
    revision: string | undefined,
  ) {
    const runner = this.runners.get(key);
    if (!runner || !this.runs(key) || !this.host.ready(key))
      throw new Error("This copy of Buzz does not run that agent");
    if (this.restartHeld)
      throw new Error("The agent is busy and could not take this wake");
    const job = {
      trigger,
      matched: {
        object,
        epoch: runner.epoch,
        revision,
      },
      sourceCurrent,
    };
    const agent = this.host.ready(key) as Agent;
    const accepted = trigger.watch.classifier
      ? this.classified(runner, agent, job)
      : this.enqueue(runner, job);
    if (!accepted)
      throw new Error("The agent is busy and could not take this wake");
  }

  /** Whether this copy runs the agent: its type can run it, and no other
   * copy of the app holds it. */
  runs(key: AgentKey) {
    const runner = this.runners.get(key);
    return !!runner?.type?.run && !!runner.asked && runner.mayHold;
  }
  /** Leaves `text` for the agent's next turn in this conversation, while this copy
   * runs it. */
  note(key: AgentKey, channelId: string, text: string, root?: string) {
    const runner = this.runners.get(key);
    if (!runner || !this.runs(key)) return false;
    runner.notes.set(channelId, [
      ...(runner.notes.get(channelId) ?? []),
      // A plugin's note cannot pose as the turn's event or steer section.
      { text: unframed(text), root },
    ]);
    return true;
  }
  private assertProtected(
    agent: Agent,
    type: RegisteredAgentType,
    handle: AgentHandle,
  ) {
    if (!agent.protection) return;
    if (!type.protection || !handle.protection)
      throw new Error(
        type.protectionUnavailable ??
          "This runtime does not support the agent's protection policy",
      );
    handle.protection.assertAvailable();
  }
  /** Resolve voice exactly as a text launch; the owning plugin retains its handle. */
  async openVoice(
    seat: AgentVoicePipe,
    voice: NonNullable<AgentType["voice"]>,
    pluginId?: string,
  ) {
    const end = this.reserveVoice(seat.agent.key);
    // The host aborts the seat's signal when its call ends.
    seat.signal.addEventListener("abort", end, { once: true });
    try {
      return await this.connectVoice(seat, voice, pluginId);
    } catch (error) {
      end();
      throw error;
    }
  }
  /** Counts a voice seat from before its call opens, so a restart refuses
   * it; refused while the agent restarts or changes type. Returns its end. */
  reserveVoice(key: AgentKey) {
    const pubkey = this.runners.get(key)?.member.pubkey;
    if (pubkey && this.transitions.has(pubkey))
      throw new Error("This agent is restarting or changing provider");
    this.seats.set(key, (this.seats.get(key) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (this.seats.get(key) ?? 1) - 1;
      if (left) this.seats.set(key, left);
      else this.seats.delete(key);
    };
  }
  private async connectVoice(
    seat: AgentVoicePipe,
    voice: NonNullable<AgentType["voice"]>,
    pluginId?: string,
  ) {
    const agent = this.host.ready(seat.agent.key);
    const handle = agent && this.handle(agent.key, pluginId);
    const type = this.runners.get(seat.agent.key)?.type;
    if (!agent || !handle || !type)
      throw new Error("This agent is no longer running");
    // Huddle seats close on protectionRevision changes, so this gate is reapplied.
    this.assertProtected(agent, type, handle);
    const start = await this.host.start(agent);
    if (!start.ok) throw new Error(start.reason);
    const team = this.host.team(agent.key);
    seat.signal.throwIfAborted();
    const ownerName = this.host.displayName(agent, agent.owner) ?? agent.owner;
    return voice({
      ...seat,
      agent,
      config: start.config,
      revisions: start.revisions,
      ...(start.synced && { synced: start.synced }),
      ...(team && { team }),
      async transcript(speaker, text) {
        if (seat.signal.aborted || !text.trim()) return;
        const name = speaker === "owner" ? ownerName : agent.name;
        await handle.publish(
          {
            kind: 9,
            content: `${name} (transcribed by ${agent.name}): ${text}`,
            tags: [["h", seat.conversation.channelId]],
          },
          () => seat.signal.throwIfAborted(),
        );
      },
    });
  }
  /** The agent's handle outside any run, while this copy runs it with a
   * type of `pluginId` when specified, not changing it, and its community is live. Each
   * call through the handle checks that again, so a kept handle stops
   * working while it no longer holds, and for good once the agent's type
   * or its plugin is replaced. `run` adds what only the agent itself gets,
   * such as device settings, for a connection that acts as the agent. */
  handle(key: AgentKey, pluginId?: string, run = false) {
    const held = () => {
      const runner = this.runners.get(key);
      // A reload in place keeps the handle; its calls wait for the session.
      const agent =
        this.host.ready(key) ??
        (runner && this.retained(runner) ? this.host.agent(key) : undefined);
      return runner?.type &&
        (pluginId === undefined || runner.type.pluginId === pluginId) &&
        !runner.transitioning &&
        agent &&
        this.runs(key)
        ? { runner, agent }
        : undefined;
    };
    const now = held();
    if (!now) return;
    const { runner, agent } = now;
    const { signal } = runner.controller;
    return guarded(this.handleFor(runner, agent, run), () => {
      if (signal.aborted || held()?.runner !== runner)
        throw new Error(
          `${agent.name} no longer runs here as this plugin's agent; ask for its handle again`,
        );
    });
  }
  /** Process liveness is independent of the temporary pause on handle calls
   * during a harness switch. The runner signal still retires the command when
   * the saved type, plugin, or protection changes. */
  attentionCommandCurrent(key: AgentKey) {
    const runner = this.runners.get(key);
    const signal = runner?.controller.signal;
    return () =>
      signal?.aborted === false &&
      this.runners.get(key) === runner &&
      this.runs(key) &&
      !!this.host.ready(key) &&
      this.host.attentionShown();
  }
  /** Whether another copy of the app runs an agent this one could. */
  yielded(key: AgentKey) {
    const runner = this.runners.get(key);
    return !!runner?.type?.run && !runner.mayHold && !!this.host.ready(key);
  }
  /** Whether a turn of the agent is working now, in any community it is in. */
  answering(key: AgentKey) {
    const pubkey = this.runners.get(key)?.member.pubkey;
    return [...this.runners.values()].some(
      (runner) => runner.member.pubkey === pubkey && runner.working,
    );
  }
  /** Whether a change of type holds the agent's runner now. */
  transitioning(key: AgentKey) {
    return this.runners.get(key)?.transitioning === true;
  }
  /** Session mutations require a current, successful native custody check. */
  async control<T>(key: AgentKey, change: () => Promise<T>): Promise<T> {
    const runner = this.runners.get(key);
    if (
      !runner ||
      !(await this.claimForRetype(runner)) ||
      this.runners.get(key) !== runner ||
      runner.transitioning ||
      !this.host.ready(key)
    )
      throw new Error(
        "Use session controls in the Buzz app that runs this agent.",
      );
    return change();
  }
  /** Runs `change` while a change of type holds the agent's runners, in
   * every community it is in, as its type is theirs: no turn starts
   * meanwhile, and their queues resume after. Refused unless this copy of
   * the app holds the agent, and while a turn is working unless `interrupts`,
   * when `change` may end them with `stopTurns`. */
  retype<T>(
    key: AgentKey,
    name: string,
    change: () => Promise<T>,
    interrupts = false,
  ) {
    return this.hold(key, change, {
      busy: () => `${name} is answering; change its type when it finishes`,
      interrupts,
      absent:
        "This agent is not running in this copy of Buzz. Change its provider in the Buzz app that runs it.",
      changing: `${name}'s provider is already changing`,
      elsewhere:
        "Another copy of Buzz is running this agent. Change its provider there, or quit that copy of Buzz and try again.",
    });
  }
  /** Runs `change`, which stops the agent's processes, as `retype` holds it,
   * and also refused while it has a voice seat opening or live. */
  restart<T>(key: AgentKey, name: string, change: () => Promise<T>) {
    return this.hold(key, change, {
      busy: (pubkey) =>
        this.inCall(pubkey)
          ? `${name} is in a call; restart it when the call ends`
          : `${name} is answering; restart it when it finishes`,
      absent:
        "This agent is not running in this copy of Buzz. Restart it in the Buzz app that runs it.",
      changing: `${name} is already restarting or changing provider`,
      elsewhere:
        "Another copy of Buzz is running this agent. Restart it there, or quit that copy of Buzz and try again.",
      call: true,
    });
  }
  /** Stops the turns the agent is working on, in every community it is in. */
  stopTurns(key: AgentKey) {
    const pubkey = this.runners.get(key)?.member.pubkey;
    for (const runner of this.runners.values())
      if (runner.member.pubkey === pubkey && runner.working) {
        runner.turns.abort();
        runner.turns = new AbortController();
      }
  }
  private inCall(pubkey: string) {
    return [...this.runners.values()].some(
      (runner) => runner.member.pubkey === pubkey && this.seats.has(runner.key),
    );
  }
  private async hold<T>(
    key: AgentKey,
    change: () => Promise<T>,
    refusals: Readonly<{
      busy: (pubkey: string) => string;
      absent: string;
      changing: string;
      elsewhere: string;
      call?: boolean;
      interrupts?: boolean;
    }>,
  ): Promise<T> {
    const runner = this.runners.get(key);
    const held = [...this.runners.values()].filter(
      (other) => other.member.pubkey === runner?.member.pubkey,
    );
    const busy = () =>
      (!refusals.interrupts && held.some((other) => other.working)) ||
      (!!refusals.call && !!runner && this.inCall(runner.member.pubkey));
    if (busy()) throw new Error(refusals.busy(runner?.member.pubkey ?? ""));
    if (!runner) throw new Error(refusals.absent);
    const pubkey = runner.member.pubkey;
    if (
      this.transitions.has(pubkey) ||
      held.some((other) => other.transitioning)
    )
      throw new Error(refusals.changing);
    this.transitions.add(pubkey);
    for (const other of held) other.transitioning = true;
    try {
      if (!(await this.claimForRetype(runner)))
        throw new Error(refusals.elsewhere);
      if (busy()) throw new Error(refusals.busy(pubkey));
      return await change();
    } finally {
      this.transitions.delete(pubkey);
      for (const other of this.runners.values())
        if (other.member.pubkey === pubkey) other.transitioning = false;
      // Let a newer synced harness reserve all memberships before work drains.
      this.host.transitionChanged?.(pubkey);
      for (const other of this.runners.values())
        if (other.member.pubkey === pubkey) void this.drain(other);
    }
  }
  /** Retires every runner, as when the host stops. */
  clear() {
    if (this.heardCheckpointDirty) this.saveCheckpoints();
    for (const runner of this.runners.values()) this.retire(runner);
    this.runners.clear();
    for (const off of this.renewals.values()) off();
    this.renewals.clear();
  }

  private runner(
    { key, pubkey, relay, scope, protectionRevision }: RunnerMember,
    type: RegisteredAgentType | undefined,
  ): Runner {
    return {
      key,
      member: { pubkey, relay },
      scope,
      worked: new Set(),
      type,
      recoveringHarness: !!this.startupRecovery && !type?.run,
      protectionRevision: protectionRevision ?? 0,
      controller: new AbortController(),
      turns: new AbortController(),
      queues: { mention: [], watch: [] },
      running: false,
      rates: {
        mention: { windowStart: 0, admitted: 0 },
        watch: { windowStart: 0, admitted: 0 },
      },
      catching: new Set(),
      waiting: new Map(),
      readRetries: new Map(),
      later: [],
      seen: new Set(),
      seenIn: new Map(),
      mentioned: new Map(),
      delivered: new Set(),
      backlog: [],
      working: 0,
      typing: new Map(),
      transitioning: this.transitions.has(pubkey),
      held: new Map(),
      pending: new Map(),
      parked: [],
      notes: new Map(),
      mayHold: true,
      epoch: 0,
      classifying: 0,
      classifyingIn: new Map(),
      busy: new Set(),
      active: new Map(),
      classifyingJobs: new Map(),
      classified: Promise.resolve(),
    };
  }
  private passUnderway(runner: Runner, lane: PassLane) {
    const pass = this.passes.get(passKey(runner.key, lane));
    return !!pass && !pass.done && !pass.failedAt;
  }
  /** Stops the runner's turns and kept handles, leaving it ready for more. */
  private endRuns(runner: Runner) {
    runner.controller.abort();
    runner.controller = new AbortController();
  }
  /** Clears the runner's activity in every scope its work was kept under,
   * which an agent connected as itself may not share with its runner. */
  private clearActivity(runner: Runner) {
    for (const scope of new Set([runner.scope, ...runner.worked]))
      this.host.activity.clear(scope, runner.member.pubkey);
  }
  private retire(runner: Runner) {
    this.releaseFollowUps(runner.key);
    for (const lane of PASSES) {
      const key = passKey(runner.key, lane);
      this.passes.get(key)?.controller.abort();
      this.passes.delete(key);
    }
    this.clearActivity(runner);
    this.dropMentions(runner, true);
    this.dropWatchWork(runner);
    runner.held.clear();
    runner.backlog.length = 0;
    runner.controller.abort();
  }
  /** The runner's event watches for the agent's current attention. */
  private watches(runner: Runner, agent: Agent) {
    if (runner.compiled?.attention === agent.attention)
      return runner.compiled.watches;
    const watches: CompiledWatch[] = [];
    for (const object of Object.values(agent.attention)) {
      const watch = object.value;
      if (
        watch.type !== "event" ||
        !watch.enabled ||
        interestPaused(agent.attention, watch.interest_id)
      )
        continue;
      const interest = agent.attention[`interest/${watch.interest_id}`]?.value;
      watches.push({
        slug: object.slug,
        watch,
        ...(interest?.type === "interest" ? { interest } : {}),
      });
    }
    runner.compiled = { attention: agent.attention, watches };
    return watches;
  }

  /** Gives a community's live events, and replayed ones from `since` on, to
   * the agents in it. */
  dispatch(batch: LiveBatch, heard: (agent: Agent) => boolean, since: number) {
    this.batchCheckpoints(() => {
      for (const runner of this.runners.values()) {
        const agent = this.host.ready(runner.key);
        if (!agent || !heard(agent)) continue;
        if (!runner.type?.run) {
          if (this.startupRecovery === "restart" && runner.recoveringHarness) {
            for (const event of batch.events) {
              if (!batch.replay || event.created_at >= since)
                runner.missedLiveThrough = Math.max(
                  runner.missedLiveThrough ?? 0,
                  event.created_at,
                );
            }
          }
          continue;
        }
        // An earlier slice may have filled the queue before a rate window
        // opened. Give that work room before filling it with this slice.
        if (
          batch.replay &&
          runner.backlog.length &&
          runner.backlog.length + batch.events.length > BACKLOG_LIMIT
        ) {
          this.admit(runner);
          if (runner.controller.signal.aborted) continue;
        }
        let overflow = 0;
        for (const event of batch.events) {
          if (batch.replay && event.created_at < since) continue;
          if (!batch.replay && !this.restartHeld) {
            this.hear(runner, agent, event, batch.channelId);
            continue;
          }
          const channel = event.tags.find((tag) => tag[0] === "h")?.[1];
          if (this.hasSeen(runner, event.id, channel)) continue;
          if (runner.backlog.length >= BACKLOG_LIMIT) {
            overflow++;
            continue;
          }
          this.markSeen(runner, event.id, channel);
          if (this.isOwn(agent, event)) continue;
          // While restarting, keep live events here too. Relay catch-up must
          // still find them if Quit wins before the backlog can run.
          runner.backlog.push({
            event,
            ...(batch.channelId ? { channelId: batch.channelId } : {}),
            addressable: this.host.unattended(agent, event, true),
            ...(batch.replay && { replay: true }),
          });
        }
        if (overflow)
          console.warn(
            `Agent ${agent.name} left ${overflow} replayed events for later`,
          );
        if (batch.replay) this.admit(runner);
      }
    });
  }
  /** The agent's watches whose streams started after a replayed `event`.
   * Asked as it is admitted: an attention change starts its streams in the
   * same call that saves it, before anything is admitted again. */
  private before(runner: Runner, agent: Agent, event: RelayEvent) {
    return new Set(
      this.watches(runner, agent).flatMap(({ slug, watch }) => {
        const started = this.started.get(
          streamOf(runner.key, { slug, watch, event }),
        );
        return started !== undefined && event.created_at < started
          ? [slug]
          : [];
      }),
    );
  }
  private hasSeen(runner: Runner, id: string, channel: string | undefined) {
    return (
      runner.seen.has(id) ||
      runner.mentioned.has(id) ||
      (!!channel && !!runner.seenIn.get(channel)?.has(id))
    );
  }
  /** An agent never hears itself. */
  private isOwn(agent: Agent, event: RelayEvent) {
    return event.pubkey === agent.pubkey;
  }
  private markSeen(runner: Runner, id: string, channel: string | undefined) {
    bounded(runner.seen, id);
    if (!channel) return;
    const ids = runner.seenIn.get(channel) ?? new Set<string>();
    // Moved to the newest end, so the quietest channel is forgotten first.
    runner.seenIn.delete(channel);
    runner.seenIn.set(channel, ids);
    bounded(ids, id, LIVE_REPLAY_LIMIT);
    if (runner.seenIn.size > SEEN_CHANNELS)
      runner.seenIn.delete(runner.seenIn.keys().next().value as string);
  }
  /** Whether the agent can take `mentions` more mentions and an attention
   * job for each of `interests`, `classified` events of them first through
   * the classifier, without dropping any. Every attention job is admitted
   * here, and one being classified keeps the room it was admitted to. */
  private fits(
    runner: Runner,
    mentions: number,
    interests: readonly string[],
    classified: number,
  ) {
    const watches = interests.length;
    const adding = new Map<string, number>();
    for (const interest of interests)
      adding.set(interest, (adding.get(interest) ?? 0) + 1);
    for (const [interest, count] of adding)
      if (
        this.waitingIn(runner, interest) +
          (runner.classifyingIn.get(interest) ?? 0) +
          count >
        INTEREST_LIMIT
      )
        return false;
    const admitted = (lane: Lane) => {
      const rate = runner.rates[lane];
      return Date.now() - rate.windowStart >= RATE_WINDOW_MS
        ? 0
        : rate.admitted;
    };
    const { mention, watch } = runner.queues;
    let reserved = 0;
    for (const count of runner.classifyingIn.values()) reserved += count;
    return (
      mention.length + mentions <= QUEUE_LIMIT &&
      admitted("mention") + mentions <= RATE_LIMIT &&
      watch.length + reserved + watches <= QUEUE_LIMIT &&
      runner.classifying + classified <= CLASSIFY_LIMIT &&
      admitted("watch") + reserved + watches <= RATE_LIMIT
    );
  }
  /** Attention jobs waiting for the Interest's lane. */
  private waitingIn(runner: Runner, interest: string) {
    let count = 0;
    for (const job of runner.queues.watch)
      if (interestOf(job.trigger) === interest) count++;
    return count;
  }
  /** Whether the agent has room for every job `triggers` make. One that
   * makes more jobs than an idle agent takes goes when it is idle, and loses
   * the excess as live delivery would. */
  private takes(runner: Runner, triggers: readonly Trigger[]) {
    const mentions = triggers.filter((t) => t.type === "mention").length;
    // At most what one Interest holds, and what the queue does.
    const counts = new Map<string, number>();
    const interests = triggers
      .flatMap((t) => interestOf(t) ?? [])
      .filter((interest) => {
        const count = (counts.get(interest) ?? 0) + 1;
        counts.set(interest, count);
        return count <= INTEREST_LIMIT;
      });
    return this.fits(
      runner,
      Math.min(mentions, QUEUE_LIMIT),
      interests.slice(0, QUEUE_LIMIT),
      Math.min(
        triggers.reduce((sum, t) => sum + classifications(t), 0),
        CLASSIFY_LIMIT,
      ),
    );
  }
  /** Delivers backlogged events, oldest first, while the agent has room for
   * every job each makes; the rest wait for a later tick. Each is matched
   * against the agent's attention as it is when it is delivered. */
  private admit(runner: Runner) {
    if (this.restartHeld) return;
    const agent = this.host.ready(runner.key);
    if (!agent || !runner.type?.run) return;
    // First the live events held back while their watch caught up.
    while (runner.later.length) {
      const job = runner.later[0] as Job;
      if (
        !this.fits(
          runner,
          0,
          [interestOf(job.trigger) as string],
          classifications(job.trigger),
        )
      )
        return;
      runner.later.shift();
      this.submit(runner, agent, job);
    }
    if (!runner.backlog.length) return;
    this.batchCheckpoints(() => {
      while (runner.backlog.length) {
        const { event, channelId, addressable, replay, ...entry } = runner
          .backlog[0] as Runner["backlog"][0];
        // Matched against the watches as they are now: one turned on while a
        // replay waited does not wake for it.
        const done = replay
          ? new Set([
              ...(entry.done ?? []),
              ...this.before(runner, agent, event),
            ])
          : entry.done;
        const all = this.heard(runner, agent, event, addressable, done);
        // A replay's mentions are missed ones, as catch-up's are: past
        // MISSED_MENTION_MAX_AGE they are passed over, before `takes`, so a
        // stale one needs no room and holds nothing up.
        const heard =
          replay && event.created_at < seconds() - MISSED_MENTION_MAX_AGE
            ? {
                ...all,
                triggers: all.triggers.filter(
                  (trigger) => trigger.type !== "mention",
                ),
              }
            : all;
        if (
          (heard.held && runner.held.size >= HELD_LIMIT) ||
          !this.takes(runner, heard.triggers)
        )
          return;
        runner.backlog.shift();
        this.deliver(
          runner,
          agent,
          event,
          channelId,
          addressable,
          heard,
          done,
          replay,
        );
      }
    });
  }
  /** Gives the agent `event` once, however many times it arrives. */
  private hear(
    runner: Runner,
    agent: Agent,
    event: RelayEvent,
    channelId: string | undefined,
  ) {
    const channel = event.tags.find((tag) => tag[0] === "h")?.[1];
    if (this.hasSeen(runner, event.id, channel)) return;
    if (this.isOwn(agent, event)) {
      this.markSeen(runner, event.id, channel);
      return;
    }
    const addressable = this.host.unattended(agent, event, true);
    const heard = this.heard(runner, agent, event, addressable);
    this.markSeen(runner, event.id, channel);
    this.deliver(runner, agent, event, channelId, addressable, heard);
  }
  /** Saves `event` as heard by each of the agent's streams it is in and has
   * not passed yet, so catch-up after a restart does not give it again. */
  private heardLive(
    agent: Agent,
    event: RelayEvent,
    done?: ReadonlySet<string>,
    deferred: readonly string[] = [],
  ) {
    let changed = false;
    for (const stream of streamsOf(agent))
      if (
        (!done || done.has(stream.slug)) &&
        !deferred.includes(stream.slug) &&
        inStream(stream, event)
      )
        changed = this.heardIn(stream.key, event) || changed;
    if (!changed) return;
    if (this.batchingCheckpoints) this.heardCheckpointDirty = true;
    else this.saveCheckpoints();
  }
  /** Adds `event` to what the stream heard past its checkpoint, unless it is
   * not past it; returns whether the checkpoints need saving for it. */
  private heardIn(key: string, event: RelayEvent) {
    const recent = this.restartCoverage.get(key);
    if (recent && undelivered(recent, event))
      this.restartCoverage.set(key, heardAfter(recent, event));
    const checkpoint = this.checkpoints[key];
    if (!checkpoint) return false;
    // Live late, behind a `through` not saved yet: saving moves the saved one
    // past it, so a restart does not give it again.
    if (!undelivered(checkpoint, event)) {
      const saved = this.savedCheckpoints[key];
      return !!saved && undelivered(saved, event);
    }
    this.changeCheckpoints()[key] = heardAfter(checkpoint, event);
    return true;
  }
  private noteRestartCoverage(
    key: string,
    read: number | undefined,
    positions: readonly Pick<RelayEvent, "id" | "created_at">[] = [],
  ) {
    const recent = this.restartCoverage.get(key);
    if (!recent) return;
    const boundary =
      read === undefined
        ? recent
        : { through: Math.max(recent.through, read - POLL_OVERLAP), read };
    this.restartCoverage.set(
      key,
      heardOf(boundary, [...(recent.heard ?? []), ...positions]),
    );
  }
  /** The checkpoints, to change a stream's in place: one copy for all the
   * changes made before the next save, not one for each. */
  private changeCheckpoints() {
    if (this.checkpointsShared) {
      this.checkpoints = { ...this.checkpoints };
      this.checkpointsShared = false;
    }
    return this.checkpoints as Record<string, Checkpoint>;
  }
  /** Sets a stream's checkpoint, keeping what it heard live past it as well
   * as what the checkpoint itself lists as heard. */
  private setCheckpoint(key: string, checkpoint: Checkpoint) {
    // Kept below a window's cursor too: one read with an overlap lists there
    // what it gave, which a restart before it is done must not give again.
    const heard = this.checkpoints[key]?.heard ?? [];
    this.changeCheckpoints()[key] = heardOf(checkpoint, [
      ...heard,
      ...(checkpoint.heard ?? []),
    ]);
  }
  private currentReadRetry(
    attention: Agent["attention"],
    prior: AttentionObject,
  ) {
    const object = attention[prior.slug];
    return (
      object?.value.type === "event" &&
      object.value.enabled &&
      !interestPaused(attention, object.value.interest_id) &&
      // A new session can reload an unchanged saved definition into a new object.
      (object === prior || JSON.stringify(object) === JSON.stringify(prior))
    );
  }
  watchReadFailures(agent: Agent): readonly WatchReadFailure[] {
    const runner = this.runners.get(agent.key);
    if (
      !agent.attentionEnabled ||
      !runner?.type?.run ||
      !runner.readRetries.size
    )
      return [];
    return [...runner.readRetries.values()].flatMap(({ object, failure }) =>
      this.currentReadRetry(agent.attention, object) ? [failure] : [],
    );
  }
  /** Keeps each agent's catch-up going: on start, and after each connect, its
   * mentions and event watches read the events they missed from their saved
   * checkpoints, up to the connect. From then on live events cover a stream whose channel
   * is live, of kinds live hears, so while the connection stays up a `tick`
   * moves its checkpoint to now; a quit or a drop leaves the checkpoint where
   * the next catch-up starts. Any other stream, and one whose checkpoint is
   * still before the connect or before its route came back, is read again,
   * up to a little before now. */
  catchUp(tick: boolean) {
    if (this.restartHeld) return;
    const now = seconds();
    let changed = false;
    let advanced = false;
    const observed = new Set<LiveCommunity>();
    /** The community's live channels, each with when it was first seen live. */
    const liveOf = (community: LiveCommunity) => {
      const { epoch } = community.connection;
      let seen = this.liveSince.get(community);
      if (seen?.epoch !== epoch) {
        seen = { epoch, channels: new Map() };
        this.liveSince.set(community, seen);
      }
      if (!observed.has(community)) {
        observed.add(community);
        const live = new Set(
          community.session.live
            .snapshot()
            .routes.flatMap((route) =>
              route.status === "live" && route.channelId
                ? [route.channelId]
                : [],
            ),
        );
        for (const id of seen.channels.keys())
          if (!live.has(id)) seen.channels.delete(id);
        for (const id of live)
          if (!seen.channels.has(id)) seen.channels.set(id, now);
      }
      return seen.channels;
    };
    const move = (key: string, checkpoint: Checkpoint) => {
      this.setCheckpoint(key, checkpoint);
      changed = true;
    };
    // Only `through` moves up to now: saved with the next change, or by
    // CHECKPOINT_ADVANCE_SAVE_MS.
    const advance = (key: string, checkpoint: Checkpoint) => {
      this.setCheckpoint(key, checkpoint);
      advanced = true;
    };
    // Until plugins finish starting or Attention is shown, every checkpoint
    // stays put, so the first catch-up still reads what the app missed while
    // closed, and live events stay held. After that, no plugin showing
    // Attention is like turning it off. An agent whose attention on the relay
    // is not read yet waits the same way, alone.
    const shown = this.host.attentionShown();
    const held = this.starting();
    if (this.startupRecovery && this.host.pluginsSettled())
      this.startupRecovery = undefined;
    for (const runner of this.runners.values()) {
      this.resumeTurns(runner);
      const agent = this.host.agent(runner.key);
      const community = agent && this.host.community(agent);
      const on = !!agent?.attentionEnabled && !!runner.type?.run;
      const reading: Stream[] = [];
      // Only an agent with reads of its own here has private mentions.
      const streams = agent
        ? streamsOf(agent).filter(
            (stream) =>
              !stream.private ||
              this.host.privateMentionsDue?.(agent) !== undefined,
          )
        : [];
      // Saved edits still invalidate retries when a disconnect hides the row.
      const attention =
        agent?.attention ?? this.host.savedAttention(runner.key);
      let retriesChanged = false;
      // Waiting for the relay set keeps backoff, as startup does.
      for (const [key, retry] of runner.readRetries)
        if (
          !shown ||
          !runner.type?.run ||
          !this.currentReadRetry(attention, retry.object)
        ) {
          runner.readRetries.delete(key);
          retriesChanged = true;
        }
      if (retriesChanged) this.host.watchReadFailuresChanged();
      // Mentions need no attention, so only watches wait for the relay set.
      const waits = (stream: Stream) =>
        held || (!!agent?.attentionPending && !stream.mentions);
      for (const stream of streams.filter((stream) => !waits(stream))) {
        const checkpoint = this.checkpoints[stream.key];
        // During recovery a harness can load after Attention. Keep progress
        // for interrupted delivery until the harness can read again.
        if (
          checkpoint &&
          runner.recoveringHarness &&
          (this.startupRecovery === "restart" ||
            (this.startupRecovery === "page" && stream.mentions))
        )
          continue;
        // Mentions are answered with Attention off or not shown.
        const hidden = !shown && !stream.mentions;
        const enabled =
          (stream.mentions ? runner.type?.run : on) && stream.enabled;
        if (!enabled) {
          // Saved too, within CHECKPOINT_ADVANCE_SAVE_MS, so one turned on
          // after a restart starts from at most that long before this copy
          // last saw it off, or from when Attention is shown.
          this.quiet.add(stream.key);
          this.started.delete(stream.key);
          this.restartCoverage.delete(stream.key);
          if (
            (checkpoint?.through ?? 0) < now ||
            (hidden && !checkpoint?.hidden)
          )
            (checkpoint && !checkpoint.hidden === !hidden ? advance : move)(
              stream.key,
              { through: now, ...(hidden && { hidden: true }) },
            );
        } else if (
          this.quiet.delete(stream.key) ||
          !checkpoint ||
          checkpoint.hidden
        ) {
          // A stream new to catch-up, as every one is on an upgrade, starts
          // now: an earlier `since` does not replay older events.
          move(stream.key, { through: now });
          this.started.set(stream.key, now);
          this.restartCoverage.delete(stream.key);
        }
        // Until its channel's metadata is known, a read returns none of its
        // events: it waits, with its checkpoint where it was.
        else if (
          (stream.channel === undefined ||
            !community?.session.attendPending(stream.channel)) &&
          (runner.readRetries.get(stream.key)?.failure.retryAt ?? 0) <=
            Date.now() &&
          // Not due only holds back a new private pass; one under way runs
          // until its window completes.
          !(
            stream.private &&
            !this.host.privateMentionsDue?.(agent as Agent) &&
            !this.passUnderway(runner, "private")
          ) &&
          // A muted-channels watch reads nothing until its mutes are known,
          // and nothing where they can't be.
          (!stream.muted || !!this.host.mutes?.(agent as Agent))
        )
          reading.push(stream);
        if (
          enabled &&
          !hidden &&
          liveCovers(stream) &&
          !this.restartCoverage.has(stream.key)
        ) {
          const saved = this.checkpoints[stream.key];
          if (saved)
            this.restartCoverage.set(
              stream.key,
              this.started.get(stream.key) === now
                ? { through: now - 1 }
                : saved,
            );
        }
      }
      const since = community?.connection.since;
      // Seen on every call, so a route that drops and comes back between
      // ticks is not taken as live all along.
      const live =
        community && since !== undefined ? liveOf(community) : undefined;
      // A mention a read cannot find again need not be remembered: below its
      // stream's checkpoint, with an overlap's margin for the watches' reads.
      const mentioned =
        this.checkpoints[streamKey(runner.key, MENTIONS)]?.through ?? 0;
      for (const [id, created] of runner.mentioned)
        if (created < mentioned - POLL_OVERLAP) runner.mentioned.delete(id);
      // Mentions have their own pass, so watch work waiting for room never
      // holds up the next mention read.
      for (const lane of PASSES) {
        const mentions = lane !== "watches";
        const key = passKey(runner.key, lane);
        const streams = reading.filter((stream) => passOf(stream) === lane);
        const pass = this.passes.get(key);
        // Only a watch's live events wait for its catch-up.
        const catching = (slugs: readonly Stream[]) => {
          if (!mentions)
            this.setCatching(runner, new Set(slugs.map(({ slug }) => slug)));
        };
        if (!agent || !community || since === undefined || !streams.length) {
          pass?.controller.abort();
          this.passes.delete(key);
          catching([]);
          continue;
        }
        const listeningSince = Math.max(
          since,
          runner.recoveredHarnessAt ?? since,
        );
        const recoveryDue = Math.max(
          listeningSince,
          runner.missedLiveThrough ?? listeningSince,
        );
        // A frame heard before registration can be dated later than it. Keep
        // reading that gap without moving the checkpoint beyond this clock.
        const recoveryRead = Math.max(
          listeningSince,
          Math.min(now, recoveryDue),
        );
        const attention = mentions ? undefined : agent.attention;
        if (
          pass &&
          pass.attention === attention &&
          pass.community === community &&
          pass.epoch === community.connection.epoch &&
          !(pass.failedAt && Date.now() - pass.failedAt >= CATCH_UP_RETRY_MS)
        ) {
          if (!pass.done) continue;
          const channels = live ?? new Map<string, number>();
          // Read up to the connect, and to when live began to cover it.
          const due = (stream: Stream) =>
            Math.max(recoveryDue, coveredSince(stream, channels) ?? since);
          // How far it was read: one read with an overlap keeps its
          // checkpoint behind that.
          const through = (stream: Stream) => {
            const checkpoint = this.checkpoints[stream.key];
            return checkpoint?.read ?? checkpoint?.through ?? 0;
          };
          const ticks = (stream: Stream) =>
            coveredSince(stream, channels) !== undefined &&
            through(stream) >= due(stream);
          if (tick)
            for (const stream of streams.filter(ticks)) {
              const checkpoint = this.checkpoints[stream.key];
              if (checkpoint && !checkpoint.upper && checkpoint.through < now) {
                this.noteRestartCoverage(stream.key, now);
                advance(stream.key, { through: now });
              }
            }
          const behind = streams.filter(
            (stream) => through(stream) < due(stream),
          );
          const poll = Date.now() - (pass.doneAt ?? 0) >= CATCH_UP_POLL_MS;
          const polled = streams.filter(
            (stream) =>
              !ticks(stream) &&
              (poll ||
                behind.includes(stream) ||
                (!!stream.muted && runner.pending.has(stream.slug)) ||
                runner.readRetries.has(stream.key)),
          );
          if (!polled.length) continue;
          const next: Pass = { ...pass, controller: new AbortController() };
          delete next.done;
          if (poll || mentions) delete next.doneAt;
          this.passes.set(key, next);
          // Only one behind holds its live events back, to go on in order.
          catching(behind);
          void this.readMissed(
            runner,
            next,
            polled,
            // One behind reads up to when live began to cover it; any other
            // stays behind now, for events the relay stores late.
            (stream) =>
              Math.max(
                now - CATCH_UP_POLL_LAG,
                behind.includes(stream)
                  ? Math.max(
                      recoveryRead,
                      coveredSince(stream, channels) ?? since,
                    )
                  : recoveryRead,
              ),
            overlapOf(channels),
          );
          continue;
        }
        pass?.controller.abort();
        const next: Pass = {
          ...(attention && { attention }),
          community,
          epoch: community.connection.epoch,
          controller: new AbortController(),
        };
        this.passes.set(key, next);
        catching(streams);
        const channels = live ?? new Map<string, number>();
        void this.readMissed(
          runner,
          next,
          streams,
          // A stream live does not cover is read as a poll reads it: an edit
          // starts a new pass, and edits more often than the poll would
          // otherwise keep it from being read.
          (stream) =>
            coveredSince(stream, channels) === undefined
              ? Math.max(recoveryRead, now - CATCH_UP_POLL_LAG)
              : recoveryRead,
          overlapOf(channels),
        );
      }
    }
    // Once each catch-up is under way, so they are heard after what it reads.
    if (!held && this.heldForStartup) {
      this.heldForStartup = false;
      this.releaseHeld(() => true);
    }
    const read = [...this.heldPending].filter(
      (key) => !this.host.agent(key)?.attentionPending,
    );
    if (read.length) {
      for (const key of read) this.heldPending.delete(key);
      this.releaseHeld((agent) => read.includes(agent.key));
    }
    if (
      changed ||
      (advanced &&
        Date.now() - this.checkpointsSavedAt >= CHECKPOINT_ADVANCE_SAVE_MS)
    )
      this.saveCheckpoints();
  }
  /** Once the owner chose to resume them, gives the agent again the mention
   * turns the app left it working on, when its community is connected: each
   * read again from the relay, as only its id was saved. A queued mention
   * stays saved until the harness that starts it takes over recovery. A
   * failed read leaves the missing mentions for the next try. */
  private resumeTurns(runner: Runner) {
    const left = this.left[runner.key];
    const agent = this.host.ready(runner.key);
    const community = agent && this.host.community(agent);
    const retry = this.resumeRetries.get(runner.key);
    if (
      !this.resuming.has(runner.key) ||
      !left ||
      !this.runs(runner.key) ||
      !agent ||
      !runner.type ||
      community?.connection.since === undefined ||
      (retry?.connection === community.connection &&
        retry.epoch === community.connection.epoch &&
        retry.at > Date.now())
    )
      return;
    const generation = this.custodyGeneration(runner.key);
    const { [runner.key]: _, ...rest } = this.left;
    this.left = rest;
    const switched = new Set(
      Object.keys(left).filter((id) => interruptedBySwitch(left[id])),
    );
    let channels = interruptedChannels(left);
    // A harness that can't resume its own turns still takes those a change of
    // harness stopped, as new turns.
    if (!runner.type.resumes) {
      const unresumable = Object.fromEntries(
        Object.entries(channels).filter(([id]) => !switched.has(id)),
      );
      this.host.abandonFollowUps?.(agent, unresumable);
      this.unmark(runner.key, Object.keys(unresumable));
      channels = Object.fromEntries(
        Object.entries(channels).filter(([id]) => switched.has(id)),
      );
    }
    const ids = Object.keys(channels);
    if (!ids.length) return;
    const automatic = this.automatic.has(runner.key);
    this.host.resumeFollowUps?.(agent, channels);
    const { signal } = community.controller;
    const { connection } = community;
    const { epoch } = connection;
    // Not read(): it returns the owner's own mentions as unproven outbox copies.
    const read = async () => {
      // Each read failing leaves its turns for the next try; the other still
      // resumes what it finds.
      let retry: readonly string[] = [];
      // The owner may have turned it off since, here or in another copy.
      if (
        automatic &&
        this.host.autoResumes &&
        !(await this.host.autoResumes())
      )
        return { events: [], retry: ids, off: true };
      // Without the owner's click it may run before the session discovered
      // its channels: a turn not found then may only be hidden, so it stays.
      const confirmed =
        !automatic ||
        !this.host.confirmChannels ||
        (await this.host.confirmChannels(
          agent,
          [...new Set(Object.values(channels))].filter(Boolean),
          signal,
        ));
      const owned = await community.session
        .readRemote([{ ids, limit: ids.length }], { signal, fresh: true })
        .catch((error) => {
          if (signal.aborted) throw error;
          console.warn(`Agent ${agent.name} could not resume its turns`, error);
          retry = ids;
          return [] as RelayEvent[];
        });
      const found = new Set(owned.filter(hasEventProof).map(({ id }) => id));
      const hidden = ids.filter((id) => !found.has(id));
      let agents: readonly RelayEvent[] | undefined;
      if (hidden.length)
        try {
          agents = await this.host.readAsAgent?.(
            agent,
            { ids: hidden, limit: hidden.length },
            signal,
          );
        } catch (error) {
          if (signal.aborted) throw error;
          retry = [...new Set([...retry, ...hidden])];
          console.warn(
            `Agent ${agent.name} could not resume its private turns`,
            error,
          );
        }
      const recovered = new Set(
        (agents ?? []).filter(hasEventProof).map(({ id }) => id),
      );
      if (!confirmed) retry = hidden;
      return {
        events: [...owned, ...(agents ?? [])],
        retry: retry.filter((id) => !recovered.has(id)),
        off: false,
      };
    };
    void read().then(
      ({ events, retry, off }) => {
        // Another copy held it during the read, even if this one holds it
        // again: that copy may have run these turns.
        const lost = this.custodyGeneration(runner.key) !== generation;
        // Custody is unknown, as when a claim failed: as after a failed read,
        // the turns wait, held, for the next try once this copy holds it.
        if (!lost && !this.runs(runner.key) && runner.custodyUnknown) {
          this.restoreInterrupted(runner.key, left);
          return;
        }
        // Another copy holds it, or did: this one neither starts nor forgets
        // its turns, and the notice asks while this copy holds it.
        if (lost || !this.runs(runner.key)) {
          this.restoreInterrupted(runner.key, left);
          this.forgetResume(runner.key);
          this.host.abandonFollowUps?.(agent, channels);
          this.host.interrupted.changed();
          return;
        }
        // Without the owner's click, a few failed tries ask instead: a
        // channel may never be confirmed, as when the owner left it.
        const tries =
          automatic && retry.length
            ? (this.autoTries.get(runner.key) ?? 0) + 1
            : 0;
        const giveUp = off || tries >= AUTO_RESUME_TRIES;
        if (tries && !giveUp) this.autoTries.set(runner.key, tries);
        else this.autoTries.delete(runner.key);
        const settled = !retry.length || giveUp;
        // Turns a failed read left back off until a try finds them all.
        if (settled) this.resumeRetries.delete(runner.key);
        else {
          const delay = Math.min(
            (this.resumeRetries.get(runner.key)?.delay ??
              CATCH_UP_RETRY_MS / 2) * 2,
            CATCH_UP_RETRY_BASE_MAX_MS,
          );
          this.resumeRetries.set(runner.key, {
            delay,
            at: Date.now() + delay + Math.floor((delay * Math.random()) / 4),
            connection,
            epoch,
          });
        }
        // Oldest first, as they were sent: a later correction stays last.
        const proven = (events.filter(hasEventProof) as RelayEvent[]).sort(
          (a, b) =>
            a.created_at - b.created_at ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
        // Turns that may not resume without asking stay saved, for the owner:
        // those a change of harness stopped, found or not, always do.
        const asks = new Set(
          automatic
            ? [
                ...ids.filter((id) => switched.has(id)),
                ...proven
                  .filter(
                    (event) =>
                      channels[event.id] !== undefined &&
                      !this.autoResumable(agent, event),
                  )
                  .map(({ id }) => id),
              ]
            : [],
        );
        const back = [...new Set([...retry, ...asks])];
        if (back.length)
          this.restoreInterrupted(
            runner.key,
            Object.fromEntries(back.map((id) => [id, left[id] ?? ""])),
          );
        if (asks.size) this.autoAsked.add(runner.key);
        // Once nothing is left to read, the notice asks about them. Their
        // chats' follow-ups wait for the owner's Send, not for an answer that
        // may never come; they still need Send after the owner's Resume.
        if (settled) {
          if (automatic && back.length)
            this.host.abandonFollowUps?.(
              agent,
              Object.fromEntries(back.map((id) => [id, channels[id] ?? ""])),
            );
          this.automatic.delete(runner.key);
          if (back.length) {
            this.resuming.delete(runner.key);
            this.host.interrupted.changed();
          }
        }
        const resumed = proven.filter(
          ({ id }) => channels[id] !== undefined && !asks.has(id),
        );
        // The run handles recovery for mentions that make it onto the queue.
        const kept = new Set<string>();
        for (const event of resumed) {
          const channel = channels[event.id];
          if (channel === undefined) continue;
          if (!this.hasSeen(runner, event.id, channelOf(event)))
            this.markSeen(runner, event.id, channelOf(event));
          const mention = interruptedMentionOf(left[event.id]);
          const queued = this.enqueue(runner, {
            trigger: { type: "mention", event, resumed: true },
            ...(channel ? { channelId: channel } : {}),
            ...(interruptedNative(left[event.id])
              ? { nativePlacement: true }
              : {}),
            ...(mention ? { placed: mention } : {}),
          });
          if (queued) kept.add(event.id);
        }
        if (automatic && kept.size) this.autoKept.add(runner.key);
        // Said once it settles; one that still asks shows only in that notice.
        if (automatic && settled) {
          if (
            this.autoKept.has(runner.key) &&
            !this.autoAsked.has(runner.key) &&
            !back.length
          )
            this.host.interrupted.resumed?.(runner.key);
          this.autoKept.delete(runner.key);
          this.autoAsked.delete(runner.key);
        }
        const forgotten = Object.fromEntries(
          Object.entries(channels).filter(
            ([id]) => !kept.has(id) && !back.includes(id),
          ),
        );
        this.host.abandonFollowUps?.(agent, forgotten);
        this.unmark(runner.key, Object.keys(forgotten));
      },
      (error) => {
        this.restoreInterrupted(runner.key, left);
        if (!community.controller.signal.aborted)
          console.warn(`Agent ${agent.name} could not resume its turns`, error);
      },
    );
  }
  private restoreInterrupted(key: AgentKey, turns: InterruptedTurns) {
    this.left = { ...this.left, [key]: { ...turns, ...this.left[key] } };
    if (!this.resuming.has(key)) this.host.interrupted.changed();
  }
  private mark(key: AgentKey, id: string, entry: InterruptedTurns[string]) {
    return this.saveTurns(key, {
      ...this.turns,
      [key]: { ...this.turns[key], [id]: entry },
    });
  }
  /** Keeps a turn the change of harness stopped for the owner to resume or
   * forget. */
  private leave(key: AgentKey, id: string, current: InterruptedTurns[string]) {
    const entry = switchedEntry(this.turns[key]?.[id] ?? current);
    // Saved too, so it is offered again after a reload.
    void this.mark(key, id, entry);
    this.left = { ...this.left, [key]: { ...this.left[key], [id]: entry } };
    // Asked again, though the owner resumed earlier turns.
    this.resuming.delete(key);
  }
  /** Keeps a turn that failed signed out saved until its harness can sign
   * in again. */
  private keepSignedOut(key: AgentKey, id: string) {
    const kept = this.signedOut.get(key);
    this.signedOut.set(key, {
      ids: new Set([...(kept?.ids ?? []), id]),
      at: this.turnCount,
      type: kept?.type ?? this.runners.get(key)?.type?.key,
    });
    this.listenForRenewals();
  }
  /** Kept turns of agents now on another harness are offered as a change of
   * harness stopped them, as `leave` offers a running one. A type missing
   * for a while, or registered again, is no change. */
  private switchSignedOut() {
    for (const [key, kept] of this.signedOut) {
      const type = this.runners.get(key)?.type?.key;
      if (!type || type === kept.type) continue;
      this.signedOut.delete(key);
      for (const id of kept.ids) {
        const entry = this.turns[key]?.[id];
        if (entry === undefined) continue;
        // Only the copy holding the agent saves the mark; the notice offers
        // it only there.
        if (this.runs(key)) this.leave(key, id, entry);
        else {
          this.left = {
            ...this.left,
            [key]: { ...this.left[key], [id]: switchedEntry(entry) },
          };
          this.resuming.delete(key);
        }
      }
      this.host.interrupted.changed();
    }
  }
  /** Listens to the harness each agent with kept turns runs on now: a
   * switch or a reload listens to the new one. */
  private listenForRenewals() {
    const typeOf = (key: AgentKey) => this.runners.get(key)?.type;
    const types = new Set([...this.signedOut.keys()].map(typeOf));
    for (const [type, off] of this.renewals)
      if (!types.has(type)) {
        off();
        this.renewals.delete(type);
      }
    for (const type of types)
      if (type?.credentialsRenewed && !this.renewals.has(type))
        this.renewals.set(
          type,
          type.credentialsRenewed((covers) =>
            this.renewed(
              [...this.signedOut.keys()].filter(
                (key) => typeOf(key) === type && (!covers || covers(key)),
              ),
            ),
          ),
        );
  }
  /** Offers `keys`' turns that failed signed out, as closing the app would
   * have: the notice, and resuming without asking, take it from here. */
  private renewed(keys: readonly AgentKey[]) {
    const offered: AgentKey[] = [];
    for (const key of keys) {
      const kept = this.signedOut.get(key);
      this.signedOut.delete(key);
      const saved = this.turns[key] ?? {};
      const turns: Record<string, InterruptedTurns[string]> = {};
      for (const id of kept?.ids ?? []) {
        const entry = saved[id];
        if (entry !== undefined) turns[id] = entry;
      }
      if (!Object.keys(turns).length) continue;
      if (!Object.keys(this.left[key] ?? {}).length) offered.push(key);
      for (const id of Object.keys(turns))
        this.offeredSignedIn.add(`${key}:${id}`);
      this.left = { ...this.left, [key]: { ...turns, ...this.left[key] } };
      // Asked again, though the owner resumed earlier turns.
      this.resuming.delete(key);
    }
    this.listenForRenewals();
    this.host.interrupted.renewed?.(offered);
    this.host.interrupted.changed();
  }
  private unmark(key: AgentKey, ids: readonly string[]) {
    const waiting = this.signedOut.get(key);
    for (const id of ids) {
      waiting?.ids.delete(id);
      this.offeredSignedIn.delete(`${key}:${id}`);
    }
    if (waiting && !waiting.ids.size) {
      this.signedOut.delete(key);
      this.listenForRenewals();
    }
    const { [key]: turns = {}, ...rest } = this.turns;
    const kept = Object.fromEntries(
      Object.entries(turns).filter(([id]) => !ids.includes(id)),
    );
    this.saveTurns(
      key,
      Object.keys(kept).length ? { ...rest, [key]: kept } : rest,
    );
  }
  /** Saves `key`'s turns only: another program may run the others. */
  private saveTurns(key: AgentKey, turns: Interrupted) {
    this.turns = turns;
    const saved = this.host.interrupted.write(key, turns[key] ?? {});
    void saved.catch((error) =>
      console.warn("Agent turns in progress were not saved", error),
    );
    return saved;
  }
  /** Reads each stream's missed events through `upper`, or its own `upper`
   * when that is a function, a window at a time,
   * and delivers them oldest first, in batches, saving its checkpoint after
   * each. A stream with an `overlap` keeps that many seconds below its
   * window open for its next read. A watch's streams are read one after
   * another; once all of them are read, its live events that waited go on.
   * A failed history read leaves that stream for the next try, while the
   * other streams go on. */
  private async readMissed(
    runner: Runner,
    pass: Pass,
    streams: readonly Stream[],
    upper: number | ((stream: Stream) => number),
    overlap: (stream: Stream) => number,
  ) {
    const signal = AbortSignal.any([
      pass.controller.signal,
      pass.community.controller.signal,
    ]);
    const name = () => this.host.agent(runner.key)?.name;
    const read = (stream: Stream) => async (filter: ReadFilter) => {
      // Only the relay's page: read() also adds events the session observed
      // meanwhile and the owner's messages not yet sent, and an older one of
      // those would page past events the relay has not returned yet.
      const agent = this.host.agent(runner.key);
      const events = stream.private
        ? agent && this.host.readPrivateMentions
          ? await this.host.readPrivateMentions(agent, filter, signal)
          : []
        : await pass.community.session.readRemote([filter], {
            signal,
            priority: "background",
            fresh: true,
            // Of every channel: a public one the session does not know yet too.
            ...(filter["#h"] ? {} : { resolveChannels: true }),
          });
      signal.throwIfAborted();
      // Only what the relay signed.
      const signed = events.filter(hasEventProof) as RelayEvent[];
      for (const event of signed)
        this.readAddressable.set(
          event,
          !!agent &&
            this.host.unattended(agent, event, false) &&
            // The owner's mentions stream gives the rest.
            (!stream.private || !!this.host.ownerHidden?.(agent, event)),
        );
      return signed;
    };
    const progress = (key: string, checkpoint: Checkpoint) => {
      this.setCheckpoint(key, checkpoint);
      this.saveCheckpoints();
    };
    try {
      const slugs = [...new Set(streams.map(({ slug }) => slug))];
      for (const slug of slugs) {
        for (const stream of streams.filter((item) => item.slug === slug))
          windows: for (;;) {
            const window = await readWindow(
              stream,
              this.checkpoints[stream.key],
              typeof upper === "number" ? upper : upper(stream),
              read(stream),
            )
              .then((window) => {
                signal.throwIfAborted();
                if (window && runner.readRetries.delete(stream.key))
                  this.host.watchReadFailuresChanged();
                return window;
              })
              .catch((error) => {
                if (stream.private && !signal.aborted) {
                  console.warn(
                    `Agent ${name()} could not catch up its private mentions`,
                    error,
                  );
                  return undefined;
                }
                if (signal.aborted || stream.mentions) throw error;
                const object = pass.attention?.[slug];
                if (!object) throw error;
                const prior = runner.readRetries.get(stream.key);
                const delay = Math.min(
                  (prior?.delay ?? CATCH_UP_RETRY_MS / 2) * 2,
                  CATCH_UP_RETRY_BASE_MAX_MS,
                );
                const failedAt = Date.now();
                const failure = Object.freeze({
                  agentKey: runner.key,
                  watchSlug: slug,
                  channelId: stream.channel ?? null,
                  summary: watchReadErrorSummary(error),
                  consecutiveFailures:
                    (prior?.failure.consecutiveFailures ?? 0) + 1,
                  failedAt,
                  retryAt:
                    failedAt + delay + Math.floor((delay * Math.random()) / 4),
                });
                runner.readRetries.set(stream.key, { object, delay, failure });
                this.host.watchReadFailuresChanged();
                console.warn(
                  `Agent ${name()} could not catch up ${slug} in ${stream.channel ?? "all channels"}`,
                  error,
                );
                return undefined;
              });
            if (!window) break;
            if (window.skipped)
              console.warn(
                `Agent ${name()} skipped the oldest events ${slug} missed: catch-up reads at most ${CATCH_UP_PAGES} pages`,
              );
            progress(stream.key, window.checkpoint);
            // A mention the owner's app would not hear for the owner, or
            // from someone who can't direct the agent, wakes only watches,
            // which their own pass reads: the mention pass passes it, so a
            // full Interest cannot hold up the mentions, and the watch's own
            // checkpoint moves past it. A one-to-one DM stays a mention.
            const agent = this.host.agent(runner.key);
            const events = window.events.filter(
              (event) =>
                inStream(stream, event) &&
                (!stream.mentions ||
                  (!!agent &&
                    !!this.readAddressable.get(event) &&
                    (this.takesAsMention(agent, event) ||
                      (event.kind === 9 && this.host.dm(agent, event))))),
            );
            let skipped = window.skipped;
            for (let index = 0; index < events.length; ) {
              const taken = await this.caughtUp(
                runner,
                pass,
                slug,
                events.slice(index, index + CATCH_UP_BATCH),
                skipped,
                signal,
              );
              signal.throwIfAborted();
              if (taken < 0) break windows;
              if (!taken) return;
              this.noteRestartCoverage(
                stream.key,
                undefined,
                events.slice(index, index + taken),
              );
              skipped = false;
              index += taken;
              progress(
                stream.key,
                admitted(
                  window,
                  events.slice(0, index),
                  this.checkpoints[stream.key]?.heard,
                  overlap(stream),
                ),
              );
            }
            this.noteRestartCoverage(stream.key, window.upper, window.read);
            progress(
              stream.key,
              finished(
                window,
                this.checkpoints[stream.key]?.heard,
                overlap(stream),
              ),
            );
            // Read past the last it waited on, it has reread all it saw.
            const last = runner.pending.get(slug);
            if (
              typeof last === "number" &&
              (this.checkpoints[stream.key]?.through ?? 0) >= last
            )
              runner.pending.delete(slug);
          }
        if (runner.catching.has(slug)) {
          const catching = new Set(runner.catching);
          catching.delete(slug);
          this.setCatching(runner, catching);
        }
      }
      pass.done = true;
      pass.doneAt ??= Date.now();
    } catch (error) {
      if (signal.aborted) return;
      pass.failedAt = Date.now();
      // Live events go on rather than wait for the next try. Mentions never
      // wait, so their pass leaves the watches' catch-up alone.
      if (!streams[0]?.mentions) this.setCatching(runner, new Set());
      console.warn(`Agent ${name()} could not catch up`, error);
    }
  }
  /** Gives the agent the first of `events` it has room for, once the rosters
   * their watches need are confirmed: a checkpoint saved past an event never
   * drops or evicts it. One that makes more jobs than the agent has room for
   * goes to its watches a few at a time. Each watch they match gets one
   * job with all of its events, oldest first, so a long absence does not
   * cost a turn per message. One from before the listener started wakes only
   * watches, so a mention from before the app listened is not answered late;
   * nor is one older than MISSED_MENTION_MAX_AGE.
   * A later one live would have heard, mentions too; catch-up may read it
   * before replay does, which then skips it as seen. Returns how many events
   * were taken, or 0 when an edit since ends the watches' pass: the next one
   * reads them again. */
  private async caughtUp(
    runner: Runner,
    pass: Pass,
    slug: string,
    events: readonly RelayEvent[],
    skipped: boolean,
    signal: AbortSignal,
  ): Promise<number> {
    for (;;) {
      signal.throwIfAborted();
      const agent = this.host.ready(runner.key);
      if (!agent || (pass.attention && agent.attention !== pass.attention))
        return 0;
      const taken = this.batch(runner, agent, pass, slug, events, skipped);
      if (taken) return taken;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, CATCH_UP_WAIT_MS);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }
  /** Delivers the longest run of `events`, oldest first, whose jobs the agent
   * has room for now; returns how many it took, 0 for none, or -1 when its
   * muted-channels stream reaches one it waits on. With no room
   * for all of the first one's, what room there is goes to some of them. */
  private batch(
    runner: Runner,
    agent: Agent,
    pass: Pass,
    slug: string,
    events: readonly RelayEvent[],
    skipped: boolean,
  ) {
    const mentions: { trigger: Trigger; channel?: string }[] = [];
    const watches = new Map<string, WatchTrigger[]>();
    const waits = new Map<RelayEvent, string[]>();
    const retried = runner.pending.get(slug);
    let taken = 0;
    let bytes = 0;
    const { start, mentionStart } = pass.community.connection;
    // A watch can lag behind the owner's mention stream when WebKit exits.
    const mentionCheckpoint =
      mentionStart !== undefined &&
      slug !== MENTIONS &&
      slug !== PRIVATE_MENTIONS
        ? this.checkpoints[streamKey(runner.key, MENTIONS)]
        : undefined;
    for (const event of events) {
      const channel = channelOf(event);
      // Seen once its first watches have it; the rest still get it.
      const fanning =
        runner.fanning?.id === event.id ? runner.fanning : undefined;
      // Seen while this watch waited on the mutes: only it hears it now.
      const retry = (
        typeof retried === "number"
          ? this.hasSeen(runner, event.id, channel)
          : retried?.has(event.id)
      )
        ? slug
        : undefined;
      const heard =
        (!fanning && !retry && this.hasSeen(runner, event.id, channel)) ||
        event.pubkey === agent.pubkey
          ? { triggers: [] }
          : this.heard(
              runner,
              agent,
              event,
              this.readAddressable.get(event) ??
                this.host.unattended(agent, event, false),
              fanning?.done,
            );
      if (heard.discarded?.length) {
        this.heardLive(agent, event, new Set(heard.discarded));
        runner.fanning = {
          id: event.id,
          done: new Set([...(fanning?.done ?? []), ...heard.discarded]),
        };
      }
      const answerable =
        event.created_at >= (mentionStart ?? start) &&
        event.created_at >= seconds() - MISSED_MENTION_MAX_AGE &&
        (!mentionCheckpoint ||
          !addressedTo(event, agent.pubkey) ||
          undelivered(mentionCheckpoint, event));
      const triggers = heard.triggers.filter((trigger) =>
        trigger.type === "watch"
          ? !fanning?.done.has(trigger.slug) &&
            (!retry || trigger.slug === retry) &&
            this.missed(runner, trigger)
          : !fanning && !retry && answerable,
      );
      if (heard.held) {
        if (!taken) this.fanOut(runner, agent, event, triggers, slug, skipped);
        break;
      }
      // Its own stream stops short of what waits on the mutes, and with none
      // taken leaves the rest for the next pass (-1) rather than wait here.
      if (heard.pending?.includes(slug)) {
        if (!taken) return -1;
        break;
      }
      const nextMentions = [...mentions];
      const nextWatches = new Map(
        [...watches].map(([key, list]) => [key, [...list]]),
      );
      for (const trigger of triggers)
        if (trigger.type === "watch")
          nextWatches.set(trigger.slug, [
            ...(nextWatches.get(trigger.slug) ?? []),
            trigger,
          ]);
        else nextMentions.push({ trigger, ...(channel ? { channel } : {}) });
      const classified = [...nextWatches.values()].reduce(
        (sum, list) => sum + (list[0]?.watch.classifier ? list.length : 0),
        0,
      );
      const size = sizeOf(event);
      if (taken && bytes + size > CATCH_UP_BATCH_CHARS) break;
      if (
        !this.fits(
          runner,
          nextMentions.length,
          [...nextWatches.values()].map(
            (list) => (list[0] as WatchTrigger).watch.interest_id,
          ),
          classified,
        )
      ) {
        if (!taken) this.fanOut(runner, agent, event, triggers, slug, skipped);
        break;
      }
      // Each waits as it would take it: not one its stream already heard.
      const pending = heard.pending?.filter((pending) => {
        const checkpoint = this.checkpoints[streamKey(runner.key, pending)];
        return (
          !retry &&
          !fanning?.done.has(pending) &&
          !!checkpoint &&
          undelivered(checkpoint, event)
        );
      });
      if (pending?.length) waits.set(event, pending);
      mentions.splice(0, mentions.length, ...nextMentions);
      watches.clear();
      for (const [key, list] of nextWatches) watches.set(key, list);
      bytes += size;
      taken++;
    }
    if (!taken) return 0;
    for (const event of events.slice(0, taken)) {
      if (runner.fanning?.id === event.id) delete runner.fanning;
      const channel = channelOf(event);
      if (retried instanceof Set) retried.delete(event.id);
      this.waitOnMutes(runner, event, waits.get(event));
      if (this.hasSeen(runner, event.id, channel)) continue;
      this.markSeen(runner, event.id, channel);
    }
    this.give(runner, agent, mentions, watches, slug, skipped);
    return taken;
  }
  /** Gives a missed event that makes more jobs than the agent has room for
   * to as many of its watches as there is room for now; later tries give it
   * to the rest, and only then is it taken, so its checkpoint never passes a
   * watch that did not get it. It is seen from the first, so a replay does
   * not give it again. */
  private fanOut(
    runner: Runner,
    agent: Agent,
    event: RelayEvent,
    triggers: readonly Trigger[],
    slug: string,
    skipped: boolean,
  ) {
    const channel = channelOf(event);
    const mentions = triggers
      .filter((trigger) => trigger.type !== "watch")
      .map((trigger) => ({ trigger, ...(channel ? { channel } : {}) }));
    const watches = new Map<string, WatchTrigger[]>();
    let classified = 0;
    for (const trigger of triggers) {
      if (trigger.type !== "watch") continue;
      const more = trigger.watch.classifier ? 1 : 0;
      const interests = [...watches.values()].map(
        (list) => (list[0] as WatchTrigger).watch.interest_id,
      );
      if (
        !this.fits(
          runner,
          mentions.length,
          [...interests, trigger.watch.interest_id],
          classified + more,
        )
      )
        break;
      watches.set(trigger.slug, [trigger]);
      classified += more;
    }
    if (!watches.size) return;
    if (!this.hasSeen(runner, event.id, channel))
      this.markSeen(runner, event.id, channel);
    // Saved for each watch's stream too, so a restart before the rest have it
    // does not give it to these again.
    let changed = false;
    for (const [trigger] of watches.values()) {
      changed =
        this.heardIn(streamOf(runner.key, trigger as WatchTrigger), event) ||
        changed;
    }
    if (changed) this.saveCheckpoints();
    const done = runner.fanning?.id === event.id ? runner.fanning.done : [];
    runner.fanning = {
      id: event.id,
      done: new Set([...done, ...watches.keys()]),
    };
    this.give(runner, agent, mentions, watches, slug, skipped);
  }
  /** Queues catch-up's mentions, and one job per watch with its events. */
  private give(
    runner: Runner,
    agent: Agent,
    mentions: readonly { trigger: Trigger; channel?: string }[],
    watches: ReadonlyMap<string, readonly WatchTrigger[]>,
    slug: string,
    skipped: boolean,
  ) {
    // The mention pass can still be behind a watch that admitted its turn.
    if (mentions.length && slug !== MENTIONS && slug !== PRIVATE_MENTIONS) {
      const key = streamKey(runner.key, MENTIONS);
      let changed = false;
      for (const { trigger } of mentions)
        if (
          trigger.type === "mention" &&
          addressedTo(trigger.event, agent.pubkey)
        )
          changed = this.heardIn(key, trigger.event) || changed;
      if (changed) this.saveCheckpoints();
    }
    for (const { trigger, channel } of mentions)
      this.enqueue(runner, {
        trigger,
        ...(channel ? { channelId: channel } : {}),
      });
    for (const [key, list] of watches) {
      const [{ watch, interest }] = list as [WatchTrigger];
      this.submit(runner, agent, {
        trigger: {
          type: "catch-up",
          slug: key,
          watch,
          ...(interest ? { interest } : {}),
          events: list.map(({ event }) => ({ event })),
          ...(skipped && key === slug ? { skipped } : {}),
        },
        matched: {
          object: agent.attention[key] as AttentionObject,
          epoch: runner.epoch,
        },
      });
    }
  }
  /** Whether a catch-up event read for one watch is also one `trigger`'s
   * watch missed: it is past that watch's stream's checkpoint, so a watch
   * added or widened since wakes for nothing older. */
  private missed(runner: Runner, trigger: WatchTrigger) {
    const checkpoint = this.checkpoints[streamOf(runner.key, trigger)];
    return !!checkpoint && undelivered(checkpoint, trigger.event);
  }
  /** Keep progress current during admission. A relay slice may arrive as
   * several synchronous deliveries with different channel provenance. */
  private batchCheckpoints(run: () => void) {
    if (this.batchingCheckpoints) return run();
    this.batchingCheckpoints = true;
    try {
      run();
    } finally {
      this.batchingCheckpoints = false;
      if (this.heardCheckpointDirty && !this.checkpointFlushQueued) {
        this.checkpointFlushQueued = true;
        queueMicrotask(() => {
          this.checkpointFlushQueued = false;
          if (this.heardCheckpointDirty) this.saveCheckpoints();
        });
      }
    }
  }
  /** Saves the checkpoints of watches that still exist. Unsaved, catch-up
   * starts from the last saved one again, which `seen` dedupes until a
   * restart, and each stream's saved `heard` after one. */
  private saveCheckpoints() {
    if (this.restartHeld) return;
    this.checkpointsSavedAt = Date.now();
    const write = this.writeCheckpoints();
    this.checkpointWrites.add(write);
    void write
      .catch((error) =>
        console.warn("Agent catch-up progress was not saved", error),
      )
      .finally(() => this.checkpointWrites.delete(write));
  }
  private async writeCheckpoints() {
    this.heardCheckpointDirty = false;
    const keys = new Set([
      ...this.host.records().flatMap((record) =>
        // A record's `pubkey` is its membership's key.
        streamsOf({ key: record.pubkey, attention: record.attention }).map(
          (stream) => stream.key,
        ),
      ),
      // Mentions need no record: a membership added to a community has none
      // until something is saved for it there.
      ...[...this.runners.keys()].flatMap((key) => [
        streamKey(key, MENTIONS),
        streamKey(key, PRIVATE_MENTIONS),
      ]),
    ]);
    // Only a stream that went is taken out: the record is kept otherwise.
    if (Object.keys(this.checkpoints).some((key) => !keys.has(key))) {
      this.checkpoints = Object.fromEntries(
        Object.entries(this.checkpoints).filter(([key]) => keys.has(key)),
      );
      for (const key of this.restartCoverage.keys())
        if (!keys.has(key)) this.restartCoverage.delete(key);
    }
    this.checkpointsShared = true;
    this.savedCheckpoints = this.checkpoints;
    await this.host.checkpoints.write(this.checkpoints);
  }
  /** The owner's mutes changed for the agents `heard` names: their parked
   * work goes on, and muted-channels watches behind catch up. */
  mutesChanged(heard: (agent: Agent) => boolean) {
    for (const runner of this.runners.values()) {
      const agent = this.host.agent(runner.key);
      if (!agent || !heard(agent)) continue;
      for (const job of runner.parked.splice(0))
        this.submit(runner, agent, job);
      void this.drain(runner);
    }
    this.catchUp(false);
  }
  /** Matches the held events of a community's agents again, as its rosters
   * change: one now confirmed wakes the watches it matches, or none. They go
   * back through the backlog, ahead of what came after them: a confirmed
   * roster can release more than the agent has room for at once, and each is
   * already seen, so one dropped here would never come again. */
  releaseHeld(heard: (agent: Agent) => boolean) {
    for (const runner of this.runners.values()) {
      if (!runner.held.size) continue;
      const agent = this.host.ready(runner.key);
      if (!agent || !heard(agent)) continue;
      runner.backlog.unshift(...runner.held.values());
      runner.held.clear();
      this.admit(runner);
    }
  }
  private deliver(
    runner: Runner,
    agent: Agent,
    event: RelayEvent,
    channelId: string | undefined,
    addressable: boolean,
    heard = this.heard(runner, agent, event, addressable),
    done: ReadonlySet<string> = new Set(),
    replay?: true,
  ) {
    const { triggers } = heard;
    const completed = new Set([
      ...done,
      ...(heard.discarded ?? []),
      ...triggers.flatMap((trigger) =>
        trigger.type === "watch" ? [trigger.slug] : [],
      ),
    ]);
    if (heard.held) {
      runner.held.set(event.id, {
        event,
        ...(channelId ? { channelId } : {}),
        done: completed,
        addressable,
        ...(replay && { replay }),
      });
      if (runner.held.size > HELD_LIMIT) {
        runner.held.delete(runner.held.keys().next().value as string);
        console.warn(
          `Agent ${agent.name} dropped a watched event its roster held`,
        );
      }
    } else this.waitOnMutes(runner, event, heard.pending);
    this.heardLive(
      agent,
      event,
      heard.held ? completed : undefined,
      heard.pending,
    );
    for (const trigger of triggers) {
      const job = {
        trigger,
        ...(channelId ? { channelId } : {}),
        ...(trigger.type === "watch"
          ? {
              matched: {
                object: agent.attention[trigger.slug] as AttentionObject,
                epoch: runner.epoch,
              },
            }
          : {}),
      };
      if (trigger.type === "watch" && runner.catching.has(trigger.slug))
        this.wait(runner, agent, trigger.slug, job);
      else this.submit(runner, agent, job);
    }
  }
  private submit(runner: Runner, agent: Agent, job: Job) {
    const { trigger } = job;
    if (this.parked(agent, job)) runner.parked.push(job);
    else if (
      (trigger.type === "watch" || trigger.type === "catch-up") &&
      trigger.watch.classifier
    )
      this.classified(runner, agent, { ...job, trigger });
    else this.enqueue(runner, job);
  }
  /** Keeps a live event of a watch catching up until it has, as Janet stages
   * them. Past Janet's bounds the watch stops waiting: what it kept goes on
   * now, out of order, rather than be lost. */
  private wait(runner: Runner, agent: Agent, slug: string, job: Job) {
    const waiting = runner.waiting.get(slug) ?? { jobs: [], bytes: 0 };
    runner.waiting.set(slug, waiting);
    waiting.jobs.push(job);
    waiting.bytes += sizeOf((job.trigger as WatchTrigger).event);
    if (waiting.jobs.length <= WAITING_LIMIT && waiting.bytes <= WAITING_BYTES)
      return;
    console.warn(
      `Agent ${agent.name} heard too much for ${slug} while it caught up; it goes on out of order`,
    );
    const catching = new Set(runner.catching);
    catching.delete(slug);
    this.setCatching(runner, catching);
  }
  /** Sets the watches catching up; the live events of any others that
   * waited go on, oldest first, as the agent has room. */
  private setCatching(runner: Runner, catching: ReadonlySet<string>) {
    runner.catching = catching;
    const released: Job[] = [];
    for (const [slug, { jobs }] of runner.waiting)
      if (!catching.has(slug)) {
        runner.waiting.delete(slug);
        released.push(...jobs);
      }
    if (!released.length) return;
    const event = (job: Job) => (job.trigger as WatchTrigger).event;
    runner.later.push(
      ...released.sort((a, b) => oldestFirst(event(a), event(b))),
    );
    this.admit(runner);
  }
  /** Voids the agent's queued and waiting watch work. */
  private dropWatchWork(runner: Runner) {
    runner.queues.watch.length = 0;
    runner.later.length = 0;
    runner.waiting.clear();
  }
  /** Runs a matched watch's classifier, then queues the event if it passes.
   * The classifier runs after the watch's selectors and filter, and before the
   * event takes a queue slot, as in Janet. Without a key, or when it fails,
   * the event passes and its turn is told why. Results queue in the order the
   * events arrived, whichever call finishes first. A catch-up's events are
   * each classified, and the ones that pass queue together. */
  private classified(
    runner: Runner,
    agent: Agent,
    job: Job & { trigger: WatchTrigger | CatchUpTrigger | SourceTrigger },
  ) {
    const { trigger } = job;
    const events =
      trigger.type === "source"
        ? []
        : trigger.type === "watch"
          ? [trigger.event]
          : trigger.events.map(({ event }) => event);
    const inputs =
      trigger.type === "source"
        ? [{ source: { provider: trigger.watch.provider, text: trigger.text } }]
        : events.map((event) => ({ event }));
    const interest = trigger.watch.interest_id;
    // Never bypassed: without room the event is dropped, like a full queue.
    if (!this.fits(runner, 0, [interest], inputs.length)) {
      if (trigger.type !== "source")
        console.warn(`Agent ${agent.name} dropped an event to classify`);
      return false;
    }
    runner.classifying += inputs.length;
    if (trigger.type === "source") this.sourceJobs.set(job, agent.key);
    const count = (by: number) => {
      const next = (runner.classifyingIn.get(interest) ?? 0) + by;
      if (next) runner.classifyingIn.set(interest, next);
      else runner.classifyingIn.delete(interest);
    };
    count(1);
    // Hands the queue and Interest room it holds to its queued job, or gives
    // it back. Cancelled, it gives that back at once; its classifier keeps
    // its in-flight place until it settles.
    let roomHeld = true;
    const release = () => {
      if (!roomHeld) return;
      roomHeld = false;
      count(-1);
      runner.classifyingJobs.delete(job);
    };
    let classifying = true;
    const unreserve = () => {
      release();
      if (!classifying) return;
      classifying = false;
      runner.classifying -= inputs.length;
    };
    const lifetime = runner.controller.signal;
    // Source output belongs to its watch registration, which can survive a
    // harness change. Event classification still belongs to its original run.
    const sameRunner = () =>
      this.runners.get(runner.key) === runner &&
      (trigger.type === "source" || !lifetime.aborted);
    const live = () =>
      sameRunner() &&
      !this.cancelled.has(job) &&
      this.stillCurrent(runner, job);
    runner.classifyingJobs.set(job, { live, release });
    // Checked as non-null by the caller.
    const classifier = trigger.watch.classifier as NonNullable<
      EventWatch["classifier"]
    >;
    const kinds = trigger.type === "source" ? [] : trigger.watch.kinds;
    const outcomes = Promise.all(
      inputs
        .map((input) =>
          this.classify(
            runner,
            agent,
            classifier,
            kinds,
            input,
            // Each event is checked on its own, in a channel confirmed muted
            // for a muted-channels watch: one not stops here even while the
            // rest of its catch-up still runs.
            () =>
              live() &&
              (trigger.type === "source" ||
                !("event" in input) ||
                watchMatches(trigger.watch, input.event, this.muted(agent))),
          ),
        )
        .map((outcome) =>
          outcome.catch((error) => {
            console.warn(
              `Agent ${agent.name} could not classify an event`,
              error,
            );
            return undefined;
          }),
        ),
    );
    const previous = runner.classified;
    runner.classified = (async () => {
      try {
        await previous;
        const results = await outcomes;
        if (!sameRunner()) return;
        unreserve();
        // Cancelled with wake_cancel while its classifier ran.
        if (this.cancelled.has(job)) return;
        if (trigger.type === "watch" || trigger.type === "source") {
          const [result] = results;
          if (result)
            this.enqueue(runner, {
              ...job,
              trigger: { ...trigger, classifier: result },
            });
          return;
        }
        const passed = events.flatMap((event, index) => {
          const result = results[index];
          return result ? [{ event, classifier: result }] : [];
        });
        if (passed.length)
          this.enqueue(runner, {
            ...job,
            trigger: { ...trigger, events: passed },
          });
      } finally {
        unreserve();
        if (trigger.type === "source") {
          this.sourceJobs.delete(job);
          const object = job.matched?.object;
          if (object && !live()) this.failedSources.add(object);
          if (
            object &&
            sourceCompleted(this.host.record(agent.key).sourceRuns, object)
          )
            await this.completeSource(
              agent.key,
              object,
              job.matched?.revision,
            ).catch((error) =>
              console.warn("Attention source completion was not saved", error),
            );
        }
      }
    })();
    return true;
  }
  /** The classifier's outcome for one event, or undefined when it does not
   * pass or should no longer be acted on. */
  private async classify(
    runner: Runner,
    agent: Agent,
    classifier: NonNullable<EventWatch["classifier"]>,
    kinds: readonly number[],
    input:
      | { event: RelayEvent }
      | { source: { provider: string; text: string } },
    live: () => boolean,
  ): Promise<ClassifierOutcome | undefined> {
    const decisions = this.host.decisions();
    if (!decisions) return notRun();
    // A provider still checking its setup, such as reading a saved key, is
    // waited for rather than let the event pass unchecked, for as long as a
    // decision may take; one still checking then does not run. One that
    // cannot confirm its setup is still asked: it may be able to answer.
    await statusKnown(decisions, agent.relay);
    const status = decisions.status(agent.relay);
    if (
      status === "needs-setup" ||
      status === "unavailable" ||
      status === "checking"
    )
      return notRun();
    // As on hosted agents, only once a classifier could run.
    const skipped = "event" in input && textless(input.event, kinds);
    if (skipped) return skipped.result;
    // Only the copy of the app that holds the agent sends its events out.
    if (!(await this.claim(runner)) || !live()) return undefined;
    const facts: ClassifierInput =
      "event" in input
        ? {
            classifier,
            event: input.event,
            author: {
              role: input.event.pubkey === agent.owner ? "owner" : "other",
              name: this.host.displayName(agent, input.event.pubkey),
            },
            context: await this.host.context(agent, input.event),
          }
        : { classifier, ...input };
    if (!live()) return undefined;
    const { pass, result } = await classify(decisions, {
      ...facts,
      community: agent.relay,
    });
    return pass ? result : undefined;
  }
  /** Whether the agent's owner muted a channel, undefined while unknown. */
  private muted(agent: Agent) {
    const mutes = this.host.mutes ? this.host.mutes(agent) : null;
    return (channel: string) =>
      mutes === undefined ? undefined : !!mutes?.includes(channel);
  }
  /** Notes that the muted-channels watches `slugs` wait on `event` for the
   * owner's mutes. Past PENDING_LIMIT, each catch-up rereads all it saw. */
  private waitOnMutes(
    runner: Runner,
    event: RelayEvent,
    slugs: readonly string[] = [],
  ) {
    for (const slug of slugs) {
      const ids = runner.pending.get(slug) ?? new Set<string>();
      if (typeof ids !== "number") ids.add(event.id);
      runner.pending.set(
        slug,
        typeof ids !== "number" && ids.size <= PENDING_LIMIT ? ids : seconds(),
      );
    }
  }
  /** Whether a job's `event` still matches its watch now. Unknown mutes
   * count as muted: work admitted while they were known waits for them at
   * dequeue (`parked`) and before its classifier runs. */
  private stillMatches(agent: Agent, watch: EventWatch, event: RelayEvent) {
    const muted = this.muted(agent);
    return watchMatches(watch, event, (channel) => muted(channel) ?? true);
  }
  /** Whether a queued job waits for the owner's mutes to be known. */
  private parked(agent: Agent, { trigger }: Job) {
    return (
      (trigger.type === "watch" || trigger.type === "catch-up") &&
      trigger.watch.channels === "muted" &&
      this.host.mutes?.(agent) === undefined
    );
  }
  /** What `event` wakes now, and whether other matching watches still wait
   * for its channel's roster to be confirmed. Mentions wake an agent only in
   * what the owner's app hears for the owner: an event it has only because
   * watches keep its channel live, or looked the channel up, is not
   * `addressable`, and only watches hear it. */
  private heard(
    runner: Runner,
    agent: Agent,
    event: RelayEvent,
    addressable: boolean,
    done: ReadonlySet<string> = new Set(),
  ): Heard {
    if (this.stopped[runner.key]?.[event.id] !== undefined)
      return { triggers: [] };
    // A one-to-one DM is always addressed to the other member, whoever else it
    // names, so no mention is needed. Only new messages: an edit is not a new
    // turn, and a reaction is not conversation. A group DM still needs the
    // mention.
    if (
      addressable &&
      event.kind === 9 &&
      event.pubkey !== agent.pubkey &&
      this.host.dm(agent, event)
    )
      return { triggers: [{ type: "mention", event }] };
    // An addressed event the owner's app hears for the owner never reaches a
    // watch. Only conversation starts a run, not an encrypted DM (kind 4) it
    // cannot read yet. A reaction to its message is not addressed, so a watch
    // can still hear it. One from someone who can't direct the agent is heard
    // as if untagged: a watch takes it only as what it watches for.
    if (addressable && addressedTo(event, agent.pubkey)) {
      if (!CHAT_KINDS.includes(event.kind)) return { triggers: [] };
      if (this.takesAsMention(agent, event))
        return { triggers: [{ type: "mention", event }] };
    }
    // Nor does one a plugin delivered as a mention.
    if (runner.delivered.has(event.id)) return { triggers: [] };
    // An agent whose Attention waits for startup, or for its attention on the
    // relay, holds what it would hear.
    const pending = !!agent.attentionPending;
    const waiting = !agent.attentionEnabled && (pending || this.starting());
    if (!agent.attentionEnabled && !waiting) return { triggers: [] };
    // A muted-channels watch takes nothing while the mutes are unknown: it
    // waits on the event, and its catch-up reads it once they are known.
    const muted = this.muted(agent);
    const unknown = this.isOwn(agent, event)
      ? () => false
      : (channel: string) => muted(channel) ?? true;
    const waits: string[] = [];
    const matches = this.watches(runner, agent).filter(({ slug, watch }) => {
      if (done.has(slug)) return false;
      if (watchMatches(watch, event, muted)) return true;
      if (watch.channels === "muted" && watchMatches(watch, event, unknown))
        waits.push(slug);
      return false;
    });
    // While its relay set is read, its watches may differ from the ones
    // here, so one none of them takes waits too: catch-up reads only up to
    // the connect on a channel live covers, and the set's watches match it
    // once it is read. Not one no watch could take, or in a channel it can't
    // read.
    if (!matches.length && !waits.length) {
      if (
        !(waiting && pending) ||
        !watchable(event) ||
        this.host.reads(agent, event) === false
      )
        return { triggers: [] };
      this.heldPending.add(agent.key);
      return { triggers: [], held: true };
    }
    if (waiting) {
      // Not for a stream last seen hidden: Attention was off then, so showing
      // it wakes nothing from before. While its relay set is read, a watch
      // that set brings may still take it.
      const hidden = (match: (typeof matches)[number]) => {
        const key = streamOf(agent.key, { ...match, event });
        return !!key && !!this.checkpoints[key]?.hidden;
      };
      const discarded = matches.filter(hidden).map(({ slug }) => slug);
      if (discarded.length === matches.length && !pending)
        return { triggers: [] };
      if (pending) this.heldPending.add(agent.key);
      else this.heldForStartup = true;
      return { triggers: [], held: true, discarded };
    }
    const reads = this.host.reads(agent, event);
    if (reads === undefined) return { triggers: [], held: true };
    if (!reads) return { triggers: [] };
    const destinations = matches.map(({ watch }) =>
      watch.channel
        ? this.host.member(agent, { tags: [["h", watch.channel]] })
        : true,
    );
    const triggers = matches.flatMap((match, index) =>
      destinations[index] ? [{ type: "watch" as const, event, ...match }] : [],
    );
    return {
      triggers,
      ...(waits.length && { pending: waits }),
      discarded: matches.flatMap(({ slug }, index) =>
        destinations[index] === false ? [slug] : [],
      ),
      ...(destinations.includes(undefined) ? { held: true as const } : {}),
    };
  }
  /** Whether a stopped turn may resume without the owner's answer: its
   * sender may still direct the agent, and it is recent. */
  private autoResumable(agent: Agent, event: RelayEvent) {
    return (
      this.takesAsMention(agent, event) &&
      Date.now() / 1000 - event.created_at <= AUTO_RESUME_MAX_AGE_SECONDS
    );
  }
  /** Whether a tagged chat event goes to the agent's mention path: one that
   * may be its owner's (`mayDirect`), or in a DM its owner can't read, which
   * no watch hears. */
  private takesAsMention(agent: Agent, event: RelayEvent) {
    return (
      mayDirect(event, agent.owner, agent.pubkey, (pubkey) =>
        this.host.profile?.(agent, pubkey),
      ) || !!this.host.ownerHidden?.(agent, event)
    );
  }
  /** The job as it should run now, or undefined when it should not run: a
   * watch's event is matched again against the agent's current attention, so
   * one turned off, disabled, removed, replaced or changed since it was
   * queued wakes nothing, even if it now matches again. */
  private current(runner: Runner, agent: Agent, job: Job): Job | undefined {
    const { trigger } = job;
    if (job.guardedWake && !job.guardedWake.current()) return undefined;
    if (job.sourceCurrent && !job.sourceCurrent()) return undefined;
    if (trigger.type === "source" && job.matched) {
      const { object, epoch } = job.matched;
      return agent.attentionEnabled &&
        epoch === runner.epoch &&
        agent.attention[object.slug] === object &&
        object.value.type === "source" &&
        object.value.enabled &&
        !interestPaused(agent.attention, object.value.interest_id)
        ? job
        : undefined;
    }
    if (trigger.type !== "watch" && trigger.type !== "catch-up") return job;
    if (!agent.attentionEnabled) return undefined;
    if (
      !job.matched ||
      job.matched.epoch !== runner.epoch ||
      agent.attention[trigger.slug] !== job.matched.object
    )
      return undefined;
    if (trigger.type === "catch-up") {
      const match = this.watches(runner, agent).find(
        ({ slug }) => slug === trigger.slug,
      );
      const events = trigger.events.filter(
        ({ event }) => match && this.stillMatches(agent, match.watch, event),
      );
      if (!match || !events.length) return undefined;
      return {
        ...job,
        trigger: {
          type: "catch-up",
          slug: trigger.slug,
          watch: match.watch,
          ...(match.interest ? { interest: match.interest } : {}),
          events,
          ...(trigger.skipped ? { skipped: true } : {}),
        },
      };
    }
    const match = this.watches(runner, agent).find(
      ({ slug, watch }) =>
        slug === trigger.slug && this.stillMatches(agent, watch, trigger.event),
    );
    if (!match) return undefined;
    return {
      ...job,
      trigger: {
        type: "watch",
        event: trigger.event,
        ...match,
        ...(trigger.classifier ? { classifier: trigger.classifier } : {}),
      },
    };
  }

  /** Whether `job`, already started, should still run: the rule `current()`
   * applies to a queued job, asked again for work a type queued itself. */
  private stillCurrent(runner: Runner, job: Job) {
    if (job.guardedWake && !job.guardedWake.current()) return false;
    const agent = this.host.agent(runner.key);
    if (!agent) return false;
    const { trigger } = job;
    if (addressed(trigger)) return true;
    if (
      trigger.type === "watch" ||
      trigger.type === "catch-up" ||
      trigger.type === "source"
    )
      return !!this.current(runner, agent, job);
    // A timer occurrence belongs to the object and epoch it fell due under:
    // attention off and on again, or a disable and rearm, voids it.
    const object = agent.attention[trigger.slug];
    return (
      agent.attentionEnabled &&
      !!job.matched &&
      job.matched.epoch === runner.epoch &&
      object === job.matched.object &&
      object.value.type === "timer" &&
      object.value.enabled &&
      !interestPaused(agent.attention, object.value.interest_id)
    );
  }

  // Spec schedule rules: occurrence k is due at armed_at + k × interval, or at
  // the schedule's k-th local time. At most one runs when overdue, then the next
  // is due an interval after it ran, or at the schedule's next local time. A
  // timer with no saved state counts what was already due as used (see
  // timerState). Checked as a run starts, so no timer has more than one occurrence waiting, and one removed,
  // disabled or expired meanwhile never runs. The longest-waiting timer runs first,
  // so one whose runs outlast its interval cannot hold back the others.
  private dueTimer(
    runner: Runner,
    agent: Agent,
    idle: (interest: string) => boolean,
  ): Job | undefined {
    // Off, timers keep their saved state; one overdue runs once when back on.
    if (!agent.attentionEnabled) return undefined;
    // A pending change may rearm, restart or remove a timer: a later tick
    // runs from the record it saves.
    if (this.host.changing(agent.key)) return undefined;
    const now = seconds();
    const timers = this.host.timers(agent.key);
    let changed: TimerProgress = {};
    let next:
      | {
          slug: string;
          timer: TimerWatch;
          object: AttentionObject;
          state: TimerState;
        }
      | undefined;
    for (const object of Object.values(agent.attention)) {
      const timer = object.value;
      if (
        timer.type !== "timer" ||
        !timer.enabled ||
        interestPaused(agent.attention, timer.interest_id)
      )
        continue;
      const saved = timers[object.slug];
      const state = timerState(timer, saved, now);
      if (state !== saved)
        changed = { ...changed, [object.slug]: { seen: saved, next: state } };
      if (now < state.nextDue || timerSpent(timer, state, now)) continue;
      if (
        timer.channel &&
        this.host.member(agent, { tags: [["h", timer.channel]] }) !== true
      )
        continue;
      // Its Interest's lane is busy: it goes once that lane is free.
      if (!idle(timer.interest_id)) continue;
      if (!next || state.nextDue < next.state.nextDue)
        next = { slug: object.slug, timer, object, state };
    }
    const ran = next && {
      ...next.state,
      used: next.state.used + 1,
      nextDue: nextOccurrence(next.timer, now),
    };
    if (next && ran)
      changed = {
        ...changed,
        [next.slug]: { seen: timers[next.slug], next: ran },
      };
    if (Object.keys(changed).length) this.host.progress(agent.key, changed);
    if (!next || !ran) return undefined;
    const { slug, timer, object } = next;
    const interest = agent.attention[`interest/${timer.interest_id}`]?.value;
    return {
      wake: timerWakeId(slug, next.state.nextDue),
      trigger: {
        type: "timer",
        slug,
        timer,
        ...(interest?.type === "interest" ? { interest } : {}),
        spent: timerSpent(timer, ran, ran.nextDue),
      },
      matched: {
        object,
        epoch: runner.epoch,
        revision: this.host.revision?.(agent.key, object.slug),
      },
    };
  }

  /** The id wake_list gives a waiting job, stable while it waits. */
  private wakeId(job: Job) {
    job.wake ??= `wake-${bytesToHex(crypto.getRandomValues(new Uint8Array(6)))}`;
    return job.wake;
  }
  /** Why none of the agent's wakes can start now, if one stops them all. */
  private wakesPaused(runner: Runner | undefined, agent: Agent | undefined) {
    if (!runner || !agent)
      return "This copy of the app is not running this agent.";
    // The attention tools run only while Attention is shown, so from one
    // this means its attention on the relay is not read yet or can't be.
    if (!agent.attentionEnabled)
      return agent.attentionPending
        ? "Its attention is still loading; no watch or timer wakes until it is."
        : agent.attentionProblem
          ? `${agent.attentionProblem.replace(/\.$/, "")}. No watch or timer wakes until then.`
          : "Attention is off; no watch or timer wakes.";
    if (!this.host.ready(runner.key))
      return "Its community is not connected; wakes start once it is.";
    if (runner.transitioning)
      return "Its agent type or provider is changing; wakes start after.";
    if (runner.activityClaimed === false)
      return "Another copy of the app holds this agent; wakes start there.";
    return undefined;
  }
  /** The wakes the agent's watches and timers have running, queued or held:
   * running first, then queued oldest first (a free Interest lane takes its
   * oldest), then held. A wake its watch's change, removal or pause voided
   * is left out: it never runs. */
  wakes(key: AgentKey, filter: WakeFilter = {}): WakeList {
    const runner = this.runners.get(key);
    const agent = this.host.agent(key);
    const paused = this.wakesPaused(runner, agent);
    if (!runner || !agent) return { ...(paused ? { paused } : {}), wakes: [] };
    const wakes: WakeSummary[] = [];
    const busyLanes = [...runner.busy].filter((lane) => lane !== "mention");
    const lanesFull = busyLanes.length >= INTEREST_LANES;
    const ready = this.host.ready(key);
    const add = (job: Job, state: WakeSummary["state"], reason?: string) => {
      const wake = summary(job.trigger);
      // One its watch's change, removal or pause voided never runs.
      if (!wake || !this.current(runner, ready ?? agent, job)) return;
      wakes.push({
        id: this.wakeId(job),
        ...wake,
        state,
        ...(reason ? { reason } : {}),
      });
    };
    for (const { job, at } of runner.active.values()) {
      const wake = summary(job.trigger);
      if (wake)
        wakes.push({
          id: this.wakeId(job),
          ...wake,
          state: "running",
          started_at: at,
        });
    }
    for (const job of runner.queues.watch)
      add(
        job,
        "queued",
        runner.busy.has(`interest/${interestOf(job.trigger)}`)
          ? "Waits for its Interest's running wake."
          : lanesFull
            ? `Waits for one of the ${INTEREST_LANES} attention lanes.`
            : undefined,
      );
    for (const job of runner.later)
      add(job, "queued", "Waits for room in the agent's queue.");
    const timers = this.dueTimers(runner, agent);
    wakes.push(...timers.filter((wake) => wake.state === "queued"));
    // One whose run ended has its result discarded: it never runs.
    for (const [job, { live }] of runner.classifyingJobs)
      if (live()) add(job, "held", "Its watch's classifier is checking it.");
    for (const { jobs } of runner.waiting.values())
      for (const job of jobs)
        add(job, "held", "Waits for its watch to finish catching up.");
    wakes.push(...timers.filter((wake) => wake.state === "held"));
    const unmatched = runner.held.size + runner.backlog.length;
    return {
      ...(paused ? { paused } : {}),
      wakes: wakes.filter(
        (wake) =>
          (!filter.interest || wake.interest_id === filter.interest) &&
          (!filter.watch || wake.watch === filter.watch),
      ),
      ...(unmatched ? { unmatched } : {}),
    };
  }
  /** Each timer occurrence that is due and not running, with what it waits
   * for, as `dueTimer` would find it. */
  private dueTimers(runner: Runner, agent: Agent): WakeSummary[] {
    // Off, none runs, as in dueTimer; its objects may be a stale snapshot.
    if (!agent.attentionEnabled) return [];
    const now = seconds();
    const timers = this.host.timers(agent.key);
    const due: WakeSummary[] = [];
    for (const object of Object.values(agent.attention)) {
      const timer = object.value;
      if (timer.type !== "timer" || !timer.enabled) continue;
      const state = timerState(timer, timers[object.slug], now);
      if (now < state.nextDue || timerSpent(timer, state, now)) continue;
      const member = timer.channel
        ? this.host.member(agent, { tags: [["h", timer.channel]] })
        : true;
      const interest = timer.interest_id;
      const lanes = [...runner.busy].filter((lane) => lane !== "mention");
      // Held: waiting on something other than its turn in the lanes.
      const [waits, reason] = interestPaused(agent.attention, interest)
        ? ["held", "Its Interest is paused."]
        : this.host.changing(agent.key)
          ? ["held", "Waits for an attention change to save."]
          : member === false
            ? [
                "held",
                "Blocked: the agent is not a member of its delivery channel.",
              ]
            : member === undefined
              ? ["held", "Waits for confirmed destination membership."]
              : runner.busy.has(`interest/${interest}`) ||
                  runner.queues.watch.some(
                    (job) => interestOf(job.trigger) === interest,
                  )
                ? [
                    "queued",
                    "Waits for its Interest's running and queued wakes.",
                  ]
                : lanes.length >= INTEREST_LANES
                  ? [
                      "queued",
                      `Waits for one of the ${INTEREST_LANES} attention lanes.`,
                    ]
                  : ["queued", undefined];
      due.push({
        id: timerWakeId(object.slug, state.nextDue),
        watch: object.slug.replace(/^watch\//, ""),
        interest_id: interest,
        kind: "timer",
        state: waits as WakeSummary["state"],
        due_at: state.nextDue,
        ...(reason ? { reason } : {}),
      });
    }
    return due.sort((a, b) => (a.due_at ?? 0) - (b.due_at ?? 0));
  }
  /** The waiting job wake_list named `id`, with the list that holds it. */
  private findWake(runner: Runner, agent: Agent, id: string) {
    const lists: { list: Job[]; waiting?: string }[] = [
      { list: runner.queues.watch },
      { list: runner.later },
      ...[...runner.waiting].map(([waiting, { jobs }]) => ({
        list: jobs,
        waiting,
      })),
    ];
    for (const { list, waiting } of lists) {
      const index = list.findIndex((job) => job.wake === id);
      const job = list[index];
      if (job && this.current(runner, agent, job))
        return { list, index, job, waiting };
    }
    return undefined;
  }
  /** Takes the job `findWake` found out of its list, with the room it held. */
  private take(
    runner: Runner,
    found: NonNullable<ReturnType<AgentRunners["findWake"]>>,
  ) {
    found.list.splice(found.index, 1);
    if (found.list === runner.queues.watch) {
      // It was charged to the rate when it queued; a later window owes it
      // nothing.
      const rate = runner.rates.watch;
      if (
        this.charged.get(found.job) === rate.windowStart &&
        Date.now() - rate.windowStart < RATE_WINDOW_MS
      )
        rate.admitted = Math.max(0, rate.admitted - 1);
    }
    if (found.waiting === undefined) return;
    const waiting = runner.waiting.get(found.waiting);
    if (!waiting) return;
    waiting.bytes -= sizeOf((found.job.trigger as WatchTrigger).event);
    if (!waiting.jobs.length) runner.waiting.delete(found.waiting);
  }
  /** A wake's watch must be in `interest`, when one scopes the call. */
  private wakeScope(wake: WakeSummary | undefined, interest?: string) {
    if (interest && wake && wake.interest_id !== interest)
      throw new AttentionError(
        "wrong-scope",
        `wake ${wake.id} belongs to Interest ${wake.interest_id}`,
      );
  }
  /** Drops one queued or held event wake, or skips a due timer occurrence,
   * which then counts as used, as if it ran. A running wake is not stopped. */
  cancelWake(key: AgentKey, id: string, interest?: string): WakeSummary {
    const runner = this.runners.get(key);
    const agent = this.host.agent(key);
    if (!runner || !agent)
      throw new AttentionError("not-found", `no wake ${id}`);
    const listed = this.wakes(key).wakes.find((wake) => wake.id === id);
    this.wakeScope(listed, interest);
    if (listed?.state === "running")
      throw new AttentionError(
        "invalid-operation",
        `wake ${id} is running; it can't be cancelled`,
      );
    if (listed?.kind === "source")
      throw new AttentionError(
        "invalid-operation",
        `wake ${id} is a source wake; disable its watch instead`,
      );
    if (listed?.kind === "timer") {
      const slug = `watch/${listed.watch}`;
      const timer = agent.attention[slug]?.value;
      const saved = this.host.timers(key)[slug];
      if (timer?.type !== "timer")
        throw new AttentionError("not-found", `no wake ${id}`);
      // Its saved progress is only this copy's to spend while its
      // attention is live and it holds the agent.
      const paused = this.wakesPaused(runner, agent);
      if (paused)
        throw new AttentionError(
          "invalid-operation",
          `can't cancel wake ${id} now: ${paused}`,
        );
      // A pending change may rearm, restart or remove it, as in dueTimer.
      if (this.host.changing(key))
        throw new AttentionError(
          "invalid-operation",
          `an attention change is saving; try cancelling wake ${id} again`,
        );
      const now = seconds();
      const state = timerState(timer, saved, now);
      this.host.progress(key, {
        [slug]: {
          seen: saved,
          next: {
            ...state,
            used: state.used + 1,
            nextDue: nextOccurrence(timer, now),
          },
        },
      });
      void this.drain(runner);
      return listed;
    }
    const ready = this.host.ready(key);
    const found = ready && this.findWake(runner, ready, id);
    if (found) this.take(runner, found);
    else {
      const classifying = [...runner.classifyingJobs.keys()].find(
        (job) => job.wake === id,
      );
      // Listed, it still waits, but only a ready agent's can be taken out.
      if (!classifying && listed && !ready)
        throw new AttentionError(
          "invalid-operation",
          `can't cancel wake ${id} now: ${this.wakesPaused(runner, agent) ?? "this agent can't take wakes now."}`,
        );
      if (!classifying || !listed)
        throw new AttentionError("not-found", `no wake ${id}`);
      // Its classifier still settles in order; its result is then dropped.
      this.cancelled.add(classifying);
      runner.classifyingJobs.get(classifying)?.release();
    }
    if (!listed) throw new AttentionError("not-found", `no wake ${id}`);
    // Room it took may let held work, or a due timer behind it, in.
    this.admit(runner);
    void this.drain(runner);
    return listed;
  }
  /** Queues `job`, or drops it when the lane is full; returns whether queued. */
  private enqueue(
    runner: Runner,
    job: Job,
    capacity: "drop" | "defer" = "drop",
  ) {
    // Like a tag, a mention a plugin delivered (`deliverMention`) means no
    // watch turn for the same message.
    if (
      job.trigger.type === "watch" &&
      runner.delivered.has(job.trigger.event.id)
    )
      return true;
    if (job.trigger.type === "mention") {
      runner.mentioned.set(job.trigger.event.id, job.trigger.event.created_at);
      if (job.startupContext === undefined)
        job.startupContext = job.trigger.resumed ? null : {};
    }
    const now = Date.now();
    const lane = laneOf(job.trigger);
    const rate = runner.rates[lane];
    const queue = runner.queues[lane];
    if (now - rate.windowStart >= RATE_WINDOW_MS) {
      rate.windowStart = now;
      rate.admitted = 0;
    }
    const interest = interestOf(job.trigger);
    if (
      !this.fits(
        runner,
        lane === "mention" ? 1 : 0,
        interest === undefined ? [] : [interest],
        0,
      )
    ) {
      if (capacity === "defer") return false;
      if (runner.activityClaimed) {
        this.showWork(runner, job);
        job.work?.finish({
          ok: false,
          error:
            "Agent is busy and could not queue this request. Try again when it finishes.",
        });
      }
      console.warn(
        `Agent ${this.host.agent(runner.key)?.name} dropped an event`,
      );
      return false;
    }
    rate.admitted++;
    this.charged.set(job, rate.windowStart);
    if (runner.activityClaimed) this.showWork(runner, job);
    queue.push(job);
    void this.drain(runner);
    return true;
  }
  /** Drops the queued mentions. `forget` forgets the resumed ones saved as
   * working too; otherwise they stay saved for the copy that runs the agent. */
  private dropMentions(runner: Runner, forget = false) {
    const resumed = runner.queues.mention.flatMap(({ trigger }) =>
      trigger.type === "mention" && trigger.resumed ? [trigger.event.id] : [],
    );
    for (const job of [...runner.queues.mention])
      job.guardedWake?.drop("unavailable");
    runner.queues.mention.length = 0;
    if (forget && resumed.length) this.unmark(runner.key, resumed);
  }

  private showWork(runner: Runner, job: Job, destination?: ConversationWake) {
    if (job.work) return;
    const trigger = job.trigger;
    const wake =
      destination ??
      (trigger.type === "plugin" || trigger.type === "attention"
        ? trigger
        : undefined);
    const event =
      trigger.type === "mention" ? trigger.event : wake && wakeAnchor(wake);
    if (!event) return;
    const agent = this.host.agent(runner.key);
    const scope = agent && this.host.scope(agent);
    const channelId =
      wake?.channel ??
      job.channelId ??
      event.tags.find(([key]) => key === "h")?.[1];
    if (!scope || !channelId) return;
    const channel = this.host.channel(agent, event);
    // A mention's work is where its turn will be, by the turn's own rule:
    // a thread on a top-level mention, from the start, or where a resumed
    // turn was placed. `placed` moves it if a plugin places the turn
    // elsewhere. A DM is answered at its top level, so its work stays there.
    const place =
      trigger.type === "mention" && channel?.channelType !== "dm"
        ? placeOf(
            trigger,
            channelId,
            channel?.channelType === "solo",
            job.placed?.placement,
          )
        : undefined;
    const threadRootId =
      place && "root" in place ? place.root : threadReference(event)?.rootId;
    const thread = place
      ? "root" in place
      : threadRootId &&
        channel?.channelType !== "solo" &&
        channel?.channelType !== "dm";
    const soloChat =
      channel?.channelType === "solo" &&
      !channel.cached &&
      !channel.pending &&
      !channel.metadataPending;
    const conversationName = channel?.name?.trim();
    runner.worked.add(scope);
    job.work = this.host.activity.begin(
      {
        scope,
        agent: runner.member.pubkey,
        channelId,
        messageId: event.id,
        ...(wake
          ? {
              syntheticMessage: true,
              ...(trigger.type === "timer"
                ? { attentionTimerId: trigger.slug }
                : {}),
              ...(wake.text ? { requestText: wake.text } : {}),
            }
          : {}),
        threadRootId: threadRootId ?? event.id,
        sourceRootId:
          channel?.channelType === "solo" ||
          channel?.channelType === "dm" ||
          (wake && !wake.root)
            ? null
            : (threadRootId ?? event.id),
        ...(thread ? { thread: true } : {}),
        ...(soloChat ? { soloChat: true } : {}),
        ...(soloChat && conversationName ? { conversationName } : {}),
      },
      // A resumed mention must not reuse its resume marker on retry.
      addressed(trigger) && !job.guardedWake
        ? () => {
            if (this.restartHeld)
              throw new Error(
                "The agent is busy and could not retry this request",
              );
            this.enqueue(runner, {
              trigger:
                trigger.type === "mention"
                  ? { type: "mention", event: trigger.event }
                  : trigger,
              startupContext: job.startupContext,
              ...(job.channelId ? { channelId: job.channelId } : {}),
              ...(job.nativePlacement ? { nativePlacement: true } : {}),
              ...(job.note ? { note: job.note } : {}),
              ...(job.placed ? { placed: job.placed } : {}),
            });
          }
        : undefined,
      trigger.type === "mention"
        ? { author: trigger.event.pubkey, text: trigger.event.content }
        : undefined,
    );
    if (
      !soloChat &&
      channel?.channelType === "solo" &&
      channel.pending &&
      !channel.cached &&
      !channel.metadataPending
    ) {
      const starting = this.host.starting?.(agent, channelId);
      if (starting)
        void starting.then(
          () => {
            const confirmed = this.host.channel(agent, event);
            if (
              confirmed?.channelType === "solo" &&
              !confirmed.cached &&
              !confirmed.metadataPending
            )
              job.work?.confirmSolo(confirmed.name ?? undefined);
          },
          () => {},
        );
    }
  }

  // Mentions run one at a time, in arrival order. Beside them, attention work
  // runs in Janet's lanes: each Interest's jobs one at a time, in arrival
  // order and then a due timer, and at most INTEREST_LANES Interests at once;
  // a freed lane goes to the oldest waiting job. Each job runs the agent as it
  // is when the job starts. While its community's session is not live the
  // queue pauses and update() resumes it; a type that cannot run drops what is
  // queued. A mention run that ignores its deadline stops holding its lane
  // when the deadline passes; an Interest's lane is held until its work
  // settles, so its turns never overlap, up to TIMEOUT_LIMIT_MS. Runs are not
  // otherwise fenced.
  private async drain(runner: Runner) {
    if (runner.running || runner.transitioning) return;
    runner.running = true;
    while (this.runners.get(runner.key) === runner) {
      const agent = this.host.ready(runner.key);
      if (agent) delete runner.changed;
      const type = runner.type;
      const run = type?.run;
      // A reload pauses new starts; custody and queued work wait for it.
      if (!agent && type && run && this.retained(runner)) break;
      // An agent this copy cannot run is left to another copy of the app.
      if (!agent || !type || !run) {
        if (agent) {
          this.clearActivity(runner);
          this.dropMentions(runner);
          runner.queues.watch.length = 0;
        }
        await this.release(runner);
        // It may have come back into view, or gained its type, meanwhile.
        if (this.host.ready(runner.key) !== agent || runner.type !== type)
          continue;
        break;
      }
      // Every copy of the app on this machine hears the same events; only the
      // one holding the agent runs them. Asked on every wake too, so a copy
      // takes over within a tick of the holder quitting or letting go.
      const held = await this.claim(runner);
      if (!held) {
        this.clearActivity(runner);
        runner.activityClaimed = false;
        // Only confirmed custody elsewhere discards this copy's work. An
        // uncertain claim stays closed and retries the same queues on a wake.
        if (held === false) {
          this.dropMentions(runner);
          runner.queues.watch.length = 0;
        }
        break;
      }
      // Retype may have reserved this idle runner while claim was pending.
      if (runner.transitioning) break;
      // The agent or its type may have changed meanwhile.
      if (this.host.ready(runner.key) !== agent || runner.type !== type)
        continue;
      runner.activityClaimed = true;
      for (const queued of runner.queues.mention) this.showWork(runner, queued);
      if (this.startHolds > 0) break;
      const next = this.next(runner, agent);
      if (!next) break;
      // Taking a job made room: held and backlogged work may go in now.
      this.admit(runner);
      if (next.job) this.start(runner, agent, type, run, next.lane, next.job);
    }
    runner.running = false;
  }
  /** The job a free lane starts next, taken from its queue; its `job` is
   * undefined when the one taken is no longer current. */
  private next(
    runner: Runner,
    agent: Agent,
  ): { lane: string; job: Job | undefined } | undefined {
    const { mention, watch } = runner.queues;
    if (mention.length && !runner.busy.has("mention"))
      return {
        lane: "mention",
        job: this.current(runner, agent, mention.shift() as Job),
      };
    const attention = runner.busy.size - (runner.busy.has("mention") ? 1 : 0);
    if (attention >= INTEREST_LANES) return undefined;
    const lane = (job: Job) => `interest/${interestOf(job.trigger)}`;
    const index = watch.findIndex(
      (job) => !runner.busy.has(lane(job)) && !this.parked(agent, job),
    );
    if (index >= 0) {
      const [queued] = watch.splice(index, 1) as [Job];
      return { lane: lane(queued), job: this.current(runner, agent, queued) };
    }
    // A timer waits until the socket is proven after a sleep: it fired in the
    // seconds of a wake before the network was back.
    if (this.host.online?.(agent) === false) return undefined;
    // A due timer, of an Interest with nothing running or waiting.
    const timer = this.dueTimer(
      runner,
      agent,
      (interest) =>
        !runner.busy.has(`interest/${interest}`) &&
        !watch.some((job) => interestOf(job.trigger) === interest),
    );
    return timer && { lane: lane(timer), job: timer };
  }
  /** The membership's gateway route, this turn's context and its harness's
   * upstream base, frozen before the type is asked to run, as `gateway`. A
   * type that names no harness, whose harness this build gives no upstream
   * (including any harness under an invalid runtime descriptor, which fails
   * open), or whose harness the gateway doesn't enable for this membership
   * keeps its existing behavior, without a notice. While an access check is
   * in flight, such as the first one at cold start, the turn waits for it
   * for up to `TURN_READINESS_WAIT_MS`, or until the turn is cancelled. A
   * blocked `auth` route (a 401 or 403) then fails the turn, and so does one
   * still pending after the wait, whose answer could yet be a denial. Any
   * other blocked route runs it with its own configuration and none of the
   * Buzz context, as `gatewayFallback`, and notes that on a mention's
   * request. The choice is made here, before dispatch, so nothing is ever
   * replayed. A turn whose access is revoked after dispatch is the harness's
   * to fail visibly. An `attribution` type's turn never waits or fails here:
   * it takes the route as it stands, and any blocked route, `auth` and
   * `readiness_pending` included, runs it unattributed with a notice. A
   * harness a plugin's list leaves out (`GatewayRoutes.excludes`) runs with
   * its own configuration, without a notice, whatever the route: a turn
   * waits for the list first, within the same cap, and then neither waits
   * for nor rechecks an access check. An `attribution` turn doesn't wait for
   * the list either: while it is unknown, the turn runs unattributed with
   * `SELECTION_PENDING_NOTICE`, unless its route is already external. */
  private async gatewayRouting(
    agent: Agent,
    type: RegisteredAgentType,
    job: Job,
    anchor: ConversationWake | undefined,
    signal: AbortSignal,
  ) {
    const harness = type.gateway?.harness;
    const upstream = harness && gatewayRoutes.upstream(harness);
    if (!upstream) return {};
    const attribution = type.gateway?.mode === "attribution";
    // Attribution never holds a turn, for the plugin's list or an access
    // check. A list that leaves this harness out, or a route already
    // external, runs it on its own configuration without a notice. While the
    // list is unknown, it runs unattributed with a notice that says only
    // that, since no access check has gone out yet.
    if (attribution) {
      if (gatewayRoutes.excludes(harness)) return {};
      if (gatewayRoutes.selecting) {
        if (gatewayRoutes.routeFor(agent.key).kind === "external") return {};
        const notice = SELECTION_PENDING_NOTICE;
        job.work?.notice(notice);
        return {
          gatewayFallback: Object.freeze({
            reason: "readiness_pending" as const,
            notice,
          }),
        };
      }
    }
    // One cap for the list and the access check together.
    const wait = attribution
      ? undefined
      : AbortSignal.any([signal, AbortSignal.timeout(TURN_READINESS_WAIT_MS)]);
    // The list first, so a harness it leaves out never waits for, or
    // rechecks, an access check. A route already external, such as an
    // unlisted community's, doesn't wait for the list.
    if (
      wait &&
      gatewayRoutes.selecting &&
      gatewayRoutes.routeFor(agent.key).kind !== "external"
    ) {
      await gatewayRoutes.selectionForTurn(wait);
      signal.throwIfAborted();
    }
    // A harness the plugin's list leaves out keeps its own configuration
    // whatever the route, so a partial list never fails its turns.
    if (gatewayRoutes.excludes(harness)) return {};
    // Attribution takes the route as it stands, while any check carries on
    // for later turns.
    const route = await gatewayRoutes.routeForTurn(agent.key, wait);
    signal.throwIfAborted();
    if (route.kind === "external") return {};
    if (route.kind === "blocked") {
      if (attribution) {
        const notice = unattributedNotice(route.reason);
        job.work?.notice(notice);
        return {
          gatewayFallback: Object.freeze({ reason: route.reason, notice }),
        };
      }
      if (route.reason === "auth" || route.reason === "readiness_pending")
        throw new Error(route.message);
      const notice = fallbackNotice(route.reason);
      job.work?.notice(notice);
      return {
        gatewayFallback: Object.freeze({ reason: route.reason, notice }),
      };
    }
    if (!route.harnesses.includes(harness)) return {};
    const turn = this.gatewayTurn(agent, job, anchor);
    return { gateway: Object.freeze({ route, turn, upstream }) };
  }

  /** Runs `job` in `lane`, holding the lane until it may take another. */
  private start(
    runner: Runner,
    agent: Agent,
    type: RegisteredAgentType,
    run: NonNullable<RegisteredAgentType["run"]>,
    lane: string,
    job: Job,
  ) {
    runner.busy.add(lane);
    if (lane !== "mention") runner.active.set(lane, { job, at: seconds() });
    this.noteWorking();
    if (job.trigger.type === "source") this.sourceJobs.set(job, agent.key);
    const lifetime = AbortSignal.any([
      runner.controller.signal,
      runner.turns.signal,
    ]);
    const signal = AbortSignal.any([
      lifetime,
      AbortSignal.timeout(type.timeoutMs ?? 60_000),
    ]);
    const anchor = conversationWake(job.trigger, "");
    this.showWork(runner, job, anchor);
    const handle = this.handleFor(runner, agent, true, job.work, lifetime);
    const destination = !addressed(job.trigger) ? anchor : undefined;
    const working = this.working(
      runner,
      anchor ? { ...job, trigger: anchor, channelId: anchor.channel } : job,
      agent,
      lifetime,
    );
    const trigger = job.trigger;
    const named =
      trigger.type === "mention"
        ? (title: string) => this.host.named(agent, trigger.event, title)
        : undefined;
    let attempted = false;
    let rootRefused = false;
    const woke = () => {
      attempted = true;
      if (!addressed(trigger) && job.matched)
        this.host.woke?.(
          agent.key,
          job.matched.object,
          trigger.type === "watch"
            ? [trigger.event]
            : trigger.type === "catch-up"
              ? trigger.events.map(({ event }) => event)
              : undefined,
        );
    };
    const invoke: typeof run = (delivery) => {
      woke();
      return run(delivery);
    };
    const completion = Promise.resolve().then(async () => {
      this.assertProtected(agent, type, handle);
      if (
        trigger.type === "mention" &&
        !(type.invocationRouting && this.host.routeConversation)
      ) {
        const { event } = trigger;
        const thread = threadReference(event);
        const channelId =
          job.channelId ?? event.tags.find(([tag]) => tag === "h")?.[1];
        if (
          thread &&
          channelId &&
          hasInvocationIntent({
            agent: agent.key,
            owner: agent.owner,
            invocationId: event.id,
            event,
            source: { channelId, root: thread.rootId },
          })
        )
          throw new Error(
            "Invocation routing is unavailable for this agent. Restore it and retry.",
          );
      }
      // Asked while the turn starts; the harness reads it on delivery. A
      // resumed mention keeps what its first turn was given, and a Solo
      // chat's turns are at its top level, wherever a plugin would put them.
      const mentionChannel =
        trigger.type === "mention" &&
        !trigger.resumed &&
        trigger.event.pubkey === agent.owner
          ? (job.channelId ?? channelOf(trigger.event))
          : undefined;
      const placing =
        trigger.type === "mention" &&
        mentionChannel &&
        this.host.placeMention &&
        this.host.flatChannel?.(agent, mentionChannel) !== true
          ? this.host
              .placeMention(agent, mentionChannel, trigger.event, signal)
              .catch(() => ({}))
          : undefined;
      // Before any type code (its models included) runs for this turn.
      const routing = await this.gatewayRouting(
        agent,
        type,
        job,
        anchor,
        signal,
      );
      const owned = await pickFor(job.trigger, agent, type);
      // A watch or timer run as a standalone turn keeps its own picks: the
      // harness starts it on its default, so no route chooses for it.
      const runsAlone = !addressed(trigger) && !anchor && !!type.runOnce;
      const choose = runsAlone
        ? undefined
        : await this.host.route?.(
            agent,
            type,
            trigger,
            trigger.type === "mention"
              ? {
                  channelId: job.channelId ?? channelOf(trigger.event) ?? "",
                  root:
                    threadReference(trigger.event)?.rootId ?? trigger.event.id,
                }
              : anchor && {
                  channelId: anchor.channel,
                  ...(anchor.root ? { root: anchor.root } : {}),
                },
            owned,
            signal,
          );
      // The harness's Stop for this request, once it offers one.
      let harnessStop: (() => Promise<void>) | undefined;
      let selecting = false;
      let chosen: Promise<TurnPick | undefined> | undefined;
      // Asked by the harness as the turn starts, once: Stop meanwhile ends
      // the choice, and the request with it.
      const route =
        choose &&
        (() =>
          (chosen ??= (async () => {
            const stop = new AbortController();
            selecting = true;
            job.work?.interruptible(async () => {
              stop.abort(new Error("The owner stopped the request"));
              await harnessStop?.().catch(() => {});
            });
            try {
              const { routed, ended, ...pick } = await choose(
                AbortSignal.any([lifetime, stop.signal]),
              );
              // The conversation's last routed turn ends with its work.
              if (ended) void working.settled.then(ended, ended);
              // The turn's activity says what its route chose, and why.
              if (routed)
                job.work?.notice(
                  `${routed.route.label}${routed.fallback ? " fell back to" : " chose"} ${routed.label}${routed.rationale ? `: ${routed.rationale}` : ""}`,
                );
              return pick;
            } catch (error) {
              if (stop.signal.aborted) return undefined;
              throw error;
            } finally {
              selecting = false;
              if (harnessStop) job.work?.interruptible(harnessStop);
            }
          })()));
      // A route's pick is the turn's, chosen as it starts.
      const pick = route ? {} : owned;
      const start = await this.host.start(agent);
      if (!start.ok) throw new Error(start.reason);
      const team = this.host.team(agent.key);
      let admission:
        | ReturnType<NonNullable<RunnerHost["prepareSession"]>>
        | undefined;
      const prepareSession: NonNullable<
        import("./types").Delivery["prepareSession"]
      > = async (placement, deferred = false) => {
        admission ??=
          this.host.prepareSession?.(
            agent,
            type,
            addressed(job.trigger) ? job.trigger : (anchor ?? job.trigger),
            placement,
            deferred ? lifetime : signal,
          ) ?? Promise.resolve(undefined);
        const admitted = await admission;
        if (admitted) job.work?.associate(admitted.session);
        return admitted
          ? {
              session: admitted.session,
              ...(admitted.context ? { context: admitted.context } : {}),
            }
          : undefined;
      };
      const asked: import("./mention-placement").PlacedMention =
        (await placing) ?? {};
      signal.throwIfAborted();
      const placement = job.placed
        ? job.placed.placement
        : trigger.type === "mention" && mentionChannel
          ? await this.placedIn(
              runner,
              mentionChannel,
              trigger.event,
              asked.placement,
            )
          : undefined;
      signal.throwIfAborted();
      // The turn's own notes: they go with this delivery, wherever the
      // harness keys its conversation, and never to another request.
      const notes = job.placed
        ? (job.placed.notes ?? [])
        : [job.note, asked.note].filter((text): text is string => !!text);
      // Where the turn lives, decided once here for every harness: they take
      // their session, context and default `send` target from it. Left to
      // the harness (`turnOf`, by the same rule) when the channel's kind
      // can't be read.
      const place = await this.placeTurn(agent, job, placement, signal);
      signal.throwIfAborted();
      working.placed(
        place,
        placement || notes.length
          ? {
              ...(placement ? { placement } : {}),
              ...(notes.length ? { notes } : {}),
            }
          : undefined,
      );
      // Most harnesses follow placement. A harness that decides its own reply
      // root can supply that root without changing the session's notes address.
      const startupContext = job.startupContext;
      const placedInThread = placement && "root" in placement;
      let checkedContext = false;
      const startup =
        trigger.type === "mention" && mentionChannel && startupContext
          ? {
              state: startupContext,
              read: (
                channel: string,
                replyRoot?: string,
                restored?: string,
              ) => {
                if (
                  channel !== mentionChannel ||
                  (replyRoot === undefined
                    ? placedInThread
                    : replyRoot !== trigger.event.id)
                )
                  return;
                if (restored !== undefined) return restored;
                if (checkedContext) return;
                checkedContext = true;
                return this.host.mentionContext?.(
                  agent,
                  mentionChannel,
                  trigger.event,
                );
              },
            }
          : undefined;
      signal.throwIfAborted();
      const turnHandle =
        notes.length || startup ? withNotes(handle, notes, startup) : handle;
      // The gateway's context names the conversation the turn moved to.
      const routed =
        placement && routing.gateway
          ? {
              ...routing,
              gateway: Object.freeze({
                ...routing.gateway,
                turn: this.gatewayTurn(agent, job, anchor, placement),
              }),
            }
          : routing;
      const routingTrigger = addressed(job.trigger) ? job.trigger : anchor;
      const routeConversation = this.host.routeConversation;
      const delivery = Object.freeze({
        trigger: job.trigger,
        ...(routingTrigger && routeConversation
          ? {
              routeConversation: async (
                placement: Parameters<
                  NonNullable<import("./types").Delivery["routeConversation"]>
                >[0],
                admissionSignal = signal,
              ) => {
                const route = await routeConversation(
                  agent,
                  type,
                  routingTrigger,
                  placement,
                  admissionSignal,
                  job.nativePlacement,
                  routingTrigger.type === "mention"
                    ? working.pinNativePlacement
                    : undefined,
                );
                if (route) {
                  admissionSignal.throwIfAborted();
                  job.work?.routed(route);
                } else if (routingTrigger.type === "mention") {
                  admissionSignal.throwIfAborted();
                  // Ordinary turns keep the best-effort recovery write. A
                  // matching router awaits the pin when it chooses native.
                  void working.pinNativePlacement();
                  job.nativePlacement = true;
                }
                return route;
              },
            }
          : {}),
        ...(type.sessionAdmission ? { prepareSession } : {}),
        ...(place ? { place } : {}),
        ...(placement ? { placement } : {}),
        ...(job.channelId ? { channelId: job.channelId } : {}),
        ...routed,
        agent: turnHandle,
        config: start.config,
        revisions: start.revisions,
        ...(start.synced && { synced: start.synced }),
        ...pick,
        ...(route ? { route } : {}),
        ...(team ? { team } : {}),
        signal,
        ...(job.guardedWake ? { accepted: job.guardedWake.accepted } : {}),
        workingUntil: working.hold,
        ...(job.work
          ? {
              ignored: (refusal?: MentionRefusal) => job.work?.remove(refusal),
              acknowledged: (input?: Readonly<{ steering?: true }>) => {
                job.work?.started();
                job.work?.acknowledged(input);
                void admission?.then((admitted) => admitted?.acknowledged());
              },
              superseded: () => job.work?.supersede(),
              interruptible: (stop: () => Promise<void>) => {
                harnessStop = stop;
                // While a route chooses, its Stop calls this one too.
                if (!selecting) job.work?.interruptible(stop);
              },
              action: (eventId: string, observedAt?: number) =>
                job.work?.action(eventId, observedAt),
              step: (tool: string, target?: string, origin?: StepOrigin) =>
                job.work?.step(tool, target, origin),
            }
          : {}),
        ...(!job.work && type.sessionAdmission
          ? {
              acknowledged: () => {
                void admission?.then((admitted) => admitted?.acknowledged());
              },
            }
          : {}),
        ...(named ? { named } : {}),
        current: () =>
          !lifetime.aborted &&
          this.stillCurrent(runner, job) &&
          (!destination ||
            this.host.member(agent, wakeAnchor(destination)) === true),
      });
      const runOnce = type.runOnce?.bind(type);
      if (addressed(trigger)) {
        if (job.guardedWake && !delivery.current()) return;
        return invoke(delivery);
      }
      if (anchor) {
        if (!delivery.current()) return;
        if (anchor.root) {
          if (
            !(await this.wakeRoot(
              agent,
              anchor.channel,
              anchor.root,
              signal,
              delivery.current,
            ))
          ) {
            rootRefused = true;
            throw new Error("The delivery root is not in its channel");
          }
          if (!delivery.current()) return;
        }
        const wakeText = async () => {
          const text = await wakePrompt(
            handle,
            trigger,
            trigger.slug.replace(/^watch\//, ""),
            delivery.current,
            { includeReview: !type.conversationAddsAttention },
          );
          if (text !== undefined) job.work?.requestText(text);
          return text;
        };
        const text = await wakeText();
        if (!text || !delivery.current()) return;
        return invoke({
          ...delivery,
          channelId: anchor.channel,
          trigger: { ...anchor, text },
          wakeText,
        });
      }
      if (!runOnce) return invoke(delivery);
      // A watch or timer is a standalone turn; this lane is held until it ends.
      delivery.workingUntil(
        wake(
          handle,
          trigger,
          delivery.current,
          (key, prompt) =>
            standalone(lifetime, (signal) => {
              woke();
              return runOnce({ delivery, key, signal, prompt });
            }),
          type.title,
        ),
      );
    });
    void working.settled
      .then(async () => {
        job.guardedWake?.settle();
        this.sourceJobs.delete(job);
        if (
          lifetime.aborted ||
          !working.ok() ||
          !attempted ||
          !this.stillCurrent(runner, job)
        ) {
          if (trigger.type === "source" && job.matched)
            this.failedSources.add(job.matched.object);
          return;
        }
        const object = job.matched?.object;
        if (!object) return;
        if (
          trigger.type === "source" &&
          sourceCompleted(this.host.record(agent.key).sourceRuns, object)
        )
          await this.completeSource(agent.key, object, job.matched?.revision);
        if (trigger.type === "timer")
          await this.host.change(
            agent.key,
            (record) =>
              record.attention[object.slug] === object &&
              timerSpent(
                trigger.timer,
                timerState(
                  trigger.timer,
                  record.timers?.[object.slug],
                  Math.floor(Date.now() / 1000),
                ),
                Math.floor(Date.now() / 1000),
              )
                ? setAttention(record, object.slug, null)
                : record,
            false,
            { slug: object.slug, head: job.matched?.revision },
          );
      })
      .catch((error) =>
        console.warn("Completed subscription was not removed", error),
      );
    // Set only for a wake that delivers to a conversation.
    const reported =
      destination &&
      trigger.type !== "mention" &&
      trigger.type !== "plugin" &&
      trigger.type !== "attention"
        ? { key: `${agent.key}\0${trigger.slug}`, trigger, destination }
        : undefined;
    // Handover expiry releases the queue, never the actual work's outcome.
    void completion.then(
      () => {
        if (!attempted) job.work?.remove();
        working.release();
        if (reported) this.reportedWakes.delete(reported.key);
      },
      (error) => {
        if (!attempted && !this.stillCurrent(runner, job)) job.work?.remove();
        working.release({
          ok: false,
          error: message(error),
          ...(error instanceof TurnFolderError
            ? { errorCode: error.code }
            : {}),
        });
        // A wake that fails before its turn is handed over has no harness to
        // report it, so it says so where its turn would have been, once until
        // one of its turns starts again.
        if (
          !reported ||
          lifetime.aborted ||
          this.reportedWakes.has(reported.key) ||
          !this.stillCurrent(runner, job) ||
          this.host.member(agent, wakeAnchor(reported.destination)) !== true
        )
          return;
        this.reportedWakes.add(reported.key);
        const what = reported.trigger.type === "timer" ? "timer" : "watch";
        const slug = reported.trigger.slug.replace(/^watch\//, "");
        // A root refused as not in its channel is not replied to.
        const root = rootRefused ? undefined : reported.destination.root;
        void handle
          .publish({
            kind: 9,
            content: `⚠️ My ${what} ${slug} woke me but its turn couldn't start: ${message(error).slice(0, 500)}`,
            tags: [
              ["h", reported.destination.channel],
              ...(root ? [["e", root, "", "reply"]] : []),
              ["p", agent.owner],
            ],
          })
          .catch((failure) =>
            console.warn("A failed wake could not be reported", failure),
          );
      },
    );
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
    const returned = Promise.race([completion, aborted]).catch((error) => {
      if (!lifetime.aborted)
        console.error(`Agent run failed: ${agent.name}`, error);
    });
    // An Interest's next turn waits for all of this one's work, however it
    // handed it off, as Janet's lanes do.
    const held =
      lane === "mention"
        ? returned
        : returned.then(() =>
            Promise.race([
              working.settled,
              new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                  console.warn(
                    `Agent ${agent.name} ${lane} is still working; its lane goes on`,
                  );
                  resolve();
                }, TIMEOUT_LIMIT_MS);
                void working.settled.then(() => clearTimeout(timer));
              }),
            ]),
          );
    void held.then(() => {
      runner.busy.delete(lane);
      runner.active.delete(lane);
      this.noteWorking();
      void this.drain(runner);
    });
  }

  /** The agent as `run` holds it. */
  private handleFor(
    runner: Runner,
    agent: Agent,
    run = false,
    work?: ReturnType<LocalAgentActivity["begin"]>,
    lifetime?: AbortSignal,
  ): AgentHandle {
    return createRunnerHandle(
      this.host,
      runner,
      agent,
      {
        wakes: (key, filter) => this.wakes(key, filter),
        cancelWake: (key, id, interest) => this.cancelWake(key, id, interest),
      },
      run,
      work,
      lifetime,
    );
  }

  /** Counts a run as working until it and everything it handed to
   * `workingUntil` have settled, however long that takes. A
   * mention run is shown typing in its thread meanwhile, from its first
   * `workingUntil`: a runtime that ignores the mention never shows it. Its
   * activity stays on this device. */
  private working(
    runner: Runner,
    job: Job,
    agent: Agent,
    lifetime: AbortSignal,
  ) {
    const { trigger, channelId, nativePlacement, work } = job;
    work?.started();
    // A plugin wake types where it posts: its thread, a Solo chat, or the
    // channel explicitly addressed by a subscription, never its own id.
    const wake =
      trigger.type === "plugin" || trigger.type === "attention"
        ? trigger
        : undefined;
    const event =
      trigger.type === "mention"
        ? trigger.event
        : wake && { id: wake.root ?? wake.id, tags: [["h", wake.channel]] };
    const channel =
      event && (channelId ?? event.tags.find((tag) => tag[0] === "h")?.[1]);
    // Saved while it works, so a reload that stops it gives it again. A
    // plugin's wake has no event to read again.
    const mentionId = trigger.type === "mention" ? trigger.event.id : undefined;
    const resumable = runner.type?.resumes ? mentionId : undefined;
    let savedNative: Promise<void> | undefined;
    let typing: (() => void) | undefined;
    // The turn's place, once the run has worked it out.
    let place: TurnPlace | undefined;
    // What a plugin gave it, saved with it so it resumes with them.
    let given = job.placed;
    const entry = (native: boolean): InterruptedTurns[string] =>
      given
        ? {
            channel: channel ?? "",
            ...(native ? {} : { placement: "pending" as const }),
            mention: given,
          }
        : native
          ? (channel ?? "")
          : { channel: channel ?? "", placement: "pending" };
    if (resumable) this.mark(runner.key, resumable, entry(!!nativePlacement));
    else if (trigger.type === "mention" && trigger.resumed)
      this.unmark(runner.key, [trigger.event.id]);
    const beginTyping = () => {
      if (typing || !event || !channel) return;
      // Where the turn lives, when the run decided it; otherwise read the
      // same way the harness does.
      const at = place;
      const placed =
        at &&
        "root" in at &&
        at.root !== (threadReference(event)?.rootId ?? event.id)
          ? { id: at.root, tags: [["h", at.channel]] }
          : event;
      typing = pulseTyping(
        // Straight to custody, so pulses stay out of what it wrote.
        async (pulse) => this.require().publish(runner.member, pulse),
        at
          ? Promise.resolve("topLevel" in at)
          : this.host.soloChat(agent, channel, lifetime).then((flat) => {
              if (wake && !wakeLands(wake, flat))
                throw new Error("The wake has no conversation here");
              return flat || wake?.topLevel === true;
            }),
        placed,
        at?.channel ?? channel,
        runner.typing,
      );
    };
    let holds = 1;
    let outcome: WorkOutcome = { ok: true };
    // The harness said the turn failed as it was signed out, or ran it.
    let signedOut = false;
    let worked = false;
    const startedAt = ++this.turnCount;
    const halted = runner.turns.signal;
    let stopped!: () => void;
    const settled = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    runner.working++;
    this.noteWorking();
    const stop = (switched = false) => {
      if (holds < 0) return;
      holds = -1;
      stopped();
      lifetime.removeEventListener("abort", abort);
      runner.working--;
      this.noteWorking();
      typing?.();
      if (switched && mentionId)
        this.leave(runner.key, mentionId, entry(!!job.nativePlacement));
      else if (resumable && signedOut && !outcome.ok)
        this.keepSignedOut(runner.key, resumable);
      else if (resumable) this.unmark(runner.key, [resumable]);
    };
    const abort = () => {
      work?.remove();
      stop(halted.aborted && !runner.controller.signal.aborted);
    };
    lifetime.addEventListener("abort", abort, { once: true });
    const release = (result?: unknown) => {
      if (holds <= 0) return;
      if (
        result &&
        typeof result === "object" &&
        "ok" in result &&
        result.ok === false
      ) {
        outcome = {
          ok: false,
          error:
            "error" in result
              ? String(result.error)
              : "Could not finish this request",
          ...("errorCode" in result && isTurnFolderErrorCode(result.errorCode)
            ? { errorCode: result.errorCode }
            : {}),
        };
        signedOut ||= "signedOut" in result && result.signedOut === true;
      } else if (
        result &&
        typeof result === "object" &&
        "ok" in result &&
        result.ok === true &&
        !("stopped" in result && result.stopped === true) &&
        !("undelivered" in result && result.undelivered === true)
      )
        worked = true;
      else if (
        result &&
        typeof result === "object" &&
        "stopped" in result &&
        result.stopped === true &&
        outcome.ok
      )
        outcome = { ok: true, stopped: true };
      if (--holds === 0) {
        work?.finish(outcome);
        stop();
        this.host.finished(agent.key);
        // A later turn its harness ran shows it can sign in again.
        const kept = this.signedOut.get(runner.key);
        if (worked && outcome.ok && kept && startedAt > kept.at)
          this.renewed([runner.key]);
      }
    };
    return {
      placed: (
        decided: TurnPlace | undefined,
        mention: InterruptedMention | undefined,
      ) => {
        place = decided;
        given = mention;
        if (mention && resumable && holds > 0)
          this.mark(
            runner.key,
            resumable,
            entry(!!nativePlacement || savedNative !== undefined),
          );
        // Its activity follows, as the typing does.
        if (decided && trigger.type === "mention")
          work?.placed("root" in decided ? decided.root : undefined);
      },
      pinNativePlacement: () => {
        if (holds <= 0 || !resumable || nativePlacement) return;
        savedNative ??= this.mark(runner.key, resumable, entry(true));
        return savedNative;
      },
      ok: () => outcome.ok && !outcome.stopped,
      /** Settles once the run and all it handed off have, or it is retired. */
      settled,
      hold(pending: PromiseLike<unknown>) {
        if (holds <= 0) return;
        holds++;
        beginTyping();
        Promise.resolve(pending).then(release, (error) =>
          release({ ok: false, error: message(error) }),
        );
      },
      release,
    };
  }

  /** `lost` unless custody is only uncertain, as when a claim failed. */
  private claimed(runner: Runner, held: boolean, lost = !held) {
    const before = this.runs(runner.key);
    runner.mayHold = held;
    runner.asked = true;
    runner.custodyUnknown = !held && !lost;
    this.heldChanged(runner, before);
    if (lost && !this.runs(runner.key)) this.releaseFollowUps(runner.key);
    if (before !== this.runs(runner.key)) this.host.ownershipChanged?.();
    return held;
  }
  private claim(runner: Runner) {
    return this.custodied(runner.member.pubkey, async () => {
      try {
        const held =
          (await this.host.custody?.claim(runner.member.pubkey)) ?? false;
        // Another copy holds it: that copy may run its turns meanwhile.
        if (!held) this.lostTo(runner.member.pubkey);
        return this.claimed(runner, held);
      } catch (error) {
        this.claimed(runner, false, false);
        // Uncertain custody must not admit a stale protection policy.
        console.warn(
          `Agent ${this.host.agent(runner.key)?.name} was not claimed`,
          error,
        );
        return undefined;
      }
    });
  }
  /** Runs `step` once the agent's earlier claims and releases settle.
   * Custody holds the agent, which its runners in each community share, so
   * one never lets go while another's claim is answered but not yet known. */
  private custodied<T>(pubkey: string, step: () => Promise<T>): Promise<T> {
    const prior = this.custody.get(pubkey);
    const done = prior ? prior.then(step) : step();
    const settled = done.then(
      () => {},
      () => {},
    );
    this.custody.set(pubkey, settled);
    void settled.then(() => {
      if (this.custody.get(pubkey) === settled) this.custody.delete(pubkey);
    });
    return done;
  }
  /** The notice lists an agent's saved turns only while this copy holds it,
   * so a change in holding lists it again. */
  private heldChanged(runner: Runner, held: boolean) {
    if (this.left[runner.key] && this.runs(runner.key) !== held)
      this.host.interrupted.changed();
  }
  /** Claims exclusively for a provider migration. Unlike turn execution,
   * uncertainty is unsafe here because changing native type is destructive. */
  private claimForRetype(runner: Runner) {
    return this.custodied(runner.member.pubkey, async () => {
      const held =
        (await this.host.custody?.claim(runner.member.pubkey)) ?? false;
      if (!held) this.lostTo(runner.member.pubkey);
      return this.claimed(runner, held);
    });
  }
  private async release(runner: Runner) {
    if (!runner.mayHold) return;
    this.claimed(runner, false);
    const { pubkey } = runner.member;
    await this.custodied(pubkey, async () => {
      // It stays held while the agent runs here in another community.
      for (const other of this.runners.values())
        if (other.member.pubkey === pubkey && this.runs(other.key)) return;
      await this.host.custody
        ?.release(pubkey)
        .catch((error) =>
          console.warn(`Agent ${pubkey} was not released`, error),
        );
    });
  }

  /** A placer's thread as the agent can read it: the thread of a message
   * in the mention's channel, by that thread's root. Anything else keeps
   * the native place. */
  private async placedIn(
    runner: Runner,
    channel: string,
    event: RelayEvent,
    placement: MentionPlacement | undefined,
  ): Promise<MentionPlacement | undefined> {
    if (!placement || !("root" in placement)) return placement;
    try {
      const [found] = (
        await this.require().query(runner.member, [
          {
            ids: [placement.root],
            kinds: [9, 40002],
            "#h": [channel],
            limit: 1,
          },
        ])
      ).filter(
        (root) =>
          root.id === placement.root &&
          [9, 40002].includes(root.kind) &&
          channelOf(root) === channel,
      );
      const root = (
        found &&
        (threadReference(found)?.rootId ?? found.id)
      )?.toLowerCase();
      return root && root !== event.id ? { root } : undefined;
    } catch (error) {
      console.warn("A placed mention's thread could not be read", error);
      return undefined;
    }
  }

  /** The gateway's context for this turn, in the conversation a plugin
   * placed the mention in when it did. */
  private gatewayTurn(
    agent: Agent,
    job: Job,
    anchor: ConversationWake | undefined,
    placement?: MentionPlacement,
  ) {
    return turnContextFor(job.trigger, {
      channelId: job.channelId,
      wake: anchor,
      flat: (channelId) => this.host.flat(agent, channelId),
      ...(placement ? { placement } : {}),
    });
  }

  private rootInChannel(member: Membership, channel: string, root: string) {
    return rootInChannel(this.host, member, channel, root);
  }
  /** Whether a wake's thread root is in its channel: the first read a wake
   * makes, and the likeliest to fail when a timer fires in the seconds a
   * sleeping machine wakes before its network is back. A read the network cut
   * off is tried once more after the live socket proves itself; the original
   * error stands if it never does in the turn's time. */
  private async wakeRoot(
    agent: Agent,
    channel: string,
    root: string,
    signal: AbortSignal,
    current: () => boolean,
  ) {
    try {
      return await this.rootInChannel(agent, channel, root);
    } catch (error) {
      if (!this.host.recheck || !message(error).startsWith("Agent read failed"))
        throw error;
      // A wake no longer current reads nothing more; its caller drops it.
      // An in-place reload only hides its binding, and membership discovery
      // hasn't decided yet is pending: both wait for the recheck.
      if (
        !current() &&
        !this.host.reloading?.(agent.key) &&
        this.host.known?.(agent, channel) !== false
      )
        return true;
      await this.host.recheck(agent, channel, signal).catch(() => {
        throw error;
      });
      if (!current()) return true;
      return this.rootInChannel(agent, channel, root);
    }
  }

  private require() {
    return requireCustody(this.host);
  }
}

/** Runs a standalone turn with a signal that also aborts
 * STANDALONE_DEADLINE_MS after it starts, so the deadline covers the
 * harness's readiness wait as well as the turn. */
async function standalone<T>(
  lifetime: AbortSignal,
  turn: (signal: AbortSignal) => Promise<T>,
) {
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new Error(
          `The turn ran past its ${STANDALONE_DEADLINE_MS / 1000}s deadline and was stopped`,
        ),
      ),
    STANDALONE_DEADLINE_MS,
  );
  try {
    return await turn(AbortSignal.any([lifetime, deadline.signal]));
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves once the status of the provider that answers in `community` is
 * not `checking`, or after as long as the longest decision may take. */
function statusKnown(decisions: Decisions, community: string): Promise<void> {
  if (decisions.status(community) !== "checking") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      stop();
      resolve();
    };
    const timer = setTimeout(done, MAX_TIMEOUT_MS);
    const stop = decisions.subscribe(() => {
      if (decisions.status(community) !== "checking") done();
    });
  });
}
