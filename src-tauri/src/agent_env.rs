//! Environment variables local agents start with: one list for every agent on
//! this device, and one for each agent. Native code owns them: each list is
//! kept in the OS credential store under Buzz's own item, never synced, and no
//! command returns a value but an agent's MCP values (below). They are added to
//! the processes that ask for them and declare `agentEnv` in their validated
//! manifest (`for_spawn`, unprotected launches only): the device list, then the
//! named agent's own when that agent is an unprotected local agent of the
//! plugin's own type, so its variable wins, after the login shell's and before
//! the harness's own, so a harness's variable wins. A saved list reaches
//! processes started after the save; running ones keep the list they started
//! with until the agent restarts.
//!
//! An agent's MCP server values are a third list (`MCP_SERVICE`), added to
//! its own for bundled plugins' `agentEnv` processes under Buzz-chosen names.
//!
//! Like the Claude key (`claude_key.rs`), a value reaches every command the
//! agent runs, and this trusts installed plugin code.
use crate::claude_key::KeyStore;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;
use zeroize::Zeroizing;

/// The device list's item.
#[cfg_attr(test, allow(dead_code))]
const DEVICE_SERVICE: &str = if cfg!(debug_assertions) {
    "xyz.block.buzz.desktop.agent-env.debug"
} else {
    "xyz.block.buzz.desktop.agent-env"
};
/// The device list's key among the lists; never an agent's pubkey.
const DEVICE: &str = "default";
/// Each agent's list, under its pubkey as the account.
#[cfg_attr(test, allow(dead_code))]
const AGENT_SERVICE: &str = if cfg!(debug_assertions) {
    "xyz.block.buzz.desktop.agent-env.agent.debug"
} else {
    "xyz.block.buzz.desktop.agent-env.agent"
};
/// Each agent's MCP server values, under its pubkey as the account. Kept
/// apart from its own list: they reach a process under Buzz's own names
/// (`MCP_PREFIX`), and a harness that sends them in its protocol reads them
/// with `agent_mcp_env_values`, the one command that returns values.
#[cfg_attr(test, allow(dead_code))]
const MCP_SERVICE: &str = if cfg!(debug_assertions) {
    "xyz.block.buzz.desktop.agent-env.mcp.debug"
} else {
    "xyz.block.buzz.desktop.agent-env.mcp"
};
/// The key of an agent's MCP slot index among the lists: the ids of its
/// slots, no values. Each slot's values are their own item, `slot_key`, so
/// each fits the store's per-item limit and a save staging a new slot never
/// shares an item with the one in use.
fn mcp_key(pubkey: &str) -> String {
    format!("mcp:{pubkey}")
}
/// The item of one slot's values.
fn slot_key(pubkey: &str, slot: &str) -> String {
    format!("mcp:{pubkey}:{slot}")
}
/// The slot of an MCP value's name, `BUZZMCP_<16 hex>_<name>`.
fn slot_of(name: &str) -> Option<&str> {
    let rest = name.strip_prefix(MCP_PREFIX)?;
    let slot = rest.get(..16)?;
    (rest.get(16..17) == Some("_") && rest.len() > 17 && is_slot(slot)).then_some(slot)
}
/// A slot id as Buzz writes it in value names: 16 upper-case hex digits.
fn is_slot(slot: &str) -> bool {
    slot.len() == 16
        && slot
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b))
}

/// The index item's format. Anything else, an older layout included, is
/// damaged, never an empty index.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Index {
    #[serde(rename = "buzzMcpSlots")]
    version: u8,
    slots: std::collections::BTreeSet<String>,
}
fn read_index(store: &dyn KeyStore) -> Result<std::collections::BTreeSet<String>, String> {
    let damaged = || "The saved MCP server values are damaged".to_string();
    match store.read()? {
        None => Ok(Default::default()),
        Some(text) => {
            let index: Index = serde_json::from_str(&text).map_err(|_| damaged())?;
            if index.version != 1 || !index.slots.iter().all(|slot| is_slot(slot)) {
                return Err(damaged());
            }
            Ok(index.slots)
        }
    }
}
fn write_index(
    store: &dyn KeyStore,
    slots: &std::collections::BTreeSet<String>,
) -> Result<(), String> {
    if slots.is_empty() {
        return store.delete();
    }
    let text = serde_json::to_string(&Index {
        version: 1,
        slots: slots.clone(),
    })
    .map_err(|e| e.to_string())?;
    // The index is one item too, under the same limit.
    if text.encode_utf16().count() * 2 > SIZE_LIMIT {
        return Err("This agent has too many MCP servers to save. Remove some.".into());
    }
    store.replace(&text)
}
/// Erases every slot item the index lists, each id leaving the index only
/// once its item is gone, then the index. A failure keeps what's left, so
/// a retry finishes it.
fn erase_mcp(open: &dyn Fn(&str) -> Box<dyn KeyStore>, pubkey: &str) -> Result<(), String> {
    let index = open(&mcp_key(pubkey));
    let mut slots = read_index(&*index)?;
    for slot in slots.clone() {
        open(&slot_key(pubkey, &slot)).delete()?;
        slots.remove(&slot);
        write_index(&*index, &slots)?;
    }
    index.delete()
}
/// Every MCP value's name starts with it, so none is a variable the agent
/// or its harness reads for itself.
const MCP_PREFIX: &str = "BUZZMCP_";
/// The Windows Credential Manager's limit on a stored password: its UTF-16
/// bytes. Applied everywhere, so a list saved on one platform fits on all.
const SIZE_LIMIT: usize = 2560;
const NAME_LIMIT: usize = 128;

