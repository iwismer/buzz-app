//! Long-lived processes a plugin starts from its manifest's `host.processes`:
//! stdin stays open for the plugin, and stdout and stderr stream back as they
//! arrive. A process belongs to the plugin that started it and to the page that
//! asked; it is killed when the plugin asks, when the page reloads, or when the
//! app exits. A page that reloaded hears nothing of it after. It runs with the
//! user's own access, with optional native containment for protected workers.
mod artifact;
mod claude_hooks;
mod protection;
use artifact::verify_artifact;
use claude_hooks::ClaudeHooks;
use protection::ProcessProtection;

use crate::credential_service::{CredentialService, Issued, ProtectedLaunch};
use crate::host_command::{
    effective_path, load_login_shell_environment, login_shell_environment, resolve_chosen,
    resolve_program,
};
use crate::{with_manager, PluginManager};
use buzzodz_plugins::{HostProcess, ProcessArtifact};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
#[cfg(unix)]
use std::os::unix::process::CommandExt as _;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::Manager as _;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::oneshot;

/// The agent a protection provider launches a process for.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProtectedAgent {
    pubkey: String,
    relay: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProcessMcpConnection {
    url: String,
    headers: Vec<ProcessMcpHeader>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ProcessMcpHeader {
    name: String,
    value: String,
}

/// Processes alive at once across all plugins.
const MAX_PROCESSES: usize = 64;
/// One write to a process's stdin.
const MAX_WRITE_BYTES: usize = 1024 * 1024;
const READ_BYTES: usize = 64 * 1024;
/// How long a process asked to stop has before it is killed outright.
const STOP_GRACE: Duration = Duration::from_secs(3);
/// How long Quit lets processes end on SIGTERM before it kills them. Claude
/// Code runs each tool command in a process group of its own and stops those
/// commands when asked to end, in well under a second; killed at once, it
/// leaves them running after Buzz is gone.
#[cfg(unix)]
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum ProcessEvent {
    Stdout {
        data: String,
    },
    Stderr {
        data: String,
    },
    /// The last event. `code` is absent when a signal ended it.
    Exit {
        code: Option<i32>,
    },
}

struct Entry {
    hooks: Option<ClaudeHooks>,
    plugin: String,
    /// Its process group, which is its own pid.
    #[cfg_attr(not(unix), allow(dead_code))]
    group: Option<u32>,
    stdin: Option<Arc<tokio::sync::Mutex<ChildStdin>>>,
    stop: Option<oneshot::Sender<()>>,
    /// Its Buzz credential, revoked once it exits and this entry goes.
    credential: Option<Arc<Issued>>,
    /// Tokens for its agents' tools, never its own environment; revoked with it.
    tools: Arc<ToolCredentials>,
    /// The agent a protection provider launched it for, if one did.
    launch: Option<ProtectedLaunch>,
}

/// One token per agent a shared host runs, each handed only to that agent's
/// tool processes.
#[derive(Default)]
struct ToolCredentials(Mutex<Option<Vec<ToolCredential>>>);
struct ToolCredential {
    pubkey: String,
    relay: String,
    issued: Issued,
    env: zeroize::Zeroizing<String>,
}
impl ToolCredentials {
    fn revoke(&self) {
        let mut held = self.0.lock().unwrap_or_else(|poison| poison.into_inner());
        for tool in held.take().unwrap_or_default() {
            tool.issued.revoke();
        }
    }
}

/// What a running process holds until it has exited; each releases on drop.
#[derive(Default)]
struct Leases {
    /// Holds managed deletion back while an attachment read runs.
    _read: Option<crate::host_files::FileReadLease>,
    /// Keeps the managed version it runs from installed.
    _version: Option<crate::managed_lease::VersionLease>,
}

#[derive(Clone, Default)]
pub(crate) struct HostProcesses {
    inner: Arc<Mutex<Registry>>,
}
#[derive(Default)]
struct Registry {
    next: u64,
    /// Counts page loads, so a spawn the page asked for before it reloaded is
    /// refused rather than left running with nobody listening.
    page: u64,
    entries: HashMap<u64, Entry>,
}
impl HostProcesses {
    fn registry(&self) -> std::sync::MutexGuard<'_, Registry> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn owned<T>(
        &self,
        plugin: &str,
        handle: u64,
        take: impl FnOnce(&mut Entry) -> T,
    ) -> Result<T, String> {
        let mut registry = self.registry();
        match registry.entries.get_mut(&handle) {
            Some(entry) if entry.plugin == plugin => Ok(take(entry)),
            _ => Err("No such process".into()),
        }
    }
    /// The current page load, for `start`.
    pub(crate) fn page(&self) -> u64 {
        self.registry().page
    }
    /// Starts `command`, owned by `plugin`, and streams its output to `on_event`,
    /// unless the page that asked during `page` has since gone.
    #[cfg(all(test, unix))]
    fn start(
        &self,
        page: u64,
        plugin: String,
        program: &str,
        command: Command,
        credential: Option<Issued>,
        on_event: Channel<ProcessEvent>,
    ) -> Result<u64, String> {
        self.start_guarded(
            page,
            plugin,
            program,
            command,
            credential,
            on_event,
            Leases::default(),
            false,
            None,
        )
    }
    #[allow(clippy::too_many_arguments)]
    fn start_guarded(
        &self,
        page: u64,
        plugin: String,
        program: &str,
        mut command: Command,
        credential: Option<Issued>,
        on_event: Channel<ProcessEvent>,
        leases: Leases,
        claude_hooks: bool,
        launch: Option<ProtectedLaunch>,
    ) -> Result<u64, String> {
        let state = self.clone();
        let credential = credential.map(Arc::new);
        let tools = Arc::new(ToolCredentials(Mutex::new(Some(Vec::new()))));
        let mut registry = self.registry();
        if registry.page != page {
            return Err("The page reloaded".into());
        }
        if registry.entries.len() >= MAX_PROCESSES {
            return Err("Too many processes are running".into());
        }
        // A job, unlike killing the child, also ends the helpers it starts.
        #[cfg(windows)]
        let job = crate::host_command::windows_job::WindowsJob::new()
            .ok_or_else(|| format!("Could not start {program}"))?;
        #[cfg(windows)]
        let mut child = job
            .spawn_hidden(&mut command)
            .map_err(|error| format!("Could not start {program}: {error}"))?;
        #[cfg(not(windows))]
        let mut child = command
            .spawn()
            .map_err(|error| format!("Could not start {program}: {error}"))?;
        let handle = registry.next;
        let hooks = if claude_hooks {
            Some(ClaudeHooks::new(
                child.id().ok_or("Claude has no process group")?,
            ))
        } else {
            None
        };
        registry.next += 1;
        let (stop, stopped) = oneshot::channel();
        registry.entries.insert(
            handle,
            Entry {
                hooks: hooks.clone(),
                plugin,
                group: child.id(),
                stdin: child
                    .stdin
                    .take()
                    .map(|stdin| Arc::new(tokio::sync::Mutex::new(stdin))),
                stop: Some(stop),
                credential: credential.clone(),
                tools: tools.clone(),
                launch,
            },
        );
        drop(registry);

        let (gone, reader_gone) = oneshot::channel::<()>();
        let gone = Arc::new(Mutex::new(Some(gone)));
        let readers = [
            child.stdout.take().map(|out| {
                forward(
                    out,
                    Stream::Stdout,
                    on_event.clone(),
                    gone.clone(),
                    hooks.clone(),
                )
            }),
            child
                .stderr
                .take()
                .map(|err| forward(err, Stream::Stderr, on_event.clone(), gone.clone(), None)),
        ];
        #[cfg(unix)]
        let group = child.id().map(|pid| pid as i32);
        tauri::async_runtime::spawn(async move {
            let mut stopped = stopped;
            let mut reader_gone = reader_gone;
            let status = tokio::select! {
                status = child.wait() => status.ok(),
                _ = async {
                    // Only a sent signal counts: a closed pipe drops its sender,
                    // and a process may close its output and carry on.
                    tokio::select! {
                        Ok(()) = &mut stopped => {},
                        Ok(()) = &mut reader_gone => {},
                        else => std::future::pending::<()>().await,
                    }
                } => {
                    #[cfg(unix)]
                    if let Some(group) = group {
                        unsafe { libc::kill(-group, libc::SIGTERM) };
                    }
                    // Windows has no SIGTERM. Stopping closed its input,
                    // which an agent reads as its end; whatever is still
                    // running after the grace period goes with its job.
                    let ended = tokio::time::timeout(STOP_GRACE, child.wait()).await;
                    #[cfg(windows)]
                    let ended = match ended {
                        Err(_) => {
                            job.terminate(STOP_GRACE).await;
                            tokio::time::timeout(STOP_GRACE, child.wait()).await
                        }
                        ended => ended,
                    };
                    match ended {
                        Ok(status) => status.ok(),
                        Err(_) => {
                            let _ = child.start_kill();
                            child.wait().await.ok()
                        }
                    }
                }
            };
            // Its token dies with it, even while a descendant that left its
            // group still holds the pipes or the environment.
            if let Some(credential) = &credential {
                credential.revoke();
            }
            tools.revoke();
            if let Some(hooks) = &hooks {
                hooks.close();
            }
            // Descendants that outlived it go with it.
            #[cfg(unix)]
            if let Some(group) = group {
                unsafe { libc::kill(-group, libc::SIGKILL) };
            }
            #[cfg(windows)]
            job.terminate(STOP_GRACE).await;
            for reader in readers.into_iter().flatten() {
                let _ = reader.await;
            }
            let mut registry = state.registry();
            registry.entries.remove(&handle);
            // A page that reloaded is told nothing: it stopped the process by
            // going, and may run until it unloads, taking the exit for a failure.
            let reloaded = registry.page != page;
            drop(registry);
            // The child and all output readers have actually settled. Release before
            // Exit so a caller awaiting its complete byte snapshot can then delete.
            drop(leases);
            if !reloaded {
                let _ = on_event.send(ProcessEvent::Exit {
                    code: status.and_then(|status| status.code()),
                });
            }
        });
        Ok(handle)
    }
    async fn write(
        &self,
        plugin: &str,
        handle: u64,
        data: String,
        close: bool,
    ) -> Result<(), String> {
        if data.len() > MAX_WRITE_BYTES {
            return Err("Write is too large".into());
        }
        let (stdin, hooks) = self.owned(plugin, handle, |entry| {
            (
                if close {
                    entry.stdin.take()
                } else {
                    entry.stdin.clone()
                },
                entry.hooks.clone(),
            )
        })?;
        let stdin = stdin.ok_or("The process input is closed")?;
        let mut stdin = stdin.lock().await;
        if let Some(hooks) = &hooks {
            hooks.input(data.as_bytes())?;
        }
        let written = async {
            stdin.write_all(data.as_bytes()).await?;
            stdin.flush().await
        };
        let result = written.await;
        if result.is_err() {
            if let Some(hooks) = hooks {
                hooks.trip();
            }
        }
        result.map_err(|_| "The process is not reading its input".into())
    }
    fn kill(&self, plugin: &str, handle: u64) -> Result<(), String> {
        if let Some(stop) = self.owned(plugin, handle, |entry| {
            entry.stdin = None;
            entry.stop.take()
        })? {
            let _ = stop.send(());
        }
        Ok(())
    }
    /// Stops every process, without telling the page: it is gone.
    pub(crate) fn stop_all(&self) {
        let mut registry = self.registry();
        registry.page += 1;
        for entry in registry.entries.values_mut() {
            entry.stdin = None;
            if let Some(stop) = entry.stop.take() {
                let _ = stop.send(());
            }
        }
    }
    /// Asks every process group to end, waits briefly for them, and kills
    /// what is left: the app is exiting, and its async tasks may not run again
    /// to stop them. On Windows each process's job kills it when the app's
    /// handle to the job closes.
    pub(crate) fn shutdown(&self) {
        #[cfg(unix)]
        self.shutdown_within(SHUTDOWN_GRACE);
        #[cfg(not(unix))]
        self.stop_all();
    }
    #[cfg(unix)]
    fn shutdown_within(&self, grace: Duration) {
        self.stop_all();
        let groups: Vec<i32> = self
            .registry()
            .entries
            .values()
            .filter_map(|entry| entry.group)
            .map(|group| group as i32)
            .collect();
        for &group in &groups {
            unsafe { libc::kill(-group, libc::SIGTERM) };
        }
        // A group is gone once kill finds nobody in it. Each leader's task
        // reaps it meanwhile; macOS already refuses a group of zombies.
        let until = std::time::Instant::now() + grace;
        while std::time::Instant::now() < until
            && groups
                .iter()
                .any(|&group| unsafe { libc::kill(-group, 0) } == 0)
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        for &group in &groups {
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
    }
}

#[derive(Clone, Copy)]
enum Stream {
    Stdout,
    Stderr,
}

/// Starts the declared process `process_id` with `args` after its declared
/// arguments. `env` adds variables (`null` removes one) to the app's own
/// environment, less any Buzz identity: an agent's key never leaves the app.
/// `secrets` names native-held secrets, each only for the processes it belongs
/// to; a secret that is not saved is left unset. `agent-env`, the device's list
/// then the local agent `env_agent`'s and the values of its MCP slots
/// `mcp_slots`, is set before `env` so the harness's variables win; the
/// others are set after it.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn plugin_host_process_spawn<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    manager: tauri::State<'_, PluginManager>,
    processes: tauri::State<'_, HostProcesses>,
    id: String,
    revision: String,
    process_id: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, Option<String>>>,
    on_event: Channel<ProcessEvent>,
    mcp: Option<ProcessMcpConnection>,
    protection: Option<ProcessProtection>,
    agent_credential: Option<bool>,
    protected_agent: Option<ProtectedAgent>,
    secrets: Option<Vec<String>>,
    env_agent: Option<String>,
    version: Option<String>,
    mcp_slots: Option<Vec<String>>,
) -> Result<u64, String> {
    // Any plugin process with either ID conservatively blocks managed deletion
    // app-wide, regardless of program/path. Attachment adapters use these IDs.
    // Reserve before awaits; the actual child/output monitor owns the lease.
    let read_lease = matches!(process_id.as_str(), "read" | "read-protected")
        .then(crate::host_files::FileReadLease::new)
        .transpose()?;
    let page = processes.page();
    let plugin = id.clone();
    let grants_revision = revision.clone();
    let (declared, registry, policies, manager) = with_manager(manager, move |manager| {
        let registry = manager.storage_root().to_path_buf();
        let policies = manager.managed_policy_paths();
        declared_process(&manager, &id, &grants_revision, &process_id)
            .map(|declared| (declared, registry, policies, manager))
    })
    .await?;
    if args.len() > 256 || args.iter().any(|arg| arg.contains('\0')) {
        return Err("Invalid process arguments".into());
    }
    let environment = env.unwrap_or_default();
    let (declared, args) = chosen(declared, args, cwd.as_deref())?;
    let protected = protection.is_some();
    // A version names which managed copy to run, so it only goes with one.
    if version.is_some() != declared.managed.is_some() || (protected && version.is_some()) {
        return Err("A version goes only with an unprotected managed process".into());
    }
    if protected {
        if !cfg!(target_os = "macos") {
            return Err("Protected workers require macOS".into());
        }
        // HMR sources are mutable outside the native-owned application bundle.
        if tauri::is_dev() {
            return Err("Use a packaged Buzz build for protected workers; development frontends are mutable".into());
        }
    }
    load_login_shell_environment().await;
    let path = effective_path();
    let controls = if protected {
        Some(
            app.state::<crate::agent_state::AgentState>()
                .agents_root()?
                .to_path_buf(),
        )
    } else {
        None
    };
    let resources = app.path().resource_dir().ok();
    let descriptor = at_home(declared.clone())?;
    // A chosen program is found the way `env` would: on the PATH it starts with.
    let launch_path = if declared.chosen {
        child_path(&environment, &path, appimage_bundle().as_deref())?
    } else {
        path.clone()
    };
    let store = controls.as_ref().map(|root| root.join("artifacts"));
    // Native engines can be hundreds of MB; read/hash/copy off the async runtime.
    let (program, version_lease) = tauri::async_runtime::spawn_blocking(move || {
        if let Some(store) = store {
            return protected_program_path(&descriptor, || resources, &store)
                .map(|program| (program, None));
        }
        if let Some(managed) = &descriptor.managed {
            let version = version
                .as_deref()
                .ok_or("A managed process needs a version")?;
            let root = crate::managed::root(&managed.dir)?;
            return crate::managed_lease::VersionLease::program(
                &root,
                &descriptor,
                version,
                manager,
            )
            .map(|(program, lease)| (program, Some(lease)));
        }
        program_path(&descriptor, || resources, &launch_path).map(|program| (program, None))
    })
    .await
    .map_err(|_| "Artifact preparation failed")??;
    let artifact_parent = declared.artifact.as_ref().map(|_| {
        program
            .parent()
            .expect("absolute artifact path has a parent")
            .to_path_buf()
    });
    let helper = if mcp.is_some() {
        let resources = app.path().resource_dir().map_err(|_| "No app resources")?;
        Some(resources.join("bin").join(if cfg!(windows) {
            "buzz-agent-command.exe"
        } else {
            "buzz-agent-command"
        }))
    } else {
        None
    };
    let claude_hooks = runs_protected_claude(&plugin, &declared.id, protected);
    let mut command = if let Some(protection) = protection {
        let mut protection = protection.at_home()?;
        // A signed managed policy can install plugins without review. A missing file,
        // even in missing folders, is protected by name. Only a path whose folders are
        // all missing up to `/` can't be, and a worker can't sign a policy there.
        protection.read_only_paths.extend(
            policies
                .into_iter()
                .filter(|path| protection::protectable(path)),
        );
        let controls = controls.ok_or("Agent controls are unavailable")?;
        std::fs::create_dir_all(&controls).map_err(|_| "Agent controls are unavailable")?;
        let executable =
            std::env::current_exe().map_err(|_| "Application executable is unavailable")?;
        let bundle = executable
            .ancestors()
            .find(|p| p.extension().is_some_and(|extension| extension == "app"))
            .map(std::path::Path::to_path_buf)
            .unwrap_or(executable);
        let mut protected_roots = vec![controls, bundle, registry];
        if let Some(parent) = artifact_parent {
            protected_roots.push(parent);
        }
        let profile = protection.profile(&protected_roots)?;
        process_command(
            &program,
            helper.as_deref(),
            Some(&profile),
            &declared.args,
            &args,
        )
    } else {
        process_command(&program, helper.as_deref(), None, &declared.args, &args)
    };
    let secrets = secrets.unwrap_or_default();
    // Only a process that asks for the list touches the agent stores.
    let agent_env = if secrets.iter().any(|s| s == crate::agent_env::SECRET) {
        crate::agent_env::for_spawn(
            &app.state(),
            &app.state(),
            &secrets,
            env_agent.as_deref(),
            mcp_slots.as_deref().unwrap_or_default(),
            &declared,
            &plugin,
            &revision,
            protected,
        )
        .await?
    } else {
        Default::default()
    };
    set_environment(
        &mut command,
        login_shell_environment(),
        &agent_env,
        &path,
        &environment,
        &app.package_info().version.to_string(),
    )?;
    if protected {
        for name in std::env::vars_os()
            .map(|(name, _)| name)
            .chain(environment.keys().map(std::ffi::OsString::from))
            .chain(
                login_shell_environment()
                    .iter()
                    .map(|(name, _)| name.clone()),
            )
        {
            let text = name.to_string_lossy();
            if matches!(
                text.as_ref(),
                "BASH_ENV" | "ENV" | "NODE_OPTIONS" | "NODE_PATH"
            ) || text.starts_with("LD_")
                || text.starts_with("DYLD_")
            {
                command.env_remove(name);
            }
        }
    }
    grant_secrets(
        &mut command,
        &secrets,
        &plugin,
        &declared.id,
        &agent_env,
        &app.state(),
    )
    .await?;
    if let Some(mcp) = mcp {
        command.env(
            "BUZZ_AGENT_CONNECTION",
            serde_json::to_string(&mcp).map_err(|error| error.to_string())?,
        );
    }
    // Only a protected process may be launched for an agent, and only by the
    // provider that agent's saved protection names.
    let launch = match protected_agent {
        Some(_) if !protected => {
            return Err("Only a protected process is launched for an agent".into())
        }
        Some(agent) => Some(
            app.state::<CredentialService>()
                .protected_launch(&plugin, agent.pubkey, agent.relay)
                .await?,
        ),
        None => None,
    };
    // Acts for nobody until `plugin_host_process_bind_agent` names its agent.
    let credential = match agent_credential {
        Some(true) => app.state::<CredentialService>().issue().await?,
        _ => None,
    };
    let credential = credential.map(|(issued, env)| {
        command.env(crate::credential_service::ENV, &*env);
        issued
    });
    if let Some(cwd) = cwd {
        let directory = expand_home(&cwd)?;
        std::fs::create_dir_all(&directory)
            .map_err(|_| "Could not create the process directory")?;
        command.current_dir(directory);
    }
    #[cfg(unix)]
    command.as_std_mut().process_group(0);

    // Final ownership revalidation with zero awaits before command.spawn(),
    // serialized against app_agent_set_type.
    let envs = app.state::<crate::agent_env::AgentEnvs>();
    let _env_turn = if secrets.iter().any(|s| s == crate::agent_env::SECRET) {
        if let Some(agent) = env_agent.as_deref() {
            let turn = envs.lock_turn().await;
            crate::agent_env::ensure_eligible_owner(&app.state(), agent, &plugin).await?;
            Some(turn)
        } else {
            None
        }
    } else {
        None
    };

    processes.start_guarded(
        page,
        plugin,
        &declared.program,
        command,
        credential,
        on_event,
        Leases {
            _read: read_lease,
            _version: version_lease,
        },
        claude_hooks,
        launch,
    )
}

