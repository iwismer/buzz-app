// The attention tools: an agent manages its own Interests, event watches and
// timers, with Janet's verbs and scoped object contract. Only the in-app server
// offers them, and only while the owner has attention on for the agent; the
// standalone server has no attention store. Every answer is JSON and names
// whether a classifier can run now, so the agent never configures one that it
// believes works when it does not. How to use them is in their descriptions,
// not the system prompt, so a session pays for it only once it loads them.
import type {
  AttentionValue,
  EventWatch,
  TimerWatch,
  SourceWatch,
} from "../features/agents/attention";
import type {
  ShownObject,
  WriteOptions,
} from "../features/agents/attention-objects";
import type {
  AttentionActivity,
  AttentionSpend,
  WatchSpend,
} from "../features/agents/attention-spend";
import type { Context } from "./client";
import type { AgentAttention } from "../features/agents/service";
import { WEEKDAYS } from "../features/agents/calendar";
import { type BuzzToolName, TOOL_TITLES } from "./tool-titles";
import type { Tool } from "./tools";

/** What `last_7_days` means, for each tool that reports it. */
const SPEND =
  "last_7_days covers local midnight six days ago to now, on this device. wakes: times the watch woke you, counted from last_7_days_wakes_since when that is later (earlier wakes are unknown, not none). cost_usd: estimated cost of the cost_turns turns it ran on its own (no delivery channel) while Usage was on; cost_partial: some request had no known price. No cost_usd means none of its turns could be priced: a delivered wake's cost is in its conversation's, and Usage off, a per-community session or a harness that records no watch per turn keeps none; when no turn in the week can be priced, cost is not read at all. last_7_days_note says why no cost could be read at all.";
const str = { type: "string" } as const;
const int = { type: "integer" } as const;
const bool = { type: "boolean" } as const;
const id = { ...str, description: "Object id: 1-64 visible ASCII characters." };
const token = {
  ...str,
  description:
    "expected_state from your latest show or write of this object; object-v1:absent to create. A conflict answer means it changed since: show it again and decide again.",
};
const scope = {
  ...str,
  description: "The Interest you work for; another's object is wrong-scope.",
};
const reason = {
  ...str,
  description: "Optional short reason to keep in the removal history.",
  maxLength: 240,
};
const HISTORY =
  "history shows recent fires, completions and removals on this device, kept for up to seven days. started_turn says whether Buzz handed that fire to the agent harness. Times are Unix milliseconds.";
