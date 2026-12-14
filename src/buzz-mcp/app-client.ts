// The Buzz tools' client inside the app: the agent's native-held key signs and
// reads through its Agents handle, files are read as its plugin reads them, and
// memory is read back through the owner's own session, to whom it is
// encrypted.
import { relayOrigin } from "../features/communities/destination";
import type { BuzzClient, Memories, PublishOptions, Template } from "./client";
import { nativeToolClient } from "../features/agents/tool-operation";
import { prepareAttachment } from "../features/messages/prepare-attachment";
import { imageType } from "../features/relay/attachment-limits";
import type {
  AgentAttention,
  AgentHandle,
  AgentHandoff,
  WorkspaceAudience,
  WorkspaceChat,
} from "../features/agents/service";
import type {
  HostProcess,
  HostProcessOptions,
  ProcessProtection,
} from "../features/host/service";
type Spawn = (id: string, options?: HostProcessOptions) => Promise<HostProcess>;

/** The largest file a tool reads: the community's upload limit. */
export const READ_LIMIT = 50 * 1024 * 1024;
const READ_TIMEOUT_MS = 60_000;

/** A connected host's relay key: `null` when the relay advertises none,
 * undefined when there is no connection to ask. */
export function relayKeyOf(
  source: { workflowAuthority(): string | undefined } | undefined,
) {
  return source && (source.workflowAuthority() ?? null);
}

