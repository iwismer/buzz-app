//! Agent state shared by every program that runs this machine's agents: each
//! agent's settings, the owner's teams, unfinished setups, and the agent types'
//! saved sessions. It lives in `agents/state/`, next to `identities.json`, so
//! the app and the standalone `buzz-agent-host` read and write the same state.
//!
//! One file per key, each replaced whole through a rename, so a crash leaves
//! the last complete copy, and two programs that write different keys never
//! overwrite each other. The `hosts/` locks decide which program runs an agent.
//!
//! A file's name is its key, encoded. A key whose encoded name is too long for
//! the file system gets a fixed-length name instead, `~` and the SHA-256 of the
//! key, and its file holds `{"key": …, "value": …}` so `load` can recover it.
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// The largest value kept, as an upper bound on what `localStorage` held.
const VALUE_LIMIT: usize = 4 * 1024 * 1024;
/// The longest file name macOS, Linux and Windows all allow, in bytes.
const NAME_LIMIT: usize = 255;
const TEMPORARY: &str = ".tmp";
/// Starts the name of a file that holds its key. `encode` never writes `~`.
const HASHED: char = '~';

#[tauri::command]
pub(crate) fn app_agent_take_page_recovery<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
) -> Option<bool> {
    #[cfg(target_os = "macos")]
    if webview.label() == "main" {
        return Some(crate::page_recovery::take_recovery());
    }
    let _ = webview;
    None
}

/// The contents of a file whose name is a hash of its key.
#[derive(Serialize, Deserialize)]
struct Hashed<'a> {
    key: std::borrow::Cow<'a, str>,
    value: std::borrow::Cow<'a, str>,
}

pub(crate) struct AgentState {
    dir: Result<PathBuf, String>,
}

#[derive(Serialize)]
pub(crate) struct AgentStateEntry {
    value: String,
    version: Option<String>,
}

impl AgentState {
    /// `dir` is `agents/state`.
    pub(crate) fn new(dir: Result<PathBuf, String>) -> Self {
        Self { dir }
    }

    fn dir(&self) -> Result<&Path, String> {
        self.dir.as_deref().map_err(Clone::clone)
    }

    /// The Agents root selected at startup, shared with identities and hosting.
    pub(crate) fn agents_root(&self) -> Result<&Path, String> {
        self.dir()?
            .parent()
            .ok_or_else(|| "Invalid agent storage".into())
    }

