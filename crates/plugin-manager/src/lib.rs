//! Installation and settings never execute plugin code. Both desktop and CLI use this crate.
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use cap_fs_ext::DirExt as _;
use nostr::{
    event::{Event, EventBuilder, FinalizeEvent, Kind, Tag},
    key::{Keys, SecretKey},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub mod access;
pub mod automatic;
mod credential_target;
pub use credential_target::{CredentialTarget, RegistryHold, Retire, Stale};
pub mod gateway;
pub mod imports;
pub mod managed;
mod migrate_agent_flag;
pub mod same_source;
pub mod secret_slots;
pub mod secret_vault;
pub mod trust;

pub type Result<T> = std::result::Result<T, String>;
pub const LIMIT: u64 = 8 * 1024 * 1024;
const MAX_README_BYTES: usize = 256 * 1024;
const MAX_ICON_BYTES: usize = 1024 * 1024;
const MAX_ICON_DIMENSION: u32 = 4096;
const MAX_ICON_PIXELS: u64 = 1024 * 1024;
pub const DEFAULT_HOST_COMMAND_OUTPUT_BYTES: u64 = 4096;
pub const MAX_HOST_COMMAND_OUTPUT_BYTES: u64 = 1024 * 1024;
pub const MAX_HOST_COMMAND_INPUT_BYTES: u64 = 64 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub api_version: u32,
    /// The oldest Buzz release the plugin runs on, as `MAJOR.MINOR.PATCH`. A Buzz
    /// older than this refuses to install the plugin or update to it. A Buzz from
    /// before this field rejects the manifest as an unknown field, so it refuses too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_buzz_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updates: Option<UpdatePolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discovery: Option<Discovery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<HostGrants>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdatePolicy {
    pub default_enabled: bool,
}
/// Display-only metadata is deliberately forward-compatible. Unknown fields are
/// ignored so adding a discovery hint does not make a plugin unloadable.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Discovery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}
/// The sections of an agent's base instructions that a plugin can replace:
/// those marked `plugin` in `src/features/agent-harness/sections/index.ts`,
/// which a test checks against this list. An ID never leaves this list: a
/// section's earlier IDs stay when it is renamed, and its ID stays when the
/// section goes or a plugin can no longer replace it. Every installed manifest is checked each time the installed
/// plugins are read, so a removed ID would stop them all from loading.
pub const AGENT_PROMPT_SECTIONS: &[&str] = &[
    "callbacks",
    "routing",
    "publishing",
    "progress",
    "working-location",
    "autonomy",
];
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostGrants {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub federated_identity: Option<FederatedIdentityGrant>,
    /// Hook callbacks may observe and influence these agent types.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_hooks: Vec<String>,
    /// Execution targets may run these native agent types.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_execution: Vec<String>,
    /// The plugin may give these sections of an agent's base instructions its
    /// own text, in the conversations it manages.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_prompt_sections: Vec<String>,
    #[serde(default)]
    pub commands: Vec<HostCommand>,
    #[serde(default)]
    pub network_origins: Vec<String>,
    /// Programs the plugin may start as long-lived processes. Unlike a command,
    /// a process takes stdin and the caller appends its own arguments.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub processes: Vec<HostProcess>,
    /// The plugin may serve MCP servers on loopback HTTP to the agents it
    /// runs, answering their messages itself.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mcp: bool,
    /// The plugin may read files and resolve directories with the user's own
    /// access, without starting a program for it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub files: bool,
    /// The plugin may also write, copy, link and remove files with the user's
    /// own access; writes never go through a link. Needs `files`; bundled
    /// plugins only.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub file_writes: bool,
    /// Buzz's private folders that `host.deletePrivate` may delete in, by
    /// name. Needs `fileWrites`; bundled plugins only.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub private_folders: Vec<String>,
    /// Pathless temporary saves in host-selected private storage; no read access.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub managed_files: bool,
    /// `requestBytes` may also read raster images from any public HTTPS
    /// address, one hop at a time, with no cookies; never pages.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub public_images: bool,
    /// `readPage` may read the preview fields of a web page on any public
    /// HTTPS address, one hop at a time, with no cookies; never its HTML.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub public_pages: bool,
    /// Credential slots, each with the requests its credential may be sent with.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secrets: Vec<secret_slots::SecretSlot>,
    /// `host.webhookGateway` may read the gateway a community advertises in
    /// its NIP-11 `webhook_gateway_api` and PUT integration settings there,
    /// signed as the user.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub webhook_gateway: bool,
    /// `deviceSettings.set` may change Buzz's own preferences on this device.
    /// Every plugin can read them without it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub device_setting_writes: bool,
    /// `agents.instructionBlocks` may read the instruction blocks the owner's
    /// local agents carry into their turns, their memory included.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub agent_instruction_reads: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FederatedIdentityGrant {
    pub authority: String,
    pub operations: Vec<AuthenticatedOperation>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AuthenticatedOperation {
    pub method: String,
    pub path: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct HostCommand {
    pub id: String,
    pub program: String,
    pub args: Vec<String>,
    #[serde(
        default,
        rename = "maxInputBytes",
        skip_serializing_if = "Option::is_none"
    )]
    pub max_input_bytes: Option<u64>,
    #[serde(
        default,
        rename = "maxOutputBytes",
        skip_serializing_if = "Option::is_none"
    )]
    pub max_output_bytes: Option<u64>,
    /// Run these verified bytes, never a program found on PATH.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact: Option<ProcessArtifact>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct HostProcess {
    pub id: String,
    pub program: String,
    /// Fixed leading arguments; the caller's arguments follow them.
    #[serde(default)]
    pub args: Vec<String>,
    /// Run the copy the app ships in its `bin` resources, never one on PATH.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub bundled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact: Option<ProcessArtifact>,
    /// Run a copy the host installed under Buzz's shared data folder, at the
    /// version the caller names, never one on PATH. Honored only in a
    /// bundled plugin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed: Option<ManagedCopy>,
    /// The process runs a local agent, so it may ask for the device-wide agent
    /// environment variables and, for an unprotected local agent of this
    /// plugin's type, that agent's own variables.
    #[serde(
        default,
        rename = "agentEnv",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub agent_env: bool,
    /// The caller's first argument is the program, looked up on the PATH it
    /// starts with, and the rest are its arguments. Honored only in a bundled
    /// plugin, with no other program source and no declared arguments.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub chosen: bool,
}
/// A copy the host installs per version: `<dir>/<version>/<entry>` under
/// Buzz's data folder for this OS, shared by every Buzz build on the computer.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ManagedCopy {
    pub dir: String,
    /// The program's path inside a version folder; the program name by default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    /// Variables whose presence, never value, the plugin may check in the
    /// environment the program would start with.
    #[serde(default, rename = "envPresence", skip_serializing_if = "Vec::is_empty")]
    pub env_presence: Vec<String>,
    /// Variables naming a folder that `host.envFolder` may read from the
    /// environment the program would start with. Bundled plugins only.
    #[serde(default, rename = "envFolders", skip_serializing_if = "Vec::is_empty")]
    pub env_folders: Vec<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ProcessArtifact {
    pub path: String,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub siblings: Vec<ProcessArtifactSibling>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ProcessArtifactSibling {
    pub name: String,
    pub sha256: String,
}
fn valid_sha256(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
/// An artifact is absolute, or under the user's home written `~/…`, which the
/// host expands when it starts the process.
fn valid_artifact(artifact: &ProcessArtifact) -> bool {
    let path = Path::new(&artifact.path);
    if !(path.is_absolute() || artifact.path.starts_with("~/"))
        || artifact.path.len() > 4096
        || artifact.path.contains('\0')
        || !valid_sha256(&artifact.sha256)
        || artifact.siblings.len() > 16
    {
        return false;
    }
    let mut names = std::collections::HashSet::new();
    artifact.siblings.iter().all(|sibling| {
        let name = &sibling.name;
        !name.is_empty()
            && name.len() <= 80
            && name != "."
            && name != ".."
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
            && valid_sha256(&sibling.sha256)
            && names.insert(name)
    })
}
/// One folder name, so a managed copy can't name a folder outside its own.
fn valid_managed(managed: &ManagedCopy) -> bool {
    let segment = |part: &str| {
        !part.is_empty()
            && part.len() <= 80
            && part != "."
            && part != ".."
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    };
    let variables = |names: &[String]| {
        names.len() <= 16
            && names.iter().all(|name| {
                (1..=64).contains(&name.len())
                    && name.bytes().all(|byte| {
                        byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_'
                    })
            })
    };
    valid_folder_name(&managed.dir)
        && managed.entry.as_deref().is_none_or(|entry| {
            let parts: Vec<_> = entry.split('/').collect();
            parts.len() <= 4 && parts.into_iter().all(segment)
        })
        && variables(&managed.env_presence)
        && variables(&managed.env_folders)
}
/// A folder name of lowercase letters, digits and `-`, as Buzz's data folder
/// holds them.
fn valid_folder_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}
fn valid_program(program: &str, args: &[String]) -> bool {
    !program.is_empty()
        && program.len() <= 80
        && program
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        && args.len() <= 16
        && args
            .iter()
            .all(|argument| argument.len() <= 1024 && !argument.contains('\0'))
}
/// A Buzz version, compared by its `MAJOR.MINOR.PATCH` core.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct BuzzVersion(u64, u64, u64);
impl BuzzVersion {
    /// A release version as a manifest names it: `1.2.0`, with no prerelease or build.
    pub fn release(text: &str) -> Option<Self> {
        let mut parts = text.split('.').map(|part| {
            let digits = !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
            let canonical = part == "0" || !part.starts_with('0');
            (digits && canonical && part.len() <= 9)
                .then(|| part.parse().ok())
                .flatten()
        });
        let version = Self(parts.next()??, parts.next()??, parts.next()??);
        parts.next().is_none().then_some(version)
    }
    /// The running app's version, as Tauri reports it. A prerelease counts as its
    /// release (`1.2.0-preview.3` as `1.2.0`), so the previews and betas of the
    /// release that adds a feature can install plugins that need it.
    pub fn app(text: &str) -> Option<Self> {
        Self::release(text.split(['-', '+']).next()?)
    }
}
impl std::fmt::Display for BuzzVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.0, self.1, self.2)
    }
}
/// Why plugin `name` cannot `action` on Buzz `app`, when its `min` is newer.
fn needs_newer_buzz(
    name: &str,
    min: Option<&str>,
    app: Option<BuzzVersion>,
    action: &str,
) -> Option<String> {
    match (app, min.and_then(BuzzVersion::release)) {
        (Some(app), Some(required)) if app < required => Some(format!(
            "{name} needs Buzz {required} or later, and this is Buzz {app}. Update Buzz to {action} it."
        )),
        _ => None,
    }
}
impl Manifest {
    /// Refuses a plugin that needs a newer Buzz than `app`. This is separate from
    /// `validate`, which also checks every installed plugin on each read: a plugin
    /// installed before a downgrade must not stop the others from loading.
    pub fn check_buzz_version(&self, app: Option<BuzzVersion>) -> Result<()> {
        match needs_newer_buzz(&self.name, self.min_buzz_version.as_deref(), app, "install") {
            Some(reason) => Err(reason),
            None => Ok(()),
        }
    }
    /// Refuses to run an installed plugin that needs a newer Buzz than `app`, as
    /// after Buzz was downgraded. The installed copy is kept for when Buzz is updated.
    fn check_buzz_version_to_run(&self, app: Option<BuzzVersion>) -> Result<()> {
        match needs_newer_buzz(&self.name, self.min_buzz_version.as_deref(), app, "run") {
            Some(reason) => Err(reason),
            None => Ok(()),
        }
    }
    pub fn validate(&self) -> Result<()> {
        valid_id(&self.id)?;
        if self.name.trim().is_empty() || self.name.len() > 80 {
            return Err("Name must contain 1–80 bytes of text".into());
        }
        if self
            .description
            .as_ref()
            .is_some_and(|description| description.trim().is_empty() || description.len() > 280)
        {
            return Err("Description must contain 1–280 bytes of text".into());
        }
        if self.api_version != 1 {
            return Err("Only page plugin API version 1 is supported".into());
        }
        if self
            .min_buzz_version
            .as_deref()
            .is_some_and(|version| BuzzVersion::release(version).is_none())
        {
            return Err("minBuzzVersion must be a release version such as 1.2.0".into());
        }
        if let Some(discovery) = &self.discovery {
            if let Some(category) = &discovery.category {
                valid_id(category)?;
            }
            if discovery.tags.len() > 16 {
                return Err("Too many discovery tags".into());
            }
            let mut tags = std::collections::HashSet::new();
            for tag in &discovery.tags {
                if tag.trim().is_empty() || tag.len() > 80 || tag.chars().any(char::is_control) {
                    return Err(
                        "Discovery tags must contain 1–80 bytes of text without control characters"
                            .into(),
                    );
                }
                let key = tag
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .to_lowercase();
                if !tags.insert(key) {
                    return Err("Duplicate discovery tag".into());
                }
            }
        }
        if let Some(host) = &self.host {
            if host.agent_hooks.len() > 16
                || host.agent_execution.len() > 16
                || host.agent_prompt_sections.len() > 16
                || host.commands.len() > 16
                || host.network_origins.len() > 16
                || host.processes.len() > 16
                || host.private_folders.len() > 16
            {
                return Err("Too many host declarations".into());
            }
            let mut hook_types = std::collections::HashSet::new();
            for key in &host.agent_hooks {
                let (plugin, kind) = key.split_once('/').ok_or("Invalid agent hook type")?;
                valid_id(plugin)?;
                valid_id(kind)?;
                if !hook_types.insert(key) {
                    return Err("Duplicate agent hook type".into());
                }
            }
            let mut execution_types = std::collections::HashSet::new();
            for key in &host.agent_execution {
                let (plugin, kind) = key.split_once('/').ok_or("Invalid agent execution type")?;
                valid_id(plugin)?;
                valid_id(kind)?;
                if !execution_types.insert(key) {
                    return Err("Duplicate agent execution type".into());
                }
            }
            let mut prompt_sections = std::collections::HashSet::new();
            for id in &host.agent_prompt_sections {
                if !AGENT_PROMPT_SECTIONS.contains(&id.as_str()) {
                    return Err(format!(
                        "A plugin cannot replace the agent prompt section \"{id}\""
                    ));
                }
                if !prompt_sections.insert(id) {
                    return Err("Duplicate agent prompt section".into());
                }
            }
            if let Some(grant) = &host.federated_identity {
                if grant.authority.is_empty()
                    || grant.authority.len() > 64
                    || !grant
                        .authority
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                {
                    return Err("Invalid authenticated authority".into());
                }
                if grant.operations.is_empty()
                    || grant.operations.len() > 64
                    || grant.operations.iter().any(|op| {
                        !matches!(
                            op.method.as_str(),
                            "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE"
                        ) || op.path.len() > 2048
                            || !op.path.starts_with('/')
                            || op.path.contains(['%', '\\', '?', '#'])
                            || op.path.contains("//")
                            || op.path.chars().any(char::is_whitespace)
                            || op.path.split('/').any(|part| matches!(part, "." | ".."))
                    })
                {
                    return Err("Invalid authenticated authority operations".into());
                }
            }
            let mut command_ids = std::collections::HashSet::new();
            for command in &host.commands {
                valid_id(&command.id)?;
                if !command_ids.insert(&command.id)
                    || !valid_program(&command.program, &command.args)
                    || command
                        .max_input_bytes
                        .is_some_and(|limit| !(1..=MAX_HOST_COMMAND_INPUT_BYTES).contains(&limit))
                    || command
                        .max_output_bytes
                        .is_some_and(|limit| !(1..=MAX_HOST_COMMAND_OUTPUT_BYTES).contains(&limit))
                    || command
                        .artifact
                        .as_ref()
                        .is_some_and(|artifact| !valid_artifact(artifact))
                {
                    return Err("Invalid host command declaration".into());
                }
            }
            let mut process_ids = std::collections::HashSet::new();
            for process in &host.processes {
                valid_id(&process.id)?;
                if !process_ids.insert(&process.id)
                    || !valid_program(&process.program, &process.args)
                    || [
                        process.bundled,
                        process.artifact.is_some(),
                        process.managed.is_some(),
                    ]
                    .into_iter()
                    .filter(|declared| *declared)
                    .count()
                        > 1
                    || process
                        .artifact
                        .as_ref()
                        .is_some_and(|artifact| !valid_artifact(artifact))
                    || process
                        .managed
                        .as_ref()
                        .is_some_and(|managed| !valid_managed(managed))
                {
                    return Err("Invalid host process declaration".into());
                }
                if process.chosen
                    && (process.bundled
                        || process.artifact.is_some()
                        || process.managed.is_some()
                        || !process.args.is_empty())
                {
                    return Err(
                        "A chosen process takes its program and arguments from its caller alone"
                            .into(),
                    );
                }
                if process.chosen && !is_bundled(&self.id) {
                    return Err("Only a bundled plugin can run a program its caller names".into());
                }
            }
            let bundled_only = host.file_writes
                || !host.private_folders.is_empty()
                || host.processes.iter().any(|process| {
                    process
                        .managed
                        .as_ref()
                        .is_some_and(|managed| !managed.env_folders.is_empty())
                });
            if bundled_only && !is_bundled(&self.id) {
                return Err("Only a bundled plugin can write files or name private folders".into());
            }
            if host.file_writes && !host.files {
                return Err("File writes need host.files".into());
            }
            if !host.private_folders.is_empty()
                && (!host.file_writes
                    || !host
                        .private_folders
                        .iter()
                        .all(|name| valid_folder_name(name)))
            {
                return Err("Invalid private folder declaration".into());
            }
            let mut origins = std::collections::HashSet::new();
            for origin in &host.network_origins {
                let url = url::Url::parse(origin).map_err(err)?;
                if url.scheme() != "https"
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.origin().ascii_serialization() != *origin
                    || !origins.insert(origin)
                {
                    return Err("Invalid HTTPS origin declaration".into());
                }
            }
            secret_slots::validate(host)?;
        }
        Ok(())
    }
}
pub fn valid_id(id: &str) -> Result<()> {
    if id.is_empty()
        || id.len() > 80
        || !id.as_bytes()[0].is_ascii_lowercase()
        || !id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'.' || c == b'-')
        || id.split(['.', '-']).any(str::is_empty)
    {
        return Err("Invalid identifier (use lowercase letters, digits, dots or hyphens)".into());
    }
    Ok(())
}
/// The `BUZZ_BUILDERLAB_URL` build input's origin, or empty when unconfigured.
pub const BUILDERLAB_ORIGIN: &str = env!("BUZZ_BUILDERLAB_ORIGIN");
/// Exact Apps domain paired with the build's login origin, or empty when native SSO is unconfigured.
pub const BUILDERLAB_APPS_DOMAIN: &str = env!("BUZZ_BUILDERLAB_APPS_DOMAIN");
/// The `BUZZ_BUILDERLAB_APPS_CONTROL_PLANE` build input, or empty when unset.
const BUILDERLAB_APPS_CONTROL_PLANE: &str = env!("BUZZ_BUILDERLAB_APPS_CONTROL_PLANE");
/// The Apps Platform control plane of the tenant whose Builderlab sign-in
/// `origin` is, which the bundled Builderlab plugin deploys apps to through
/// the native FI session: the build's own control plane for its login origin,
/// otherwise the public tenants. Kept in step with
/// `src/bundled/builderlab/apps/environment.ts`.
pub fn apps_control_plane(origin: &str) -> Option<&'static str> {
    if !BUILDERLAB_APPS_CONTROL_PLANE.is_empty() && origin == BUILDERLAB_ORIGIN {
        return Some(BUILDERLAB_APPS_CONTROL_PLANE);
    }
    match origin {
        "https://app.builderlab.xyz" => Some("https://compose-ctrl.builderlab.xyz"),
        "https://app.builderlabstaging.xyz" => Some("https://compose-ctrl.builderlabstaging.xyz"),
        _ => None,
    }
}
/// The Builderlab routes an FI build forwards with the native session.
const BUILDERLAB_FI_ROUTES: &[&str] = &[
    "v3/beekeeper/register-agent",
    "v3/beekeeper/delete-agent",
    "v3/beekeeper/update-agent",
    "v3/beekeeper/update-agent-profile",
    "v3/beekeeper/attest-agent",
    "v3/beekeeper/list-agents",
    "v3/beekeeper/get-model-catalog",
    "v3/beekeeper/cancel-agent-turn",
    "v3/beekeeper/get-agent-turn-status",
    "v3/beekeeper/list-agent-sessions",
    "v3/beekeeper/get-agent-session-messages",
    "v3/beekeeper/get-agent-attention",
    "GET v1/auth/me",
    "v1/buzz/nostr-identities/current",
    "v1/buzz/nostr-identities/delete",
    "v1/buzz/nostr-identities/challenge",
    "v1/buzz/nostr-identities/verify",
    "v1/buzz/nostr-identities/unpair",
    "v1/buzz/nostr-identities/repair-eligibility",
    "v1/buzz/nostr-identities/actions/start",
    "v1/buzz/nostr-identities/actions/status",
    "v1/buzz/nostr-identities/retire",
    "v1/buzz/nostr-identities/agent-consents",
    "v1/buzz/nsec-backups/status",
    "v1/buzz/communities/list",
    "v1/buzz/communities/availability",
    "v1/buzz/communities",
    "v1/buzz/communities/archive",
    "v1/buzz/communities/unarchive",
    "v1/buzz/communities/transfer",
    "v1/buzz/known-communities/list",
    "v1/buzz/known-communities/add",
    "v1/buzz/known-communities/remove",
    "list-oauth-extensions",
    "delete-oauth-extension",
];
/// The routes the bundled Webhooks plugin forwards with the native session.
const WEBHOOKS_FI_ROUTES: &[&str] = &[
    "v3/beekeeper/register-agent",
    "v3/beekeeper/attest-agent",
    "v3/actions",
];
/// A grant for `routes` on this build's sign-in server: `None` in a build
/// that has none.
fn federated_identity_grant(routes: &[&str]) -> Option<FederatedIdentityGrant> {
    let descriptor = env!("BUZZ_BUILD_FEDERATED_IDENTITY_CONFIG");
    if descriptor.is_empty() {
        return None;
    }
    let config: serde_json::Value =
        serde_json::from_str(descriptor).expect("validated FI descriptor");
    let base = config["apiBasePath"].as_str().expect("API base");
    Some(FederatedIdentityGrant {
        authority: config["id"].as_str().expect("authority").into(),
        operations: routes
            .iter()
            .map(|route| {
                // Routes are POST unless they name another method.
                let (method, route) = route.split_once(' ').unwrap_or(("POST", route));
                AuthenticatedOperation {
                    method: method.into(),
                    path: format!("{base}{route}"),
                }
            })
            .collect(),
    })
}
/// The matching Builderlab API base path, or empty when unconfigured.
pub const BUILDERLAB_API_BASE_PATH: &str = env!("BUZZ_BUILDERLAB_API_BASE_PATH");
/// This build's agent gateway, from its `BUZZ_AGENT_GATEWAY` descriptor:
/// `None` when the build has none, which keeps the integration off. `build.rs`
/// already refused an invalid one; checked again here, an invalid one is off.
pub fn agent_gateway() -> Option<&'static gateway::Native> {
    static GATEWAY: std::sync::OnceLock<Option<gateway::Native>> = std::sync::OnceLock::new();
    GATEWAY
        .get_or_init(|| {
            gateway::parse(env!("BUZZ_AGENT_GATEWAY"))
                .ok()
                .flatten()
                .map(|(native, _)| native)
        })
        .as_ref()
}
/// The bundled plugins that reach this build's agent gateway, and only its
/// origin: the Agents plugin for its access check, and a harness plugin whose
/// upstream native forwarding has, to open its generations.
fn gateway_grant(mut manifest: Manifest, gateway: Option<&gateway::Native>) -> Manifest {
    let Some(gateway) = gateway else {
        return manifest;
    };
    let reaches = match manifest.id.as_str() {
        "buzz.agents" => true,
        "buzz.goose" => gateway.upstreams.contains_key("goose"),
        _ => false,
    };
    if reaches {
        let host = manifest.host.get_or_insert_with(Default::default);
        host.network_origins.push(gateway.gateway.clone());
    }
    manifest
}
/// A plugin an organization bundles into its own build: `src/bundled/org.json`,
/// which packagers may replace with `src/bundled/org.ts`. Empty in OSS builds.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OrgPlugin {
    manifest: Manifest,
    enabled_by_default: bool,
    /// Old installed plugin ids this bundled copy supersedes, such as a plugin it
    /// renames. Its own id is always superseded, listed here or not. Each one is
    /// reserved, and an install of one hands its on/off choice to this plugin.
    #[serde(default)]
    replaces: Vec<String>,
}
#[cfg(test)]
thread_local! {
    /// Stands in for a packager's org.json in tests on this thread.
    static TEST_ORG_PLUGINS: std::cell::RefCell<Option<String>> =
        const { std::cell::RefCell::new(None) };
}
fn org_plugins() -> Vec<OrgPlugin> {
    #[cfg(test)]
    if let Some(listed) = TEST_ORG_PLUGINS.with_borrow(Clone::clone) {
        return serde_json::from_str(&listed).expect("test organization plugins");
    }
    serde_json::from_str(include_str!("../../../src/bundled/org.json"))
        .expect("organization plugins")
}
#[cfg(test)]
pub(crate) fn with_org_plugins<T>(listed: serde_json::Value, run: impl FnOnce() -> T) -> T {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            TEST_ORG_PLUGINS.set(None);
        }
    }
    TEST_ORG_PLUGINS.set(Some(listed.to_string()));
    let _reset = Reset;
    run()
}
/// Whether an organization bundles plugin `id`, under that id or as one it replaces.
pub(crate) fn is_org_bundled(id: &str) -> bool {
    org_plugins()
        .iter()
        .any(|plugin| plugin.manifest.id == id || plugin.replaces.iter().any(|old| old == id))
}
pub fn bundled_manifests() -> Vec<Manifest> {
    bundled_manifests_for(agent_gateway())
}
fn bundled_manifests_for(gateway: Option<&gateway::Native>) -> Vec<Manifest> {
    let mut builderlab: Manifest = serde_json::from_str(include_str!(
        "../../../src/bundled/builderlab/manifest.json"
    ))
    .expect("builderlab manifest");
    // Builderlab is reached only through the native FI session forwarder: no
    // renderer network or file access. A development broker build reaches it
    // through the broker, and a build with neither has no Builderlab.
    builderlab.host = federated_identity_grant(BUILDERLAB_FI_ROUTES).map(|grant| HostGrants {
        federated_identity: Some(grant),
        ..HostGrants::default()
    });
    let mut webhooks: Manifest =
        serde_json::from_str(include_str!("../../../src/bundled/webhooks/manifest.json"))
            .expect("webhooks manifest");
    // Creating an integration registers its source agent with the sign-in
    // server, and a card's action button runs there as the person who chose
    // it, so Webhooks is granted those routes and nothing else there.
    if let Some(grant) = federated_identity_grant(WEBHOOKS_FI_ROUTES) {
        webhooks
            .host
            .get_or_insert_with(Default::default)
            .federated_identity = Some(grant);
    }
    let mut manifests = vec![
        serde_json::from_str(include_str!(
            "../../../src/bundled/mesh-compute/manifest.json"
        ))
        .expect("mesh manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/huddles/manifest.json"))
            .expect("huddles manifest"),
        builderlab,
        serde_json::from_str(include_str!("../../../src/bundled/diffs/manifest.json"))
            .expect("bundled diffs manifest"),
        webhooks,
        serde_json::from_str(include_str!("../../../src/bundled/mermaid/manifest.json"))
            .expect("bundled mermaid manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/charts/manifest.json"))
            .expect("bundled charts manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/link-previews/manifest.json"
        ))
        .expect("bundled link previews manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/identity-naming/manifest.json"
        ))
        .expect("identity naming manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/agent-activity/manifest.json"
        ))
        .expect("agent activity manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/terminal/manifest.json"))
            .expect("terminal manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/profiles/manifest.json"))
            .expect("valid bundled Profiles manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/links/manifest.json"))
            .expect("links manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/voice-notes/manifest.json"
        ))
        .expect("voice notes manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/channels/manifest.json"))
            .expect("channels manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/github/manifest.json"))
            .expect("github manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/inbox/manifest.json"))
            .expect("valid Inbox manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/drafts-sent/manifest.json"
        ))
        .expect("drafts-sent manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/reminders/manifest.json"))
            .expect("reminders manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/scheduled/manifest.json"))
            .expect("scheduled manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/bestie/manifest.json"))
            .expect("bestie manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/usage/manifest.json"))
            .expect("usage manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/repos/manifest.json"))
            .expect("projects manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/agents/manifest.json"))
            .expect("agents manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/watching/manifest.json"))
            .expect("watching manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/claude-code/manifest.json"
        ))
        .expect("claude manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/codex/manifest.json"))
            .expect("codex manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/goose/manifest.json"))
            .expect("goose manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/pi/manifest.json"))
            .expect("pi manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/acp/manifest.json"))
            .expect("acp manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/workflows/manifest.json"))
            .expect("workflows manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/feedback/manifest.json"))
            .expect("feedback manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/moderation/manifest.json"
        ))
        .expect("moderation manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/relay-staff/manifest.json"
        ))
        .expect("relay staff manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/docs/manifest.json"))
            .expect("docs manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/smart-routing/manifest.json"
        ))
        .expect("smart routing manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/bitties/manifest.json"))
            .expect("bitties manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/typesafe/manifest.json"))
            .expect("typesafe manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/plugin-development/manifest.json"
        ))
        .expect("plugin development manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/performance-diagnostics/manifest.json"
        ))
        .expect("performance diagnostics manifest"),
        serde_json::from_str(include_str!("../../../src/bundled/focus/manifest.json"))
            .expect("focus manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/community-marketplace/manifest.json"
        ))
        .expect("community marketplace manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/voice-jump/manifest.json"
        ))
        .expect("voice jump manifest"),
        serde_json::from_str(include_str!(
            "../../../src/bundled/changesets/manifest.json"
        ))
        .expect("changesets manifest"),
    ];
    manifests.extend(org_plugins().into_iter().map(|plugin| plugin.manifest));
    manifests
        .into_iter()
        .map(|manifest| gateway_grant(manifest, gateway))
        .collect()
}
/// New bundles must opt in to the default-on policy.
fn enabled_by_default(id: &str) -> bool {
    matches!(
        id,
        "buzz.channels"
            | "buzz.feedback"
            | "buzz.diffs"
            | "buzz.webhooks"
            | "buzz.mermaid"
            | "buzz.identity-naming"
            | "buzz.agent-activity"
            | "buzz.terminal"
            | "buzz.profiles"
            | "buzz.links"
            | "buzz.voice-notes"
            | "buzz.huddles"
            | "buzz.github"
            | "buzz.bestie"
            | "buzz.watching"
            | "buzz.inbox"
            | "buzz.scheduled"
            | "buzz.repos"
            | "buzz.agents"
            | "buzz.claude-code"
            | "buzz.codex"
            | "buzz.goose"
            | "block.builderlab"
            | "buzz.moderation"
            | "buzz.relay-staff"
            | "buzz.typesafe"
            | "buzz.plugin-development"
            | "buzz.web-previews"
    ) || org_plugins()
        .iter()
        .any(|plugin| plugin.manifest.id == id && plugin.enabled_by_default)
}
/// Bundled ids that older profiles may still hold as installed plugins.
const FORMERLY_INSTALLED: &[&str] = &["buzz.claude-code", "buzz.codex"];
/// Installed plugin ids retired in favor of a bundled plugin with another id.
const RETIRED_INSTALLS: &[(&str, &str)] = &[(
    "xyz.block.community-marketplace",
    "buzz.community-marketplace",
)];
/// Host-owned features stay reserved even though they have no catalog entries.
const BUILT_IN: &[&str] = &["buzz.emoji", "buzz.mentions", "buzz.plugin-requests"];
/// Whether bundled `id` is on: Channels always is, even when an older profile
/// saved a disabled override.
fn bundled_enabled(registry: &Registry, id: &str) -> bool {
    id == "buzz.channels"
        || registry
            .bundled_overrides
            .get(id)
            .copied()
            .unwrap_or_else(|| enabled_by_default(id))
}
fn is_bundled(id: &str) -> bool {
    bundled_manifests().iter().any(|manifest| manifest.id == id)
}
fn is_reserved(id: &str) -> bool {
    // Settings owns this ID now, and older releases still bundle it.
    id == "buzz.pairing"
        || BUILT_IN.contains(&id)
        || is_bundled(id)
        || RETIRED_INSTALLS.iter().any(|(old_id, _)| *old_id == id)
        || is_org_bundled(id)
}

