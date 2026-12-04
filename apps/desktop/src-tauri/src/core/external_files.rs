//! Read-only local browsing and externally owned image references.
use crate::{
    core::{library::Asset, paths::LibraryPaths},
    db::Database,
    error::{AppError, AppResult},
};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, Condvar, LazyLock, Mutex,
    },
    time::Duration,
};

fn invalid(message: impl Into<String>) -> AppError {
    AppError::Other(message.into())
}
pub fn image_path(path: &Path) -> bool {
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
    crate::media::is_image_ext(ext) || ext.eq_ignore_ascii_case("svg") || ext.eq_ignore_ascii_case("psd")
}
pub(super) fn original(path: &Path) -> AppResult<PathBuf> {
    let path =
        fs::canonicalize(path).map_err(|_| invalid("原素材不可用，请检查文件权限或重新定位"))?;
    if !path.is_file() || !(image_path(&path) || video_path(&path) || audio_path(&path) || crate::core::text_documents::text_path(&path)) {
        return Err(invalid("请选择支持的图片、视频、音频或文本"));
    }
    Ok(path)
}
pub fn video_path(path: &Path) -> bool {
    crate::media::probe::is_video(path.extension().and_then(|s| s.to_str()).unwrap_or(""))
}
pub fn audio_path(path: &Path) -> bool {
    crate::media::audio::is_audio(path.extension().and_then(|s| s.to_str()).unwrap_or(""))
}
pub fn fingerprint(path: &Path) -> AppResult<String> {
    let mut file = fs::File::open(path)?;
    // Original identity uses full SHA-256, including for large videos about to be recycled.
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(hash.finish().as_ref().iter().map(|byte| format!("{byte:02x}")).collect())
}

type HashKey = (PathBuf, String);

struct HashJob {
    progress: AtomicU8,
    state: (Mutex<Option<Result<String, String>>>, Condvar),
}

static INFLIGHT_HASHES: LazyLock<Mutex<HashMap<HashKey, Arc<HashJob>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static LARGE_HASH_GATE: LazyLock<(Mutex<bool>, Condvar)> =
    LazyLock::new(|| (Mutex::new(false), Condvar::new()));

struct LargeHashPermit(&'static (Mutex<bool>, Condvar));

impl LargeHashPermit {
    fn acquire(gate: &'static (Mutex<bool>, Condvar)) -> Self {
        let (lock, cvar) = gate;
        let mut busy = lock.lock().unwrap_or_else(|e| e.into_inner());
        while *busy {
            busy = cvar.wait(busy).unwrap_or_else(|e| e.into_inner());
        }
        *busy = true;
        Self(gate)
    }
}

impl Drop for LargeHashPermit {
    fn drop(&mut self) {
        let (lock, cvar) = self.0;
        let mut busy = lock.lock().unwrap_or_else(|e| e.into_inner());
        *busy = false;
        cvar.notify_one();
    }
}

struct HashLeaderGuard<'a> {
    inflight: &'a Mutex<HashMap<HashKey, Arc<HashJob>>>,
    key: HashKey,
    job: Arc<HashJob>,
    completed: bool,
}

impl Drop for HashLeaderGuard<'_> {
    fn drop(&mut self) {
        {
            let mut map = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = map.get(&self.key) {
                if Arc::ptr_eq(existing, &self.job) {
                    map.remove(&self.key);
                }
            }
        }
        if !self.completed {
            let (lock, cvar) = &self.job.state;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                *guard = Some(Err("文件校验已中断，请重试".into()));
            }
            cvar.notify_all();
        }
    }
}

fn fingerprint_dedup_with<F>(
    path: &Path,
    version_key: &str,
    size: u64,
    inflight: &Mutex<HashMap<HashKey, Arc<HashJob>>>,
    large_gate: &'static (Mutex<bool>, Condvar),
    on_progress: &mut dyn FnMut(u8),
    hash_file: F,
) -> AppResult<String>
where
    F: FnOnce(&Path, u64, &mut dyn FnMut(u8)) -> AppResult<String>,
{
    let key = (path.to_path_buf(), version_key.to_owned());
    let (job, is_leader) = {
        let mut map = inflight.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(&key) {
            (existing.clone(), false)
        } else {
            let job = Arc::new(HashJob {
                progress: AtomicU8::new(0),
                state: (Mutex::new(None), Condvar::new()),
            });
            map.insert(key.clone(), job.clone());
            (job, true)
        }
    };

    if is_leader {
        let mut guard = HashLeaderGuard {
            inflight,
            key,
            job: job.clone(),
            completed: false,
        };
        on_progress(0);
        let result = (|| {
            let _permit = (size > DEFERRED_FINGERPRINT_BYTES).then(|| LargeHashPermit::acquire(large_gate));
            hash_file(path, size, &mut |pct| {
                job.progress.store(pct, Ordering::Relaxed);
                on_progress(pct);
            })
        })();
        let outcome = result
            .as_ref()
            .map(String::clone)
            .map_err(ToString::to_string);
        {
            let (lock, cvar) = &job.state;
            let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
            *state = Some(outcome);
            cvar.notify_all();
        }
        guard.completed = true;
        drop(guard);
        result
    } else {
        let mut last = job.progress.load(Ordering::Relaxed);
        on_progress(last);
        let (lock, cvar) = &job.state;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        while state.is_none() {
            let (next, _) = cvar
                .wait_timeout(state, Duration::from_millis(120))
                .unwrap_or_else(|e| e.into_inner());
            state = next;
            let pct = job.progress.load(Ordering::Relaxed);
            if pct != last {
                on_progress(pct);
                last = pct;
            }
        }
        let pct = job.progress.load(Ordering::Relaxed);
        if pct != last {
            on_progress(pct);
        }
        match state.as_ref().expect("hash outcome") {
            Ok(hash) => Ok(hash.clone()),
            Err(message) => Err(invalid(message.clone())),
        }
    }
}

fn stream_sha256_with_progress(
    path: &Path,
    size: u64,
    on_progress: &mut dyn FnMut(u8),
) -> AppResult<String> {
    let mut file = fs::File::open(path)?;
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut total = 0u64;
    let mut last = 0u8;
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
        total += count as u64;
        let percent = (total.saturating_mul(100) / size.max(1)).min(99) as u8;
        if percent != last {
            on_progress(percent);
            last = percent;
        }
    }
    Ok(hash.finish().as_ref().iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Share in-flight full-file SHA-256 reads across concurrent callers for the same file version,
/// and serialize hashing of large (>32 MiB) files to avoid disk I/O thrashing.
pub(crate) fn fingerprint_dedup(
    path: &Path,
    version_key: &str,
    size: u64,
    on_progress: &mut dyn FnMut(u8),
) -> AppResult<String> {
    fingerprint_dedup_with(
        path,
        version_key,
        size,
        &INFLIGHT_HASHES,
        &LARGE_HASH_GATE,
        on_progress,
        stream_sha256_with_progress,
    )
}
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub name: String,
    pub directory: bool,
    pub version: Option<String>,
    pub preview: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryPage {
    pub path: String,
    pub parent: Option<String>,
    pub entries: Vec<FileEntry>,
    pub total: usize,
}
pub fn browse(path: Option<&str>, offset: usize) -> AppResult<DirectoryPage> {
    browse_page(path, offset, false)
}
pub fn browse_page(path: Option<&str>, offset: usize, all: bool) -> AppResult<DirectoryPage> {
    let path = path.map(PathBuf::from).unwrap_or_else(|| {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/"))
    });
    let path = fs::canonicalize(path)?;
    let mut entries = Vec::new();
    for entry in fs::read_dir(&path)? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.is_dir() || (metadata.is_file() && (image_path(&entry.path()) || video_path(&entry.path()) || audio_path(&entry.path()) || crate::core::text_documents::text_path(&entry.path()))) {
            entries.push(FileEntry {
                path: entry.path().to_string_lossy().into_owned(),
                name,
                directory: metadata.is_dir(),
                version: preview_cache_key(&entry.path(), &metadata).ok(),
                preview: None,
            });
        }
    }
    entries.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.path.cmp(&b.path))
    });
    let total = entries.len();
    Ok(DirectoryPage {
        parent: path.parent().map(|p| p.to_string_lossy().into_owned()),
        path: path.to_string_lossy().into_owned(),
        entries: entries.into_iter().skip(offset).take(if all { usize::MAX } else { 120 }).collect(),
        total,
    })
}