/// Model, provider and endpoint choices belong to Harness defaults and each
/// agent's settings; Buzz sets `PATH` itself. Compared ignoring case.
const BLOCKED: &[&str] = &[
    "PATH",
    // Claude Code: model and provider.
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_AUTO_MODE_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL_FORCE",
    "ANTHROPIC_CUSTOM_MODEL_OPTION",
    "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_GATEWAY",
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    // Goose: model and provider.
    "GOOSE_PROVIDER",
    "GOOSE_MODEL",
    "GOOSE_SUBAGENT_PROVIDER",
    "GOOSE_SUBAGENT_MODEL",
    "GOOSE_TOOLSHIM_MODEL",
    "GOOSE_TOOLSHIM_OLLAMA_MODEL",
    "GOOSE_PROVIDER__TYPE",
    "GOOSE_LOCAL_DRAFT_MODEL",
    // Goose reads any config key from its upper-case variable first.
    "ACTIVE_PROVIDER",
    "PROVIDERS",
    "GOOSE_TOOLSHIM_BACKEND",
    "LOCAL_LLM_MODEL",
    "AZURE_FOUNDRY_MODEL",
    "PROVIDER",
    "AZURE_OPENAI_DEPLOYMENT_NAME",
    "AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
    "SAGEMAKER_ENDPOINT_NAME",
    "GOOSE_LIVE_VOICE_MODEL",
    "DATABRICKS_MODEL_FILTER",
    // Endpoints.
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_UNIX_SOCKET",
    "ANTHROPIC_AWS_BASE_URL",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "CLAUDE_CODE_API_BASE_URL",
    "OPENAI_BASE_URL",
    "AZURE_OPENAI_BASE_URL",
    "OPENROUTER_BASE_URL",
    "CODEX_OSS_BASE_URL",
    "CODEX_OSS_PORT",
    "CODEX_APP_SERVER_CHATGPT_BASE_URL",
    "CODEX_AUTHAPI_BASE_URL",
    "CODEX_REFRESH_TOKEN_URL_OVERRIDE",
    "CODEX_REVOKE_TOKEN_URL_OVERRIDE",
    "CODEX_EXEC_SERVER_URL",
    "CODEX_CLOUD_TASKS_BASE_URL",
    "CODEX_AGENT_IDENTITY_AUTHAPI_BASE_URL",
    "CODEX_AGENT_IDENTITY_JWKS_BASE_URL",
    "CODEX_APP_SERVER_LOGIN_ISSUER",
    "GOOSE_PROVIDER__HOST",
    "DATABRICKS_HOST",
    "LMSTUDIO_HOST",
    "HF_HOST",
    "MOONSHOT_BASE_URL",
    "ZAI_BASE_URL",
    "ZHIPU_BASE_URL",
    "ASTRON_BASE_URL",
    "PRIVATEMODE_ENDPOINT",
    "ROUTSTR_HOST",
    "LYNKR_HOST",
    "OMLX_HOST",
    "AZURE_FOUNDRY_ENDPOINT",
    "OPENAI_HOST",
    "ANTHROPIC_HOST",
    "ATOMIC_CHAT_HOST",
    "AVIAN_HOST",
    "AZURE_OPENAI_ENDPOINT",
    "GITHUB_COPILOT_HOST",
    "GITHUB_COPILOT_TOKEN_URL",
    "GONDOLA_HOST",
    "GOOGLE_HOST",
    "GOOSE_LIVE_VOICE_ENDPOINT",
    "GROQ_HOST",
    "LEMONADE_HOST",
    "LITELLM_HOST",
    "LLAMA_SWAP_HOST",
    "MUSE_CODE_AUTH_HOST",
    "MUSE_CODE_HOST",
    "NEON_AI_GATEWAY_BASE_URL",
    "OLLAMA_HOST",
    "OPENROUTER_HOST",
    "SNOWFLAKE_HOST",
    "TANZU_AI_ENDPOINT",
    "TETRATE_HOST",
    "XAI_HOST",
    "OPENAI_BASE_PATH",
    "LITELLM_BASE_PATH",
    "AZURE_OPENAI_RESOURCE_NAME",
    "KIMI_CODE_OAUTH_HOST",
    "KIMI_OAUTH_HOST",
    "AWS_ENDPOINT_URL",
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    "AWS_ENDPOINT_URL_STS",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_EC2_METADATA_SERVICE_ENDPOINT",
];