/// Sets a process's environment: the app's own, less any AppImage bundle
/// paths, plus the `login_shell` variables it forwards and then the agent's
/// `agent_env`, less any Buzz identity these hold, plus the plugin's
/// `environment` (`None` removes a variable), which wins over `agent_env`
/// except for an Anthropic API key the agent's own list sets.
/// `BUZZ_VERSION` is always this app's version, so a command can tell it runs
/// under Buzz.
pub(crate) fn set_environment(
    command: &mut Command,
    login_shell: &[(std::ffi::OsString, std::ffi::OsString)],
    agent_env: &crate::agent_env::Lists,
    path: &OsStr,
    environment: &HashMap<String, Option<String>>,
    version: &str,
) -> Result<(), String> {
    remove_bundle_environment(command);
    command.envs(login_shell.iter().cloned());
    command.envs(agent_env.vars().cloned());
    // Never pass on an identity the app was started with, even one the user
    // asked their login shell or the agent list to forward.
    for name in std::env::vars_os()
        .map(|(name, _)| name)
        .chain(login_shell.iter().map(|(name, _)| name.clone()))
        .chain(agent_env.vars().map(|(name, _)| name.clone()))
    {
        if is_identity_variable(&name) {
            command.env_remove(&name);
        }
    }
    set_host_path(command, path);
    for (name, value) in environment {
        if name.is_empty() || name.contains(['=', '\0']) {
            return Err("Invalid environment variable".into());
        }
        match value {
            Some(value) => command.env(name, value),
            None => command.env_remove(name),
        };
    }
    // An Anthropic key saved for the agent is one the person chose for it,
    // unlike an inherited one or the device list's, which a harness may
    // remove: Claude does when it uses the person's own setup.
    if let Some((name, value)) = agent_env.own_key() {
        command.env(name, value);
    }
    command.env("BUZZ_VERSION", version);
    Ok(())
}

