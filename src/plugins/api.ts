// FOUNDATION: Public plugin contract. Changes affect independently built plugins.
import type { Context, Inject } from "@deepseek-ai/cordis";
import type * as React from "react";

// Metadata is readable without executing the plugin.
export type PluginManifest = Readonly<{
  id: string;
  name: string;
  apiVersion: 1;
  /** Oldest Buzz release the plugin runs on, as `MAJOR.MINOR.PATCH`. An older
   * Buzz refuses to install the plugin or update to it. */
  minBuzzVersion?: string;
  description?: string;
  /** Support Git update notices. The user's saved choice overrides this default. */
  updates?: Readonly<{ defaultEnabled: boolean }>;
  /** Author-supplied browsing metadata. It never grants host capabilities. */
  discovery?: Readonly<{
    /** Stable category slug. Hosts may group unrecognized values under Other. */
    category?: string;
    /** Readable tags: 1–80 UTF-8 bytes each, no control characters, at most 16.
     * Duplicate comparison collapses whitespace and uses Unicode lowercase. */
    tags?: readonly string[];
  }>;
  host?: Readonly<{
    /** Observe and influence native hook events for these agent type keys. */
    agentHooks?: readonly string[];
    /** Offer execution targets for these native agent type keys. */
    agentExecution?: readonly string[];
    /** Replace these sections of an agent's base instructions, by section
     * ID, in the conversations the plugin manages. Only sections a plugin
     * can replace are accepted. */
    agentPromptSections?: readonly string[];
    commands?: readonly Readonly<{
      id: string;
      program: string;
      args: readonly string[];
      /** Opt-in UTF-8 stdin bound, at most 65536 bytes; absent means no input. */
      maxInputBytes?: number;
      /** Maximum UTF-8 stdout bytes; defaults to 4096, bounded at 1048576. */
      maxOutputBytes?: number;
      /** Run an installed executable only when its bytes and declared sibling
       * files match this descriptor, never a program found on PATH. */
      artifact?: Readonly<{
        path: string;
        sha256: string;
        siblings?: readonly Readonly<{ name: string; sha256: string }>[];
      }>;
    }>[];
    networkOrigins?: readonly string[];
    /** Credential slots: the value is never in the manifest. Origins must
     * also be in `networkOrigins`; empty or absent `methods`/`pathPrefixes`
     * allow every method and path. An empty scheme sends the raw value. */
    secrets?: readonly Readonly<{
      id: string;
      label: string;
      origins: readonly string[];
      /** `authorization` or `x-api-key`, in any case. */
      header: string;
      scheme: string;
      methods?: readonly (
        | "GET"
        | "HEAD"
        | "POST"
        | "PUT"
        | "PATCH"
        | "DELETE"
      )[];
      /** Directory prefixes such as `/v1/`, ending in `/`. */
      pathPrefixes?: readonly string[];
      /** Lowercase names of the request headers the plugin may set, besides
       * `accept`, `accept-language`, `content-type` and the `if-*` conditions
       * other than `if-range`. Range, forwarding, credential and
       * method- or path-override headers can't be declared. */
      requestHeaders?: readonly string[];
    }>[];
    /** Separate authority access; ordinary HTTPS grants never authorize a session. */
    federatedIdentity?: Readonly<{
      authority: string;
      operations: readonly Readonly<{
        method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
        path: string;
      }>[];
    }>;
    /** Programs the plugin may start with `host.spawn`; the caller's
     * arguments follow the declared ones. */
    processes?: readonly Readonly<{
      id: string;
      program: string;
      args?: readonly string[];
      /** Run the copy the app ships, never one on PATH. */
      bundled?: boolean;
      /** Run an installed executable only when its bytes and declared sibling
       * files match this descriptor. Mutually exclusive with `bundled`. */
      artifact?: Readonly<{
        path: string;
        sha256: string;
        siblings?: readonly Readonly<{ name: string; sha256: string }>[];
      }>;
      /** Run a copy Buzz installs per version, as `<dir>/<version>/<entry>`,
       * downloaded only from `networkOrigins`. Honored only in a bundled
       * plugin. */
      managed?: Readonly<{
        dir: string;
        entry?: string;
        envPresence?: readonly string[];
        envFolders?: readonly string[];
      }>;
      /** The process runs a local agent, so `host.spawn` may pass
       * `secrets: ["agent-env"]` for the device-wide agent environment
       * variables and, with `envAgent`, the saved variables of an unprotected
       * local agent of this plugin's type. */
      agentEnv?: boolean;
      /** Run the program the caller names first, found on the PATH it starts
       * with. Honored only in a bundled plugin. */
      chosen?: boolean;
    }>[];
    /** The plugin may serve MCP with `host.serveMcp`, including tools for
     * commands bound to an Attention source run. */
    mcp?: boolean;
    /** The plugin may read files with `host.readFile` and resolve
     * directories with `host.resolveDirectory`, with the user's own access. */
    files?: boolean;
    /** A bundled plugin may write, copy, link and remove files with the
     * host's bundled-only file writes (`HostFileWrites`). No write follows a link. Needs `files`; bundled
     * plugins only. */
    fileWrites?: boolean;
    /** Buzz's private folders, by name, that a bundled plugin's
     * `deletePrivate` may delete in. Needs `fileWrites`; bundled plugins only. */
    privateFolders?: readonly string[];
    /** Pathless temporary saves in host-selected private storage; no read access. */
    managedFiles?: boolean;
    /** `host.requestBytes` may also read raster images from any public HTTPS
     * address, one hop at a time with no cookies, outside `networkOrigins`.
     * Redirects and pages come back without a body. */
    publicImages?: boolean;
    /** `host.readPage` may read the title, description, site name, image
     * and icon a public HTTPS page names in its head, one hop at a time with
     * no cookies. The page itself never comes back. */
    publicPages?: boolean;
    /** `host.webhookGateway` may configure webhook integrations at the
     * gateway a community advertises, signed as the signed-in user. Desktop
     * only. */
    webhookGateway?: boolean;
    /** `deviceSettings.set` may change Buzz's own preferences on this
     * device. Every plugin can read and subscribe to them without it. */
    deviceSettingWrites?: boolean;
    /** `agents.instructionBlocks` may read the instruction blocks the
     * owner's local agents carry into their turns: their instructions and
     * `core` memory, team sections, a Solo chat's Canvas and every active
     * plugin's instructions. */
    agentInstructionReads?: boolean;
  }>;
}>;
// Module evaluation must be pure. apply owns resources through ctx.effect.
// A plugin may contribute to several surfaces, or provide services without UI.
export type PluginModule = {
  // Cordis starts apply only when these services are available.
  inject?: Inject;
  apply: (ctx: Context) => void | Promise<void>;
};

// Installation identity follows child Cordis scopes so services can own contributions.
declare module "@deepseek-ai/cordis" {
  interface Context {
    react: typeof React;
    readonly pluginOwner?: Readonly<{
      id: string;
      revision: string;
      agentHooks?: readonly string[];
      agentExecution?: readonly string[];
      agentPromptSections?: readonly string[];
      /** The credential slot ids its manifest declares; native still checks. */
      secretSlots?: readonly string[];
      webhookGateway?: boolean;
      deviceSettingWrites?: boolean;
      agentInstructionReads?: boolean;
    }>;
  }
}

export type {
  FederatedIdentity,
  SessionSnapshot,
  AuthenticatedRequest,
} from "../features/federated-identity/service";
