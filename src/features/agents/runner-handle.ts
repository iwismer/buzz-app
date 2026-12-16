import type { PublishOptions } from "../../buzz-mcp/client";
import type { DeviceSettings } from "../../shared/device-settings";
import { freezeArray } from "../../shared/freeze-array.ts";
import type { ProtectionAction } from "../agent-protection/service";
import type { ArtifactSummaryFilter } from "../relay/artifact-summaries";
import { agentAudience } from "../relay/audience";
import type { ChannelSummary } from "../relay/contracts";
import type { RelayEvent } from "../relay/events";
import type { VerifiedProfileAuthority } from "../relay/verified-profile";
import { verifiedSubthreadReplyAnchors } from "../relay/subthread";
import { threadReference } from "../relay/thread-reference";
import type { AttentionValue } from "./attention";
import {
  AttentionError,
  type ClassifierAvailability,
  checkedWrite,
  interestIds,
  objectAt,
  show,
  type WakeFilter,
  type WakeList,
  type WakeSummary,
  type WatchFilter,
  watchSummaries,
  type WriteOptions,
} from "./attention-objects";
import type { AttentionSpend } from "./attention-spend";
import type { LocalAgentActivity } from "./local-activity";
import type { AgentKey } from "./membership";
import {
  type AgentEventTemplate,
  type AgentsNative,
  type Membership,
  unconfirmedAgentEvent,
} from "./native";
import type { AgentRecord } from "./store";
import type {
  Agent,
  AgentAttention,
  AgentCreationInput,
  AgentHandoff,
  AgentHandle,
  AgentReadout,
  AgentUpdateInput,
  TeamReadout,
  TeamUpdateInput,
  WorkspaceAudience,
  WorkspaceChat,
  Workspaces,
} from "./types";

/** A runtime removal's precondition: `slug`'s relay head is still `head`. */
export type Revision = Readonly<{ slug: string; head: string | undefined }>;