pub(crate) fn preview_key(path: &Path, metadata: &fs::Metadata) -> AppResult<String> {
    #[cfg(windows)]
    let change_time = if video_path(path) { windows_video_change_time(path) } else { None };
    preview_key_with_metadata(path, metadata, false, #[cfg(windows)] change_time)
}

// A renderer upgrade invalidates JPEGs without changing the indexed original's version.
fn preview_cache_key(path: &Path, metadata: &fs::Metadata) -> AppResult<String> {
    let raster = path.extension().and_then(|ext| ext.to_str()).is_some_and(crate::media::is_image_ext);
    if raster && !crate::media::heic::is_path(path) {
        preview_key_with_metadata(path, metadata, true, #[cfg(windows)] None)
    } else {
        preview_key(path, metadata)
    }
}

fn preview_key_with_metadata(path: &Path, metadata: &fs::Metadata, oriented_cache: bool, #[cfg(windows)] change_time: Option<i64>) -> AppResult<String> {
    let mut key = format!(
        "{}:{}:{:?}",
        path.display(),
        metadata.len(),
        metadata.modified()?
    );
    #[cfg(target_os = "macos")]
    if crate::media::heic::is_path(path) { key.push_str(":heic-color-v2"); }
    if oriented_cache { key.push_str(":exif-v1"); }
    if video_path(path) {
        use std::fmt::Write;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let _ = write!(key, ":{}:{}:{}:{}", metadata.dev(), metadata.ino(), metadata.ctime(), metadata.ctime_nsec());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            let _ = write!(key, ":{}", metadata.creation_time());
            if let Some(change_time) = change_time {
                let _ = write!(key, ":{change_time}");
            }
        }
    }
    Ok(format!("{:x}", Sha256::digest(key.as_bytes())))
}

#[cfg(windows)]
fn windows_video_change_time(path: &Path) -> Option<i64> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::{FileBasicInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO, FILE_READ_ATTRIBUTES}};

    let file = fs::OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES.0).open(path).ok()?;
    let mut info = FILE_BASIC_INFO::default();
    // SAFETY: the open file and writable, aligned FILE_BASIC_INFO live through the call.
    unsafe {
        GetFileInformationByHandleEx(HANDLE(file.as_raw_handle()), FileBasicInfo,
            (&mut info as *mut FILE_BASIC_INFO).cast(), std::mem::size_of::<FILE_BASIC_INFO>() as u32)
    }.ok()?;
    Some(info.ChangeTime)
}

/// One metadata snapshot per directory walk; callers discard it when a walk yields.
#[derive(Default)]
pub(crate) struct ScanVideoVersions {
    #[cfg(windows)]
    entries: std::cell::OnceCell<Option<WindowsVideoDirectory>>,
}

impl ScanVideoVersions {
    pub(crate) fn version(&self, path: &Path, metadata: &fs::Metadata) -> AppResult<String> {
        #[cfg(windows)]
        if let Some(change_time) = self.entries
            .get_or_init(|| path.parent().and_then(windows_video_directory))
            .as_ref()
            .and_then(|listing| listing.get(path.file_name()?))
            .and_then(|entry| entry.matching_change_time(metadata))
        {
            return preview_key_with_metadata(path, metadata, false, Some(change_time));
        }
        preview_key(path, metadata)
    }
}

#[cfg(windows)]
type WindowsVideoDirectory = std::collections::HashMap<std::ffi::OsString, WindowsVideoStamp>;

#[cfg(windows)]
struct WindowsVideoStamp {
    size: u64,
    modified: u64,
    created: u64,
    changed: i64,
}

#[cfg(windows)]
impl WindowsVideoStamp {
    fn matching_change_time(&self, metadata: &fs::Metadata) -> Option<i64> {
        use std::os::windows::fs::MetadataExt;
        (self.changed != 0 && self.size == metadata.len() && self.modified == metadata.last_write_time()
            && self.created == metadata.creation_time()).then_some(self.changed)
    }
}

#[cfg(windows)]
fn windows_video_directory(path: &Path) -> Option<WindowsVideoDirectory> {
    use std::{ffi::OsString, mem::{offset_of, size_of, size_of_val}, os::windows::{ffi::OsStringExt, fs::OpenOptionsExt, io::AsRawHandle}};
    use windows::{core::HRESULT, Win32::{Foundation::{ERROR_NO_MORE_FILES, HANDLE}, Storage::FileSystem::{
        FileIdBothDirectoryInfo, GetFileInformationByHandleEx, FILE_ATTRIBUTE_DIRECTORY, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_BOTH_DIR_INFO, FILE_LIST_DIRECTORY,
    }}};

    let directory = fs::OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY.0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0 | FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path).ok()?;
    // DWORDLONG alignment and a bounded buffer are required for directory records.
    let mut buffer = vec![0_u64; 8192];
    let capacity = size_of_val(buffer.as_slice());
    let mut entries = WindowsVideoDirectory::new();
    loop {
        // SAFETY: the directory handle is open and buffer is aligned, initialized,
        // writable, and capacity bytes long. SQLite never holds a lock here.
        let result = unsafe {
            GetFileInformationByHandleEx(HANDLE(directory.as_raw_handle()), FileIdBothDirectoryInfo,
                buffer.as_mut_ptr().cast(), capacity as u32)
        };
        match result {
            Ok(()) => (),
            Err(error) if error.code() == HRESULT::from_win32(ERROR_NO_MORE_FILES.0) => return Some(entries),
            Err(_) => return None,
        }

        let bytes = buffer.as_ptr().cast::<u8>();
        let mut offset = 0_usize;
        loop {
            if offset.checked_add(size_of::<FILE_ID_BOTH_DIR_INFO>())? > capacity { return None; }
            // SAFETY: offset starts aligned and every next offset is checked below.
            let record = unsafe { bytes.add(offset).cast::<FILE_ID_BOTH_DIR_INFO>().read() };
            let next = record.NextEntryOffset as usize;
            let end = if next == 0 { capacity } else { offset.checked_add(next)? };
            let start = offset + offset_of!(FILE_ID_BOTH_DIR_INFO, FileName);
            let length = record.FileNameLength as usize;
            if end > capacity || next % 8 != 0 || length == 0 || length % 2 != 0
                || start.checked_add(length)? > end { return None; }
            if record.FileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 == 0 {
                // SAFETY: the checked name range is wholly within the current record,
                // the buffer is live, and FileName is aligned for u16.
                let name = unsafe { std::slice::from_raw_parts(bytes.add(start).cast::<u16>(), length / 2) };
                let name = OsString::from_wide(name);
                if video_path(Path::new(&name)) {
                    entries.insert(name, WindowsVideoStamp {
                        size: record.EndOfFile as u64,
                        modified: record.LastWriteTime as u64,
                        created: record.CreationTime as u64,
                        changed: record.ChangeTime,
                    });
                }
            }
            if next == 0 { break; }
            offset = end;
        }
    }
}

/// Decoded HEIC is a disposable compatibility cache; the asset still owns its HEIC path.
pub fn compatible_image(paths: &LibraryPaths, path: &Path) -> AppResult<PathBuf> {
    compatible_image_in(&paths.root.join("external-previews"), path)
}

pub(crate) fn compatible_image_destination(folder: &Path, path: &Path) -> AppResult<PathBuf> {
    let key = preview_key(path, &fs::metadata(path)?)?;
    Ok(folder.join(format!("{key}.png")))
}

fn compatible_image_in(folder: &Path, path: &Path) -> AppResult<PathBuf> {
    if !crate::media::heic::is_path(path) { return Ok(path.to_path_buf()); }
    let destination = compatible_image_destination(folder, path)?;
    fs::create_dir_all(folder)?;
    if !destination.is_file() {
        let temporary = folder.join(format!("preview-{}.png", ulid::Ulid::new()));
        let result = (|| -> AppResult<()> {
            crate::media::heic::convert_to_png(path, &temporary)?;
            if compatible_image_destination(folder, path)? != destination { return Err(invalid("文件正在变化，请稍后重试")); }
            if !destination.is_file() { fs::rename(&temporary, &destination)?; }
            Ok(())
        })();
        let _ = fs::remove_file(temporary);
        result?;
    }
    Ok(destination)
}

/// Cache-only enumeration: never decode media or wait for the extraction queue.
pub fn attach_previews(paths: &LibraryPaths, entries: &mut [FileEntry]) {
    let folder = paths.root.join("external-previews");
    for entry in entries.iter_mut().filter(|entry| !entry.directory) {
        if entry.version.is_none() {
            entry.version = fs::metadata(&entry.path).ok()
                .and_then(|metadata| preview_cache_key(Path::new(&entry.path), &metadata).ok());
        }
        if let Some(key) = &entry.version {
            let cached = folder.join(format!("{key}.jpg"));
            entry.preview = cached.is_file().then(|| cached.to_string_lossy().into_owned());
        }
    }
}

pub fn cached_preview(paths: &LibraryPaths, path: &Path) -> AppResult<Option<String>> {
    let path = original(path)?;
    let key = preview_cache_key(&path, &fs::metadata(&path)?)?;
    let cached = paths.root.join("external-previews").join(format!("{key}.jpg"));
    Ok(cached.is_file().then(|| cached.to_string_lossy().into_owned()))
}

pub fn preview(paths: &LibraryPaths, path: &Path) -> AppResult<String> {
    preview_with_index(paths, None, path)
}

