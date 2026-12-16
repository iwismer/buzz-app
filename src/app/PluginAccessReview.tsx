import { type Ref, useContext, useSyncExternalStore } from "react";
import { AgentsContext } from "../features/agents/react";
import type { RegisteredAgentType } from "../features/agents/service";

import { pluginSection } from "../features/agent-harness/sections";
import type { PluginManifest } from "../plugins/api";
import { Accordion } from "../shared/design-system/ui/Accordion";
import { Button } from "../shared/design-system/ui/Button";
import {
  BrainIcon,
  GlobeIcon,
  FolderOpenIcon,
  LockIcon,
  GearIcon,
  PlugIcon,
  TerminalWindowIcon,
  MonitorIcon,
} from "../shared/design-system/icons/index";
import styles from "./PluginImport.module.css";
import { type SecretSlot, slotPolicy } from "../features/host/secrets";

type DeclaredProcess = NonNullable<
  NonNullable<PluginManifest["host"]>["processes"]
>[number];

function processSignature(
  process: DeclaredProcess,
  networkOrigins: readonly string[],
  agentEnv = Boolean(process.agentEnv),
) {
  return `Process ${process.id}: ${JSON.stringify([process.program, ...(process.args ?? [])])}${process.bundled ? " (bundled with Buzz)" : ""}${process.chosen ? " (any program the plugin names)" : ""}${agentEnv ? " · agentEnv" : ""} · artifact: ${JSON.stringify(process.artifact ?? null)} · managed: ${JSON.stringify(process.managed ? { ...process.managed, origins: networkOrigins } : null)} and any further arguments · stdin, full user access`;
}

/** Whether a previously reviewed process already granted everything this one
 * asks for: identical except that this one drops `agentEnv`. */
function processCovered(
  process: DeclaredProcess,
  networkOrigins: readonly string[],
  granted: ReadonlySet<string>,
) {
  return (
    !process.agentEnv &&
    granted.has(processSignature(process, networkOrigins, true))
  );
}

/** Whether a previously reviewed slot already allowed every request this one
 * allows. An empty method or path list allows them all. */
function slotCovered(slot: SecretSlot, previous: readonly SecretSlot[]) {
  const next = slotPolicy(slot);
  const before = previous.find((item) => item.id === slot.id);
  if (!before) return false;
  const old = slotPolicy(before);
  const anyPath =
    old.pathPrefixes.length === 0 || old.pathPrefixes.includes("/");
  return (
    next.header === old.header &&
    next.scheme === old.scheme &&
    next.origins.every((origin) => old.origins.includes(origin)) &&
    next.requestHeaders.every((name) => old.requestHeaders.includes(name)) &&
    (old.methods.length === 0 ||
      (next.methods.length > 0 &&
        next.methods.every((method) => old.methods.includes(method)))) &&
    (anyPath ||
      (next.pathPrefixes.length > 0 &&
        next.pathPrefixes.every((prefix) =>
          old.pathPrefixes.some((granted) => prefix.startsWith(granted)),
        )))
  );
}

function CodeList({ items }: { items: readonly string[] }) {
  return (
    <ul className="m-0 list-disc pl-6">
      {items.map((item) => (
        <li key={item}>
          <code className={styles.sourcePath}>{item}</code>
        </li>
      ))}
    </ul>
  );
}

const noSubscribe = () => () => {};
const noTypes = () => EMPTY_TYPES;
const EMPTY_TYPES: readonly RegisteredAgentType[] = [];