/** Minimal host surface required to synthesize lifetime-guarded agent handles. */
export type RunnerHandleHost = {
  /** Waits while the agent's community reloads in place (`AgentHandle.settle`). */
  settle?(
    agent: Agent,
    signal: AbortSignal,
    gateway?: boolean,
  ): Promise<boolean>;
  /** The agent's community's verified-profile authority now. */
  verifiedProfileAuthority?(agent: Agent): VerifiedProfileAuthority | undefined;
  /** A running agent, in any community. */
  agent(key: AgentKey): Agent | undefined;
  /** Whether the agent is in the event's channel, or undefined while its
   * roster is only the one saved on disk and the relay has not confirmed it. */
  member(agent: Agent, event: Pick<RelayEvent, "tags">): boolean | undefined;
  /** Whether the agent may read the event's channel: it is in it, or the
   * channel is public; undefined as for `member`. Only a member may be
   * delivered to. */
  reads(agent: Agent, event: Pick<RelayEvent, "tags">): boolean | undefined;
  /** The channels the agent's owner has muted in its community, by the
   * owner's confirmed preferences: undefined while they load, null on a host
   * that cannot read them. Without it, no host can. */
  mutes?(agent: Agent): readonly string[] | null | undefined;
  /** Resolves listening metadata before an enabled watch is admitted. */
  resolveChannels?(
    agent: Agent,
    channels: readonly string[],
    signal: AbortSignal,
  ): Promise<void>;
  /** While the owner is still starting this chat, settles once it can take
   * the agent's events; undefined otherwise. */
  starting?(agent: Agent, channelId: string): Promise<void> | undefined;
  /** Whether a plugin that shows Attention is on; Attention runs only then. */
  attentionShown(): boolean;
  /** Its record as its attention handle reads it; throws once it is gone. */
  record(key: AgentKey): AgentRecord;
  /** Changes its record after the changes sent before it, from the newest
   * saved record; settles with the saved record once it is saved, and
   * rejects when `apply` throws or the save fails. A `checked` write is the
   * agent's own, checked against a fresh read of its attention even when it
   * changes nothing. */
  change(
    key: AgentKey,
    apply: (record: AgentRecord) => AgentRecord | Promise<AgentRecord>,
    checked?: boolean,
    revision?: Revision,
  ): Promise<AgentRecord>;
  protection?(agent: Agent): AgentHandle["protection"];
  agentTypes(): ReturnType<NonNullable<AgentHandle["agentTypes"]>>;
  createAgent(
    agent: Agent,
    input: AgentCreationInput,
  ): Promise<Readonly<{ requestId: string; saved: false }>>;
  updateAgent(
    agent: Agent,
    input: AgentUpdateInput,
  ): Promise<Readonly<{ requestId: string; saved: false }>>;
  readAgents(
    agent: Agent,
    target?: string,
  ): Promise<AgentReadout | readonly AgentReadout[]>;
  readTeams(
    agent: Agent,
    target?: string,
  ): Promise<TeamReadout | readonly TeamReadout[]>;
  updateTeam(
    agent: Agent,
    input: TeamUpdateInput,
  ): Promise<Readonly<{ requestId: string; saved: false }>>;
  /** This device's plugins as the agent's handle offers them. */
  plugins?(agent: Agent): AgentHandle["plugins"];
  /** Wakes the agent in another of its conversations, as its own handoff. */
  handoff(agent: Agent, handoff: AgentHandoff): void;
  /** Whether the agent's threads in the channel have sessions of their own. */
  threadsApart?(agent: Agent, channelId: string): boolean | undefined;
  /** Whether the thread is a saved routed-subthread anchor for the agent. */
  isRoutedSubthread?(agent: Agent, channelId: string, root: string): boolean;
  /** As `AgentHandle.quietOwnerMentions`, for this agent's owner. */
  quietOwnerMentions?(
    agent: Agent,
    channelId: string,
    root?: string,
  ): Readonly<{ hint?: string }> | undefined;
  /** The instructions plugins give the agent's turns now. */
  instructions?(
    agent: Agent,
  ): ReturnType<NonNullable<AgentHandle["instructions"]>>;
  /** The instructions a plugin gave the agent in one conversation. */
  conversationInstructions?(
    agent: Agent,
    channelId: string,
    root?: string,
  ): ReturnType<NonNullable<AgentHandle["conversationInstructions"]>>;
  /** The choices for the sections of the agent's base prompt, in one
   * conversation when the prompt is for its session. */
  promptSections?(
    agent: Agent,
    channelId?: string,
    root?: string,
  ): ReturnType<NonNullable<AgentHandle["promptSections"]>>;
  /** The owner's channel templates as the agent's handle offers them. */
  templates(agent: Agent): ReturnType<AgentHandle["templates"]>;
  workspaces?(agent: Agent): Workspaces | undefined;
  /** The owner's thread tabs as the agent's handle offers them. */
  tabs(agent: Agent): ReturnType<AgentHandle["tabs"]>;
  /** Buzz settings on this device, where there are any. */
  settings?(): DeviceSettings | undefined;
  /** The owner's Bestie as the agent's run handle offers it. */
  bestie(agent: Agent): ReturnType<NonNullable<AgentHandle["bestie"]>>;
  /** Whether watch classifiers can run in `community`, the agent's. */
  classifier(community: string): ClassifierAvailability;
  /** Signs and reads as each agent; absent where agents cannot run. */
  custody:
    | Pick<
        AgentsNative,
        | "publish"
        | "query"
        | "artifactSummaries"
        | "effectiveEdit"
        | "searchProfiles"
        | "upload"
        | "media"
        | "gitAuth"
        | "remember"
      >
    | undefined;
  /** The event's channel as the agent's community lists it now. */
  channel(
    agent: Agent,
    event: Pick<RelayEvent, "tags">,
  ): ChannelSummary | undefined;
  /** The agent wrote this memory through its handle. */
  remembered(key: AgentKey, slug: string, body: string | null): void;
  /** What each of the agent's watches spent over the last week. */
  spend?(key: AgentKey, signal: AbortSignal): Promise<AttentionSpend>;
};