/// Where a harness, or Buzz reading its conversations, finds its files: an
/// agent's own value would point it at another install, home or database.
/// Compared ignoring case.
const PATHS: &[&str] = &[
    // Every harness's install and Buzz's reads of `~/.claude` and the rest.
    "HOME",
    // Claude Code's settings and conversations, which Buzz reads.
    "CLAUDE_CONFIG_DIR",
    // Codex's home, which Buzz links the user's shared state into.
    "CODEX_HOME",
    // Goose's config and sessions, which Buzz reads from another goose.
    "GOOSE_PATH_ROOT",
    // Goose's `config.yaml` and `secrets.yaml` on Linux and macOS, which
    // Buzz's goose setup writes.
    "XDG_CONFIG_HOME",
    // Pi's settings and keys, which Buzz's Pi settings save to `~/.pi/agent`.
    "PI_CODING_AGENT_DIR",
    // Windows's home folder, where Pi finds `~/.pi/agent`.
    "USERPROFILE",
    // Linux and Windows data roots: Claude's, Codex's and Pi's installs, and
    // Pi's conversation database.
    "XDG_DATA_HOME",
    "LOCALAPPDATA",
    // Goose's config and sessions on Windows.
    "APPDATA",
];

/// The `secrets` name an agent launch asks for the list by.
pub(crate) const SECRET: &str = "agent-env";

type List = BTreeMap<String, String>;
type Var = (OsString, OsString);

/// The lists a process starts with, kept apart: the agent's own Anthropic key
/// outranks its harness, the device list's doesn't (`host_process`).
#[derive(Default)]
pub(crate) struct Lists {
    pub(crate) device: Vec<Var>,
    pub(crate) own: Vec<Var>,
}

impl Lists {
    /// The device's variables, then the agent's, so its own win.
    pub(crate) fn vars(&self) -> impl Iterator<Item = &Var> {
        self.device.iter().chain(&self.own)
    }
    /// The Anthropic key the agent's own list sets.
    pub(crate) fn own_key(&self) -> Option<&Var> {
        anthropic_key(&self.own)
    }
    /// The Anthropic key a launch that needs one uses: the agent's own, then
    /// the device's.
    pub(crate) fn key(&self) -> Option<&Var> {
        self.own_key().or_else(|| anthropic_key(&self.device))
    }
}

fn anthropic_key(vars: &[Var]) -> Option<&Var> {
    vars.iter().find(|(name, _)| name == crate::claude_key::ENV)
}