/// Sets the native-held `secrets` process `process_id` of `plugin` asks for,
/// refusing any it may not have. `agent_env`'s lists are already set.
pub(crate) async fn grant_secrets(
    command: &mut Command,
    secrets: &[String],
    plugin: &str,
    process_id: &str,
    agent_env: &crate::agent_env::Lists,
    shared: &crate::claude_key::ClaudeKey,
) -> Result<(), String> {
    for secret in secrets {
        if secret == crate::agent_env::SECRET {
            continue;
        }
        if secret != crate::claude_key::SECRET || !crate::claude_key::may_have(plugin, process_id) {
            return Err("That secret is not available to this process".into());
        }
        let shared = match agent_env.key() {
            Some(_) => None,
            None => shared.key().await?,
        };
        set_claude_key(command, agent_env, shared.as_deref().map(|key| &**key));
    }
    Ok(())
}

/// Sets the Anthropic key for a launch granted `claude_key::SECRET`: the
/// agent's own list's, then the device list's, then `shared`.
fn set_claude_key(
    command: &mut Command,
    agent_env: &crate::agent_env::Lists,
    shared: Option<&str>,
) {
    if let Some((name, value)) = agent_env.key() {
        command.env(name, value);
    } else if let Some(key) = shared {
        command.env(crate::claude_key::ENV, key);
    }
}