/** Runner wake-queue inspection and cancellation exposed through AgentAttention. */
export type RunnerWakeControls = Readonly<{
  wakes(key: AgentKey, filter?: WakeFilter): WakeList;
  cancelWake(key: AgentKey, id: string, interest?: string): WakeSummary;
}>;

/** Minimal runner slice needed to synthesize an AgentHandle. */
export type HandleRunner = Readonly<{
  key: AgentKey;
  member: Membership;
  controller: AbortController;
  notes: Map<string, readonly { text: string; root: string | undefined }[]>;
}>;

export const seconds = () => Math.floor(Date.now() / 1000);
export const channelOf = (event: RelayEvent) =>
  event.tags.find((tag) => tag[0] === "h")?.[1];

export function requireCustody<T extends { custody: unknown }>(
  host: T,
): NonNullable<T["custody"]> {
  if (!host.custody) throw new Error("Agents run only in the desktop app");
  return host.custody;
}

export async function rootInChannel(
  host: RunnerHandleHost,
  member: Membership,
  channel: string,
  root: string,
) {
  const roots = await requireCustody(host).query(member, [
    { ids: [root], kinds: [9, 40002], "#h": [channel], limit: 1 },
  ]);
  return roots.some(
    (event) =>
      event.id === root &&
      [9, 40002].includes(event.kind) &&
      channelOf(event) === channel,
  );
}

async function publishAsRunner(
  host: RunnerHandleHost,
  runner: HandleRunner,
  event: AgentEventTemplate,
  lifetime: AbortSignal,
  check?: () => void,
  options?: PublishOptions,
) {
  const channel = event.tags?.find((tag) => tag[0] === "h")?.[1];
  const agent = host.agent(runner.key);
  // The relay takes a reply in a starting chat only once it confirms it;
  // a failed start leaves the relay to refuse it.
  if (channel && agent) {
    await host.starting?.(agent, channel)?.catch(() => {});
    lifetime.throwIfAborted();
  }
  check?.();
  return options
    ? requireCustody(host).publish(runner.member, event, options)
    : requireCustody(host).publish(runner.member, event);
}

const MUTES_UNAVAILABLE =
  "This app can't read your owner's muted channels here, so a muted-channels watch hears nothing.";
/** Whether the host can read the owner's mutes for the agent, now or once
 * they load. */
const mutesReadable = (host: RunnerHandleHost, agent: Agent) =>
  !!host.mutes && host.mutes(agent) !== null;

/** The agent's attention as its handle offers it, until `lifetime` ends.
 * Reads the saved record each call, so it is current however long the run
 * lasts. */