const unbounded = {
  anyOf: [int, { type: "string", enum: ["unbounded"] }],
} as const;
const question = {
  type: "object",
  properties: {
    question: str,
    true: str,
    false: str,
    guidance: str,
    threshold: {
      type: "number",
      description: "Yes probability that passes; default 0.2.",
    },
  },
  required: ["question"],
  additionalProperties: false,
} as const;
/** The editable fields of a watch, as watch_add and watch_update take them. */
const watchFields = {
  name: str,
  enabled: bool,
  provider: {
    ...str,
    description: "Source subscription: plugin/source provider id.",
  },
  config: {
    type: "object",
    description: "Source subscription: provider-owned configuration.",
  },
  channel: {
    ...str,
    description:
      "Optional delivery address: destination channel UUID; omit for an independent Interest turn.",
  },
  root: {
    ...str,
    description:
      "Optional delivery address: destination thread root, requires channel.",
  },
  since: {
    anyOf: [int, { type: "string", enum: ["now"] }],
    description: "Event watch: ignore events before this Unix time.",
  },
  channels: {
    anyOf: [
      { type: "string", enum: ["all"] },
      { type: "array", items: str },
    ],
    description: 'Event watch: channel ids, or "all".',
  },
  kinds: {
    type: "array",
    items: int,
    description: "Event watch: event kinds; empty matches any.",
  },
  authors: {
    type: "array",
    items: str,
    description: "Event watch: only events by these hex pubkeys.",
  },
  exclude_authors: {
    type: "array",
    items: str,
    description:
      "Event watch: no events by these hex pubkeys. Not with authors.",
  },
  tags: {
    type: "object",
    additionalProperties: { type: "array", items: str },
    description: "Event watch: one-letter tag to accepted values.",
  },
  is_reply: {
    ...bool,
    description:
      "Event watch: true for thread replies only, false for top-level only.",
  },
  classifier: {
    type: "object",
    properties: {
      questions: {
        type: "object",
        additionalProperties: question,
        description:
          "Named yes/no questions; the event or source output passes on any yes.",
      },
    },
    required: ["questions"],
    additionalProperties: false,
  },
  prompt: { ...str, description: "Timer: what to do when it fires." },
  interval_secs: int,
  schedule: {
    type: "object",
    description:
      "Timer, instead of interval_secs: run at a local time every day, or on the given days.",
    properties: {
      time: { type: "string", description: "HH:MM, 24-hour local time." },
      days: {
        type: "array",
        items: { type: "string", enum: [...WEEKDAYS] },
        description: "Omit for every day.",
      },
      time_zone: {
        type: "string",
        description: "IANA time zone, such as Australia/Hobart.",
      },
    },
    required: ["time", "time_zone"],
    additionalProperties: false,
  },
  max_occurrences: { ...unbounded, description: "Timer: default 1." },
  expires_at: {
    ...unbounded,
    description: "Timer: Unix time after which it never fires.",
  },
} as const;
/** Said by both tools that create objects, one of which any first use loads. */
const WRITES =
  "A successful write is authoritative; show again only when a later decision needs the current object or the result is ambiguous. wrong-scope means the object belongs to another Interest than the one you named. Report conflicts or failures; do not blindly retry an ambiguous write. Attention does not grant channel membership or authority to act. These tools work only while your owner has attention on; the end of each turn says when it is off.";
const tool = (
  name: BuzzToolName,
  description: string,
  properties: Readonly<Record<string, object>>,
  required: readonly string[] = [],
): Tool => ({
  name,
  title: TOOL_TITLES[name],
  description,
  inputSchema: {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  },
});