    /// Every key and its value. Unreadable or foreign files are skipped.
    pub(crate) fn load(&self) -> Result<HashMap<String, String>, String> {
        let dir = self.dir()?;
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(_) => return Err("Could not read agent state".into()),
        };
        let mut items = HashMap::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let key = decode(name);
            if key.is_none() && !name.starts_with(HASHED) {
                continue;
            }
            let Ok(text) = fs::read_to_string(entry.path()) else {
                continue;
            };
            let (key, value) = match key {
                Some(key) => (key, text),
                None => match serde_json::from_str::<Hashed>(&text) {
                    // Skip a file whose key does not give its name.
                    Ok(saved) if !saved.key.is_empty() && hashed_name(&saved.key) == name => {
                        (saved.key.into_owned(), saved.value.into_owned())
                    }
                    _ => continue,
                },
            };
            // Where a moved folder holds both of a key's names, `read`'s wins.
            if file_name(dir, &key) == name {
                items.insert(key, value);
            } else {
                items.entry(key).or_insert(value);
            }
        }
        Ok(items)
    }

    /// Reads one key. Only a missing file, or a name too long for the file system
    /// to hold, is absent; other failures stop the read.
    pub(crate) fn read(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.read_entry(key, false)?.map(|entry| entry.value))
    }

    fn read_entry(&self, key: &str, versioned: bool) -> Result<Option<AgentStateEntry>, String> {
        if key.is_empty() {
            return Err("Invalid agent state key".into());
        }
        let dir = self.dir()?;
        let (name, other) = names(dir, key);
        for name in std::iter::once(name).chain(other) {
            match fs::File::open(dir.join(&name)) {
                Ok(mut file) => {
                    let failed = |_| "Could not read agent state".to_owned();
                    let mut text = String::new();
                    file.read_to_string(&mut text).map_err(failed)?;
                    let version = if versioned {
                        let metadata = file.metadata().map_err(failed)?;
                        let id = crate::host_files::transcripts::file_id(&file, &metadata)?;
                        let modified = metadata.modified().map_err(failed)?;
                        // Stable replaces the file on a save, even if the
                        // settings later return to the same bytes.
                        Some(hex::encode(Sha256::digest(format!("{id}:{modified:?}"))))
                    } else {
                        None
                    };
                    return Ok(Some(AgentStateEntry {
                        value: stored_value(&name, key, text)?,
                        version,
                    }));
                }
                Err(error) if missing(&error) => continue,
                Err(_) => return Err("Could not read agent state".into()),
            }
        }
        Ok(None)
    }

    /// Saves `value` under `key`, or removes the key when `value` is `None`.
    pub(crate) fn set(&self, key: &str, value: Option<&str>) -> Result<(), String> {
        self.write(key, value, false).map(|_| ())
    }

    /// Saves `value` under `key` only if no file holds the key, in one step, so
    /// two programs that add the same key at once never replace each other's.
    /// Returns what the file already held when it was there.
    pub(crate) fn add(&self, key: &str, value: &str) -> Result<Option<String>, String> {
        self.write(key, Some(value), true)
    }

    fn write(
        &self,
        key: &str,
        value: Option<&str>,
        absent: bool,
    ) -> Result<Option<String>, String> {
        if key.is_empty() {
            return Err("Invalid agent state key".into());
        }
        let dir = self.dir()?;
        let (name, other) = names(dir, key);
        let path = dir.join(&name);
        // The key's file under the name it had when `dir`'s path was another
        // length, as after the folder moved.
        let other = other.map(|other| dir.join(other));
        let remove = |path: &Path| match fs::remove_file(path) {
            Err(error) if !missing(&error) => Err("Could not save agent state".to_owned()),
            _ => Ok(()),
        };
        // The other name first, so a failed delete never leaves it to
        // bring back an older value.
        let Some(value) = value else {
            other.as_deref().map_or(Ok(()), remove)?;
            return remove(&path).map(|_| None);
        };
        if value.len() > VALUE_LIMIT {
            return Err("Agent state is too large".into());
        }
        if absent {
            match self.read(key) {
                Ok(Some(text)) => return Ok(Some(text)),
                Ok(None) => {}
                Err(_) => return Err("Could not save agent state".into()),
            }
        }
        let hashed;
        let contents = if name.starts_with(HASHED) {
            hashed = serde_json::to_string(&Hashed {
                key: key.into(),
                value: value.into(),
            })
            .map_err(|_| "Could not save agent state")?;
            hashed.as_str()
        } else {
            value
        };
        let saved = (|| {
            fs::create_dir_all(dir)?;
            let mut file = tempfile::Builder::new()
                .suffix(TEMPORARY)
                .tempfile_in(dir)?;
            std::io::Write::write_all(&mut file, contents.as_bytes())?;
            file.as_file().sync_all()?;
            if !absent {
                file.persist(&path).map_err(|error| error.error)?;
                return Ok(None);
            }
            match file.persist_noclobber(&path) {
                Ok(_) => Ok(None),
                Err(error) if error.error.kind() == ErrorKind::AlreadyExists => {
                    let text = fs::read_to_string(&path)?;
                    stored_value(&name, key, text)
                        .map(Some)
                        .map_err(|error| std::io::Error::new(ErrorKind::InvalidData, error))
                }
                Err(error) => Err(error.error),
            }
        })()
        .map_err(|_| "Could not save agent state".to_owned())?;
        if let (false, Some(other)) = (absent, &other) {
            remove(other)?;
        }
        Ok(saved)
    }
}

/// Whether `error` means no file is there: missing, or under a name too long
/// for the file system to hold, as the other name can be.
fn missing(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::NotFound | ErrorKind::InvalidFilename
    )
}