pub fn preview_with_index(paths: &LibraryPaths, db: Option<&Database>, path: &Path) -> AppResult<String> {
    let path = original(path)?;
    if crate::core::text_documents::text_path(&path) { return Err(invalid("文本请使用文档编辑器打开")); }
    if audio_path(&path) { return Err(invalid("音频请使用波形预览")); }
    let metadata = fs::metadata(&path)?;
    let hash = preview_cache_key(&path, &metadata)?;
    let folder = paths.root.join("external-previews");
    fs::create_dir_all(&folder)?;
    let destination = folder.join(format!("{hash}.jpg"));
    if !destination.is_file() {
        let temporary = folder.join(format!("{hash}-{}.jpg", ulid::Ulid::new()));
        let result = (|| -> AppResult<()> {
        // Historical thumbnails remain usable after moving files. Validate content
        // once on a cache miss; subsequent browsing only checks metadata/cache.
        let is_video = video_path(&path);
        let color_managed_heic = cfg!(target_os = "macos") && crate::media::heic::is_path(&path);
        let indexed: Option<(String, String, Option<String>)> = if let Some(db) = db {
            db.conn.lock().unwrap().query_row(
                "SELECT a.thumb_path,COALESCE(e.fingerprint,f.sha256),a.connected_scan_key FROM assets a LEFT JOIN external_assets e ON e.asset_id=a.id LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id WHERE a.store_path=?1 AND a.thumb_path IS NOT NULL AND COALESCE(e.fingerprint,f.sha256) IS NOT NULL LIMIT 1",
                [path.to_string_lossy().as_ref()], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).optional()?
        } else { None };
        let reused = if let Some((thumb, expected, indexed_key)) = indexed {
            // A matching original version does not prove that its stored thumbnail was oriented.
            if Path::new(&thumb).is_file()
                && (is_video || color_managed_heic || !crate::media::orientation::has_non_identity_orientation(&path))
                && match indexed_key {
                    Some(key) => preview_key(&path, &metadata)? == key,
                    None => !is_video && !color_managed_heic && fingerprint(&path)? == expected,
                } {
                fs::copy(thumb, &temporary)?; true
            } else { false }
        } else { false };
        let mut video_meta = None;
        if reused || (!is_video && shell_thumbnail(&path, &temporary)) {
            // Already rendered by the library or Windows; do not decode the original again.
        } else if is_video {
            video_meta = crate::media::thumb::generate_video_with_meta(&path, &temporary, 480, db.is_some())?;
        } else if color_managed_heic {
            crate::media::heic::thumbnail(&compatible_image(paths, &path)?, &temporary, 480)?;
        } else {
            crate::media::thumb::generate(&compatible_image(paths, &path)?, &temporary, 480)?;
        }
        if let Some(meta) = video_meta {
            // Metadata belongs to the same immutable cache key as the JPEG.
            let mut metadata = tempfile::NamedTempFile::new_in(&folder)?;
            serde_json::to_writer(metadata.as_file_mut(), &meta)?;
            let _ = metadata.persist_noclobber(destination.with_extension("json"));
        }
        if preview_cache_key(&path, &fs::metadata(&path)?)? != hash {
            return Err(invalid("文件正在变化，请刷新后重试缩略图"));
        }
        // Concurrent callers can complete the same thumbnail; keep the first.
        if !destination.is_file() { fs::rename(&temporary, &destination)?; }
        Ok(())
        })();
        let _ = fs::remove_file(&temporary);
        result?;
    }
    Ok(destination.to_string_lossy().into_owned())
}

#[path = "shell_thumbnail.rs"]
mod shell_thumbnail;
use shell_thumbnail::cached as shell_thumbnail;

#[path = "connected_media.rs"]
mod connected_media;
pub(crate) use connected_media::{connection_path_spellings, ConnectedFileFingerprint, DEFERRED_FINGERPRINT_BYTES};

pub(super) fn restore_present_original(conn: &rusqlite::Connection, id: &str, canonical: &Path, hash: Option<&str>) -> AppResult<()> {
    let marked: Option<(String, Option<String>)> = conn.query_row(
        "SELECT COALESCE(m.path,t.path),COALESCE(NULLIF(t.fingerprint,''),e.fingerprint,f.sha256) FROM assets a
         LEFT JOIN removed_missing_asset_originals m ON m.asset_id=a.id LEFT JOIN trashed_asset_originals t ON t.asset_id=a.id
         LEFT JOIN external_assets e ON e.asset_id=a.id LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id
         WHERE a.id=?1 AND (m.asset_id IS NOT NULL OR t.asset_id IS NOT NULL)",
        [id], |row| Ok((row.get(0)?,row.get(1)?))).optional()?;
    if let Some((path, expected)) = marked {
        let names = connection_path_spellings(canonical, canonical);
        if !names.iter().any(|name| Path::new(name) == Path::new(&path)) {
            return Err(invalid("原文件位置已变化，请核对后重新定位"));
        }
        let measured;
        let hash = match hash {
            Some(hash) => hash,
            None => { measured = fingerprint(canonical)?; &measured }
        };
        if hash.is_empty() || expected.as_deref() != Some(hash) {
            return Err(invalid("原件校验不符，已保留失效条目的清理状态"));
        }
        conn.execute("DELETE FROM removed_missing_asset_originals WHERE asset_id=?1", [id])?;
    }
    if conn.execute("DELETE FROM trashed_asset_originals WHERE asset_id=?1", [id])? > 0 {
        conn.execute("UPDATE external_assets SET library_member=1 WHERE asset_id=?1", [id])?;
        conn.execute("UPDATE assets SET library_hidden=0 WHERE id=?1", [id])?;
    }
    Ok(())
}