pub(crate) fn is_identity_variable(name: &OsStr) -> bool {
    let name = name.to_string_lossy().to_ascii_uppercase();
    name.starts_with("BUZZ_") || name.starts_with("NOSTR_")
}

pub(crate) fn remove_bundle_environment(command: &mut Command) {
    // An AppImage's launcher points library, data and program paths into its
    // bundle for the app alone; a host program loading the bundle's older
    // OpenSSL fails. First, so nothing below can be undone by it.
    let bundle = appimage_bundle();
    if let Some(bundle) = &bundle {
        for (name, value) in std::env::vars_os() {
            match without_bundle_paths(&value, bundle) {
                Some(Some(kept)) => command.env(&name, kept),
                Some(None) => command.env_remove(&name),
                None => command,
            };
        }
    }
}

pub(crate) fn set_host_path(command: &mut Command, path: &OsStr) {
    match without_appimage(path, appimage_bundle().as_deref()) {
        Some(path) => command.env("PATH", path),
        None => command.env_remove("PATH"),
    };
}

/// The PATH a child gets from the host's `path`: less the entries in `bundle`,
/// the AppImage this app runs from, and `None` when none are left.
fn without_appimage(path: &OsStr, bundle: Option<&Path>) -> Option<OsString> {
    match bundle.and_then(|bundle| without_bundle_paths(path, bundle)) {
        Some(kept) => kept,
        None => Some(path.to_owned()),
    }
}