/// The value a file named `name` holds for `key`.
fn stored_value(name: &str, key: &str, text: String) -> Result<String, String> {
    if !name.starts_with(HASHED) {
        return Ok(text);
    }
    let saved = serde_json::from_str::<Hashed>(&text).map_err(|_| "Could not read agent state")?;
    if saved.key != key {
        return Err("Invalid agent state key".into());
    }
    Ok(saved.value.into_owned())
}

/// The names `key`'s file can have: [`file_name`] in `dir`, then the other
/// one it had in a directory whose path was another length, if any: none
/// when the encoded name is too long anywhere.
fn names(dir: &Path, key: &str) -> (String, Option<String>) {
    let name = file_name(dir, key);
    let encoded = encode(key);
    if encoded.len() > NAME_LIMIT {
        return (name, None);
    }
    let other = if name.starts_with(HASHED) {
        encoded
    } else {
        hashed_name(key)
    };
    (name, Some(other))
}

fn hashed_name(key: &str) -> String {
    format!("{HASHED}{}", hex::encode(Sha256::digest(key.as_bytes())))
}

/// The file `key` is saved in, in `dir`: its encoded name, or `~` and the
/// key's SHA-256 when that name is too long.
pub(crate) fn file_name(dir: &Path, key: &str) -> String {
    let name = encode(key);
    if name.len() <= NAME_LIMIT && fits(dir, &name) {
        return name;
    }
    hashed_name(key)
}

/// Whether `dir` and `name` make a path Windows opens without long-path
/// support: under `MAX_PATH`, 260 UTF-16 units including the final NUL.
#[cfg(windows)]
fn fits(dir: &Path, name: &str) -> bool {
    use std::os::windows::ffi::OsStrExt as _;
    dunce::simplified(dir)
        .join(name)
        .as_os_str()
        .encode_wide()
        .count()
        < 260
}
/// Whether `name` is within the file name limit of `dir`'s file system, which
/// is lower than [`NAME_LIMIT`] on some, such as 143 bytes on eCryptfs. A
/// folder not made yet has its nearest existing parent's limit.
#[cfg(not(windows))]
fn fits(dir: &Path, name: &str) -> bool {
    use std::os::unix::ffi::OsStrExt as _;
    let limit = dir.ancestors().find_map(|path| {
        let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
        // SAFETY: `path` is a valid NUL-terminated string for the whole call.
        let limit = unsafe { libc::pathconf(path.as_ptr(), libc::_PC_NAME_MAX) };
        usize::try_from(limit).ok().filter(|&limit| limit > 0)
    });
    limit.is_none_or(|limit| name.len() <= limit)
}

/// A file name for `key`: bytes other than `A-Z a-z 0-9 . _ -` become `%XX`.
pub(crate) fn encode(key: &str) -> String {
    let mut name = String::with_capacity(key.len());
    for byte in key.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-') {
            name.push(byte as char);
        } else {
            name.push_str(&format!("%{byte:02X}"));
        }
    }
    name
}

/// The key a file name holds, or `None` for a file that is not one, such as a
/// write in progress.
pub(crate) fn decode(name: &str) -> Option<String> {
    if name.is_empty() || name.ends_with(TEMPORARY) || name.starts_with('.') {
        return None;
    }
    let bytes = name.as_bytes();
    let mut key = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                let hex = name.get(index + 1..index + 3)?;
                key.push(u8::from_str_radix(hex, 16).ok()?);
                index += 3;
            }
            byte if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-') => {
                key.push(byte);
                index += 1;
            }
            _ => return None,
        }
    }
    String::from_utf8(key).ok()
}

#[tauri::command]
pub(crate) async fn app_agent_state_load(
    state: tauri::State<'_, AgentState>,
    key: Option<String>,
) -> Result<HashMap<String, String>, String> {
    match key {
        Some(key) => Ok(state
            .read(&key)?
            .map(|value| (key, value))
            .into_iter()
            .collect()),
        None => state.load(),
    }
}

/// Reads the value and the identity of the same opened file.
#[tauri::command]
pub(crate) async fn app_agent_state_entry(
    state: tauri::State<'_, AgentState>,
    key: String,
) -> Result<Option<AgentStateEntry>, String> {
    state.read_entry(&key, true)
}

