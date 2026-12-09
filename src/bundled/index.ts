import meshManifest from "./mesh-compute/manifest.json";
import voiceNotesManifest from "./voice-notes/manifest.json";
import * as voiceNotes from "./voice-notes";

import draftsSentManifest from "./drafts-sent/manifest.json";
import groupsManifest from "./groups/manifest.json";
import pairingManifest from "./pairing/manifest.json";
import * as pairing from "./pairing";
import huddlesManifest from "./huddles/manifest.json";
import * as huddles from "./huddles";
import builderlabManifest from "./builderlab/manifest.json";
import * as builderlab from "./builderlab";
import diffsManifest from "./diffs/manifest.json";
import * as diffs from "./diffs";
import mermaidManifest from "./mermaid/manifest.json";
import * as mermaid from "./mermaid";
import webhooksManifest from "./webhooks/manifest.json";
import * as webhooks from "./webhooks";
import chartsManifest from "./charts/manifest.json";
import namingManifest from "./identity-naming/manifest.json";
import * as naming from "./identity-naming";
import feedbackManifest from "./feedback/manifest.json";
import * as feedback from "./feedback";
import activityManifest from "./agent-activity/manifest.json";
import * as activity from "./agent-activity";
import terminalManifest from "./terminal/manifest.json";
import * as terminal from "./terminal";
import profilesManifest from "./profiles/manifest.json";
import * as profiles from "./profiles";
import agentsManifest from "./agents/manifest.json";
import * as agents from "./agents";
import watchingManifest from "./watching/manifest.json";
import * as watching from "./watching";
import claudeCodeManifest from "./claude-code/manifest.json";
import * as claudeCode from "./claude-code";
import { leadsHarnesses as claudeLeadsHarnesses } from "./claude-code/auth";
import codexManifest from "./codex/manifest.json";
import * as codex from "./codex";
import gooseManifest from "./goose/manifest.json";
import * as goose from "./goose";
import piManifest from "./pi/manifest.json";
import acpManifest from "./acp/manifest.json";
import channelsManifest from "./channels/manifest.json";
import githubManifest from "./github/manifest.json";
import * as channels from "./channels";
import * as github from "./github";
import bestieManifest from "./bestie/manifest.json";
import * as bestie from "./bestie";
import usageManifest from "./usage/manifest.json";
import inboxManifest from "./inbox/manifest.json";
import * as inbox from "./inbox";
import focusManifest from "./focus/manifest.json";
import communityMarketplaceManifest from "./community-marketplace/manifest.json";
import voiceJumpManifest from "./voice-jump/manifest.json";
import remindersManifest from "./reminders/manifest.json";
import scheduledManifest from "./scheduled/manifest.json";
import reposManifest from "./repos/manifest.json";
import * as repos from "./repos";
import changesetsManifest from "./changesets/manifest.json";
import workflowsManifest from "./workflows/manifest.json";
import type { BundledPlugin } from "../plugins/manager";
import { orgPlugins } from "./org";
import linksManifest from "./links/manifest.json";
import * as links from "./links";
import linkPreviewsManifest from "./link-previews/manifest.json";
import * as linkPreviews from "./link-previews";
import moderationManifest from "./moderation/manifest.json";
import * as moderation from "./moderation";
import relayStaffManifest from "./relay-staff/manifest.json";
import * as relayStaff from "./relay-staff";
import typesafeManifest from "./typesafe/manifest.json";
import * as typesafe from "./typesafe";
import pluginDevelopmentManifest from "./plugin-development/manifest.json";
import * as pluginDevelopment from "./plugin-development";
import performanceDiagnosticsManifest from "./performance-diagnostics/manifest.json";

import bittiesManifest from "./bitties/manifest.json";
import docsManifest from "./docs/manifest.json";
import smartRoutingManifest from "./smart-routing/manifest.json";

const codexHarness: BundledPlugin = {
  manifest: { ...codexManifest, apiVersion: 1 },
  module: codex,
  enabledByDefault: true,
};
const claudeHarness: BundledPlugin = {
  manifest: { ...claudeCodeManifest, apiVersion: 1 },
  module: claudeCode,
  enabledByDefault: true,
};