export const ATTENTION_TOOLS: readonly Tool[] = [
  tool(
    "interest_set",
    `Create an Interest, or replace its instructions. Your attention is yours to manage: Interests say what you are responsible for, event watches wake you when a matching event arrives, and timers wake you on a schedule (watch_add). Subscriptions say what wakes you and may specify a conversation delivery address. Keep the task and reporting policy in the Interest instructions. Your owner sees each Interest as a card: give it a title naming the responsibility and a summary of one or two sentences saying what wakes you and what you do, so they can tell your Interests apart without reading the instructions. Write the instructions for them too: name people as [Name](nostr:npub…), which shows as the name and opens their profile, and link pull requests, messages and channels rather than pasting raw IDs. When the work changes, replace the title, summary and instructions rather than appending notes; a replacement without a title or summary clears it. ${WRITES}`,
    {
      id,
      title: { ...str, description: "A short name for the card, one line." },
      summary: {
        ...str,
        description: "One or two sentences shown under the title.",
      },
      instructions: str,
      expected_state: token,
    },
    ["id", "instructions", "expected_state"],
  ),
  tool(
    "interest_show",
    `One Interest and its expected_state, its own history and its watches' history. Recently removed Interests return result: removed with the removal metadata. The current watches' last_7_days are counted together. ${HISTORY} ${SPEND}`,
    { id },
    ["id"],
  ),
  tool("interest_list", "Interest ids.", { search: str }),
  tool(
    "interest_remove",
    'Remove an Interest that has no watches: once it has no remaining purpose, remove its watches, then it. Success returns result: "removed", or "absent" when nothing had that id (already removed, or no such id: check the id); both are success.',
    { id, expected_state: token, reason },
    ["id", "expected_state"],
  ),
  tool(
    "watch_add",
    `Add an event watch (since and channels), a timer (prompt and interval_secs or schedule), a source subscription (provider and config) to an Interest; only for a new watch.

Event watch: it hears the channels you may read: those you are a member of, and public channels you have not joined. "all" means all of those, but hears a public channel you have not joined only about 30 seconds late. A delivery channel must be one you are a member of; the relay decides where you may post. Creating or enabling a watch, adding listening channels or changing its delivery channel requires confirmed access. Removing or reordering an explicit listening list checks no unchanged channels; changing from all to an explicit list checks the full list. Other edits on active event watches and timers keep working while access is unconfirmed or lost. Event delivery still checks current access. Writing an enabled source starts a new run and requires confirmed destination membership. It sees events that arrive while it is on: an earlier since does not replay older ones. Each matching event watch runs independently. Prefer deterministic selectors for hard rules; use the classifier only for judgment. authors keeps only those authors, exclude_authors: ["OWNER_HEX"] drops the owner's own messages, and is_reply: false keeps only top-level messages (true: only thread replies). A watch has authors or exclude_authors, not both. When a watch reports to the owner, exclude the owner's messages unless they are the signal.

Classifier, for noisy event watches or source subscriptions: Jev tests relevance after the normal filters. It sees one event or emitted source output, not history, and has no tools. Use named yes/no questions, for example {"questions":{"release_blocked":{"question":"Does the event say the release cannot proceed until something is fixed?","true":"It reports a release blocker, in any form: a question, an instruction or a status report.","false":"Routine release progress, or a problem that does not stop the release."}}}. Write questions for the facts the Interest needs, not for message types, and accept any phrasing of those facts. Ask one thing per question. The event passes when any question says yes, and each added question can add extra passes, so keep them few. For "A but not B", write one question that says so. Optional per question: true and false descriptions, guidance for examples and exclusions, and threshold (default 0.2; lower passes more). Change a threshold only when eval cases support it. Keep actions in the Interest. Pass uncertain cases. Errors pass events through. Every answer says classifier: available or unavailable. Classifiers can be saved either way and run once one is available; until then a classified watch's events pass unchecked, and the turn they start says so in a <watch-classifier> block.

All subscription types share delivery: channel and optional root continue that conversation; omit both for an independent turn with the Interest instructions. A root requires a channel. Source providers are supplied by plugins and own their configuration. Empty output starts no agent turn. Attention off or watch_disable cancels execution and queued output; watch_enable restarts a completed source. The address selects the execution conversation and default posting destination; explicit reporting instructions in the Interest take precedence. It grants no additional permission.

Timer: its interval is at least 60 seconds, and it runs once by default. A schedule runs at a wall-clock time in its time zone instead, through daylight-saving changes; after missed times it runs once, then at the next scheduled time. max_occurrences (a count, or "unbounded") and expires_at (Unix seconds, or "unbounded") control the budget; remaining budget schedules the next interval automatically. The final allowed wake says it is the last. A spent timer or completed source is removed after its final turn succeeds unless you edit or rearm it first.

${WRITES}`,
    {
      interest: { ...str, description: "The Interest it serves." },
      id,
      type: {
        type: "string",
        enum: ["event", "timer", "source"],
      },
      expected_state: token,
      ...watchFields,
    },
    ["interest", "id", "type", "expected_state"],
  ),
  tool(
    "watch_update",
    'Change only the fields given; clear removes optional fields, such as a classifier with clear: ["classifier"]. When widening a watch, set its since floor to the change time. A timer keeps its next run when its interval changes; use watch_rearm to schedule it from now. How selectors, classifiers and timer budgets work is in watch_add.',
    {
      id,
      interest: scope,
      expected_state: token,
      ...watchFields,
      clear: {
        type: "array",
        items: {
          type: "string",
          enum: [
            "name",
            "channel",
            "root",
            "authors",
            "exclude_authors",
            "tags",
            "is_reply",
            "classifier",
          ],
        },
      },
    },
    ["id", "expected_state"],
  ),
  ...(
    [
      [
        "watch_enable",
        "Turn an event or source watch on. A timer is turned on by watch_rearm.",
      ],
      [
        "watch_disable",
        "Turn a watch off; it is kept. A timer stays off until watch_rearm.",
      ],
      [
        "watch_remove",
        'Remove a watch whose purpose is complete, superseded, or no longer relevant. Success returns result: "removed", or "absent" when nothing had that id (already removed, or no such id: check the id); both are success.',
      ],
    ] as const
  ).map(([name, description]) =>
    tool(
      name,
      description,
      {
        id,
        interest: scope,
        expected_state: token,
        ...(name === "watch_remove" && { reason }),
      },
      ["id", "expected_state"],
    ),
  ),
  tool(
    "watch_rearm",
    "Arm a timer, also one that is off: its next occurrence is one interval after at (default now, never earlier), or for a schedule its next scheduled local time after at. Use it deliberately for a fresh deadline. It keeps its used occurrences and does not bypass expiration: a spent timer needs higher limits, which this takes too. For one more wake, set max_occurrences to used + 1 (watch_show gives used).",
    {
      id,
      interest: scope,
      expected_state: token,
      at: int,
      prompt: watchFields.prompt,
      interval_secs: int,
      schedule: watchFields.schedule,
      max_occurrences: watchFields.max_occurrences,
      expires_at: watchFields.expires_at,
    },
    ["id", "expected_state"],
  ),
  tool(
    "watch_show",
    `One watch and its expected_state; for a timer, its used occurrences, next_due and status. An addressed watch also reports held or blocked delivery when destination membership is unconfirmed or absent. Recently removed watches return result: removed with the removal metadata. ${HISTORY} ${SPEND}`,
    { id, interest: scope },
    ["id"],
  ),
  tool(
    "watch_list",
    `Watch summaries, each with its last_7_days. status spent finds spent timers. By default, a recently removed watch appears when its delivery address at removal matches this conversation. Use status removed to list removed watches across conversations and independent Interests, or watch_show to look one up by ID. A removed watch reports who removed it and when. ${SPEND}`,
    {
      interest: str,
      type: { type: "string", enum: ["event", "timer", "source"] },
      status: {
        type: "string",
        enum: [
          "enabled",
          "disabled",
          "armed",
          "inactive",
          "spent",
          "completed",
          "removed",
        ],
      },
      search: { ...str, description: "Case-sensitive, in ids and names." },
    },
  ),
  tool(
    "wake_list",
    "Pending wakes your watches and timers have running, queued or held on this device now (running, then queued oldest first, then held), each with its wake id and, while it waits, why. A timer is listed once an occurrence is due. paused says why none can start; unmatched counts events not yet matched to a watch. Check it before removing or replacing a watch. For past wakes, see watch_list's last_7_days.",
    {
      interest: { ...str, description: "Only this Interest's wakes." },
      watch: { ...str, description: "Only this watch's or timer's wakes." },
    },
  ),
  tool(
    "wake_cancel",
    "Cancel one queued or held event or timer wake from wake_list. An event wake is dropped, even while its classifier checks it; a due timer occurrence is skipped and counts as used, as if it ran. Running and source wakes can't be cancelled: disable a source's watch instead.",
    { wake: { ...str, description: "Its wake id." }, interest: scope },
    ["wake"],
  ),
];