/// A row of a save: `value` replaces the saved value, or `None` keeps it.
/// A saved name left out is deleted.
#[derive(Deserialize)]
pub(crate) struct Row {
    name: String,
    value: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct Status {
    names: Vec<String>,
    /// Saved since the main page loaded, so running agents may have the old
    /// list.
    saved: bool,
}

pub(crate) struct AgentEnv {
    store: Arc<dyn KeyStore>,
    list: Mutex<Option<List>>,
    saved: AtomicBool,
}

impl AgentEnv {
    pub(crate) fn with(store: Box<dyn KeyStore>) -> Self {
        Self {
            store: Arc::from(store),
            list: Mutex::new(None),
            saved: AtomicBool::new(false),
        }
    }
    async fn load(&self) -> Result<List, String> {
        let mut list = self.list.lock().await;
        if let Some(list) = &*list {
            return Ok(list.clone());
        }
        let store = self.store.clone();
        let text = tokio::task::spawn_blocking(move || store.read())
            .await
            .map_err(|_| "Secure storage is unavailable".to_string())??;
        let read = match text {
            Some(text) => serde_json::from_str(&text)
                .map_err(|_| "The saved environment variables are damaged".to_string())?,
            None => List::new(),
        };
        *list = Some(read.clone());
        Ok(read)
    }
    /// The variables an authorized process (`for_spawn`) starts with: none
    /// when the store can't be read, which is logged without values so the
    /// agent still starts.
    pub(crate) async fn for_process(&self) -> Vec<Var> {
        match self.load().await {
            Ok(list) => list
                .iter()
                .map(|(name, value)| (name.into(), value.into()))
                .collect(),
            Err(error) => {
                eprintln!("Agents start without their environment variables: {error}");
                Vec::new()
            }
        }
    }
    pub(crate) async fn status(&self) -> Result<Status, String> {
        Ok(Status {
            names: self.load().await?.keys().cloned().collect(),
            saved: self.saved.load(Ordering::Relaxed),
        })
    }
    /// Replaces the list with `rows`. Nothing changes when a row is invalid
    /// or the store can't be written. The saved list is read only when a row
    /// keeps its value, so a full save replaces a damaged one.
    pub(crate) async fn set(&self, rows: Vec<Row>) -> Result<(), String> {
        let checked = self.check(rows).await?;
        self.write(checked).await
    }
    /// The list `rows` make and its stored text, or why it can't be saved.
    async fn check(&self, rows: Vec<Row>) -> Result<(List, Zeroizing<String>), String> {
        let current = if rows.iter().any(|row| row.value.is_none()) {
            self.load().await?
        } else {
            List::new()
        };
        let mut next = List::new();
        let mut seen = std::collections::HashSet::new();
        for row in rows {
            let name = row.name.trim().to_owned();
            check(&name, cfg!(windows))?;
            if !seen.insert(name.to_ascii_uppercase()) {
                return Err(format!("{name} is listed twice"));
            }
            let value = match row.value {
                Some(value) => value,
                None => current
                    .get(&name)
                    .cloned()
                    .ok_or_else(|| format!("Enter a value for {name}"))?,
            };
            if value.contains('\0') {
                return Err(format!(
                    "The value of {name} can't contain a null character"
                ));
            }
            next.insert(name, value);
        }
        let text = Zeroizing::new(serde_json::to_string(&next).map_err(|e| e.to_string())?);
        if text.encode_utf16().count() * 2 > SIZE_LIMIT {
            return Err("These variables are too long to save. Shorten or remove some.".into());
        }
        Ok((next, text))
    }
    async fn write(&self, (next, text): (List, Zeroizing<String>)) -> Result<(), String> {
        let mut list = self.list.lock().await;
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || store.replace(&text))
            .await
            .map_err(|_| "Secure storage is unavailable".to_string())??;
        *list = Some(next);
        self.saved.store(true, Ordering::Relaxed);
        Ok(())
    }
}

/// `windows`: names there ignore case, so the Anthropic key has one
/// spelling, the one Claude's sign-in check and the host override match.
fn check(name: &str, windows: bool) -> Result<(), String> {
    let mut chars = name.chars();
    let valid = name.len() <= NAME_LIMIT
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !valid {
        return Err(if name.is_empty() {
            "Enter a variable name".into()
        } else {
            format!("{name} isn't a valid variable name. Use letters, digits and underscores, not starting with a digit.")
        });
    }
    let upper = name.to_ascii_uppercase();
    if windows && upper == crate::claude_key::ENV && name != crate::claude_key::ENV {
        return Err(format!("Write {name} as {}", crate::claude_key::ENV));
    }
    if upper.starts_with("BUZZ_") || upper.starts_with("NOSTR_") {
        return Err(format!("{name} is reserved by Buzz"));
    }
    if upper == "PATH" {
        return Err("Buzz sets PATH for agents itself".into());
    }
    if PATHS.contains(&upper.as_str()) {
        return Err(format!(
            "{name} sets where a harness keeps its files, which Buzz relies on"
        ));
    }
    if BLOCKED.contains(&upper.as_str()) {
        return Err(format!(
            "{name} chooses a model, provider or endpoint. Set that in Harness defaults or the agent's settings."
        ));
    }
    Ok(())
}

/// The OS credential store, as for the Claude key: one item.
#[cfg_attr(test, allow(dead_code))]
struct OsStore {
    service: &'static str,
    account: String,
}

#[cfg(all(
    any(target_os = "macos", target_os = "windows", target_os = "linux"),
    not(test)
))]
impl KeyStore for OsStore {
    fn read(&self) -> Result<Option<Zeroizing<String>>, String> {
        match buzz_credential_store::read(self.service, &self.account) {
            Ok(bytes) => String::from_utf8(bytes.to_vec())
                .map(|text| Some(Zeroizing::new(text)))
                .map_err(|_| "The saved environment variables are damaged".into()),
            Err(buzz_credential_store::Error::Absent) => Ok(None),
            Err(error) => Err(crate::claude_key::stored(error)),
        }
    }
    fn replace(&self, text: &str) -> Result<(), String> {
        buzz_credential_store::replace(self.service, &self.account, text.as_bytes())
            .map_err(crate::claude_key::stored)
    }
    /// Gone already is gone.
    fn delete(&self) -> Result<(), String> {
        match buzz_credential_store::delete(self.service, &self.account) {
            Ok(()) | Err(buzz_credential_store::Error::Absent) => Ok(()),
            Err(error) => Err(crate::claude_key::stored(error)),
        }
    }
}