function createRunnerAttention(
  host: RunnerHandleHost,
  key: AgentKey,
  lifetime: AbortSignal,
  wakeControls: RunnerWakeControls,
): AgentAttention {
  const record = () => host.record(key);
  return guarded(
    {
      enabled: () => host.attentionShown(),
      // The community its classifiers run in, so the answer matches them.
      classifier: () => {
        const agent = host.agent(key);
        return agent ? host.classifier(agent.relay) : "unavailable";
      },
      show: async (slug: string, interest?: string) => {
        const shown = await show(record(), slug, seconds(), interest);
        const object = shown.object;
        const agent = host.agent(key);
        const result =
          agent &&
          object?.type === "event" &&
          object.channels === "muted" &&
          !mutesReadable(host, agent)
            ? {
                ...shown,
                listening: {
                  status: "unavailable" as const,
                  reason: MUTES_UNAVAILABLE,
                },
              }
            : shown;
        if (!agent || !object || object.type === "interest" || !object.channel)
          return result;
        const member = host.member(agent, {
          tags: [["h", object.channel]],
        });
        if (member === true && object.root) {
          let valid: boolean;
          try {
            valid = await rootInChannel(
              host,
              agent,
              object.channel,
              object.root,
            );
          } catch {
            return {
              ...result,
              delivery: {
                status: "held" as const,
                reason:
                  "Could not verify the delivery root. Retry when relay reads are available; you can still edit or disable this watch.",
              },
            };
          }
          if (!valid)
            return {
              ...result,
              delivery: {
                status: "blocked" as const,
                reason:
                  "Delivery root was not found in its channel. Set root to an accessible message in that channel or remove root for channel-level delivery. Rearm a spent timer to retry it.",
              },
            };
        }
        return member === true
          ? result
          : {
              ...result,
              delivery:
                member === undefined
                  ? {
                      status: "held" as const,
                      reason: "Waiting for confirmed destination membership.",
                    }
                  : {
                      status: "blocked" as const,
                      reason: "Agent is not a member of the delivery channel.",
                    },
            };
      },
      interests: (search?: string) => interestIds(record(), search),
      watches: (filter: WatchFilter = {}) =>
        watchSummaries(record(), filter, seconds()),
      ...(host.spend && {
        spend: () =>
          (host.spend as NonNullable<RunnerHandleHost["spend"]>)(key, lifetime),
      }),
      wakes: (filter?: WakeFilter) => wakeControls.wakes(key, filter),
      cancelWake: (id: string, interest?: string) =>
        wakeControls.cancelWake(key, id, interest),
      write: async (
        slug: string,
        value: AttentionValue | null,
        options: WriteOptions,
        check?: () => void,
      ) => {
        // The token is checked against the newest saved record, in turn
        // with the other changes to it, so no change lands between.
        let existed = false;
        const after = await host.change(
          key,
          async (before) => {
            lifetime.throwIfAborted();
            check?.();
            existed = objectAt(before, slug, seconds()) !== null;
            const next = await checkedWrite(
              before,
              slug,
              value,
              options,
              seconds(),
            );
            lifetime.throwIfAborted();
            check?.();
            if (value && value.type !== "interest" && value.enabled) {
              const agent = host.agent(key);
              if (!agent) throw new Error("This agent is no longer running");
              const previous = before.attention[slug]?.value;
              const prior =
                previous?.type === "interest" ? undefined : previous;
              const enabling = !prior?.enabled;
              if (
                value.type === "event" &&
                value.channels === "muted" &&
                !mutesReadable(host, agent)
              )
                throw new AttentionError(
                  "invalid-operation",
                  MUTES_UNAVAILABLE,
                );
              const channels =
                value.type === "event" && Array.isArray(value.channels)
                  ? value.channels.filter(
                      (channel) =>
                        enabling ||
                        prior?.type !== "event" ||
                        !Array.isArray(prior.channels) ||
                        !prior.channels.includes(channel),
                    )
                  : [];
              if (channels.length) {
                await host.resolveChannels?.(agent, channels, lifetime);
                lifetime.throwIfAborted();
                check?.();
                for (const channel of channels)
                  if (host.reads(agent, { tags: [["h", channel]] }) !== true)
                    throw new AttentionError(
                      "invalid-operation",
                      `Cannot receive events from channel ${channel}. Check channel access and retry this write after metadata is confirmed.`,
                    );
              }
              // An enabled source write replaces its producer, even if the
              // destination is unchanged and the previous run failed.
              if (
                value.channel &&
                (enabling ||
                  value.type === "source" ||
                  prior?.channel !== value.channel)
              ) {
                const member = host.member(agent, {
                  tags: [["h", value.channel]],
                });
                if (member !== true)
                  throw new AttentionError(
                    "invalid-operation",
                    member === undefined
                      ? `Membership of delivery channel ${value.channel} is unconfirmed. Retry this write after the relay confirms membership.`
                      : `Agent is not a member of the delivery channel ${value.channel}. Choose a joined channel or join it before retrying this write.`,
                  );
              }
            }
            return next;
          },
          true,
        );
        return { ...(await show(after, slug, seconds())), existed };
      },
    },
    () => lifetime.throwIfAborted(),
  );
}