/// The mounted or extracted AppImage this app runs from: `APPDIR` only when
/// it holds this executable, not one inherited from another AppImage.
fn appimage_bundle() -> Option<PathBuf> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let bundle = PathBuf::from(std::env::var_os("APPDIR")?);
    // A root `APPDIR` would hold every path, so it names no bundle.
    (bundle.is_absolute()
        && bundle.parent().is_some()
        && std::env::current_exe().ok()?.starts_with(&bundle))
    .then_some(bundle)
}

/// `value`'s path list less its entries in the bundle at `appdir`, when it
/// has any there: `Some(None)` when none of the person's own are left.
fn without_bundle_paths(value: &OsStr, appdir: &Path) -> Option<Option<OsString>> {
    let paths: Vec<PathBuf> = std::env::split_paths(value).collect();
    if !paths.iter().any(|path| path.starts_with(appdir)) {
        return None;
    }
    // Also drops an empty entry, which a launcher's `$APPDIR/usr/lib:$LD_LIBRARY_PATH`
    // leaves and which would mean the current folder.
    let kept: Vec<PathBuf> = paths
        .into_iter()
        .filter(|path| !path.as_os_str().is_empty() && !path.starts_with(appdir))
        .collect();
    let joined = std::env::join_paths(kept).ok()?;
    Some((!joined.is_empty()).then_some(joined))
}

/// A chosen process runs the program its caller names first, with the rest
/// as its arguments; any other runs its declared program with all of them.
fn chosen(
    declared: HostProcess,
    args: Vec<String>,
    cwd: Option<&str>,
) -> Result<(HostProcess, Vec<String>), String> {
    if !declared.chosen {
        return Ok((declared, args));
    }
    let (program, rest) = args
        .split_first()
        .filter(|(program, _)| !program.is_empty())
        .ok_or("Name the program to start")?;
    let path = Path::new(program);
    let folders: &[char] = if cfg!(windows) { &['/', '\\'] } else { &['/'] };
    // `C:tool` would run from Buzz's own folder on drive C, and on Windows any
    // other colon in a bare name names a drive or a stream.
    if (!path.has_root() && matches!(path.components().next(), Some(Component::Prefix(_))))
        || (cfg!(windows) && !program.contains(folders) && program.contains(':'))
    {
        return Err("Use a program name or its full path".into());
    }
    // A path with a folder that isn't absolute starts from the child's
    // working folder on every OS, never from Buzz's own.
    let program = if program.contains(folders) && !path.is_absolute() {
        let cwd = cwd.ok_or("A program with a folder needs a working folder")?;
        expand_home(cwd)?
            .join(program)
            .to_string_lossy()
            .into_owned()
    } else {
        program.clone()
    };
    Ok((
        HostProcess {
            program,
            ..declared
        },
        rest.to_vec(),
    ))
}