#[cfg(any(
    not(any(target_os = "macos", target_os = "windows", target_os = "linux")),
    test
))]
impl KeyStore for OsStore {
    fn read(&self) -> Result<Option<Zeroizing<String>>, String> {
        Err("Secure storage is not available here".into())
    }
    fn replace(&self, _text: &str) -> Result<(), String> {
        Err("Secure storage is not available here".into())
    }
    fn delete(&self) -> Result<(), String> {
        Err("Secure storage is not available here".into())
    }
}

/// An agent's own list: a lowercase hex pubkey, so it names one store item.
fn agent_key(pubkey: &str) -> Result<(), String> {
    if pubkey.len() == 64
        && pubkey
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(())
    } else {
        Err("Not an agent".into())
    }
}

fn eligible_row(agent: &buzz_agent_controller::AppAgent, pubkey: &str) -> bool {
    agent.pubkey == pubkey
        && !agent.deleted
        && !agent.joining
        && !agent.deleting
        && agent.protection.is_none()
}

/// Whether `pubkey` is a local, unprotected agent here that no Delete or Join
/// is under way for: the only agents with a list of their own. A started
/// Delete marks every row `deleting` before anything goes, so from then on
/// nothing saves a list it would leave behind.
pub(crate) fn eligible(agents: &[buzz_agent_controller::AppAgent], pubkey: &str) -> bool {
    agents.iter().any(|agent| eligible_row(agent, pubkey))
}

/// Whether `pubkey` is an eligible local agent owned by `plugin`
/// (`<plugin>/<type>`), matching `credential_service::bind`.
fn owns_eligible(agents: &[buzz_agent_controller::AppAgent], pubkey: &str, plugin: &str) -> bool {
    agents.iter().any(|agent| {
        eligible_row(agent, pubkey)
            && agent.agent_type.split_once('/').map(|(owner, _)| owner) == Some(plugin)
    })
}

type Open = dyn Fn(&str) -> Box<dyn KeyStore> + Send + Sync;

/// Runs a store call off the async runtime.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|_| "Secure storage is unavailable".to_string())?
}

/// The device list and every agent's own, each read once.
pub(crate) struct AgentEnvs {
    open: Arc<Open>,
    lists: std::sync::Mutex<std::collections::HashMap<String, Arc<AgentEnv>>>,
    /// Held across a save's eligibility check and write and across a delete,
    /// so neither lands inside the other.
    turn: Mutex<()>,
}

