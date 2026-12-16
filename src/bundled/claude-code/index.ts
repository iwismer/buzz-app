import { nativeHookOutput } from "../hook-output";
import { CLAUDE_HOOK_EVENTS } from "./hooks";
import { repositoriesContext } from "../../features/communities/repositories";
// Claude agents: an agent type whose agents are Claude sessions on
// this computer. Each conversation the agent is in is one continuing session;
// Claude answers with the in-process Buzz tools.
import { isTauri } from "@tauri-apps/api/core";
import { type ComponentType, createElement } from "react";
import { type AgentKey, pubkeyOf } from "../../features/agents/membership";
import { ownerReads, readyAgentReads } from "../../features/agents/reads";
import { withProviderWords } from "../../features/agents/failure-words";
import { PROTECTED_NEEDS, refusedByBuzz } from "./auth";
import {
  type ClaudeTurnRecovery,
  classifyClaudeTurnError,
  formatClaudeTurnError,
} from "./turn-errors";
import type { PluginModule } from "../../plugins/api";
import { ClaudeLogoIcon } from "../../shared/design-system/icons";
import { claudeRun, TYPE_ID } from "./run";
import {
  followRecommended,
  onAutomatic,
  recommendedRun,
} from "../../features/agents/recommended";
import type { AgentHandle } from "../../features/agents/service";
import { ClaudeDefaults } from "./defaults";
import { HARNESS } from "./attribution";
import { routeFor, upstreamFor } from "../../features/agents/gateway/route";
import { ClaudeRuntime, type Config, config, DEFAULT_CONFIG } from "./runtime";
import { ClaudeSetup } from "./setup";
import { claudeNative, type NativeHost, withClaude } from "./native";
import { bundledFileWrites, type Host } from "../../features/host/service";
import { createTabs } from "./tabs";
import { targetKey } from "../../features/navigation/targets";
import { activeRoute, routeLabel } from "../../features/agents/model-routes";
import type { ClaudeConnection } from "./ClaudeSettings";
import { readUsage } from "./usage";
import { usageCache } from "../../features/agents/session-usage";
import { usageOn } from "../../features/agents/standalone-sessions";
import {
  claudeConfigRead,
  claudeSnapshot,
  claudeUserConfig,
} from "./inherited";

export { TYPE_ID };
/** How often Buzz's copy of Claude looks for a new release. */
const UPDATE_MS = 6 * 60 * 60_000;

/** The host commands Claude's steps run on, when this host has them all. */
function nativeHost(host: Host): NativeHost | undefined {
  const {
    managed,
    platform,
    privateFolder,
    envPresent,
    readFile,
    readFilePage,
    stat,
    listFiles,
    resolveDirectory,
  } = host;
  if (
    !managed ||
    !platform ||
    !privateFolder ||
    !envPresent ||
    !readFile ||
    !readFilePage ||
    !stat ||
    !listFiles ||
    !resolveDirectory
  )
    return undefined;
  const bind = <F extends (...args: never[]) => unknown>(f: F) =>
    f.bind(host) as F;
  return {
    managed,
    platform: bind(platform),
    privateFolder: bind(privateFolder),
    envPresent: bind(envPresent),
    readFile: bind(readFile),
    readFilePage: bind(readFilePage),
    stat: bind(stat),
    listFiles: bind(listFiles),
    resolveDirectory: bind(resolveDirectory),
  };
}