fn registry_manifest<S: serde::Serializer>(
    manifest: &Manifest,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    let mut saved = manifest.clone();
    saved.min_buzz_version = None;
    if let Some(host) = &mut saved.host {
        host.secrets.clear();
        // Newer than Buzz 1.0.17, which rejects it; kept beside the artifact.
        host.agent_instruction_reads = false;
    }
    saved.serialize(serializer)
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Installed {
    /// Older builds reject the entire registry on an unknown field. Keep
    /// minBuzzVersion, credential declarations and
    /// `host.agentInstructionReads` in the original artifact or beside it.
    #[serde(serialize_with = "registry_manifest")]
    manifest: Manifest,
    current: String,
    #[serde(default)]
    current_signature: Option<Event>,
    #[serde(default)]
    current_source: Option<InstallSource>,
    previous: Option<String>,
    #[serde(default)]
    previous_signature: Option<Event>,
    #[serde(default)]
    previous_source: Option<InstallSource>,
    enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    update_checks: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    readme_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon_png_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon_jpg_revision: Option<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReloadSource {
    root: PathBuf,
    path: String,
}
impl ReloadSource {
    pub fn folder(root: PathBuf, path: String) -> Result<Self> {
        if !root.is_absolute() {
            return Err("Reload source root must be absolute".into());
        }
        validate_candidate_path(&path)?;
        Ok(Self { root, path })
    }

    fn read_error(&self, reason: String) -> String {
        let label = if self.path == "." {
            "Selected folder"
        } else {
            &self.path
        };
        format!("{label}: {reason}")
    }
}
// Untagged keeps existing {root, path} folder metadata readable without migration.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum InstallSource {
    Folder(ReloadSource),
    Git(GitSource),
    Url(UrlSource),
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitSource {
    pub repository: String,
    pub reference: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}
/// A single plugin artifact downloaded over HTTPS and accepted only if its SHA-256 matches.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UrlSource {
    pub url: String,
    pub sha256: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registry {
    version: u32,
    bundled_enabled: bool,
    #[serde(default)]
    bundled_overrides: BTreeMap<String, bool>,
    installed: BTreeMap<String, Installed>,
    /// Installs an organization-bundled plugin replaces. This build hides them,
    /// but `save` writes them back, so a build without that plugin bundled (an
    /// older Stable) still finds the install and its artifact, even offline.
    #[serde(skip)]
    superseded_installed: BTreeMap<String, Installed>,
}
impl Default for Registry {
    fn default() -> Self {
        Self {
            version: 2,
            bundled_enabled: true,
            bundled_overrides: BTreeMap::new(),
            installed: BTreeMap::new(),
            superseded_installed: BTreeMap::new(),
        }
    }
}
/// Present once `bundledOverrides` holds only explicit choices. Kept beside
/// `registry.json` because older releases reject unknown registry fields.
const CHOICES_ONLY: &str = "choices-only";
/// Earlier releases saved every bundled plugin's resolved state, so a saved
/// value that matches the current default can't be told apart from no choice.
/// Treat it as none. Profiles from before any state was saved keep the defaults
/// they had then.
fn keep_only_choices(registry: &mut Registry, existing_profile: bool) {
    if existing_profile {
        let legacy: BTreeMap<String, bool> =
            serde_json::from_str(include_str!("../../../src/plugins/legacy-defaults.json"))
                .expect("legacy plugin defaults");
        for (id, enabled) in legacy {
            registry.bundled_overrides.entry(id).or_insert(enabled);
        }
    }
    for manifest in bundled_manifests() {
        if registry.bundled_overrides.get(&manifest.id) == Some(&enabled_by_default(&manifest.id)) {
            registry.bundled_overrides.remove(&manifest.id);
        }
    }
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Artifact {
    manifest: Manifest,
    code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    readme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon_png: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon_jpg: Option<String>,
}
impl Artifact {
    fn readme_revision(&self) -> Option<String> {
        self.readme.as_deref().map(|value| hash(value.as_bytes()))
    }
}
// Revisions are opaque content identities. Hash the canonical base64 directly so
// catalog/preview comparisons do not decode an already validated image again.
fn icon_revision(encoded: Option<&str>) -> Option<String> {
    encoded.map(|value| hash(value.as_bytes()))
}
fn decode_icon(encoded: Option<&str>) -> Result<Option<Vec<u8>>> {
    encoded
        .map(|value| BASE64.decode(value).map_err(err))
        .transpose()
}
#[derive(Clone)]
struct Release {
    bytes: Vec<u8>,
    signature: Option<Event>,
}
const RELEASE_MARKER: &str = "buzz-plugin-release-v1";
const RELEASE_KIND: Kind = Kind::Custom(1064);
const UNSIGNED_PLUGIN_ERROR: &str =
    "External plugins require a signed release (plugin.artifact.json and plugin.signature.json)";
const SIGNED_ROLLBACK_ERROR: &str = "Cannot roll back to an unsigned revision";

fn signatures_required() -> bool {
    std::env::var("BUZZ_REQUIRE_PLUGIN_SIGNATURES").as_deref() == Ok("1")
}

fn verified_publisher(digest: &str, signature: Option<&Event>) -> Result<Option<String>> {
    match signature {
        Some(signature) => publisher_for_hash(digest, signature).map(Some),
        None if signatures_required() => Err(UNSIGNED_PLUGIN_ERROR.into()),
        None => Ok(None),
    }
}

fn publisher(bytes: &[u8], signature: &Event) -> Result<String> {
    publisher_for_hash(&hash(bytes), signature)
}
fn publisher_for_hash(digest: &str, signature: &Event) -> Result<String> {
    signer_for_hash(digest, signature, RELEASE_MARKER)
}
fn signer_for_hash(digest: &str, signature: &Event, marker: &str) -> Result<String> {
    signature
        .verify()
        .map_err(|_| "Invalid plugin release event ID or signature")?;
    if signature.kind != RELEASE_KIND || !signature.content.is_empty() {
        return Err("Plugin release must be a NIP-PS event with empty content".into());
    }
    for (key, expected) in [("x", digest.to_string()), ("t", marker.into())] {
        let values: Vec<&str> = signature
            .tags
            .iter()
            .filter_map(|tag| {
                let parts = tag.as_slice();
                (parts.first().map(String::as_str) == Some(key))
                    .then(|| (parts.len() == 2).then(|| parts[1].as_str()))
            })
            .collect::<Option<Vec<_>>>()
            .ok_or("Incomplete plugin release tag")?;
        if values.len() != 1 || values[0] != expected {
            return Err(format!("Invalid or ambiguous plugin release {key} tag"));
        }
    }
    Ok(signature.pubkey.to_hex())
}

pub fn sign_release(directory: &Path, key_text: &str) -> Result<String> {
    let bytes = imports::prepare_unsigned_artifact(directory)?;
    let secret = SecretKey::parse(key_text.trim()).map_err(|_| "Invalid signing key")?;
    let tags = [
        Tag::custom("x", [hash(&bytes).as_str()]),
        Tag::custom("t", [RELEASE_MARKER]),
    ];
    let event = EventBuilder::new(RELEASE_KIND, "")
        .tags(tags)
        .finalize(&Keys::new(secret))
        .map_err(err)?;
    let publisher = publisher(&bytes, &event)?;
    atomic_write(&directory.join("plugin.artifact.json"), &bytes)?;
    atomic_write(
        &directory.join("plugin.signature.json"),
        &serde_json::to_vec_pretty(&event).map_err(err)?,
    )?;
    Ok(publisher)
}

const POLICY_MARKER: &str = "buzz-managed-plugins-v2";

/// The hex public key that signed the managed plugin policy `bytes`, given its
/// detached signature: a signed kind 1064 event with empty content whose `x` tag is
/// the policy's SHA-256 and whose `t` tag is `buzz-managed-plugins-v2`.
pub fn policy_signer(bytes: &[u8], signature: &str) -> Result<String> {
    let event: Event = serde_json::from_str(signature)
        .map_err(|_| "Managed plugin policy signature is not a signed event")?;
    signer_for_hash(&hash(bytes), &event, POLICY_MARKER)
}

/// Signs the managed plugin policy at `policy` with `key_text` (nsec or hex), writing
/// its detached signature beside it. Returns the signer's hex public key, which a
/// build names as `BUZZ_BUILD_MANAGED_PLUGINS_SIGNER`.
pub fn sign_policy(policy: &Path, key_text: &str) -> Result<String> {
    let bytes = fs::read(policy).map_err(err)?;
    if bytes.len() as u64 > managed::MAX_BYTES {
        return Err("Managed plugin policy exceeds 256 KiB".into());
    }
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| "Managed plugin policy must be UTF-8".to_owned())?;
    managed::parse(text)?;
    let secret = SecretKey::parse(key_text.trim()).map_err(|_| "Invalid signing key")?;
    let event = EventBuilder::new(RELEASE_KIND, "")
        .tags([
            Tag::custom("x", [hash(&bytes).as_str()]),
            Tag::custom("t", [POLICY_MARKER]),
        ])
        .finalize(&Keys::new(secret))
        .map_err(err)?;
    let json = serde_json::to_vec(&event).map_err(err)?;
    let signer = policy_signer(&bytes, std::str::from_utf8(&json).map_err(err)?)?;
    atomic_write(&managed::signature_path(policy), &json)?;
    Ok(signer)
}

/// Sign with the desktop human identity without creating or exporting a credential.
pub fn sign_release_saved(directory: &Path) -> Result<String> {
    sign_release_from_store(directory, buzz_credential_store::find_human)
}

fn sign_release_from_store<K: AsRef<[u8]>>(
    directory: &Path,
    read: impl FnOnce() -> std::result::Result<K, buzz_credential_store::Error>,
) -> Result<String> {
    use buzz_credential_store::Error;
    let bytes = read().map_err(|error| match error {
        Error::Absent => "Set up your Buzz human identity in the desktop app before signing",
        Error::Denied => "Secure storage access was denied; unlock it and retry signing",
        Error::Busy => "Secure storage is busy; retry signing shortly",
        Error::Corrupt | Error::Ambiguous => {
            "Saved Buzz human identity is malformed; nothing was changed"
        }
        _ => "Saved Buzz human identity could not be read from secure storage",
    })?;
    sign_release(directory, saved_human_secret(bytes.as_ref())?)
}

/// The public key of the saved desktop human identity, without creating or exporting it.
/// The flag is false for failures worth retrying: no identity yet, or busy storage.
fn saved_human_publisher() -> (Result<String>, bool) {
    use buzz_credential_store::Error;
    let bytes = match buzz_credential_store::find_human() {
        Ok(bytes) => bytes,
        Err(error) => {
            let (reason, lasting) = match error {
                Error::Absent => ("No Buzz human identity is set up", false),
                Error::Busy => ("Secure storage is busy", false),
                Error::Denied => ("Secure storage access was denied", true),
                Error::Corrupt => ("Saved Buzz human identity is malformed", true),
                _ => (
                    "Saved Buzz human identity could not be read from secure storage",
                    true,
                ),
            };
            return (Err(reason.into()), lasting);
        }
    };
    let publisher = saved_human_secret(bytes.as_ref())
        .and_then(|text| SecretKey::parse(text).map_err(err))
        .map(|secret| Keys::new(secret).public_key().to_hex());
    (publisher, true)
}

fn saved_human_secret(bytes: &[u8]) -> Result<&str> {
    use bech32::{primitives::decode::CheckedHrpstring, Bech32};
    let text = std::str::from_utf8(bytes)
        .map_err(|_| "Saved Buzz human identity is malformed; nothing was changed")?
        .trim();
    if text.len() != 63
        || !(text.starts_with("nsec1") || text.starts_with("NSEC1"))
        || CheckedHrpstring::new::<Bech32>(text).is_err()
        || SecretKey::parse(text).is_err()
    {
        return Err("Saved Buzz human identity is malformed; nothing was changed".into());
    }
    Ok(text)
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub manifest: Manifest,
    pub source: &'static str,
    pub enabled: bool,
    pub update_checks: Option<bool>,
    pub revision: String,
    pub previous: Option<String>,
    pub has_signature: bool,
    pub rollback_blocked_reason: Option<&'static str>,
    pub reloadable: bool,
    pub update_source: Option<InstallSource>,
    pub error: Option<String>,
    pub publisher: Option<String>,
    pub readme_revision: Option<String>,
    pub icon_png_revision: Option<String>,
    pub icon_jpg_revision: Option<String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginContent {
    pub readme: Option<String>,
    pub icon_png: Option<String>,
    pub icon_jpg: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub profile: String,
    pub location: String,
    pub plugins: Vec<PluginInfo>,
}
#[derive(serde::Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum InstallationResult {
    Ready {
        catalog: Catalog,
        #[serde(rename = "externalPluginsPaused")]
        external_plugins_paused: bool,
        #[serde(skip_serializing_if = "managed::Managed::is_absent")]
        managed: managed::Managed,
    },
    Recovery {
        reason: String,
        #[serde(rename = "canReset")]
        can_reset: bool,
    },
}
/// The desktop app data folder a CLI targets by default: a debug CLI the
/// development app's, a release CLI the installed app's. Each refuses while the
/// app has yet to fill that folder from the installed app's older one: creating
/// it would stop the development copy, or leave both and stop the release move.
fn default_home() -> Result<PathBuf> {
    let data =
        dirs::data_dir().ok_or("Cannot determine application data directory; set BUZZODZ_HOME")?;
    let (home, older, open): (_, &[_], _) = if cfg!(debug_assertions) {
        (
            "xyz.block.buzz.desktop.dev",
            &["xyz.block.buzz.desktop", "dev.local.buzz.foundation"],
            "Development Buzz has not copied the installed app's storage yet. Run `just desktop` once",
        )
    } else {
        (
            "xyz.block.buzz.desktop",
            &["dev.local.buzz.foundation"],
            "Buzz has not moved its storage to its 1.0 folder yet. Open Buzz once",
        )
    };
    let home = data.join(home);
    if !home.exists() && older.iter().any(|old| data.join(old).exists()) {
        return Err(format!("{open}, then try again, or pass --home."));
    }
    Ok(home)
}
/// The plugins [`same_source::ENV`] lists. A value that lists nothing is reported once
/// per open, so a typo does not pass silently.
fn same_source_listed() -> BTreeSet<String> {
    let value = std::env::var_os(same_source::ENV);
    let listed = same_source::listed(value.as_deref());
    if listed.is_empty() && value.is_some_and(|value| !value.is_empty()) {
        eprintln!(
            "Ignoring {}: it must list plugin ids separated by commas, with no spaces",
            same_source::ENV
        );
    }
    listed
}
type CatalogSlots = BTreeMap<String, (String, Vec<secret_slots::SecretSlot>)>;

#[derive(Clone)]
pub struct Manager {
    home: PathBuf,
    root: PathBuf,
    profile: String,
    safe_mode: bool,
    existing_profile: bool,
    /// This build's agent gateway, which bundled grants follow.
    gateway: Option<&'static gateway::Native>,
    packaged_fetch: std::sync::Arc<std::sync::Mutex<managed::PackagedFetch>>,
    automatic: automatic::Session,
    same_source: same_source::Session,
    policy_signer: Option<String>,
    /// Told before management may take a plugin's authority; see [`Manager::on_retire`].
    retire: Option<credential_target::Retirement>,
    /// Told after it; see [`Manager::on_forget`].
    forgot: Option<credential_target::Forgotten>,
    /// The running Buzz, for manifests' `minBuzzVersion`. `None` refuses nothing.
    buzz_version: Option<BuzzVersion>,
    /// Only the current revision per plugin. Never used to authorize a request.
    catalog_slots: std::sync::Arc<std::sync::Mutex<CatalogSlots>>,
}
/// The `(slot, policy)` pairs a manifest's credential slots authorize.
fn slot_policies(manifest: &Manifest) -> Vec<(String, String)> {
    manifest
        .host
        .as_ref()
        .map_or_else(Vec::new, |host| secret_vault::policies(&host.secrets))
}
/// The plugin home [`Manager::from_env`] opens given `home`: `BUZZODZ_HOME`
/// when set, so the native app finds the same one.
pub fn env_home(home: Option<PathBuf>) -> Option<PathBuf> {
    std::env::var_os("BUZZODZ_HOME").map(PathBuf::from).or(home)
}
impl Manager {
    /// Host control-plane location that protected workers must not modify.
    pub fn storage_root(&self) -> &std::path::Path {
        &self.root
    }

    pub fn open(home: Option<PathBuf>, profile: &str, safe_mode: bool) -> Result<Self> {
        valid_id(profile)?;
        let home = match home.or_else(|| std::env::var_os("BUZZODZ_HOME").map(PathBuf::from)) {
            Some(home) => home,
            None => default_home()?,
        };
        if !home.is_absolute() {
            return Err("Plugin home must be an absolute path".into());
        }
        let root = home.join("profiles").join(profile);
        // Catalog reads created this folder even when no preferences were saved.
        let existing_profile = root.try_exists().map_err(err)?;
        Ok(Self {
            root,
            home,
            profile: profile.into(),
            safe_mode,
            existing_profile,
            gateway: agent_gateway(),
            packaged_fetch: Default::default(),
            automatic: Default::default(),
            same_source: same_source::Session::new(same_source_listed()),
            policy_signer: (!managed::PACKAGED_SIGNER.is_empty())
                .then(|| managed::PACKAGED_SIGNER.to_owned()),
            retire: None,
            forgot: None,
            buzz_version: None,
            catalog_slots: Default::default(),
        })
    }
    /// Refuse to install a plugin, or update, reload or roll one back, when its
    /// manifest needs a newer Buzz than `version`. The desktop passes its own version. Without
    /// one, as in the `buzzodz` CLI, or with one that does not parse, nothing is
    /// refused.
    pub fn with_buzz_version(mut self, version: &str) -> Self {
        self.buzz_version = BuzzVersion::app(version);
        self
    }
    /// Opens the environment's plugin home, else `home`: the desktop passes its own app data folder.
    pub fn from_env(home: Option<PathBuf>) -> Result<Self> {
        Self::open(
            env_home(home),
            &std::env::var("BUZZODZ_PROFILE").unwrap_or_else(|_| "default".into()),
            std::env::var("BUZZODZ_SAFE_MODE").as_deref() == Ok("1"),
        )
    }
    /// The managed plugin policy and how each recommendation stands in `catalog`.
    pub fn managed(&self, catalog: &Catalog) -> managed::Managed {
        let fetch = self.packaged_fetch.lock().map_or_else(
            |_| managed::PackagedFetch::Failed("Policy fetch state is unavailable".into()),
            |fetch| fetch.clone(),
        );
        let mut managed = managed::effective(
            &self.home,
            std::env::var_os(managed::PATH_ENV),
            (!managed::PACKAGED_URL.is_empty()).then_some((managed::PACKAGED_URL, &fetch)),
            self.policy_signer.as_deref(),
            catalog,
        );
        if let managed::Managed::Ready { automatic, .. } = &mut managed {
            *automatic = self.automatic.changes();
        }
        managed
    }
    /// The entry the policy has for `id` right now, read afresh.
    fn managed_entry(&self, id: &str) -> Option<managed::ManagedPlugin> {
        let empty = Catalog {
            profile: self.profile.clone(),
            location: String::new(),
            plugins: vec![],
        };
        match self.managed(&empty) {
            managed::Managed::Ready { plugins, .. } => plugins
                .into_iter()
                .map(|entry| entry.plugin)
                .find(|plugin| plugin.id == id),
            _ => None,
        }
    }
    /// Whether the policy has an entry for `id` right now, read afresh; `None` while Buzz
    /// can't tell, because the policy is loading, unavailable or invalid.
    fn managed_names(&self, id: &str) -> Option<bool> {
        let empty = Catalog {
            profile: self.profile.clone(),
            location: String::new(),
            plugins: vec![],
        };
        match self.managed(&empty) {
            managed::Managed::Ready { plugins, .. } => {
                Some(plugins.iter().any(|entry| entry.plugin.id == id))
            }
            managed::Managed::Absent => Some(false),
            _ => None,
        }
    }
    /// Installs and updates the policy's automatic entries that this run has not tried.
    /// Blocks on downloads and Git; another apply in progress makes this a no-op.
    pub fn apply_automatic(&self) -> Result<Vec<automatic::Change>> {
        automatic::apply(self, &automatic::fetch)
    }
    /// Whether [`Self::apply_automatic`] has anything to try for `managed`.
    pub fn automatic_due(&self, managed: &managed::Managed, catalog: &Catalog) -> bool {
        !self.external_plugins_paused() && automatic::due(&self.automatic, managed, catalog)
    }
    /// Updates the plugins listed in [`same_source::ENV`] from the source they were
    /// installed from, where no review is needed. Blocks on Git; another apply in progress
    /// makes this a no-op.
    pub fn apply_same_source_updates(&self) -> Result<Vec<automatic::Change>> {
        same_source::apply(self, &same_source::fetch)
    }
    /// The plugins with running agent work, which an update with no review would stop:
    /// [`Self::apply_same_source_updates`] leaves them until they are free.
    pub fn hold_same_source_updates(&self, plugins: BTreeSet<String>) {
        if let Ok(mut in_use) = self.same_source.in_use.lock() {
            *in_use = plugins;
        }
    }
    /// Whether [`Self::apply_same_source_updates`] has a listed plugin to read now.
    pub fn same_source_updates_due(&self, catalog: &Catalog) -> bool {
        !self.external_plugins_paused() && same_source::due(&self.same_source, catalog)
    }
    /// Files that decide what Buzz installs without review, which protected workers
    /// must not write: the policy file and the packaged policy's stored copy, each
    /// with its signature. The profile's own record lives under [`Self::storage_root`].
    pub fn managed_policy_paths(&self) -> Vec<PathBuf> {
        let mut policies: Vec<PathBuf> =
            managed::path(&self.home, std::env::var_os(managed::PATH_ENV))
                .into_iter()
                .collect();
        if !managed::PACKAGED_URL.is_empty() {
            policies.push(
                self.home
                    .join(managed::packaged_file_name(managed::PACKAGED_URL)),
            );
        }
        policies
            .into_iter()
            .flat_map(|path| [managed::signature_path(&path), path])
            .collect()
    }
    /// Repository access rules for Git imports, from the file beside the profile folders.
    pub fn repository_access(&self) -> access::AccessRules {
        access::load(&self.home, std::env::var_os(access::PATH_ENV))
    }
    /// Keeps a policy fetched from [`managed::PACKAGED_URL`], with the signature
    /// fetched beside it if any, when Buzz can use it.
    pub fn store_packaged_policy(&self, bytes: &[u8], signature: Option<&[u8]>) -> Result<bool> {
        // Under the registry lock, so an update with no review that checked the policy
        // under the lock saves before a new policy takes effect. Only when such updates
        // are on and the profile exists: storing a policy never creates a profile.
        let _lock = (!self.same_source.listed.is_empty() && self.root.exists())
            .then(|| self.lock())
            .transpose()?;
        let stored = managed::store_packaged(&self.home, managed::PACKAGED_URL, bytes, signature);
        self.record_packaged_fetch(stored.as_ref().map(|_| ()).map_err(Clone::clone));
        stored
    }
    /// Records a fetch that failed before Buzz could check the response.
    pub fn packaged_policy_failed(&self, reason: String) {
        self.record_packaged_fetch(Err(reason));
    }
    fn record_packaged_fetch(&self, outcome: std::result::Result<(), String>) {
        if let Ok(mut fetch) = self.packaged_fetch.lock() {
            *fetch = match outcome {
                Ok(()) => managed::PackagedFetch::Fetched,
                Err(reason) => managed::PackagedFetch::Failed(reason),
            };
        }
    }
    /// The plugin trust policy beside the profile folders, or `BUZZ_PLUGIN_TRUST`.
    pub fn trust(&self) -> trust::Trust {
        trust::load(&self.home, std::env::var_os(trust::PATH_ENV))
    }
    /// This profile's saved credentials, which management forgets by changing
    /// their incarnations under the registry lock, never touching the key store.
    fn credentials(&self) -> Result<secret_vault::Profile> {
        secret_vault::Profile::new(&self.home, &self.profile, &self.root)
            .map_err(|error| format!("Couldn't check saved credentials: {error}"))
    }
    /// The saved identity's publisher, read now if trusting `publisher` needs
    /// it, before any lock is taken. Checks under the commit locks use the
    /// result and never wait on secure storage; one that newly needs it there
    /// refuses.
    fn own_publisher_unlocked(&self, publisher: Option<&str>) -> impl Fn() -> Result<String> {
        let mut own = None;
        let _ = self.trust().check(publisher, || {
            let result = trust::own_publisher();
            own = Some(result.clone());
            result
        });
        move || {
            own.clone().unwrap_or_else(|| {
                Err("Plugin trust changed while it was checked; try again".into())
            })
        }
    }
    /// Forget `id`'s saved credentials before it gains authority: all of them
    /// unless it stays enabled, then those whose slot policy `next` changes.
    fn purge_before(
        &self,
        credentials: &secret_vault::Profile,
        id: &str,
        enabled: bool,
        next: &Manifest,
    ) -> Result<()> {
        let removing = |error| format!("Couldn't remove saved credentials: {error}");
        if !enabled {
            credentials.forget(Some(id)).map_err(removing)?;
        }
        credentials
            .authorize(id, &slot_policies(next))
            .map_err(removing)
    }
    fn lock(&self) -> Result<File> {
        fs::create_dir_all(&self.root).map_err(err)?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.root.join("registry.lock"))
            .map_err(err)?;
        file.lock().map_err(err)?;
        Ok(file)
    }
    fn read(&self) -> Result<Registry> {
        let path = self.root.join("registry.json");
        let mut r: Registry = match File::open(&path) {
            Ok(file) => serde_json::from_str(&read_file_limited(file)?).map_err(err)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Registry::default(),
            Err(error) => return Err(err(error)),
        };
        if r.version != 1 && r.version != 2 {
            return Err(
                "Unsupported settings version; use a compatible Buzz or recover settings".into(),
            );
        }
        let renamed = migrate_agent_flag::migrate(&mut r);
        // Only bundled settings move. An external install keeps its artifact and ID.
        let docs_enabled = r.bundled_overrides.remove("com.squareup.docs");
        if let Some(enabled) = docs_enabled {
            r.bundled_overrides
                .entry("buzz.docs".into())
                .or_insert(enabled);
        }
        let marker = self.root.join(CHOICES_ONLY);
        let migrate = !marker.try_exists().map_err(err)?;
        if migrate {
            keep_only_choices(&mut r, self.existing_profile);
        }
        // An install's on/off is a choice, so carry it over after the cleanup.
        // These shipped as installable plugins before being bundled. The bundled copy
        // replaces the installed one; a disabled install keeps the bundled copy off.
        for id in FORMERLY_INSTALLED {
            if let Some(old) = r.installed.remove(*id) {
                if !old.enabled {
                    r.bundled_overrides.entry((*id).into()).or_insert(false);
                }
            }
        }
        let mut retired = false;
        for (old_id, bundled_id) in RETIRED_INSTALLS {
            if let Some(old) = r.installed.remove(*old_id) {
                r.bundled_overrides
                    .entry((*bundled_id).into())
                    .or_insert(old.enabled);
                retired = true;
            }
        }
        // Unlike the retirements above, an organization's replacement may not be
        // bundled in every build sharing this profile, so the install is kept
        // on disk and only hidden here. Its on/off choice seeds the bundled
        // plugin's setting once; later changes to that setting win.
        for plugin in org_plugins() {
            for old_id in std::iter::once(&plugin.manifest.id).chain(&plugin.replaces) {
                if let Some(old) = r.installed.remove(old_id) {
                    if let std::collections::btree_map::Entry::Vacant(setting) =
                        r.bundled_overrides.entry(plugin.manifest.id.clone())
                    {
                        setting.insert(old.enabled);
                        retired = true;
                    }
                    r.superseded_installed.insert(old_id.clone(), old);
                }
            }
        }
        for (id, p) in &r.installed {
            p.manifest.validate()?;
            if *id != p.manifest.id || is_reserved(id) {
                return Err("Invalid installed plugin identity".into());
            }
            valid_hash(&p.current)?;
            if let Some(h) = &p.previous {
                valid_hash(h)?;
            }
        }
        let saved = if renamed {
            self.save(&r)?;
            true
        } else if migrate || retired || docs_enabled.is_some() {
            // Readable settings must remain usable when this cleanup cannot be
            // written. Later reads retry; explicit edits still fail.
            self.save(&r).is_ok()
        } else {
            false
        };
        if migrate && saved {
            let _ = atomic_write(&marker, b"");
        }
        // Grants `registry.json` cannot hold come back from beside each artifact,
        // so every reader of an install's manifest sees what it declares.
        for (id, installed) in r
            .installed
            .iter_mut()
            .chain(r.superseded_installed.iter_mut())
        {
            if let Some(host) = installed.manifest.host.as_mut() {
                host.agent_instruction_reads =
                    self.instruction_reads_path(id, &installed.current).exists();
                self.strip_unreviewed_agent_env(id, &installed.current, host);
            }
        }
        Ok(r)
    }
    fn save(&self, r: &Registry) -> Result<()> {
        let bytes = if r.superseded_installed.is_empty() {
            serde_json::to_vec_pretty(r)
        } else {
            let mut kept = r.clone();
            let superseded = std::mem::take(&mut kept.superseded_installed);
            for (id, old) in superseded {
                kept.installed.entry(id).or_insert(old);
            }
            serde_json::to_vec_pretty(&kept)
        }
        .map_err(err)?;
        if bytes.len() as u64 > LIMIT {
            return Err(
                "Plugin registry exceeds 8 MiB; reduce release metadata or remove plugins".into(),
            );
        }
        atomic_write(&self.root.join("registry.json"), &bytes)
    }
    /// The artifact's `minBuzzVersion`, kept beside it because `registry.json`
    /// cannot hold it (see `Installed`), so the catalog can report it cheaply.
    fn min_buzz_version_path(&self, id: &str, revision: &str) -> PathBuf {
        self.root
            .join("artifacts")
            .join(id)
            .join(format!("{revision}.min-buzz-version"))
    }
    /// Marks an artifact whose manifest grants `host.agentInstructionReads`,
    /// which `registry.json` cannot hold (see `Installed`).
    fn instruction_reads_path(&self, id: &str, revision: &str) -> PathBuf {
        self.root
            .join("artifacts")
            .join(id)
            .join(format!("{revision}.agent-instruction-reads"))
    }
    /// Marks an artifact whose `host.processes[].agentEnv` was installed on a
    /// Buzz build that discloses it; pre-existing installs lack this sidecar
    /// and stay without `agentEnv` until affirmatively reviewed.
    fn agent_env_path(&self, id: &str, revision: &str) -> PathBuf {
        self.root
            .join("artifacts")
            .join(id)
            .join(format!("{revision}.agent-env"))
    }
    fn strip_unreviewed_agent_env(&self, id: &str, revision: &str, host: &mut HostGrants) {
        if !self.agent_env_path(id, revision).exists() {
            for process in &mut host.processes {
                process.agent_env = false;
            }
        }
    }
    fn save_min_buzz_version(&self, manifest: &Manifest, revision: &str) -> Result<()> {
        // An artifact's revision is its hash, so an existing file is already right.
        if manifest
            .host
            .as_ref()
            .is_some_and(|host| host.agent_instruction_reads)
        {
            atomic_write(&self.instruction_reads_path(&manifest.id, revision), b"")?;
        }
        if manifest
            .host
            .as_ref()
            .is_some_and(|host| host.processes.iter().any(|process| process.agent_env))
        {
            atomic_write(&self.agent_env_path(&manifest.id, revision), b"")?;
        }
        match &manifest.min_buzz_version {
            Some(version) => atomic_write(
                &self.min_buzz_version_path(&manifest.id, revision),
                version.as_bytes(),
            ),
            None => Ok(()),
        }
    }
    fn saved_min_buzz_version(&self, id: &str, revision: &str) -> Option<String> {
        fs::read_to_string(self.min_buzz_version_path(id, revision))
            .ok()
            .filter(|version| BuzzVersion::release(version).is_some())
    }
    fn artifact_path(&self, id: &str, revision: &str) -> PathBuf {
        self.root
            .join("artifacts")
            .join(id)
            .join(format!("{revision}.json"))
    }
    fn artifact(&self, id: &str, revision: &str, signature: Option<&Event>) -> Result<Artifact> {
        self.artifact_trusting(id, revision, signature, trust::own_publisher)
    }
    /// [`Self::artifact`], with `own_publisher` naming the self-developed publisher.
    fn artifact_trusting(
        &self,
        id: &str,
        revision: &str,
        signature: Option<&Event>,
        own_publisher: impl FnOnce() -> Result<String>,
    ) -> Result<Artifact> {
        let artifact = self.read_artifact(id, revision)?;
        let publisher = verified_publisher(revision, signature)?;
        self.trust().check(publisher.as_deref(), own_publisher)?;
        Ok(artifact)
    }
    fn read_artifact(&self, id: &str, revision: &str) -> Result<Artifact> {
        valid_id(id)?;
        valid_hash(revision)?;
        let text = read_limited(&self.artifact_path(id, revision))?;
        if hash(text.as_bytes()) != revision {
            return Err(
                "Installed artifact failed its integrity check; reinstall or roll back".into(),
            );
        }
        let mut a: Artifact = serde_json::from_str(&text).map_err(err)?;
        a.manifest.validate()?;
        if a.manifest.id != id {
            return Err("Artifact identity mismatch".into());
        }
        if let Some(host) = a.manifest.host.as_mut() {
            self.strip_unreviewed_agent_env(id, revision, host);
        }
        Ok(a)
    }
    /// Only a network grant can have slots. Read them once per content hash,
    /// outside the registry and cache locks, rather than on every catalog poll.
    fn restore_slots(&self, id: &str, revision: &str, host: &mut HostGrants) -> Result<()> {
        if host.network_origins.is_empty() {
            return Ok(());
        }
        if let Some((saved, slots)) = self.catalog_slots.lock().map_err(err)?.get(id) {
            if saved == revision {
                host.secrets.clone_from(slots);
                return Ok(());
            }
        }
        let manifest = self.read_artifact(id, revision)?.manifest;
        host.secrets = manifest.host.unwrap_or_default().secrets;
        self.catalog_slots
            .lock()
            .map_err(err)?
            .insert(id.to_owned(), (revision.to_owned(), host.secrets.clone()));
        Ok(())
    }
    pub fn external_plugins_paused(&self) -> bool {
        self.safe_mode
    }
    pub fn catalog(&self) -> Result<Catalog> {
        let lock = self.lock()?;
        let registry = self.read()?;
        let bundled = bundled_manifests_for(self.gateway);
        // A bundled plugin starts enabled, and a new build changes its slots,
        // without a management action, so its policies are recorded here.
        // Best effort, like disabling: the catalog stays readable.
        let declared: Vec<_> = bundled
            .iter()
            .filter(|manifest| bundled_enabled(&registry, &manifest.id))
            .map(|manifest| (manifest.id.clone(), slot_policies(manifest)))
            .collect();
        let recorded = self.credentials().and_then(|credentials| {
            let error = |error| format!("Couldn't check saved credentials: {error}");
            credentials.authorize_declared(&declared).map_err(error)
        });
        // A change here may have forgotten a credential.
        let _forgetting = matches!(recorded, Ok(true))
            .then(|| credential_target::Forgetting(self.forgot.clone()));
        if let Err(error) = recorded {
            eprintln!("buzz: {error}");
        }
        drop(lock);
        self.catalog_slots
            .lock()
            .map_err(err)?
            .retain(|id, (revision, _)| {
                registry
                    .installed
                    .get(id)
                    .is_some_and(|p| p.current == *revision)
            });
        let mut plugins: Vec<PluginInfo> = bundled
            .into_iter()
            .map(|manifest| {
                let enabled = bundled_enabled(&registry, &manifest.id);
                PluginInfo {
                    manifest,
                    source: "bundled",
                    enabled,
                    update_checks: None,
                    revision: "bundled".into(),
                    previous: None,
                    has_signature: false,
                    rollback_blocked_reason: None,
                    reloadable: false,
                    update_source: None,
                    error: None,
                    publisher: None,
                    readme_revision: None,
                    icon_png_revision: None,
                    icon_jpg_revision: None,
                }
            })
            .collect();
        let trust = self.trust();
        for (id, p) in registry.installed {
            // Catalog polling stays cheap; verify content hashes before enabling/loading.
            let has_signature = p.current_signature.is_some();
            let rollback_blocked_reason =
                ((signatures_required() || has_signature || trust.is_restricted())
                    && p.previous.is_some()
                    && p.previous_signature.is_none())
                .then_some(SIGNED_ROLLBACK_ERROR);
            let mut error = fs::metadata(self.artifact_path(&id, &p.current))
                .map_err(err)
                .err();
            let publisher = if error.is_none() {
                match verified_publisher(&p.current, p.current_signature.as_ref()) {
                    Ok(key) => {
                        // An untrusted publisher stays listed: it is the key to register.
                        error = trust.check(key.as_deref(), trust::own_publisher).err();
                        key
                    }
                    Err(reason) => {
                        error = Some(reason);
                        None
                    }
                }
            } else {
                None
            };
            let mut manifest = Manifest {
                min_buzz_version: self.saved_min_buzz_version(&id, &p.current),
                ..p.manifest
            };
            if let Some(host) = &mut manifest.host {
                if let Err(reason) = self.restore_slots(&id, &p.current, host) {
                    error.get_or_insert(reason);
                }
            }
            // The frontend does not load a plugin the catalog reports an error for.
            if error.is_none() {
                error = needs_newer_buzz(
                    &manifest.name,
                    manifest.min_buzz_version.as_deref(),
                    self.buzz_version,
                    "run",
                );
            }
            plugins.push(PluginInfo {
                manifest,
                source: "external",
                enabled: p.enabled,
                update_checks: p.update_checks,
                revision: p.current,
                previous: p.previous,
                has_signature,
                rollback_blocked_reason,
                reloadable: matches!(&p.current_source, Some(InstallSource::Folder(_))),
                update_source: p.current_source,
                error,
                publisher,
                readme_revision: p.readme_revision,
                icon_png_revision: p.icon_png_revision,
                icon_jpg_revision: p.icon_jpg_revision,
            });
        }
        Ok(Catalog {
            profile: self.profile.clone(),
            location: self.root.display().to_string(),
            plugins,
        })
    }
    pub fn install(&self, directory: &Path) -> Result<Catalog> {
        let source = ReloadSource::folder(directory.canonicalize().map_err(err)?, ".".into())?;
        self.install_artifact(
            &prepare_artifact(directory)?,
            Some(InstallSource::Folder(source)),
        )
    }
    fn install_artifact(
        &self,
        release: &Release,
        source: Option<InstallSource>,
    ) -> Result<Catalog> {
        self.install_artifact_if(release, source, |_| Ok(Some(false)), || Ok(()))?;
        self.catalog()
    }
    /// Installs `release` only if `check` allows it given the registry as it is under
    /// the lock: `None` refuses, `Some(true)` also turns the plugin on in the same
    /// write. `committed` runs after the registry is saved, still under the lock.
    /// Returns whether it installed.
    fn install_artifact_if(
        &self,
        release: &Release,
        source: Option<InstallSource>,
        check: impl FnOnce(&Registry) -> Result<Option<bool>>,
        committed: impl FnOnce() -> Result<()>,
    ) -> Result<bool> {
        let bytes = &release.bytes;
        let artifact = release.artifact()?;
        let own = self.own_publisher_unlocked(release.publisher().as_deref());
        self.trust().check(release.publisher().as_deref(), &own)?;
        let manifest = artifact.manifest.clone();
        manifest.check_buzz_version(self.buzz_version)?;
        let readme_revision = artifact.readme_revision();
        let icon_png_revision = icon_revision(artifact.icon_png.as_deref());
        let icon_jpg_revision = icon_revision(artifact.icon_jpg.as_deref());
        let revision = hash(bytes);
        let _forgetting = self.retire(Retire::Plugin(&manifest.id));
        let credentials = self.credentials()?;
        // Every check passes under the lock before any saved credential goes.
        let _lock = self.lock()?;
        let mut registry = self.read()?;
        let Some(enable) = check(&registry)? else {
            return Ok(false);
        };
        self.trust().check(release.publisher().as_deref(), &own)?;
        let old = registry.installed.get(&manifest.id);
        if let Some(old) = old {
            if let Some(previous) = &old.current_signature {
                let previous_publisher = publisher_for_hash(&old.current, previous)?;
                if release.publisher().as_deref() != Some(previous_publisher.as_str()) {
                    return Err("Publisher changed or signed plugin became unsigned; remove and reinstall to change publisher".into());
                }
            }
        }
        let enabled_before = old.is_some_and(|p| p.enabled);
        self.purge_before(&credentials, &manifest.id, enabled_before, &manifest)?;
        let old = registry.installed.get(&manifest.id);
        let (previous, previous_source) = old.map_or((None, None), |p| {
            if p.current == revision {
                (p.previous.clone(), p.previous_source.clone())
            } else {
                (Some(p.current.clone()), p.current_source.clone())
            }
        });
        let enabled = enable || old.is_some_and(|p| p.enabled);
        let update_checks = old.and_then(|p| p.update_checks);
        let previous_signature = old.and_then(|p| {
            if p.current == revision {
                p.previous_signature.clone()
            } else {
                p.current_signature.clone()
            }
        });
        atomic_write(&self.artifact_path(&manifest.id, &revision), bytes)?;
        self.save_min_buzz_version(&manifest, &revision)?;
        registry.installed.insert(
            manifest.id.clone(),
            Installed {
                manifest,
                current: revision,
                current_signature: release.signature.clone(),
                current_source: source,
                previous,
                previous_signature,
                previous_source,
                enabled,
                update_checks,
                readme_revision,
                icon_png_revision,
                icon_jpg_revision,
            },
        );
        self.save(&registry)?;
        committed()?;
        Ok(true)
    }
    pub fn change(&self, action: &str, id: &str) -> Result<Catalog> {
        valid_id(id)?;
        if BUILT_IN.contains(&id) {
            return Err("Built-in conversation features cannot be managed as plugins".into());
        }
        let _forgetting = matches!(action, "enable" | "disable" | "remove" | "rollback")
            .then(|| self.retire(Retire::Plugin(id)));
        // The release an enable or rollback would run, read before any lock
        // only to resolve its publisher; the commit below checks it again.
        let candidate = match action {
            "enable" | "rollback" if !is_bundled(id) => {
                let _lock = self.lock()?;
                let registry = self.read()?;
                registry.installed.get(id).and_then(|p| match action {
                    "rollback" => p
                        .previous
                        .clone()
                        .map(|r| (r, p.previous_signature.clone())),
                    _ => Some((p.current.clone(), p.current_signature.clone())),
                })
            }
            _ => None,
        };
        let publisher = candidate.and_then(|(revision, signature)| {
            verified_publisher(&revision, signature.as_ref())
                .ok()
                .flatten()
        });
        let own = self.own_publisher_unlocked(publisher.as_deref());
        let credentials = self.credentials();
        // Disabling and removing go ahead even if this fails: every later
        // activation forgets first.
        let revoke = || {
            let credentials = credentials.as_ref().map_err(Clone::clone)?;
            credentials
                .forget(Some(id))
                .map_err(|error| format!("Couldn't remove saved credentials: {error}"))
        };
        let authorized = |enabled: bool, manifest: &Manifest| {
            let credentials = credentials.as_ref().map_err(Clone::clone)?;
            self.purge_before(credentials, id, enabled, manifest)
        };
        let mut incomplete = None;
        {
            // Every check passes under the lock before any saved credential goes.
            let _lock = self.lock()?;
            let mut registry = self.read()?;
            if is_bundled(id) {
                match action {
                    "enable" => {
                        let manifest = bundled_manifests_for(self.gateway)
                            .into_iter()
                            .find(|manifest| manifest.id == id)
                            .ok_or("Plugin is not bundled")?;
                        authorized(bundled_enabled(&registry, id), &manifest)?;
                        registry.bundled_overrides.insert(id.into(), true);
                    }
                    "disable" => {
                        if id == "buzz.channels" {
                            return Err("Channels is required and cannot be disabled".into());
                        }
                        incomplete = revoke().err();
                        registry.bundled_overrides.insert(id.into(), false);
                    }
                    _ => return Err("Bundled pages can only be enabled or disabled".into()),
                }
            } else {
                let p = registry
                    .installed
                    .get_mut(id)
                    .ok_or("Plugin is not installed")?;
                match action {
                    "enable" => {
                        let artifact = self.artifact_trusting(
                            id,
                            &p.current,
                            p.current_signature.as_ref(),
                            &own,
                        )?;
                        authorized(p.enabled, &artifact.manifest)?;
                        p.enabled = true;
                    }
                    "disable" => {
                        incomplete = revoke().err();
                        p.enabled = false;
                    }
                    "enable-update-checks" | "disable-update-checks" => {
                        if p.manifest.updates.is_none()
                            || !matches!(
                                p.current_source,
                                Some(InstallSource::Git(_) | InstallSource::Folder(_))
                            )
                        {
                            return Err("This plugin does not support update checks".into());
                        }
                        p.update_checks = Some(action == "enable-update-checks");
                    }
                    "remove" => {
                        // A failed receipt must leave the installed plugin's credentials intact.
                        automatic::remember_removal(self, id)?;
                        incomplete = revoke().err();
                        registry.installed.remove(id);
                    }
                    "rollback" => {
                        let previous = p.previous.clone().ok_or("No previous revision")?;
                        if (signatures_required()
                            || p.current_signature.is_some()
                            || self.trust().is_restricted())
                            && p.previous_signature.is_none()
                        {
                            return Err(SIGNED_ROLLBACK_ERROR.into());
                        }
                        let a = self.artifact_trusting(
                            id,
                            &previous,
                            p.previous_signature.as_ref(),
                            &own,
                        )?;
                        a.manifest.check_buzz_version(self.buzz_version)?;
                        authorized(p.enabled, &a.manifest)?;
                        // Recorded first, so a Roll back Buzz kept is never undone by a later
                        // update with no review.
                        same_source::remember_roll_back(self, id, &p.current)?;
                        p.current = previous;
                        p.current_signature = p.previous_signature.take();
                        p.current_source = p.previous_source.take();
                        p.previous = None;
                        p.readme_revision = a.readme_revision();
                        p.icon_png_revision = icon_revision(a.icon_png.as_deref());
                        p.icon_jpg_revision = icon_revision(a.icon_jpg.as_deref());
                        p.manifest = a.manifest;
                    }
                    _ => return Err("Unknown management action".into()),
                }
            }
            self.save(&registry)?;
            if action == "remove" {
                // Commit removal first. A cleanup failure cannot re-enable the plugin.
                let path = self.root.join("artifacts").join(id);
                if path.exists() {
                    fs::remove_dir_all(path)
                        .map_err(|e| format!("Plugin removed, but artifact cleanup failed: {e}"))?;
                }
            }
        }
        if let Some(error) = incomplete {
            let done = if action == "remove" {
                "removed"
            } else {
                "disabled"
            };
            return Err(format!("Plugin {done}, but {}", error.to_lowercase()));
        }
        self.catalog()
    }
    pub fn reload(&self, id: &str) -> Result<Catalog> {
        self.reload_with_commit_hook(id, false, || {})
    }
    /// Reload a folder installation without changing its enabled state.
    /// An enabled plugin is replaced by the app's catalog observer.
    /// Changed host access is accepted without review, so this is for the
    /// operator's CLI; Settings uses `reload`, which keeps the review step.
    pub fn reload_live(&self, id: &str) -> Result<Catalog> {
        self.reload_with_commit_hook(id, true, || {})
    }
    fn reload_with_commit_hook(
        &self,
        id: &str,
        live: bool,
        before_commit: impl FnOnce(),
    ) -> Result<Catalog> {
        valid_id(id)?;
        if is_reserved(id) {
            return Err("Bundled plugins cannot be reloaded from disk".into());
        }
        let _forgetting = self.retire(Retire::Plugin(id));
        let (current, source, mut granted, enabled) = {
            let _lock = self.lock()?;
            let registry = self.read()?;
            let plugin = registry
                .installed
                .get(id)
                .ok_or("Plugin is not installed")?;
            if plugin.enabled && !live {
                return Err("Disable the plugin before reloading it from disk".into());
            }
            let source = plugin
                .current_source
                .clone()
                .ok_or("Plugin was not installed from a reloadable folder")?;
            (
                plugin.current.clone(),
                source,
                plugin.manifest.host.clone().unwrap_or_default(),
                plugin.enabled,
            )
        };
        let release = prepare_reload_artifact(&source)?;
        let artifact = release.artifact()?;
        let own = self.own_publisher_unlocked(release.publisher().as_deref());
        self.trust().check(release.publisher().as_deref(), &own)?;
        let manifest = artifact.manifest.clone();
        manifest.check_buzz_version(self.buzz_version)?;
        let readme_revision = artifact.readme_revision();
        let icon_png_revision = icon_revision(artifact.icon_png.as_deref());
        let icon_jpg_revision = icon_revision(artifact.icon_jpg.as_deref());
        if manifest.id != id {
            return Err("Reloaded plugin manifest ID changed; import it as a new plugin".into());
        }
        if !live {
            self.restore_slots(id, &current, &mut granted)?;
            if effective_grants(manifest.host.clone().unwrap_or_default())
                != effective_grants(granted)
            {
                return Err("Host access changed; use Load from folder to review it".into());
            }
        }
        let revision = hash(&release.bytes);
        before_commit();
        let credentials = self.credentials()?;
        {
            // Every check passes under the lock before any saved credential goes.
            let _lock = self.lock()?;
            let mut registry = self.read()?;
            let plugin = registry
                .installed
                .get_mut(id)
                .ok_or("Plugin is not installed")?;
            if plugin.enabled && !live {
                return Err("Disable the plugin before reloading it from disk".into());
            }
            if plugin.current != current
                || plugin.current_source.as_ref() != Some(&source)
                || plugin.enabled != enabled
            {
                return Err("Plugin changed while reload was reading from disk; try again".into());
            }
            if let Some(previous) = &plugin.current_signature {
                if release.publisher().as_deref()
                    != Some(publisher_for_hash(&plugin.current, previous)?.as_str())
                {
                    return Err("Publisher changed or signed plugin became unsigned; remove and reinstall to change publisher".into());
                }
            }
            self.trust().check(release.publisher().as_deref(), &own)?;
            self.purge_before(&credentials, id, enabled, &manifest)?;
            let (previous, previous_source) = if plugin.current == revision {
                (plugin.previous.clone(), plugin.previous_source.clone())
            } else {
                (Some(plugin.current.clone()), plugin.current_source.clone())
            };
            let previous_signature = if plugin.current == revision {
                plugin.previous_signature.clone()
            } else {
                plugin.current_signature.clone()
            };
            atomic_write(&self.artifact_path(&manifest.id, &revision), &release.bytes)?;
            self.save_min_buzz_version(&manifest, &revision)?;
            plugin.manifest = manifest;
            plugin.current = revision;
            plugin.current_signature = release.signature;
            plugin.current_source = Some(source);
            plugin.previous = previous;
            plugin.previous_signature = previous_signature;
            plugin.previous_source = previous_source;
            plugin.readme_revision = readme_revision;
            plugin.icon_png_revision = icon_png_revision;
            plugin.icon_jpg_revision = icon_jpg_revision;
            self.save(&registry)?;
        }
        self.catalog()
    }
    pub fn module(&self, id: &str, revision: &str) -> Result<String> {
        Ok(self.current_artifact(id, revision)?.code)
    }
    /// Read inert package content only when a details surface asks for it. This does not
    /// execute the plugin or add its potentially large content to the polled catalog.
    pub fn content(&self, id: &str, revision: &str) -> Result<PluginContent> {
        valid_id(id)?;
        valid_hash(revision)?;
        let _lock = self.lock()?;
        let registry = self.read()?;
        let plugin = registry
            .installed
            .get(id)
            .ok_or("Plugin is not installed")?;
        if plugin.current != revision {
            return Err("Plugin was updated; refresh the catalog".into());
        }
        let artifact = self.artifact(id, revision, plugin.current_signature.as_ref())?;
        Ok(PluginContent {
            readme: artifact.readme,
            icon_png: artifact.icon_png,
            icon_jpg: artifact.icon_jpg,
        })
    }
    pub fn host_grants(&self, id: &str, revision: &str) -> Result<HostGrants> {
        if revision == "bundled" {
            let plugin = self
                .catalog()?
                .plugins
                .into_iter()
                .find(|plugin| {
                    plugin.source == "bundled" && plugin.manifest.id == id && plugin.enabled
                })
                .ok_or("Bundled plugin is disabled or unavailable")?;
            return Ok(plugin.manifest.host.unwrap_or_default());
        }
        Ok(self
            .current_artifact(id, revision)?
            .manifest
            .host
            .unwrap_or_default())
    }
    fn current_artifact(&self, id: &str, revision: &str) -> Result<Artifact> {
        if self.safe_mode {
            return Err("External plugins are disabled in safe mode".into());
        }
        let _lock = self.lock()?;
        let r = self.read()?;
        let p = r.installed.get(id).ok_or("Plugin is not installed")?;
        if !p.enabled || p.current != revision {
            return Err("Plugin was disabled or updated; refresh the catalog".into());
        }
        let artifact = self.artifact(id, revision, p.current_signature.as_ref())?;
        if let Err(reason) = artifact
            .manifest
            .check_buzz_version_to_run(self.buzz_version)
        {
            // A copy installed before Buzz saved the minimum beside it: save it now,
            // so the catalog reports why and the frontend stops trying to load it.
            let _ = self.save_min_buzz_version(&artifact.manifest, revision);
            return Err(reason);
        }
        Ok(artifact)
    }
    pub fn recover(&self) -> Result<Catalog> {
        let _forgetting = self.retire(Retire::All);
        {
            // Recovered plugins start over without any saved credential.
            let credentials = self.credentials()?;
            let _lock = self.lock()?;
            let path = self.root.join("registry.json");
            if path.exists() {
                let mut backup = tempfile::Builder::new()
                    .prefix("registry-backup-")
                    .suffix(".json")
                    .tempfile_in(&self.root)
                    .map_err(err)?;
                std::io::copy(&mut File::open(&path).map_err(err)?, &mut backup).map_err(err)?;
                backup.as_file().sync_all().map_err(err)?;
                backup.keep().map_err(err)?;
            }
            credentials
                .forget(None)
                .map_err(|error| format!("Couldn't remove saved credentials: {error}"))?;
            self.save(&Registry::default())?;
            atomic_write(&self.root.join(CHOICES_ONLY), b"")?;
        }
        self.catalog()
    }
}
impl Release {
    fn artifact(&self) -> Result<Artifact> {
        if self.bytes.len() as u64 > LIMIT {
            return Err("Plugin artifact exceeds 8 MiB".into());
        }
        let artifact: Artifact = serde_json::from_slice(&self.bytes).map_err(err)?;
        artifact.manifest.validate()?;
        validate_readme(artifact.readme.as_deref())?;
        validate_icon(
            decode_icon(artifact.icon_png.as_deref())?.as_deref(),
            image::ImageFormat::Png,
        )?;
        validate_icon(
            decode_icon(artifact.icon_jpg.as_deref())?.as_deref(),
            image::ImageFormat::Jpeg,
        )?;
        if is_reserved(&artifact.manifest.id) || artifact.code.trim().is_empty() {
            return Err("Invalid plugin artifact".into());
        }
        if let Some(signature) = &self.signature {
            if serde_json::to_vec(signature).map_err(err)?.len() > 64 * 1024 {
                return Err("Plugin release signature exceeds 64 KiB".into());
            }
        }
        verified_publisher(&hash(&self.bytes), self.signature.as_ref())?;
        Ok(artifact)
    }
    fn validate(&self) -> Result<Manifest> {
        Ok(self.artifact()?.manifest)
    }
    fn publisher(&self) -> Option<String> {
        self.signature.as_ref().map(|event| event.pubkey.to_hex())
    }
}
fn prepare_artifact(directory: &Path) -> Result<Release> {
    let root =
        cap_std::fs::Dir::open_ambient_dir(directory, cap_std::ambient_authority()).map_err(err)?;
    imports::read_package(&root, Path::new("."))
}
pub fn release_manifest(directory: &Path) -> Result<Manifest> {
    prepare_artifact(directory)?.validate()
}
/// The single-file artifact a URL source serves, and its SHA-256: the exact bytes Buzz
/// installs. A release signature is not part of it.
pub fn pack_release(directory: &Path) -> Result<(Manifest, Vec<u8>, String)> {
    let release = prepare_artifact(directory)?;
    let manifest = release.validate()?;
    let digest = hash(&release.bytes);
    Ok((manifest, release.bytes, digest))
}
fn prepare_reload_artifact(source: &InstallSource) -> Result<Release> {
    let InstallSource::Folder(source) = source else {
        return Err("Plugin was not installed from a reloadable folder".into());
    };
    let read = || {
        let relative = validate_candidate_path(&source.path)?;
        if !fs::symlink_metadata(&source.root)
            .map_err(err)?
            .file_type()
            .is_dir()
        {
            return Err("Reload source root must be a regular folder".into());
        }
        let mut directory =
            cap_std::fs::Dir::open_ambient_dir(&source.root, cap_std::ambient_authority())
                .map_err(err)?;
        for part in relative.iter() {
            directory = directory.open_dir_nofollow(part).map_err(err)?;
        }
        imports::read_package(&directory, Path::new("."))
    };
    read().map_err(|reason| source.read_error(reason))
}
fn validate_candidate_path(path: &str) -> Result<PathBuf> {
    // Recorded paths are lossless folder identities; spaces are part of valid names.
    if path.is_empty() {
        return Err("Reload source path is empty".into());
    }
    if path == "." {
        return Ok(PathBuf::new());
    }
    let path = Path::new(path);
    if !path.is_relative() {
        return Err("Reload source path must be relative".into());
    }
    let mut relative = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::Normal(part) => relative.push(part),
            _ => return Err("Reload source path must stay inside its folder".into()),
        }
    }
    if relative.as_os_str().is_empty() {
        return Err("Reload source path is empty".into());
    }
    Ok(relative)
}
#[cfg(test)]
fn artifact_from_text(manifest: &str, code: String) -> Result<Vec<u8>> {
    artifact_from_parts(manifest, code, None, None, None)
}
fn artifact_from_parts(
    manifest: &str,
    code: String,
    readme: Option<String>,
    icon_png: Option<Vec<u8>>,
    icon_jpg: Option<Vec<u8>>,
) -> Result<Vec<u8>> {
    let manifest: Manifest = serde_json::from_str(manifest).map_err(err)?;
    manifest.validate()?;
    if is_reserved(&manifest.id) {
        return Err("Cannot replace a bundled plugin".into());
    }
    if code.trim().is_empty() {
        return Err("Plugin module is empty".into());
    }
    validate_readme(readme.as_deref())?;
    validate_icon(icon_png.as_deref(), image::ImageFormat::Png)?;
    validate_icon(icon_jpg.as_deref(), image::ImageFormat::Jpeg)?;
    let bytes = serde_json::to_vec(&Artifact {
        manifest,
        code,
        readme,
        icon_png: icon_png.map(|bytes| BASE64.encode(bytes)),
        icon_jpg: icon_jpg.map(|bytes| BASE64.encode(bytes)),
    })
    .map_err(err)?;
    if bytes.len() as u64 > LIMIT {
        return Err("Plugin artifact exceeds 8 MiB".into());
    }
    Ok(bytes)
}