impl AgentEnvs {
    pub(crate) fn new() -> Self {
        Self::with(Box::new(os_store))
    }
    pub(crate) fn with(open: Box<Open>) -> Self {
        Self {
            open: Arc::from(open),
            lists: Default::default(),
            turn: Mutex::new(()),
        }
    }
    /// Serializes ownership changes against agent-env reads during spawn.
    pub(crate) async fn lock_turn(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.turn.lock().await
    }
    /// The list under `key`: `DEVICE` or an agent's pubkey.
    fn list(&self, key: &str) -> Arc<AgentEnv> {
        let mut lists = self.lists.lock().unwrap_or_else(|e| e.into_inner());
        lists
            .entry(key.to_owned())
            .or_insert_with(|| Arc::new(AgentEnv::with((self.open)(key))))
            .clone()
    }
    /// The device's variables for a process, then `agent`'s, then the
    /// values of its MCP slots `mcp_slots` (the servers the process starts),
    /// as `AgentEnv::for_process`.
    pub(crate) async fn for_process(&self, agent: Option<&str>, mcp_slots: &[String]) -> Lists {
        let device = self.list(DEVICE).for_process().await;
        let own = match agent.filter(|pubkey| agent_key(pubkey).is_ok()) {
            Some(pubkey) => {
                let mut own = self.list(pubkey).for_process().await;
                for slot in mcp_slots {
                    own.extend(self.list(&slot_key(pubkey, slot)).for_process().await);
                }
                own
            }
            None => Vec::new(),
        };
        Lists { device, own }
    }
    /// `agent`'s list, or without one the device's.
    pub(crate) async fn status(&self, agent: Option<&str>) -> Result<Status, String> {
        match agent {
            Some(pubkey) => {
                agent_key(pubkey)?;
                self.list(pubkey).status().await
            }
            None => self.list(DEVICE).status().await,
        }
    }
    /// A new main page has stopped every agent's processes, so none runs a
    /// list from before its last save. The stored lists stay.
    pub(crate) fn page_load(&self) {
        for list in self
            .lists
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
        {
            list.saved.store(false, Ordering::Relaxed);
        }
    }
    /// Saves the device list.
    pub(crate) async fn set_device(&self, rows: Vec<Row>) -> Result<(), String> {
        let _turn = self.turn.lock().await;
        self.list(DEVICE).set(rows).await
    }
    /// Saves the agent's list if `eligible` still holds once it is this
    /// save's turn.
    pub(crate) async fn set(
        &self,
        pubkey: &str,
        rows: Vec<Row>,
        eligible: impl FnOnce() -> Result<bool, String>,
    ) -> Result<(), String> {
        agent_key(pubkey)?;
        let _turn = self.turn.lock().await;
        if !eligible()? {
            return Err("This agent can't have environment variables of its own".into());
        }
        self.list(pubkey).set(rows).await
    }
    /// `agent`'s MCP slots, from its index.
    async fn mcp_slots(&self, pubkey: &str) -> Result<Vec<String>, String> {
        let index = Arc::new((self.open)(&mcp_key(pubkey)));
        Ok(blocking(move || read_index(&**index))
            .await?
            .into_iter()
            .collect())
    }
    /// `agent`'s MCP server value names.
    pub(crate) async fn mcp_status(&self, pubkey: &str) -> Result<Status, String> {
        Ok(Status {
            names: self.mcp_values(pubkey).await?.into_keys().collect(),
            saved: false,
        })
    }
    /// `agent`'s MCP server values, for a harness that sends them in its
    /// protocol rather than its process environment.
    pub(crate) async fn mcp_values(&self, pubkey: &str) -> Result<List, String> {
        agent_key(pubkey)?;
        let mut values = List::new();
        for slot in self.mcp_slots(pubkey).await? {
            values.extend(self.list(&slot_key(pubkey, &slot)).load().await?);
        }
        Ok(values)
    }
    /// Adds `rows` to the agent's MCP values and deletes `remove`, keeping
    /// every other saved value: a save stages new values beside the ones a
    /// published list still uses. A slot joins the index before its item is
    /// written, and leaves it only once its item is deleted, so the index
    /// always finds every item. Nothing changes when one is invalid.
    pub(crate) async fn mcp_set(
        &self,
        pubkey: &str,
        rows: Vec<Row>,
        remove: Vec<String>,
        eligible: impl FnOnce() -> Result<bool, String>,
    ) -> Result<(), String> {
        agent_key(pubkey)?;
        let mut by_slot: BTreeMap<String, (Vec<Row>, Vec<String>)> = BTreeMap::new();
        for row in rows {
            let slot = slot_of(&row.name)
                .ok_or_else(|| format!("{} isn't an MCP server value", row.name))?
                .to_owned();
            if row.value.is_none() {
                return Err(format!("Enter a value for {}", row.name));
            }
            by_slot.entry(slot).or_default().0.push(row);
        }
        for name in remove {
            let slot = slot_of(&name)
                .ok_or_else(|| format!("{name} isn't an MCP server value"))?
                .to_owned();
            by_slot.entry(slot).or_default().1.push(name);
        }
        let _turn = self.turn.lock().await;
        if !eligible()? {
            return Err("This agent can't have MCP servers of its own".into());
        }
        let index = Arc::new((self.open)(&mcp_key(pubkey)));
        let mut slots = {
            let index = index.clone();
            blocking(move || read_index(&**index)).await?
        };
        // Every item this save writes is in the index first.
        let mut added: std::collections::BTreeSet<_> = by_slot
            .iter()
            .filter(|(slot, (rows, _))| !rows.is_empty() && !slots.contains(*slot))
            .map(|(slot, _)| slot.clone())
            .collect();
        if !added.is_empty() {
            slots.extend(added.iter().cloned());
            let (index, slots) = (index.clone(), slots.clone());
            blocking(move || write_index(&**index, &slots)).await?;
        }
        for (slot, (rows, remove)) in by_slot {
            if !slots.contains(&slot) {
                continue;
            }
            let list = self.list(&slot_key(pubkey, &slot));
            let mut next: Vec<Row> = list
                .load()
                .await?
                .into_keys()
                .filter(|name| !remove.contains(name) && !rows.iter().any(|row| &row.name == name))
                .map(|name| Row { name, value: None })
                .collect();
            next.extend(rows);
            if next.is_empty() {
                let store = list.store.clone();
                blocking(move || store.delete()).await?;
                *list.list.lock().await = Some(List::new());
                slots.remove(&slot);
                let (index, slots) = (index.clone(), slots.clone());
                blocking(move || write_index(&**index, &slots)).await?;
            } else {
                // A refused list writes nothing, so the slots this save
                // added and hasn't written leave the index again: a retry
                // can't fill it with empty slots.
                let checked = match list.check(next).await {
                    Ok(checked) => checked,
                    Err(error) => {
                        for slot in &added {
                            slots.remove(slot);
                        }
                        let (index, slots) = (index.clone(), slots.clone());
                        blocking(move || write_index(&**index, &slots)).await?;
                        return Err(if error.contains("too long") {
                            "This server's values are too long to save. Shorten them.".into()
                        } else {
                            error
                        });
                    }
                };
                list.write(checked).await?;
            }
            added.remove(&slot);
        }
        Ok(())
    }
    /// Deletes the agent's lists, which is done when there are none. Their
    /// read copies go only once the store items have.
    pub(crate) async fn forget(&self, pubkey: &str) -> Result<(), String> {
        agent_key(pubkey)?;
        let _turn = self.turn.lock().await;
        let store = Arc::new((self.open)(pubkey));
        blocking(move || store.delete()).await?;
        let open = self.open.clone();
        let agent = pubkey.to_owned();
        let erased = blocking(move || erase_mcp(&*open, &agent)).await;
        let own = mcp_key(pubkey);
        self.lists
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|key, _| key != pubkey && !(erased.is_ok() && key.starts_with(&own)));
        erased
    }
}