/// The PATH a process gets from `set_environment`: its caller's, which on
/// Windows may be spelled `Path`, else the host's `path`. A removed one is empty.
/// Two spellings at once are refused, since either could win.
fn child_path(
    environment: &HashMap<String, Option<String>>,
    path: &OsStr,
    bundle: Option<&Path>,
) -> Result<OsString, String> {
    let named = |name: &str| {
        if cfg!(windows) {
            name.eq_ignore_ascii_case("PATH")
        } else {
            name == "PATH"
        }
    };
    let mut found = environment.iter().filter(|(name, _)| named(name));
    match (found.next(), found.next()) {
        (Some(_), Some(_)) => Err("PATH is set more than once".into()),
        (Some((_, value)), None) => Ok(value.as_deref().unwrap_or_default().into()),
        (None, _) => Ok(without_appimage(path, bundle).unwrap_or_default()),
    }
}

/// The verified target stays inside the MCP prefix and the same containment.
fn process_command(
    program: &std::path::Path,
    helper: Option<&std::path::Path>,
    profile: Option<&str>,
    declared_args: &[String],
    args: &[String],
) -> Command {
    let executable = helper.unwrap_or(program);
    let mut command = if let Some(profile) = profile {
        let mut command = Command::new("/usr/bin/sandbox-exec");
        command.args(["-p", profile]).arg(executable);
        command
    } else {
        Command::new(executable)
    };
    if helper.is_some() {
        command.arg("--launch").arg(program);
    }
    command
        .args(declared_args)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

/// Writes `data` to the process's stdin; `close` then ends its input.
#[tauri::command]
pub(crate) async fn plugin_host_process_write(
    processes: tauri::State<'_, HostProcesses>,
    id: String,
    handle: u64,
    data: String,
    close: bool,
) -> Result<(), String> {
    processes.write(&id, handle, data, close).await
}

/// Lets a process spawned with an agent credential act as that agent, once:
/// a spare harness process is bound when an agent takes it.
#[tauri::command]
pub(crate) async fn plugin_host_process_bind_agent(
    processes: tauri::State<'_, HostProcesses>,
    credentials: tauri::State<'_, CredentialService>,
    id: String,
    handle: u64,
    pubkey: String,
    relay: String,
) -> Result<(), String> {
    // None was issued where there is no transport (Windows): nothing to bind.
    let (credential, launch) = processes.owned(&id, handle, |entry| {
        (entry.credential.clone(), entry.launch.clone())
    })?;
    match credential {
        Some(issued) => {
            credentials
                .bind(&issued, &id, launch.as_ref(), pubkey, relay)
                .await
        }
        None => Ok(()),
    }
}

/// The environment value that lets this agent's tools, run by a host shared
/// by several agents, act as it; the same one for every call. It is revoked
/// once the host exits. None where there is no transport (Windows).
#[tauri::command]
pub(crate) async fn plugin_host_process_tool_credential(
    processes: tauri::State<'_, HostProcesses>,
    credentials: tauri::State<'_, CredentialService>,
    id: String,
    handle: u64,
    pubkey: String,
    relay: String,
) -> Result<Option<String>, String> {
    processes
        .tool_credential(&credentials, &id, handle, pubkey, relay)
        .await
}

impl HostProcesses {
    async fn tool_credential(
        &self,
        credentials: &CredentialService,
        id: &str,
        handle: u64,
        pubkey: String,
        relay: String,
    ) -> Result<Option<String>, String> {
        self.tool_credential_after_miss(credentials, id, handle, pubkey, relay, async {})
            .await
    }

    /// [`Self::tool_credential`], awaiting `after_miss` once no current token
    /// was found, so a test can hold competing callers past that point.
    async fn tool_credential_after_miss(
        &self,
        credentials: &CredentialService,
        id: &str,
        handle: u64,
        pubkey: String,
        relay: String,
        after_miss: impl std::future::Future<Output = ()>,
    ) -> Result<Option<String>, String> {
        let (tools, launch) = self.owned(id, handle, |entry| {
            (entry.tools.clone(), entry.launch.clone())
        })?;
        // A protected host's tokens all act for the agent it was launched
        // for, under its protection then: once that changes, none acts again.
        let protection_current = match &launch {
            Some(launch) => credentials.launch_current(launch).await,
            None => true,
        };
        // This agent's token, if it still acts. One outlived by the agent's
        // removal and re-adding, or by a sign-out, is dropped, which revokes it
        // for good, so a fresh one is issued for the agent as it is now.
        let current = |list: &mut Vec<ToolCredential>| {
            list.retain(|tool| {
                tool.pubkey != pubkey
                    || tool.relay != relay
                    || (protection_current && credentials.acts(&tool.issued))
            });
            list.iter()
                .find(|tool| tool.pubkey == pubkey && tool.relay == relay)
                .map(|tool| tool.env.to_string())
        };
        {
            let mut guard = tools.0.lock().unwrap_or_else(|poison| poison.into_inner());
            if let Some(env) = current(guard.as_mut().ok_or("The process has exited")?) {
                return Ok(Some(env));
            }
        }
        after_miss.await;
        let Some((issued, env)) = credentials.issue().await? else {
            return Ok(None);
        };
        credentials
            .bind(&issued, id, launch.as_ref(), pubkey.clone(), relay.clone())
            .await
            .inspect_err(|_| issued.revoke())?;
        let mut guard = tools.0.lock().unwrap_or_else(|poison| poison.into_inner());
        let Some(list) = guard.as_mut() else {
            issued.revoke();
            return Err("The process has exited".into());
        };
        // A concurrent call for the same agent won: keep one token.
        if let Some(env) = current(list) {
            issued.revoke();
            return Ok(Some(env));
        }
        let value = env.to_string();
        list.push(ToolCredential {
            pubkey,
            relay,
            issued,
            env,
        });
        Ok(Some(value))
    }
}

/// Asks the process to stop, then kills it and its descendants. Its `exit`
/// event follows.
#[tauri::command]
pub(crate) fn plugin_host_process_kill(
    processes: tauri::State<'_, HostProcesses>,
    id: String,
    handle: u64,
) -> Result<(), String> {
    processes.kill(&id, handle)
}

/// Streams one pipe to the page as text. A page that stops listening stops
/// the process too.
fn forward(
    mut pipe: impl AsyncRead + Unpin + Send + 'static,
    stream: Stream,
    channel: Channel<ProcessEvent>,
    gone: Arc<Mutex<Option<oneshot::Sender<()>>>>,
    hooks: Option<ClaudeHooks>,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let mut buffer = vec![0; READ_BYTES];
        let mut pending = Vec::new();
        loop {
            let read = match pipe.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => read,
            };
            pending.extend_from_slice(&buffer[..read]);
            if let Some(hooks) = &hooks {
                if let Err(reason) = hooks.output(&buffer[..read]) {
                    // The guard has killed the worker; say why before it exits.
                    if reason != claude_hooks::STOPPED {
                        let _ = channel.send(ProcessEvent::Stderr {
                            data: format!("{reason}\n"),
                        });
                    }
                    break;
                }
            }
            let data = take_text(&mut pending);
            if data.is_empty() {
                continue;
            }
            let event = match stream {
                Stream::Stdout => ProcessEvent::Stdout { data },
                Stream::Stderr => ProcessEvent::Stderr { data },
            };
            if channel.send(event).is_err() {
                if let Some(gone) = gone
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take()
                {
                    let _ = gone.send(());
                }
                break;
            }
        }
    })
}