export function appClient(
  agent: AgentHandle,
  options: Readonly<{
    /** The file at `path`, absolute, `~/…` or relative to the agent's working
     * directory. */
    read(path: string): Promise<Uint8Array>;
    relayAuthor?: string | undefined;
    /** As `BuzzClient.verifiedProfileAuthority`; the agent's community's by
     * default. */
    verifiedProfileAuthority?: BuzzClient["verifiedProfileAuthority"];
    /** As `BuzzClient.signingAuthority`; undefined when unknown. */
    signingAuthority?: string | null | undefined;
    /** Whether the relay advertises `buzz-search-from`; undefined when unknown. */
    searchFrom?: boolean | undefined;
    memories(slug?: string, strong?: boolean): Promise<Memories>;
    /** Forget a read that may have started before a successful memory write. */
    remembered?(): void;
    /** Reject operations after the owning turn or community has ended. */
    check?(): void;
    signal?: AbortSignal;
    /** Exact request cancellation exposed to added tools. */
    callSignal?: AbortSignal;
    protectionContext?(): Promise<unknown>;
    /** Retain a file-backed native snapshot until the exact tool check settles. */
    captureProtectionContext?(): Promise<{ value: unknown; release(): void }>;
    /** The runtime reviews each tool call itself before Buzz dispatches it. */
    nativeToolGate?: boolean;
    /** False when this client's `read` returns bytes from somewhere other than
     * this desktop. Default true preserves existing local-reader behaviour.
     * When false, publish drops managedAttachments hints before forwarding so
     * a remote source cannot trigger local managed cleanup. Remote sends still
     * publish normally; this option does not add remote deletion authority. */
    localAttachments?: boolean;
    /** Set only by the native runtime for an active tool request. */
    nativeCall?: () => void;
    /** The calling session's context size, as `BuzzClient.contextTokens`. */
    contextTokens?: () => number | undefined;
    /** The session that made the tool call, for unaddressed Attention edits. */
    attentionSession?: string | undefined;
  }>,
): BuzzClient {
  const check = () => {
    options.signal?.throwIfAborted();
    options.check?.();
  };
  const publish = (
    event: Template,
    publishOptions?: PublishOptions,
    checkPublish: () => void = check,
  ) => {
    checkPublish();
    // A remote source cannot trigger local managed cleanup.
    const forwarded =
      options.localAttachments === false ? undefined : publishOptions;
    return forwarded
      ? agent.publish(event, checkPublish, forwarded)
      : agent.publish(event, checkPublish);
  };
  const tabs = () => {
    check();
    const found = agent.tabs();
    if (!found) throw new Error("Your community is not connected.");
    return found;
  };
  const bestie = () => {
    check();
    const found = agent.bestie?.();
    if (!found) throw new Error("Your community is not connected.");
    return found;
  };
  const handoff = agent.handoff;
  const threadsApart = agent.threadsApart;
  const routedSubthread = agent.isRoutedSubthread ?? agent.isTaskThread;
  const quietOwnerMentions = agent.quietOwnerMentions;
  const plugins = agent.plugins;
  const { settings, workspaces } = agent;
  const signal = options.callSignal ?? options.signal;
  const readArtifactSummaries = agent.artifactSummaries;
  const client: BuzzClient = {
    ...(signal ? { signal } : {}),
    ...(options.contextTokens ? { contextTokens: options.contextTokens } : {}),
    ...(agent.settle
      ? {
          settle: async () => {
            await agent.settle?.(signal ?? new AbortController().signal);
          },
        }
      : {}),
    ...(agent.protection
      ? {
          protect: async (
            action: import("../features/agent-protection/service").ProtectionAction,
          ) => {
            check();
            let release = () => {};
            try {
              if (
                action.kind === "tool" &&
                agent.protection?.phases?.tool !== false
              ) {
                if (
                  !options.protectionContext &&
                  !options.captureProtectionContext
                )
                  throw new Error(
                    "The protected tool has no native conversation context",
                  );
                const context = options.captureProtectionContext
                  ? await options.captureProtectionContext()
                  : {
                      value: await options.protectionContext?.(),
                      release: () => {},
                    };
                release = context.release;
                action = {
                  ...action,
                  content: {
                    ...(action.content as object),
                    conversation: context.value,
                  },
                };
              }
              await agent.protection?.check(
                action,
                options.signal ?? new AbortController().signal,
              );
              check();
            } finally {
              release();
            }
          },
          ...(options.nativeToolGate ? { nativeToolGate: true as const } : {}),
        }
      : {}),
    ...(workspaces && {
      workspaces: {
        list: async () => {
          check();
          const result = await workspaces.list(options.signal);
          check();
          return result;
        },
        conversations: async (workspace: string, includeArchived: boolean) => {
          check();
          const result = await workspaces.conversations(
            workspace,
            includeArchived,
            signal,
          );
          check();
          return result;
        },
        locate: async (channel: string) => {
          check();
          const result = await workspaces.locate(channel, signal);
          check();
          return result;
        },
        defaults: async (workspace: string, chat: WorkspaceChat) => {
          check();
          const result = await workspaces.defaults(
            workspace,
            chat,
            options.signal,
          );
          check();
          return result;
        },
        prepare: async (
          workspace: string,
          audience: WorkspaceAudience,
          channelId: string,
        ) => {
          check();
          const file = await workspaces.prepare(
            workspace,
            audience,
            channelId,
            options.signal,
          );
          check();
          return async (id: string) => {
            check();
            const result = await file(id);
            check();
            return result;
          };
        },
        move: async (id: string, workspace?: string) => {
          check();
          const result = await workspaces.move(id, workspace, options.signal);
          check();
          return result;
        },
        create: async (name: string) => {
          check();
          const result = await workspaces.create(name, options.signal);
          check();
          return result;
        },
        rename: async (workspace: string, name: string) => {
          check();
          await workspaces.rename(workspace, name, options.signal);
          check();
        },
        remove: async (workspace: string) => {
          check();
          await workspaces.remove(workspace, options.signal);
          check();
        },
        order: async (keys?: readonly string[]) => {
          check();
          const result = await workspaces.order(keys, options.signal);
          check();
          return result;
        },
      },
    }),
    pubkey: agent.pubkey,
    key: agent.key,
    owner: agent.owner,
    ...(() => {
      try {
        return { communityOrigin: relayOrigin(agent.relay) };
      } catch {
        return {};
      }
    })(),
    relayAuthor: options.relayAuthor,
    verifiedProfileAuthority:
      options.verifiedProfileAuthority ??
      (() => agent.verifiedProfileAuthority?.()),
    // Absent when the host can't learn the relay's key.
    ...(options.signingAuthority !== undefined
      ? { signingAuthority: options.signingAuthority }
      : {}),
    ...(options.searchFrom !== undefined
      ? { searchFrom: options.searchFrom }
      : {}),
    attention: agent.attention && {
      enabled: () => {
        check();
        return agent.attention.enabled();
      },
      classifier: () => {
        check();
        return agent.attention.classifier();
      },
      interests: (search) => {
        check();
        return agent.attention.interests(search);
      },
      watches: (filter) => {
        check();
        return agent.attention.watches(filter);
      },
      ...(agent.attention.recentActivity && {
        recentActivity: () => {
          check();
          return agent.attention.recentActivity?.() ?? [];
        },
      }),
      wakes: (filter) => {
        check();
        return agent.attention.wakes(filter);
      },
      cancelWake: (id, interest) => {
        check();
        return agent.attention.cancelWake(id, interest);
      },
      show: async (slug, interest) => {
        check();
        const result = await agent.attention.show(slug, interest);
        check();
        return result;
      },
      write: async (slug, value, write) => {
        check();
        const { attentionSession } = options;
        const removal = write.removal;
        const result = await agent.attention.write(
          slug,
          value,
          value === null &&
            attentionSession &&
            !removal?.channel &&
            !removal?.session
            ? {
                ...write,
                removal: {
                  ...removal,
                  session: attentionSession.slice(0, 256),
                },
              }
            : write,
          check,
        );
        check();
        return result;
      },
      ...(agent.attention.spend && {
        spend: async () => {
          check();
          const result = await (
            agent.attention.spend as NonNullable<AgentAttention["spend"]>
          )();
          check();
          return result;
        },
      }),
    },
    ...(readArtifactSummaries
      ? {
          artifactSummaries: async (filter, signal, priority) => {
            check();
            const summaries = await readArtifactSummaries(
              filter,
              signal,
              priority,
            );
            check();
            return summaries;
          },
        }
      : {}),
    query: async (filters) => {
      check();
      const events = await agent.query(filters);
      check();
      return events;
    },
    effectiveEdit: async (id, channel) => {
      check();
      const event = await agent.effectiveEdit(id, channel);
      check();
      return event;
    },
    searchProfiles: (query, limit) => {
      check();
      return agent.searchProfiles(query, limit);
    },
    publish: (event, publishOptions) => publish(event, publishOptions),
    publishChecked: async (event, isCurrent, publishOptions) =>
      publish(event, publishOptions, () => {
        check();
        const current = isCurrent();
        if (current !== true) {
          // Observe accidental async failures without accepting an async approval.
          void Promise.resolve(current).catch(() => undefined);
          throw new Error("Publication is no longer current");
        }
        check();
      }),
    upload: async (data, mime) => {
      check();
      // An image loses its metadata as the composer's attachments do.
      if (imageType(data)) {
        const image = await prepareAttachment(
          new File([new Uint8Array(data)], "file", { type: mime }),
          options.signal ?? new AbortController().signal,
        );
        data = new Uint8Array(await image.arrayBuffer());
        mime = image.type;
        check();
      }
      return agent.upload(toBase64(data), mime);
    },
    uploadPicture: async (data, mime) => {
      check();
      const file = new File([new Uint8Array(data)], "picture", { type: mime });
      const picture = await prepareAttachment(
        file,
        options.signal ?? new AbortController().signal,
        true,
      );
      // It returns a file it doesn't recognize as an image unprepared.
      if (picture === file)
        throw new Error("picture must be a PNG, JPEG, GIF or WebP image");
      check();
      const upload = await agent.upload(
        toBase64(new Uint8Array(await picture.arrayBuffer())),
        picture.type,
      );
      // A turn stopped during the upload proposes nothing.
      check();
      return upload;
    },
    media: (url) => {
      check();
      return agent.media(url);
    },
    gitAuth: (owner, repo) => {
      check();
      return agent.gitAuth(owner, repo);
    },
    read: async (path) => {
      check();
      agent.protection?.assertAvailable();
      const bytes = await options.read(path);
      check();
      agent.protection?.assertAvailable();
      return bytes;
    },
    memories: async (slug, strong) => {
      check();
      const result = await options.memories(slug, strong);
      check();
      return result;
    },
    remember: async (slug, body, after) => {
      check();
      await agent.remember(slug, body, after);
      check();
      options.remembered?.();
    },
    agentTypes: async () => {
      check();
      if (!agent.agentTypes)
        throw new Error("Agent creation is unavailable on this host");
      return agent.agentTypes();
    },
    createAgent: async (input) => {
      check();
      if (!agent.createAgent)
        throw new Error("Agent creation is unavailable on this host");
      return agent.createAgent(input);
    },
    updateAgent: async (input) => {
      check();
      if (!agent.updateAgent)
        throw new Error("Agent changes are unavailable on this host");
      return agent.updateAgent(input);
    },
    readAgents: async (target) => {
      check();
      if (!agent.readAgents)
        throw new Error("Agent reads are unavailable on this host");
      return agent.readAgents(target);
    },
    readTeams: async (target) => {
      check();
      if (!agent.readTeams)
        throw new Error("Team reads are unavailable on this host");
      return agent.readTeams(target);
    },
    updateTeam: async (input) => {
      check();
      if (!agent.updateTeam)
        throw new Error("Team changes are unavailable on this host");
      return agent.updateTeam(input);
    },
    ...(plugins && {
      plugins: {
        list: () => {
          check();
          return plugins.list();
        },
        discover: (repository, reference) => {
          check();
          return plugins.discover(repository, reference);
        },
        disable: (id) => {
          check();
          return plugins.disable(id);
        },
        request: (input) => {
          check();
          return plugins.request(input);
        },
        status: (requestId) => {
          check();
          return plugins.status(requestId);
        },
      },
    }),
    ...(handoff
      ? {
          handoff: (wake: AgentHandoff) => {
            check();
            handoff(wake);
          },
        }
      : {}),
    ...(threadsApart
      ? {
          threadsApart: (channel: string) => {
            check();
            return threadsApart(channel);
          },
        }
      : {}),
    ...(routedSubthread
      ? (() => {
          const isRoutedSubthread = (channel: string, root: string) => {
            check();
            return routedSubthread(channel, root);
          };
          return { isRoutedSubthread, isTaskThread: isRoutedSubthread };
        })()
      : {}),
    ...(quietOwnerMentions
      ? {
          quietOwnerMentions: (channel: string, root?: string) => {
            check();
            return quietOwnerMentions(channel, root);
          },
        }
      : {}),
    templates: async () => {
      check();
      return agent.templates();
    },
    tabs: {
      list: (channel) => tabs().list(channel),
      open: (channel, root) => tabs().open(channel, root),
      close: (channel, root) => tabs().close(channel, root),
      rename: (channel, root, name) => tabs().rename(channel, root, name),
    },
    ...(settings
      ? {
          settings: {
            list: () => {
              check();
              return settings.list();
            },
            get: (key) => {
              check();
              return settings.get(key);
            },
            // Synchronous, so the check holds until the write is read back.
            set: (key, value) => {
              check();
              return settings.set(key, value);
            },
          },
        }
      : {}),
    ...(agent.bestie && {
      bestie: {
        read: () => bestie().read(),
        set: (pubkey: string) => bestie().set(pubkey, check),
        clear: () => bestie().clear(),
      },
    }),
  };
  if (options.nativeCall && options.callSignal) {
    nativeToolClient(client, {
      signal: options.callSignal,
      check: () => {
        check();
        options.nativeCall?.();
        agent.attention.enabled();
      },
    });
  }
  return client;
}