/// Deletes the own list and MCP values of every agent the registry names,
/// for Sign out's removal of agents: run before their rows go, so a failure
/// is retried.
pub(crate) fn forget_registry(
    agents: &buzz_agent_controller::AppAgents,
    open: &dyn Fn(&str) -> Box<dyn KeyStore>,
) -> Result<(), String> {
    for agent in agents.list().map_err(|error| error.to_string())? {
        if agent_key(&agent.pubkey).is_ok() {
            open(&agent.pubkey).delete()?;
            erase_mcp(open, &agent.pubkey)?;
        }
    }
    Ok(())
}

/// The OS credential store item for `key`: the device list's, an agent's
/// MCP slot index (`mcp_key`) or one slot's values (`slot_key`), under
/// `<pubkey>` or `<pubkey>:<slot>`, or an agent's own under its pubkey.
#[cfg_attr(test, allow(dead_code))]
pub(crate) fn os_store(key: &str) -> Box<dyn KeyStore> {
    let (service, account) = match key.strip_prefix("mcp:") {
        Some(pubkey) => (MCP_SERVICE, pubkey),
        None if key == DEVICE => (DEVICE_SERVICE, key),
        None => (AGENT_SERVICE, key),
    };
    Box::new(OsStore {
        service,
        account: account.to_owned(),
    })
}