fn validate_readme(readme: Option<&str>) -> Result<()> {
    if readme.is_some_and(|value| value.len() > MAX_README_BYTES) {
        return Err("README.md exceeds 256 KiB".into());
    }
    Ok(())
}

fn icon_reader(
    bytes: &[u8],
    format: image::ImageFormat,
) -> image::ImageReader<std::io::Cursor<&[u8]>> {
    let mut reader = image::ImageReader::with_format(std::io::Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_ICON_DIMENSION);
    limits.max_image_height = Some(MAX_ICON_DIMENSION);
    limits.max_alloc = Some(16 * 1024 * 1024);
    reader.limits(limits);
    reader
}

fn validate_icon(icon: Option<&[u8]>, format: image::ImageFormat) -> Result<()> {
    let Some(bytes) = icon else { return Ok(()) };
    let (name, kind) = match format {
        image::ImageFormat::Png => ("icon.png", "PNG"),
        image::ImageFormat::Jpeg => ("icon.jpg", "JPEG"),
        _ => return Err("Unsupported plugin icon format".into()),
    };
    if bytes.len() > MAX_ICON_BYTES {
        return Err(format!("{name} exceeds 1 MiB"));
    }
    if image::guess_format(bytes).ok() != Some(format) {
        return Err(format!("{name} must be a {kind} image"));
    }
    // Apply limits before parsing even the header: compressed PNG metadata can
    // expand independently of pixel dimensions.
    let decoded = icon_reader(bytes, format).decode().map_err(|_| {
        format!("{name} must be a valid {kind} image within dimensions and allocation limits")
    })?;
    let (width, height) = (decoded.width(), decoded.height());
    if width == 0
        || height == 0
        || width > MAX_ICON_DIMENSION
        || height > MAX_ICON_DIMENSION
        || u64::from(width) * u64::from(height) > MAX_ICON_PIXELS
    {
        return Err(format!(
            "{name} dimensions must be 1–4096 pixels per side and at most 1,048,576 pixels"
        ));
    }
    Ok(())
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn valid_hash(s: &str) -> Result<()> {
    if s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        Ok(())
    } else {
        Err("Invalid artifact revision".into())
    }
}
fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn read_limited(path: &Path) -> Result<String> {
    if !fs::symlink_metadata(path)
        .map_err(err)?
        .file_type()
        .is_file()
    {
        return Err("Plugin files must be regular files, not symbolic links".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(err)?;
    if !file.metadata().map_err(err)?.is_file() {
        return Err("Plugin files must be regular files".into());
    }
    read_file_limited(file)
}
fn read_file_limited(file: File) -> Result<String> {
    let mut text = String::new();
    file.take(LIMIT + 1)
        .read_to_string(&mut text)
        .map_err(err)?;
    if text.len() as u64 > LIMIT {
        return Err("File exceeds 8 MiB".into());
    }
    Ok(text)
}
/// Host access with defaults filled in, so equal access compares equal however the
/// manifest spells it. The stored manifest keeps its own representation.
fn effective_grants(mut grants: HostGrants) -> HostGrants {
    for command in &mut grants.commands {
        command.max_output_bytes = Some(
            command
                .max_output_bytes
                .unwrap_or(DEFAULT_HOST_COMMAND_OUTPUT_BYTES),
        );
    }
    grants
}
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or("Missing parent directory")?;
    fs::create_dir_all(parent).map_err(err)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(err)?;
    temp.write_all(bytes).map_err(err)?;
    temp.as_file().sync_all().map_err(err)?;
    publish(temp, path)?;
    #[cfg(unix)]
    File::open(parent).map_err(err)?.sync_all().map_err(err)?;
    Ok(())
}

#[cfg(not(windows))]
fn publish(temp: tempfile::NamedTempFile, path: &Path) -> Result<()> {
    temp.persist(path).map(drop).map_err(err)
}

/// A credential target keeps `registry.json` open to pin the file it checked, and
/// Windows refuses tempfile's plain replace while any handle is open. The standard
/// library's rename falls back to a POSIX-semantics replace, which leaves such a
/// handle on the old file, and still refuses a read-only destination.
#[cfg(windows)]
fn publish(temp: tempfile::NamedTempFile, path: &Path) -> Result<()> {
    // `keep` makes it an ordinary file, as `persist` would, and ends tempfile's own
    // cleanup, so a failed rename removes the temporary name here. A failed `keep`
    // hands the file back to tempfile, which removes it.
    let (file, temp_path) = temp.keep().map_err(err)?;
    drop(file);
    fs::rename(&temp_path, path).map_err(|error| {
        let _ = fs::remove_file(&temp_path);
        err(error)
    })
}

#[cfg(test)]
mod tests {
    use super::{
        artifact_from_text, bundled_manifests, enabled_by_default, secret_vault,
        validate_candidate_path, BuzzVersion, Manager, Manifest, Release,
        MAX_HOST_COMMAND_OUTPUT_BYTES,
    };
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::Path;
    use std::sync::Arc;

    /// A credential vault for `manager`'s home, at a native location in it,
    /// with fake keys and the baseline read now.
    fn test_vault(manager: &Manager) -> secret_vault::Vault {
        let custodian =
            secret_vault::Custodian::new(&manager.home, "buzz-test", secret_vault::Build::Debug)
                .unwrap();
        let custody = custodian.custody().unwrap();
        secret_vault::Vault::open(
            secret_vault::home_id(&manager.home).unwrap(),
            custodian,
            Arc::new(secret_vault::tests::FakeKeys::default()),
            custody,
        )
    }
    fn sign_source(directory: &Path) {
        super::sign_release(directory, &"01".repeat(32)).unwrap();
    }

    pub(super) fn rerun_with_signatures_required(test: &str) -> bool {
        if std::env::var("BUZZ_REQUIRE_PLUGIN_SIGNATURES").as_deref() == Ok("1") {
            return false;
        }
        // Keep the launch policy isolated from parallel tests in this process.
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--nocapture"])
            .env("BUZZ_REQUIRE_PLUGIN_SIGNATURES", "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        true
    }

    #[test]
    fn compressed_png_profile_is_bounded_before_header_decode() {
        use image::{ImageDecoder as _, ImageEncoder as _};
        use std::io::Write as _;
        let mut png = vec![];
        image::codecs::png::PngEncoder::new(&mut png)
            .write_image(&[0, 0, 0, 0], 1, 1, image::ExtendedColorType::Rgba8)
            .unwrap();
        let mut compressed = flate2::write::ZlibEncoder::new(vec![], flate2::Compression::best());
        for _ in 0..32 {
            compressed.write_all(&[0; 1024 * 1024]).unwrap();
        }
        let mut profile = b"profile\0\0".to_vec();
        profile.extend(compressed.finish().unwrap());
        let mut chunk = (profile.len() as u32).to_be_bytes().to_vec();
        chunk.extend(b"iCCP");
        chunk.extend(profile);
        let crc = crc32fast::hash(&chunk[4..]);
        chunk.extend(crc.to_be_bytes());
        png.splice(33..33, chunk); // Immediately after IHDR, before IDAT.
        assert!(png.len() < super::MAX_ICON_BYTES);

        // png ignores an over-budget optional profile. Verify it was discarded,
        // rather than inflated and retained, by the same bounded reader used in
        // validation. Removing the reader limits makes this assertion fail.
        let mut decoder = super::icon_reader(&png, image::ImageFormat::Png)
            .into_decoder()
            .unwrap();
        assert!(decoder.icc_profile().unwrap().is_none());
        super::validate_icon(Some(&png), image::ImageFormat::Png).unwrap();
    }

    #[test]
    fn native_catalog_matches_desktop_bundles() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/bundled");
        let index = fs::read_to_string(format!("{root}/index.ts")).unwrap();
        let mut dirs = BTreeMap::new();
        for line in index.lines() {
            if let Some(rest) = line.strip_prefix("import ") {
                if let Some((name, path)) = rest.split_once(" from \"./") {
                    if let Some(dir) = path.strip_suffix("/manifest.json\";") {
                        dirs.insert(name.to_string(), dir.to_string());
                    }
                }
            }
        }
        let mut expected = BTreeMap::new();
        for entry in index.split("manifest: { ...").skip(1) {
            let name = entry.split(',').next().unwrap();
            let default = entry
                .split("enabledByDefault: ")
                .nth(1)
                .unwrap()
                .starts_with("true");
            let manifest =
                fs::read_to_string(format!("{root}/{}/manifest.json", dirs[name])).unwrap();
            let manifest: Manifest = serde_json::from_str(&manifest).unwrap();
            expected.insert(manifest.id, default);
        }
        // `...orgPlugins` adds org.json's, which org.ts gives code.
        for plugin in super::org_plugins() {
            expected.insert(plugin.manifest.id, plugin.enabled_by_default);
        }
        let native: BTreeMap<String, bool> = bundled_manifests()
            .into_iter()
            .map(|manifest| {
                let default = enabled_by_default(&manifest.id);
                (manifest.id, default)
            })
            .collect();
        assert_eq!(native, expected);

        let features =
            fs::read_to_string(format!("{root}/../app/conversation-features.ts")).unwrap();
        let manifests: BTreeMap<_, _> = features
            .lines()
            .filter_map(|line| {
                let (name, path) = line
                    .strip_prefix("import ")?
                    .split_once(" from \"../bundled/")?;
                let dir = path.strip_suffix("/manifest.json\";")?;
                let manifest = fs::read_to_string(format!("{root}/{dir}/manifest.json")).unwrap();
                let manifest: Manifest = serde_json::from_str(&manifest).unwrap();
                Some((name, manifest.id))
            })
            .collect();
        let mut host_ids: Vec<_> = features
            .split("manifest: { ...")
            .skip(1)
            .map(|entry| manifests[entry.split(',').next().unwrap()].to_string())
            .collect();
        // A feature whose manifest is written out names its id by a constant.
        let constants = fs::read_to_string(format!("{root}/../plugins/review-access.ts")).unwrap();
        host_ids.extend(features.lines().filter_map(|line| {
            let constant = line.trim().strip_prefix("id: ")?.trim_end_matches(',');
            let declaration = format!("export const {constant} = \"");
            let value = constants
                .lines()
                .find_map(|line| line.strip_prefix(&declaration))?;
            Some(value.trim_end_matches("\";").to_string())
        }));
        host_ids.sort_unstable();
        let mut reserved_ids: Vec<_> = super::BUILT_IN.iter().map(|id| id.to_string()).collect();
        reserved_ids.sort_unstable();
        assert_eq!(reserved_ids, host_ids);
    }

    #[test]
    fn prebuilt_artifacts_cannot_claim_built_in_conversation_ids() {
        for id in ["buzz.emoji", "buzz.mentions", "buzz.plugin-requests"] {
            let release = Release {
                bytes: serde_json::to_vec(&serde_json::json!({
                    "manifest": { "id": id, "name": "Reserved feature", "apiVersion": 1 },
                    "code": "export function apply() {}"
                }))
                .unwrap(),
                signature: None,
            };
            assert_eq!(
                release.artifact().err().as_deref(),
                Some("Invalid plugin artifact")
            );
        }
    }

    #[test]
    fn retired_plugin_ids_cannot_be_installed_from_folders_or_artifacts() {
        for old_id in super::RETIRED_INSTALLS
            .iter()
            .map(|&(id, _)| id)
            .chain(["buzz.pairing"])
        {
            let release = Release {
                bytes: serde_json::to_vec(&serde_json::json!({
                    "manifest": { "id": old_id, "name": "Retired", "apiVersion": 1 },
                    "code": "export function apply() {}"
                }))
                .unwrap(),
                signature: None,
            };
            assert_eq!(
                release.artifact().err().as_deref(),
                Some("Invalid plugin artifact")
            );

            let source = tempfile::tempdir().unwrap();
            fs::write(
                source.path().join("manifest.json"),
                format!(r#"{{"id":"{old_id}","name":"Retired","apiVersion":1}}"#),
            )
            .unwrap();
            fs::write(
                source.path().join("plugin.js"),
                "export function apply() {}",
            )
            .unwrap();
            let home = tempfile::tempdir().unwrap();
            let manager = Manager::open(Some(home.path().into()), "retired", false).unwrap();
            assert!(manager.install(source.path()).is_err());
            assert!(manager
                .catalog()
                .unwrap()
                .plugins
                .iter()
                .all(|plugin| plugin.manifest.id != old_id));
            assert!(
                !manager.storage_root().join("registry.json").exists()
                    || !fs::read_to_string(manager.storage_root().join("registry.json"))
                        .unwrap()
                        .contains(old_id)
            );
        }
    }

    #[test]
    fn legacy_manifest_and_code_artifacts_remain_compatible() {
        let source = tempfile::tempdir().unwrap();
        fs::write(
            source.path().join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1}"#,
        )
        .unwrap();
        fs::write(
            source.path().join("plugin.js"),
            "export function apply() {}",
        )
        .unwrap();
        sign_source(source.path());
        let release = super::prepare_artifact(source.path()).unwrap();
        let artifact = release.artifact().unwrap();
        assert_eq!(artifact.manifest.id, "example.page");
        assert!(artifact.readme.is_none());
        assert!(artifact.icon_png.is_none());
        assert!(artifact.icon_jpg.is_none());
    }

    #[test]
    fn saved_human_identity_signs_importable_release_without_storage_fallback() {
        use buzz_credential_store::Error;
        use nostr::{
            key::{Keys, SecretKey},
            nips::nip19::ToBech32,
        };

        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("dist");
        fs::create_dir(&source).unwrap();
        fs::write(
            source.join("manifest.json"),
            r#"{"id":"example.saved","name":"Saved","apiVersion":1}"#,
        )
        .unwrap();
        fs::write(source.join("plugin.js"), "export const saved = true;").unwrap();
        for (error, expected) in [
            (Error::Absent, "Set up your Buzz human identity"),
            (Error::Denied, "access was denied"),
            (Error::Busy, "busy"),
            (Error::Corrupt, "malformed"),
            (Error::Unavailable, "could not be read"),
        ] {
            assert!(
                super::sign_release_from_store(&source, || Err::<Vec<u8>, _>(error))
                    .unwrap_err()
                    .contains(expected)
            );
            assert!(!source.join("plugin.artifact.json").exists());
        }
        for invalid in [
            b"not-an-nsec".to_vec(),
            vec![0xff],
            SecretKey::generate().to_secret_hex().into_bytes(),
        ] {
            assert!(super::sign_release_from_store(&source, || Ok(invalid))
                .unwrap_err()
                .contains("malformed"));
            assert!(!source.join("plugin.artifact.json").exists());
        }

        let key = SecretKey::generate();
        let nsec = key.to_bech32().unwrap();
        let publisher = super::sign_release_from_store(&source, || Ok(nsec.into_bytes())).unwrap();
        assert_eq!(publisher, Keys::new(key).public_key().to_hex());
        let event: nostr::event::Event =
            serde_json::from_slice(&fs::read(source.join("plugin.signature.json")).unwrap())
                .unwrap();
        assert_eq!(event.kind, super::RELEASE_KIND);
        assert_eq!(event.content, "");
        assert_eq!(event.tags.len(), 2);
        let prepared = crate::imports::prepare_folder(&source).unwrap();
        assert_eq!(
            prepared.preview.candidates[0].publisher.as_deref(),
            Some(publisher.as_str())
        );
        let home = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(home.path().into()), "test", false).unwrap();
        let path = prepared.preview.candidates[0].path.clone();
        let installed = prepared
            .install(&manager, &prepared.preview.token, &path)
            .unwrap();
        let plugin = installed
            .plugins
            .iter()
            .find(|p| p.manifest.id == "example.saved")
            .unwrap();
        assert_eq!(plugin.publisher.as_deref(), Some(publisher.as_str()));
        manager.change("enable", "example.saved").unwrap();
        assert!(manager
            .module("example.saved", &plugin.revision)
            .unwrap()
            .contains("saved = true"));
    }

    #[test]
    fn persisted_missing_or_invalid_signatures_block_execution_and_host_access() {
        if rerun_with_signatures_required(
            "tests::persisted_missing_or_invalid_signatures_block_execution_and_host_access",
        ) {
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        fs::write(
            source.path().join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1,"host":{"files":true}}"#,
        )
        .unwrap();
        fs::write(
            source.path().join("plugin.js"),
            "export function apply() {}",
        )
        .unwrap();
        sign_source(source.path());
        let manager = Manager::open(Some(home.path().into()), "test", false).unwrap();
        manager.install(source.path()).unwrap();
        manager.change("enable", "example.page").unwrap();
        let original = manager.read().unwrap();
        let revision = original.installed["example.page"].current.clone();
        assert!(manager.module("example.page", &revision).is_ok());

        for missing in [true, false] {
            let mut registry = manager.read().unwrap();
            let installed = registry.installed.get_mut("example.page").unwrap();
            installed.current_signature =
                original.installed["example.page"].current_signature.clone();
            if missing {
                installed.current_signature = None;
            } else {
                installed.current_signature.as_mut().unwrap().content = "altered".into();
            }
            manager.save(&registry).unwrap();
            let reopened = Manager::open(Some(home.path().into()), "test", false).unwrap();
            let catalog = reopened.catalog().unwrap();
            let plugin = catalog
                .plugins
                .iter()
                .find(|p| p.manifest.id == "example.page")
                .unwrap();
            assert!(plugin.enabled, "retain the user's setting for repair");
            assert!(plugin.error.is_some());
            assert!(plugin.publisher.is_none());
            let expected = if missing {
                super::UNSIGNED_PLUGIN_ERROR
            } else {
                "Invalid plugin release event ID or signature"
            };
            assert_eq!(plugin.error.as_deref(), Some(expected));
            assert_eq!(
                reopened.module("example.page", &revision).err().as_deref(),
                Some(expected)
            );
            assert_eq!(
                reopened.content("example.page", &revision).err().as_deref(),
                Some(expected)
            );
            assert_eq!(
                reopened
                    .host_grants("example.page", &revision)
                    .err()
                    .as_deref(),
                Some(expected)
            );
            assert_eq!(
                reopened.change("enable", "example.page").err().as_deref(),
                Some(expected)
            );
        }
        manager.change("disable", "example.page").unwrap();
        manager.change("remove", "example.page").unwrap();
        manager.install(source.path()).unwrap();
        manager.change("enable", "example.page").unwrap();
        assert!(manager.module("example.page", &revision).is_ok());
    }

    #[test]
    fn unsigned_legacy_installation_can_be_replaced_with_a_signed_release() {
        if rerun_with_signatures_required(
            "tests::unsigned_legacy_installation_can_be_replaced_with_a_signed_release",
        ) {
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        fs::write(
            source.path().join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1}"#,
        )
        .unwrap();
        fs::write(
            source.path().join("plugin.js"),
            "export function apply() {}",
        )
        .unwrap();
        sign_source(source.path());
        let manager = Manager::open(Some(home.path().into()), "test", false).unwrap();
        manager.install(source.path()).unwrap();
        manager.change("enable", "example.page").unwrap();
        let mut registry = manager.read().unwrap();
        let installed = registry.installed.get_mut("example.page").unwrap();
        installed.current_signature = None;
        installed.previous = Some(installed.current.clone());
        installed.previous_signature = None;
        manager.save(&registry).unwrap();

        let catalog = manager.catalog().unwrap();
        let plugin = catalog
            .plugins
            .iter()
            .find(|p| p.manifest.id == "example.page")
            .unwrap();
        assert_eq!(
            plugin.rollback_blocked_reason,
            Some(super::SIGNED_ROLLBACK_ERROR)
        );
        assert_eq!(
            manager.change("rollback", "example.page").err().as_deref(),
            Some(super::SIGNED_ROLLBACK_ERROR)
        );
        let original_revision = plugin.revision.clone();
        let checked = serde_json::to_value(
            super::imports::check_saved_folder(&manager, "example.page").unwrap(),
        )
        .unwrap();
        assert_eq!(checked["revision"], original_revision);
        assert!(checked["publisher"].as_str().is_some());
        let prepared = super::imports::prepare_saved_folder(&manager, "example.page").unwrap();
        assert!(manager.module("example.page", &original_revision).is_err());
        let repaired = prepared
            .install(&manager, &prepared.preview.token, ".")
            .unwrap();
        let plugin = repaired
            .plugins
            .iter()
            .find(|p| p.manifest.id == "example.page")
            .unwrap();
        assert_eq!(plugin.revision, original_revision);
        assert!(plugin.enabled);
        assert!(plugin.error.is_none());
        assert!(plugin.publisher.is_some());
        assert!(manager.module("example.page", &plugin.revision).is_ok());
    }

    #[test]
    fn release_requires_valid_event_and_exact_artifact_bytes() {
        use super::{publisher, RELEASE_KIND, RELEASE_MARKER};
        use nostr::{
            event::{EventBuilder, FinalizeEvent, Kind, Tag},
            key::Keys,
        };
        let bytes = artifact_from_text(
            r#"{"id":"example.page","name":"Example","apiVersion":1}"#,
            "export const code = 1".into(),
        )
        .unwrap();
        let key = Keys::generate();
        let tags = || {
            vec![
                Tag::custom("x", [super::hash(&bytes)]),
                Tag::custom("t", [RELEASE_MARKER]),
            ]
        };
        let sign = |tags| {
            EventBuilder::new(RELEASE_KIND, "")
                .tags(tags)
                .finalize(&key)
                .unwrap()
        };
        let good = sign(tags());
        assert_eq!(publisher(&bytes, &good).unwrap(), good.pubkey.to_hex());
        let mut extra = tags();
        extra.push(Tag::custom("note", ["not authoritative"]));
        assert_eq!(
            publisher(&bytes, &sign(extra)).unwrap(),
            good.pubkey.to_hex()
        );
        for kind in [Kind::FileMetadata, Kind::TextNote] {
            let wrong_kind = EventBuilder::new(kind, "")
                .tags(tags())
                .finalize(&key)
                .unwrap();
            assert!(publisher(&bytes, &wrong_kind).is_err());
        }
        let nonempty = EventBuilder::new(RELEASE_KIND, "not empty")
            .tags(tags())
            .finalize(&key)
            .unwrap();
        assert!(publisher(&bytes, &nonempty).is_err());
        for altered in [
            artifact_from_text(
                r#"{"id":"example.page","name":"Changed","apiVersion":1}"#,
                "export const code = 1".into(),
            )
            .unwrap(),
            artifact_from_text(
                r#"{"id":"example.page","name":"Example","apiVersion":1}"#,
                "export const code = 2".into(),
            )
            .unwrap(),
        ] {
            assert!(publisher(&altered, &good).is_err());
        }
        let mut bad_id = good.clone();
        bad_id.id = "00".repeat(32).parse().unwrap();
        assert!(publisher(&bytes, &bad_id).is_err());
        let other = EventBuilder::new(RELEASE_KIND, "")
            .tags(tags())
            .finalize(&Keys::generate())
            .unwrap();
        let mut bad_sig = good.clone();
        bad_sig.sig = other.sig;
        assert!(publisher(&bytes, &bad_sig).is_err());
        for invalid in [
            {
                let mut t = tags();
                t.pop();
                t
            },
            {
                let mut t = tags();
                t.remove(0);
                t
            },
            {
                let mut t = tags();
                t[0] = Tag::custom("x", ["00".repeat(32)]);
                t
            },
            {
                let mut t = tags();
                t[0] = Tag::custom("x", [super::hash(&bytes).to_uppercase()]);
                t
            },
            {
                let mut t = tags();
                t[1] = Tag::custom("t", ["wrong-purpose"]);
                t
            },
            {
                let mut t = tags();
                t.push(t[0].clone());
                t
            },
            {
                let mut t = tags();
                t.push(t[1].clone());
                t
            },
            {
                let mut t = tags();
                t[0] = Tag::custom("x", [super::hash(&bytes), String::new()]);
                t
            },
            {
                let mut t = tags();
                t[1] = Tag::custom("t", Vec::<String>::new());
                t
            },
        ] {
            assert!(publisher(&bytes, &sign(invalid)).is_err());
        }
    }

    #[test]
    fn update_check_choices_survive_reinstall_update_rollback_and_restart() {
        let folder = tempfile::tempdir().unwrap();
        // Folder installs follow the same update-check choice as Git installs.
        for source in [
            super::InstallSource::Git(super::GitSource {
                repository: "https://example.com/plugins.git".into(),
                reference: "main".into(),
                path: ".".into(),
                commit: None,
            }),
            super::InstallSource::Folder(
                super::ReloadSource::folder(folder.path().into(), ".".into()).unwrap(),
            ),
        ] {
            update_check_choices_persist(Some(source));
        }
    }

    fn update_check_choices_persist(source: Option<super::InstallSource>) {
        let temp = tempfile::tempdir().unwrap();
        let open = || Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let manager = open();
        let directory = tempfile::tempdir().unwrap();
        let release = |policy: Option<bool>| {
            let mut manifest = serde_json::json!({
                "id": "example.updates", "name": "Updates", "apiVersion": 1
            });
            if let Some(default_enabled) = policy {
                manifest["updates"] = serde_json::json!({"defaultEnabled": default_enabled});
            }
            fs::write(directory.path().join("manifest.json"), manifest.to_string()).unwrap();
            fs::write(
                directory.path().join("plugin.js"),
                "export function apply() {}",
            )
            .unwrap();
            sign_source(directory.path());
            super::prepare_artifact(directory.path()).unwrap()
        };
        let installed = |manager: &Manager| {
            manager
                .catalog()
                .unwrap()
                .plugins
                .into_iter()
                .find(|plugin| plugin.manifest.id == "example.updates")
                .unwrap()
        };
        manager
            .install_artifact(&release(None), source.clone())
            .unwrap();
        assert_eq!(installed(&manager).update_checks, None);
        assert!(manager
            .change("enable-update-checks", "example.updates")
            .is_err());
        for default_enabled in [false, true] {
            manager
                .install_artifact(&release(Some(default_enabled)), source.clone())
                .unwrap();
            assert_eq!(
                installed(&manager)
                    .manifest
                    .updates
                    .unwrap()
                    .default_enabled,
                default_enabled
            );
            for (action, expected) in [
                ("enable-update-checks", true),
                ("disable-update-checks", false),
            ] {
                manager.change(action, "example.updates").unwrap();
                manager
                    .install_artifact(&release(Some(default_enabled)), source.clone())
                    .unwrap();
                assert_eq!(installed(&open()).update_checks, Some(expected));
                manager
                    .install_artifact(&release(Some(!default_enabled)), source.clone())
                    .unwrap();
                assert_eq!(installed(&open()).update_checks, Some(expected));
                manager.change("rollback", "example.updates").unwrap();
                assert_eq!(installed(&open()).update_checks, Some(expected));
                assert!(!installed(&manager).enabled);
            }
        }
        manager.change("remove", "example.updates").unwrap();
        manager
            .install_artifact(&release(Some(true)), source)
            .unwrap();
        assert_eq!(installed(&open()).update_checks, None);
    }

    #[test]
    fn validates_discovery_metadata_and_old_manifests() {
        let old: Manifest =
            serde_json::from_str(r#"{"id":"example.page","name":"Example","apiVersion":1}"#)
                .unwrap();
        assert_eq!(old.description, None);
        assert_eq!(old.discovery, None);
        assert!(old.validate().is_ok());
        assert_eq!(
            serde_json::to_value(&old).unwrap(),
            serde_json::json!({"id":"example.page","name":"Example","apiVersion":1})
        );

        let manifest = serde_json::json!({
            "id": "example.page",
            "name": "Example",
            "apiVersion": 1,
            "description": "Reconcile invoices without leaving Buzz.",
            "discovery": {
                "category": "finance",
                "tags": ["accounting", "invoices"],
                "futureDisplayHint": true
            }
        });
        let parsed: Manifest = serde_json::from_value(manifest).unwrap();
        assert!(parsed.validate().is_ok());
        assert_eq!(
            parsed.description.as_deref(),
            Some("Reconcile invoices without leaving Buzz.")
        );
        assert_eq!(
            parsed.discovery.as_ref().unwrap().category.as_deref(),
            Some("finance")
        );
        assert_eq!(
            parsed.discovery.as_ref().unwrap().tags,
            ["accounting", "invoices"]
        );
        assert!(!serde_json::to_string(&parsed)
            .unwrap()
            .contains("futureDisplayHint"));

        for description in ["".into(), "   ".into(), "x".repeat(281)] {
            let mut invalid = parsed.clone();
            invalid.description = Some(description);
            assert!(invalid.validate().is_err());
        }
        for category in ["", "Finance", "finance_tools"] {
            let mut invalid = parsed.clone();
            invalid.discovery.as_mut().unwrap().category = Some(category.into());
            assert!(invalid.validate().is_err());
        }
        let mut duplicate = parsed.clone();
        duplicate.discovery.as_mut().unwrap().tags = vec!["finance".into(), "finance".into()];
        assert!(duplicate.validate().is_err());
        let mut too_many = parsed.clone();
        too_many.discovery.as_mut().unwrap().tags =
            (0..17).map(|index| format!("tag-{index}")).collect();
        assert!(too_many.validate().is_err());

        let unknown_top_level = serde_json::json!({
            "id": "example.page",
            "name": "Example",
            "apiVersion": 1,
            "futureSecurityField": true
        });
        assert!(serde_json::from_value::<Manifest>(unknown_top_level).is_err());
    }

    #[test]
    fn discovery_tags_accept_readable_text_and_preserve_display_spelling() {
        let text = serde_json::json!({
            "id": "example.page", "name": "Example", "apiVersion": 1,
            "discovery": {
                "category": "finance",
                "tags": ["Programming Language", "  Café  Tools  ", "编程", "C++", "🛠️"]
            }
        });
        let manifest: Manifest = serde_json::from_value(text.clone()).unwrap();
        assert!(manifest.validate().is_ok());
        assert_eq!(serde_json::to_value(&manifest).unwrap(), text);
        let bytes = artifact_from_text(&text.to_string(), "export const code = 1".into()).unwrap();
        let artifact: super::Artifact = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(artifact.manifest, manifest);

        for tag in ["x".repeat(80), "é".repeat(40)] {
            let mut valid = manifest.clone();
            valid.discovery.as_mut().unwrap().tags = vec![tag];
            assert!(valid.validate().is_ok());
        }
        for tag in [
            "".into(),
            "   ".into(),
            "\u{a0}".into(),
            "x".repeat(81),
            "é".repeat(41),
            "Programming\nLanguage".into(),
            "Programming\tLanguage".into(),
            "Bad\0Tag".into(),
            "Bad\u{7f}Tag".into(),
        ] {
            let mut invalid = manifest.clone();
            invalid.discovery.as_mut().unwrap().tags = vec![tag];
            assert!(invalid.validate().is_err());
        }
        for pair in [
            ["Programming Language", "programming language"],
            ["Programming Language", "  Programming   Language  "],
            ["Programming Language", "Programming\u{a0}Language"],
            ["Café", "CAFÉ"],
        ] {
            let mut duplicate = manifest.clone();
            duplicate.discovery.as_mut().unwrap().tags = pair.map(String::from).to_vec();
            assert!(duplicate.validate().is_err());
        }
    }

    #[test]
    fn validates_private_folders_and_env_folders() {
        let manifest = |id: &str, host: serde_json::Value| -> Manifest {
            serde_json::from_value(serde_json::json!({
                "id": id, "name": "Example", "apiVersion": 1, "host": host
            }))
            .unwrap()
        };
        let bundled = |host| manifest("buzz.codex", host);
        let process = |names: serde_json::Value| {
            serde_json::json!({"processes": [{
                "id": "agent", "program": "agent",
                "managed": {"dir": "agent", "envFolders": names}
            }]})
        };
        let writes = |folders: serde_json::Value| serde_json::json!({"files": true, "fileWrites": true, "privateFolders": folders});
        assert!(bundled(writes(serde_json::json!(["agent-home"])))
            .validate()
            .is_ok());
        assert!(bundled(serde_json::json!({"fileWrites": true}))
            .validate()
            .is_err());
        assert!(
            bundled(serde_json::json!({"files": true, "privateFolders": ["agent-home"]}))
                .validate()
                .is_err()
        );
        assert!(bundled(writes(serde_json::json!(["../home"])))
            .validate()
            .is_err());
        assert!(bundled(process(serde_json::json!(["AGENT_HOME"])))
            .validate()
            .is_ok());
        assert!(bundled(process(serde_json::json!(["agent_home"])))
            .validate()
            .is_err());
        // Will's call: only a bundled plugin writes files, names private
        // folders or reads a folder variable.
        for host in [
            serde_json::json!({"files": true, "fileWrites": true}),
            writes(serde_json::json!(["agent-home"])),
            process(serde_json::json!(["AGENT_HOME"])),
        ] {
            assert_eq!(
                manifest("example.page", host)
                    .validate()
                    .unwrap_err()
                    .to_string(),
                "Only a bundled plugin can write files or name private folders"
            );
        }
    }

    #[test]
    fn a_chosen_process_is_bundled_only_with_no_other_program_source() {
        let manifest = |id: &str, process: serde_json::Value| -> Manifest {
            serde_json::from_value(serde_json::json!({
                "id": id, "name": "Example", "apiVersion": 1,
                "host": {"processes": [process]}
            }))
            .unwrap()
        };
        let chosen = serde_json::json!({"id": "harness", "program": "harness", "chosen": true});
        assert!(manifest("buzz.acp", chosen.clone()).validate().is_ok());
        assert_eq!(
            manifest("example.page", chosen)
                .validate()
                .unwrap_err()
                .to_string(),
            "Only a bundled plugin can run a program its caller names"
        );
        for extra in [
            serde_json::json!({"bundled": true}),
            serde_json::json!({"args": ["--flag"]}),
            serde_json::json!({"managed": {"dir": "harness"}}),
            serde_json::json!({"artifact": {"path": "/opt/harness", "sha256": "a".repeat(64)}}),
        ] {
            let mut process =
                serde_json::json!({"id": "harness", "program": "harness", "chosen": true});
            process
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            assert!(manifest("buzz.acp", process).validate().is_err());
        }
    }

    #[test]
    fn validates_host_declarations_and_old_manifests() {
        let old: Manifest =
            serde_json::from_str(r#"{"id":"example.page","name":"Example","apiVersion":1}"#)
                .unwrap();
        assert_eq!(old.host, None);
        assert!(old.validate().is_ok());
        assert!(!serde_json::to_string(&old).unwrap().contains("host"));
        let manifest = serde_json::json!({
            "id": "example.page", "name": "Example", "apiVersion": 1,
            "host": {
                "commands": [{"id":"status","program":"example-cli","args":["status"]}],
                "networkOrigins": ["https://api.example.com"]
            }
        });
        assert!(artifact_from_text(&manifest.to_string(), "export const x = 1".into()).is_ok());
        let old: Manifest = serde_json::from_value(manifest.clone()).unwrap();
        assert_eq!(
            old.host.as_ref().unwrap().commands[0].max_output_bytes,
            None
        );
        assert_eq!(serde_json::to_value(&old).unwrap(), manifest);
        assert!(!old.host.as_ref().unwrap().managed_files);
        let mut managed = manifest.clone();
        managed["host"]["managedFiles"] = serde_json::json!(false);
        let parsed: Manifest = serde_json::from_value(managed.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), manifest);
        managed["host"]["managedFiles"] = serde_json::json!(true);
        let parsed: Manifest = serde_json::from_value(managed.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), managed);
        assert_ne!(
            artifact_from_text(&manifest.to_string(), "export const x = 1".into()).unwrap(),
            artifact_from_text(&managed.to_string(), "export const x = 1".into()).unwrap()
        );
        managed["host"]["managedFiles"] = serde_json::json!("true");
        assert!(serde_json::from_value::<Manifest>(managed).is_err());
        assert!(!old.host.as_ref().unwrap().public_images);
        let mut images = manifest.clone();
        images["host"]["publicImages"] = serde_json::json!(false);
        let parsed: Manifest = serde_json::from_value(images.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), manifest);
        images["host"]["publicImages"] = serde_json::json!(true);
        let parsed: Manifest = serde_json::from_value(images.clone()).unwrap();
        assert!(parsed.host.as_ref().unwrap().public_images);
        assert_eq!(serde_json::to_value(&parsed).unwrap(), images);
        assert_ne!(
            artifact_from_text(&manifest.to_string(), "export const x = 1".into()).unwrap(),
            artifact_from_text(&images.to_string(), "export const x = 1".into()).unwrap()
        );
        images["host"]["publicImages"] = serde_json::json!("true");
        assert!(serde_json::from_value::<Manifest>(images).is_err());
        assert!(!old.host.as_ref().unwrap().public_pages);
        let mut pages = manifest.clone();
        pages["host"]["publicPages"] = serde_json::json!(false);
        let parsed: Manifest = serde_json::from_value(pages.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), manifest);
        pages["host"]["publicPages"] = serde_json::json!(true);
        let parsed: Manifest = serde_json::from_value(pages.clone()).unwrap();
        assert!(parsed.host.as_ref().unwrap().public_pages);
        assert_eq!(serde_json::to_value(&parsed).unwrap(), pages);
        assert_ne!(
            artifact_from_text(&manifest.to_string(), "export const x = 1".into()).unwrap(),
            artifact_from_text(&pages.to_string(), "export const x = 1".into()).unwrap()
        );
        pages["host"]["publicPages"] = serde_json::json!("true");
        assert!(serde_json::from_value::<Manifest>(pages).is_err());
        assert!(!old.host.as_ref().unwrap().webhook_gateway);
        let mut gateway = manifest.clone();
        gateway["host"]["webhookGateway"] = serde_json::json!(false);
        let parsed: Manifest = serde_json::from_value(gateway.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), manifest);
        gateway["host"]["webhookGateway"] = serde_json::json!(true);
        let parsed: Manifest = serde_json::from_value(gateway.clone()).unwrap();
        assert!(parsed.host.as_ref().unwrap().webhook_gateway);
        assert_eq!(serde_json::to_value(&parsed).unwrap(), gateway);
        assert_ne!(
            artifact_from_text(&manifest.to_string(), "export const x = 1".into()).unwrap(),
            artifact_from_text(&gateway.to_string(), "export const x = 1".into()).unwrap()
        );
        gateway["host"]["webhookGateway"] = serde_json::json!("true");
        assert!(serde_json::from_value::<Manifest>(gateway).is_err());
        assert!(!old.host.as_ref().unwrap().device_setting_writes);
        let mut writes = manifest.clone();
        writes["host"]["deviceSettingWrites"] = serde_json::json!(false);
        let parsed: Manifest = serde_json::from_value(writes.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), manifest);
        writes["host"]["deviceSettingWrites"] = serde_json::json!(true);
        let parsed: Manifest = serde_json::from_value(writes.clone()).unwrap();
        assert!(parsed.host.as_ref().unwrap().device_setting_writes);
        assert_eq!(serde_json::to_value(&parsed).unwrap(), writes);
        assert_ne!(
            artifact_from_text(&manifest.to_string(), "export const x = 1".into()).unwrap(),
            artifact_from_text(&writes.to_string(), "export const x = 1".into()).unwrap()
        );
        writes["host"]["deviceSettingWrites"] = serde_json::json!("true");
        assert!(serde_json::from_value::<Manifest>(writes).is_err());
        assert!(!old.host.as_ref().unwrap().agent_instruction_reads);
        let mut reads = manifest.clone();
        reads["host"]["agentInstructionReads"] = serde_json::json!(false);
        let parsed: Manifest = serde_json::from_value(reads.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), manifest);
        reads["host"]["agentInstructionReads"] = serde_json::json!(true);
        let parsed: Manifest = serde_json::from_value(reads.clone()).unwrap();
        assert!(parsed.host.as_ref().unwrap().agent_instruction_reads);
        assert_eq!(serde_json::to_value(&parsed).unwrap(), reads);
        assert_ne!(
            artifact_from_text(&manifest.to_string(), "export const x = 1".into()).unwrap(),
            artifact_from_text(&reads.to_string(), "export const x = 1".into()).unwrap()
        );
        reads["host"]["agentInstructionReads"] = serde_json::json!("true");
        assert!(serde_json::from_value::<Manifest>(reads).is_err());
        for limit in [1, 4096, MAX_HOST_COMMAND_OUTPUT_BYTES] {
            let mut valid = manifest.clone();
            valid["host"]["commands"][0]["maxOutputBytes"] = serde_json::json!(limit);
            assert!(artifact_from_text(&valid.to_string(), "export const x = 1".into()).is_ok());
        }
        for limit in [
            serde_json::json!(0),
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!(MAX_HOST_COMMAND_OUTPUT_BYTES + 1),
        ] {
            let mut invalid = manifest.clone();
            invalid["host"]["commands"][0]["maxOutputBytes"] = limit;
            assert!(artifact_from_text(&invalid.to_string(), "export const x = 1".into()).is_err());
        }
        assert_eq!(old.host.as_ref().unwrap().commands[0].max_input_bytes, None);
        for limit in [1, 4096, super::MAX_HOST_COMMAND_INPUT_BYTES] {
            let mut valid = manifest.clone();
            valid["host"]["commands"][0]["maxInputBytes"] = serde_json::json!(limit);
            assert!(artifact_from_text(&valid.to_string(), "export const x = 1".into()).is_ok());
        }
        for limit in [
            serde_json::json!(0),
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!(super::MAX_HOST_COMMAND_INPUT_BYTES + 1),
        ] {
            let mut invalid = manifest.clone();
            invalid["host"]["commands"][0]["maxInputBytes"] = limit;
            assert!(artifact_from_text(&invalid.to_string(), "export const x = 1".into()).is_err());
        }
        for invalid_origin in [
            "http://api.example.com",
            "https://api.example.com/path",
            "https://user@api.example.com",
            "https://api.example.com:443",
        ] {
            let mut invalid = manifest.clone();
            invalid["host"]["networkOrigins"] = serde_json::json!([invalid_origin]);
            assert!(artifact_from_text(&invalid.to_string(), "export const x = 1".into()).is_err());
        }
        let mut invalid = manifest.clone();
        invalid["host"]["commands"][0]["program"] = serde_json::json!("/bin/sh");
        assert!(artifact_from_text(&invalid.to_string(), "export const x = 1".into()).is_err());
        let mut invalid = manifest.clone();
        invalid["host"]["commands"]
            .as_array_mut()
            .unwrap()
            .push(manifest["host"]["commands"][0].clone());
        assert!(artifact_from_text(&invalid.to_string(), "export const x = 1".into()).is_err());
        let mut pinned = manifest.clone();
        pinned["host"]["commands"][0]["artifact"] =
            serde_json::json!({"path": "~/example/cli", "sha256": "a".repeat(64)});
        assert!(artifact_from_text(&pinned.to_string(), "export const x = 1".into()).is_ok());
        for (field, value) in [
            ("path", serde_json::json!("relative/cli")),
            ("sha256", serde_json::json!("A".repeat(64))),
        ] {
            let mut invalid = pinned.clone();
            invalid["host"]["commands"][0]["artifact"][field] = value;
            assert!(artifact_from_text(&invalid.to_string(), "export const x = 1".into()).is_err());
        }

        let mut processes = manifest.clone();
        processes["host"]["processes"] = serde_json::json!([
            {"id":"agent","program":"example-cli"},
            {"id":"install","program":"bash","args":["-c","echo install"]}
        ]);
        assert!(artifact_from_text(&processes.to_string(), "export const x = 1".into()).is_ok());
        let parsed: Manifest = serde_json::from_value(processes.clone()).unwrap();
        assert_eq!(
            parsed.host.as_ref().unwrap().processes[0].args,
            Vec::<String>::new()
        );
        assert!(!parsed.host.as_ref().unwrap().processes[0].bundled);
        let mut bundled = processes.clone();
        bundled["host"]["processes"][0]["bundled"] = serde_json::json!(true);
        let parsed: Manifest = serde_json::from_value(bundled).unwrap();
        assert!(parsed.host.as_ref().unwrap().processes[0].bundled);
        let hash = "a".repeat(64);
        let mut artifact = processes.clone();
        artifact["host"]["processes"][0]["artifact"] = serde_json::json!({
            "path": std::env::temp_dir().join("example-cli"), "sha256": hash,
            "siblings": [{"name": "runtime.js", "sha256": "b".repeat(64)}]
        });
        assert!(artifact_from_text(&artifact.to_string(), "export const x = 1".into()).is_ok());
        let with_managed = |managed: serde_json::Value| {
            let mut candidate = processes.clone();
            candidate["host"]["processes"][0]["managed"] = managed;
            artifact_from_text(&candidate.to_string(), "export const x = 1".into())
        };
        assert!(with_managed(serde_json::json!({"dir": "claude-code"})).is_ok());
        assert!(with_managed(serde_json::json!({"dir": "codex", "entry": "bin/codex"})).is_ok());
        for managed in [
            serde_json::json!({"dir": ""}),
            serde_json::json!({"dir": "../up"}),
            serde_json::json!({"dir": "a/b"}),
            serde_json::json!({"dir": "~"}),
            serde_json::json!({"dir": "codex", "entry": "../codex"}),
            serde_json::json!({"dir": "codex", "entry": "/bin/codex"}),
            serde_json::json!({"dir": "codex", "entry": "bin/"}),
            serde_json::json!({"dir": "codex", "entry": "bin\\codex"}),
            serde_json::json!({"dir": "codex", "entry": "a/b/c/d/e"}),
        ] {
            assert!(with_managed(managed).is_err());
        }
        // One way to find the program: bundled, a pinned file or a managed copy.
        let mut both = artifact.clone();
        both["host"]["processes"][0]["managed"] = serde_json::json!({"dir": "agent"});
        assert!(artifact_from_text(&both.to_string(), "export const x = 1".into()).is_err());
        let mut both = processes.clone();
        both["host"]["processes"][0]["bundled"] = serde_json::json!(true);
        both["host"]["processes"][0]["managed"] = serde_json::json!({"dir": "agent"});
        assert!(artifact_from_text(&both.to_string(), "export const x = 1".into()).is_err());
        let mut home = artifact.clone();
        home["host"]["processes"][0]["artifact"]["path"] = serde_json::json!("~/agent/cli");
        assert!(artifact_from_text(&home.to_string(), "export const x = 1".into()).is_ok());
        for (field, value) in [
            ("path", serde_json::json!("relative/agent")),
            ("path", serde_json::json!("~agent/cli")),
            ("sha256", serde_json::json!("A".repeat(64))),
            ("sha256", serde_json::json!("a".repeat(63))),
            (
                "siblings",
                serde_json::json!([{"name": "../other", "sha256": "b".repeat(64)}]),
            ),
        ] {
            let mut invalid = artifact.clone();
            invalid["host"]["processes"][0]["artifact"][field] = value;
            assert!(artifact_from_text(&invalid.to_string(), "export const x = 1".into()).is_err());
        }
        let sibling = |name: String| serde_json::json!({"name":name,"sha256":"b".repeat(64)});
        for (siblings, valid) in [
            (
                (0..16)
                    .map(|i| sibling(format!("file-{i}")))
                    .collect::<Vec<_>>(),
                true,
            ),
            (
                (0..17).map(|i| sibling(format!("file-{i}"))).collect(),
                false,
            ),
            (
                vec![sibling("duplicate".into()), sibling("duplicate".into())],
                false,
            ),
            (vec![sibling("a".repeat(80))], true),
            (vec![sibling("a".repeat(81))], false),
        ]
        .into_iter()
        .chain(["", ".", "..", "nul\0name"].map(|name| (vec![sibling(name.into())], false)))
        {
            let mut candidate = artifact.clone();
            candidate["host"]["processes"][0]["artifact"]["siblings"] = serde_json::json!(siblings);
            assert_eq!(
                artifact_from_text(&candidate.to_string(), "export const x = 1".into()).is_ok(),
                valid
            );
        }
        let prefix = std::env::temp_dir()
            .join("artifact-")
            .to_string_lossy()
            .into_owned();
        for (path, valid) in [
            (format!("{prefix}{}", "x".repeat(4096 - prefix.len())), true),
            (
                format!("{prefix}{}", "x".repeat(4097 - prefix.len())),
                false,
            ),
            (format!("{prefix}\0name"), false),
        ] {
            let mut candidate = artifact.clone();
            candidate["host"]["processes"][0]["artifact"]["path"] = serde_json::json!(path);
            assert_eq!(
                artifact_from_text(&candidate.to_string(), "export const x = 1".into()).is_ok(),
                valid
            );
        }
        let mut invalid = artifact.clone();
        invalid["host"]["processes"][0]["bundled"] = serde_json::json!(true);
        assert!(artifact_from_text(&invalid.to_string(), "export const x = 1".into()).is_err());
        for (field, value) in [
            ("program", serde_json::json!("/bin/sh")),
            ("program", serde_json::json!("")),
            ("id", serde_json::json!("Agent")),
            ("args", serde_json::json!(["a\0b"])),
            ("shell", serde_json::json!(true)),
        ] {
            let mut invalid = processes.clone();
            invalid["host"]["processes"][0][field] = value;
            assert!(artifact_from_text(&invalid.to_string(), "export const x = 1".into()).is_err());
        }
        let mut duplicate = processes.clone();
        duplicate["host"]["processes"][1]["id"] = serde_json::json!("agent");
        assert!(artifact_from_text(&duplicate.to_string(), "export const x = 1".into()).is_err());
    }

    #[test]
    fn host_grants_follow_enabled_current_artifact() {
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let source = temp.path().join("build");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        fs::write(
            source.join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1,"host":{"commands":[{"id":"first","program":"example-cli","args":["status"]}],"networkOrigins":["https://one.example"]}}"#,
        )
        .unwrap();
        sign_source(&source);
        let first = manager
            .install(&source)
            .unwrap()
            .plugins
            .into_iter()
            .find(|plugin| plugin.manifest.id == "example.page")
            .unwrap()
            .revision;
        assert!(manager.host_grants("example.page", &first).is_err());
        manager.change("enable", "example.page").unwrap();
        assert!(manager.host_grants("example.page", "bundled").is_err());
        let paused = Manager::open(Some(temp.path().into()), "test", true).unwrap();
        assert!(paused.host_grants("example.page", &first).is_err());
        assert_eq!(
            manager
                .host_grants("example.page", &first)
                .unwrap()
                .commands[0]
                .id,
            "first"
        );

        fs::write(
            source.join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1,"host":{"commands":[{"id":"second","program":"example-cli","args":["status","--json"],"maxOutputBytes":65536}],"networkOrigins":["https://two.example"],"managedFiles":true}}"#,
        )
        .unwrap();
        sign_source(&source);
        let second = manager
            .install(&source)
            .unwrap()
            .plugins
            .into_iter()
            .find(|plugin| plugin.manifest.id == "example.page")
            .unwrap()
            .revision;
        assert!(manager.host_grants("example.page", &first).is_err());
        let grants = manager.host_grants("example.page", &second).unwrap();
        assert!(grants.managed_files);
        assert_eq!(grants.commands[0].id, "second");
        assert_eq!(grants.commands[0].max_output_bytes, Some(65536));
        let reopened = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        assert_eq!(
            reopened.host_grants("example.page", &second).unwrap(),
            grants
        );
        assert_eq!(grants.network_origins, ["https://two.example"]);
        manager.change("disable", "example.page").unwrap();
        assert!(manager.host_grants("example.page", &second).is_err());
    }

    #[test]
    fn saved_credentials_never_outlive_the_policy_or_plugin_they_were_saved_for() {
        use secret_vault::Error;
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let source = temp.path().join("build");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        let release = |origin: &str, label: &str| {
            let manifest = serde_json::json!({
                "id": "example.page", "name": "Example", "apiVersion": 1,
                "host": {"commands": [], "networkOrigins": [origin], "secrets": [{
                    "id": "api", "label": label, "origins": [origin],
                    "header": "authorization", "scheme": "Bearer"}]}
            });
            fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
            sign_source(&source);
            manager.install(&source).unwrap();
            let manifest: Manifest = serde_json::from_value(manifest).unwrap();
            manifest.host.unwrap().secrets.remove(0)
        };
        let vault = test_vault(&manager);
        let profile = manager.credentials().unwrap();
        let owner = "a".repeat(64);
        let save = |slot| {
            vault
                .save(&owner, &profile, "example.page", slot, b"sk-test-DUMMY")
                .unwrap()
        };
        let read = |slot| vault.read(&owner, &profile, "example.page", slot).map(drop);
        let one = release("https://one.example", "API key");
        manager.change("enable", "example.page").unwrap();
        save(&one);
        // A removal that cannot be recorded must leave the working plugin intact.
        let receipt = manager.root.join("managed-automatic.json");
        fs::create_dir(&receipt).unwrap();
        assert!(manager.change("remove", "example.page").is_err());
        assert!(read(&one).is_ok());
        fs::remove_dir(receipt).unwrap();
        manager.change("enable", "example.page").unwrap();
        assert!(read(&one).is_ok());
        // A label alone keeps it; a new authority removes it before it applies.
        release("https://one.example", "Key");
        assert!(read(&one).is_ok());
        let two = release("https://two.example", "API key");
        assert!(matches!(read(&one), Err(Error::Missing)));
        save(&two);
        // Back to the first authority: the second's row goes and the first's isn't revived.
        manager.change("rollback", "example.page").unwrap();
        assert!(matches!(read(&one), Err(Error::Missing)));
        assert!(matches!(read(&two), Err(Error::Missing)));
        save(&one);
        manager.change("disable", "example.page").unwrap();
        manager.change("enable", "example.page").unwrap();
        assert!(matches!(read(&one), Err(Error::Missing)));
        save(&one);
        manager.change("remove", "example.page").unwrap();
        release("https://one.example", "API key");
        manager.change("enable", "example.page").unwrap();
        assert!(matches!(read(&one), Err(Error::Missing)));
        save(&one);
        manager.recover().unwrap();
        assert!(matches!(read(&one), Err(Error::Missing)));
        // Where saved credentials can't be forgotten, activation and
        // recovery refuse and nothing is forgotten.
        release("https://one.example", "API key");
        save(&one);
        // A folder where the incarnation file belongs can't be read or replaced.
        let incarnations = manager.root.join("credential-incarnations.json");
        let aside = manager.root.join("aside.json");
        let block = || {
            fs::rename(&incarnations, &aside).unwrap();
            fs::create_dir(&incarnations).unwrap();
        };
        let unblock = || {
            fs::remove_dir(&incarnations).unwrap();
            fs::rename(&aside, &incarnations).unwrap();
        };
        block();
        for refused in [
            manager.change("enable", "example.page").map(drop),
            manager.recover().map(drop),
        ] {
            let refused = refused.err().unwrap();
            assert!(
                refused.starts_with("Couldn't remove saved credentials"),
                "{refused}"
            );
        }
        let enabled = |manager: &Manager| {
            let catalog = manager.catalog().unwrap();
            catalog
                .plugins
                .iter()
                .any(|p| p.manifest.id == "example.page" && p.enabled)
        };
        assert!(!enabled(&manager));
        unblock();
        assert!(read(&one).is_ok());
        manager.change("enable", "example.page").unwrap();
        assert!(matches!(read(&one), Err(Error::Missing)));
        // Turning a plugin off still goes ahead, saying what it couldn't do.
        block();
        let disabled = manager.change("disable", "example.page").err().unwrap();
        assert!(
            disabled.starts_with("Plugin disabled, but couldn't remove"),
            "{disabled}"
        );
        assert!(!enabled(&manager));
        unblock();
        // A change refused under the locks removes nothing.
        release("https://one.example", "Key");
        save(&one);
        let current = || {
            let catalog = manager.catalog().unwrap();
            let plugin = catalog.plugins.into_iter();
            let plugin = plugin.into_iter().find(|p| p.manifest.id == "example.page");
            let plugin = plugin.unwrap();
            (plugin.revision, plugin.previous.unwrap())
        };
        let (revision, previous) = current();
        for (revision, action) in [(&revision, "enable"), (&previous, "rollback")] {
            let artifact = manager.artifact_path("example.page", revision);
            let bytes = fs::read(&artifact).unwrap();
            fs::write(&artifact, b"tampered").unwrap();
            assert!(manager.change(action, "example.page").is_err());
            fs::write(&artifact, bytes).unwrap();
            assert!(read(&one).is_ok(), "{action}");
        }
        let manifest = serde_json::json!({
            "id": "example.page", "name": "Example", "apiVersion": 1,
            "host": {"commands": [], "networkOrigins": ["https://two.example"], "secrets": [{
                "id": "api", "label": "API key", "origins": ["https://two.example"],
                "header": "authorization", "scheme": "Bearer"}]}
        });
        fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
        sign_source(&source);
        let declined = super::prepare_artifact(&source).unwrap();
        let installed = manager.install_artifact_if(&declined, None, |_| Ok(None), || Ok(()));
        assert!(!installed.unwrap());
        super::sign_release(&source, &"02".repeat(32)).unwrap();
        let other_publisher = manager.install(&source).err().unwrap();
        assert!(
            other_publisher.starts_with("Publisher changed"),
            "{other_publisher}"
        );
        assert!(read(&one).is_ok());
        assert_eq!(current(), (revision, previous));
    }

    #[test]
    fn a_trust_check_under_the_commit_locks_never_reads_the_saved_identity() {
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let publisher = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
        let policy = |listed: &[&str]| {
            let publishers: Vec<_> = listed
                .iter()
                .map(|p| serde_json::json!({ "publisher": p }))
                .collect();
            let policy = serde_json::json!({
                "version": 1, "trustedPublishers": publishers, "allowSelfDeveloped": true
            });
            fs::write(
                manager.home.join(super::trust::FILE_NAME),
                policy.to_string(),
            )
            .unwrap();
        };
        // Listed: checking it needs no identity, so none is read before the locks.
        policy(&[publisher]);
        let own = manager.own_publisher_unlocked(Some(publisher));
        manager.trust().check(Some(publisher), &own).unwrap();
        // Unlisted by the time the locks are held: refused, still without a read.
        policy(&[]);
        let refused = manager.trust().check(Some(publisher), &own).unwrap_err();
        assert!(refused.contains("Plugin trust changed"), "{refused}");
    }
    #[test]
    fn credential_forms_lose_their_target_whenever_management_may_take_it() {
        let temp = tempfile::tempdir().unwrap();
        let retired = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut manager = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let seen = retired.clone();
        manager.on_retire(move |what| {
            seen.lock().unwrap().push(match what {
                super::Retire::Plugin(id) => id.to_owned(),
                super::Retire::All => "*".into(),
            })
        });
        let seen = retired.clone();
        manager.on_forget(move || seen.lock().unwrap().push("forgot".into()));
        // Clones carry it, as the app's background work uses clones.
        let manager = manager.clone();
        let source = temp.path().join("build");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        let manifest = serde_json::json!({
            "id": "example.page", "name": "Example", "apiVersion": 1,
            "host": {"commands": [], "networkOrigins": ["https://one.example"], "secrets": [{
                "id": "api", "label": "API key", "origins": ["https://one.example"],
                "header": "authorization", "scheme": "Bearer"}]}
        });
        fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
        sign_source(&source);
        manager.install(&source).unwrap();
        manager.change("enable", "example.page").unwrap();
        let revision = manager
            .catalog()
            .unwrap()
            .plugins
            .into_iter()
            .find(|p| p.manifest.id == "example.page")
            .unwrap()
            .revision;
        let viewer = "a".repeat(64);
        let target = |manager: &Manager| {
            manager.credential_target("example.page", &revision, "api", &viewer)
        };
        let form = target(&manager).unwrap();
        assert_eq!(
            (form.name.as_str(), form.slot.id.as_str()),
            ("Example", "api")
        );
        manager.credential_current(&form, &viewer).unwrap();
        assert!(manager
            .credential_target("example.page", &revision, "other", &viewer)
            .is_err());
        // Another process turns it off and on again, back to the same bytes,
        // with no credential saved anywhere: the open form is still stale.
        let other = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let before = fs::read(temp.path().join("profiles/test/registry.json")).unwrap();
        other.change("disable", "example.page").unwrap();
        assert!(target(&manager).is_err());
        other.change("enable", "example.page").unwrap();
        assert_eq!(
            fs::read(temp.path().join("profiles/test/registry.json")).unwrap(),
            before
        );
        assert!(manager.credential_current(&form, &viewer).is_err());
        // While a current target is held, no copy's management commits.
        let form = target(&manager).unwrap();
        let held = manager.credential_held(&form, &viewer).unwrap();
        let disabling = std::thread::spawn({
            let other = other.clone();
            move || other.change("disable", "example.page").map(drop)
        });
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(!disabling.is_finished());
        drop(held);
        disabling.join().unwrap().unwrap();
        assert!(manager.credential_held(&form, &viewer).is_err());
        other.change("enable", "example.page").unwrap();
        let form = target(&manager).unwrap();
        // A new save of what the form shows may authorize it afresh.
        let attempt = manager.credential_attempt(&form, &viewer).unwrap();
        manager.credential_current(&attempt, &viewer).unwrap();
        other.change("disable", "example.page").unwrap();
        assert!(manager.credential_attempt(&form, &viewer).is_err());
        assert!(manager.credential_current(&attempt, &viewer).is_err());
        other.change("enable", "example.page").unwrap();
        let form = target(&manager).unwrap();
        // Every route that changes plugins tells the form first, and says
        // when it is done forgetting.
        retired.lock().unwrap().clear();
        manager.change("disable", "example.page").unwrap();
        manager.reload_live("example.page").unwrap();
        manager.install(&source).unwrap();
        manager.recover().unwrap();
        assert_eq!(
            *retired.lock().unwrap(),
            [
                "example.page",
                "forgot",
                "example.page",
                "forgot",
                "example.page",
                "forgot",
                "*",
                "forgot"
            ]
        );
        assert!(manager.credential_current(&form, &viewer).is_err());
    }

    #[test]
    fn only_agents_and_configured_goose_reach_the_agent_gateway_origin() {
        let descriptor = |upstreams: serde_json::Value| {
            let raw = serde_json::json!({
                "version": 2,
                "gateway": "https://gateway.example",
                "communities": [
                    { "id": "22222222-2222-4222-8222-222222222222", "origin": "wss://relay.example" }
                ],
                "access_path": "/v9/access",
                "launcher_client": "client-a",
                "headers": {
                    "launcher_client": "x-gw-launcher-client",
                    "launcher_session": "x-gw-launcher-session",
                    "human_pubkey": "x-gw-ctx-human-pubkey",
                    "agent_pubkey": "x-gw-ctx-agent-pubkey",
                    "community_id": "x-gw-ctx-community-id",
                    "channel_id": "x-gw-ctx-channel-id",
                    "message_id": "x-gw-ctx-message-id",
                    "thread_id": "x-gw-ctx-thread-id"
                },
                "reserved_prefixes": ["x-gw-ctx-"],
                "upstreams": upstreams
            });
            let (native, _) = super::gateway::parse(&raw.to_string()).unwrap().unwrap();
            &*Box::leak(Box::new(native))
        };
        let both = descriptor(serde_json::json!({
            "claude-code": { "base": "/upstream/claude" },
            "goose": { "base": "/upstream/goose" },
            "pi": { "base": "/upstream/pi" }
        }));
        let claude = descriptor(serde_json::json!({
            "claude-code": { "base": "/upstream/claude" },
            "pi": { "base": "/upstream/pi" }
        }));
        let goose = descriptor(serde_json::json!({
            "goose": { "base": "/upstream/goose" }
        }));
        let pi = descriptor(serde_json::json!({
            "pi": { "base": "/upstream/pi" }
        }));
        let temp = tempfile::tempdir().unwrap();
        let opened = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        opened.change("enable", "buzz.pi").unwrap();
        let origins = |gateway: Option<&'static super::gateway::Native>, id: &str| {
            let manager = Manager {
                gateway,
                ..opened.clone()
            };
            manager.host_grants(id, "bundled").unwrap().network_origins
        };
        let gateway = "https://gateway.example";
        let claude_own = "https://downloads.claude.ai";
        let codex_own = origins(None, "buzz.codex");
        // An unconfigured build grants as each manifest declares.
        assert!(origins(None, "buzz.agents").is_empty());
        assert_eq!(origins(None, "buzz.claude-code"), [claude_own]);
        assert!(origins(None, "buzz.goose").is_empty());
        // Only Agents and configured goose need the native gateway origin.
        assert_eq!(origins(Some(both), "buzz.agents"), [gateway]);
        assert_eq!(origins(Some(both), "buzz.claude-code"), [claude_own]);
        assert_eq!(origins(Some(both), "buzz.goose"), [gateway]);
        assert_eq!(origins(Some(claude), "buzz.claude-code"), [claude_own]);
        assert!(origins(Some(claude), "buzz.goose").is_empty());
        assert_eq!(origins(Some(goose), "buzz.claude-code"), [claude_own]);
        assert_eq!(origins(Some(goose), "buzz.goose"), [gateway]);
        assert_eq!(origins(Some(pi), "buzz.claude-code"), [claude_own]);
        assert!(origins(Some(pi), "buzz.goose").is_empty());
        // Direct Claude headers do not need a native network grant.
        for gateway in [both, claude, goose, pi] {
            assert_eq!(origins(Some(gateway), "buzz.claude-code"), [claude_own]);
            assert_eq!(origins(Some(gateway), "buzz.codex"), codex_own);
            assert!(origins(Some(gateway), "buzz.pi").is_empty());
            assert!(origins(Some(gateway), "buzz.channels").is_empty());
            let manager = Manager {
                gateway: Some(gateway),
                ..opened.clone()
            };
            // Every other grant is the manifest's own.
            for id in ["buzz.agents", "buzz.claude-code", "buzz.goose"] {
                let granted = manager.host_grants(id, "bundled").unwrap();
                let declared = Manager {
                    gateway: None,
                    ..opened.clone()
                }
                .host_grants(id, "bundled")
                .unwrap();
                assert_eq!(
                    super::HostGrants {
                        network_origins: declared.network_origins.clone(),
                        ..granted
                    },
                    declared
                );
            }
            // A harness id is never an artifact's to claim.
            for id in ["buzz.claude-code", "buzz.goose"] {
                assert!(manager.host_grants(id, &"a".repeat(64)).is_err());
            }
        }
        // A disabled harness has no grants at all.
        let manager = Manager {
            gateway: Some(both),
            ..opened.clone()
        };
        for id in ["buzz.claude-code", "buzz.goose"] {
            opened.change("disable", id).unwrap();
            assert!(manager.host_grants(id, "bundled").is_err());
            opened.change("enable", id).unwrap();
            assert_eq!(
                manager
                    .host_grants(id, "bundled")
                    .unwrap()
                    .network_origins
                    .contains(&gateway.to_owned()),
                id == "buzz.goose"
            );
        }
        // The build's own gateway is what `open` uses.
        assert_eq!(
            Manager::open(Some(temp.path().into()), "test", false)
                .unwrap()
                .gateway,
            super::agent_gateway()
        );
    }

    #[test]
    fn apps_deploy_to_the_sign_in_tenant_only() {
        assert_eq!(
            super::apps_control_plane("https://app.builderlab.xyz"),
            Some("https://compose-ctrl.builderlab.xyz")
        );
        assert_eq!(
            super::apps_control_plane("https://app.builderlabstaging.xyz"),
            Some("https://compose-ctrl.builderlabstaging.xyz")
        );
        assert_eq!(
            super::apps_control_plane("https://builderlab.example"),
            None
        );
    }

    #[test]
    fn host_grants_follow_enabled_bundled_manifest() {
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let grants = manager.host_grants("block.builderlab", "bundled").unwrap();
        // Only the native session's Builderlab routes are granted, and only in
        // an FI build.
        if env!("BUZZ_BUILD_FEDERATED_IDENTITY_CONFIG").is_empty() {
            assert_eq!(grants, super::HostGrants::default());
        } else {
            assert!(!grants.files);
            assert!(grants.network_origins.is_empty());
            let grant = grants.federated_identity.clone().unwrap();
            let base = super::BUILDERLAB_API_BASE_PATH;
            let operations: Vec<_> = grant
                .operations
                .iter()
                .map(|op| format!("{} {}", op.method, op.path))
                .collect();
            assert!(operations.contains(&format!("GET {base}v1/auth/me")));
            assert!(operations.contains(&format!("POST {base}v3/beekeeper/register-agent")));
            assert!(operations.contains(&format!("POST {base}v3/beekeeper/get-agent-turn-status")));
            assert!(operations.contains(&format!("POST {base}v3/beekeeper/list-agent-sessions")));
            assert!(operations.contains(&format!(
                "POST {base}v3/beekeeper/get-agent-session-messages"
            )));
            assert!(operations.contains(&format!("POST {base}v1/buzz/nsec-backups/status")));
            // Plugins act with the native session, so community deletion stays on the web.
            assert!(!operations.contains(&format!("POST {base}v1/buzz/communities/delete")));
            assert_eq!(operations.len(), super::BUILDERLAB_FI_ROUTES.len());
        }
        let webhooks = manager.host_grants("buzz.webhooks", "bundled").unwrap();
        assert!(webhooks.webhook_gateway);
        assert!(!webhooks.files && webhooks.network_origins.is_empty());
        if env!("BUZZ_BUILD_FEDERATED_IDENTITY_CONFIG").is_empty() {
            assert!(webhooks.federated_identity.is_none());
        } else {
            let base = super::BUILDERLAB_API_BASE_PATH;
            let operations: Vec<_> = webhooks
                .federated_identity
                .unwrap()
                .operations
                .iter()
                .map(|op| format!("{} {}", op.method, op.path))
                .collect();
            assert_eq!(
                operations,
                [
                    format!("POST {base}v3/beekeeper/register-agent"),
                    format!("POST {base}v3/beekeeper/attest-agent"),
                    format!("POST {base}v3/actions"),
                ]
            );
        }
        assert!(grants.commands.is_empty());
        assert!(manager
            .host_grants("block.builderlab", "wrong-revision")
            .is_err());
        assert!(manager.host_grants("unknown.plugin", "bundled").is_err());
        assert_eq!(
            manager.host_grants("buzz.channels", "bundled").unwrap(),
            super::HostGrants::default()
        );

        manager.change("disable", "block.builderlab").unwrap();
        let reopened = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        assert!(reopened.host_grants("block.builderlab", "bundled").is_err());
        manager.change("enable", "block.builderlab").unwrap();
        assert_eq!(
            reopened.host_grants("block.builderlab", "bundled").unwrap(),
            grants
        );

        // Safe mode pauses external plugins; enabled bundled plugins remain usable.
        let paused = Manager::open(Some(temp.path().into()), "test", true).unwrap();
        assert_eq!(
            paused.host_grants("block.builderlab", "bundled").unwrap(),
            grants
        );
    }

    #[test]
    fn min_buzz_version_is_a_release_version_and_absent_by_default() {
        let old: Manifest =
            serde_json::from_str(r#"{"id":"example.page","name":"Example","apiVersion":1}"#)
                .unwrap();
        assert_eq!(old.min_buzz_version, None);
        assert!(old.check_buzz_version(BuzzVersion::app("0.0.1")).is_ok());
        assert_eq!(
            serde_json::to_value(&old).unwrap(),
            serde_json::json!({"id":"example.page","name":"Example","apiVersion":1})
        );
        let with = |version: &str| {
            serde_json::from_value::<Manifest>(serde_json::json!({
                "id": "example.page", "name": "Example", "apiVersion": 1,
                "minBuzzVersion": version
            }))
            .unwrap()
        };
        for valid in ["0.0.0", "1.2.0", "10.20.30"] {
            assert!(with(valid).validate().is_ok(), "{valid}");
        }
        for invalid in [
            "",
            "1",
            "1.2",
            "1.2.3.4",
            "01.2.3",
            "1.02.3",
            "1.2.3-beta.1",
            "1.2.3+b",
            ">=1.2.3",
            "^1.2.3",
            "v1.2.3",
            " 1.2.3",
            "1.2.x",
            "1..3",
            "1234567890.0.0",
        ] {
            assert!(with(invalid).validate().is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn app_versions_compare_by_release_and_prereleases_count_as_their_release() {
        assert_eq!(BuzzVersion::app("1.2.3"), BuzzVersion::release("1.2.3"));
        assert_eq!(
            BuzzVersion::app("1.2.3-preview.4"),
            BuzzVersion::release("1.2.3")
        );
        assert_eq!(
            BuzzVersion::app("1.2.3-beta.1+abc"),
            BuzzVersion::release("1.2.3")
        );
        assert_eq!(BuzzVersion::app("not a version"), None);
        let manifest: Manifest = serde_json::from_str(
            r#"{"id":"example.page","name":"Example","apiVersion":1,"minBuzzVersion":"1.10.0"}"#,
        )
        .unwrap();
        for (app, ok) in [
            ("1.9.9", false),
            ("1.10.0-preview.1", true),
            ("1.10.0", true),
            ("1.10.1", true),
            ("2.0.0", true),
            ("0.99.0", false),
        ] {
            assert_eq!(
                manifest.check_buzz_version(BuzzVersion::app(app)).is_ok(),
                ok,
                "{app}"
            );
        }
        let error = manifest
            .check_buzz_version(BuzzVersion::app("1.9.9"))
            .unwrap_err();
        assert!(error.contains("needs Buzz 1.10.0 or later"), "{error}");
        assert!(error.contains("this is Buzz 1.9.9"), "{error}");
        // A manager that does not know its Buzz version refuses nothing.
        assert!(manifest.check_buzz_version(None).is_ok());
    }

    #[test]
    fn the_registry_omits_the_instruction_reads_grant_and_the_catalog_keeps_it() {
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let source = temp.path().join("build");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        fs::write(
            source.join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1,"host":{"agentInstructionReads":true}}"#,
        )
        .unwrap();
        sign_source(&source);
        manager.install(&source).unwrap();
        // Buzz 1.0.17 rejects the whole registry over a host field it doesn't know.
        let registry = fs::read_to_string(manager.storage_root().join("registry.json")).unwrap();
        assert!(!registry.contains("agentInstructionReads"), "{registry}");
        let read = |manager: &Manager| {
            manager
                .catalog()
                .unwrap()
                .plugins
                .into_iter()
                .find(|plugin| plugin.manifest.id == "example.page")
                .unwrap()
                .manifest
                .host
                .is_some_and(|host| host.agent_instruction_reads)
        };
        assert!(read(&manager));
        let reopened = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        assert!(read(&reopened));
        // Unchanged access stays reloadable, though the registry omits it.
        reopened.change("disable", "example.page").unwrap();
        reopened.reload("example.page").unwrap();
        assert!(read(&reopened));
    }

    #[test]
    fn pre_existing_external_agent_env_stays_disabled_until_affirmatively_reviewed() {
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let source = temp.path().join("build");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        let manifest_text = r#"{"id":"example.harness","name":"Harness","apiVersion":1,"host":{"processes":[{"id":"agent","program":"example-agent","agentEnv":true}]}}"#;
        fs::write(source.join("manifest.json"), manifest_text).unwrap();
        sign_source(&source);
        manager.install(&source).unwrap();
        manager.change("enable", "example.harness").unwrap();

        let installed = |manager: &Manager| {
            manager
                .catalog()
                .unwrap()
                .plugins
                .into_iter()
                .find(|plugin| plugin.manifest.id == "example.harness")
                .unwrap()
        };
        let info = installed(&manager);
        let revision = info.revision.clone();
        assert!(info.manifest.host.as_ref().unwrap().processes[0].agent_env);
        assert!(
            manager
                .host_grants("example.harness", &revision)
                .unwrap()
                .processes[0]
                .agent_env
        );

        // Simulate an install made on an older host that never wrote the consent sidecar.
        fs::remove_file(manager.agent_env_path("example.harness", &revision)).unwrap();
        let unreviewed = installed(&manager);
        assert!(!unreviewed.manifest.host.as_ref().unwrap().processes[0].agent_env);
        assert!(
            !manager
                .host_grants("example.harness", &revision)
                .unwrap()
                .processes[0]
                .agent_env
        );

        // Silent updates and non-review reloads must refuse until the user reviews agentEnv.
        let candidate = crate::imports::Candidate {
            path: ".".into(),
            manifest: serde_json::from_str(manifest_text).unwrap(),
            revision: revision.clone(),
            publisher: unreviewed.publisher.clone(),
            readme_revision: None,
            icon_png_revision: None,
            icon_jpg_revision: None,
        };
        assert!(!crate::automatic::keeps_access_and_publisher(
            &candidate,
            &unreviewed
        ));
        manager.change("disable", "example.harness").unwrap();
        let err = manager.reload("example.harness").err().unwrap();
        assert!(err.contains("Host access changed"), "{err}");

        // Re-installing through the review path writes the sidecar and enables agentEnv.
        manager.install(&source).unwrap();
        manager.change("enable", "example.harness").unwrap();
        let reviewed = installed(&manager);
        assert!(reviewed.manifest.host.as_ref().unwrap().processes[0].agent_env);
        assert!(
            manager
                .host_grants("example.harness", &revision)
                .unwrap()
                .processes[0]
                .agent_env
        );
        assert!(crate::automatic::keeps_access_and_publisher(
            &candidate, &reviewed
        ));
    }

    #[test]
    fn a_plugin_that_needs_a_newer_buzz_is_not_installed_updated_or_reloaded() {
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "test", false)
            .unwrap()
            .with_buzz_version("1.4.0");
        let source = temp.path().join("build");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        let write = |min: &str| {
            fs::write(
                source.join("manifest.json"),
                format!(
                    r#"{{"id":"example.page","name":"Example","apiVersion":1,"minBuzzVersion":"{min}"}}"#
                ),
            )
            .unwrap();
            sign_source(&source);
        };
        let installed = |manager: &Manager| {
            manager
                .catalog()
                .unwrap()
                .plugins
                .into_iter()
                .find(|plugin| plugin.manifest.id == "example.page")
        };

        write("1.5.0");
        let error = manager.install(&source).err().unwrap();
        assert!(error.contains("needs Buzz 1.5.0 or later"), "{error}");
        assert!(installed(&manager).is_none());

        write("1.4.0");
        manager.install(&source).unwrap();
        let first = installed(&manager).unwrap().revision;

        // An update or reload to a version that needs a newer Buzz keeps the current one.
        write("1.5.0");
        for error in [
            manager.install(&source).err().unwrap(),
            manager.reload("example.page").err().unwrap(),
        ] {
            assert!(error.contains("needs Buzz 1.5.0 or later"), "{error}");
        }
        let current = installed(&manager).unwrap();
        assert_eq!(current.revision, first);
        // The registry never saves the field, so a Buzz from before it can still read it.
        let registry = fs::read_to_string(manager.storage_root().join("registry.json")).unwrap();
        assert!(!registry.contains("minBuzzVersion"), "{registry}");
        // The catalog still reports it, from beside the artifact.
        assert_eq!(current.manifest.min_buzz_version.as_deref(), Some("1.4.0"));

        // After an update to Buzz it installs.
        let newer = Manager::open(Some(temp.path().into()), "test", false)
            .unwrap()
            .with_buzz_version("1.5.0-beta.2");
        newer.install(&source).unwrap();
        let updated = installed(&newer).unwrap();
        assert_ne!(updated.revision, first);
        assert_eq!(updated.manifest.min_buzz_version.as_deref(), Some("1.5.0"));
        assert_eq!(updated.error, None);
        newer.change("enable", "example.page").unwrap();
        newer.module("example.page", &updated.revision).unwrap();
    }

    #[test]
    fn after_a_downgrade_a_plugin_that_needs_a_newer_buzz_is_kept_but_not_run() {
        let temp = tempfile::tempdir().unwrap();
        let open = |version: &str| {
            Manager::open(Some(temp.path().into()), "test", false)
                .unwrap()
                .with_buzz_version(version)
        };
        let source = temp.path().join("build");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        fs::write(
            source.join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1,"minBuzzVersion":"1.5.0"}"#,
        )
        .unwrap();
        sign_source(&source);
        let newer = open("1.5.0");
        newer.install(&source).unwrap();
        let revision = newer
            .change("enable", "example.page")
            .unwrap()
            .plugins
            .into_iter()
            .find(|plugin| plugin.manifest.id == "example.page")
            .unwrap()
            .revision;
        let needs =
            "Example needs Buzz 1.5.0 or later, and this is Buzz 1.4.2. Update Buzz to run it.";

        let older = open("1.4.2");
        let plugin = plugin_info(&older);
        assert!(plugin.enabled);
        assert_eq!(plugin.revision, revision);
        assert_eq!(plugin.error.as_deref(), Some(needs));
        assert_eq!(
            older.module("example.page", &revision).err().as_deref(),
            Some(needs)
        );
        assert_eq!(
            older
                .host_grants("example.page", &revision)
                .err()
                .as_deref(),
            Some(needs)
        );

        // A copy installed before the minimum was saved beside it is refused when it
        // loads, and from then on the catalog reports why.
        fs::remove_file(older.min_buzz_version_path("example.page", &revision)).unwrap();
        assert_eq!(plugin_info(&older).error, None);
        assert_eq!(
            older.module("example.page", &revision).err().as_deref(),
            Some(needs)
        );
        assert_eq!(plugin_info(&older).error.as_deref(), Some(needs));

        // Updating Buzz runs the same installed copy again. Dev builds check nothing.
        for manager in [
            open("1.5.0-preview.1"),
            Manager::open(Some(temp.path().into()), "test", false).unwrap(),
        ] {
            assert_eq!(plugin_info(&manager).error, None);
            manager.module("example.page", &revision).unwrap();
        }
    }

    fn plugin_info(manager: &Manager) -> super::PluginInfo {
        manager
            .catalog()
            .unwrap()
            .plugins
            .into_iter()
            .find(|plugin| plugin.manifest.id == "example.page")
            .unwrap()
    }

    #[test]
    fn a_rollback_to_a_version_that_needs_a_newer_buzz_is_refused() {
        use secret_vault::Error;
        let temp = tempfile::tempdir().unwrap();
        let open = |version: &str| {
            Manager::open(Some(temp.path().into()), "test", false)
                .unwrap()
                .with_buzz_version(version)
        };
        let source = temp.path().join("build");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        // Each version authorizes its credential for a different origin, so
        // rolling back would purge the current one.
        let install = |manager: &Manager, min: &str, origin: &str| {
            let manifest = serde_json::json!({
                "id": "example.page", "name": "Example", "apiVersion": 1,
                "minBuzzVersion": min,
                "host": {"commands": [], "networkOrigins": [origin], "secrets": [{
                    "id": "api", "label": "API key", "origins": [origin],
                    "header": "authorization", "scheme": "Bearer"}]}
            });
            fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
            sign_source(&source);
            let revision = manager
                .install(&source)
                .unwrap()
                .plugins
                .into_iter()
                .find(|plugin| plugin.manifest.id == "example.page")
                .unwrap()
                .revision;
            let manifest: Manifest = serde_json::from_value(manifest).unwrap();
            (revision, manifest.host.unwrap().secrets.remove(0))
        };
        // Installed and updated on Buzz 1.5, then rolled back on Buzz 1.4.
        let newer = open("1.5.0");
        install(&newer, "1.5.0", "https://one.example");
        let (current, slot) = install(&newer, "1.0.0", "https://two.example");
        assert_eq!(
            plugin_info(&newer).manifest.min_buzz_version.as_deref(),
            Some("1.0.0")
        );
        newer.change("enable", "example.page").unwrap();
        let vault = test_vault(&newer);
        let profile = newer.credentials().unwrap();
        let owner = "a".repeat(64);
        vault
            .save(&owner, &profile, "example.page", &slot, b"sk-test-DUMMY")
            .unwrap();
        let read = || {
            vault
                .read(&owner, &profile, "example.page", &slot)
                .map(drop)
        };
        let older = open("1.4.0");
        let error = older.change("rollback", "example.page").err().unwrap();
        assert!(error.contains("needs Buzz 1.5.0 or later"), "{error}");
        let plugin = older
            .catalog()
            .unwrap()
            .plugins
            .into_iter()
            .find(|plugin| plugin.manifest.id == "example.page")
            .unwrap();
        assert_eq!(plugin.revision, current);
        let previous = plugin.previous.unwrap();
        // The refused rollback removes no saved credential.
        assert!(read().is_ok());
        // The Buzz it needs can still roll back, which purges as usual.
        newer.change("rollback", "example.page").unwrap();
        let plugin = newer
            .catalog()
            .unwrap()
            .plugins
            .into_iter()
            .find(|plugin| plugin.manifest.id == "example.page")
            .unwrap();
        assert_eq!(plugin.revision, previous);
        // The catalog reports the restored revision's minimum.
        assert_eq!(plugin.manifest.min_buzz_version.as_deref(), Some("1.5.0"));
        assert_eq!(
            plugin.manifest.host.unwrap().secrets[0].origins,
            ["https://one.example"]
        );
        assert!(matches!(read(), Err(Error::Missing)));
    }

    #[test]
    fn reload_rejects_changed_host_grants_before_enable() {
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let source = temp.path().join("build");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        fs::write(
            source.join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1}"#,
        )
        .unwrap();
        sign_source(&source);
        let first = manager
            .install(&source)
            .unwrap()
            .plugins
            .iter()
            .find(|plugin| plugin.manifest.id == "example.page")
            .unwrap()
            .revision
            .clone();

        fs::write(
            source.join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1,"host":{"commands":[{"id":"status","program":"example-cli","args":["status"]}]}}"#,
        )
        .unwrap();
        sign_source(&source);
        let error = match manager.reload("example.page") {
            Ok(_) => panic!("reload should reject changed host grants"),
            Err(error) => error,
        };
        assert!(error.contains("Load from folder"));

        fs::write(
            source.join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1,"host":{"managedFiles":true}}"#,
        )
        .unwrap();
        sign_source(&source);
        assert!(manager
            .reload("example.page")
            .err()
            .unwrap()
            .contains("Load from folder"));
        let catalog = manager.catalog().unwrap();
        let plugin = catalog
            .plugins
            .iter()
            .find(|plugin| plugin.manifest.id == "example.page")
            .unwrap();
        assert_eq!(plugin.revision, first);
        assert!(plugin.previous.is_none());
        manager.change("enable", "example.page").unwrap();
        assert!(manager
            .host_grants("example.page", &first)
            .unwrap()
            .commands
            .is_empty());
    }

    #[test]
    fn huddles_are_available_on_desktop_and_can_be_disabled() {
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "huddles-test", false).unwrap();
        let huddles = || {
            manager
                .catalog()
                .unwrap()
                .plugins
                .into_iter()
                .find(|plugin| plugin.manifest.id == "buzz.huddles")
                .expect("Desktop must expose the Huddles plugin")
        };
        assert!(huddles().enabled);
        manager.change("disable", "buzz.huddles").unwrap();
        assert!(!huddles().enabled);
        manager.change("enable", "buzz.huddles").unwrap();
        assert!(huddles().enabled);
    }

    #[test]
    fn optional_plugins_default_off_and_preserve_explicit_overrides() {
        let id = "buzz.usage";
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "optional-test", false).unwrap();
        let enabled = |manager: &Manager| {
            manager
                .catalog()
                .unwrap()
                .plugins
                .into_iter()
                .find(|plugin| plugin.manifest.id == id)
                .unwrap()
                .enabled
        };
        assert!(!enabled(&manager), "{id} defaults off");
        manager.change("enable", id).unwrap();
        let reopened = Manager::open(Some(temp.path().into()), "optional-test", false).unwrap();
        assert!(enabled(&reopened), "{id} retains enable after reopening");
        reopened.change("disable", id).unwrap();
        assert!(!enabled(&manager), "{id} exposes persisted disable");
    }

    #[test]
    fn agents_migrates_its_switch_and_ignores_v1s() {
        let open = |overrides: serde_json::Value| {
            let temp = tempfile::tempdir().unwrap();
            let profile = temp.path().join("profiles").join("agents");
            fs::create_dir_all(&profile).unwrap();
            let registry = serde_json::json!({
                "version": 1,
                "bundledEnabled": true,
                "bundledOverrides": overrides,
                "installed": {},
            });
            fs::write(profile.join("registry.json"), registry.to_string()).unwrap();
            let manager = Manager::open(Some(temp.path().into()), "agents", false).unwrap();
            (temp, manager)
        };
        let enabled = |manager: &Manager| {
            manager
                .catalog()
                .unwrap()
                .plugins
                .into_iter()
                .find(|plugin| plugin.manifest.id == "buzz.agents")
                .unwrap()
                .enabled
        };
        let (_v1, manager) = open(serde_json::json!({ "buzz.agents": false }));
        assert!(enabled(&manager), "v1's switch does not turn Agents off");
        let (_temp, manager) = open(serde_json::json!({ "buzz.agents2": false }));
        assert!(!enabled(&manager), "the Agents2 switch still applies");
        manager.change("enable", "buzz.agents").unwrap();
        assert!(enabled(&manager));
        let reopened = Manager::open(Some(_temp.path().into()), "agents", false).unwrap();
        assert!(enabled(&reopened), "reopening keeps the new preference");
        reopened.change("disable", "buzz.agents").unwrap();
        assert!(!enabled(&manager), "migration does not reset later changes");
        reopened.change("enable", "buzz.agents").unwrap();
        let saved: serde_json::Value = serde_json::from_slice(
            &fs::read(manager.storage_root().join("registry.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["bundledOverrides"]["buzz.agents"], true);
        assert!(saved["bundledOverrides"].get("buzz.agents2").is_none());
    }

    #[test]
    fn formerly_installed_agent_plugins_upgrade_to_the_bundled_copy() {
        let manifest: serde_json::Value = serde_json::from_str(include_str!(
            "../../../src/bundled/claude-code/manifest.json"
        ))
        .unwrap();
        let installed = |id: &str, enabled: bool| {
            let mut manifest = manifest.clone();
            manifest["id"] = id.into();
            serde_json::json!({
                "manifest": manifest,
                "current": "0".repeat(64),
                "previous": null,
                "enabled": enabled,
            })
        };
        let open = |installed: serde_json::Value| {
            let temp = tempfile::tempdir().unwrap();
            let profile = temp.path().join("profiles").join("upgrade");
            fs::create_dir_all(&profile).unwrap();
            let registry = serde_json::json!({
                "version": 1,
                "bundledEnabled": true,
                "bundledOverrides": { "buzz.usage": true },
                "installed": installed,
            });
            fs::write(profile.join("registry.json"), registry.to_string()).unwrap();
            let manager = Manager::open(Some(temp.path().into()), "upgrade", false).unwrap();
            (temp, manager)
        };
        let enabled = |manager: &Manager, id: &str| {
            let plugins: Vec<_> = manager
                .catalog()
                .unwrap()
                .plugins
                .into_iter()
                .filter(|plugin| plugin.manifest.id == id)
                .collect();
            assert_eq!(plugins.len(), 1, "{id} listed once");
            assert_eq!(plugins[0].source, "bundled");
            plugins[0].enabled
        };

        for id in super::FORMERLY_INSTALLED {
            for was_enabled in [true, false] {
                let (_temp, manager) =
                    open(serde_json::json!({ (*id): installed(id, was_enabled) }));
                assert_eq!(enabled(&manager, id), was_enabled);
                assert!(enabled(&manager, "buzz.usage"), "other overrides survive");
                manager.change("enable", id).unwrap();
                assert!(enabled(&manager, id));
                manager.change("disable", id).unwrap();
                assert!(!enabled(&manager, id));
            }
        }

        let (_temp, manager) =
            open(serde_json::json!({ "buzz.terminal": installed("buzz.terminal", true) }));
        assert_eq!(
            manager.catalog().err().as_deref(),
            Some("Invalid installed plugin identity")
        );
    }

    #[test]
    fn retired_installs_hand_their_enabled_choice_to_the_bundled_plugin() {
        let manifest: serde_json::Value = serde_json::from_str(include_str!(
            "../../../src/bundled/community-marketplace/manifest.json"
        ))
        .unwrap();
        for (old_id, bundled_id) in super::RETIRED_INSTALLS {
            for was_enabled in [true, false] {
                let temp = tempfile::tempdir().unwrap();
                let profile = temp.path().join("profiles").join("upgrade");
                fs::create_dir_all(&profile).unwrap();
                let mut old = manifest.clone();
                old["id"] = (*old_id).into();
                let registry = serde_json::json!({
                    "version": 2,
                    "bundledEnabled": true,
                    "bundledOverrides": { "buzz.usage": true },
                    "installed": { (*old_id): {
                        "manifest": old,
                        "current": "0".repeat(64),
                        "previous": null,
                        "enabled": was_enabled,
                    } },
                });
                fs::write(profile.join("registry.json"), registry.to_string()).unwrap();
                let manager = Manager::open(Some(temp.path().into()), "upgrade", false).unwrap();
                let listed = |manager: &Manager| {
                    manager
                        .catalog()
                        .unwrap()
                        .plugins
                        .into_iter()
                        .filter(|plugin| {
                            plugin.manifest.id == *bundled_id || plugin.manifest.id == *old_id
                        })
                        .map(|plugin| (plugin.manifest.id, plugin.source, plugin.enabled))
                        .collect::<Vec<_>>()
                };
                let expected = vec![((*bundled_id).to_string(), "bundled", was_enabled)];
                assert_eq!(listed(&manager), expected);
                let reopened = Manager::open(Some(temp.path().into()), "upgrade", false).unwrap();
                assert_eq!(listed(&reopened), expected, "the migration is saved");
                let saved: serde_json::Value = serde_json::from_slice(
                    &fs::read(manager.storage_root().join("registry.json")).unwrap(),
                )
                .unwrap();
                assert!(saved["installed"].get(*old_id).is_none());
                assert_eq!(saved["bundledOverrides"]["buzz.usage"], true);
            }
        }
    }

    const ORG_ID: &str = "org.example.cards";
    const ORG_OLD_ID: &str = "com.example.cards";
    fn org_cards() -> serde_json::Value {
        serde_json::json!([{
            "manifest": { "id": ORG_ID, "name": "Cards", "apiVersion": 1 },
            "enabledByDefault": true,
            "replaces": [ORG_ID, ORG_OLD_ID],
        }])
    }

    #[test]
    fn org_plugins_replace_installs_and_keep_their_on_off_choice() {
        super::with_org_plugins(org_cards(), || {
            for old_id in [ORG_ID, ORG_OLD_ID] {
                for was_enabled in [true, false] {
                    let temp = tempfile::tempdir().unwrap();
                    let profile = temp.path().join("profiles").join("upgrade");
                    fs::create_dir_all(&profile).unwrap();
                    let registry = serde_json::json!({
                        "version": 2,
                        "bundledEnabled": true,
                        "bundledOverrides": { "buzz.usage": true },
                        "installed": { old_id: {
                            "manifest": { "id": old_id, "name": "Cards", "apiVersion": 1 },
                            "current": "0".repeat(64),
                            "previous": null,
                            "enabled": was_enabled,
                        } },
                    });
                    fs::write(profile.join("registry.json"), registry.to_string()).unwrap();
                    let listed = |manager: &Manager| {
                        manager
                            .catalog()
                            .unwrap()
                            .plugins
                            .into_iter()
                            .filter(|plugin| [ORG_ID, ORG_OLD_ID].contains(&&*plugin.manifest.id))
                            .map(|plugin| (plugin.manifest.id, plugin.source, plugin.enabled))
                            .collect::<Vec<_>>()
                    };
                    let expected = vec![(ORG_ID.to_string(), "bundled", was_enabled)];
                    let manager =
                        Manager::open(Some(temp.path().into()), "upgrade", false).unwrap();
                    assert_eq!(listed(&manager), expected, "{old_id} {was_enabled}");
                    let reopened =
                        Manager::open(Some(temp.path().into()), "upgrade", false).unwrap();
                    assert_eq!(listed(&reopened), expected, "the migration is saved");
                    let saved: serde_json::Value = serde_json::from_slice(
                        &fs::read(manager.storage_root().join("registry.json")).unwrap(),
                    )
                    .unwrap();
                    let kept = &saved["installed"][old_id];
                    assert_eq!(
                        [&kept["manifest"], &kept["current"], &kept["enabled"]],
                        [
                            &registry["installed"][old_id]["manifest"],
                            &registry["installed"][old_id]["current"],
                            &registry["installed"][old_id]["enabled"]
                        ],
                        "the install stays on disk for builds without the org plugin"
                    );
                    assert_eq!(saved["bundledOverrides"][ORG_ID], was_enabled);
                    assert_eq!(saved["bundledOverrides"]["buzz.usage"], true);
                }
            }
        });
    }

    #[test]
    fn org_plugins_replace_a_same_id_install_without_listing_it() {
        let cards = serde_json::json!([{
            "manifest": { "id": ORG_ID, "name": "Cards", "apiVersion": 1 },
            "enabledByDefault": true,
        }]);
        super::with_org_plugins(cards, || {
            for was_enabled in [true, false] {
                let temp = tempfile::tempdir().unwrap();
                let profile = temp.path().join("profiles").join("upgrade");
                fs::create_dir_all(&profile).unwrap();
                let installed = serde_json::json!({
                    "manifest": { "id": ORG_ID, "name": "Cards", "apiVersion": 1 },
                    "current": "0".repeat(64),
                    "previous": null,
                    "enabled": was_enabled,
                });
                let registry = serde_json::json!({
                    "version": 2,
                    "bundledEnabled": true,
                    "installed": { ORG_ID: installed },
                });
                fs::write(profile.join("registry.json"), registry.to_string()).unwrap();
                let manager = Manager::open(Some(temp.path().into()), "upgrade", false).unwrap();
                let listed = manager
                    .catalog()
                    .unwrap()
                    .plugins
                    .into_iter()
                    .filter(|plugin| plugin.manifest.id == ORG_ID)
                    .map(|plugin| (plugin.source, plugin.enabled))
                    .collect::<Vec<_>>();
                assert_eq!(listed, [("bundled", was_enabled)], "{was_enabled}");
                let saved: serde_json::Value = serde_json::from_slice(
                    &fs::read(manager.storage_root().join("registry.json")).unwrap(),
                )
                .unwrap();
                let kept = &saved["installed"][ORG_ID];
                assert_eq!(
                    [&kept["manifest"], &kept["current"], &kept["enabled"]],
                    [
                        &installed["manifest"],
                        &installed["current"],
                        &installed["enabled"]
                    ],
                    "the install stays on disk for builds without the org plugin"
                );
                assert_eq!(saved["bundledOverrides"][ORG_ID], was_enabled);
            }
        });
    }

    #[test]
    fn builds_without_the_org_plugin_keep_the_install_it_replaced() {
        for old_id in [ORG_ID, ORG_OLD_ID] {
            let home = tempfile::tempdir().unwrap();
            let source = tempfile::tempdir().unwrap();
            fs::write(
                source.path().join("manifest.json"),
                format!(r#"{{"id":"{old_id}","name":"Cards","apiVersion":1}}"#),
            )
            .unwrap();
            fs::write(
                source.path().join("plugin.js"),
                "export function apply() { globalThis.cards = true }",
            )
            .unwrap();
            let open = || Manager::open(Some(home.path().into()), "p", false).unwrap();
            let cards = |manager: &Manager| {
                manager
                    .catalog()
                    .unwrap()
                    .plugins
                    .into_iter()
                    .filter(|plugin| [ORG_ID, ORG_OLD_ID].contains(&&*plugin.manifest.id))
                    .collect::<Vec<_>>()
            };
            // Stable, without the org plugin: an ordinary install, turned on.
            let stable = open();
            stable.install(source.path()).unwrap();
            stable.change("enable", old_id).unwrap();
            let revision = cards(&stable)[0].revision.clone();

            // Beta bundles the replacement and hides the install; turning the
            // bundled plugin off sticks across reopening.
            super::with_org_plugins(org_cards(), || {
                let beta = open();
                let listed = |manager: &Manager| {
                    cards(manager)
                        .into_iter()
                        .map(|plugin| (plugin.manifest.id, plugin.source, plugin.enabled))
                        .collect::<Vec<_>>()
                };
                assert_eq!(listed(&beta), [(ORG_ID.to_string(), "bundled", true)]);
                beta.change("disable", ORG_ID).unwrap();
                assert_eq!(listed(&open()), [(ORG_ID.to_string(), "bundled", false)]);
                assert!(
                    beta.install(source.path()).is_err(),
                    "{old_id} stays reserved"
                );
            });

            // Back on Stable, offline: the install, its choice and its code remain.
            let stable = open();
            let listed = cards(&stable);
            assert_eq!(listed.len(), 1, "{old_id}");
            assert_eq!(listed[0].manifest.id, old_id);
            assert_eq!(listed[0].source, "external");
            assert!(listed[0].enabled);
            assert_eq!(listed[0].revision, revision);
            assert!(stable
                .module(old_id, &revision)
                .unwrap()
                .contains("cards = true"));
            stable.change("disable", old_id).unwrap();

            // Beta again: Stable's edit doesn't override Beta's own choice.
            super::with_org_plugins(org_cards(), || {
                let cards: Vec<_> = cards(&open())
                    .into_iter()
                    .map(|plugin| (plugin.manifest.id, plugin.enabled))
                    .collect();
                assert_eq!(cards, [(ORG_ID.to_string(), false)]);
            });
        }
    }

    #[test]
    fn a_bundled_plugin_returning_to_an_earlier_slot_policy_brings_no_credential_back() {
        // A build's bundled plugin, with a slot for `origin` if any.
        let cards = |origin: Option<&str>| {
            let mut listed = org_cards();
            if let Some(origin) = origin {
                listed[0]["manifest"]["host"] = serde_json::json!({
                    "commands": [], "networkOrigins": [origin], "secrets": [{
                        "id": "api", "label": "API key", "origins": [origin],
                        "header": "authorization", "scheme": "Bearer"}]
                });
            }
            listed
        };
        let first = cards(Some("https://one.example"));
        let slot: super::secret_slots::SecretSlot =
            serde_json::from_value(first[0]["manifest"]["host"]["secrets"][0].clone()).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "p", false).unwrap();
        let vault = test_vault(&manager);
        let profile = manager.credentials().unwrap();
        let owner = "a".repeat(64);
        let read = || vault.read(&owner, &profile, ORG_ID, &slot).map(drop);
        // The next build changes the slot's policy, or drops the slot.
        for next in [cards(Some("https://two.example")), cards(None)] {
            super::with_org_plugins(first.clone(), || manager.catalog().unwrap());
            vault
                .save(&owner, &profile, ORG_ID, &slot, b"sk-test-DUMMY")
                .unwrap();
            assert!(read().is_ok());
            super::with_org_plugins(next, || manager.catalog().unwrap());
            super::with_org_plugins(first.clone(), || manager.catalog().unwrap());
            assert!(matches!(read(), Err(secret_vault::Error::Missing)));
        }
    }

    #[test]
    fn org_plugins_start_on_by_default_without_an_earlier_install() {
        super::with_org_plugins(org_cards(), || {
            for existing in [false, true] {
                let temp = tempfile::tempdir().unwrap();
                if existing {
                    let profile = temp.path().join("profiles").join("p");
                    fs::create_dir_all(&profile).unwrap();
                    fs::write(
                        profile.join("registry.json"),
                        r#"{"version":2,"bundledEnabled":true,"installed":{}}"#,
                    )
                    .unwrap();
                }
                let manager = Manager::open(Some(temp.path().into()), "p", false).unwrap();
                let cards: Vec<_> = manager
                    .catalog()
                    .unwrap()
                    .plugins
                    .into_iter()
                    .filter(|plugin| [ORG_ID, ORG_OLD_ID].contains(&&*plugin.manifest.id))
                    .map(|plugin| (plugin.manifest.id, plugin.enabled))
                    .collect();
                assert_eq!(
                    cards,
                    vec![(ORG_ID.to_string(), true)],
                    "existing: {existing}"
                );
            }
        });
    }

    #[test]
    fn ids_an_org_plugin_replaces_cannot_be_installed_again() {
        super::with_org_plugins(org_cards(), || {
            let home = tempfile::tempdir().unwrap();
            let manager = Manager::open(Some(home.path().into()), "p", false).unwrap();
            for id in [ORG_ID, ORG_OLD_ID] {
                let source = tempfile::tempdir().unwrap();
                fs::write(
                    source.path().join("manifest.json"),
                    format!(r#"{{"id":"{id}","name":"Cards","apiVersion":1}}"#),
                )
                .unwrap();
                fs::write(
                    source.path().join("plugin.js"),
                    "export function apply() {}",
                )
                .unwrap();
                assert!(manager.install(source.path()).is_err(), "{id}");
            }
            let cards: Vec<_> = manager
                .catalog()
                .unwrap()
                .plugins
                .into_iter()
                .filter(|plugin| [ORG_ID, ORG_OLD_ID].contains(&&*plugin.manifest.id))
                .map(|plugin| (plugin.manifest.id, plugin.source))
                .collect();
            assert_eq!(cards, vec![(ORG_ID.to_string(), "bundled")]);
        });
    }

    #[test]
    fn reload_source_paths_keep_spaces_and_reject_escapes() {
        for path in [" plugin", "plugin ", "a/ b /c", " "] {
            assert_eq!(validate_candidate_path(path).unwrap(), Path::new(path));
        }
        assert_eq!(validate_candidate_path(".").unwrap(), Path::new(""));
        for path in ["", "/plugin", "../plugin", "a/../b", "./plugin"] {
            assert!(validate_candidate_path(path).is_err(), "{path:?}");
        }
    }

    #[test]
    fn reload_rejects_enable_between_disk_read_and_commit() {
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let source = temp.path().join("build");
        fs::create_dir(&source).unwrap();
        fs::write(
            source.join("manifest.json"),
            r#"{"id":"example.page","name":"Example","apiVersion":1}"#,
        )
        .unwrap();
        fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        sign_source(&source);
        let first = manager
            .install(&source)
            .unwrap()
            .plugins
            .iter()
            .find(|plugin| plugin.manifest.id == "example.page")
            .unwrap()
            .revision
            .clone();
        fs::write(source.join("plugin.js"), "export const reloaded = true;").unwrap();
        sign_source(&source);

        let error = match manager.reload_with_commit_hook("example.page", false, || {
            manager.change("enable", "example.page").unwrap();
        }) {
            Ok(_) => panic!("reload should reject an enabled plugin at commit"),
            Err(error) => error,
        };

        assert!(error.contains("Disable the plugin before reloading"));
        let catalog = manager.catalog().unwrap();
        let plugin = catalog
            .plugins
            .iter()
            .find(|plugin| plugin.manifest.id == "example.page")
            .unwrap();
        assert!(plugin.enabled);
        assert_eq!(plugin.revision, first);
        assert_eq!(plugin.previous, None);
    }
    #[test]
    fn validates_agent_prompt_sections() {
        for (ids, valid) in [
            (vec!["working-location"], true),
            (vec!["working-location", "progress"], true),
            (super::AGENT_PROMPT_SECTIONS.to_vec(), true),
            // Locked, owner-only, host-variant and unknown sections.
            (vec!["trust"], false),
            (vec!["etiquette"], false),
            (vec!["session-model"], false),
            (vec!["no-such-section"], false),
            (vec!["progress", "progress"], false),
            (vec!["Progress"], false),
        ] {
            let manifest: super::Manifest = serde_json::from_value(serde_json::json!({
                "id": "policy", "name": "Policy", "apiVersion": 1,
                "host": { "agentPromptSections": ids },
            }))
            .unwrap();
            assert_eq!(manifest.validate().is_ok(), valid, "{ids:?}");
        }
        // A manifest that declares none is saved as it was.
        let manifest: super::Manifest = serde_json::from_value(serde_json::json!({
            "id": "policy", "name": "Policy", "apiVersion": 1, "host": { "files": true },
        }))
        .unwrap();
        assert!(!serde_json::to_string(&manifest)
            .unwrap()
            .contains("agentPromptSections"));
    }
    #[test]
    fn validates_agent_type_grants() {
        for (keys, valid) in [
            (vec!["buzz.pi/pi"], true),
            (vec!["buzz.pi/pi", "buzz.codex/codex"], true),
            (vec!["pi"], false),
            (vec!["buzz.pi/pi", "buzz.pi/pi"], false),
            (vec!["buzz.pi/../pi"], false),
        ] {
            for field in ["agentHooks", "agentExecution"] {
                let manifest: super::Manifest = serde_json::from_value(serde_json::json!({
                    "id": "policy", "name": "Policy", "apiVersion": 1,
                    "host": { field: keys },
                }))
                .unwrap();
                assert_eq!(manifest.validate().is_ok(), valid);
            }
        }
    }
}