/// Saves or removes `value` under `key`. With `absent`, it saves only if no
/// file holds the key, and returns what the file held when one did.
#[tauri::command]
pub(crate) async fn app_agent_state_set(
    state: tauri::State<'_, AgentState>,
    key: String,
    value: Option<String>,
    absent: Option<bool>,
) -> Result<Option<String>, String> {
    match (value, absent.unwrap_or(false)) {
        (Some(value), true) => state.add(&key, &value),
        (value, _) => state.set(&key, value.as_deref()).map(|_| None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_replacement_changes_the_version_even_with_the_same_value() {
        let dir = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(dir.path().to_path_buf()));
        state.set("key", Some("settings")).unwrap();
        let before = state.read_entry("key", true).unwrap().unwrap();
        assert_eq!(state.read("key").unwrap().as_deref(), Some("settings"));
        assert_eq!(
            state.read_entry("key", true).unwrap().unwrap().version,
            before.version
        );
        state.set("key", Some("settings")).unwrap();
        let after = state.read_entry("key", true).unwrap().unwrap();
        assert_eq!(after.value, before.value);
        assert_ne!(after.version, before.version);
    }

    #[test]
    fn agents_root_preserves_startup_storage_errors() {
        let state = AgentState::new(Err("Local agent storage is unavailable".into()));
        assert_eq!(
            state.agents_root().unwrap_err(),
            "Local agent storage is unavailable"
        );
    }

    #[test]
    fn prefers_the_encoded_name_and_clears_the_hashed_one() {
        let dir = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(dir.path().to_path_buf()));
        let hashed = dir.path().join(hashed_name("key"));
        let old = r#"{"key":"key","value":"old"}"#;
        fs::write(&hashed, old).unwrap();
        fs::write(dir.path().join(encode("key")), "new").unwrap();
        assert_eq!(state.read("key").unwrap().as_deref(), Some("new"));
        assert_eq!(state.load().unwrap()["key"], "new");
        state.set("key", Some("newer")).unwrap();
        assert!(!hashed.exists());
        fs::write(&hashed, old).unwrap();
        state.set("key", None).unwrap();
        assert!(!hashed.exists());
        assert_eq!(state.read("key").unwrap(), None);
    }

    /// With the hashed name current, `load` still prefers it, so precedence
    /// holds whichever name the folder lists first.
    #[cfg(windows)]
    #[test]
    fn prefers_the_hashed_name_where_it_is_current() {
        use std::os::windows::ffi::OsStrExt as _;
        let root = tempfile::tempdir().unwrap();
        let dir = dunce::canonicalize(root.path()).unwrap();
        let key = "k".repeat(259 - dir.as_os_str().encode_wide().count());
        assert!(file_name(&dir, &key).starts_with(HASHED));
        let saved = serde_json::json!({ "key": key, "value": "new" }).to_string();
        fs::write(dir.join(hashed_name(&key)), saved).unwrap();
        fs::write(dir.join(encode(&key)), "old").unwrap();
        let state = AgentState::new(Ok(dir));
        assert_eq!(state.read(&key).unwrap().as_deref(), Some("new"));
        assert_eq!(state.load().unwrap()[&key], "new");
    }

    /// A delete that fails on the other name keeps the current value.
    #[test]
    fn keeps_the_value_when_the_other_name_cannot_be_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(dir.path().to_path_buf()));
        state.set("key", Some("value")).unwrap();
        let hashed = dir.path().join(hashed_name("key"));
        fs::create_dir(&hashed).unwrap();
        fs::write(hashed.join("file"), "x").unwrap();
        assert!(state.set("key", None).is_err());
        assert_eq!(state.read("key").unwrap().as_deref(), Some("value"));
    }

    #[test]
    fn names_round_trip() {
        for key in [
            "buzz.agents.v1",
            "buzz.codex.sessions.v4:wss://relay.example/a:ab",
            "a/b c%d",
        ] {
            let name = encode(key);
            assert!(!name.contains('/') && !name.contains(':'), "{name}");
            assert_eq!(decode(&name).as_deref(), Some(key));
        }
        assert_eq!(decode("x.tmp"), None);
        assert_eq!(decode(".hidden"), None);
        assert_eq!(decode("bad%Z"), None);
        assert_eq!(decode("has space"), None);
    }

    #[test]
    fn saves_loads_and_removes() {
        let root = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(root.path().join("state")));
        assert!(state.load().unwrap().is_empty());
        state.set("one:a", Some("1")).unwrap();
        state.set("two", Some("2")).unwrap();
        state.set("two", Some("22")).unwrap();
        fs::write(root.path().join("state").join("partial.tmp"), "x").unwrap();
        let items = state.load().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items["one:a"], "1");
        assert_eq!(items["two"], "22");
        state.set("one:a", None).unwrap();
        state.set("missing", None).unwrap();
        assert_eq!(state.load().unwrap().keys().collect::<Vec<_>>(), ["two"]);
        assert!(state.set("", Some("x")).is_err());
        let long = "k".repeat(NAME_LIMIT);
        state.set(&long, Some("x")).unwrap();
        let dir = root.path().join("state");
        assert!(dir.join(file_name(&dir, &long)).exists());
    }

    /// On Windows a name is hashed once its full path would reach `MAX_PATH`.
    #[cfg(windows)]
    #[test]
    fn hashes_names_whose_path_would_reach_max_path() {
        use std::os::windows::ffi::OsStrExt as _;
        let root = tempfile::tempdir().unwrap();
        let dir = dunce::canonicalize(root.path()).unwrap().join("state");
        let state = AgentState::new(Ok(dir.clone()));
        let room = 259 - dir.as_os_str().encode_wide().count() - 1;
        let (last, over) = ("k".repeat(room), "k".repeat(room + 1));
        assert_eq!(file_name(&dir, &last), last);
        assert!(file_name(&dir, &over).starts_with(HASHED));
        for key in [&last, &over] {
            assert_eq!(state.add(key, "1").unwrap(), None);
            assert_eq!(state.add(key, "2").unwrap().as_deref(), Some("1"));
            state.set(key, Some("3")).unwrap();
            assert_eq!(state.read(key).unwrap().as_deref(), Some("3"));
            assert_eq!(state.load().unwrap()[key.as_str()], "3");
            state.set(key, None).unwrap();
            assert_eq!(state.read(key).unwrap(), None);
        }
    }

    /// A key keeps its value after its folder moves to a path of another
    /// length, though its name in the new folder is the other one.
    #[cfg(windows)]
    #[test]
    fn keeps_keys_whose_folder_moved_to_another_path_length() {
        use std::os::windows::ffi::OsStrExt as _;
        let root = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(root.path()).unwrap();
        let (short, long) = (root.join("s"), root.join("s".repeat(20)));
        let room = 259 - short.as_os_str().encode_wide().count() - 1;
        let key = "k".repeat(room);
        assert!(!file_name(&short, &key).starts_with(HASHED));
        assert!(file_name(&long, &key).starts_with(HASHED));
        for (from, to) in [(&short, &long), (&long, &short)] {
            AgentState::new(Ok(from.clone()))
                .set(&key, Some("0"))
                .unwrap();
            fs::rename(from, to).unwrap();
            let state = AgentState::new(Ok(to.clone()));
            state.set(&key, None).unwrap();
            assert!(state.load().unwrap().is_empty());
            fs::rename(to, from).unwrap();
            AgentState::new(Ok(from.clone()))
                .set(&key, Some("1"))
                .unwrap();
            fs::rename(from, to).unwrap();
            assert_eq!(state.read(&key).unwrap().as_deref(), Some("1"));
            assert_eq!(state.load().unwrap()[&key], "1");
            assert_eq!(state.add(&key, "2").unwrap().as_deref(), Some("1"));
            state.set(&key, Some("3")).unwrap();
            assert_eq!(fs::read_dir(to).unwrap().count(), 1);
            assert_eq!(state.read(&key).unwrap().as_deref(), Some("3"));
            state.set(&key, None).unwrap();
            assert_eq!(state.read(&key).unwrap(), None);
            assert_eq!(fs::read_dir(to).unwrap().count(), 0);
            fs::remove_dir(to).unwrap();
        }
    }

    #[test]
    fn adds_a_key_only_where_none_is_saved() {
        let root = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(root.path().join("state")));
        assert_eq!(state.add("one", "first").unwrap(), None);
        // Another program saved it first: it keeps that value, and gets it back.
        assert_eq!(state.add("one", "stale").unwrap().as_deref(), Some("first"));
        assert_eq!(state.load().unwrap()["one"], "first");
        let long = "k".repeat(NAME_LIMIT + 1);
        assert_eq!(state.add(&long, "first").unwrap(), None);
        assert_eq!(state.add(&long, "stale").unwrap().as_deref(), Some("first"));
        assert_eq!(state.load().unwrap()[&long], "first");
        // No write in progress is left behind.
        assert_eq!(fs::read_dir(root.path().join("state")).unwrap().count(), 2);
    }

    #[test]
    fn reads_one_key_without_writing_and_rejects_unreadable_state() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("state");
        let state = AgentState::new(Ok(dir.clone()));
        assert_eq!(state.read("missing").unwrap(), None);
        assert!(!dir.exists());
        for key in ["short".to_owned(), "k".repeat(NAME_LIMIT + 1)] {
            state.set(&key, Some("first")).unwrap();
            assert_eq!(state.read(&key).unwrap().as_deref(), Some("first"));
            state.set(&key, Some("second")).unwrap();
            assert_eq!(state.read(&key).unwrap().as_deref(), Some("second"));
            let path = dir.join(file_name(&dir, &key));
            fs::remove_file(&path).unwrap();
            fs::create_dir(&path).unwrap();
            assert!(state.read(&key).is_err());
            fs::remove_dir(&path).unwrap();
        }
        let key = "k".repeat(NAME_LIMIT + 1);
        let path = dir.join(file_name(&dir, &key));
        for text in ["not json", r#"{"key":"other","value":"x"}"#] {
            fs::write(&path, text).unwrap();
            assert!(state.read(&key).is_err());
        }
    }

    #[test]
    fn saves_keys_whose_names_are_too_long_under_a_hash() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("state");
        let state = AgentState::new(Ok(dir.clone()));
        // 251 bytes, as Codex names it for a community on a 95-character host;
        // `encode` makes it 263.
        let key = format!(
            "buzz.codex.sessions.v4:https://agents.production.us-west-2.buzz-workspace.platform.engineering.internal.tools.example.com:{}:{}",
            "a".repeat(64),
            "b".repeat(64),
        );
        assert_eq!(key.len(), 251);
        assert!(encode(&key).len() > NAME_LIMIT);
        for key in [key.as_str(), &":".repeat(86), &"k".repeat(NAME_LIMIT + 1)] {
            state.set(key, Some("{\"a\":1}")).unwrap();
            let name = file_name(&dir, key);
            assert!(name.starts_with(HASHED) && name.len() == 65, "{name}");
            assert!(dir.join(&name).exists());
            assert_eq!(state.load().unwrap()[key], "{\"a\":1}");
            state.set(key, Some("2")).unwrap();
            assert_eq!(state.load().unwrap()[key], "2");
            state.set(key, None).unwrap();
            assert!(!state.load().unwrap().contains_key(key));
        }
        // A hashed file whose key does not give its name is not loaded.
        fs::write(
            dir.join(format!("{HASHED}{}", "0".repeat(64))),
            r#"{"key":"other","value":"x"}"#,
        )
        .unwrap();
        fs::write(dir.join(format!("{HASHED}bad")), "not json").unwrap();
        assert!(state.load().unwrap().is_empty());
    }

    #[test]
    fn saves_codex_session_keys_of_long_community_hosts() {
        let root = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(root.path().join("state")));
        // 202 bytes, as Codex names it for a community on a 47-character host.
        let key = format!(
            "buzz.codex.sessions.v4:https://agents.production.engineering.example.com:{}:{}",
            "a".repeat(64),
            "b".repeat(64),
        );
        assert_eq!(key.len(), 202);
        state.set(&key, Some("{}")).unwrap();
        assert_eq!(state.load().unwrap()[&key], "{}");
    }
}