/// Whether `pubkey` is a local agent here that may have its own list,
/// restricted to `plugin`'s own agents when `plugin` is named.
async fn eligible_here(
    agents: &crate::app_agents::AppAgentHost,
    pubkey: &str,
    plugin: Option<&str>,
) -> Result<bool, String> {
    let agents = agents.agents()?;
    let pubkey = pubkey.to_owned();
    let plugin = plugin.map(str::to_owned);
    tokio::task::spawn_blocking(move || {
        agents
            .list()
            .map(|rows| match plugin.as_deref() {
                Some(plugin) => owns_eligible(&rows, &pubkey, plugin),
                None => eligible(&rows, &pubkey),
            })
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|_| "Agents are unavailable".to_string())?
}

enum SpawnAccess {
    None,
    DeviceOnly,
    Agent,
}

fn spawn_access(
    secrets: &[String],
    env_agent: Option<&str>,
    mcp_slots: &[String],
    declared: &buzzodz_plugins::HostProcess,
    revision: &str,
    protected: bool,
) -> Result<SpawnAccess, String> {
    if !secrets.iter().any(|s| s == SECRET) {
        return Ok(SpawnAccess::None);
    }
    if protected || !declared.agent_env {
        return Err("That secret is not available to this process".into());
    }
    if !mcp_slots.is_empty()
        && (revision != "bundled"
            || env_agent.is_none()
            || !mcp_slots.iter().all(|slot| is_slot(slot)))
    {
        return Err("Those MCP server values are not available to this process".into());
    }
    Ok(match env_agent {
        Some(_) => SpawnAccess::Agent,
        None => SpawnAccess::DeviceOnly,
    })
}

/// Re-verifies that `pubkey` is still an eligible unprotected local agent of
/// `plugin`'s own type, failing closed if ownership or eligibility changed.
pub(crate) async fn ensure_eligible_owner(
    agents: &crate::app_agents::AppAgentHost,
    pubkey: &str,
    plugin: &str,
) -> Result<(), String> {
    if !eligible_here(agents, pubkey, Some(plugin)).await? {
        return Err("That agent can't have environment variables of its own".into());
    }
    Ok(())
}

/// The lists a spawn gets: only an unprotected process that asks for them with
/// `SECRET` and whose validated manifest declares `agentEnv`. Without
/// `env_agent` it gets the device list alone; with one, that agent must be an
/// eligible local agent of `plugin`'s own type here. MCP slot values remain
/// bundled plugins only (`revision == "bundled"`). Decided before any list is
/// read, and revalidated after loading so concurrent ownership changes never
/// expose another plugin's variables.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn for_spawn(
    envs: &AgentEnvs,
    agents: &crate::app_agents::AppAgentHost,
    secrets: &[String],
    env_agent: Option<&str>,
    mcp_slots: &[String],
    declared: &buzzodz_plugins::HostProcess,
    plugin: &str,
    revision: &str,
    protected: bool,
) -> Result<Lists, String> {
    match spawn_access(secrets, env_agent, mcp_slots, declared, revision, protected)? {
        SpawnAccess::None => Ok(Lists::default()),
        SpawnAccess::DeviceOnly => Ok(envs.for_process(None, &[]).await),
        SpawnAccess::Agent => {
            let agent =
                env_agent.ok_or("That agent can't have environment variables of its own")?;
            // Fast pre-check before taking the turn lock or touching OS stores.
            ensure_eligible_owner(agents, agent, plugin).await?;
            let _turn = envs.lock_turn().await;
            ensure_eligible_owner(agents, agent, plugin).await?;
            let lists = envs.for_process(Some(agent), mcp_slots).await;
            ensure_eligible_owner(agents, agent, plugin).await?;
            Ok(lists)
        }
    }
}

#[tauri::command]
pub(crate) async fn agent_env_status(
    envs: tauri::State<'_, AgentEnvs>,
    agents: tauri::State<'_, crate::app_agents::AppAgentHost>,
    agent: Option<String>,
) -> Result<Status, String> {
    if let Some(agent) = &agent {
        if !eligible_here(&agents, agent, None).await? {
            return Err("This agent can't have environment variables of its own".into());
        }
    }
    envs.status(agent.as_deref()).await
}

#[tauri::command]
pub(crate) async fn agent_env_set(
    envs: tauri::State<'_, AgentEnvs>,
    agents: tauri::State<'_, crate::app_agents::AppAgentHost>,
    agent: Option<String>,
    rows: Vec<Row>,
) -> Result<(), String> {
    let Some(agent) = agent else {
        return envs.set_device(rows).await;
    };
    let agents = agents.agents()?;
    let pubkey = agent.clone();
    envs.set(&agent, rows, move || {
        agents
            .list()
            .map(|rows| eligible(&rows, &pubkey))
            .map_err(|error| error.to_string())
    })
    .await
}

#[tauri::command]
pub(crate) async fn agent_mcp_env_status(
    envs: tauri::State<'_, AgentEnvs>,
    agents: tauri::State<'_, crate::app_agents::AppAgentHost>,
    agent: String,
) -> Result<Status, String> {
    if !eligible_here(&agents, &agent, None).await? {
        return Err("This agent can't have MCP servers of its own".into());
    }
    envs.mcp_status(&agent).await
}

#[tauri::command]
pub(crate) async fn agent_mcp_env_values(
    envs: tauri::State<'_, AgentEnvs>,
    agents: tauri::State<'_, crate::app_agents::AppAgentHost>,
    agent: String,
) -> Result<List, String> {
    if !eligible_here(&agents, &agent, None).await? {
        return Err("This agent can't have MCP servers of its own".into());
    }
    envs.mcp_values(&agent).await
}

#[tauri::command]
pub(crate) async fn agent_mcp_env_set(
    envs: tauri::State<'_, AgentEnvs>,
    agents: tauri::State<'_, crate::app_agents::AppAgentHost>,
    agent: String,
    rows: Vec<Row>,
    remove: Vec<String>,
) -> Result<(), String> {
    let agents = agents.agents()?;
    let pubkey = agent.clone();
    envs.mcp_set(&agent, rows, remove, move || {
        agents
            .list()
            .map(|rows| eligible(&rows, &pubkey))
            .map_err(|error| error.to_string())
    })
    .await
}

#[cfg(test)]
#[path = "agent_env_tests.rs"]
pub(crate) mod tests;