export const bundledPlugins: readonly BundledPlugin[] = [
  {
    manifest: { ...meshManifest, apiVersion: 1 },
    load: () => import("./mesh-compute"),
    // Opt-in: it reads community membership in the background once enabled.
    enabledByDefault: false,
  },
  {
    manifest: { ...smartRoutingManifest, apiVersion: 1 },
    load: () => import("./smart-routing"),
    // Off until it has had more testing. On, it routes only while decisions
    // can be answered.
    enabledByDefault: false,
  },
  {
    manifest: { ...bittiesManifest, apiVersion: 1 },
    load: () => import("./bitties"),
    // Opt-in: turning it on adds a Bitties tab to the avatar picker.
    enabledByDefault: false,
  },
  {
    manifest: { ...huddlesManifest, apiVersion: 1 },
    module: huddles,
    enabledByDefault: true,
  },
  {
    manifest: { ...voiceNotesManifest, apiVersion: 1 },
    module: voiceNotes,
    enabledByDefault: true,
  },
  {
    manifest: { ...builderlabManifest, apiVersion: 1 },
    module: builderlab,
    enabledByDefault: true,
  },
  {
    manifest: { ...draftsSentManifest, apiVersion: 1 },
    load: () => import("./drafts-sent"),
    // Opt-in until it is ready for everyone.
    enabledByDefault: false,
  },
  {
    manifest: { ...groupsManifest, apiVersion: 1 },
    load: () => import("./groups"),
    // Opt-in while groups are new: turning it on adds the Groups page.
    enabledByDefault: false,
  },
  {
    manifest: { ...pairingManifest, apiVersion: 1 },
    module: pairing,
    enabledByDefault: true,
  },
  {
    manifest: { ...feedbackManifest, apiVersion: 1 },
    module: feedback,
    enabledByDefault: true,
  },
  {
    manifest: { ...diffsManifest, apiVersion: 1 },
    module: diffs,
    enabledByDefault: true,
  },
  {
    manifest: { ...mermaidManifest, apiVersion: 1 },
    module: mermaid,
    enabledByDefault: true,
  },
  {
    manifest: { ...webhooksManifest, apiVersion: 1 },
    module: webhooks,
    enabledByDefault: true,
  },
  {
    manifest: { ...chartsManifest, apiVersion: 1 },
    load: () => import("./charts"),
    enabledByDefault: false,
  },
  {
    manifest: { ...namingManifest, apiVersion: 1 },
    module: naming,
    enabledByDefault: true,
  },
  {
    manifest: { ...activityManifest, apiVersion: 1 },
    module: activity,
    enabledByDefault: true,
  },
  {
    manifest: { ...terminalManifest, apiVersion: 1 },
    module: terminal,
    enabledByDefault: true,
  },
  {
    manifest: { ...profilesManifest, apiVersion: 1 },
    module: profiles,
    enabledByDefault: true,
  },
  {
    manifest: { ...linksManifest, apiVersion: 1 },
    module: links,
    enabledByDefault: true,
  },
  {
    manifest: { ...linkPreviewsManifest, apiVersion: 1 },
    module: linkPreviews,
    enabledByDefault: true,
  },
  {
    manifest: { ...channelsManifest, apiVersion: 1 },
    module: channels,
    enabledByDefault: true,
  },
  {
    manifest: { ...docsManifest, apiVersion: 1 },
    load: () => import("./docs"),
    enabledByDefault: false,
  },
  {
    manifest: { ...githubManifest, apiVersion: 1 },
    module: github,
    enabledByDefault: true,
  },
  {
    manifest: { ...bestieManifest, apiVersion: 1 },
    module: bestie,
    enabledByDefault: true,
  },
  {
    manifest: { ...usageManifest, apiVersion: 1 },
    load: () => import("./usage"),
    enabledByDefault: false,
  },
  {
    manifest: { ...inboxManifest, apiVersion: 1 },
    module: inbox,
    enabledByDefault: true,
  },
  {
    manifest: { ...remindersManifest, apiVersion: 1 },
    load: () => import("./reminders"),
    enabledByDefault: false,
  },
  {
    manifest: { ...scheduledManifest, apiVersion: 1 },
    load: () => import("./scheduled"),
    enabledByDefault: true,
  },
  {
    manifest: { ...focusManifest, apiVersion: 1 },
    load: () => import("./focus"),
    enabledByDefault: false,
  },
  {
    manifest: { ...communityMarketplaceManifest, apiVersion: 1 },
    load: () => import("./community-marketplace"),
    enabledByDefault: false,
  },
  {
    manifest: { ...voiceJumpManifest, apiVersion: 1 },
    load: () => import("./voice-jump"),
    enabledByDefault: false,
  },
  {
    manifest: { ...reposManifest, apiVersion: 1 },
    module: repos,
    enabledByDefault: true,
  },
  {
    manifest: { ...agentsManifest, apiVersion: 1 },
    module: agents,
    enabledByDefault: true,
  },
  {
    manifest: { ...watchingManifest, apiVersion: 1 },
    module: watching,
    enabledByDefault: true,
  },
  // The first of Codex and Claude leads the Harness list and is new agents'
  // default: Codex, unless Claude's auth seam says Claude may.
  ...(claudeLeadsHarnesses
    ? [claudeHarness, codexHarness]
    : [codexHarness, claudeHarness]),
  {
    manifest: { ...gooseManifest, apiVersion: 1 },
    module: goose,
    enabledByDefault: true,
  },
  {
    manifest: { ...piManifest, apiVersion: 1 },
    load: () => import("./pi"),
    enabledByDefault: false,
  },
  {
    manifest: { ...changesetsManifest, apiVersion: 1 },
    load: () => import("./changesets"),
    enabledByDefault: false,
  },
  {
    manifest: { ...acpManifest, apiVersion: 1 },
    load: () => import("./acp"),
    // Off by default: its agents run a command the owner types in, so turning
    // it on is a deliberate choice.
    enabledByDefault: false,
  },
  {
    manifest: { ...workflowsManifest, apiVersion: 1 },
    load: () => import("./workflows"),
    enabledByDefault: false,
  },
  {
    manifest: { ...moderationManifest, apiVersion: 1 },
    module: moderation,
    enabledByDefault: true,
  },
  {
    manifest: { ...relayStaffManifest, apiVersion: 1 },
    module: relayStaff,
    enabledByDefault: true,
  },
  {
    manifest: { ...typesafeManifest, apiVersion: 1 },
    module: typesafe,
    enabledByDefault: true,
  },
  {
    manifest: { ...pluginDevelopmentManifest, apiVersion: 1 },
    module: pluginDevelopment,
    enabledByDefault: true,
  },
  {
    manifest: { ...performanceDiagnosticsManifest, apiVersion: 1 },
    load: () => import("./performance-diagnostics"),
    enabledByDefault: false,
  },
  // An organization's own build may bundle plugins here (org.ts).
  ...orgPlugins,
];
