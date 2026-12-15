//! What agents' transcript readers need from a folder of growing files, with
//! the user's own access and no `find`, `wc` or `dd` on the computer.
use super::{granted, locate, timed, MAX_LISTED};
use crate::PluginManager;
use std::io::{Read as _, Seek as _};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// The most a page reads, so a transcript of any size is read in pieces.
const MAX_PAGE_BYTES: u64 = 32 * 1024 * 1024;

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Listed {
    path: String,
    mtime_ms: f64,
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Stat {
    size: u64,
    mtime_ms: f64,
    ctime_ms: f64,
    /// Which file this is, so a reader can tell a replaced file from one that
    /// grew: device and inode, or volume and file index on Windows.
    file_id: String,
}

pub(super) fn ms(time: std::io::Result<std::time::SystemTime>) -> f64 {
    time.ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0.0, |since| since.as_secs_f64() * 1000.0)
}

/// Every file under `dir` whose name ends in `suffix`, without following a link.
fn list(dir: &Path, suffix: &str) -> Result<Vec<Listed>, String> {
    let mut found = Vec::new();
    let mut pending = vec![dir.to_path_buf()];
    while let Some(folder) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else {
            // A folder that vanished or can't be read has nothing to list.
            continue;
        };
        for entry in entries.flatten() {
            let Ok(metadata) = entry.path().symlink_metadata() else {
                continue;
            };
            if crate::managed::is_link(&metadata) {
                continue;
            }
            let path = entry.path();
            if metadata.is_dir() {
                pending.push(path);
            } else if metadata.is_file() && entry.file_name().to_string_lossy().ends_with(suffix) {
                if found.len() == MAX_LISTED {
                    return Err(format!("{} has too many files", dir.display()));
                }
                found.push(Listed {
                    path: path.to_string_lossy().into_owned(),
                    mtime_ms: ms(metadata.modified()),
                });
            }
        }
    }
    Ok(found)
}

/// Opens the regular file at `path` for reading, as `host_files::read` does:
/// never waiting on a FIFO, and naming a folder as not a file.
fn open(path: &Path) -> Result<std::fs::File, String> {
    // Windows refuses to open a folder at all, with "Access is denied".
    if path.is_dir() {
        return Err(format!("{} is not a file", path.display()));
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NONBLOCK);
    let file = options.open(path).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => format!("{}: No such file", path.display()),
        _ => format!("Could not read {}: {error}", path.display()),
    })?;
    if !file
        .metadata()
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err(format!("{} is not a file", path.display()));
    }
    Ok(file)
}

fn stat(path: &Path) -> Result<Stat, String> {
    let file = open(path)?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    Ok(Stat {
        size: metadata.len(),
        mtime_ms: ms(metadata.modified()),
        ctime_ms: changed_ms(&metadata),
        file_id: file_id(&file, &metadata)?,
    })
}

#[cfg(unix)]
fn changed_ms(metadata: &std::fs::Metadata) -> f64 {
    use std::os::unix::fs::MetadataExt;
    metadata.ctime() as f64 * 1000.0 + metadata.ctime_nsec() as f64 / 1e6
}

#[cfg(windows)]
fn changed_ms(metadata: &std::fs::Metadata) -> f64 {
    // Windows has no change time; creation is what a replacement resets.
    ms(metadata.created())
}

#[cfg(unix)]
pub(crate) fn file_id(_: &std::fs::File, metadata: &std::fs::Metadata) -> Result<String, String> {
    use std::os::unix::fs::MetadataExt;
    Ok(format!("{}:{}", metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
pub(crate) fn file_id(file: &std::fs::File, _: &std::fs::Metadata) -> Result<String, String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: the handle is the open file's, and `info` is a valid out pointer.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok(format!("{}:{index}", info.dwVolumeSerialNumber))
}

/// Bytes `start..end` of `path`, at most 32 MiB, then the file's size measured
/// after reading, so a reader knows whether it grew or was cut meanwhile.
fn page(path: &Path, start: u64, end: u64) -> Result<Vec<u8>, String> {
    if end < start || end - start > MAX_PAGE_BYTES {
        return Err("A page is at most 32 MiB".into());
    }
    let mut file = open(path)?;
    file.seek(std::io::SeekFrom::Start(start))
        .map_err(|error| error.to_string())?;
    let mut data = Vec::new();
    (&mut file)
        .take(end - start)
        .read_to_end(&mut data)
        .map_err(|error| error.to_string())?;
    let size = file.metadata().map_err(|error| error.to_string())?.len();
    // The size goes last, as 8 little-endian bytes, so the page stays raw.
    data.extend_from_slice(&size.to_le_bytes());
    Ok(data)
}

fn full(path: &str) -> Result<PathBuf, String> {
    locate(path, None)
}

/// Lists files under `dir` ending in `suffix`, for a plugin that declares
/// `host.files`.
#[tauri::command]
pub(crate) async fn plugin_host_list_files(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    dir: String,
    suffix: String,
) -> Result<Vec<Listed>, String> {
    granted(manager, id, revision).await?;
    let folder = full(&dir)?;
    timed(format!("Listing {dir}"), move || list(&folder, &suffix)).await
}

/// A file's size, times and identity, for a plugin that declares `host.files`.
#[tauri::command]
pub(crate) async fn plugin_host_stat(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
) -> Result<Stat, String> {
    granted(manager, id, revision).await?;
    let file = full(&path)?;
    timed(format!("Reading {path}"), move || stat(&file)).await
}

/// A page of a file, followed by its size, for a plugin that declares
/// `host.files`.
#[tauri::command]
pub(crate) async fn plugin_host_read_file_page(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
    start: u64,
    end: u64,
) -> Result<tauri::ipc::Response, String> {
    granted(manager, id, revision).await?;
    let file = full(&path)?;
    timed(format!("Reading {path}"), move || page(&file, start, end))
        .await
        .map(tauri::ipc::Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_matching_files_without_following_links() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("a/b")).unwrap();
        std::fs::write(dir.path().join("a/b/one.jsonl"), "x").unwrap();
        std::fs::write(dir.path().join("two.txt"), "x").unwrap();
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::fs::write(outside.path().join("three.jsonl"), "x").unwrap();
            std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).unwrap();
        }
        let listed = list(dir.path(), ".jsonl").unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].path.ends_with("one.jsonl"));
        assert!(listed[0].mtime_ms > 0.0);
    }

    #[test]
    fn a_page_ends_with_the_size_after_reading() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        std::fs::write(&path, "0123456789").unwrap();
        let data = page(&path, 2, 5).unwrap();
        assert_eq!(&data[..3], b"234");
        assert_eq!(u64::from_le_bytes(data[3..].try_into().unwrap()), 10);
        assert_eq!(&page(&path, 8, 20).unwrap()[..2], b"89");
        assert!(page(&path, 0, MAX_PAGE_BYTES + 1).is_err());
    }

    #[test]
    fn a_replaced_file_has_a_new_identity() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        std::fs::write(&path, "one").unwrap();
        let before = stat(&path).unwrap();
        assert_eq!(before.size, 3);
        let other = dir.path().join("u.jsonl");
        std::fs::write(&other, "two!").unwrap();
        std::fs::rename(&other, &path).unwrap();
        let after = stat(&path).unwrap();
        assert_eq!(after.size, 4);
        assert_ne!(before.file_id, after.file_id);
    }
}