function ProgramDetails({
  program,
  args,
}: {
  program: string;
  args: readonly string[];
}) {
  return (
    <>
      <p className="mb-2 mt-1">
        Program: <code className={styles.sourcePath}>{program}</code>
      </p>
      <p className="mb-1 mt-0">Arguments{args.length ? ":" : ": none"}</p>
      {args.length > 0 && (
        <ol className="m-0 list-decimal space-y-2 pl-6">
          {args.map((argument, index) => (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: Argument position is its identity; repeated values are valid.
              key={index}
              aria-label={`Argument ${index + 1}`}
            >
              <pre className="m-0 whitespace-pre-wrap break-words">
                <code className={styles.sourcePath}>{argument}</code>
              </pre>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

type CommandArtifact = NonNullable<
  NonNullable<
    NonNullable<PluginManifest["host"]>["commands"]
  >[number]["artifact"]
>;

function ExecutableArtifactDetails({
  artifact,
}: {
  artifact: CommandArtifact;
}) {
  return (
    <div className="mt-2 break-all">
      <p className="m-0">
        Executable artifact: <code>{artifact.path}</code>
      </p>
      <p className="m-0">
        SHA-256: <code>{artifact.sha256}</code>
      </p>
      {artifact.siblings?.map((sibling) => (
        <p className="m-0" key={sibling.name}>
          Sibling <code>{sibling.name}</code>: <code>{sibling.sha256}</code>
        </p>
      ))}
    </div>
  );
}

function hostDeclarations(
  manifest: PluginManifest,
  types: readonly RegisteredAgentType[],
) {
  return [
    ...(manifest.host?.agentExecution ?? []).map((harness) => ({
      key: `agentExecution:${harness}`,
      signature: `Agent execution: ${harness}`,
      title: "Agent execution:",
      label: `Run ${types.find((type) => type.key === harness)?.title ?? harness} on another host`,
      hint: "Can run native agent code and read files on that host. Buzz keeps the agent's identity.",
      icon: PlugIcon,
      details: <code className={styles.sourcePath}>{harness}</code>,
    })),
    ...(manifest.host?.agentHooks ?? []).map((harness) => ({
      key: `agentHooks:${harness}`,
      signature: `Agent hooks: ${harness}`,
      title: "Agent hooks:",
      label: `Observe and influence ${types.find((type) => type.key === harness)?.title ?? harness}`,
      hint: "Can read hook events and change or block agent actions.",
      icon: PlugIcon,
      details: <code className={styles.sourcePath}>{harness}</code>,
    })),
    ...(manifest.host?.agentPromptSections ?? []).map((id) => {
      const section = pluginSection(id);
      const title = section?.title ?? id;
      return {
        key: `agentPromptSections:${id}`,
        signature: `Agent instructions: ${id}`,
        title: "Agent instructions:",
        name: `Agent instructions ${title}`,
        label: `Replace the ${title} instructions for agents`,
        hint: "Can replace this part of the base instructions in chats it manages.",
        icon: PlugIcon,
        details: (
          <p className="m-0">
            In a chat this plugin manages, agents get the plugin’s text for{" "}
            {title} in place of the text Buzz gives them.
            {section?.owner &&
              " Your own choice for this part in Settings → Agent setup still applies there."}{" "}
            When this plugin first manages a Codex chat that an earlier Buzz
            version started, that chat starts over once, without its earlier
            context; on another computer, it asks for a new session.
          </p>
        ),
      };
    }),
    ...(manifest.host?.commands ?? []).map((command) => ({
      key: `command:${command.id}`,
      signature: `Command ${command.id}: ${JSON.stringify([command.program, ...command.args])} · artifact: ${JSON.stringify(command.artifact ?? null)} · input: ${command.maxInputBytes === undefined ? "none" : `up to ${command.maxInputBytes} bytes`} · output: up to ${command.maxOutputBytes ?? 4096} bytes`,
      title: `Command ${command.id}:`,
      label: `Run ${command.program}`,
      hint: "Run a program on your computer.",
      icon: TerminalWindowIcon,
      details: (
        <>
          <ProgramDetails program={command.program} args={command.args} />
          {command.artifact ? (
            <ExecutableArtifactDetails artifact={command.artifact} />
          ) : (
            <p className="mb-0 mt-2">
              Buzz resolves the program without an executable hash pin.
            </p>
          )}
          <p className="mb-0 mt-2">
            Input:{" "}
            {command.maxInputBytes === undefined
              ? "none"
              : `up to ${command.maxInputBytes} bytes`}
          </p>
          <p className="m-0">
            Output: up to {command.maxOutputBytes ?? 4096} bytes
          </p>
        </>
      ),
    })),
    ...(manifest.host?.networkOrigins ?? []).map((origin) => ({
      key: `origin:${origin}`,
      signature: `HTTPS origin: ${origin}`,
      title: "HTTPS origin:",
      name: `HTTPS origin ${origin}`,
      label: `Connect to ${origin}`,
      hint: "Buzz can make HTTPS requests to this address for the plugin.",
      icon: GlobeIcon,
      details: <code className={styles.sourcePath}>{origin}</code>,
    })),
    ...(manifest.host?.secrets ?? []).map((slot) => {
      const policy = slotPolicy(slot);
      return {
        key: `secret:${slot.id}`,
        signature: `Saved credential ${slot.id}: ${JSON.stringify(policy)}`,
        title: `Saved credential ${slot.id}:`,
        name: `Saved credential ${slot.id}`,
        label: `Use a saved credential for ${slot.label}`,
        icon: LockIcon,
        details: (
          <>
            <p className="m-0">
              ID: <code className={styles.sourcePath}>{slot.id}</code>
            </p>
            <p className="mb-1 mt-2">Sent only to:</p>
            <CodeList items={policy.origins} />
            <p className="mb-1 mt-2">
              Methods{policy.methods.length ? ":" : ": any"}
            </p>
            {policy.methods.length > 0 && <CodeList items={policy.methods} />}
            <p className="mb-1 mt-2">
              Paths{policy.pathPrefixes.length ? " starting with:" : ": any"}
            </p>
            {policy.pathPrefixes.length > 0 && (
              <CodeList items={policy.pathPrefixes} />
            )}
            <p className="mb-0 mt-2">
              Header: <code className={styles.sourcePath}>{slot.header}</code>
            </p>
            <p className="m-0">
              Value:{" "}
              {slot.scheme ? (
                <code
                  className={styles.sourcePath}
                >{`${slot.scheme} <credential>`}</code>
              ) : (
                "the credential alone"
              )}
            </p>
            {policy.requestHeaders.length > 0 && (
              <>
                <p className="mb-1 mt-2">Headers the plugin may also set:</p>
                <CodeList items={policy.requestHeaders} />
              </>
            )}
          </>
        ),
      };
    }),
    ...(manifest.host?.publicImages
      ? [
          {
            key: "publicImages",
            signature:
              "Public images: any public HTTPS site · images returned only · no cookies",
            title: "Public images:",
            label: "Contact any public website for images",
            hint: "The plugin picks the address, so it can send what it knows to any site in that address. Only images come back, without your cookies.",
            icon: GlobeIcon,
            details: (
              <p className="m-0">
                Each request goes to port 443 on a public address and follows no
                redirect: the plugin sees where a redirect points and decides
                whether to ask again. Only PNG, JPEG, GIF, WebP and AVIF images
                are returned. The address check can't recognize internal sites
                that resolve to public addresses, such as those reached through
                a company VPN, so the plugin has to refuse those itself. Sites
                see your IP address.
              </p>
            ),
          },
        ]
      : []),
    ...(manifest.host?.publicPages
      ? [
          {
            key: "publicPages",
            signature:
              "Public pages: any public HTTPS site · title, description and image only · no cookies",
            title: "Public pages:",
            label: "Contact any public website for link previews",
            hint: "The plugin picks the address, so it can send what it knows to any site in that address. Only a page's title, description, site name, image and icon come back, without your cookies.",
            icon: GlobeIcon,
            details: (
              <p className="m-0">
                Each request goes to port 443 on a public address and follows no
                redirect: the plugin sees where a redirect points and decides
                whether to ask again. Buzz reads at most the page's head and
                returns only its preview fields, never the page itself. The
                address check can't recognize internal sites that resolve to
                public addresses, such as those reached through a company VPN,
                so the plugin has to refuse those itself. Sites see your IP
                address.
              </p>
            ),
          },
        ]
      : []),
    ...(manifest.host?.webhookGateway
      ? [
          {
            key: "webhookGateway",
            signature:
              "Webhook gateway: the gateway a community advertises · create, update, list and delete your webhooks · signed as you",
            title: "Webhook gateway:",
            label: "Create, list and delete your webhooks in a community",
            hint: "Buzz can create, update, list and delete your webhooks at the webhook gateway a community advertises, signed as you.",
            icon: GlobeIcon,
            details: (
              <p className="m-0">
                The plugin names one of your communities rather than an address,
                and Buzz checks that it is one. A plugin that gets around that
                check could name another relay. Buzz reads the relay's info for
                its webhook gateway, then creates, updates, lists and deletes
                your webhooks there, signing each request with your identity.
                Settings the plugin sends, including a provider's secret, go to
                the gateway.
              </p>
            ),
          },
        ]
      : []),
    ...(manifest.host?.deviceSettingWrites
      ? [
          {
            key: "deviceSettingWrites",
            signature: "Device settings: change Buzz's own preferences",
            title: "Buzz settings:",
            label: "Change Buzz settings on this device",
            hint: "Can change Buzz's appearance, clock, name and conversation preferences, as if you changed them in Settings.",
            icon: GearIcon,
            details: (
              <p className="m-0">
                These are the settings your agents can change for you. Every
                plugin can read them; this lets the plugin change them too.
              </p>
            ),
          },
        ]
      : []),
    ...(manifest.host?.agentInstructionReads
      ? [
          {
            key: "agentInstructionReads",
            signature:
              "Agent instructions: read what your local agents' turns carry",
            title: "Agent instructions:",
            label: "Read your agents' instructions and memory",
            hint: "Can read what your agents on this device get with each turn: their instructions and memory, team notes, a Solo chat's Canvas and other plugins' instructions.",
            icon: BrainIcon,
            details: (
              <p className="m-0">
                The plugin can show these to you, and could send them anywhere
                it can reach. This permission only lets it read them.
              </p>
            ),
          },
        ]
      : []),
    ...(manifest.host?.federatedIdentity?.operations ?? []).map(
      (operation) => ({
        key: `federated:${operation.method} ${operation.path}`,
        signature: `Federated authority ${manifest.host?.federatedIdentity?.authority}: ${operation.method} ${operation.path}`,
        title: `Federated authority ${manifest.host?.federatedIdentity?.authority}:`,
        label: `${operation.method} ${operation.path}`,
        hint: "Buzz can call this route with your community session for the plugin.",
        icon: GlobeIcon,
        details: <code className={styles.sourcePath}>{operation.path}</code>,
      }),
    ),
    ...(manifest.host?.processes ?? []).map((process) => ({
      key: `process:${process.id}`,
      signature: processSignature(process, manifest.host?.networkOrigins ?? []),
      title: `Process ${process.id}:`,
      label: process.chosen
        ? "Start any program the plugin names"
        : `Start ${process.program}`,
      hint: "Can start a background process with additional arguments, using your account’s full access.",
      icon: TerminalWindowIcon,
      details: (
        <>
          {process.chosen ? (
            <p className="mb-0 mt-1">
              Starts a program the plugin names, by name on PATH or by its path,
              with any arguments and standard input, using your account’s full
              access.
            </p>
          ) : (
            <ProgramDetails
              program={process.program}
              args={process.args ?? []}
            />
          )}
          {process.bundled && <p className="mb-0 mt-2">Bundled with Buzz.</p>}
          {process.artifact && (
            <ExecutableArtifactDetails artifact={process.artifact} />
          )}
          {process.managed && (
            <div className="mt-2 break-all">
              <p className="m-0">
                Copy Buzz installs per version:{" "}
                <code>
                  {process.managed.dir}/&lt;version&gt;/
                  {process.managed.entry ?? process.program}
                </code>
              </p>
              <p className="m-0">
                Downloaded only from:{" "}
                {manifest.host?.networkOrigins?.length
                  ? manifest.host.networkOrigins.map((origin, index) => (
                      <span key={origin}>
                        {index > 0 && ", "}
                        <code>{origin}</code>
                      </span>
                    ))
                  : "none"}
              </p>
              {!!process.managed.envFolders?.length && (
                <p className="m-0">
                  May read the folder these variables name:{" "}
                  <code>{process.managed.envFolders.join(", ")}</code>
                </p>
              )}
              {!!process.managed.envPresence?.length && (
                <p className="m-0">
                  May check whether these variables are set:{" "}
                  <code>{process.managed.envPresence.join(", ")}</code>
                </p>
              )}
            </div>
          )}
          {process.agentEnv && (
            <p className="mb-0 mt-2">
              May receive the device-wide agent environment variables and the
              environment variables saved for this plugin’s own local agents.
            </p>
          )}
          {!process.chosen && (
            <p className="mb-0 mt-2">
              Allows further arguments and standard input, with your account’s
              full access.
            </p>
          )}
        </>
      ),
    })),
    ...(manifest.host?.mcp
      ? [
          {
            key: "mcp",
            signature:
              "MCP servers: tools served to local agents over loopback HTTP",
            title: "MCP servers:",
            label: "Provide tools to local agents",
            hint: "Exposes plugin tools through Buzz’s local MCP server.",
            icon: PlugIcon,
            details: (
              <p className="m-0">
                Tools served to local agents over loopback HTTP.
              </p>
            ),
          },
        ]
      : []),
    ...(manifest.host?.managedFiles
      ? [
          {
            key: "managedFiles",
            signature:
              "Managed files: temporary private saves · no file reading",
            title: "Managed files:",
            label: "Save temporary plugin files",
            hint: "Save up to 16 MiB at a time in host-selected private storage, without file-reading access.",
            icon: FolderOpenIcon,
            details: (
              <p className="m-0">
                Shared storage is limited to 64 MiB and 16 files; any plugin can
                fill it. Files normally remain for 24 hours, survive plugin
                unload and app restart, and are removed on a later save after
                expiry. Explicit app-data erase or user deletion can remove them
                sooner. This does not grant file reading or arbitrary-path
                writes.
              </p>
            ),
          },
        ]
      : []),
    ...(manifest.host?.files
      ? [
          {
            key: "files",
            signature:
              "Files: read any file and resolve folders · full user access",
            title: "Files:",
            label: "Read your files",
            hint: "Can read any file your account can, and create folders it resolves.",
            icon: FolderOpenIcon,
            details: (
              <p className="m-0">
                Reads files and resolves folders with your account’s full
                access.
              </p>
            ),
          },
        ]
      : []),
    ...(manifest.host?.fileWrites
      ? [
          {
            key: "fileWrites",
            signature: `File writes: write, copy, link and remove any file · private folders: ${JSON.stringify(manifest.host.privateFolders ?? [])} · full user access`,
            title: "File writes:",
            label: "Change your files",
            hint: "Can write, copy, link and remove any file your account can, never through a link.",
            icon: FolderOpenIcon,
            details: (
              <>
                <p className="m-0">
                  Writes, copies, links and removes files with your account’s
                  full access. It never writes through a link.
                </p>
                {!!manifest.host.privateFolders?.length && (
                  <p className="m-0">
                    Fully manages, and may delete anything in, Buzz’s private
                    folders{" "}
                    <code>{manifest.host.privateFolders.join(", ")}</code>.
                  </p>
                )}
              </>
            ),
          },
        ]
      : []),
  ];
}

export function pluginAccessIncreases(
  manifest: PluginManifest,
  previous: PluginManifest,
) {
  const granted = new Set(
    hostDeclarations(previous, []).map((item) => item.signature),
  );
  const slots = previous.host?.secrets ?? [];
  const origins = manifest.host?.networkOrigins ?? [];
  // A narrowed slot or a process dropping `agentEnv` is a change to review,
  // not more access.
  const narrowed = new Set(
    (manifest.host?.secrets ?? [])
      .filter((slot) => slotCovered(slot, slots))
      .map((slot) => `secret:${slot.id}`),
  );
  const narrowedProcesses = new Set(
    (manifest.host?.processes ?? [])
      .filter((process) => processCovered(process, origins, granted))
      .map((process) => processSignature(process, origins)),
  );
  return hostDeclarations(manifest, []).some(
    (item) =>
      !granted.has(item.signature) &&
      !narrowed.has(item.key) &&
      !narrowedProcesses.has(item.signature),
  );
}

function ComputerAccessAccordion({ accordionKey }: { accordionKey: string }) {
  return (
    <Accordion
      animate
      key={accordionKey}
      items={[
        {
          value: "computer-access",
          title: (
            <span className="flex items-start gap-3 text-left text-body-sm">
              <MonitorIcon
                size={20}
                className="shrink-0 text-muted"
                aria-hidden="true"
              />
              <span>
                <span className="block font-medium">Computer access</span>
                <span className="block text-muted">
                  Can access files and run programs on your computer.
                </span>
              </span>
            </span>
          ),
          content: (
            <section
              aria-label="Plugin safety"
              className="max-w-prose pl-8 text-body"
            >
              <h4 className="mb-2 mt-0 text-label">Access beyond this list</h4>
              <p className="m-0">
                Plugins aren’t sandboxed. They can access your computer beyond
                these declarations, even when no additional capabilities are
                listed.
              </p>
              <p className="mb-0 mt-3 text-muted">
                These declarations describe what the plugin asks Buzz to do.
                They don’t limit what its code can do.
              </p>
            </section>
          ),
        },
      ]}
    />
  );
}

export function PluginBatchAccessReview({
  manifests,
}: {
  manifests: readonly PluginManifest[];
}) {
  return (
    <section aria-label="Computer access" className="text-body-sm">
      <ComputerAccessAccordion accordionKey="computer-batch" />
      <div className="mt-4 flex flex-col gap-4">
        {manifests.map((manifest) => (
          <section key={manifest.id} aria-label={manifest.name}>
            <h3 className="mb-2 mt-0 text-label">{manifest.name}</h3>
            <PluginAccessReview
              manifest={manifest}
              declarationsOnly
              declarationsLabel={`${manifest.name} declared scopes`}
            />
          </section>
        ))}
      </div>
    </section>
  );
}

export function PluginAccessReview({
  manifest,
  previousManifest,
  unchangedOnly = false,
  declarationsOnly = false,
  declarationsLabel,
  unchangedTrigger,
  onShowUnchanged,
}: {
  manifest: PluginManifest;
  previousManifest?: PluginManifest | undefined;
  unchangedOnly?: boolean;
  declarationsOnly?: boolean;
  declarationsLabel?: string;
  unchangedTrigger?: Ref<HTMLButtonElement>;
  onShowUnchanged?: () => void;
}) {
  const agents = useContext(AgentsContext);
  const types = useSyncExternalStore(
    agents?.subscribe ?? noSubscribe,
    agents?.types ?? noTypes,
    noTypes,
  );
  const updating = !!previousManifest;
  const declaredDetails = hostDeclarations(manifest, types);
  const previousDetails = previousManifest
    ? hostDeclarations(previousManifest, types)
    : [];
  const previousGrants = previousDetails.map((grant) => grant.signature);
  const removedDetails = previousDetails.filter(
    (grant) => !declaredDetails.some((next) => next.key === grant.key),
  );
  const addedDetails = declaredDetails.filter(
    (grant) => !previousDetails.some((previous) => previous.key === grant.key),
  );
  const changedDetails = declaredDetails.filter((grant) =>
    previousDetails.some(
      (previous) =>
        previous.key === grant.key && previous.signature !== grant.signature,
    ),
  );
  const unchangedDetails = declaredDetails.filter((grant) =>
    previousGrants.includes(grant.signature),
  );
  const hasAccessChanges =
    addedDetails.length + changedDetails.length + removedDetails.length > 0;
  function scopeItem(
    grant: ReturnType<typeof hostDeclarations>[number],
    removed = false,
    compare = updating,
  ) {
    const changed =
      compare &&
      !!previousManifest &&
      !removed &&
      !previousGrants.includes(grant.signature);
    const previous = changed
      ? previousDetails.find((item) => item.key === grant.key)
      : undefined;
    const changeLabel = changed ? (previous ? " (changed)" : " (added)") : "";
    const Icon = grant.icon;
    return {
      value: grant.signature,
      title: (
        <span className="flex items-start gap-3 text-left text-body-sm break-words">
          <Icon size={20} aria-hidden="true" className="shrink-0 text-muted" />
          <span className="min-w-0">
            <span className="block font-medium">
              {removed ? "Removed: " : ""}
              {grant.label}
              {changeLabel}
            </span>
            {"hint" in grant && (
              <span className="block text-muted">{grant.hint}</span>
            )}
          </span>
        </span>
      ),
      content: (
        <section
          aria-label={`${removed ? "Removed " : ""}${"name" in grant ? grant.name : grant.title.slice(0, -1)} details`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Scroll owner supports keyboard access to long command details.
          tabIndex={0}
          className={styles.technicalDetails}
        >
          <p className="m-0 font-medium">
            {grant.title}
            {changeLabel}
          </p>
          {previous && (
            <>
              <p className="mb-2 mt-3 text-label">Previously</p>
              {previous.details}
              <p className="mb-2 mt-3 text-label">After this update</p>
            </>
          )}
          {grant.details}
        </section>
      ),
    };
  }
  const allDeclarations = (
    <section aria-label={declarationsLabel ?? "Declared scopes"}>
      {(updating ? unchangedDetails : declaredDetails).length ? (
        <Accordion
          animate
          key={manifest.id}
          items={(updating ? unchangedDetails : declaredDetails).map((grant) =>
            scopeItem(grant, false, false),
          )}
        />
      ) : (
        <p className="m-0">No additional capabilities declared.</p>
      )}
    </section>
  );

  if (unchangedOnly || declarationsOnly) return allDeclarations;
  return (
    <section aria-label="Computer access" className="text-body-sm">
      {updating && (
        <section aria-label="Declared access changes" className="mb-4">
          <p className="mt-0 mb-2 text-label">
            {hasAccessChanges
              ? "Declared access changes"
              : "No declared access changes"}
          </p>
          {(
            [
              ["Added", addedDetails],
              ["Changed", changedDetails],
              ["Removed", removedDetails],
            ] as const
          ).map(
            ([label, grants]) =>
              grants.length > 0 && (
                <section
                  key={label}
                  aria-label={`${label} declarations`}
                  className="mt-3"
                >
                  <p className="mt-0 mb-2 text-label">{label}</p>
                  <Accordion
                    animate
                    key={`${manifest.id}-${label}`}
                    items={grants.map((grant) =>
                      scopeItem(grant, label === "Removed"),
                    )}
                  />
                </section>
              ),
          )}
        </section>
      )}
      {updating ? (
        <p className="mt-0 mb-4 text-body-sm text-muted" role="note">
          Plugins can access your computer beyond these declarations. Only
          update code you trust.
        </p>
      ) : (
        <ComputerAccessAccordion accordionKey={`computer-${manifest.id}`} />
      )}
      {updating
        ? unchangedDetails.length > 0 && (
            <Button
              ref={unchangedTrigger}
              variant="link"
              size="inline"
              onClick={onShowUnchanged}
            >
              View unchanged declarations
            </Button>
          )
        : allDeclarations}
    </section>
  );
}