/** Builds the lifetime-guarded AgentHandle for a runner turn or external plugin call. */
export function createRunnerHandle(
  host: RunnerHandleHost,
  runner: HandleRunner,
  agent: Agent,
  wakeControls: RunnerWakeControls,
  run = false,
  work?: ReturnType<LocalAgentActivity["begin"]>,
  // Taken now, as a type change replaces the controller.
  lifetime = runner.controller.signal,
): AgentHandle {
  const protection = host.protection?.(agent);
  const settings = run ? host.settings?.() : undefined;
  const workspaces = run ? host.workspaces?.(agent) : undefined;
  const creations = new Map<string, (event: RelayEvent) => void>();
  const isRoutedSubthread = (channelId: string, root: string) => {
    lifetime.throwIfAborted();
    return host.isRoutedSubthread?.(agent, channelId, root) ?? false;
  };
  const handle = guarded(
    {
      protection: protection && {
        ...protection,
        check: (action: ProtectionAction, signal: AbortSignal) =>
          protection.check(action, AbortSignal.any([lifetime, signal])),
      },
      key: agent.key,
      pubkey: agent.pubkey,
      relay: agent.relay,
      name: agent.name,
      owner: agent.owner,
      // What acts as the agent stops with it: a turn still working once it
      // is deleted, removed from this community or retyped can't.
      publish: async (
        event: AgentEventTemplate,
        check?: () => void,
        options?: PublishOptions,
      ) => {
        lifetime.throwIfAborted();
        const destination = event.tags?.find((tag) => tag[0] === "h")?.[1];
        const ownReply =
          event.kind === 9 && !!work && destination === work.channelId;
        const reference = threadReference({ tags: event.tags ?? [] });
        const route = work?.invocationRoute;
        const inSource = route
          ? reference?.rootId === route.root &&
            (reference.parentId === route.parent ||
              verifiedSubthreadReplyAnchors.get(event) === route.parent)
          : work &&
            (reference
              ? reference.rootId === work.threadRootId
              : !event.tags?.some(([name]) => name === "e"));
        const sent = ownReply
          ? work.sending(inSource ? event.content : undefined)
          : undefined;
        let confirmed: boolean | undefined = false;
        try {
          const published = await publishAsRunner(
            host,
            runner,
            event,
            lifetime,
            check,
            options,
          );
          confirmed = true;
          if (workspaces && event.kind === 9007) {
            const id = published.tags.find(([key]) => key === "h")?.[1];
            if (id) {
              creations.get(id)?.(published);
              creations.delete(id);
            }
          }
          if (ownReply) {
            const channel = host.channel(agent, published);
            if (
              channel?.channelType === "solo" &&
              !channel.cached &&
              !channel.pending &&
              !channel.metadataPending
            )
              work.confirmSolo(channel.name ?? undefined);
            work.reply(published.id, !agentAudience(published));
          }
          return published;
        } catch (error) {
          const uncertain = ownReply && unconfirmedAgentEvent(error);
          if (uncertain) {
            confirmed = undefined;
            work.reply(uncertain);
          }
          throw error;
        } finally {
          sent?.(confirmed);
        }
      },
      query: async (filters: readonly object[]) => {
        lifetime.throwIfAborted();
        return requireCustody(host).query(agent, filters);
      },
      artifactSummaries: async (
        filter: ArtifactSummaryFilter,
        signal: AbortSignal,
      ) => {
        const active = AbortSignal.any([signal, lifetime]);
        active.throwIfAborted();
        const native = requireCustody(host);
        if (!native.artifactSummaries)
          throw new Error("Artifact summaries are unavailable.");
        const summaries = await native.artifactSummaries(agent, filter);
        active.throwIfAborted();
        return summaries;
      },
      effectiveEdit: async (id: string, channel: string) => {
        lifetime.throwIfAborted();
        return requireCustody(host).effectiveEdit(agent, id, channel);
      },
      searchProfiles: async (query: string, limit: number) => {
        lifetime.throwIfAborted();
        return requireCustody(host).searchProfiles(agent, query, limit);
      },
      upload: async (data: string, mime: string) => {
        lifetime.throwIfAborted();
        return requireCustody(host).upload(agent, data, mime);
      },
      media: async (url: string) => {
        lifetime.throwIfAborted();
        return requireCustody(host).media(agent, url);
      },
      gitAuth: async (owner: string, repo: string) => {
        lifetime.throwIfAborted();
        return requireCustody(host).gitAuth(agent, owner, repo);
      },
      remember: async (slug: string, body: string | null, after: number) => {
        lifetime.throwIfAborted();
        const event = await requireCustody(host).remember(
          agent,
          slug,
          body,
          after,
        );
        host.remembered(agent.key, slug, body);
        return event;
      },
      settle: async (signal: AbortSignal, gateway?: boolean) =>
        (await host.settle?.(
          agent,
          AbortSignal.any([lifetime, signal]),
          gateway,
        )) ?? false,
      verifiedProfileAuthority: () => host.verifiedProfileAuthority?.(agent),
      agentTypes: () => host.agentTypes(),
      // Drafts outlive the run's handover deadline, as a turn still working may
      // submit one, but not the agent or its type.
      createAgent: async (input: AgentCreationInput) => {
        lifetime.throwIfAborted();
        return host.createAgent(agent, input);
      },
      updateAgent: async (input: AgentUpdateInput) => {
        lifetime.throwIfAborted();
        return host.updateAgent(agent, input);
      },
      readAgents: (target?: string) => {
        lifetime.throwIfAborted();
        return host.readAgents(agent, target);
      },
      readTeams: async (target?: string) => {
        lifetime.throwIfAborted();
        return host.readTeams(agent, target);
      },
      updateTeam: async (input: TeamUpdateInput) => {
        lifetime.throwIfAborted();
        return host.updateTeam(agent, input);
      },
      // Only a run hands off, manages plugins or changes the Bestie: through
      // `Agents.handle` a plugin's call would read as the agent's own.
      ...(run && {
        plugins: host.plugins?.(agent),
        handoff: (handoff: AgentHandoff) => {
          lifetime.throwIfAborted();
          host.handoff(agent, handoff);
        },
        threadsApart: (channelId: string) => {
          lifetime.throwIfAborted();
          return host.threadsApart?.(agent, channelId);
        },
        isRoutedSubthread,
        // Deprecated name, kept for plugins written against older hosts.
        isTaskThread: isRoutedSubthread,
        quietOwnerMentions: (channelId: string, root?: string) => {
          lifetime.throwIfAborted();
          return host.quietOwnerMentions?.(agent, channelId, root);
        },
        // The control outlives this call, so each of its calls checks the
        // run's lifetime, and set again once it has read the agents.
        bestie: () => {
          const control = host.bestie(agent);
          const live = () => lifetime.throwIfAborted();
          return (
            control &&
            guarded(
              {
                ...control,
                set: async (pubkey: string, check?: () => void) =>
                  control.set(pubkey, () => {
                    live();
                    check?.();
                  }),
              },
              live,
            )
          );
        },
      }),
      ...(workspaces && {
        workspaces: {
          list: (signal?: AbortSignal) =>
            workspaces.list(
              AbortSignal.any([lifetime, ...(signal ? [signal] : [])]),
            ),
          conversations: (
            workspace: string,
            includeArchived: boolean,
            signal?: AbortSignal,
          ) =>
            workspaces.conversations(
              workspace,
              includeArchived,
              AbortSignal.any([lifetime, ...(signal ? [signal] : [])]),
            ),
          locate: (channel: string, signal?: AbortSignal) =>
            workspaces.locate(
              channel,
              AbortSignal.any([lifetime, ...(signal ? [signal] : [])]),
            ),
          defaults: (
            workspace: string,
            chat: WorkspaceChat,
            signal?: AbortSignal,
          ) =>
            workspaces.defaults(
              workspace,
              chat,
              AbortSignal.any([lifetime, ...(signal ? [signal] : [])]),
            ),
          move: (
            id: string,
            workspace: string | undefined,
            signal?: AbortSignal,
          ) =>
            workspaces.move(
              id,
              workspace,
              AbortSignal.any([lifetime, ...(signal ? [signal] : [])]),
            ),
          create: (name: string, signal?: AbortSignal) =>
            workspaces.create(
              name,
              AbortSignal.any([lifetime, ...(signal ? [signal] : [])]),
            ),
          rename: (workspace: string, name: string, signal?: AbortSignal) =>
            workspaces.rename(
              workspace,
              name,
              AbortSignal.any([lifetime, ...(signal ? [signal] : [])]),
            ),
          remove: (workspace: string, signal?: AbortSignal) =>
            workspaces.remove(
              workspace,
              AbortSignal.any([lifetime, ...(signal ? [signal] : [])]),
            ),
          order: (keys: readonly string[] | undefined, signal?: AbortSignal) =>
            workspaces.order(
              keys,
              AbortSignal.any([lifetime, ...(signal ? [signal] : [])]),
            ),
          prepare: async (
            workspace: string,
            audience: WorkspaceAudience,
            channelId: string,
            signal?: AbortSignal,
          ) => {
            const active = AbortSignal.any([
              lifetime,
              ...(signal ? [signal] : []),
            ]);
            const file = await workspaces.prepare(workspace, audience, active);
            // Each overlapping call owns one exact future create, consumed once.
            let created: RelayEvent | undefined;
            if (creations.has(channelId))
              throw new Error("Chat creation already prepared");
            creations.set(channelId, (event) => {
              created = event;
            });
            let attempted = false;
            return async (id: string) => {
              active.throwIfAborted();
              if (attempted)
                throw new Error("Workspace placement was already attempted");
              const event = created;
              if (id !== channelId || !event)
                throw new Error("No new chat from this run to file");
              attempted = true;
              return file(event);
            };
          },
        },
      }),
      templates: () => host.templates(agent),
      instructions: () => host.instructions?.(agent) ?? [],
      conversationInstructions: (channelId: string, root?: string) =>
        host.conversationInstructions?.(agent, channelId, root),
      promptSections: (channelId?: string, root?: string) =>
        host.promptSections?.(agent, channelId, root) ?? {},
      tabs: () => host.tabs(agent),
      // Only a run's: a plugin acting through the agent doesn't get them.
      ...(settings && { settings }),
      notes: (channelId: string, root?: string) => {
        const pending = runner.notes.get(channelId) ?? [];
        const matches = (note: { root: string | undefined }) =>
          root === undefined || note.root === root;
        const notes = pending.filter(matches);
        const kept = pending.filter((note) => !matches(note));
        if (kept.length) runner.notes.set(channelId, kept);
        else runner.notes.delete(channelId);
        return notes.map((note) => note.text);
      },
      attention: createRunnerAttention(host, agent.key, lifetime, wakeControls),
    },
    () => lifetime.throwIfAborted(),
  );
  return Object.freeze({
    ...handle,
    // Compensation for an undelivered request can settle after retirement.
    // It only returns local notes to this runner; acting as the agent stays
    // guarded by the old lifetime above.
    restoreNotes: (
      channelId: string,
      notes: readonly string[],
      root?: string,
    ) => {
      if (notes.length)
        runner.notes.set(channelId, [
          ...notes.map((text) => ({ text, root })),
          ...(runner.notes.get(channelId) ?? []),
        ]);
    },
  });
}

const AsyncFunction = (async () => {}).constructor;

/** `target`, with `live()` checked before each of its calls, however deep:
 * its async methods reject when it fails, and the others throw. */
export function guarded<T extends object>(target: T, live: () => void): T {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(target).map(([key, value]) => [
        key,
        typeof value !== "function"
          ? value && typeof value === "object"
            ? Array.isArray(value)
              ? freezeArray(
                  value.map((item) =>
                    item && typeof item === "object"
                      ? guarded(item, live)
                      : item,
                  ),
                )
              : guarded(value, live)
            : value
          : value.constructor === AsyncFunction
            ? async (...args: unknown[]) => {
                live();
                return value(...args);
              }
            : (...args: unknown[]) => {
                live();
                return value(...args);
              },
      ]),
    ),
  ) as T;
}