impl Database {
    pub fn link_external_to_library(&self, id: &str) -> AppResult<Asset> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        tx.execute("INSERT OR IGNORE INTO independent_library_assets(asset_id) SELECT id FROM assets WHERE id=?1", [id])?;
        tx.execute("DELETE FROM disconnected_library_assets WHERE asset_id=?1", [id])?;
        tx.execute("UPDATE external_assets SET library_member=1 WHERE asset_id=?1", [id])?;
        tx.execute("UPDATE assets SET library_hidden=0 WHERE id=?1", [id])?;
        tx.commit()?;
        drop(conn);
        self.get_asset(id)?.ok_or_else(|| invalid("素材已不存在"))
    }

    pub fn is_external_asset(&self, id: &str) -> AppResult<bool> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM external_assets WHERE asset_id=?1)",
            [id],
            |r| r.get(0),
        )?)
    }
    pub fn external_paths(&self) -> AppResult<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT store_path FROM assets JOIN external_assets ON asset_id=id WHERE store_path IS NOT NULL")?;
        let rows = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
    pub fn index_external(&self, paths: &LibraryPaths, path: &Path) -> AppResult<Asset> {
        self.index_external_with_id(paths, path, None)
    }
    pub fn index_external_with_id(&self, paths: &LibraryPaths, path: &Path, preferred_id: Option<&str>) -> AppResult<Asset> {
        if audio_path(path) || crate::core::text_documents::text_path(path) { return self.index_connected_file(paths, path, preferred_id); }
        let supplied = path.to_string_lossy().into_owned();
        let path = original(path)?;
        let pending_id: Option<String> = self.conn.lock().unwrap().query_row(
            "SELECT a.id FROM assets a JOIN external_assets e ON e.asset_id=a.id WHERE a.store_path IN (?1,?2)
                AND a.connected_scan_key IS NOT NULL AND e.fingerprint='' AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)
                AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id) ORDER BY a.id=?3 DESC,a.rowid LIMIT 1",
            params![supplied,path.to_string_lossy(),preferred_id], |row| row.get(0),
        ).optional()?;
        if let Some(id) = pending_id {
            self.complete_connected_fingerprint(&id)?;
            return self.get_asset(&id)?.ok_or_else(|| invalid("素材已不存在"));
        }
        // Files created in BowerbirdLibrary keep their existing image identity when browsed.
        let managed: Option<String> = self.conn.lock().unwrap().query_row(
            "SELECT id FROM assets WHERE store_path IN (?1,?2) AND NOT EXISTS(SELECT 1 FROM external_assets WHERE asset_id=assets.id) ORDER BY assets.rowid LIMIT 1",
            params![path.to_string_lossy(), supplied], |row| row.get(0)).optional()?;
        if let Some(id) = managed {
            let conn = self.conn.lock().unwrap();
            let tx = conn.unchecked_transaction()?;
            restore_present_original(&tx, &id, &path, None)?;
            tx.commit()?;
            drop(conn);
            return self.get_asset(&id)?.ok_or_else(|| invalid("素材已不存在"));
        }
        // Never treat a managed library file as an external original.
        if path.starts_with(fs::canonicalize(&paths.images)?) {
            return Err(invalid("这是库内文件，请从素材库引用"));
        }
        let hash = fingerprint(&path)?;
        let input = compatible_image(paths, &path)?;
        let mut media = crate::media::probe::probe(&input)?;
        media.ext = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
        if !video_path(&path) && !matches!(media.ext.as_str(), "svg" | "psd") && (media.width == 0 || media.height == 0) {
            return Err(invalid("无法读取这张图片，请确认文件完整"));
        }
        let dimensions = (media.width, media.height);
        let thumb = if audio_path(&path) { None }
            else if media.ext == "svg" { Some(path.to_string_lossy().into_owned()) }
            else if video_path(&path) || media.ext == "psd" { preview(paths, &path).ok() }
            else { Some(preview(paths, &path)?) };
        if fingerprint(&path)? != hash {
            return Err(invalid("图片正在被修改，请稍后重试"));
        }
        let path = path.to_string_lossy().into_owned();
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let existing: Option<(String, Option<String>, String)> = tx.query_row(
            "SELECT a.id,e.fingerprint,a.store_path FROM external_asset_paths p JOIN assets a ON a.id=p.asset_id LEFT JOIN external_assets e ON e.asset_id=a.id WHERE p.path=?1", [&path], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        let id = if let Some((id, expected, current)) = existing {
            if expected.is_none() && fingerprint(Path::new(&current))? != hash {
                return Err(invalid("此路径已有转存素材，但原图片已变化；请通过导入创建新素材，或将新图片另存后引用"));
            }
            if expected.is_some_and(|value| value != hash) {
                return Err(invalid(
                    "原图片内容已变化，请在「外部引用」中确认更新后再使用",
                ));
            }
            // A historical alias can still exist while the current original is missing.
            if fs::canonicalize(&current).ok().is_some_and(|current| current == Path::new(&path)) {
                restore_present_original(&tx, &id, Path::new(&path), Some(&hash))?;
            }
            id
        } else {
            let id = preferred_id.map(str::to_owned).unwrap_or_else(|| ulid::Ulid::new().to_string());
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM assets WHERE id=?1)", [&id], |row| row.get::<_, bool>(0))? {
                return Err(invalid("分身指向的素材标识已被另一个文件占用，请重新选择原文件"));
            }
            let p = Path::new(&path);
            let metadata = fs::metadata(p)?;
            tx.execute("INSERT INTO assets(id,name,ext,origin_path,store_path,thumb_path,size,width,height,source,library_hidden,created_at) VALUES(?1,?2,?3,?4,?4,?5,?6,?7,?8,'external',1,?9)", params![id,p.file_stem().unwrap_or_default().to_string_lossy(),p.extension().unwrap_or_default().to_string_lossy().to_lowercase(),path,thumb,metadata.len() as i64,dimensions.0,dimensions.1,chrono::Utc::now().timestamp()])?;
            let mtime = metadata.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|time| time.as_secs() as i64);
            tx.execute("UPDATE assets SET duration=?2,file_mtime=?3 WHERE id=?1", params![id,media.duration,mtime])?;
            tx.execute(
                "INSERT INTO external_assets(asset_id,fingerprint) VALUES(?1,?2)",
                params![id, hash],
            )?;
            tx.execute(
                "INSERT INTO external_asset_paths(asset_id,path) VALUES(?1,?2)",
                params![id, path],
            )?;
            id
        };
        tx.commit()?;
        drop(conn);
        self.get_asset(&id)?
            .ok_or_else(|| invalid("外部引用未保存"))
    }
    /// Resolve historical aliases after relinking/copying, then validate before provider submission.
    pub fn resolve_external_paths(&self, references: &[String]) -> AppResult<Vec<String>> {
        self.resolve_external_files(references, false)
    }
    /// Read an original for reveal, outgoing drag or export without changing its registration.
    /// Destructive operations must keep using their own confirmed-path validation.
    pub fn resolve_asset_original(&self, id: &str) -> AppResult<PathBuf> {
        let registration = || -> AppResult<_> {
            Ok(self.conn.lock().unwrap().query_row(
                "SELECT a.store_path,COALESCE(NULLIF(e.fingerprint,''),NULLIF(f.sha256,'')),
                    EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id)
                    OR EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)
                 FROM assets a LEFT JOIN external_assets e ON e.asset_id=a.id
                 LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id WHERE a.id=?1",
                [id], |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, bool>(2)?)),
            ).optional()?)
        };
        let record = registration()?.ok_or_else(|| invalid("素材已不存在，请刷新后重试"))?;
        if record.2 {
            return Err(invalid("原文件已回收或条目已清理，恢复原件后请重新扫描"));
        }
        let stored = record.0.as_deref().ok_or_else(|| invalid("原文件位置不可用，请重新定位"))?;
        let expected = record.1.as_deref();
        let owns_alias = |alias: &Path, canonical: &Path| -> AppResult<bool> {
            let names = connection_path_spellings(alias, canonical);
            Ok(self.conn.lock().unwrap().query_row(
                "SELECT EXISTS(SELECT 1 FROM external_asset_paths WHERE asset_id=?1 AND path IN (?2,?3,?4))
                 AND NOT EXISTS(SELECT 1 FROM assets WHERE id<>?1 AND store_path IN (?2,?3,?4))
                 AND NOT EXISTS(SELECT 1 FROM external_asset_paths WHERE asset_id<>?1 AND path IN (?2,?3,?4))",
                params![id,names[0],names[1],names[2]], |row| row.get(0))?)
        };
        let (resolved, alias) = match fs::symlink_metadata(stored) {
            Ok(_) => {
                let path = original(Path::new(stored))?;
                fs::File::open(&path)?;
                (path, None)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let expected = expected.ok_or_else(|| invalid("原文件缺失且没有可核验的原件信息，请重新定位"))?;
                let aliases: Vec<String> = {
                    let conn = self.conn.lock().unwrap();
                    let mut statement = conn.prepare("SELECT path FROM external_asset_paths WHERE asset_id=?1 AND path<>?2 ORDER BY path")?;
                    let rows = statement.query_map(params![id, stored], |row| row.get(0))?.collect::<Result<_, _>>()?;
                    rows
                };
                let mut found = None;
                let mut unreadable = None;
                for alias in aliases {
                    if !Path::new(&alias).is_absolute() { continue; }
                    let checked = (|| -> AppResult<Option<PathBuf>> {
                        let path = fs::canonicalize(&alias)?;
                        if !fs::metadata(&path)?.is_file() { return Ok(None); }
                        let path = original(&path)?;
                        if owns_alias(Path::new(&alias), &path)? && fingerprint(&path)? == expected { Ok(Some(path)) }
                        else { Ok(None) }
                    })();
                    match checked {
                        Ok(Some(path)) => { found = Some((path, Some(alias))); break; }
                        Ok(None) => (),
                        Err(AppError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => (),
                        Err(error @ (AppError::Io(_) | AppError::Db(_))) => unreadable = Some(error),
                        Err(_) => (),
                    }
                }
                found.ok_or_else(|| unreadable.unwrap_or_else(|| invalid("原文件失联，请接回原目录或重新定位")))?
            }
            Err(error) => return Err(error.into()),
        };
        if registration()?.as_ref() != Some(&record) {
            return Err(invalid("素材状态已变化，请刷新后重试"));
        }
        if let Some(alias) = alias {
            if !owns_alias(Path::new(&alias), &resolved)? { return Err(invalid("原文件位置已变化，请刷新后重试")); }
        }
        Ok(resolved)
    }
    pub fn resolve_external_image_paths(&self, references: &[String]) -> AppResult<Vec<String>> {
        self.resolve_external_files(references, true)
    }
    pub fn resolve_external_video_paths(&self, references: &[String]) -> AppResult<Vec<String>> {
        // Keep original audio bytes, while images retain existing compatible-image handling.
        references.iter().map(|path| {
            let resolved = self.resolve_external_paths(std::slice::from_ref(path))?;
            if audio_path(Path::new(&resolved[0])) { Ok(resolved[0].clone()) }
            else { Ok(self.resolve_external_image_paths(std::slice::from_ref(path))?.remove(0)) }
        }).collect()
    }
    fn resolve_external_files(&self, references: &[String], compatible: bool) -> AppResult<Vec<String>> {
        references.iter().map(|path| {
            if compatible && (audio_path(Path::new(path)) || crate::core::text_documents::text_path(Path::new(path))) { return Err(invalid("此类素材暂不支持作为图片模型参考")); }
            let row: Option<(String, String, Option<String>, Option<String>)> = self.conn.lock().unwrap().query_row(
                "SELECT a.id,a.store_path,e.fingerprint,a.thumb_path FROM external_asset_paths p JOIN assets a ON a.id=p.asset_id LEFT JOIN external_assets e ON e.asset_id=a.id WHERE p.path=?1", [path], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
            if let Some((id, current, mut expected, thumb)) = row {
                if compatible && (audio_path(Path::new(&current)) || crate::core::text_documents::text_path(Path::new(&current))) { return Err(invalid("此类素材暂不支持作为图片模型参考")); }
                if expected.as_deref() == Some("") {
                    self.complete_connected_fingerprint(&id)?;
                    expected = self.conn.lock().unwrap().query_row("SELECT fingerprint FROM external_assets WHERE asset_id=?1", [&id], |r| r.get(0)).optional()?;
                }
                if let Some(expected) = expected {
                    let p = original(Path::new(&current))?;
                    if fingerprint(&p)? != expected { return Err(invalid("外部参考图已修改，请先确认更新引用")); }
                    if compatible && crate::media::heic::is_path(&p) {
                        // A lazily indexed HEIC may be used as a creative reference before
                        // it has ever appeared on screen. Resolve the cache from the library
                        // database rather than depending on an already rendered thumbnail.
                        // LibraryPaths::init keeps library.db directly inside its root.
                        let folder = thumb.as_deref().and_then(|value| Path::new(value).parent()).map(Path::to_path_buf)
                            .or_else(|| self.conn.lock().unwrap().path().and_then(|value| Path::new(value).parent()).map(|folder| folder.join("external-previews")))
                            .ok_or_else(|| invalid("请先预览这张图片，再使用它作为参考图"))?;
                        return Ok(compatible_image_in(&folder, &p)?.to_string_lossy().into_owned());
                    }
                }
                Ok(current)
            } else { Ok(path.clone()) }
        }).collect()
    }
    pub fn update_external(
        &self,
        paths: &LibraryPaths,
        id: &str,
        path: &Path,
        accept_changes: bool,
    ) -> AppResult<Asset> {
        if !accept_changes { self.complete_connected_fingerprint(id)?; }
        let path = original(path)?;
        let managed: bool = self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM assets WHERE store_path=?1 AND NOT EXISTS(SELECT 1 FROM external_assets WHERE asset_id=assets.id))",
            [path.to_string_lossy().as_ref()], |row| row.get(0))?;
        if managed || path.starts_with(fs::canonicalize(&paths.images)?) {
            return Err(invalid("重新定位请选择库外原图片"));
        }
        let hash = fingerprint(&path)?;
        let input = compatible_image(paths, &path)?;
        let mut media = crate::media::probe::probe(&input)?;
        media.ext = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
        let dimensions = (media.width, media.height);
        let thumb = if audio_path(&path) { None }
            else if media.ext == "svg" { Some(path.to_string_lossy().into_owned()) }
            else if video_path(&path) || media.ext == "psd" { preview(paths, &path).ok() }
            else { Some(preview(paths, &path)?) };
        if fingerprint(&path)? != hash {
            return Err(invalid("图片正在被修改，请稍后重试"));
        }
        let path = path.to_string_lossy().into_owned();
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let expected: String = tx.query_row(
            "SELECT fingerprint FROM external_assets WHERE asset_id=?1",
            [id],
            |r| r.get(0),
        )?;
        if !accept_changes && expected != hash {
            return Err(invalid(
                "图片内容与原引用不同，请选择原图片；修改后的图片需使用「更新引用」",
            ));
        }
        let conflict: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM external_asset_paths WHERE path=?1 AND asset_id<>?2)",
            params![path, id],
            |r| r.get(0),
        )?;
        if conflict {
            return Err(invalid("该路径已用于其他素材引用"));
        }
        if accept_changes && expected != hash {
            tx.execute("DELETE FROM analyses WHERE asset_id=?1", [id])?;
            tx.execute("DELETE FROM asset_colors WHERE asset_id=?1", [id])?;
            tx.execute("UPDATE assets SET colors=NULL,phash=NULL WHERE id=?1", [id])?;
        }
        tx.execute(
            "UPDATE external_assets SET fingerprint=?2 WHERE asset_id=?1",
            params![id, hash],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO external_asset_paths(asset_id,path) VALUES(?1,?2)",
            params![id, path],
        )?;
        tx.execute("UPDATE assets SET origin_path=?2,store_path=?2,thumb_path=?3,size=?4,width=?5,height=?6,connected_scan_key=NULL WHERE id=?1",params![id,path,thumb,fs::metadata(&path)?.len() as i64,dimensions.0,dimensions.1])?;
        let mtime = fs::metadata(&path)?.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|time| time.as_secs() as i64);
        tx.execute("UPDATE assets SET duration=?2,ext=?3,file_mtime=?4 WHERE id=?1", params![id,media.duration,media.ext,mtime])?;
        tx.execute("DELETE FROM removed_missing_asset_originals WHERE asset_id=?1", [id])?;
        tx.commit()?;
        drop(conn);
        self.get_asset(id)?.ok_or_else(|| invalid("引用不存在"))
    }

}
#[derive(Serialize)]
pub struct ExternalReference {
    pub asset: Asset,
    pub status: String,
}
pub fn references(db: &Database, project_id: &str) -> AppResult<Vec<ExternalReference>> {
    let ids = {
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT e.asset_id FROM external_assets e JOIN project_assets p ON p.asset_id=e.asset_id
            WHERE p.project_id=?1 AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals m WHERE m.asset_id=e.asset_id) AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals t WHERE t.asset_id=e.asset_id)")?;
        let ids = stmt
            .query_map([project_id], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        ids
    };
    ids.into_iter()
        .map(|id| {
            let asset = db.get_asset(&id)?.ok_or_else(|| invalid("引用不存在"))?;
            let status = match asset.store_path.as_deref() {
                Some(path) if Path::new(path).is_file() => {
                    if db.resolve_external_paths(&[path.into()]).is_ok() {
                        "available"
                    } else {
                        "changed"
                    }
                }
                _ => "missing",
            }
            .into();
            Ok(ExternalReference { asset, status })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::{
        ingest,
        projects::{AssetDeleteMode, ProjectDeleteMode},
    };

    #[cfg(windows)]
    #[test]
    fn windows_directory_video_version_matches_single_file_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("测试.mp4");
        fs::write(&video, b"video metadata fixture").unwrap();
        fs::write(dir.path().join("image.png"), b"not a video").unwrap();
        let metadata = fs::symlink_metadata(&video).unwrap();
        let versions = ScanVideoVersions::default();
        assert_eq!(versions.version(&video, &metadata).unwrap(), preview_key(&video, &metadata).unwrap());
        let entries = versions.entries.get().unwrap().as_ref().expect("directory metadata should be available on the local test volume");
        assert_eq!(entries.len(), 1);
        let stamp = entries.get(video.file_name().unwrap()).unwrap();
        assert_eq!(stamp.matching_change_time(&metadata), windows_video_change_time(&video));
    }

    struct Fixture {
        root: PathBuf,
        paths: LibraryPaths,
        db: Database,
        original: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("bowerbird-external-test-{}", ulid::Ulid::new()));
            fs::create_dir_all(&root).unwrap();
            let root = fs::canonicalize(root).unwrap();
            let paths = LibraryPaths::init(root.join("library")).unwrap();
            let original = root.join("original.png");
            image::RgbImage::from_pixel(10, 20, image::Rgb([12, 34, 56]))
                .save(&original)
                .unwrap();
            let db = Database::open(&paths.db).unwrap();
            db.migrate().unwrap();
            Self {
                root,
                paths,
                db,
                original,
            }
        }
        fn index(&self) -> Asset {
            self.db.index_external(&self.paths, &self.original).unwrap()
        }
        fn project(&self, id: &str, asset: &str) {
            self.db
                .create_project(id, id, self.root.to_str().unwrap(), id, "user")
                .unwrap();
            self.db.add_assets_to_project(id, &[asset.into()]).unwrap();
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
    #[test]
    fn asset_original_uses_the_registered_file_then_a_verified_alias_without_writes() {
        let f = Fixture::new();
        let asset = f.index();
        let alias = f.root.join("旧项目 原件.png");
        fs::copy(&f.original, &alias).unwrap();
        {
            let conn = f.db.conn.lock().unwrap();
            conn.execute("INSERT INTO external_asset_paths(asset_id,path) VALUES(?1,?2)", params![asset.id, alias.to_string_lossy()]).unwrap();
            conn.execute("UPDATE assets SET origin_path=?2,thumb_path=?2 WHERE id=?1", params![asset.id, alias.to_string_lossy()]).unwrap();
        }
        let writes = f.db.conn.lock().unwrap().total_changes();
        assert_eq!(f.db.resolve_asset_original(&asset.id).unwrap(), f.original);
        fs::remove_file(&f.original).unwrap();
        assert_eq!(f.db.resolve_asset_original(&asset.id).unwrap(), alias);
        assert_eq!(f.db.conn.lock().unwrap().total_changes(), writes);
        assert_eq!(f.db.get_asset(&asset.id).unwrap().unwrap().store_path, asset.store_path);
        let reopened = Database::open(&f.paths.db).unwrap();
        assert_eq!(reopened.resolve_asset_original(&asset.id).unwrap(), alias);
        let deletion = f.db.preview_asset_originals(&[asset.id]).unwrap();
        assert!(deletion[0].missing, "deletion still targets the missing registration");
        assert_eq!(deletion[0].path, f.original.to_string_lossy());
    }

    #[test]
    fn asset_original_rejects_untrusted_or_unverified_fallbacks_and_keeps_current_edits() {
        let f = Fixture::new();
        let asset = f.index();
        let alias = f.root.join("alias.png");
        fs::copy(&f.original, &alias).unwrap();
        let bytes = fs::read(&f.original).unwrap();
        fs::remove_file(&f.original).unwrap();
        f.db.conn.lock().unwrap().execute("UPDATE assets SET origin_path=?2,thumb_path=?2 WHERE id=?1", params![asset.id, alias.to_string_lossy()]).unwrap();
        assert!(f.db.resolve_asset_original(&asset.id).is_err(), "origin and thumbnail paths are not registered aliases");
        f.db.conn.lock().unwrap().execute("INSERT INTO assets(id,name,store_path,created_at) VALUES('other','other',?1,1)", [alias.to_string_lossy()]).unwrap();
        f.db.conn.lock().unwrap().execute("INSERT INTO external_asset_paths(asset_id,path) VALUES('other',?1)", [alias.to_string_lossy()]).unwrap();
        assert!(f.db.resolve_asset_original(&asset.id).is_err(), "another asset's matching bytes do not transfer identity");
        f.db.conn.lock().unwrap().execute("INSERT INTO external_asset_paths(asset_id,path) VALUES(?1,?2)", params![asset.id, alias.to_string_lossy()]).unwrap();
        assert!(f.db.resolve_asset_original(&asset.id).is_err(), "a path claimed by another asset must not be used as fallback");
        f.db.conn.lock().unwrap().execute("DELETE FROM assets WHERE id='other'", []).unwrap();
        fs::write(&alias, b"replaced alias").unwrap();
        assert!(f.db.resolve_asset_original(&asset.id).is_err());
        fs::write(&alias, &bytes).unwrap();
        fs::write(&f.original, b"replaced original").unwrap();
        assert_eq!(f.db.resolve_asset_original(&asset.id).unwrap(), f.original, "current edits remain usable at their registered path");
        fs::remove_file(&f.original).unwrap();
        f.db.conn.lock().unwrap().execute("UPDATE external_assets SET fingerprint='' WHERE asset_id=?1", [&asset.id]).unwrap();
        assert!(f.db.resolve_asset_original(&asset.id).is_err(), "fallback needs a recorded SHA-256");
        assert!(f.db.resolve_asset_original("unknown").is_err());
    }

    #[test]
    fn asset_original_markers_block_existing_files_and_valid_aliases() {
        for (trashed, cleaned) in [(true, false), (false, true), (true, true)] {
            let f = Fixture::new();
            let asset = f.index();
            let alias = f.root.join("alias.png");
            fs::copy(&f.original, &alias).unwrap();
            {
                let conn = f.db.conn.lock().unwrap();
                conn.execute("INSERT INTO external_asset_paths(asset_id,path) VALUES(?1,?2)", params![asset.id, alias.to_string_lossy()]).unwrap();
                if trashed { conn.execute("INSERT INTO trashed_asset_originals(asset_id,path,fingerprint) VALUES(?1,?2,?3)", params![asset.id, asset.store_path, fingerprint(&alias).unwrap()]).unwrap(); }
                if cleaned { conn.execute("INSERT INTO removed_missing_asset_originals(asset_id,path) VALUES(?1,?2)", params![asset.id, asset.store_path]).unwrap(); }
            }
            let writes = f.db.conn.lock().unwrap().total_changes();
            assert!(f.db.resolve_asset_original(&asset.id).is_err());
            fs::remove_file(&f.original).unwrap();
            assert!(f.db.resolve_asset_original(&asset.id).is_err());
            assert_eq!(f.db.conn.lock().unwrap().total_changes(), writes);
            assert!(alias.is_file());
        }
    }
    #[test]
    fn warm_directory_returns_previews_without_decoding_and_invalidates_changes() {
        let f = Fixture::new();
        let thumbnail = preview(&f.paths, &f.original).unwrap();
        let mut page = browse_page(Some(f.root.to_str().unwrap()), 0, true).unwrap();
        attach_previews(&f.paths, &mut page.entries);
        let entry = page.entries.iter().find(|entry| entry.path == f.original.to_string_lossy()).unwrap();
        assert_eq!(entry.preview.as_deref(), Some(thumbnail.as_str()));
        let version = entry.version.clone();
        assert_eq!(cached_preview(&f.paths, &f.original).unwrap(), Some(thumbnail));
        fs::write(&f.original, b"changed and deliberately not decodable").unwrap();
        let mut page = browse_page(Some(f.root.to_str().unwrap()), 0, true).unwrap();
        attach_previews(&f.paths, &mut page.entries);
        let entry = page.entries.iter().find(|entry| entry.path == f.original.to_string_lossy()).unwrap();
        assert_ne!(entry.version, version);
        assert!(entry.preview.is_none());
        assert!(cached_preview(&f.paths, &f.original).unwrap().is_none());
    }
    #[test]
    fn indexed_thumbnail_reused_only_when_original_content_matches() {
        let f = Fixture::new();
        let asset = ingest::ingest_file(&f.paths, &f.db, &f.original).unwrap();
        let source = Path::new(asset.store_path.as_ref().unwrap());
        let expected = fingerprint(source).unwrap();
        f.db.conn.lock().unwrap().execute(
            "INSERT INTO creative_file_fingerprints(asset_id,sha256,asset_size,asset_mtime) VALUES(?1,?2,?3,?4)",
            params![asset.id, expected, asset.size, asset.file_mtime]).unwrap();
        let thumb = fs::read(asset.thumb_path.unwrap()).unwrap();
        let output = preview_with_index(&f.paths, Some(&f.db), source).unwrap();
        assert_eq!(fs::read(&output).unwrap(), thumb);
        image::RgbImage::from_pixel(60, 80, image::Rgb([240, 0, 0])).save(source).unwrap();
        let changed = preview_with_index(&f.paths, Some(&f.db), source).unwrap();
        assert_ne!(output, changed);
        assert_ne!(fs::read(changed).unwrap(), thumb);
    }

    #[test]
    fn oriented_preview_rejects_unversioned_and_legacy_indexed_thumbnails() {
        use crate::media::orientation::tests::{assert_oriented, write_oriented_fixture};

        let f = Fixture::new();
        let source = f.original.with_file_name("phone.jpg");
        write_oriented_fixture(&source, 6);
        let source = original(&source).unwrap();
        let original_bytes = fs::read(&source).unwrap();
        let asset = f.db.index_external(&f.paths, &source).unwrap();
        let destination = PathBuf::from(asset.thumb_path.unwrap());
        let revision = preview_key(&source, &fs::metadata(&source).unwrap()).unwrap();
        let legacy_path = destination.with_file_name(format!("{revision}.jpg"));
        crate::media::thumb::generate_from_image(&image::open(&source).unwrap(), &legacy_path, 480).unwrap();
        assert_ne!(destination, legacy_path);
        for indexed_key in [None, Some(revision.as_str())] {
            fs::remove_file(&destination).unwrap();
            f.db.conn.lock().unwrap().execute(
                "UPDATE assets SET thumb_path=?2,connected_scan_key=?3 WHERE id=?1",
                params![asset.id, legacy_path.to_string_lossy(), indexed_key],
            ).unwrap();
            assert!(cached_preview(&f.paths, &source).unwrap().is_none());
            let rendered = preview_with_index(&f.paths, Some(&f.db), &source).unwrap();
            assert_eq!(Path::new(&rendered), destination);
            assert_oriented(&image::open(rendered).unwrap(), 6);
        }
        assert_eq!(fs::read(&source).unwrap(), original_bytes);
    }
    #[test]
    fn directory_browser_lists_media_and_folders_without_indexing() {
        let f = Fixture::new();
        fs::write(f.root.join("video.MP4"), b"listed without decoding").unwrap();
        fs::write(f.root.join("notes.txt"), b"text document").unwrap();
        for i in 0..130 { fs::write(f.root.join(format!("image-{i}.jpg")), b"listed without decoding").unwrap(); }
        let page = browse(Some(f.root.to_str().unwrap()),0).unwrap();
        assert_eq!(page.entries.len(),120);
        let all = browse_page(Some(f.root.to_str().unwrap()),0,true).unwrap();
        assert_eq!(all.entries.len(),all.total);
        assert!(all.entries[0].directory);
        assert!(all.entries.iter().any(|e| e.name == "video.MP4"));
        assert!(all.entries.iter().any(|e| e.name == "notes.txt"));
        assert_eq!(f.db.count_assets(None).unwrap(),0);
    }
    #[test]
    #[ignore = "requires local ffmpeg for synthetic video and poster; no network or user library"]
    fn external_video_reference_relink_and_join_keep_original() {
        let f=Fixture::new();
        let video=f.root.join("clip.mp4");
        let mut command=crate::media::tools::command(crate::media::tools::resolve(crate::media::tools::Tool::Ffmpeg).unwrap());
        #[cfg(target_os="windows")]
        { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
        let output=command.args(["-y","-f","lavfi","-i","color=c=red:s=120x240:r=25","-t","0.4","-pix_fmt","yuv420p"]).arg(&video).output().unwrap();
        assert!(output.status.success());
        let original=fs::read(&video).unwrap();
        let asset=f.db.index_external(&f.paths,&video).unwrap();
        assert_eq!(asset.ext.as_deref(),Some("mp4"));
        assert_eq!((asset.width,asset.height),(Some(120),Some(240)));
        assert!((asset.duration.unwrap()-0.4).abs()<0.05);
        assert!(asset.thumb_path.as_ref().is_some_and(|p| Path::new(p).is_file()));
        assert_eq!(fs::read_dir(&f.paths.images).unwrap().count(),0);
        let moved=f.root.join("moved.mp4"); fs::rename(&video,&moved).unwrap();
        let relinked=f.db.update_external(&f.paths,&asset.id,&moved,false).unwrap();
        assert_eq!(relinked.ext.as_deref(),Some("mp4"));
        let copied=f.db.link_external_to_library(&asset.id).unwrap();
        assert_eq!(copied.id,asset.id);
        assert_eq!(fs::read(&moved).unwrap(),original);
        assert_eq!(fs::read(copied.store_path.unwrap()).unwrap(),original);
    }
    #[test]
    fn index_is_reference_only_deduplicated_hidden_and_persists() {
        let f = Fixture::new();
        let bytes = fs::read(&f.original).unwrap();
        let a = f.index();
        assert_eq!(a.store_path, a.origin_path);
        assert_eq!(a.source.as_deref(), Some("external"));
        assert!(a.library_hidden);
        assert_eq!(f.index().id, a.id);
        assert_eq!(fs::read_dir(&f.paths.images).unwrap().count(), 0);
        assert_eq!(f.db.count_assets(None).unwrap(), 0);
        f.db.conn
            .lock()
            .unwrap()
            .execute("UPDATE assets SET library_hidden=0 WHERE id=?1", [&a.id])
            .unwrap();
        assert!(f.db.get_asset(&a.id).unwrap().unwrap().library_hidden);
        let reopened = Database::open(&f.paths.db).unwrap();
        reopened.migrate().unwrap();
        assert_eq!(
            reopened
                .resolve_external_paths(&[a.store_path.unwrap()])
                .unwrap()[0],
            f.original.to_str().unwrap()
        );
        assert_eq!(fs::read(&f.original).unwrap(), bytes);
    }
    #[test]
    fn explicit_project_library_membership_preserves_original_without_canvas_or_copy() {
        let f = Fixture::new();
        let a = f.index();
        let bytes = fs::read(&f.original).unwrap();
        f.project("library-project", &a.id);
        f.db.ensure_project_canvas("library-project").unwrap();
        assert_eq!(f.db.count_assets(Some("library-project")).unwrap(), 1);
        assert_eq!(f.db.get_project("library-project").unwrap().unwrap().asset_count, 1);
        assert!(!f.index().library_hidden);
        let snapshot = f.db.project_canvas_snapshot("library-project").unwrap();
        assert!(snapshot.nodes.is_empty());
        assert!(snapshot.threads.is_empty());
        assert!(f.db.is_external_asset(&a.id).unwrap());
        assert_eq!(fs::read_dir(&f.paths.images).unwrap().count(), 0);
        assert_eq!(fs::read(&f.original).unwrap(), bytes);
        let reopened = Database::open(&f.paths.db).unwrap();
        reopened.migrate().unwrap();
        assert_eq!(reopened.count_assets(Some("library-project")).unwrap(), 1);
    }
    #[test]
    fn external_rename_and_all_delete_modes_preserve_original() {
        let f = Fixture::new();
        let bytes = fs::read(&f.original).unwrap();
        let a = f.index();
        f.project("p", &a.id);
        f.db.rename_asset_files(&a.id, "renamed").unwrap();
        assert_eq!(f.db.get_asset(&a.id).unwrap().unwrap().name, "renamed");
        assert!(f
            .db
            .delete_asset_with_mode(&a.id, AssetDeleteMode::MoveOut, None)
            .is_err());
        f.db.delete_asset_with_mode(&a.id, AssetDeleteMode::Keep, Some("p"))
            .unwrap();
        f.db.delete_asset_with_mode(&a.id, AssetDeleteMode::Delete, None)
            .unwrap();
        assert_eq!(fs::read(&f.original).unwrap(), bytes);
    }
    #[test]
    fn project_move_out_cannot_move_external_originals() {
        let f = Fixture::new();
        let a = f.index();
        f.project("p", &a.id);
        let bytes = fs::read(&f.original).unwrap();
        f.db.delete_project("p", ProjectDeleteMode::MoveOut)
            .unwrap();
        assert_eq!(fs::read(&f.original).unwrap(), bytes);
        assert!(!f.db.get_asset(&a.id).unwrap().unwrap().library_hidden);
    }
    #[test]
    fn missing_changed_and_relinked_references_validate_before_generation() {
        let f = Fixture::new();
        let a = f.index();
        f.project("p", &a.id);
        {
            let conn = f.db.conn.lock().unwrap();
            conn.execute("UPDATE assets SET colors='[\"#D92424\"]',phash='old-hash' WHERE id=?1", [&a.id]).unwrap();
            conn.execute("INSERT INTO asset_colors(asset_id,bucket) VALUES(?1,'red')", [&a.id]).unwrap();
        }
        let old = a.store_path.unwrap();
        let moved = f.root.join("moved.png");
        fs::rename(&f.original, &moved).unwrap();
        assert!(f.db.resolve_external_paths(&[old.clone()]).is_err());
        assert_eq!(references(&f.db, "p").unwrap()[0].status, "missing");
        f.db.update_external(&f.paths, &a.id, &moved, false)
            .unwrap();
        assert_eq!(f.db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM asset_colors WHERE asset_id=?1", [&a.id], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(
            f.db.resolve_external_paths(&[old.clone()]).unwrap()[0],
            moved.to_str().unwrap()
        );
        image::RgbImage::from_pixel(15, 25, image::Rgb([1, 2, 3]))
            .save(&moved)
            .unwrap();
        assert!(f.db.resolve_external_paths(&[old.clone()]).is_err());
        assert!(f
            .db
            .update_external(&f.paths, &a.id, &moved, false)
            .is_err());
        assert_eq!(references(&f.db, "p").unwrap()[0].status, "changed");
        let refreshed = f.db.update_external(&f.paths, &a.id, &moved, true).unwrap();
        assert_eq!(refreshed.width, Some(15));
        assert!(refreshed.colors.is_none());
        assert!(refreshed.phash.is_none());
        assert_eq!(f.db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM asset_colors WHERE asset_id=?1", [&a.id], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert!(f.db.resolve_external_paths(&[old]).is_ok());
    }
    #[test]
    fn joining_library_keeps_identity_path_and_original() {
        let f = Fixture::new();
        let a = f.index();
        let old = a.store_path.unwrap();
        let bytes = fs::read(&f.original).unwrap();
        let copied = f.db.link_external_to_library(&a.id).unwrap();
        assert_eq!(a.id, copied.id);
        assert!(!copied.library_hidden);
        assert!(f.db.is_external_asset(&a.id).unwrap());
        assert_eq!(copied.store_path.as_deref(), Some(old.as_str()));
        assert_eq!(fs::read_dir(&f.paths.images).unwrap().count(), 0);
        assert_eq!(
            f.db.resolve_external_paths(&[old]).unwrap()[0],
            copied.store_path.clone().unwrap()
        );
        assert_eq!(f.index().id, copied.id);
        image::RgbImage::from_pixel(10, 20, image::Rgb([200, 100, 50]))
            .save(&f.original)
            .unwrap();
        assert!(f.db.index_external(&f.paths, &f.original).is_err());
        fs::write(&f.original, &bytes).unwrap();
        f.db.delete_asset(&a.id).unwrap();
        assert!(Path::new(copied.store_path.as_ref().unwrap()).exists());
        assert_eq!(fs::read(&f.original).unwrap(), bytes);
    }
    #[test]
    fn reference_identity_is_preserved_without_reassigning_an_existing_asset() {
        let f = Fixture::new();
        let asset = f.db.index_external_with_id(&f.paths, &f.original, Some("shared-reference-id")).unwrap();
        assert_eq!(asset.id, "shared-reference-id");
        assert_eq!(f.index().id, asset.id);
        let other = f.root.join("other.png");
        image::RgbImage::from_pixel(10, 20, image::Rgb([90, 80, 70])).save(&other).unwrap();
        assert!(f.db.index_external_with_id(&f.paths, &other, Some(&asset.id)).is_err());
        assert_eq!(f.db.get_asset(&asset.id).unwrap().unwrap().store_path, asset.store_path);
        assert_eq!(fs::read_dir(&f.paths.images).unwrap().count(), 0);
    }
    #[test]
    fn local_import_reuses_existing_connection_without_copying() {
        let f = Fixture::new();
        let linked = f.index();
        let imported = ingest::ingest_file(&f.paths, &f.db, &f.original).unwrap();
        assert_eq!(linked.id, imported.id);
        assert_eq!(imported.store_path, imported.origin_path);
        assert_eq!(fs::read_dir(&f.paths.images).unwrap().count(), 0);
        assert!(!imported.library_hidden);
    }
    #[test]
    fn browsing_is_read_only_filtered_and_paginated() {
        let f = Fixture::new();
        fs::write(f.root.join("private.txt"), "text document").unwrap();
        fs::write(f.root.join("unsupported.bin"), "ignore").unwrap();
        fs::create_dir(f.root.join("album")).unwrap();
        let page = browse(Some(f.root.to_str().unwrap()), 0).unwrap();
        assert!(page
            .entries
            .iter()
            .any(|e| e.name == "album" && e.directory));
        assert!(page.entries.iter().any(|e| e.name == "private.txt"));
        assert!(!page.entries.iter().any(|e| e.name == "unsupported.bin"));
        assert_eq!(f.db.external_paths().unwrap().len(), 0);
        assert!(browse(Some(f.original.to_str().unwrap()), 0).is_err());
        assert!(browse(Some(f.root.to_str().unwrap()), 9999)
            .unwrap()
            .entries
            .is_empty());
    }
    #[tokio::test]
    async fn external_reference_flows_through_canvas_generation_and_cloud_preparation() {
        use crate::core::creative_session_contract::{
            CreativeNodeKind, CreativeNodeRole, CreativeThreadOrigin,
        };
        use crate::core::project_canvas::{
            NewCanvasNode, NewCreativeThread, ProjectGenerationTurnInput,
        };
        let f = Fixture::new();
        image::RgbImage::from_pixel(30, 40, image::Rgb([12, 34, 56]))
            .save(&f.original)
            .unwrap();
        let asset = f.index();
        f.db.create_project("p", "p", f.root.to_str().unwrap(), "p", "user").unwrap();
        f.db.ensure_project_canvas("p").unwrap();
        f.db.create_creative_thread(&NewCreativeThread {
            id: "t".into(),
            project_id: "p".into(),
            title: "Reference test".into(),
            origin: CreativeThreadOrigin::Direct,
        })
        .unwrap();
        f.db.create_canvas_node(&NewCanvasNode {
            id: "reference-node".into(),
            project_id: "p".into(),
            thread_id: None,
            kind: CreativeNodeKind::Asset,
            asset_id: Some(asset.id.clone()),
            role: Some(CreativeNodeRole::Reference),
            payload_json: r#"{"schema_version":1,"snapshot":{"name":"external"}}"#.into(),
            x: 12.0,
            y: 34.0,
            width: 190.0,
            height: 250.0,
            z_index: 1,
            position_locked: false,
        })
        .unwrap();
        let refs =
            f.db.resolve_external_paths(&[asset.store_path.clone().unwrap()])
                .unwrap();
        let graph =
            f.db.begin_project_generation_turn(&ProjectGenerationTurnInput {
                project_id: "p".into(),
                thread_id: "t".into(),
                generation_conversation_id: "conversation".into(),
                job_id: "job".into(),
                turn_key: "turn".into(),
                prompt: "参考这张图".into(),
                applied_prompt: "参考这张图".into(),
                provider: "test-provider".into(),
                provider_session_id: None,
                ratio: None,
                visual_profile: None,
                references: refs.clone(),
                reference_node_ids: vec![Some("reference-node".into())],
                parent_node_id: None,
                parent_asset_path: None,
                relation: None,
                retry_anchor_node_id: None,
            })
            .unwrap();
        assert_eq!(graph.reference_node_ids, vec!["reference-node"]);
        let snapshot = f.db.project_canvas_snapshot("p").unwrap();
        assert_eq!(
            snapshot
                .nodes
                .iter()
                .filter(|n| n.asset_id.as_deref() == Some(&asset.id))
                .count(),
            1
        );
        let jpeg = crate::codex::cloud_image::read_agent_reference_jpeg(Path::new(&refs[0]))
            .await
            .unwrap();
        assert!(jpeg.starts_with(&[0xff, 0xd8, 0xff]));
        assert_eq!(fs::read_dir(&f.paths.images).unwrap().count(), 0);
        f.db.remove_canvas_node("reference-node").unwrap();
        assert!(f.db.get_asset(&asset.id).unwrap().unwrap().library_hidden);
        assert!(f.original.is_file());
    }

    #[test]
    fn fingerprint_dedup_coalesces_concurrent_reads_and_propagates_errors() {
        use std::sync::{atomic::AtomicUsize, Barrier};

        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("video.mp4");
        fs::write(&file, b"shared-video-payload").unwrap();
        let expected = fingerprint(&file).unwrap();

        let inflight: &'static Mutex<HashMap<HashKey, Arc<HashJob>>> =
            Box::leak(Box::new(Mutex::new(HashMap::new())));
        let gate: &'static (Mutex<bool>, Condvar) =
            Box::leak(Box::new((Mutex::new(false), Condvar::new())));
        let calls = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(Barrier::new(2));
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();

        let file1 = file.clone();
        let calls1 = calls.clone();
        let entered1 = entered.clone();
        let t1 = std::thread::spawn(move || {
            let mut progress = vec![];
            let res = fingerprint_dedup_with(
                &file1,
                "k1",
                100,
                inflight,
                gate,
                &mut |p| progress.push(p),
                |p, _, cb| {
                    calls1.fetch_add(1, Ordering::SeqCst);
                    entered1.wait();
                    cb(45);
                    release_rx.recv().unwrap();
                    cb(99);
                    fingerprint(p)
                },
            );
            (res, progress)
        });

        entered.wait();
        let file2 = file.clone();
        let calls2 = calls.clone();
        let release2 = release_tx.clone();
        let t2 = std::thread::spawn(move || {
            let mut progress = vec![];
            let res = fingerprint_dedup_with(
                &file2,
                "k1",
                100,
                inflight,
                gate,
                &mut |p| {
                    progress.push(p);
                    if p >= 45 {
                        let _ = release2.send(());
                    }
                },
                |p, _, _| {
                    calls2.fetch_add(1, Ordering::SeqCst);
                    fingerprint(p)
                },
            );
            (res, progress)
        });

        let (r1, p1) = t1.join().unwrap();
        let (r2, p2) = t2.join().unwrap();
        assert_eq!(r1.unwrap(), expected);
        assert_eq!(r2.unwrap(), expected);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(p1, vec![0, 45, 99]);
        assert!(p2.contains(&99));
        assert!(inflight.lock().unwrap().is_empty());

        // Error in leader propagates to follower and cleans inflight map so retries work.
        let fail_barrier = Arc::new(Barrier::new(2));
        let (err_tx, err_rx) = std::sync::mpsc::channel::<()>();
        let fb1 = fail_barrier.clone();
        let f_err1 = file.clone();
        let e1 = std::thread::spawn(move || {
            fingerprint_dedup_with(
                &f_err1,
                "k-err",
                10,
                inflight,
                gate,
                &mut |_| {},
                |_, _, _| {
                    fb1.wait();
                    err_rx.recv().unwrap();
                    Err(invalid("disk read failed"))
                },
            )
        });
        fail_barrier.wait();
        let f_err2 = file.clone();
        let e2 = std::thread::spawn(move || {
            fingerprint_dedup_with(
                &f_err2,
                "k-err",
                10,
                inflight,
                gate,
                &mut |_| {
                    let _ = err_tx.send(());
                },
                |_, _, _| panic!("follower must not run hash_file"),
            )
        });
        assert!(e1.join().unwrap().unwrap_err().to_string().contains("disk read failed"));
        assert!(e2.join().unwrap().unwrap_err().to_string().contains("disk read failed"));
        assert!(inflight.lock().unwrap().is_empty());
        let retry = fingerprint_dedup_with(
            &file,
            "k-err",
            10,
            inflight,
            gate,
            &mut |_| {},
            |p, _, _| fingerprint(p),
        )
        .unwrap();
        assert_eq!(retry, expected);
    }

    #[test]
    fn fingerprint_dedup_serializes_large_files_while_small_files_bypass_gate() {
        let temp = tempfile::tempdir().unwrap();
        let f1 = temp.path().join("big1.mp4");
        let f2 = temp.path().join("big2.mp4");
        let small = temp.path().join("small.mp4");
        fs::write(&f1, b"1").unwrap();
        fs::write(&f2, b"2").unwrap();
        fs::write(&small, b"s").unwrap();

        let inflight: &'static Mutex<HashMap<HashKey, Arc<HashJob>>> =
            Box::leak(Box::new(Mutex::new(HashMap::new())));
        let gate: &'static (Mutex<bool>, Condvar) =
            Box::leak(Box::new((Mutex::new(false), Condvar::new())));
        let active_large = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let max_large = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let entered_first = Arc::new(std::sync::Barrier::new(2));
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();

        let a1 = active_large.clone();
        let m1 = max_large.clone();
        let ef1 = entered_first.clone();
        let t1 = std::thread::spawn(move || {
            fingerprint_dedup_with(
                &f1,
                "large-1",
                DEFERRED_FINGERPRINT_BYTES + 1,
                inflight,
                gate,
                &mut |_| {},
                |p, _, _| {
                    let cur = a1.fetch_add(1, Ordering::SeqCst) + 1;
                    m1.fetch_max(cur, Ordering::SeqCst);
                    ef1.wait();
                    release_rx.recv().unwrap();
                    a1.fetch_sub(1, Ordering::SeqCst);
                    fingerprint(p)
                },
            )
        });
        entered_first.wait();

        // While big1 holds the large gate, big2 waits, but a small file completes immediately.
        let a2 = active_large.clone();
        let m2 = max_large.clone();
        let t2 = std::thread::spawn(move || {
            fingerprint_dedup_with(
                &f2,
                "large-2",
                DEFERRED_FINGERPRINT_BYTES + 1,
                inflight,
                gate,
                &mut |_| {},
                |p, _, _| {
                    let cur = a2.fetch_add(1, Ordering::SeqCst) + 1;
                    m2.fetch_max(cur, Ordering::SeqCst);
                    a2.fetch_sub(1, Ordering::SeqCst);
                    fingerprint(p)
                },
            )
        });
        let small_hash = fingerprint_dedup_with(
            &small,
            "small-key",
            1,
            inflight,
            gate,
            &mut |_| {},
            |p, _, _| fingerprint(p),
        )
        .unwrap();
        assert_eq!(small_hash, fingerprint(&small).unwrap());
        assert_eq!(active_large.load(Ordering::SeqCst), 1);

        release_tx.send(()).unwrap();
        t1.join().unwrap().unwrap();
        t2.join().unwrap().unwrap();
        assert_eq!(max_large.load(Ordering::SeqCst), 1);
    }
}