/** Reads a file with the plugin's declared `read` process (`base64 -i`),
 * which passes binary files through intact, or another that prints base64
 * given the path and `args`. */
export async function readFile(
  spawn: Spawn,
  cwd: string,
  path: string,
  signal?: AbortSignal,
  protection?: ProcessProtection,
  process = protection ? "read-protected" : "read",
  args: string[] = [],
) {
  // `-` would wait on stdin.
  if (path.trim() === "-" || !path.trim())
    throw new Error(`Cannot read ${path}`);
  let output = "";
  let error = "";
  let large = false;
  let child: Awaited<ReturnType<Spawn>> | undefined;
  child = await spawn(process, {
    args: [path, ...args],
    cwd,
    ...(protection ? { protection: structuredClone(protection) } : {}),
    onStdout: (data) => {
      output += data;
      if (output.length > (READ_LIMIT / 3) * 4 + 1024 && !large) {
        large = true;
        void child?.kill();
      }
    },
    onStderr: (data) => {
      error += data;
    },
  });
  const abort = () => void child?.kill();
  signal?.addEventListener("abort", abort, { once: true });
  if (large || signal?.aborted) abort();
  const timer = setTimeout(() => void child?.kill(), READ_TIMEOUT_MS);
  let code: number | null;
  try {
    code = await child.exited;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  signal?.throwIfAborted();
  if (large) throw new Error(`${path} is larger than 50 MB`);
  if (code !== 0) throw new Error(error.trim() || `Could not read ${path}`);
  return fromBase64(output.replace(/\s/g, ""));
}

function toBase64(data: Uint8Array) {
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000)
    binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(binary);
}
function fromBase64(text: string) {
  const binary = atob(text);
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  return data;
}