/// The complete UTF-8 text in `pending`, leaving a character split across
/// reads for the next one. Invalid bytes become U+FFFD.
fn take_text(pending: &mut Vec<u8>) -> String {
    let complete = match std::str::from_utf8(pending) {
        Ok(_) => pending.len(),
        // An incomplete trailing sequence waits for its remaining bytes.
        Err(error) if error.error_len().is_none() => error.valid_up_to(),
        Err(_) => pending.len(),
    };
    let rest = pending.split_off(complete);
    let text = String::from_utf8_lossy(pending).into_owned();
    *pending = rest;
    text
}

/// Only the protected Claude CLI speaks the hook protocol; the plugin's other
/// protected workers, such as its file reader, print arbitrary output.
fn runs_protected_claude(plugin: &str, process_id: &str, protected: bool) -> bool {
    protected
        && plugin == "buzz.claude-code"
        && matches!(
            process_id,
            "claude-protected-arm64" | "claude-protected-x64"
        )
}

/// A host command's artifact, verified where it is installed, as an
/// uncontained process's is.
pub(crate) fn verified_artifact(mut artifact: ProcessArtifact) -> Result<PathBuf, String> {
    artifact.path = expand_home(&artifact.path)?.to_string_lossy().into_owned();
    verify_artifact(&artifact)
}

/// Whether `name` is set in the environment process `process_id` would start
/// with, for a name its manifest lists in `managed.envPresence`. Built the
/// way a spawn builds it, `envAgent`'s list included; never the value.
#[tauri::command]
pub(crate) async fn plugin_host_env_present<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    process_id: String,
    name: String,
    env_agent: Option<String>,
) -> Result<bool, String> {
    let plugin = id.clone();
    let lookup = revision.clone();
    let declared = with_manager(manager, move |manager| {
        declared_process(&manager, &id, &lookup, &process_id)
    })
    .await?;
    if !declared
        .managed
        .as_ref()
        .is_some_and(|managed| managed.env_presence.contains(&name))
    {
        return Err("The variable is not declared".into());
    }
    let command =
        spawn_environment(&app, &declared, &plugin, &revision, env_agent.as_deref()).await?;
    Ok(env_present(&command, &name))
}

/// Whether a process started with `command` gets `name` with a value.
pub(crate) fn env_present(command: &Command, name: &str) -> bool {
    inherited(command, name).is_some_and(|value| !value.is_empty())
}

/// The folder `name` names in the environment a declared process would start
/// with, when that is an absolute path, for a name its manifest lists in
/// `managed.envFolders`, which only a bundled plugin declares.
#[tauri::command]
pub(crate) async fn plugin_host_env_folder<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    process_id: String,
    name: String,
) -> Result<Option<String>, String> {
    let plugin = id.clone();
    let lookup = revision.clone();
    let declared = with_manager(manager, move |manager| {
        declared_process(&manager, &id, &lookup, &process_id)
    })
    .await?;
    if !folder_declared(&declared, &name) {
        return Err("The variable is not declared".into());
    }
    let command = spawn_environment(&app, &declared, &plugin, &revision, None).await?;
    Ok(inherited(&command, &name)
        .and_then(|value| value.into_string().ok())
        .filter(|value| std::path::Path::new(value).is_absolute()))
}

/// Whether `process` lists `name` in `managed.envFolders`.
fn folder_declared(process: &HostProcess, name: &str) -> bool {
    process
        .managed
        .as_ref()
        .is_some_and(|managed| managed.env_folders.iter().any(|declared| declared == name))
}

/// A declared process's NO_PROXY and no_proxy, empty where unset, and whether
/// it would start with a proxy, whose value (it may hold a password) is never
/// returned.
#[tauri::command]
pub(crate) async fn plugin_host_proxy_environment<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    process_id: String,
    env_agent: Option<String>,
) -> Result<serde_json::Value, String> {
    let plugin = id.clone();
    let lookup = revision.clone();
    let declared = with_manager(manager, move |manager| {
        declared_process(&manager, &id, &lookup, &process_id)
    })
    .await?;
    let command =
        spawn_environment(&app, &declared, &plugin, &revision, env_agent.as_deref()).await?;
    Ok(proxy_environment(&command))
}

/// The proxy settings a process started with `command` gets.
fn proxy_environment(command: &Command) -> serde_json::Value {
    let value = |name: &str| {
        inherited(command, name)
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default()
    };
    let proxied = [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ]
    .iter()
    .any(|name| !value(name).is_empty());
    serde_json::json!({
        "lists": [value("NO_PROXY"), value("no_proxy")],
        "proxied": proxied,
    })
}