type Args = Readonly<Record<string, unknown>>;
const NAMES = new Set(ATTENTION_TOOLS.map((item) => item.name));
export const isAttentionTool = (name: string) => NAMES.has(name);

const UNAVAILABLE_NOTE =
  "No classifier can run on this device now, so this watch's inputs pass unchecked. It is kept, and runs once a classifier is available.";

/** Runs attention tool `name`. A throw is a tool error for the agent to read;
 * its text names the classifier state too. */
export async function callAttentionTool(
  attention: AgentAttention,
  name: string,
  args: Args,
  context?: Context,
) {
  const classifier = attention.classifier();
  try {
    return JSON.stringify(
      {
        classifier,
        ...(await run(attention, name, args, classifier, context)),
      },
      null,
      1,
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n(classifier: ${classifier})`,
    );
  }
}

async function run(
  attention: AgentAttention,
  name: string,
  args: Args,
  classifier: "available" | "unavailable",
  context: Context | undefined,
): Promise<object> {
  const note = (object: ShownObject | null) =>
    classifier === "unavailable" &&
    (object?.type === "event" || object?.type === "source") &&
    object.classifier
      ? { classifier_note: UNAVAILABLE_NOTE }
      : {};
  const shown = async (promise: ReturnType<AgentAttention["show"]>) => {
    const result = await promise;
    const object = result.object;
    return {
      ...result,
      ...note(object),
    };
  };
  /** "absent" says nothing was there to remove in this call. */
  const removed = async (write: () => ReturnType<AgentAttention["write"]>) => {
    const { existed, expected_state } = await write();
    return { result: existed ? "removed" : "absent", expected_state };
  };
  /** The last week's spend, when this agent's attention reports it. */
  const spent = () => attention.spend?.();
  const scoped = text(args.interest);
  const removal = () => {
    const stated = text(args.reason)?.slice(0, reason.maxLength);
    const root = context?.sourceRoot ?? context?.root;
    return {
      ...(context?.channel ? { channel: context.channel } : {}),
      ...(root ? { root } : {}),
      ...(context?.sourceRoot &&
      context.root &&
      context.root !== context.sourceRoot
        ? { invocation_root: context.root }
        : {}),
      ...(!context?.channel && context?.session
        ? { session: context.session.sessionKey }
        : {}),
      ...(stated ? { reason: stated } : {}),
    };
  };
  const watch = (key: string) => `watch/${required(args, key)}`;
  const options = () => ({
    expected: required(args, "expected_state"),
    ...(scoped ? { interest: scoped } : {}),
  });
  /** Writes the stored watch with `change` applied. */
  const edit = async (
    change: (
      value: EventWatch | TimerWatch | SourceWatch,
      shown: Readonly<{ used?: number }>,
    ) => object,
    write: Partial<WriteOptions> = {},
  ) => {
    const slug = watch("id");
    const current = (await attention.show(slug, scoped)).object;
    if (!current || current.type === "interest")
      throw new Error(`not-found: no watch ${String(args.id)}`);
    const value = change(
      stored(current) as EventWatch | TimerWatch | SourceWatch,
      current.type === "timer" ? { used: current.used } : {},
    );
    return shown(
      attention.write(slug, value as AttentionValue, {
        ...options(),
        ...write,
      }),
    );
  };
  switch (name) {
    case "interest_set": {
      const slug = `interest/${required(args, "id")}`;
      const current = (await attention.show(slug)).object;
      return attention.write(
        slug,
        {
          type: "interest",
          ...given(args, "title"),
          ...given(args, "summary"),
          instructions: required(args, "instructions"),
          ...(current?.type === "interest" && current.paused !== undefined
            ? { paused: current.paused }
            : {}),
        },
        { expected: required(args, "expected_state") },
      );
    }
    case "interest_show": {
      const interest = required(args, "id");
      const result = withHistory(
        await attention.show(`interest/${interest}`),
        (await recent(attention)).filter(
          (entry) => entry.interest_id === interest,
        ),
        (entry) => entry.type === "interest",
      );
      const spend = result.object && (await spent());
      if (!spend) return result;
      return {
        ...result,
        last_7_days: together(
          attention
            .watches({ interest })
            .map(({ id }) => spend.watches[`watch/${id}`] ?? { wakes: 0 }),
        ),
        ...noted(spend),
      };
    }
    case "interest_list":
      return { interests: attention.interests(text(args.search)) };
    case "interest_remove":
      return removed(() =>
        attention.write(`interest/${required(args, "id")}`, null, {
          expected: required(args, "expected_state"),
          removal: removal(),
        }),
      );
    case "watch_add": {
      const interest = required(args, "interest");
      // As in Janet, adding never replaces: an existing watch is changed with
      // watch_update, which keeps the fields it is not given.
      if ((await attention.show(watch("id"))).object)
        refuse(`watch ${String(args.id)} exists; use watch_update`);
      const now = seconds();
      const value =
        args.type === "timer"
          ? {
              type: "timer",
              interest_id: interest,
              enabled: true,
              armed_at: now,
              max_occurrences: 1,
              expires_at: null,
              ...timerFields(args),
            }
          : args.type === "event"
            ? {
                type: "event",
                interest_id: interest,
                enabled: true,
                kinds: [],
                ...eventFields(args),
              }
            : args.type === "source"
              ? {
                  type: "source",
                  interest_id: interest,
                  enabled: true,
                  ...sourceFields(args),
                }
              : fail('type must be "event", "timer" or "source"');
      return shown(
        attention.write(watch("id"), value as AttentionValue, {
          expected: required(args, "expected_state"),
          interest,
        }),
      );
    }
    case "watch_update":
      return edit((value) => {
        const fields =
          value.type === "event"
            ? eventFields(args)
            : value.type === "source"
              ? sourceFields(args)
              : timerFields(args);
        const clear = Array.isArray(args.clear) ? args.clear : [];
        if (
          value.type === "source" &&
          clear.some(
            (key) =>
              !["name", "channel", "root", "classifier"].includes(String(key)),
          )
        )
          refuse("not an optional field of this source watch");
        if (
          value.type === "timer" &&
          clear.some((key) => !["channel", "root"].includes(String(key)))
        )
          refuse("not an optional field of this timer");
        // Janet's rule: only a rearm arms a timer, with a new deadline.
        if (value.type === "timer" && !value.enabled && fields.enabled === true)
          refuse("use watch_rearm to turn a timer on");
        const next = withTimerFields(value, fields);
        for (const key of clear) delete next[String(key)];
        return next;
      });
    case "watch_enable":
    case "watch_disable":
      return edit((value) => {
        // Janet's rule: only a rearm arms a timer, with a new deadline.
        if (value.type === "timer" && name === "watch_enable")
          refuse("use watch_rearm to turn a timer on");
        return { ...value, enabled: name === "watch_enable" };
      });
    case "watch_rearm": {
      const { at, ...rest } = args;
      const now = seconds();
      if (at !== undefined && (typeof at !== "number" || at < now))
        fail("at must be a Unix time no earlier than now");
      return edit(
        (value, status) => {
          if (value.type !== "timer") refuse("only a timer can be rearmed");
          const next = withTimerFields(value, timerFields(rest)) as TimerWatch;
          // Janet's rule: rearming never resets usage, so a spent timer stays
          // spent until its limits are raised.
          const used = status.used ?? 0;
          if (
            (next.max_occurrences !== null && used >= next.max_occurrences) ||
            (next.expires_at !== null && now >= next.expires_at)
          )
            refuse(
              "the timer is spent; raise max_occurrences or expires_at to rearm it",
            );
          return {
            ...next,
            enabled: true,
            armed_at: typeof at === "number" ? at : now,
          };
        },
        { rearm: true },
      );
    }
    case "watch_remove":
      return removed(() =>
        attention.write(watch("id"), null, {
          ...options(),
          removal: removal(),
        }),
      );
    case "watch_show": {
      const found = await shown(attention.show(watch("id"), scoped));
      const interest =
        found.object && found.object.type !== "interest"
          ? found.object.interest_id
          : scoped;
      const result = withHistory(
        found,
        (await recent(attention)).filter(
          (entry) =>
            entry.type !== "interest" &&
            entry.id === args.id &&
            (!interest || entry.interest_id === interest),
        ),
      );
      const spend = result.object && (await spent());
      return spend
        ? {
            ...result,
            last_7_days: spendOf(spend, String(args.id)),
            ...noted(spend),
          }
        : result;
    }
    case "watch_list": {
      const search = text(args.search);
      const status = text(args.status);
      const list = attention
        .watches({
          ...(scoped ? { interest: scoped } : {}),
          ...(args.type === "event" ||
          args.type === "timer" ||
          args.type === "source"
            ? { type: args.type }
            : {}),
          ...(status ? { status: status as never } : {}),
          ...(search ? { search } : {}),
        })
        .map((summary) =>
          summary.classified && classifier === "unavailable"
            ? { ...summary, classifier: "unavailable" }
            : summary,
        );
      // Delivery uses the calling address even when a harness shares a
      // session across several threads.
      const conversation =
        !status && context?.channel
          ? {
              channel: context.channel,
              root: context.topLevel ? undefined : context.root,
            }
          : undefined;
      const removedSummaries =
        status === "removed" || conversation
          ? await removedWatches(
              attention,
              scoped,
              text(args.type),
              search,
              conversation,
            )
          : [];
      const spend = list.length ? await spent() : undefined;
      return {
        watches: [
          ...(spend
            ? list.map((summary) => ({
                ...summary,
                last_7_days: spendOf(spend, summary.id),
              }))
            : list),
          ...removedSummaries,
        ],
        ...(spend ? noted(spend) : {}),
      };
    }
    case "wake_list":
      return attention.wakes({
        ...(scoped ? { interest: scoped } : {}),
        ...(text(args.watch) ? { watch: text(args.watch) as string } : {}),
      });
    case "wake_cancel":
      return {
        cancelled: attention.cancelWake(required(args, "wake"), scoped),
      };
    default:
      throw new Error(`No tool ${name}`);
  }
}

const recent = (attention: AgentAttention) =>
  attention.recentActivity?.() ?? [];
type Removal = Extract<AttentionActivity, { event: "removed" }>;
const isRemoval = (entry: AttentionActivity): entry is Removal =>
  entry.event === "removed";
const reportedActivity = (entry: AttentionActivity) => {
  if (!isRemoval(entry)) return entry;
  const { delivery: _, ...activity } = entry;
  return activity;
};

function withHistory<T extends { object: ShownObject | null; result: string }>(
  result: T,
  history: readonly AttentionActivity[],
  current = (_entry: Removal) => true,
) {
  const removed = result.object
    ? undefined
    : history.find(
        (entry): entry is Removal => isRemoval(entry) && current(entry),
      );
  if (!removed && !result.object) return result;
  return {
    ...result,
    result: removed ? ("removed" as const) : result.result,
    ...(removed && { removed: reportedActivity(removed) }),
    ...(history.length && {
      history: history.slice(0, 20).map(reportedActivity),
    }),
  };
}

async function removedWatches(
  attention: AgentAttention,
  interest?: string,
  type?: string,
  search = "",
  conversation?: { channel: string; root: string | undefined },
) {
  const history = await recent(attention);
  if (!history.some(isRemoval)) return [];
  const seen = new Set(attention.watches().map(({ id }) => id));
  return history
    .flatMap((entry) => {
      if (
        !isRemoval(entry) ||
        entry.type === "interest" ||
        (interest && entry.interest_id !== interest) ||
        seen.has(entry.id)
      )
        return [];
      seen.add(entry.id);
      if ((type && entry.type !== type) || !entry.id.includes(search))
        return [];
      if (
        conversation &&
        (entry.delivery?.channel !== conversation.channel ||
          entry.delivery.root !== conversation.root)
      )
        return [];
      const { id, interest_id, type: watchType } = entry;
      return [
        {
          id,
          interest_id,
          type: watchType,
          status: "removed",
          removed: reportedActivity(entry),
        },
      ];
    })
    .slice(0, 100);
}

/** Watch `id`'s spend: no wakes when it has none recorded. */
const spendOf = (spend: AttentionSpend, id: string): WatchSpend =>
  together([spend.watches[`watch/${id}`] ?? { wakes: 0 }]);
const noted = (spend: AttentionSpend) => ({
  ...(spend.wakes_since !== undefined
    ? { last_7_days_wakes_since: spend.wakes_since }
    : {}),
  ...(spend.note ? { last_7_days_note: spend.note } : {}),
});
const cents = (usd: number) => Math.round(usd * 100) / 100;
/** Several watches' spend added up, as an Interest's. */
function together(spends: readonly WatchSpend[]): WatchSpend {
  let wakes = 0;
  let usd: number | undefined;
  let turns: number | undefined;
  let partial = false;
  for (const spend of spends) {
    wakes += spend.wakes;
    if (spend.cost_usd !== undefined) usd = (usd ?? 0) + spend.cost_usd;
    if (spend.cost_turns !== undefined) turns = (turns ?? 0) + spend.cost_turns;
    partial ||= spend.cost_partial === true;
  }
  return {
    wakes,
    ...(usd !== undefined ? { cost_usd: cents(usd) } : {}),
    ...(turns !== undefined ? { cost_turns: turns } : {}),
    ...(partial ? { cost_partial: true as const } : {}),
  };
}

/** The stored value of a shown watch: without the fields a show adds. */
function stored(object: ShownObject) {
  const {
    id: _,
    status: __,
    ...rest
  } = object as ShownObject & {
    status?: unknown;
  };
  const {
    used: ___,
    next_due: ____,
    ...value
  } = rest as Record<string, unknown>;
  return value;
}

const EVENT = [
  "channel",
  "root",
  "name",
  "enabled",
  "since",
  "channels",
  "kinds",
  "authors",
  "exclude_authors",
  "tags",
  "is_reply",
  "classifier",
];
const TIMER = [
  "channel",
  "root",
  "enabled",
  "prompt",
  "interval_secs",
  "schedule",
  "max_occurrences",
  "expires_at",
];
function pick(args: Args, names: readonly string[], other: readonly string[]) {
  // An older caller may still send it; dropping it would widen the watch.
  if ("keywords" in args)
    fail(
      "keywords was removed from watches; narrow the watch with a classifier question, or with authors, exclude_authors, tags or is_reply",
    );
  const wrong = other.filter((key) => !names.includes(key) && key in args);
  if (wrong.length) fail(`Not a field of this watch type: ${wrong.join(", ")}`);
  return Object.fromEntries(
    names
      .filter((key) => args[key] !== undefined)
      .map((key) => [key, args[key]]),
  );
}
const SOURCE = [
  "name",
  "enabled",
  "provider",
  "config",
  "channel",
  "root",
  "classifier",
];
function sourceFields(args: Args) {
  return pick(args, SOURCE, [...EVENT, ...TIMER]);
}
function eventFields(args: Args) {
  const fields = pick(args, EVENT, [...TIMER, ...SOURCE]);
  if ("since" in fields)
    fields.since = fields.since === "now" ? seconds() : whole(fields.since);
  return fields;
}
function timerFields(args: Args) {
  const fields = pick(args, TIMER, [...EVENT, ...SOURCE]);
  for (const key of ["max_occurrences", "expires_at"])
    if (key in fields)
      fields[key] = fields[key] === "unbounded" ? null : whole(fields[key]);
  return fields;
}
/** `value` with `fields`; an interval replaces a schedule, and a schedule an
 * interval. Given both, it keeps both, so validation refuses the call. */
function withTimerFields(value: AttentionValue, fields: Args) {
  const next: Record<string, unknown> = { ...value, ...fields };
  if (
    value.type === "timer" &&
    "schedule" in fields !== "interval_secs" in fields
  )
    delete next["schedule" in fields ? "interval_secs" : "schedule"];
  return next;
}
/** Some clients send an integer whose schema also allows a word as its digits. */
const whole = (value: unknown) =>
  typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;

const seconds = () => Math.floor(Date.now() / 1000);
const fail = (message: string): never => {
  throw new Error(`invalid: ${message}`);
};
/** A well-formed call that this object does not allow, as Janet reports it. */
const refuse = (message: string): never => {
  throw new Error(`invalid-operation: ${message}`);
};
const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
/** `{ [name]: text }` when the argument has text, otherwise nothing. */
const given = (args: Args, name: string) => {
  const value = text(args[name]);
  return value ? { [name]: value } : {};
};
function required(args: Args, name: string) {
  const value = args[name];
  if (typeof value === "string" && value) return value;
  if (name === "expected_state")
    refuse("every write needs the expected_state of a show");
  return fail(`${name} is required`);
}