export const inject = [
  "agents",
  "host",
  "agentProtection",
  "navigation",
  "settingsCards",
];
export const apply: PluginModule["apply"] = (ctx) => {
  // Only the desktop app can start `claude`; no unusable type elsewhere.
  if (!isTauri() || !/Mac|Linux|Win/i.test(navigator.platform)) return;
  const { agents, host } = ctx;
  const typeKey = `${ctx.pluginOwner?.id ?? "buzz.claude-code"}/${TYPE_ID}`;
  const files = host.readFile?.bind(host);
  // Claude Code's own config, read where `CLAUDE_CONFIG_DIR` puts it.
  const readFile =
    files &&
    claudeConfigRead(
      files,
      async () =>
        (await host.envFolder?.("claude", "CLAUDE_CONFIG_DIR")) ?? null,
    );
  const calls = nativeHost(host);
  // Built once: history read through it is kept for it, shared by Activity
  // and Usage.
  const native = calls && claudeNative(calls);
  const spawn = host.spawn && calls && withClaude(host.spawn.bind(host), calls);
  const setup = new ClaudeSetup(spawn, (input) => host.request(input), native);
  // Older replacement auth implementations need not provide key management.
  const { Settings } = setup.auth as {
    Settings?: ComponentType<{
      setup: ClaudeSetup;
      active(): boolean;
      connection?: ClaudeConnection | undefined;
    }>;
  };
  if (Settings)
    ctx.settingsCards.register({
      id: "credentials",
      title: "Claude",
      icon: ClaudeLogoIcon,
      group: "Plugins",
      component: ({ active, navigation }) => {
        let connection: ClaudeConnection | undefined;
        if (navigation?.target.kind === "settings") {
          const { route, ...parent } = navigation.target;
          const target = {
            ...parent,
            route: { version: 1, params: "connect" },
          } as const;
          connection = {
            open: route?.version === 1 && route.params === "connect",
            onOpenChange(open) {
              if (!active()) return;
              if (open) {
                if (!navigation.signal.aborted)
                  void ctx.navigation.open(target);
              } else {
                ctx.navigation.dismiss(
                  (candidate) => targetKey(candidate) === targetKey(target),
                  parent,
                );
              }
            },
          };
        }
        return createElement(Settings, { setup, active, connection });
      },
    });
  ctx.agentProtection.registerModels({
    label: "Claude",
    // Only what a review can run: it needs the saved key, never a sign-in
    // or a device-list key.
    models: async () =>
      !(await setup.auth.has())
        ? []
        : (await setup.catalog()).map((model) => ({
            id: model.value,
            label: model.displayName ?? model.value,
          })),
    complete: (model, prompt, signal) => setup.review(model, prompt, signal),
  });
  // A candidate needs Claude signed in and its model and level listed.
  const recommended = recommendedRun(TYPE_ID, (candidate) =>
    setup.offers(candidate),
  );
  const providerDefaults = new ClaudeDefaults(agents.storage, recommended);
  /** What an agent on Recommended runs on, found before its first run. */
  const follow = (agent: AgentHandle | undefined) =>
    providerDefaults.follow(
      agents.snapshot().running.find((item) => item.key === agent?.key)?.config,
    );
  const writes = bundledFileWrites(host);
  // No turn starts without credentials.
  const runtime = new ClaudeRuntime(
    {
      ...(spawn ? { spawn: setup.auth.authorize(spawn, true) } : {}),
      ...(native ? { native } : {}),
      ...(readFile ? { readFile } : {}),
      ...(host.resolveDirectory
        ? { resolveDirectory: host.resolveDirectory.bind(host) }
        : {}),
      ...(host.privateFolder && writes
        ? {
            privateFolder: host.privateFolder.bind(host),
            writeFile: writes.writeFile,
            removeFile: writes.removeFile,
            ...(host.listEntries
              ? { listEntries: host.listEntries.bind(host) }
              : {}),
          }
        : {}),
    },
    (key) =>
      agents.conversationReads?.(key) ??
      ownerReads(agents.relay(key), pubkeyOf(key)),
    (key, signal) => agents.core(key, signal),
    agents.storage,
    (raw, remote) => (remote ? config(raw) : providerDefaults.resolve(raw)),
    () => agents.tools(),
    repositoriesContext,
    async (agent, session, event, input) => {
      return ((await agents.dispatchHook(
        typeKey,
        event,
        input,
        { agent, session },
        {
          accepts: (output) =>
            !!output &&
            typeof output === "object" &&
            Object.keys(output).length > 0,
          milliseconds: 25000,
          compose: nativeHookOutput,
        },
      )) ?? {}) as Record<string, unknown>;
    },
    (key, session) => agents.execution(key, session),
    (key) => agents.inspectExecution(key),
    (key) => !!agents.executionBinding(key),
    undefined,
    undefined,
    (agent, signal, channelId) =>
      readyAgentReads(
        agents.relay(agent.key),
        agent,
        signal,
        channelId,
        undefined,
        () => agents.conversationReads?.(agent.key),
      ),
    // A session control's route, as the runner decides a turn's.
    (key) => {
      const route = routeFor(key);
      return route.kind === "eligible" &&
        route.harnesses.includes(HARNESS) &&
        upstreamFor(HARNESS)
        ? route
        : undefined;
    },
  );
  runtime.usageOn = usageOn(ctx.settingsCards);
  /** A Claude agent is running, so Buzz's copy is needed; unknown until the
   * agents have loaded. */
  let needed: boolean | undefined;
  const sync = () => {
    const snapshot = agents.snapshot();
    // Agents that stop running, the app signing out included, stop their
    // processes; switching communities does not.
    if (snapshot.status === "loading") return;
    const running = snapshot.running.filter((agent) => agent.type === typeKey);
    runtime.sync(running);
    // Once loaded, and when the first Claude agent runs, the copy is brought
    // up to date; that is also when a first copy is downloaded.
    const was = needed;
    needed = running.some((agent) => !agents.executionBinding(agent.key));
    if (was === undefined || (needed && !was)) void setup.update(needed);
  };
  // One spare session waits for whichever running agent needs it next.
  if (spawn) {
    const unsubscribe = agents.subscribe(sync);
    const unsubscribeDefaults = providerDefaults.subscribe(sync);
    const unsubscribeAuth = setup.onCredentials(() => runtime.restart());
    sync();
    const timer = setInterval(
      () => void setup.update(needed ?? false),
      UPDATE_MS,
    );
    ctx.effect(() => () => {
      clearInterval(timer);
      unsubscribe();
      unsubscribeDefaults();
      unsubscribeAuth();
      runtime.dispose();
      setup.dispose();
    });
  }

  const destination = Settings
    ? { section: `${ctx.pluginOwner?.id ?? "buzz.claude-code"}/credentials` }
    : { section: "agents", provider: typeKey };
  const settingsLink = `buzz://settings?${new URLSearchParams(destination)}`;
  const openSetup = () =>
    void ctx.navigation.open({ version: 1, kind: "settings", ...destination });
  // Failed turns' reports link to the same place, then quote Claude. Buzz's
  // own refusal to start Claude isn't Claude's words, and the link says it.
  // The plugin explains them itself, asking authentication only how its
  // credentials are recovered, and each time: the answer changes with setup.
  runtime.explain = (error) => {
    // A `ClaudeAuth` without `turnRecovery` that signs in interactively
    // (`signIn`) recovers by signing in again. Any other keeps its own
    // explanation (`explainTurn`): Buzz can't guess how its credentials are
    // recovered.
    const auth: {
      turnRecovery?: ClaudeTurnRecovery;
      signIn?: unknown;
      explainTurn(error: string, settings: string): string;
    } = setup.auth;
    const recovery =
      auth.turnRecovery ??
      (auth.signIn ? ({ mode: "interactive" } as const) : undefined);
    if (recovery)
      return formatClaudeTurnError(error, {
        settings: settingsLink,
        recovery,
        refusedByBuzz,
      });
    const explained = auth.explainTurn(error, settingsLink);
    return explained === error || refusedByBuzz(error)
      ? explained
      : withProviderWords(explained, "Claude", error);
  };
  // Whatever the setup, Claude's own words or Buzz's refusal to start it say
  // when it was signed out.
  runtime.signedOut = (error) =>
    refusedByBuzz(error) || classifyClaudeTurnError(error) !== "unknown";
  const {
    Create,
    CreateAction,
    CreateConfiguration,
    CreateModel,
    CreateThinking,
    DefaultControl,
    ProviderDialogBody,
    SettingsTab,
    ActivityTab,
  } = createTabs({
    setup,
    defaults: providerDefaults,
    runtime,
    openSetup,
    recommended,
  });
  agents.register<Config>({
    id: TYPE_ID,
    // Declares its harness to the gateway, which attributes its turns. Only
    // attributes: Claude keeps its own endpoint, so the route never holds
    // or fails a turn.
    gateway: { harness: HARNESS, mode: "attribution" },
    execution: true,
    conversationFolders: true,
    conversationSections: true,
    conversationAddsAttention: true,
    agentEnv: true,
    notes: true,
    skillFolders: ["~/.claude/skills"],
    hooks: { events: CLAUDE_HOOK_EVENTS },
    retire: (pubkey) => runtime.retire(pubkey),
    protection: true,
    title: "Claude",
    icon: ClaudeLogoIcon,
    description:
      "Claude on this computer. Each thread it is mentioned in is one continuing session.",
    defaults: () => ({ config: DEFAULT_CONFIG }),
    settingsProposal: {
      compactAt: "unprotected",
      resolveRecommended: recommended.find,
    },
    readModelSettings: (saved, context) =>
      providerDefaults.readModelSettings(saved, context),
    Create,
    CreateAction,
    CreateConfiguration,
    CreateModel,
    createModelReportsReadiness: true,
    CreateThinking,
    importShared: (source) =>
      source.runtime === "claude" &&
      (!source.provider || source.provider === "anthropic")
        ? { ...DEFAULT_CONFIG, model: source.model }
        : undefined,
    exportShared: (saved) => ({
      runtime: "claude",
      model: followRecommended(saved, config(saved), recommended.current())
        .model,
    }),
    recommends: (candidate) => setup.offers(candidate),
    // Protected agents never get the device list, so a new one that starts
    // protected waits for the person's own setup or a saved key.
    admitsCreation: {
      check: async () =>
        (await agents.startsProtected()) && !(await setup.auth.protectedReady())
          ? PROTECTED_NEEDS
          : undefined,
      subscribe: (listener) => {
        let last = setup.snapshot().protectedReady;
        return setup.subscribe(() => {
          const now = setup.snapshot().protectedReady;
          if (now === last) return;
          last = now;
          listener();
        });
      },
    },
    adopt: (carry, saved) => ({
      ...saved,
      instructions: carry.instructions ?? saved.instructions,
      scope: carry.sessionScope ?? saved.scope,
      workspace: carry.workspace ?? saved.workspace,
    }),
    carry: (saved) => {
      const { instructions, workspace, scope } = config(saved);
      return {
        ...(instructions.trim() && { instructions }),
        ...(workspace !== DEFAULT_CONFIG.workspace && { workspace }),
        ...(scope !== DEFAULT_CONFIG.scope && { sessionScope: scope }),
      };
    },
    describeMigration: (saved) => {
      const { model, effort } = config(saved);
      return [
        { id: "model", label: "Model", isOverride: Boolean(model.trim()) },
        { id: "thinking", label: "Thinking", isOverride: Boolean(effort) },
      ];
    },
    summary: (agent) => {
      const { model } = followRecommended(
        agent.config,
        config(agent.config),
        recommended.current(),
      );
      return (
        activeRoute(TYPE_ID, model, onAutomatic(agent.config, TYPE_ID))
          ?.label ??
        routeLabel(TYPE_ID, model) ??
        (model || "Claude")
      );
    },
    ...(native && {
      // Claude Code deletes transcripts after 30 days by default.
      usageDays: 30,
      usage: async (agent, { since, signal }) => {
        if (await agents.inspectExecution(agent.key))
          throw new Error("Usage is unavailable for remote Claude agents.");
        // Its workspace's sessions, and those of each conversation folder.
        const found = await Promise.all(
          runtime
            .sessionPlaces(agent.key, config(agent.config).workspace)
            .map(({ place, saved, standalone }) =>
              readUsage(
                { native, usage: usageCache(agent) },
                place,
                agent.key,
                saved,
                since,
                signal,
                standalone,
              ),
            ),
        );
        return (
          await runtime.withLauncherSessionIds(
            agent.key,
            await runtime.withWakes(agent.key, found.flat()),
          )
        ).sort((a, b) => b.lastAt - a.lastAt);
      },
    }),
    provider: {
      snapshot: setup.providerSnapshot,
      subscribe: setup.subscribe,
      check: () => setup.check(),
      /** Settings' row updates or signs in with one click. A missing copy
       * has no action: its row opens DialogBody, so the download note is
       * seen before the download starts. */
      get attentionAction() {
        const state = setup.snapshot();
        if (state.running) return undefined;
        return state.status?.state === "outdated"
          ? () => void setup.run("install")
          : state.status?.state === "signed-out" && setup.auth.signIn
            ? () => void setup.run("sign-in")
            : undefined;
      },
      DialogBody: ProviderDialogBody,
      DefaultControl,
    },
    sessions: {
      list: (key) => {
        const busy = new Map(
          runtime.sessions(key).map((view) => [view.key, view.busy]),
        );
        return runtime
          .conversations(key)
          .map(({ key, channelId, root, community, at }) => {
            const working = busy.get(key);
            return {
              channelId,
              ...(community ? { community } : {}),
              ...(root && { root }),
              at,
              ...(working !== undefined && {
                status: working ? "Working" : "Idle",
              }),
            };
          });
      },
      subscribe: (listener) => runtime.subscribe(listener),
    },
    tabs: [
      {
        id: "settings",
        title: "Settings",
        role: "settings",
        splitSettings: true,
        reconcilesConfig: true,
        component: SettingsTab,
      },
      {
        id: "activity",
        title: "Activity",
        role: "activity",
        component: ActivityTab,
      },
    ],
    // A mention during the first download waits for it, within its deadline.
    mcpServers: {
      transports: ["stdio", "http"],
      label: "Claude Code",
      inherited: async (agent) => {
        if (agent.protection) return { servers: [] };
        // One read of each file serves the list and the comparison.
        // Saved or not, the folder its processes start in.
        const { workspace } = config(agent.config);
        const user = readFile && claudeUserConfig(readFile);
        const listing = claudeSnapshot(
          readFile,
          workspace,
          host.resolveDirectory?.bind(host),
          user,
        );
        const [{ servers }, changed] = await Promise.all([
          listing,
          runtime.nativeMcpChanged(
            agent.key,
            user
              ? {
                  user,
                  folders: new Map([[workspace, listing]]),
                }
              : undefined,
          ),
        ]);
        return { servers, changed };
      },
    },
    // Turns that failed signed out are offered once Claude can sign in
    // again: a sign-in in Buzz finished, a key was saved, or the person's
    // own setup has a new sign-in, as a fix in the Claude CLI makes. That is
    // asked when Buzz is focused again, as a fix made elsewhere returns there.
    // Only agents that run here: a target signs in on its own.
    credentialsRenewed: (listener) => {
      const renew = () =>
        listener((key: AgentKey) => !agents.executionBinding(key));
      // Builds may replace authentication without these: then only a
      // sign-in in Buzz renews.
      const auth: Pick<typeof setup.auth, "subscribe"> & {
        login?(): Promise<string | undefined>;
        onSaved?(listener: () => void): () => void;
      } = setup.auth;
      const offSignedIn = setup.onSignedIn(renew);
      const offSaved = auth.onSaved?.call(auth, renew) ?? (() => {});
      const { login } = auth;
      if (!login)
        return () => {
          offSignedIn();
          offSaved();
        };
      // The sign-in Claude last told; null until it answers, whose first
      // answer is no news. One it can't give keeps the last.
      const ask = () => login.call(auth).catch(() => null);
      let known = ask();
      const poll = () => {
        known = Promise.all([known, ask()]).then(([was, now]) => {
          if (now === null) return was;
          if (was !== null && now !== undefined && now !== was) renew();
          return now;
        });
      };
      globalThis.addEventListener?.("focus", poll);
      return () => {
        offSignedIn();
        offSaved();
        globalThis.removeEventListener?.("focus", poll);
      };
    },
    ...claudeRun(runtime, async (signal, agent) => {
      // A remote target runs Recommended on its own default.
      if (agent && (await agents.inspectExecution(agent.key))) return;
      await (agent?.protection
        ? setup.protectedInstalled(signal, () => runtime.room())
        : setup.installed(signal));
      await follow(agent);
    }),
  });
};