/// A variable as a process started with `command`'s environment gets it.
fn inherited(command: &Command, name: &str) -> Option<std::ffi::OsString> {
    match command
        .as_std()
        .get_envs()
        // Windows names variables without regard to case.
        .find(|(key, _)| {
            if cfg!(windows) {
                key.eq_ignore_ascii_case(name)
            } else {
                *key == OsStr::new(name)
            }
        }) {
        Some((_, value)) => value.map(OsStr::to_owned),
        None => std::env::var_os(name),
    }
}

/// A command with the environment `declared` would spawn with, as
/// `plugin_host_process_spawn` builds it.
pub(crate) async fn spawn_environment<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    declared: &HostProcess,
    plugin: &str,
    revision: &str,
    env_agent: Option<&str>,
) -> Result<Command, String> {
    load_login_shell_environment().await;
    // Checking saved agent variables (envPresence, proxyEnvironment) remains bundled-only.
    let secrets = [crate::agent_env::SECRET.to_owned()];
    let agent_env = if declared.agent_env && revision == "bundled" {
        crate::agent_env::for_spawn(
            &app.state(),
            &app.state(),
            &secrets,
            env_agent,
            // Its MCP values are named only for the harness that starts the servers.
            &[],
            declared,
            plugin,
            revision,
            false,
        )
        .await?
    } else {
        Default::default()
    };
    let mut command = Command::new("buzz-environment");
    set_environment(
        &mut command,
        login_shell_environment(),
        &agent_env,
        &effective_path(),
        &HashMap::new(),
        &app.package_info().version.to_string(),
    )?;
    Ok(command)
}

/// Process `process_id` as the grants of plugin `id` at `revision` declare it.
/// A managed copy is honored only in a bundled plugin (grants at revision
/// "bundled" come from Buzz's own catalog), so an installed one can't replace
/// the copy Buzz runs.
pub(crate) fn declared_process(
    manager: &buzzodz_plugins::Manager,
    id: &str,
    revision: &str,
    process_id: &str,
) -> buzzodz_plugins::Result<HostProcess> {
    let process = manager
        .host_grants(id, revision)?
        .processes
        .into_iter()
        .find(|process| process.id == process_id)
        .ok_or("Process is not declared")?;
    if process.managed.is_some() && revision != "bundled" {
        return Err("Only a bundled plugin can run a managed copy".into());
    }
    bundled_chooser(process, revision)
}

/// Only a bundled plugin's process may run a program its caller names. An
/// install refuses such a manifest, so this backs that check up.
fn bundled_chooser(process: HostProcess, revision: &str) -> Result<HostProcess, String> {
    if process.chosen && revision != "bundled" {
        return Err("Only a bundled plugin can run a program its caller names".into());
    }
    Ok(process)
}

/// A manifest may place an artifact under the user's home, written `~/…`.
fn at_home(mut declared: HostProcess) -> Result<HostProcess, String> {
    if let Some(artifact) = &mut declared.artifact {
        artifact.path = expand_home(&artifact.path)?.to_string_lossy().into_owned();
    }
    Ok(declared)
}

/// An absolute directory, or one under the user's home written `~/…`.
/// Where a declared program runs from. A bundled one is in the app's `bin`
/// resources, which `tauri dev` also copies beside the debug executable, and is
/// never looked up on `path`. Windows adds `.exe` to a path itself.
fn program_path(
    declared: &HostProcess,
    resources: impl FnOnce() -> Option<PathBuf>,
    path: &OsStr,
) -> Result<PathBuf, String> {
    if let Some(artifact) = &declared.artifact {
        return verify_artifact(artifact);
    }
    if declared.chosen {
        return resolve_chosen(&declared.program, path).ok_or_else(|| {
            format!(
                "Could not start {}: not found on its PATH",
                declared.program
            )
        });
    }
    if !declared.bundled {
        return Ok(resolve_program(&declared.program, path));
    }
    let resources = resources().ok_or_else(|| format!("Could not start {}", declared.program))?;
    Ok(resources.join("bin").join(&declared.program))
}

/// Contained launches never resolve an executable on a worker-writable PATH.
fn protected_program_path(
    declared: &HostProcess,
    resources: impl FnOnce() -> Option<PathBuf>,
    store: &std::path::Path,
) -> Result<PathBuf, String> {
    if let Some(artifact) = &declared.artifact {
        return artifact::snapshot(artifact, store);
    }
    if !declared.bundled {
        return Err("Protected processes require a declared artifact or bundled executable".into());
    }
    program_path(declared, resources, OsStr::new(""))
}

/// The rest of a path written `~/…`, or on Windows also `~\…`.
pub(crate) fn under_home(path: &str) -> Option<&str> {
    path.strip_prefix("~/")
        .or_else(|| path.strip_prefix("~\\").filter(|_| cfg!(windows)))
}

pub(crate) fn expand_home(directory: &str) -> Result<PathBuf, String> {
    let path = if directory == "~" {
        home()?
    } else if let Some(rest) = under_home(directory) {
        home()?.join(rest)
    } else {
        PathBuf::from(directory)
    };
    if directory.is_empty() {
        return Err("No process directory was given".into());
    }
    if !path.is_absolute() {
        // Agents post this error in the conversation, so the path stays local.
        eprintln!("Rejected process directory {directory:?}");
        return Err("The process directory must be absolute".into());
    }
    Ok(path)
}
fn home() -> Result<PathBuf, String> {
    // Windows' own profile folder, never a `HOME` another tool set, such as
    // Git for Windows' `/c/Users/…`.
    #[cfg(windows)]
    let order = ["USERPROFILE", "HOME"];
    #[cfg(not(windows))]
    let order = ["HOME", "USERPROFILE"];
    order
        .into_iter()
        .find_map(std::env::var_os)
        .map(PathBuf::from)
        .ok_or_else(|| "No home directory".into())
}

#[cfg(test)]
mod tests;
