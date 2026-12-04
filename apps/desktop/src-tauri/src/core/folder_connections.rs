//! Connected directories own entries, never copies of existing originals.
use super::{external_files, library::Asset, paths::LibraryPaths};
use super::volume_identity::{self, MountedVolume, VolumeIdentity};
use crate::{
    db::Database,
    error::{AppError, AppResult},
};
use rusqlite::{params, params_from_iter, types::Value, OptionalExtension};
use super::{catalog_browser::{CatalogFilter, gallery_eligible, generation_display_group}, generation_gallery::with_gallery_cache};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};

fn invalid(value: impl Into<String>) -> AppError {
    AppError::Other(value.into())
}
fn string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
pub(crate) fn registered_path_spelling(path: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let raw = string(path).replace('/', "\\");
        if raw.starts_with(r"\\?\") { return PathBuf::from(raw); }
        if let Some(unc) = raw.strip_prefix(r"\\") { return PathBuf::from(format!(r"\\?\UNC\{unc}")); }
        if path.is_absolute() { return PathBuf::from(format!(r"\\?\{raw}")); }
    }
    super::paths::expand_macos_system_alias(path)
}
// Only the registered absolute location is probed. A recreated junction or a
// different directory with the same basename is never a reconnect target.
pub(crate) fn connection_root_readable(path: &Path) -> bool {
    fs::canonicalize(path).is_ok_and(|root| root == registered_path_spelling(path))
        && fs::read_dir(path).is_ok()
}

fn id() -> String {
    ulid::Ulid::new().to_string()
}
fn name(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}
fn valid_name(value: &str) -> AppResult<&str> {
    let value = value.trim();
    if value.is_empty()
        || value == "."
        || value == ".."
        || value.ends_with(['.', ' '])
        || value.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        || value.chars().any(char::is_control)
    {
        return Err(invalid("请输入有效名称，不包含路径分隔符或特殊字符"));
    }
    Ok(value)
}
fn directory(path: &Path) -> AppResult<PathBuf> {
    let path = fs::canonicalize(path)?;
    if !path.is_dir() {
        return Err(invalid("请选择已有文件夹"));
    }
    Ok(path)
}
fn media(path: &Path) -> bool {
    external_files::image_path(path) || external_files::video_path(path) || external_files::audio_path(path) || crate::core::text_documents::text_path(path)
}

const SCAN_BATCH_SIZE: usize = 64;
const FIRST_SCAN_BATCH_SIZE: usize = 16;
const PARALLEL_SCAN_HASH_BYTES: u64 = 8 * 1024 * 1024;

#[cfg(test)]
std::thread_local! {
    static SCAN_SEQUENTIAL_BASELINE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

struct ScanFile {
    source: PathBuf,
    canonical: PathBuf,
    metadata: fs::Metadata,
    read_hash: bool,
    prepared: Option<external_files::ConnectedFileFingerprint>,
    previous: Option<String>,
    size: i64,
    mtime: String,
    verification: Option<i64>,
}

impl ScanFile {
    fn prepare(&mut self) -> AppResult<external_files::ConnectedFileFingerprint> {
        if let Some(prepared) = self.prepared.take() {
            return Ok(prepared);
        }
        Database::prepare_connected_path(self.canonical.clone(), self.metadata.clone(), self.read_hash)
    }
}

fn prepare_scan_files(
    batch: &mut [ScanFile],
    initial_scan: bool,
    yield_to_mutation: &mut impl FnMut() -> bool,
) -> Option<Vec<AppResult<external_files::ConnectedFileFingerprint>>> {
    if !initial_scan {
        return Some(batch.iter_mut().map(ScanFile::prepare).collect());
    }
    let hash_bytes: u64 = batch.iter().filter(|entry| entry.read_hash).map(|entry| entry.metadata.len()).sum();
    let deferred_video = batch.iter().any(|entry| !entry.read_hash && external_files::video_path(&entry.canonical));
    let workers = if hash_bytes >= PARALLEL_SCAN_HASH_BYTES || deferred_video {
        std::thread::available_parallelism().map_or(1, |count| count.get().min(4).min(batch.len()))
    } else {
        1
    };
    // Prepare file bytes and media headers off the database lock. Keep the same
    // enumeration order for the transaction and deterministic asset identities.
    let mut prepared = Vec::with_capacity(batch.len());
    for chunk in batch.chunks_mut(workers) {
        if yield_to_mutation() {
            // The queued paths and entry identities predate the mutation. The
            // scanner will retry the interrupted directory from fresh state.
            return None;
        }
        if chunk.len() == 1 {
            prepared.push(chunk[0].prepare());
        } else {
            std::thread::scope(|scope| {
                let jobs: Vec<_> = chunk.iter_mut().map(|file| scope.spawn(move || file.prepare())).collect();
                prepared.extend(jobs.into_iter().map(|job| job.join().expect("scan preparation thread panicked")));
            });
        }
    }
    (!yield_to_mutation()).then_some(prepared)
}

struct IndexedScanEntry {
    id: String,
    asset_id: String,
    size: i64,
    mtime: String,
    available: bool,
    marked_missing: bool,
    verification: Option<i64>,
    scan_key: Option<String>,
    original_path: Option<String>,
}

struct ScanRelocationContext {
    offline_roots: Vec<PathBuf>,
    by_size: HashMap<i64, Vec<String>>,
}

impl ScanRelocationContext {
    fn load(db: &Database) -> AppResult<Self> {
        let (roots, by_size) = {
            let conn = db.conn.lock().unwrap();
            let mut roots = conn.prepare_cached("SELECT path FROM connected_roots")?;
            let roots = roots.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;

            let mut query = conn.prepare_cached(
                "SELECT a.size, a.store_path FROM assets a JOIN external_assets e ON e.asset_id=a.id
                 WHERE a.size IS NOT NULL AND a.size <= ?1 AND a.store_path IS NOT NULL AND e.fingerprint <> ''
                   AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)
                   AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id)
                   AND NOT EXISTS(SELECT 1 FROM connected_entries c WHERE c.asset_id=a.id AND c.is_reference=0 AND c.available=1)",
            )?;
            let mut by_size: HashMap<i64, Vec<String>> = HashMap::new();
            for row in query.query_map([external_files::DEFERRED_FINGERPRINT_BYTES as i64], |row| Ok((row.get(0)?, row.get(1)?)))? {
                let (size, path) = row?;
                by_size.entry(size).or_default().push(path);
            }
            (roots, by_size)
        };
        let offline_roots = roots.iter().map(Path::new)
            .filter(|root| !connection_root_readable(root))
            .map(registered_path_spelling)
            .collect();
        Ok(Self { offline_roots, by_size })
    }

    fn under_offline_roots(&self, path: &Path) -> bool {
        let path = registered_path_spelling(path);
        self.offline_roots.iter().any(|root| path.starts_with(root))
    }
}

pub(crate) enum ScanChange<'a> {
    Tick,
    EnteringFolder(&'a str),
    Root,
    Folder(&'a str),
    Folders(&'a HashSet<String>),
    RetryFolder(&'a str),
}

#[derive(Clone, Copy)]
pub(crate) enum ScanTarget<'a> {
    Root { priority: Option<&'a str> },
    Folder(&'a str),
}

impl ScanChange<'_> {
    fn from_folder(folder: &str, changed: bool) -> ScanChange<'_> {
        if changed { ScanChange::Folder(folder) } else { ScanChange::Tick }
    }

    fn changed(&self) -> bool {
        match self {
            Self::Tick | Self::EnteringFolder(_) | Self::RetryFolder(_) => false,
            Self::Folders(ids) => !ids.is_empty(),
            _ => true,
        }
    }
}
fn reference(path: &Path) -> bool {
    path.extension()
        .is_some_and(|v| v.eq_ignore_ascii_case("bowerbird"))
}
fn stamp(path: &Path) -> AppResult<(i64, String)> {
    let value = fs::metadata(path)?;
    Ok((value.len() as i64, format!("{:?}", value.modified()?)))
}
pub(crate) fn generated_connection_paths(paths: &LibraryPaths) -> Vec<PathBuf> {
    let root = fs::canonicalize(&paths.root).unwrap_or_else(|_| paths.root.clone());
    let thumbnails =
        fs::canonicalize(&paths.thumbnails).unwrap_or_else(|_| paths.thumbnails.clone());
    let db = fs::canonicalize(&paths.db).unwrap_or_else(|_| root.join("library.db"));
    let mut ignored = vec![
        thumbnails,
        root.join("external-previews"),
        root.join("audio-waveforms"),
        root.join("folder-classification-previews"),
        db.clone(),
    ];
    for suffix in ["-wal", "-shm", "-journal"] {
        ignored.push(PathBuf::from(format!("{}{suffix}", db.to_string_lossy())));
    }
    ignored
}

#[derive(Default, Deserialize)]
pub struct ConnectionFilter {
    pub generated: Option<bool>,
    pub color: Option<String>,
    pub query: Option<String>,
    #[serde(default)]
    pub grouped: bool,
    #[serde(rename = "firstAssetId")]
    pub first_asset_id: Option<String>,
}
impl ConnectionFilter {
    fn gallery(&self, condition: &str, provenance: &str) -> String {
        let display_group = generation_display_group("'entry:'||e.id");
        let eligible = gallery_eligible();
        let group = if self.grouped { format!("CASE WHEN {eligible} THEN {display_group} ELSE 'entry:'||e.id END") } else { "'entry:'||e.id".into() };
        let rank = if self.grouped { "ROW_NUMBER() OVER (PARTITION BY folder_id,group_key ORDER BY created_at DESC,asset_id DESC,id DESC)" } else { "1" };
        format!("{provenance}, entry_gallery AS (SELECT e.id,e.folder_id,e.name,a.created_at,a.id AS asset_id,{group} AS group_key
          FROM connected_entries e JOIN assets a ON a.id=e.asset_id WHERE {condition}),
          ranked_entries AS (SELECT *,{rank} AS rank FROM entry_gallery)")
    }
    fn sql(&self, project: Option<&str>, media: Option<&str>) -> AppResult<(String, Vec<Value>)> {
        CatalogFilter { kind: "connections".into(), project_id: project.map(str::to_owned),
            media: media.unwrap_or("all").into(), generated: self.generated, color: self.color.clone(),
            query: self.query.clone(), ..Default::default() }.sql_with_entry_name(true)
    }
}

#[derive(Clone, Serialize)]
pub struct FolderConnection {
    pub id: String,
    pub parent_id: Option<String>,
    pub root_id: String,
    pub name: String,
    pub path: String,
    pub available: bool,
    pub count: i64,
    pub scanning: bool,
    pub error: Option<String>,
}
#[derive(Clone, Serialize)]
pub struct ConnectionEntry {
    pub id: String,
    pub folder_id: String,
    pub asset_id: String,
    pub name: String,
    pub path: String,
    pub is_reference: bool,
    pub available: bool,
    #[serde(default)]
    pub has_analysis: bool,
    pub asset: Asset,
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub group: Vec<ConnectionEntry>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AssetOriginal {
    pub asset_id: String,
    pub name: String,
    pub path: String,
    pub fingerprint: String,
    #[serde(default)]
    pub missing: bool,
}
#[derive(Serialize)]
#[serde(untagged)]
pub enum OriginalPreview {
    Ready(AssetOriginal),
    Unavailable { asset_id: String, error: String },
}
#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct MaterialReference {
    version: u32,
    kind: String,
    asset_id: String,
    target_relative: Option<String>,
    target_path: String,
    sha256: String,
}

fn relative(from: &Path, target: &Path) -> Option<String> {
    let left: Vec<_> = from.components().collect();
    let right: Vec<_> = target.components().collect();
    let common = left.iter().zip(&right).take_while(|(a, b)| a == b).count();
    if common == 0 {
        return None;
    }
    let mut result = PathBuf::new();
    for _ in common..left.len() {
        result.push("..");
    }
    for part in &right[common..] {
        result.push(part.as_os_str());
    }
    Some(string(&result).replace('\\', "/"))
}
fn load_reference(path: &Path) -> AppResult<MaterialReference> {
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(65537).read_to_end(&mut bytes)?;
    if bytes.len() > 65536 {
        return Err(invalid("分身文件过大，未读取"));
    }
    let value: MaterialReference = serde_json::from_slice(&bytes)?;
    if value.version != 1
        || value.kind != "bowerbird-reference"
        || value.asset_id.is_empty()
        || value.asset_id.len() > 128
        || !value
            .asset_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        || value.sha256.len() != 64
        || !value.sha256.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(invalid("分身文件格式无效"));
    }
    Ok(value)
}
impl MaterialReference {
    fn matches_original(&self, asset_id: &str, folder: &Path, original: &Path, hashes: [Option<&str>; 3]) -> bool {
        self.asset_id == asset_id && registered_path_spelling(Path::new(&self.target_path)) == original
            && hashes.iter().any(Option::is_some) && hashes.into_iter().flatten().all(|hash| hash == self.sha256)
            && self.target_relative.as_ref().is_none_or(|path| Some(path) == relative(folder, original).as_ref())
    }
}
fn material_reference(path: &Path, asset: &Asset) -> AppResult<MaterialReference> {
    let target = Path::new(
        asset
            .store_path
            .as_deref()
            .ok_or_else(|| invalid("原文件不可用"))?,
    );
    if !target.is_file() || reference(target) {
        return Err(invalid("原文件不可用，无法创建分身"));
    }
    Ok(MaterialReference {
        version: 1,
        kind: "bowerbird-reference".into(),
        asset_id: asset.id.clone(),
        target_relative: relative(path.parent().unwrap(), target),
        target_path: string(target),
        sha256: external_files::fingerprint(target)?,
    })
}

fn write_reference(path: &Path, asset: &Asset) -> AppResult<()> {
    super::file_workspace::write_json(path, &material_reference(path, asset)?)
}

fn rewrite_reference_location(path: &Path, asset: &Asset) -> AppResult<()> {
    let Some(target) = asset.store_path.as_deref().map(Path::new) else { return Ok(()); };
    if !registered_file(path) || !registered_file(target) {
        return Ok(());
    }
    let mut value = load_reference(path)?;
    if value.asset_id == asset.id {
        let target_relative = relative(path.parent().unwrap(), target);
        if value.target_path != string(target) || value.target_relative != target_relative {
            // Retain the reference's verified hash until the scan checks the original.
            value.target_path = string(target);
            value.target_relative = target_relative;
            super::file_workspace::write_json(path, &value)?;
        }
    }
    Ok(())
}

fn registered_file(path: &Path) -> bool {
    fs::canonicalize(path).is_ok_and(|canonical| canonical == registered_path_spelling(path))
        && path.is_file()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RelocateCheck {
    SameVolumePath,
    General,
    RequireFingerprint,
}

#[derive(PartialEq, Eq)]
enum RelocateIdentity {
    Empty,
    Verified,
    Missing,
    Mismatch,
}

enum RootOverlap {
    Same,
    Nested,
}

fn relocation_overlap(
    conn: &rusqlite::Connection, id: &str, destination: &Path,
) -> AppResult<Option<RootOverlap>> {
    let mut stmt = conn.prepare("SELECT path FROM connected_roots WHERE id<>?1")?;
    let mut overlap = None;
    for path in stmt.query_map([id], |row| row.get::<_, String>(0))? {
        let other = registered_path_spelling(Path::new(&path?));
        if other == destination {
            return Ok(Some(RootOverlap::Same));
        }
        if other.starts_with(destination) || destination.starts_with(&other) {
            overlap = Some(RootOverlap::Nested);
        }
    }
    Ok(overlap)
}

fn check_relocation_overlap(
    conn: &rusqlite::Connection, id: &str, destination: &Path,
) -> AppResult<()> {
    match relocation_overlap(conn, id, destination)? {
        Some(RootOverlap::Same) => Err(invalid("该文件夹已作为另一个连接存在，请先断开重复连接后再重新定位")),
        Some(RootOverlap::Nested) => Err(invalid("所选目录与现有连接目录存在包含关系，请选择正确目录或先断开冲突连接")),
        None => Ok(()),
    }
}

fn root_still_at(conn: &rusqlite::Connection, id: &str, path: &Path) -> AppResult<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM connected_roots WHERE id=?1 AND path=?2)",
        params![id, string(path)], |row| row.get(0),
    )?)
}

pub(crate) struct ConnectDirectoryResult {
    pub id: String,
    pub root_id: String,
    pub recovered: bool,
}

impl Database {
    /// Publish the cheap root observation without waiting for a full media walk.
    /// A concurrent explicit relocate/disconnect invalidates an old observation.
    pub(crate) fn set_connection_root_available(
        &self, id: &str, path: &Path, online: bool,
    ) -> AppResult<bool> {
        Ok(self.conn.lock().unwrap().execute(
            "UPDATE connected_roots SET available=?3, error=NULL WHERE id=?1 AND path=?2 AND available<>?3",
            params![id, string(path), online],
        )? != 0)
    }

    pub(crate) fn original_under_offline_connection(&self, original: &Path) -> AppResult<bool> {
        let roots = {
            let conn = self.conn.lock().unwrap();
            let mut query = conn.prepare("SELECT path FROM connected_roots")?;
            let roots = query.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            roots
        };
        let original = registered_path_spelling(original);
        Ok(roots.iter().map(Path::new).any(|root| {
            original.starts_with(registered_path_spelling(root)) && !connection_root_readable(root)
        }))
    }

    pub fn connected_root_ids(&self) -> AppResult<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id FROM connected_roots ORDER BY rowid")?;
        let rows = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
    pub fn connect_directory(&self, path: &Path, project: Option<&str>) -> AppResult<String> {
        Ok(self.connect_directory_with_recovery(path, project)?.id)
    }

    pub(crate) fn connect_directory_with_recovery(
        &self, path: &Path, project: Option<&str>,
    ) -> AppResult<ConnectDirectoryResult> {
        let path = directory(path)?;
        let volume = volume_identity::inspect_path(&path);
        self.connect_directory_at(&path, project, volume.as_ref())
    }

    fn connect_directory_at(
        &self, path: &Path, project: Option<&str>, volume: Option<&VolumeIdentity>,
    ) -> AppResult<ConnectDirectoryResult> {
        let already_connected: bool = self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM connected_folders WHERE path=?1)", [string(path)],
            |row| row.get(0),
        )?;
        let offline_match = if already_connected { None } else { self.find_offline_connection(path, volume)? };
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        if let Some(project) = project {
            if !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)",
                [project],
                |r| r.get::<_, bool>(0),
            )? {
                return Err(invalid("项目已不存在"));
            }
        }
        let existing: Option<(String, String, String, bool, bool)> = tx
            .query_row(
                "SELECT f.id,r.id,r.path,f.available AND r.available,r.volume_id IS NULL
                 FROM connected_folders f JOIN connected_roots r ON r.id=f.root_id WHERE f.path=?1",
                [string(path)],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
        if let Some((id, root_id, root_path, online, needs_volume)) = existing {
            if !online {
                tx.execute("UPDATE connected_roots SET available=1,error=NULL WHERE id=?1", [&root_id])?;
                tx.execute("UPDATE connected_folders SET available=1 WHERE root_id=?1", [&root_id])?;
                tx.execute("UPDATE connected_entries SET available=1 WHERE folder_id IN
                    (SELECT id FROM connected_folders WHERE root_id=?1)", [&root_id])?;
            }
            if needs_volume {
                let root_path = Path::new(&root_path);
                let root_volume = (id != root_id).then(|| volume_identity::inspect_path(root_path)).flatten();
                if let Some(volume) = if id == root_id { volume } else { root_volume.as_ref() } {
                    Self::backfill_root_volume_in(&tx, &root_id, root_path, volume)?;
                }
            }
            Self::connect_project_in(&tx, &id, project)?;
            tx.commit()?;
            return Ok(ConnectDirectoryResult { id, root_id, recovered: !online });
        }
        if let Some((id, old_path)) = offline_match {
            let unchanged: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM connected_roots WHERE id=?1 AND path=?2 AND available=0)",
                params![id, old_path], |row| row.get(0),
            )?;
            if unchanged {
                check_relocation_overlap(&tx, &id, path)?;
                let assets = Self::repoint_tree(&tx, &id, Path::new(&old_path), path, None, volume)?;
                Self::connect_project_in(&tx, &id, project)?;
                tx.commit()?;
                drop(conn);
                self.rewrite_relocated_references(&assets);
                return Ok(ConnectDirectoryResult { root_id: id.clone(), id, recovered: true });
            }
        }
        {
            let mut stmt = tx.prepare("SELECT path FROM connected_roots")?;
            for other in stmt.query_map([], |r| r.get::<_, String>(0))? {
                let other = other?;
                if Path::new(&other).starts_with(path) {
                    return Err(invalid("此目录包含已经连接的目录，请先断开已有连接"));
                }
                if path.starts_with(&other) {
                    return Err(invalid("此目录已在连接范围内，请刷新后从文件夹中选择"));
                }
            }
        }
        let id = id();
        tx.execute(
            "INSERT INTO connected_roots(id,path,project_id,volume_id,volume_relative_path) VALUES(?1,?2,?3,?4,?5)",
            params![id, string(path), project, volume.map(|v| &v.volume_id), volume.map(|v| &v.relative_path)],
        )?;
        tx.execute(
            "INSERT INTO connected_folders(id,root_id,path,name) VALUES(?1,?1,?2,?3)",
            params![id, string(path), name(path)],
        )?;
        Self::connect_project_in(&tx, &id, project)?;
        tx.commit()?;
        Ok(ConnectDirectoryResult { root_id: id.clone(), id, recovered: false })
    }

    fn find_offline_connection(
        &self, destination: &Path, volume: Option<&VolumeIdentity>,
    ) -> AppResult<Option<(String, String)>> {
        let roots = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn.prepare(
                "SELECT id,path,volume_id FROM connected_roots
                 WHERE available=0 AND (volume_id IS NULL OR volume_relative_path=?1)",
            )?;
            let rows = stmt.query_map([volume.map(|v| &v.relative_path)], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?))
            })?.collect::<Result<Vec<_>, _>>()?;
            rows
        };
        for legacy in [false, true] {
            let mut matched = None;
            for (id, path, stored) in &roots {
                let mode = match stored {
                    Some(stored) if !legacy && volume.is_some_and(|v| {
                        volume_identity::exact_volume_match(stored, &v.volume_id)
                    }) => RelocateCheck::SameVolumePath,
                    Some(stored) if !legacy && volume.is_some_and(|v| v.volume_id == *stored) => RelocateCheck::General,
                    None if legacy && Path::new(path).file_name() == destination.file_name() => RelocateCheck::RequireFingerprint,
                    _ => continue,
                };
                let identity = self.verify_relocate_identity(id, Path::new(path), destination, mode)?;
                if identity == RelocateIdentity::Verified
                    || (mode == RelocateCheck::SameVolumePath && identity == RelocateIdentity::Empty)
                {
                    if matched.is_some() {
                        return Ok(None);
                    }
                    matched = Some((id.clone(), path.clone()));
                }
            }
            if matched.is_some() {
                return Ok(matched);
            }
        }
        Ok(None)
    }

    fn backfill_root_volume_in(
        conn: &rusqlite::Connection, id: &str, path: &Path, volume: &VolumeIdentity,
    ) -> AppResult<()> {
        conn.execute(
            "UPDATE connected_roots SET volume_id=?3,volume_relative_path=?4
             WHERE id=?1 AND path=?2 AND volume_id IS NULL",
            params![id, string(path), volume.volume_id, volume.relative_path],
        )?;
        Ok(())
    }

    pub(crate) fn backfill_root_volume(&self, id: &str, path: &Path) -> AppResult<()> {
        if let Some(volume) = volume_identity::inspect_path(path) {
            Self::backfill_root_volume_in(&self.conn.lock().unwrap(), id, path, &volume)?;
        }
        Ok(())
    }
    fn connect_project_in(tx: &rusqlite::Transaction<'_>, folder: &str, project: Option<&str>) -> AppResult<()> {
        let Some(project) = project else {
            return Ok(());
        };
        tx.execute(
            "INSERT OR IGNORE INTO connected_folder_projects(folder_id,project_id) VALUES(?1,?2)",
            params![folder, project],
        )?;
        tx.execute("WITH RECURSIVE tree(id) AS (SELECT ?1 UNION ALL SELECT f.id FROM connected_folders f JOIN tree t ON f.parent_id=t.id) INSERT OR IGNORE INTO project_assets(project_id,asset_id,created_at) SELECT ?2,e.asset_id,strftime('%s','now') FROM connected_entries e JOIN tree t ON t.id=e.folder_id",params![folder,project])?;
        Ok(())
    }
    pub(crate) fn connect_entry_projects(&self, folder: &str, asset: &str) -> AppResult<()> {
        Self::connect_entry_projects_in(&self.conn.lock().unwrap(), folder, asset)
    }
    fn connect_entry_projects_in(conn: &rusqlite::Connection, folder: &str, asset: &str) -> AppResult<()> {
        conn.execute("WITH RECURSIVE parents(id,parent_id) AS (SELECT id,parent_id FROM connected_folders WHERE id=?1 UNION ALL SELECT f.id,f.parent_id FROM connected_folders f JOIN parents p ON f.id=p.parent_id) INSERT OR IGNORE INTO project_assets(project_id,asset_id,created_at) SELECT p.project_id,?2,strftime('%s','now') FROM connected_folder_projects p JOIN parents f ON f.id=p.folder_id",params![folder,asset])?;
        Ok(())
    }
    pub fn connected_folder(&self, id: &str) -> AppResult<FolderConnection> {
        let (condition, _) = ConnectionFilter::default().sql(None, None)?;
        let waiting = std::time::Instant::now();
        let conn = self.browser_connection();
        let lock_wait_us = waiting.elapsed().as_micros() as u64;
        let started = std::time::Instant::now();
        let mut stmt = conn.prepare_cached(&format!("SELECT f.id,f.parent_id,f.root_id,f.name,f.path,
          f.available AND r.available,r.scanning,r.error,
          (SELECT COUNT(*) FROM connected_entries e JOIN assets a ON a.id=e.asset_id WHERE e.folder_id=f.id AND {condition})
          FROM connected_folders f JOIN connected_roots r ON r.id=f.root_id WHERE f.id=?1"))?;
        let value = stmt.query_row([id], |r| Ok(FolderConnection {
            id: r.get(0)?, parent_id: r.get(1)?, root_id: r.get(2)?, name: r.get(3)?, path: r.get(4)?,
            available: r.get(5)?, scanning: r.get(6)?, error: r.get(7)?, count: r.get(8)?,
        })).optional()?;
        tracing::debug!(target: "library::read", operation = "folder", lock_wait_us, sql_us = started.elapsed().as_micros() as u64);
        value.ok_or_else(|| invalid("文件夹已不存在，请刷新后重试"))
    }
    pub fn connection_folders(
        &self,
        project: Option<&str>,
        media_filter: Option<&str>,
    ) -> AppResult<Vec<FolderConnection>> {
        self.connection_folders_filtered(project, media_filter, &ConnectionFilter::default())
    }
    pub fn connection_folders_filtered(
        &self, project: Option<&str>, media_filter: Option<&str>, filter: &ConnectionFilter,
    ) -> AppResult<Vec<FolderConnection>> {
        let (condition, values) = filter.sql(project, media_filter)?;
        let waiting = std::time::Instant::now();
        let conn = self.browser_connection();
        let lock_wait_us = waiting.elapsed().as_micros() as u64;
        let started = std::time::Instant::now();
        with_gallery_cache(&conn, filter.grouped || filter.generated.is_some(), |conn, provenance| {
            let gallery = filter.gallery(&condition, provenance);
            let mut stmt = conn.prepare_cached(&format!("WITH {gallery}, folder_counts AS (
              SELECT folder_id,COUNT(DISTINCT group_key) AS count FROM entry_gallery GROUP BY folder_id)
              SELECT f.id,f.parent_id,f.root_id,f.name,f.path,f.available AND r.available,r.scanning,r.error,
              COALESCE(c.count,0)
              FROM connected_folders f JOIN connected_roots r ON r.id=f.root_id
              LEFT JOIN folder_counts c ON c.folder_id=f.id ORDER BY r.rowid,lower(f.name),f.id"))?;
            let values = stmt
                .query_map(params_from_iter(values), |r| {
                    Ok(FolderConnection {
                        id: r.get(0)?,
                        parent_id: r.get(1)?,
                        root_id: r.get(2)?,
                        name: r.get(3)?,
                        path: r.get(4)?,
                        available: r.get(5)?,
                        scanning: r.get(6)?,
                        error: r.get(7)?,
                        count: r.get(8)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            tracing::debug!(target: "library::read", operation = "folder_counts", lock_wait_us, sql_us = started.elapsed().as_micros() as u64, rows = values.len());
            Ok(values)
        })
    }
    pub fn connection_entry_ids(
        &self,
        folder: Option<&str>,
        project: Option<&str>,
        media_filter: Option<&str>,
        offset: i64,
        limit: i64,
    ) -> AppResult<Vec<String>> {
        self.connection_entry_ids_filtered(folder, project, media_filter, offset, limit, &ConnectionFilter::default())
    }
    pub fn connection_entry_ids_filtered(
        &self, folder: Option<&str>, project: Option<&str>, media_filter: Option<&str>,
        offset: i64, limit: i64, filter: &ConnectionFilter,
    ) -> AppResult<Vec<String>> {
        self.connection_entry_ids_in_scope(folder, project, media_filter, offset, limit, filter, false)
    }

    pub fn connection_entry_ids_in_scope(
        &self, folder: Option<&str>, project: Option<&str>, media_filter: Option<&str>,
        offset: i64, limit: i64, filter: &ConnectionFilter, subtree: bool,
    ) -> AppResult<Vec<String>> {
        let (mut condition, mut values) = filter.sql(project, media_filter)?;
        if let Some(folder) = folder {
            if subtree {
                condition.push_str(" AND e.folder_id IN (WITH RECURSIVE descendants(id) AS (SELECT id FROM connected_folders WHERE id=? UNION SELECT f.id FROM connected_folders f JOIN descendants d ON f.parent_id=d.id) SELECT id FROM descendants)");
            } else {
                condition.push_str(" AND e.folder_id=?");
            }
            values.push(Value::Text(folder.into()));
        }
        let first = if let Some(id) = &filter.first_asset_id {
            // Preserve the normal representative of grouped entries and every
            // entry's folder identity. The matching group only moves visually.
            values.push(Value::Text(id.clone()));
            "(e.folder_id,e.group_key) IN (SELECT f.folder_id,f.group_key FROM entry_gallery f WHERE f.asset_id=?) DESC, "
        } else { "" };
        values.push(Value::Integer(limit.clamp(1, 2000)));
        values.push(Value::Integer(offset.max(0)));
        let waiting = std::time::Instant::now();
        let conn = self.browser_connection();
        let lock_wait_us = waiting.elapsed().as_micros() as u64;
        let started = std::time::Instant::now();
        with_gallery_cache(&conn, filter.grouped || filter.generated.is_some(), |conn, provenance| {
            let gallery = filter.gallery(&condition, provenance);
            let mut stmt = conn.prepare_cached(&format!("WITH {gallery}
              SELECT e.id FROM ranked_entries e
              WHERE e.rank=1
              ORDER BY {first}lower(e.name),e.id LIMIT ? OFFSET ?"))?;
            let values = stmt.query_map(params_from_iter(values), |r| r.get(0))?.collect::<Result<Vec<_>, _>>()?;
            tracing::debug!(target: "library::read", operation = "folder_page_ids", lock_wait_us, sql_us = started.elapsed().as_micros() as u64, rows = values.len(), offset);
            Ok(values)
        })
    }
    pub fn connection_entry_groups(&self, entries: &mut [ConnectionEntry], project: Option<&str>, media: Option<&str>, filter: &ConnectionFilter) -> AppResult<()> {
        if !filter.grouped || entries.is_empty() { return Ok(()); }
        let (mut condition, mut values) = filter.sql(project, media)?;
        let folders: std::collections::BTreeSet<_> = entries.iter().map(|entry| entry.folder_id.as_str()).collect();
        condition.push_str(&format!(" AND e.folder_id IN ({})", vec!["?"; folders.len()].join(",")));
        values.extend(folders.into_iter().map(|id| Value::Text(id.into())));
        values.extend(entries.iter().map(|entry| Value::Text(entry.id.clone())));
        let placeholders = vec!["?"; entries.len()].join(",");
        let rows = {
            let waiting = std::time::Instant::now();
            let conn = self.browser_connection();
            let lock_wait_us = waiting.elapsed().as_micros() as u64;
            let started = std::time::Instant::now();
            with_gallery_cache(&conn, true, |conn, provenance| {
                // Probe only page entry IDs. Use the same eligibility expression as
                // the gallery, including legacy workflow/chat provenance and manual merges.
                let eligible = gallery_eligible();
                let mut probe = conn.prepare_cached(&format!("WITH {provenance}
                  SELECT EXISTS(SELECT 1 FROM connected_entries e JOIN assets a ON a.id=e.asset_id
                  WHERE e.id IN ({placeholders}) AND {eligible})"))?;
                let has_groups: bool = probe.query_row(
                    params_from_iter(entries.iter().map(|entry| &entry.id)),
                    |row| row.get(0),
                )?;
                if !has_groups {
                    return Ok(Vec::new());
                }
                let gallery = filter.gallery(&condition, provenance);
                // Both sides need the derived provenance key. Without this boundary
                // SQLite can expand the self-join and recalculate it for every pair
                // of a visible head and a file in a large current directory.
                let mut stmt = conn.prepare_cached(&format!("WITH {gallery}, group_entries AS MATERIALIZED (SELECT * FROM entry_gallery)
                  SELECT h.id,m.id FROM group_entries h JOIN group_entries m ON m.folder_id=h.folder_id AND m.group_key=h.group_key
                  WHERE h.id IN ({placeholders}) ORDER BY m.created_at,m.asset_id,m.id"))?;
                let rows = stmt.query_map(params_from_iter(values), |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
                tracing::debug!(target: "library::read", operation = "folder_group_ids", lock_wait_us, sql_us = started.elapsed().as_micros() as u64, rows = rows.len());
                Ok(rows)
            })?
        };
        let mut members = std::collections::HashMap::<String, Vec<String>>::new();
        for (head, member) in rows { members.entry(head).or_default().push(member); }
        let ids: std::collections::BTreeSet<_> = members.values().filter(|ids| ids.len() > 1).flatten().cloned().collect();
        let ids: Vec<_> = ids.into_iter().collect();
        let mut resolved = std::collections::HashMap::new();
        for chunk in ids.chunks(2000) {
            for entry in self.visible_connection_entries(chunk)? { resolved.insert(entry.id.clone(), entry); }
        }
        for entry in entries {
            if let Some(ids) = members.get(&entry.id).filter(|ids| ids.len() > 1) {
                entry.group.extend(ids.iter().filter_map(|id| resolved.get(id)).cloned());
            }
        }
        Ok(())
    }
    #[cfg(test)]
    fn every_entry_id(&self, folder: Option<&str>) -> AppResult<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id FROM connected_entries WHERE ?1 IS NULL OR folder_id=?1 ORDER BY lower(name),id")?;
        let ids = stmt.query_map([folder], |row| row.get(0))?.collect::<Result<Vec<_>,_>>()?;
        Ok(ids)
    }
    pub fn resolve_connection_entries(&self, ids: &[String]) -> AppResult<Vec<ConnectionEntry>> {
        Ok(Self::verify_entry_originals(self.read_connection_entries(ids)?))
    }
    pub fn resolve_visible_connection_entries(&self, ids: &[String]) -> AppResult<Vec<ConnectionEntry>> {
        Ok(Self::verify_entry_originals(self.visible_connection_entries(ids)?))
    }
    fn verify_entry_originals(mut entries: Vec<ConnectionEntry>) -> Vec<ConnectionEntry> {
        let started = std::time::Instant::now();
        for entry in &mut entries {
            entry.available = entry.available && entry.asset.store_path.as_deref().is_some_and(|path| Path::new(path).is_file());
        }
        tracing::debug!(target: "library::read", operation = "verify_entry_originals", elapsed_us = started.elapsed().as_micros() as u64, rows = entries.len());
        entries
    }
    /// Browsing uses the watcher's indexed availability. Explicit file operations
    /// continue through resolve_connection_entries and verify the original paths.
    pub fn read_connection_entries(&self, ids: &[String]) -> AppResult<Vec<ConnectionEntry>> {
        self.matching_connection_entries(ids, "1")
    }
    pub fn visible_connection_entries(&self, ids: &[String]) -> AppResult<Vec<ConnectionEntry>> {
        self.matching_connection_entries(ids, super::material_catalog::CONNECTION_ENTRY_VISIBLE)
    }
    fn matching_connection_entries(&self, ids: &[String], visibility: &str) -> AppResult<Vec<ConnectionEntry>> {
        if ids.len() > 2000 {
            return Err(invalid("一次最多操作 2000 项，请分批操作"));
        }
        if ids.is_empty() { return Ok(Vec::new()); }
        // Ordinals preserve caller order, including duplicate entry IDs and
        // distinct reference entries pointing at the same Asset.
        let requested = (0..ids.len()).map(|i| format!("(?,{i})")).collect::<Vec<_>>().join(",");
        let waiting = std::time::Instant::now();
        let conn = self.browser_connection();
        let lock_wait_us = waiting.elapsed().as_micros() as u64;
        let started = std::time::Instant::now();
        let has_analysis = super::library::asset_has_analysis_sql();
        let mut stmt = conn.prepare_cached(&format!("WITH requested(id,ordinal) AS (VALUES {requested})
          SELECT a.*,e.id AS entry_id,e.folder_id AS entry_folder_id,e.name AS entry_name,e.path AS entry_path,
          e.is_reference AS entry_reference,e.available AND f.available AND r.available AS entry_available,
          {has_analysis} AS entry_has_analysis,
          CASE WHEN a.size>33554432 AND a.connected_scan_key IS NOT NULL AND NOT e.is_reference
            THEN 'preview:'||a.connected_scan_key ELSE COALESCE(NULLIF(x.fingerprint,''),c.sha256,e.mtime||':'||e.size) END AS entry_version
          FROM requested q JOIN connected_entries e ON e.id=q.id JOIN assets a ON a.id=e.asset_id
          JOIN connected_folders f ON f.id=e.folder_id JOIN connected_roots r ON r.id=f.root_id
          LEFT JOIN external_assets x ON x.asset_id=a.id LEFT JOIN creative_file_fingerprints c ON c.asset_id=a.id
          WHERE {visibility} ORDER BY q.ordinal"))?;
        let rows = stmt.query_map(params_from_iter(ids), |r| {
            let asset = super::library::asset_from_row(r)?;
            Ok(ConnectionEntry { id: r.get("entry_id")?, folder_id: r.get("entry_folder_id")?, asset_id: asset.id.clone(),
                name: r.get("entry_name")?, path: r.get("entry_path")?, is_reference: r.get("entry_reference")?,
                available: r.get("entry_available")?, has_analysis: r.get("entry_has_analysis")?,
                version: r.get("entry_version")?, asset, group: Vec::new() })
        })?.collect::<Result<Vec<_>, _>>()?;
        tracing::debug!(target: "library::read", operation = "folder_page_assets", lock_wait_us, sql_us = started.elapsed().as_micros() as u64, rows = rows.len());
        Ok(rows)
    }
    pub(crate) fn writable_connection(&self, id: &str) -> AppResult<FolderConnection> {
        let folder = self.connected_folder(id)?;
        Self::validate_writable_folder(Path::new(&folder.path), folder.available)?;
        Ok(folder)
    }
    // Mutations only need an authenticated directory path. The browsing lookup also counts
    // every item in the destination, which would repeat for every file in a batch.
    fn writable_folder_path(&self, id: &str) -> AppResult<PathBuf> {
        let (path, available): (String, bool) = self.conn.lock().unwrap().query_row(
            "SELECT f.path,f.available AND r.available FROM connected_folders f JOIN connected_roots r ON r.id=f.root_id WHERE f.id=?1",
            [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?.ok_or_else(|| invalid("文件夹已不存在，请刷新后重试"))?;
        let path = PathBuf::from(path);
        Self::validate_writable_folder(&path, available)?;
        Ok(path)
    }
    fn validate_writable_folder(path: &Path, available: bool) -> AppResult<()> {
        if !available || !path.is_dir() {
            return Err(invalid("文件夹暂不可用，请重新连接后重试"));
        }
        if fs::symlink_metadata(path)?.file_type().is_symlink() || fs::canonicalize(path)? != path {
            return Err(invalid("目录已变为链接，请重新定位后重试"));
        }
        Ok(())
    }
    fn register_connected_asset(
        &self, paths: &LibraryPaths, path: &Path, preferred_id: Option<&str>,
        relocation: Option<(&ScanRelocationContext, i64)>,
    ) -> AppResult<Asset> {
        // Recover a uniquely identifiable original moved outside the app. Never merge two live originals.
        let prepared = Self::prepare_connected_file(path)?;
        if let Some((context, size)) = relocation {
            let candidates: Vec<(String, String)> = {
                let conn = self.conn.lock().unwrap();
                let mut query = conn.prepare_cached(
                    "SELECT a.id,a.store_path FROM assets a JOIN external_assets e ON e.asset_id=a.id
                     WHERE e.fingerprint=?1 AND a.size=?2 AND a.store_path IS NOT NULL
                       AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)
                       AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id)
                       AND NOT EXISTS(SELECT 1 FROM connected_entries c WHERE c.asset_id=a.id AND c.is_reference=0 AND c.available=1)",
                )?;
                let rows = query.query_map(params![prepared.hash,size], |row| Ok((row.get(0)?, row.get(1)?)))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            let mut missing = candidates.iter().filter(|(_, path)| !Path::new(path).exists());
            if let Some((asset, old)) = missing.next() {
                let old = Path::new(old);
                if missing.next().is_none() && !context.under_offline_roots(old) && !self.scan_path_is_registered(path)? {
                    self.repoint_asset(asset, old, path)?;
                }
            }
        }
        self.index_prepared_connected_file(paths, path, preferred_id, prepared)
    }

    fn scan_path_is_registered(&self, path: &Path) -> AppResult<bool> {
        let names = external_files::connection_path_spellings(path, path);
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM assets WHERE store_path IN (?1,?2,?3)
                UNION ALL SELECT 1 FROM external_asset_paths WHERE path IN (?1,?2,?3))",
            names.each_ref(), |row| row.get(0),
        )?)
    }

    fn scan_path_has_removed_original(&self, path: &Path) -> AppResult<bool> {
        let names = external_files::connection_path_spellings(path, path);
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM assets a WHERE a.store_path IN (?1,?2,?3)
                AND EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id
                    UNION ALL SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id))",
            names.each_ref(), |row| row.get(0),
        )?)
    }

    fn scan_relocation_candidate(&self, path: &Path, size: i64, context: &mut Option<ScanRelocationContext>) -> AppResult<bool> {
        if size > external_files::DEFERRED_FINGERPRINT_BYTES as i64 {
            return Ok(false);
        }
        let context = match context {
            Some(context) => context,
            None => context.insert(ScanRelocationContext::load(self)?),
        };
        let Some(paths) = context.by_size.get(&size) else { return Ok(false); };
        if self.scan_path_is_registered(path)? { return Ok(false); }
        Ok(paths.iter().map(Path::new).any(|path| !path.exists() && !context.under_offline_roots(path)))
    }

    fn indexed_scan_entries(&self, folder: &str) -> AppResult<HashMap<String, IndexedScanEntry>> {
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare_cached("SELECT e.path,e.id,e.asset_id,COALESCE(e.size,-1),COALESCE(e.mtime,''),e.available,
            EXISTS(SELECT 1 FROM removed_missing_asset_originals m WHERE m.asset_id=e.asset_id UNION ALL SELECT 1 FROM trashed_asset_originals t WHERE t.asset_id=e.asset_id),
            (SELECT j.generation FROM semantic_jobs j JOIN semantic_index_state s ON s.model_key=j.model_key WHERE j.asset_id=e.asset_id AND j.verify_registered=1 AND s.run_state<>'off'),
            a.connected_scan_key,CASE WHEN e.is_reference THEN a.store_path END
            FROM connected_entries e JOIN assets a ON a.id=e.asset_id WHERE e.folder_id=?1")?;
        let rows = query.query_map([folder], |row| Ok((row.get(0)?, IndexedScanEntry {
            id: row.get(1)?, asset_id: row.get(2)?, size: row.get(3)?, mtime: row.get(4)?, available: row.get(5)?,
            marked_missing: row.get(6)?, verification: row.get(7)?, scan_key: row.get(8)?, original_path: row.get(9)?,
        })))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    fn scan_asset_folders(conn: &rusqlite::Connection, assets: &HashSet<String>) -> AppResult<HashSet<String>> {
        if assets.is_empty() { return Ok(HashSet::new()); }
        let ids = serde_json::to_string(assets).map_err(|error| invalid(error.to_string()))?;
        let mut query = conn.prepare_cached("SELECT DISTINCT folder_id FROM connected_entries WHERE asset_id IN (SELECT value FROM json_each(?1))")?;
        let rows = query.query_map([ids], |row| row.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    fn commit_scan_files(&self, folder: &str, images: &Path, batch: &mut Vec<ScanFile>, errors: &mut Vec<String>, interrupted: bool, initial_scan: bool, yield_to_mutation: &mut impl FnMut() -> bool) -> AppResult<Option<HashSet<String>>> {
        if batch.is_empty() { return Ok(Some(HashSet::new())); }
        let Some(fingerprints) = prepare_scan_files(batch, initial_scan, yield_to_mutation) else {
            batch.clear();
            return Ok(None);
        };
        let ready: Vec<_> = batch.drain(..).zip(fingerprints).filter(|(entry, prepared)| {
            if !interrupted { return true; }
            // A foreground mutation may have moved a queued original during the walk.
            fs::symlink_metadata(&entry.source).is_ok_and(|metadata| metadata.is_file()
                && prepared.as_ref().map_or_else(|_| metadata.len() == entry.metadata.len()
                    && metadata.modified().ok() == entry.metadata.modified().ok(),
                    |prepared| external_files::preview_key(&entry.source, &metadata).is_ok_and(|version| version == prepared.version)))
        }).collect();
        let Some((first, _)) = ready.first() else { return Ok(Some(HashSet::new())); };
        if !first.source.parent().is_some_and(connection_root_readable) {
            return Err(invalid("目录位置已变化，请重新定位后刷新"));
        }
        let mut conn = self.conn.lock().unwrap();
        let mut tx = conn.transaction()?;
        let mut assets = HashSet::new();
        let mut unavailable = false;
        for (entry, prepared) in ready {
            let file = &entry.source;
            let result = (|| -> AppResult<String> {
                let prepared = prepared?;
                let savepoint = tx.savepoint()?;
                let asset = Self::index_connected_in(&savepoint, images, file, entry.previous.as_deref(), &prepared)?;
                let file_name = name(file);
                savepoint.execute("INSERT INTO connected_entries(id,folder_id,asset_id,path,name,is_reference,size,mtime) VALUES(?1,?2,?3,?4,?5,0,?6,?7)
                    ON CONFLICT(path) DO UPDATE SET asset_id=excluded.asset_id,available=1,size=excluded.size,mtime=excluded.mtime", params![id(),folder,asset,string(file),file_name,entry.size,entry.mtime])?;
                savepoint.execute("DELETE FROM disconnected_library_assets WHERE asset_id=?1", [&asset])?;
                if let (Some(previous), Some(generation)) = (&entry.previous, entry.verification) {
                    savepoint.execute("UPDATE semantic_jobs SET verify_registered=0 WHERE asset_id=?1 AND generation=?2 AND model_key=(SELECT model_key FROM semantic_index_state WHERE id=1)",params![previous,generation])?;
                }
                if entry.previous.as_deref() != Some(asset.as_str()) { Self::connect_entry_projects_in(&savepoint, folder, &asset)?; }
                savepoint.commit()?;
                Ok(asset)
            })();
            match result {
                Ok(asset) => { assets.insert(asset); }
                Err(error) => {
                    unavailable |= tx.execute("UPDATE connected_entries SET available=0 WHERE path=?1 AND available=1", [string(file)])? > 0;
                    errors.push(format!("{}：{}", name(file), error));
                }
            }
        }
        let mut folders = Self::scan_asset_folders(&tx, &assets)?;
        if unavailable { folders.insert(folder.to_owned()); }
        tx.commit()?;
        Ok(Some(folders))
    }
    fn resolve_reference(&self, paths: &LibraryPaths, path: &Path, value: &MaterialReference) -> AppResult<Option<Asset>> {
        if let Some(asset) = self.get_asset(&value.asset_id)? {
            let (cached, marked): (bool, bool) = self.conn.lock().unwrap().query_row(
                "SELECT EXISTS(SELECT 1 FROM connected_entries WHERE path=?1 AND asset_id=?2 AND is_reference=1),
                 EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=?2 UNION ALL SELECT 1 FROM trashed_asset_originals WHERE asset_id=?2)",
                params![string(path), value.asset_id], |row| Ok((row.get(0)?,row.get(1)?)))?;
            if marked {
                let original = asset.store_path.as_deref().ok_or_else(|| invalid("分身的原文件失联，请重新定位原文件目录"))?;
                let original = Path::new(original);
                match fs::symlink_metadata(original) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                    Ok(meta) if meta.file_type().is_symlink() => return Err(invalid("原文件已变为链接，请核对原件位置")),
                    Err(error) => return Err(error.into()),
                    Ok(_) => (),
                }
                let prepared = Self::prepare_connected_file(original)?;
                if prepared.path != registered_path_spelling(original) {
                    return Err(invalid("原文件路径已变化，请核对原件位置"));
                }
                if !value.matches_original(&asset.id, path.parent().unwrap(), &prepared.path, [Some(&prepared.hash), None, None]) {
                    return Err(invalid("分身与已有素材的校验信息不一致，未更改原素材"));
                }
                return self.index_prepared_connected_file(paths, original, Some(&asset.id), prepared).map(Some);
            }
            if cached {
                if let Some(original) = asset
                    .store_path
                    .as_deref()
                    .filter(|p| Path::new(p).is_file())
                {
                    let updated = self.index_connected_file(paths, Path::new(original), Some(&asset.id))?;
                    let hash = external_files::fingerprint(Path::new(original))?;
                    if hash != value.sha256 || value.target_path != original
                        || value.target_relative != relative(path.parent().unwrap(), Path::new(original)) {
                        // Also recover locator updates interrupted after a committed move.
                        // A read-only reference remains usable through its locally registered identity.
                        if let Err(error) = write_reference(path, &updated) {
                            tracing::debug!("reference fingerprint update: {error}");
                        }
                    }
                    return Ok(Some(updated));
                }
            }
            if asset.store_path.as_deref().is_some_and(|path| Path::new(path).is_file()) {
                self.complete_connected_fingerprint(&value.asset_id)?;
            }
            let expected:Option<String>=self.conn.lock().unwrap().query_row("SELECT COALESCE(NULLIF(e.fingerprint,''),f.sha256) FROM assets a LEFT JOIN external_assets e ON e.asset_id=a.id LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id WHERE a.id=?1",[&value.asset_id],|r|r.get(0))?;
            let expected = expected.or_else(|| {
                asset
                    .store_path
                    .as_deref()
                    .and_then(|p| external_files::fingerprint(Path::new(p)).ok())
            });
            if expected.as_deref() != Some(value.sha256.as_str()) {
                return Err(invalid("分身与已有素材的校验信息不一致，未更改原素材"));
            }
            if asset
                .store_path
                .as_deref()
                .is_some_and(|p| Path::new(p).is_file())
            {
                return Ok(Some(asset));
            }
        }
        let relative = value
            .target_relative
            .as_ref()
            .map(|p| path.parent().unwrap().join(p.replace('\\', "/")));
        let candidate = relative
            .filter(|p| p.is_file())
            .unwrap_or_else(|| PathBuf::from(&value.target_path));
        if !media(&candidate)
            || reference(&candidate)
            || external_files::fingerprint(&candidate)? != value.sha256
        {
            return Err(invalid("分身的原文件失联，请重新定位原文件目录"));
        }
        if self.get_asset(&value.asset_id)?.is_some() {
            let old = self
                .get_asset(&value.asset_id)?
                .unwrap()
                .store_path
                .unwrap_or_default();
            self.repoint_asset(
                &value.asset_id,
                Path::new(&old),
                &fs::canonicalize(candidate)?,
            )?;
            return self
                .get_asset(&value.asset_id)?
                .map(Some).ok_or_else(|| invalid("素材已不存在"));
        }
        let asset = self.index_connected_file(paths, &candidate, Some(&value.asset_id))?;
        self.conn.lock().unwrap().execute(
            "UPDATE external_assets SET library_member=1 WHERE asset_id=?1",
            [&asset.id],
        )?;
        self.conn.lock().unwrap().execute(
            "UPDATE assets SET library_hidden=0 WHERE id=?1",
            [&asset.id],
        )?;
        Ok(Some(asset))
    }
    /// Re-register only a recognized descriptor. The low-frequency maintenance pass rechecks its
    /// identity and disk availability before sending it to the system recycle bin.
    fn register_missing_reference(&self, folder_id: &str, path: &Path, value: &MaterialReference, size: i64, mtime: &str) -> AppResult<bool> {
        let conn = self.conn.lock().unwrap();
        let row = conn.query_row(
            "SELECT a.store_path,t.path,m.path,t.fingerprint,x.fingerprint,c.sha256 FROM assets a
             LEFT JOIN trashed_asset_originals t ON t.asset_id=a.id LEFT JOIN removed_missing_asset_originals m ON m.asset_id=a.id
             LEFT JOIN external_assets x ON x.asset_id=a.id LEFT JOIN creative_file_fingerprints c ON c.asset_id=a.id
             WHERE a.id=?1 AND (m.asset_id IS NOT NULL OR t.asset_id IS NOT NULL)", [&value.asset_id],
            |r| Ok((r.get::<_,Option<String>>(0)?, r.get::<_,Option<String>>(1)?, r.get::<_,Option<String>>(2)?,
                r.get::<_,Option<String>>(3)?, r.get::<_,Option<String>>(4)?, r.get::<_,Option<String>>(5)?)),
        ).optional()?;
        let Some((Some(original), trashed, cleaned, trash_hash, external_hash, creative_hash)) = row else { return Ok(false); };
        let original = registered_path_spelling(Path::new(&original));
        if !original.is_absolute() || !media(&original)
            || [trashed, cleaned].into_iter().flatten().any(|p| registered_path_spelling(Path::new(&p)) != original)
            || !value.matches_original(&value.asset_id, path.parent().unwrap(), &original, [trash_hash.as_deref(), external_hash.as_deref(), creative_hash.as_deref()]) {
            return Ok(false);
        }
        Ok(conn.execute("INSERT INTO connected_entries(id,folder_id,asset_id,path,name,is_reference,available,size,mtime)
            VALUES(?1,?2,?3,?4,?5,1,0,?6,?7) ON CONFLICT(path) DO NOTHING",
            params![id(),folder_id,value.asset_id,string(path),name(path),size,mtime])? > 0)
    }

    /// A failed/incomplete walk never removes cached entries. Only completed directory listings reconcile removals.
    pub fn scan_connection(&self, paths: &LibraryPaths, root_id: &str) -> AppResult<()> {
        self.scan_connection_with_progress(paths, root_id, || {})
    }
    pub fn scan_connection_with_progress(
        &self,
        paths: &LibraryPaths,
        root_id: &str,
        progress: impl FnMut(),
    ) -> AppResult<()> {
        self.scan_connection_prioritized(paths, root_id, None, progress)
    }
    pub fn scan_connection_prioritized(
        &self,
        paths: &LibraryPaths,
        root_id: &str,
        priority_folder: Option<&str>,
        mut progress: impl FnMut(),
    ) -> AppResult<()> {
        self.scan_connection_changes(paths, root_id, priority_folder, |_| progress())
    }
    /// Progress is independent of content changes so a quiet scan never invalidates browsing.
    pub fn scan_connection_changes(
        &self,
        paths: &LibraryPaths,
        root_id: &str,
        priority_folder: Option<&str>,
        progress: impl FnMut(bool),
    ) -> AppResult<()> {
        let mut progress = progress;
        self.scan_connection_cooperatively(paths, root_id, priority_folder, |change| progress(change.changed()), || false)
    }
    pub(crate) fn scan_connection_cooperatively(
        &self,
        paths: &LibraryPaths,
        root_id: &str,
        priority_folder: Option<&str>,
        progress: impl FnMut(ScanChange<'_>),
        yield_to_mutation: impl FnMut() -> bool,
    ) -> AppResult<()> {
        self.scan_connection_target(paths, root_id, ScanTarget::Root { priority: priority_folder }, progress, yield_to_mutation)
    }
    pub(crate) fn scan_connection_target(
        &self,
        paths: &LibraryPaths,
        root_id: &str,
        target: ScanTarget<'_>,
        mut progress: impl FnMut(ScanChange<'_>),
        mut yield_to_mutation: impl FnMut() -> bool,
    ) -> AppResult<()> {
        let whole_root = matches!(target, ScanTarget::Root { .. });
        let repaired = whole_root && self.repair_connected_folder_paths(root_id)?;
        // Scanners need the registered location, not the catalog's filtered media count.
        let (root_path, was_available, needs_volume): (String, bool, bool) = self.conn.lock().unwrap().query_row(
            "SELECT r.path,f.available AND r.available,r.volume_id IS NULL
             FROM connected_folders f JOIN connected_roots r ON r.id=f.root_id WHERE f.id=?1",
            [root_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).optional()?.ok_or_else(|| invalid("文件夹已不存在，请刷新后重试"))?;
        if !connection_root_readable(Path::new(&root_path)) {
            let changed = self.set_connection_root_available(root_id, Path::new(&root_path), false)?;
            self.conn.lock().unwrap().execute(
                "UPDATE connected_roots SET scanning=0 WHERE id=?1", [root_id],
            )?;
            progress(if repaired || changed { ScanChange::Root } else { ScanChange::Tick });
            return Err(invalid("连接目录暂不可用，接回原目录后会自动恢复"));
        }
        if needs_volume {
            self.backfill_root_volume(root_id, Path::new(&root_path))?;
        }
        // Only reconciliation of the full connection can finish an offline recovery.
        // The watcher queues it when the registered root becomes readable again.
        if !whole_root && !was_available { return Ok(()); }
        self.conn.lock().unwrap().execute(
            "UPDATE connected_roots SET scanning=1,error=CASE WHEN ?2 THEN NULL ELSE error END WHERE id=?1",
            params![root_id, whole_root],
        )?;
        progress(if repaired { ScanChange::Root } else { ScanChange::Tick });
        let result = self.scan_connection_inner(paths, root_id, &root_path, target, &mut progress, &mut yield_to_mutation);
        let message = result.as_ref().err().map(ToString::to_string);
        let available = connection_root_readable(Path::new(&root_path));
        self.conn.lock().unwrap().execute(
            "UPDATE connected_roots SET scanning=0,error=CASE WHEN ?6 THEN ?2 ELSE error END,scanned_at=?3,available=?4 WHERE id=?1 AND path=?5",
            params![
                root_id,
                message,
                chrono::Utc::now().timestamp(),
                available, root_path, whole_root
            ],
        )?;
        if was_available != available { progress(ScanChange::Root); }
        result
    }
    fn repair_connected_folder_paths(&self, root_id: &str) -> AppResult<bool> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let folders: Vec<(String, String)> = {
            let mut stmt = tx.prepare("SELECT id,path FROM connected_folders WHERE root_id=?1 AND substr(path,-1) IN ('/',char(92))")?;
            let rows = stmt.query_map([root_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let mut changed = false;
        for (folder_id, path) in folders {
            // Old repoint_tree joined an empty suffix for the renamed directory itself.
            // Compare only that lexical difference, including when the disk is offline.
            if Path::new(&path).file_name().is_none() {
                continue;
            }
            let normalized = path.trim_end_matches(std::path::is_separator);
            if normalized == path {
                continue;
            }
            let duplicate: Option<(String, String)> = tx.query_row(
                "SELECT id,root_id FROM connected_folders WHERE path=?1",
                [normalized], |r| Ok((r.get(0)?, r.get(1)?)),
            ).optional()?;
            if let Some((duplicate_id, duplicate_root)) = duplicate {
                if duplicate_root != root_id || duplicate_id == root_id {
                    continue;
                }
                // Keep the original ID; transfer every dependent row before CASCADE deletion.
                tx.execute("UPDATE connected_entries SET folder_id=?1 WHERE folder_id=?2", params![folder_id, duplicate_id])?;
                tx.execute("UPDATE connected_folders SET parent_id=?1 WHERE parent_id=?2", params![folder_id, duplicate_id])?;
                tx.execute("INSERT OR IGNORE INTO connected_folder_projects(folder_id,project_id) SELECT ?1,project_id FROM connected_folder_projects WHERE folder_id=?2", params![folder_id, duplicate_id])?;
                tx.execute("DELETE FROM connected_folders WHERE id=?1", [&duplicate_id])?;
            }
            tx.execute("UPDATE connected_folders SET path=?2 WHERE id=?1", params![folder_id, normalized])?;
            changed = true;
        }
        tx.commit()?;
        Ok(changed)
    }
    fn scan_connection_inner(
        &self,
        paths: &LibraryPaths,
        root_id: &str,
        root_path: &str,
        target: ScanTarget<'_>,
        progress: &mut impl FnMut(ScanChange<'_>),
        yield_to_mutation: &mut impl FnMut() -> bool,
    ) -> AppResult<()> {
        let whole_root = matches!(target, ScanTarget::Root { .. });
        let mut pending = Vec::new();
        if whole_root { pending.push((root_id.to_owned(), PathBuf::from(root_path))); }
        let first = match target {
            ScanTarget::Root { priority } => priority.filter(|id| *id != root_id),
            ScanTarget::Folder(id) => Some(id),
        };
        if let Some(id) = first {
            let path: Option<String> = self.conn.lock().unwrap().query_row(
                "SELECT path FROM connected_folders WHERE id=?1 AND root_id=?2",
                params![id, root_id], |row| row.get(0),
            ).optional()?;
            if let Some(path) = path { pending.push((id.to_owned(), PathBuf::from(path))); }
        }
        let mut visited = HashSet::new();
        let generated = generated_connection_paths(paths);
        let managed_images = fs::canonicalize(&paths.images)?;
        let mut errors = Vec::new();
        let mut yielded = false;
        let still_registered = |folder_id: &str, path: &Path| -> AppResult<bool> {
            Ok(self.conn.lock().unwrap().query_row(
                "SELECT EXISTS(SELECT 1 FROM connected_folders WHERE id=?1 AND root_id=?2 AND path=?3)",
                params![folder_id, root_id, string(path)], |row| row.get(0),
            )?)
        };
        'directories: while let Some((folder_id, path)) = pending.pop() {
            if !visited.insert(folder_id.clone()) {
                continue;
            }
            yielded |= yield_to_mutation();
            if yielded && !still_registered(&folder_id, &path)? {
                progress(ScanChange::RetryFolder(&folder_id));
                continue;
            }
            progress(ScanChange::EnteringFolder(&folder_id));
            // Directory junctions can change without changing the registered path. Do not walk
            // outside the chosen location (or recurse into a cycle) after such a replacement.
            if fs::canonicalize(&path).is_ok_and(|canonical| canonical != path) {
                let changed = Self::mark_folder_unavailable(&self.conn.lock().unwrap(), &folder_id)?;
                progress(ScanChange::Folders(&changed));
                errors.push("目录位置已变化，请重新定位后刷新".to_owned());
                continue;
            }
            let listed =
                match fs::read_dir(&path) {
                    Ok(value) => value,
                    Err(error) => {
                        let changed = Self::mark_folder_unavailable(&self.conn.lock().unwrap(), &folder_id)?;
                        progress(ScanChange::Folders(&changed));
                        errors.push(error.to_string());
                        continue;
                    }
                };
            let restored = self.conn.lock().unwrap().execute(
                "UPDATE connected_folders SET available=1 WHERE id=?1 AND available=0",
                [&folder_id],
            )?;
            if restored > 0 { progress(ScanChange::Folder(&folder_id)); }
            let mut indexed = self.indexed_scan_entries(&folder_id)?;
            let mut video_versions = external_files::ScanVideoVersions::default();
            let mut relocation_context = None;
            let initial_scan = indexed.is_empty();
            #[cfg(test)]
            let initial_scan = initial_scan && !SCAN_SEQUENTIAL_BASELINE.with(std::cell::Cell::get);
            let mut batch_limit = if initial_scan { FIRST_SCAN_BATCH_SIZE } else { SCAN_BATCH_SIZE };
            let mut seen = HashSet::new();
            let mut seen_folders = HashSet::new();
            let mut complete = true;
            let mut batch = Vec::with_capacity(SCAN_BATCH_SIZE);
            let mut pause = || {
                let paused = yield_to_mutation();
                yielded |= paused;
                paused
            };
            for item in listed {
                if pause() {
                    complete = false;
                    progress(ScanChange::RetryFolder(&folder_id));
                    if !still_registered(&folder_id, &path)? || !connection_root_readable(&path) {
                        continue 'directories;
                    }
                    // Commands that ran while the gate was released may have changed IDs,
                    // availability, and pending semantic verification for this directory.
                    indexed = self.indexed_scan_entries(&folder_id)?;
                    video_versions = external_files::ScanVideoVersions::default();
                    relocation_context = None;
                }
                let item = match item {
                    Ok(item) => item,
                    Err(error) => { errors.push(error.to_string()); complete = false; continue; }
                };
                // A paused enumerator may retain the old type/name after a move or recycle.
                let file_type = match if complete { item.file_type() } else {
                    fs::symlink_metadata(item.path()).map(|info| info.file_type())
                } {
                    Ok(value) => value,
                    Err(error) if !complete && error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(error) => {
                        errors.push(error.to_string());
                        complete = false;
                        continue;
                    }
                };
                let file = item.path();
                let file_name = name(&file);
                if file_type.is_symlink() || generated.iter().any(|path| file.starts_with(path)) {
                    continue;
                }
                if super::file_workspace::is_internal_dir_name(&file_name) {
                    if file_type.is_dir() {
                        super::file_workspace::hide_existing_internal_dir(&file);
                    }
                    continue;
                }
                if file_type.is_dir() {
                    seen_folders.insert(string(&file));
                    let conn = self.conn.lock().unwrap();
                    let existing: Option<String> = conn
                        .query_row(
                            "SELECT id FROM connected_folders WHERE path=?1",
                            [string(&file)],
                            |r| r.get(0),
                        )
                        .optional()?;
                    let next_id = existing.unwrap_or_else(id);
                    let changed = conn.execute("INSERT INTO connected_folders(id,root_id,parent_id,path,name) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(path) DO UPDATE SET available=1 WHERE connected_folders.available=0",params![next_id,root_id,folder_id,string(&file),file_name])? > 0;
                    drop(conn);
                    if changed { progress(ScanChange::Folder(&next_id)); }
                    // A scoped notice still needs to populate newly discovered or
                    // restored subtrees. Indexed siblings are left to their own notices.
                    if whole_root || changed { pending.push((next_id, file)); }
                    continue;
                }
                if !file_type.is_file() || (!media(&file) && !reference(&file)) {
                    continue;
                }
                let file_path = string(&file);
                let is_reference = reference(&file);
                if is_reference {
                    let Some(changed) = self.commit_scan_files(&folder_id, &managed_images, &mut batch, &mut errors, !complete, initial_scan, &mut pause)? else {
                        progress(ScanChange::RetryFolder(&folder_id));
                        continue 'directories;
                    };
                    progress(ScanChange::Folders(&changed));
                }
                let old = indexed.get(&file_path);
                let mut preparation_paused = false;
                let processed = (|| -> AppResult<HashSet<String>> {
                    let metadata = fs::symlink_metadata(&file)?;
                    if !metadata.is_file() { return Err(invalid("原文件路径已变化，请核对原件位置")); }
                    let reference_target = old.and_then(|entry| entry.original_path.as_deref()).map(Path::new);
                    let target_before = reference_target.map(|target| stamp(target).ok());
                    let size = metadata.len() as i64;
                    // The index stores the full precision timestamp, including subsecond changes.
                    let mut mtime = format!("{:?}", metadata.modified()?);
                    if let Some(target_stamp) = &target_before { mtime.push_str(&format!("|{target_stamp:?}")); }
                    let reference_resolved = !is_reference || reference_target.is_some_and(Path::is_file);
                    if let Some(entry) = old.filter(|entry| reference_resolved && !entry.marked_missing
                        && entry.verification.is_none() && entry.size == size && entry.mtime == mtime) {
                        let same_version = !external_files::video_path(&file) || match &entry.scan_key {
                            Some(version) => video_versions.version(&file, &metadata)? == *version,
                            None => false,
                        };
                        if same_version {
                            if entry.available { return Ok(HashSet::new()); }
                            let restored = self.conn.lock().unwrap().execute(
                                "UPDATE connected_entries SET available=1 WHERE id=?1 AND available=0", [&entry.id],
                            )? > 0;
                            return Ok(restored.then(|| folder_id.clone()).into_iter().collect());
                        }
                    }
                    let mut relocation_candidate = false;
                    if !is_reference {
                        let previous = old.map(|entry| entry.asset_id.clone());
                        let canonical = fs::canonicalize(&file)?;
                        if canonical != file { return Err(invalid("原文件路径已变化，请核对原件位置")); }
                        relocation_candidate = old.is_none() && self.scan_relocation_candidate(&canonical, size, &mut relocation_context)?;
                        // Recycle/cleanup remove the directory entry but retain the original
                        // in assets. Measure it before any write transaction can restore it.
                        let strict_registry = file.starts_with(&managed_images)
                            || old.is_some_and(|entry| entry.marked_missing)
                            || relocation_candidate
                            || (old.is_none() && self.scan_path_has_removed_original(&canonical)?);
                        if !strict_registry {
                            let verification = old.and_then(|entry| entry.verification);
                            let needs_hash = size <= external_files::DEFERRED_FINGERPRINT_BYTES as i64 || verification.is_some();
                            let prepared = if initial_scan { None } else {
                                Some(Self::prepare_connected_path(canonical.clone(), metadata.clone(), needs_hash)?)
                            };
                            batch.push(ScanFile { source: file.clone(), canonical, metadata, read_hash: needs_hash, prepared, previous, size, mtime, verification });
                            if batch.len() == batch_limit {
                                batch_limit = SCAN_BATCH_SIZE;
                                let result = self.commit_scan_files(&folder_id, &managed_images, &mut batch, &mut errors, !complete, initial_scan, &mut pause)?;
                                preparation_paused = result.is_none();
                                return Ok(result.unwrap_or_default());
                            }
                            return Ok(HashSet::new());
                        }
                    }
                    let asset = if is_reference {
                        let value = load_reference(&file)?;
                        let Some(asset) = self.resolve_reference(paths, &file, &value)? else {
                            let registered = old.is_none() && self.register_missing_reference(&folder_id, &file, &value, size, &mtime)?;
                            return Ok(registered.then(|| folder_id.clone()).into_iter().collect());
                        };
                        asset
                    } else {
                        let relocation = relocation_context.as_ref().filter(|_| relocation_candidate).map(|context| (context, size));
                        self.register_connected_asset(paths, &file, old.map(|entry| entry.asset_id.as_str()), relocation)?
                    };
                    if !is_reference && stamp(&file)? != (size, mtime.clone()) {
                        return Err(invalid("文件正在变化，请稍后刷新"));
                    }
                    if target_before != reference_target.map(|target| stamp(target).ok()) {
                        return Err(invalid("原文件正在变化，请稍后刷新"));
                    }
                    let (size, mtime) = if is_reference {
                        // Resolving a cached reference may update its fingerprint JSON. Store
                        // the final reference AND original stamp, including on its first scan.
                        let (size, mut mtime) = stamp(&file)?;
                        if let Some(target) = asset.store_path.as_deref() {
                            mtime.push_str(&format!("|{:?}", stamp(Path::new(target)).ok()));
                        }
                        (size, mtime)
                    } else {
                        (size, mtime)
                    };
                    let changed = {
                        let conn = self.conn.lock().unwrap();
                        let tx = conn.unchecked_transaction()?;
                        tx.execute("INSERT INTO connected_entries(id,folder_id,asset_id,path,name,is_reference,size,mtime) VALUES(?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(path) DO UPDATE SET asset_id=excluded.asset_id,available=1,size=excluded.size,mtime=excluded.mtime",params![id(),folder_id,asset.id,file_path,file_name,is_reference,size,mtime])?;
                        tx.execute("DELETE FROM disconnected_library_assets WHERE asset_id=?1", [&asset.id])?;
                        if let Some(entry) = old.filter(|entry| entry.verification.is_some()) {
                            tx.execute("UPDATE semantic_jobs SET verify_registered=0 WHERE asset_id=?1 AND generation=?2 AND model_key=(SELECT model_key FROM semantic_index_state WHERE id=1)", params![entry.asset_id,entry.verification])?;
                        }
                        let changed = Self::scan_asset_folders(&tx, &HashSet::from([asset.id.clone()]))?;
                        tx.commit()?;
                        changed
                    };
                    // Refresh preserves explicit project removals. A new entry/identity joins
                    // connected projects; explicitly reconnecting a folder restores cached members.
                    if old.is_none_or(|entry| entry.asset_id != asset.id) {
                        self.connect_entry_projects(&folder_id, &asset.id)?;
                    }
                    Ok(changed)
                })();
                if preparation_paused {
                    progress(ScanChange::RetryFolder(&folder_id));
                    continue 'directories;
                }
                match processed {
                    Ok(changed) => progress(ScanChange::Folders(&changed)),
                    Err(error) => {
                        let changed = self.conn.lock().unwrap().execute(
                            "UPDATE connected_entries SET available=0 WHERE path=?1 AND available=1",
                            [&file_path],
                        )? > 0;
                        errors.push(format!("{}：{}", file_name, error));
                        progress(ScanChange::from_folder(&folder_id, changed));
                    }
                }
                seen.insert(file_path);
            }
            let Some(changed) = self.commit_scan_files(&folder_id, &managed_images, &mut batch, &mut errors, !complete, initial_scan, &mut pause)? else {
                progress(ScanChange::RetryFolder(&folder_id));
                continue 'directories;
            };
            progress(ScanChange::Folders(&changed));
            // Reconcile only after all directory entries were read successfully; assets/creative data survive.
            if !complete || !connection_root_readable(&path) {
                continue;
            }
            let removed: Vec<_> = indexed.iter().filter_map(|(path, entry)| (!seen.contains(path)).then_some(&entry.id)).collect();
            let changed = {
                let mut conn = self.conn.lock().unwrap();
                let missing_children: Vec<String> = {
                    let mut stmt = conn.prepare_cached("SELECT id,path FROM connected_folders WHERE parent_id=?1")?;
                    let rows = stmt.query_map([&folder_id], |r| Ok((r.get(0)?, r.get::<_, String>(1)?)))?;
                    let rows = rows.collect::<Result<Vec<_>, _>>()?;
                    rows.into_iter().filter_map(|(id, path)| (!seen_folders.contains(&path)).then_some(id)).collect()
                };
                let mut changed = HashSet::new();
                if !removed.is_empty() || !missing_children.is_empty() {
                    let tx = conn.transaction()?;
                    if !removed.is_empty() {
                        let ids = serde_json::to_string(&removed).map_err(|error| invalid(error.to_string()))?;
                        if tx.execute("DELETE FROM connected_entries WHERE id IN (SELECT value FROM json_each(?1))", [ids])? > 0 {
                            changed.insert(folder_id.clone());
                        }
                    }
                    for id in missing_children {
                        changed.extend(Self::mark_folder_unavailable(&tx, &id)?);
                    }
                    tx.commit()?;
                }
                changed
            };
            progress(ScanChange::Folders(&changed));
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(invalid(format!(
                "部分素材未能刷新，已有资料已保留：{}",
                errors.into_iter().take(4).collect::<Vec<_>>().join("；")
            )))
        }
    }
    fn mark_folder_unavailable(conn: &rusqlite::Connection, id: &str) -> AppResult<HashSet<String>> {
        let mut stmt = conn.prepare_cached("WITH RECURSIVE tree(id) AS (SELECT ?1 UNION ALL SELECT f.id FROM connected_folders f JOIN tree t ON f.parent_id=t.id)
            UPDATE connected_folders SET available=0 WHERE id IN tree AND available=1 RETURNING id")?;
        let rows = stmt.query_map([id], |row| row.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
    pub fn create_connected_directory(
        &self,
        files: &super::file_workspace::FileWorkspace,
        parent: Option<&str>,
        base: Option<&Path>,
        value: &str,
        project: Option<&str>,
    ) -> AppResult<String> {
        let value = valid_name(value)?;
        let (base, ancestor) = if let Some(parent) = parent {
            let ancestor = self.writable_connection(parent)?;
            (PathBuf::from(&ancestor.path), Some(ancestor))
        } else {
            let base = match base {
                Some(path) => directory(path).map_err(|error| {
                    tracing::warn!("create folder parent: {error}");
                    invalid("父目录不可访问，请检查连接和权限，或更改父目录")
                })?,
                None => files.ensure_root().map_err(|error| {
                    tracing::warn!("default folder location: {error}");
                    invalid("资料目录不可写或未连接，请更改父目录后保存")
                })?,
            };
            let mut known = None;
            {
                let conn = self.conn.lock().unwrap();
                let mut stmt = conn.prepare_cached("SELECT id FROM connected_folders WHERE path=?1")?;
                for ancestor in base.ancestors() {
                    known = stmt.query_row([string(ancestor)], |row| row.get::<_, String>(0)).optional()?;
                    if known.is_some() { break; }
                }
            }
            (base, known.map(|id| self.writable_connection(&id)).transpose()?)
        };
        let path = base.join(value);
        fs::create_dir(&path).map_err(|error| match error.kind() {
            std::io::ErrorKind::AlreadyExists => invalid("父目录内已有同名文件或文件夹，请更换名称"),
            std::io::ErrorKind::PermissionDenied => invalid("没有权限在此父目录创建文件夹，请更改父目录"),
            std::io::ErrorKind::NotFound => invalid("父目录已不存在，请重新选择"),
            _ => error.into(),
        })?;
        let result = if let Some(ancestor) = ancestor {
            self.register_created_child(&ancestor, &path, project)
        } else {
            self.connect_directory(&path, project)
        };
        if let Err(error) = &result {
            tracing::warn!("register created folder: {error}");
            if let Err(cleanup) = fs::remove_dir(&path) {
                tracing::warn!("remove unregistered empty folder: {cleanup}");
                return Err(invalid("文件夹已创建，但登记失败，请检查该目录后建立连接"));
            }
            if matches!(error, AppError::Db(_)) {
                return Err(invalid("文件夹登记失败，请刷新文件夹和项目后重试"));
            }
        }
        result
    }
    fn register_created_child(&self, ancestor: &FolderConnection, path: &Path, project: Option<&str>) -> AppResult<String> {
        let mut current = PathBuf::from(&ancestor.path);
        let suffix = path.strip_prefix(&current).map_err(|_| invalid("父目录已变化，请重新选择"))?;
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let mut parent = ancestor.id.clone();
        // The picker may enter a real descendant before the next scan has indexed it.
        for part in suffix.components() {
            current.push(part);
            let name = name(&current);
            if name == ".bowerbird" || name.starts_with(".bowerbird-") {
                return Err(invalid("此目录供应用保存资料，请选择其他文件夹名称或父目录"));
            }
            let next = id();
            tx.execute("INSERT INTO connected_folders(id,root_id,parent_id,path,name) VALUES(?1,?2,?3,?4,?5)",
                params![next,ancestor.root_id,parent,string(&current),name])?;
            parent = next;
        }
        Self::connect_project_in(&tx, &parent, project)?;
        tx.commit()?;
        Ok(parent)
    }
    pub fn disconnect_directory(&self, paths: &LibraryPaths, id: &str) -> AppResult<()> {
        let folder = self.connected_folder(id)?;
        if folder.parent_id.is_some() && (folder.available || Path::new(&folder.path).try_exists()?) {
            return Err(invalid("文件夹仍可访问，请刷新后使用移到回收站"));
        }
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let affected: Vec<(String, Option<String>)> = {
            let mut stmt = tx.prepare("WITH RECURSIVE tree(id) AS (SELECT ?1 UNION ALL SELECT f.id FROM connected_folders f JOIN tree t ON f.parent_id=t.id) SELECT DISTINCT e.asset_id,a.store_path FROM connected_entries e JOIN tree t ON t.id=e.folder_id JOIN assets a ON a.id=e.asset_id")?;
            let ids = stmt.query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<Vec<_>,_>>()?;
            ids
        };
        if folder.parent_id.is_some() {
            tx.execute("DELETE FROM connected_folders WHERE id=?1", [id])?;
        } else {
            tx.execute("DELETE FROM connected_roots WHERE id=?1", [id])?;
        }
        for (asset_id, original) in affected {
            if original.as_deref().is_some_and(|path| paths.managed_file_root(Path::new(path)).is_some()) { continue; }
            tx.execute("INSERT OR IGNORE INTO disconnected_library_assets(asset_id)
                SELECT asset_id FROM external_assets WHERE asset_id=?1
                AND NOT EXISTS(SELECT 1 FROM connected_entries WHERE asset_id=?1)
                AND NOT EXISTS(SELECT 1 FROM independent_library_assets WHERE asset_id=?1)", [&asset_id])?;
        }
        tx.commit()?;
        Ok(())
    }
    fn repoint_asset(&self, id: &str, old: &Path, new: &Path) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        repoint_asset_in(&tx, id, old, new)?;
        tx.commit()?;
        Ok(())
    }
    fn rewrite_references_for_assets(
        &self, asset_ids: &[String], rewrite: fn(&Path, &Asset) -> AppResult<()>,
    ) -> AppResult<()> {
        let mut failed = Vec::new();
        for batch in asset_ids.chunks(2000) {
            let references = {
                let conn = self.conn.lock().unwrap();
                let placeholders = vec!["?"; batch.len()].join(",");
                let mut stmt = conn.prepare_cached(&format!(
                    "SELECT e.id AS entry_id,e.name AS entry_name,e.path AS entry_path,a.*
                     FROM connected_entries e JOIN assets a ON a.id=e.asset_id
                     JOIN connected_folders f ON f.id=e.folder_id JOIN connected_roots r ON r.id=f.root_id
                     WHERE e.is_reference=1 AND e.available=1 AND f.available=1 AND r.available=1
                       AND e.asset_id IN ({placeholders})
                     ORDER BY lower(e.name),e.id"
                ))?;
                let rows = stmt.query_map(params_from_iter(batch), |row| {
                    Ok((
                        row.get::<_, String>("entry_id")?,
                        row.get::<_, String>("entry_name")?,
                        row.get::<_, String>("entry_path")?,
                        super::library::asset_from_row(row)?,
                    ))
                })?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            for (id, name, path, asset) in references {
                if !asset.store_path.as_deref().is_some_and(|path| Path::new(path).is_file()) {
                    continue;
                }
                if let Err(error) = rewrite(Path::new(&path), &asset) {
                    tracing::warn!("reference update {id}: {error}");
                    failed.push(name);
                }
            }
        }
        if failed.is_empty() {
            Ok(())
        } else {
            Err(invalid(format!(
                "文件已移动，部分分身的跨设备定位信息未能更新：{}；请检查写入权限后刷新",
                failed.join("、")
            )))
        }
    }

    fn rewrite_relocated_references(&self, assets: &[String]) {
        if let Err(error) = self.rewrite_references_for_assets(assets, rewrite_reference_location) {
            tracing::warn!("relocated reference update: {error}");
        }
    }

    fn repoint_tree(
        tx: &rusqlite::Transaction<'_>,
        source_id: &str,
        source_path: &Path,
        destination: &Path,
        target: Option<&FolderConnection>,
        volume: Option<&VolumeIdentity>,
    ) -> AppResult<Vec<String>> {
        let (root_id, parent_id): (String, Option<String>) = tx.query_row(
            "SELECT root_id,parent_id FROM connected_folders WHERE id=?1", [source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let folders = {
            let mut stmt = tx.prepare(
                "WITH RECURSIVE tree(id,path) AS (
                    SELECT id,path FROM connected_folders WHERE id=?1
                    UNION ALL SELECT f.id,f.path FROM connected_folders f JOIN tree t ON f.parent_id=t.id
                 ) SELECT id,path FROM tree",
            )?;
            let rows = stmt.query_map([source_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let mut assets = HashSet::new();
        let mut entries = tx.prepare(
            "SELECT id,asset_id,path,name,is_reference FROM connected_entries WHERE folder_id=?1",
        )?;
        for (folder_id, path) in folders {
            let suffix = Path::new(&path)
                .strip_prefix(source_path)
                .map_err(|_| invalid("目录结构已变化"))?;
            let next = if suffix.as_os_str().is_empty() {
                destination.to_path_buf()
            } else {
                destination.join(suffix)
            };
            let rows = entries.query_map([&folder_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, bool>(4)?,
                ))
            })?.collect::<Result<Vec<_>, _>>()?;
            for (entry_id, asset_id, path, name, is_reference) in rows {
                let next_file = next.join(name);
                if !is_reference {
                    repoint_asset_in(tx, &asset_id, Path::new(&path), &next_file)?;
                }
                // Moved reference files also need their relative target recalculated.
                assets.insert(asset_id);
                tx.execute(
                    "UPDATE connected_entries SET path=?2,available=1 WHERE id=?1",
                    params![entry_id, string(&next_file)],
                )?;
            }
            tx.execute(
                "UPDATE connected_folders SET path=?2,root_id=?3,available=1 WHERE id=?1",
                params![
                    folder_id,
                    string(&next),
                    target
                        .map(|f| f.root_id.as_str())
                        .unwrap_or(&root_id)
                ],
            )?;
        }
        tx.execute(
            "UPDATE connected_folders SET name=?2,parent_id=?3 WHERE id=?1",
            params![
                source_id,
                name(destination),
                target.map(|f| &f.id).or(parent_id.as_ref())
            ],
        )?;
        if parent_id.is_none() {
            if target.is_some() {
                tx.execute("DELETE FROM connected_roots WHERE id=?1", [&root_id])?;
            } else {
                tx.execute(
                    "UPDATE connected_roots SET path=?2,available=1,error=NULL,volume_id=?3,volume_relative_path=?4 WHERE id=?1",
                    params![root_id, string(destination), volume.map(|v| &v.volume_id), volume.map(|v| &v.relative_path)],
                )?;
            }
        }
        Ok(assets.into_iter().collect())
    }

    fn complete_fingerprints_before_directory_move(&self, path: &Path) -> AppResult<()> {
        let pending = {
            let conn = self.conn.lock().unwrap();
            let mut query = conn.prepare("SELECT a.id,a.store_path FROM assets a JOIN external_assets e ON e.asset_id=a.id
                WHERE a.connected_scan_key IS NOT NULL AND e.fingerprint='' AND a.store_path IS NOT NULL")?;
            let rows = query.query_map([], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        for (id, original) in pending {
            if registered_path_spelling(Path::new(&original)).starts_with(path) { self.complete_connected_fingerprint(&id)?; }
        }
        Ok(())
    }

    fn verify_relocate_identity(
        &self, id: &str, source: &Path, destination: &Path, mode: RelocateCheck,
    ) -> AppResult<RelocateIdentity> {
        let originals = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn.prepare(
                "SELECT e.asset_id,e.path,e.size,x.fingerprint
                 FROM connected_roots r JOIN connected_folders f ON f.root_id=r.id
                 JOIN connected_entries e ON e.folder_id=f.id
                 LEFT JOIN external_assets x ON x.asset_id=e.asset_id
                 WHERE r.id=?1 AND r.path=?2 AND e.is_reference=0",
            )?;
            let rows = stmt.query_map(params![id, string(source)], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?,
                    row.get::<_, Option<i64>>(2)?, row.get::<_, Option<String>>(3)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        if originals.is_empty() {
            return Ok(RelocateIdentity::Empty);
        }
        let mut present_with_fp = Vec::new();
        let mut present_without_fp = Vec::new();
        for (_, path, size, fingerprint) in originals {
            let target = destination.join(
                Path::new(&path).strip_prefix(source).map_err(|_| invalid("目录结构已变化"))?,
            );
            let Ok(meta) = fs::symlink_metadata(&target) else { continue; };
            if !meta.is_file() {
                continue;
            }
            if let Some(fingerprint) = fingerprint.filter(|hash| !hash.is_empty()) {
                present_with_fp.push((target, meta.len(), size, fingerprint));
            } else {
                present_without_fp.push((target, meta.len(), size));
            }
        }
        if present_with_fp.is_empty() {
            return Ok(if present_without_fp.is_empty() {
                RelocateIdentity::Missing
            } else if mode != RelocateCheck::RequireFingerprint
                && present_without_fp.iter().any(|(target, len, size)| {
                    i64::try_from(*len).ok().zip(*size).is_some_and(|(len, size)| len == size)
                        && registered_file(target)
                })
            {
                RelocateIdentity::Verified
            } else {
                RelocateIdentity::Mismatch
            });
        }

        present_with_fp.sort_unstable_by(|left, right| (left.1, &left.0).cmp(&(right.1, &right.0)));
        let samples: Vec<_> = if mode == RelocateCheck::SameVolumePath {
            present_with_fp.iter().take(3).collect()
        } else {
            // Prefer distinct directories within each size band, so a lone large
            // video doesn't run before an abundance of small originals.
            let small = present_with_fp.partition_point(|(_, len, _, _)| *len <= external_files::DEFERRED_FINGERPRINT_BYTES);
            let (small, large) = present_with_fp.split_at(small);
            let mut samples = Vec::new();
            let mut seen = HashSet::new();
            for group in [small, large] {
                let (first, repeats): (Vec<_>, Vec<_>) = group.iter()
                    .partition(|entry| seen.insert(entry.0.parent()));
                samples.extend(first.into_iter().chain(repeats).take(16 - samples.len()));
                if samples.len() == 16 { break; }
            }
            samples
        };
        let (mut matched, mut mismatched, mut hashed_bytes) = (0, 0, 0u64);
        for (target, len, size, fingerprint) in samples {
            if size.is_some_and(|size| Some(size) != i64::try_from(*len).ok()) || !registered_file(target) {
                mismatched += 1;
                continue;
            }
            match external_files::fingerprint(target) {
                Ok(actual) => {
                    hashed_bytes = hashed_bytes.saturating_add(*len);
                    if actual == *fingerprint { matched += 1; } else { mismatched += 1; }
                }
                Err(_) => mismatched += 1,
            }
            if matched >= 3 && hashed_bytes >= 64 * 1024 * 1024 && matched > mismatched {
                break;
            }
        }
        Ok(if matched > mismatched { RelocateIdentity::Verified } else { RelocateIdentity::Mismatch })
    }

    pub(crate) fn try_auto_rebind_offline_root(
        &self, id: &str, old_path: &Path, volume_id: &str, relative_path: &str,
    ) -> AppResult<Option<PathBuf>> {
        self.try_auto_rebind_offline_root_using(
            id, old_path, volume_id, relative_path, &volume_identity::mounted_local_volumes(),
            |path, expected| volume_identity::inspect_path(path).is_some_and(|actual| {
                actual.volume_id == expected.volume_id && actual.relative_path == expected.relative_path
            }),
        )
    }

    #[cfg(test)]
    pub(crate) fn try_auto_rebind_offline_root_with(
        &self, id: &str, old_path: &Path, volume_id: &str, relative_path: &str, mounted: &[MountedVolume],
    ) -> AppResult<Option<PathBuf>> {
        self.try_auto_rebind_offline_root_using(id, old_path, volume_id, relative_path, mounted, |_, _| true)
    }

    fn try_auto_rebind_offline_root_using(
        &self, id: &str, old_path: &Path, volume_id: &str, relative_path: &str,
        mounted: &[MountedVolume], volume_still_mounted: impl FnOnce(&Path, &VolumeIdentity) -> bool,
    ) -> AppResult<Option<PathBuf>> {
        let candidates = volume_identity::match_volume_candidates(volume_id, mounted);
        let [volume] = candidates.as_slice() else { return Ok(None); };
        let mut candidate = volume.mount_root.clone();
        if !relative_path.is_empty() {
            for part in relative_path.split('/') {
                let mut components = Path::new(part).components();
                if !matches!(components.next(), Some(std::path::Component::Normal(name)) if name == part)
                    || components.next().is_some()
                {
                    return Ok(None);
                }
                candidate.push(part);
            }
        }
        if !connection_root_readable(&candidate) || connection_root_readable(old_path) {
            return Ok(None);
        }
        let candidate = registered_path_spelling(&candidate);
        if relocation_overlap(&self.conn.lock().unwrap(), id, &candidate)?.is_some() {
            return Ok(None);
        }
        let exact = volume_identity::exact_volume_match(volume_id, &volume.volume_id);
        let mode = if exact { RelocateCheck::SameVolumePath } else { RelocateCheck::General };
        match self.verify_relocate_identity(id, old_path, &candidate, mode)? {
            RelocateIdentity::Verified => (),
            RelocateIdentity::Empty if exact
                && (relative_path.is_empty() || old_path.file_name() == candidate.file_name()) => (),
            _ => return Ok(None),
        }
        let identity = VolumeIdentity { volume_id: volume.volume_id.clone(), relative_path: relative_path.into() };
        if !volume_still_mounted(&candidate, &identity) || !connection_root_readable(&candidate)
            || connection_root_readable(old_path)
        {
            return Ok(None);
        }
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        if !root_still_at(&tx, id, old_path)? || relocation_overlap(&tx, id, &candidate)?.is_some() {
            return Ok(None);
        }
        let assets = Self::repoint_tree(&tx, id, old_path, &candidate, None, Some(&identity))?;
        tx.commit()?;
        drop(conn);
        self.rewrite_relocated_references(&assets);
        Ok(Some(candidate))
    }

    pub fn relocate_connected_directory(&self, id: &str, path: &Path) -> AppResult<()> {
        let folder = self.connected_folder(id)?;
        if folder.parent_id.is_some() {
            return Err(invalid("请选择连接的根目录重新定位"));
        }
        let destination = directory(path)?;
        let old_path = Path::new(&folder.path);
        let volume = volume_identity::inspect_path(&destination);
        let mode = {
            let conn = self.conn.lock().unwrap();
            check_relocation_overlap(&conn, id, &destination)?;
            let (previous_id, previous_relative): (Option<String>, Option<String>) = conn.query_row(
                "SELECT volume_id,volume_relative_path FROM connected_roots WHERE id=?1", [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            if volume.as_ref().is_some_and(|volume| {
                previous_id.as_deref().is_some_and(|id| volume_identity::exact_volume_match(id, &volume.volume_id))
                    && previous_relative.as_deref() == Some(volume.relative_path.as_str())
            }) {
                RelocateCheck::SameVolumePath
            } else {
                RelocateCheck::General
            }
        };
        match self.verify_relocate_identity(id, old_path, &destination, mode)? {
            RelocateIdentity::Missing => return Err(invalid("所选文件夹中未找到原已索引的素材，请确认是否选对了原文件夹")),
            RelocateIdentity::Mismatch => return Err(invalid("新位置与原文件内容不一致，未重新定位")),
            RelocateIdentity::Empty | RelocateIdentity::Verified => (),
        }
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        if !root_still_at(&tx, id, old_path)? {
            return Err(invalid("目录结构已变化"));
        }
        check_relocation_overlap(&tx, id, &destination)?;
        let assets = Self::repoint_tree(&tx, id, old_path, &destination, None, volume.as_ref())?;
        tx.commit()?;
        drop(conn);
        self.rewrite_relocated_references(&assets);
        Ok(())
    }
    fn move_connected_tree(
        &self,
        source: &FolderConnection,
        destination: &Path,
        target: Option<&FolderConnection>,
    ) -> AppResult<()> {
        let path = Path::new(&source.path);
        self.complete_fingerprints_before_directory_move(path)?;
        let mut assets = Vec::new();
        move_path_with(path, destination, || {
            let volume = if source.parent_id.is_none() && target.is_none() {
                volume_identity::inspect_path(destination)
            } else {
                None
            };
            let conn = self.conn.lock().unwrap();
            let tx = conn.unchecked_transaction()?;
            assets = Self::repoint_tree(&tx, &source.id, path, destination, target, volume.as_ref())?;
            tx.commit()?;
            Ok(())
        })?;
        self.rewrite_references_for_assets(&assets, write_reference)
    }
    pub fn rename_connected_directory(&self, id: &str, value: &str) -> AppResult<()> {
        let folder = self.writable_connection(id)?;
        let destination = Path::new(&folder.path).with_file_name(valid_name(value)?);
        if destination == Path::new(&folder.path) {
            return Ok(());
        }
        self.move_connected_tree(&folder, &destination, None)
    }
    pub fn move_connected_directory(&self, id: &str, target: &str) -> AppResult<()> {
        let source = self.writable_connection(id)?;
        let target = self.writable_connection(target)?;
        if Path::new(&target.path).starts_with(&source.path) {
            return Err(invalid("文件夹不能移入自身或其下级目录"));
        }
        let destination = Path::new(&target.path).join(&source.name);
        if destination == Path::new(&source.path) {
            return Ok(());
        }
        self.move_connected_tree(&source, &destination, Some(&target))
    }
    pub fn create_material_references(&self, _paths: &LibraryPaths, asset_ids: &[String], folder_id: &str) -> AppResult<()> {
        let mut seen = HashSet::new();
        for id in asset_ids.iter().filter(|id| seen.insert(id.as_str())) {
            self.add_material_reference(id, folder_id)?;
        }
        Ok(())
    }

    pub(crate) fn add_material_reference(&self, asset_id: &str, folder_id: &str) -> AppResult<bool> {
        let folder = self.writable_folder_path(folder_id)?;
        // A missing index row is possible when an earlier process stopped after publishing the file.
        // Reuse a matching on-disk reference; never overwrite a different asset with the same name.
        let indexed: Option<String> = self.conn.lock().unwrap().query_row(
            "SELECT path FROM connected_entries WHERE asset_id=?1 AND folder_id=?2 LIMIT 1",
            params![asset_id,folder_id], |r| r.get(0)).optional()?;
        if let Some(indexed) = indexed {
            let indexed = Path::new(&indexed);
            if indexed.is_file() && (!reference(indexed) || load_reference(indexed)?.asset_id == asset_id) {
                return Ok(false);
            }
            return Err(invalid("已有条目发生变化，请刷新文件夹后重试"));
        }
        let asset = self.get_asset(asset_id)?.ok_or_else(|| invalid("素材已不存在"))?;
        let original = Path::new(asset.store_path.as_deref().ok_or_else(|| invalid("原文件不可用"))?);
        let original_stamp = stamp(original)?;
        let original_key = external_files::preview_key(original, &fs::symlink_metadata(original)?)?;
        let filename = name(original);
        let mut path = folder.join(format!("{filename}.bowerbird"));
        let data = material_reference(&path, &asset)?;
        if stamp(original)? != original_stamp {
            return Err(invalid("原文件正在变化，请稍后重试"));
        }
        self.register_connected_fingerprint(asset_id, original, &original_key, &data.sha256)?;
        let expected: Option<String> = self.conn.lock().unwrap().query_row(
            "SELECT COALESCE(e.fingerprint,f.sha256) FROM assets a LEFT JOIN external_assets e ON e.asset_id=a.id LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id WHERE a.id=?1",
            [asset_id], |row| row.get(0))?;
        if expected.as_ref().is_some_and(|hash| *hash != data.sha256) {
            return Err(invalid("原文件内容已变化，请刷新后重试"));
        }
        let mut existing = false;
        for n in 1..=10000 {
            match fs::symlink_metadata(&path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                Err(error) => return Err(error.into()),
                Ok(meta) if meta.is_file() && load_reference(&path).is_ok_and(|v| v == data) => {
                    existing = true;
                    break;
                }
                Ok(_) if n < 10000 => path = folder.join(format!("{filename} ({n}).bowerbird")),
                Ok(_) => return Err(invalid("可用的分身文件名已用完，请更换目标文件夹")),
            }
        }
        let staged = if existing { None } else {
            let mut file = tempfile::NamedTempFile::new_in(&folder)?;
            serde_json::to_writer_pretty(&mut file, &data)?;
            file.as_file().sync_all()?;
            Some(file)
        };
        let (size, modified) = stamp(staged.as_ref().map_or(path.as_path(), |f| f.path()))?;
        let mtime = format!("{modified}|{:?}", Some(original_stamp));
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        tx.execute("INSERT INTO connected_entries(id,folder_id,asset_id,path,name,is_reference,size,mtime) VALUES(?1,?2,?3,?4,?5,1,?6,?7)",
            params![id(),folder_id,asset_id,string(&path),name(&path),size,mtime])?;
        tx.execute("DELETE FROM disconnected_library_assets WHERE asset_id=?1", [asset_id])?;
        Self::connect_entry_projects_in(&tx, folder_id, asset_id)?;
        if let Some(file) = staged {
            file.persist_noclobber(&path).map_err(|e| e.error)?;
        }
        tx.commit().map_err(|e| {
            tracing::error!("reference published but index commit failed: {e}");
            AppError::FileOperationNeedsReview("分身已写入，但登记未完成，请刷新目标文件夹核对".into())
        })?;
        Ok(true)
    }

    pub fn move_connection_entries(&self, ids: &[String], target: &str) -> AppResult<()> {
        let mut seen = HashSet::new();
        for id in ids.iter().filter(|id| seen.insert(id.as_str())) {
            self.move_connection_entry(id, target)?;
        }
        Ok(())
    }

    pub(crate) fn move_connection_entry(&self, id: &str, target: &str) -> AppResult<bool> {
        self.move_connection_entry_verified(id, target, None)
    }
    pub(crate) fn move_connection_entry_verified(&self, id: &str, target: &str, selected_version: Option<&str>) -> AppResult<bool> {
        let entry = self.read_connection_entries(&[id.to_owned()])?.pop().ok_or_else(|| invalid("待移动条目已不存在，请刷新后重试"))?;
        self.writable_folder_path(&entry.folder_id)?;
        let source = Path::new(&entry.path);
        if !fs::symlink_metadata(source)?.is_file() {
            return Err(invalid("待移动位置不是原登记文件，请刷新后重试"));
        }
        if selected_version.is_some_and(|version| entry.version.as_deref() != Some(version)) {
            return Err(invalid("所选文件的版本已变化，请刷新后重新选择"));
        }
        if !entry.is_reference {
            let original = self.asset_original(&entry.asset_id, false)?;
            if original.missing || Path::new(&original.path) != source {
                return Err(invalid("原件位置已变化，请刷新后重新选择"));
            }
            if let Some(version) = &entry.version {
                if let Some(key) = version.strip_prefix("preview:") {
                    if external_files::preview_key(source, &fs::symlink_metadata(source)?)? != key {
                        return Err(invalid("原文件内容已变化，请刷新后重新选择"));
                    }
                } else if version.len() != 64 {
                    let (size, modified) = stamp(source)?;
                    if *version != format!("{modified}:{size}") {
                        return Err(invalid("原文件内容已变化，请刷新后重新选择"));
                    }
                }
            }
            return self.move_asset_original(&original, target);
        }

        let folder = self.writable_folder_path(target)?;
        let destination = folder.join(&entry.name);
        let reference = load_reference(source)?;
        if reference.asset_id != entry.asset_id || selected_version.is_some_and(|v| v.len() == 64 && v != reference.sha256) {
            return Err(invalid("分身已变化，请刷新后重新选择"));
        }
        if destination == source { return Ok(false); }
        let mut committed = false;
        let moved = move_path_with(source, &destination, || {
            let conn = self.conn.lock().unwrap();
            let tx = conn.unchecked_transaction()?;
            tx.execute("UPDATE connected_entries SET path=?2,folder_id=?3,mtime=NULL WHERE id=?1", params![id,string(&destination),target])?;
            Self::connect_entry_projects_in(&tx, target, &entry.asset_id)?;
            tx.commit()?;
            committed = true;
            Ok(())
        });
        if committed {
            let original = entry.asset.store_path.as_deref().unwrap_or(&reference.target_path);
            Self::update_reference_location(&destination, &entry.asset_id, Path::new(original))
                .map_err(Self::reference_move_error)?;
        }
        moved?;
        Ok(true)
    }

    pub(crate) fn move_asset_original(&self, confirmed: &AssetOriginal, target: &str) -> AppResult<bool> {
        let folder = self.writable_folder_path(target)?;
        let current = self.asset_original(&confirmed.asset_id, true)?;
        if confirmed.missing || current.missing { return Err(invalid("原文件缺失，无法移动，请重新定位后重试")); }
        if current.path != confirmed.path || current.fingerprint != confirmed.fingerprint {
            return Err(invalid("原文件的位置或内容已变化，请重新选择"));
        }
        let source = Path::new(&current.path);
        let destination = folder.join(&current.name);
        let already_there = destination == source;
        let (registered, source_names, target_names) = {
            let conn = self.conn.lock().unwrap();
            let stored: String = conn.query_row("SELECT store_path FROM assets WHERE id=?1", [&current.asset_id], |r| r.get(0))?;
            if registered_path_spelling(Path::new(&stored)) != source {
                return Err(invalid("原文件的位置已变化，请刷新后核对"));
            }
            let source_names = external_files::connection_path_spellings(Path::new(&stored), source);
            let target_names = external_files::connection_path_spellings(&destination, &destination);
            check_move_destination(&conn, &source_names, &target_names)?;
            if already_there && conn.query_row("SELECT EXISTS(SELECT 1 FROM connected_entries e JOIN assets a ON a.id=e.asset_id WHERE e.folder_id=?4 AND e.is_reference=0 AND e.available=1 AND e.path IN (?1,?2,?3) AND a.store_path IN (?1,?2,?3))",
                params![source_names[0],source_names[1],source_names[2],target], |r| r.get::<_,bool>(0))? {
                return Ok(false);
            }
            (stored, source_names, target_names)
        };
        let mut committed = Vec::new();
        let mut index_move = || -> AppResult<()> {
            if !already_there && source.try_exists()? && external_files::fingerprint(&destination)? != current.fingerprint {
                return Err(invalid("跨盘复制期间原文件内容已变化，请核对目标副本"));
            }
            let (size, mtime) = stamp(&destination)?;
            let conn = self.conn.lock().unwrap();
            let tx = conn.unchecked_transaction()?;
            let current_path: String = tx.query_row("SELECT store_path FROM assets WHERE id=?1", [&current.asset_id], |r| r.get(0))?;
            if registered != current_path {
                return Err(invalid("原文件的位置已变化，请刷新后核对"));
            }
            check_move_destination(&tx, &source_names, &target_names)?;
            let names = &source_names;
            let cohort: Vec<(String,String)> = {
                let mut stmt = tx.prepare("SELECT id,store_path FROM assets WHERE store_path IN (?1,?2,?3)")?;
                let rows = stmt.query_map(names.each_ref(), |r| Ok((r.get(0)?,r.get(1)?)))?;
                rows.collect::<Result<_,_>>()?
            };
            let old_entry: Option<(String,String)> = tx.query_row(
                "SELECT id,asset_id FROM connected_entries WHERE is_reference=0 AND path IN (?1,?2,?3)",
                names.each_ref(), |r| Ok((r.get(0)?,r.get(1)?))).optional()?;
            if let Some((entry, owner)) = old_entry {
                if !cohort.iter().any(|(id,_)| *id == owner) { return Err(invalid("原目录条目已变化，请刷新后重试")); }
                tx.execute("UPDATE connected_entries SET folder_id=?2,path=?3,name=?4,size=?5,mtime=?6,available=1 WHERE id=?1",
                    params![entry,target,string(&destination),current.name,size,mtime])?;
            } else {
                tx.execute("INSERT INTO connected_entries(id,folder_id,asset_id,path,name,is_reference,size,mtime) VALUES(?1,?2,?3,?4,?5,0,?6,?7)",
                    params![id(),target,current.asset_id,string(&destination),current.name,size,mtime])?;
            }
            for (id,old) in &cohort {
                let expected: Option<String> = tx.query_row("SELECT COALESCE(e.fingerprint,f.sha256,t.fingerprint) FROM assets a LEFT JOIN external_assets e ON e.asset_id=a.id LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id LEFT JOIN trashed_asset_originals t ON t.asset_id=a.id WHERE a.id=?1",
                    [id], |row| row.get(0))?;
                if expected.as_ref().is_some_and(|hash| *hash != current.fingerprint) {
                    return Err(invalid("同一路径的素材校验信息不一致，请刷新核对后再移动"));
                }
                external_files::restore_present_original(&tx, id, source, Some(&current.fingerprint))?;
                Self::connect_entry_projects_in(&tx, target, id)?;
                // Keep a directory entry per physical file, while preserving every creative identity.
                record_asset_move(&tx, id, Path::new(old), &destination)?;
                tx.execute("INSERT INTO creative_file_fingerprints(asset_id,sha256) VALUES(?1,?2) ON CONFLICT(asset_id) DO NOTHING",
                    params![id,current.fingerprint])?;
                tx.execute("UPDATE external_assets SET library_member=1 WHERE asset_id=?1", [id])?;
                tx.execute("DELETE FROM disconnected_library_assets WHERE asset_id=?1", [id])?;
                if !already_there {
                    tx.execute("UPDATE connected_entries SET mtime=NULL WHERE asset_id=?1 AND is_reference=1", [id])?;
                }
            }
            tx.commit()?;
            committed = cohort;
            Ok(())
        };
        if already_there {
            index_move()?;
            return Ok(true); // The original was in place, but its folder entry needed registration.
        }
        let moved = move_path_with(source, &destination, index_move);
        let mut first_error = None;
        for (id,_) in committed {
            if let Err(error) = self.update_original_reference_locations(&id, &destination) {
                first_error.get_or_insert(error);
            }
        }
        moved?;
        if let Some(error) = first_error { return Err(Self::reference_move_error(error)); }
        Ok(true)
    }

    fn reference_move_error(e: AppError) -> AppError {
        tracing::warn!("moved entry reference update failed: {e}");
        AppError::FileOperationNeedsReview("文件已移动，部分分身定位未更新，请检查位置与写入权限后刷新文件夹".into())
    }

    fn update_original_reference_locations(&self, asset: &str, original: &Path) -> AppResult<()> {
        let references = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn.prepare_cached("SELECT path FROM connected_entries WHERE asset_id=?1 AND is_reference=1")?;
            let paths = stmt.query_map([asset], |r| r.get::<_,String>(0))?.collect::<Result<Vec<_>,_>>()?;
            paths
        };
        let mut first_error = None;
        for path in references {
            if let Err(error) = Self::update_reference_location(Path::new(&path), asset, original) {
                first_error.get_or_insert(error);
            }
        }
        first_error.map_or(Ok(()), Err)
    }

    fn update_reference_location(path: &Path, asset: &str, original: &Path) -> AppResult<()> {
        if fs::canonicalize(path)? != path { return Err(invalid("分身位置已变为链接")); }
        let mut reference = load_reference(path)?;
        if reference.asset_id != asset { return Err(invalid("分身已关联其他素材")); }
        reference.target_relative = relative(path.parent().unwrap(), original);
        reference.target_path = string(original);
        super::file_workspace::write_json(path, &reference)
    }
    /// Asset-level naming in the shared detail dialog must also update physical entries.
    /// An unconnected external asset retains the older display-name-only behavior.
    pub fn rename_connected_asset_if_present(&self, asset_id: &str, stem: &str) -> AppResult<bool> {
        let entry:Option<(String,String)>=self.conn.lock().unwrap().query_row(
            "SELECT e.id,e.name FROM connected_entries e JOIN assets a ON a.id=e.asset_id WHERE e.asset_id=?1 AND e.is_reference=0 AND e.path=a.store_path LIMIT 1",
            [asset_id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        let Some((id, old_name)) = entry else {
            return Ok(false);
        };
        let mut filename = valid_name(stem)?.to_owned();
        if let Some(ext) = Path::new(&old_name).extension() {
            filename.push('.');
            filename.push_str(&ext.to_string_lossy());
        }
        self.rename_connection_entry(&id, &filename)?;
        Ok(true)
    }
    pub fn has_connected_asset(&self, asset_id: &str) -> AppResult<bool> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM connected_entries WHERE asset_id=?1)",
            [asset_id],
            |r| r.get(0),
        )?)
    }
    pub fn rename_connection_entry(&self, id: &str, value: &str) -> AppResult<()> {
        let entry = self
            .read_connection_entries(&[id.to_owned()])?
            .pop()
            .ok_or_else(|| invalid("素材条目已不存在"))?;
        self.writable_folder_path(&entry.folder_id)?;
        let mut value = valid_name(value)?.to_owned();
        if entry.is_reference && !value.ends_with(".bowerbird") {
            value.push_str(".bowerbird");
        }
        if !entry.is_reference && Path::new(&value).extension().is_none() {
            if let Some(ext) = Path::new(&entry.name).extension() {
                value.push('.');
                value.push_str(&ext.to_string_lossy());
            }
        }
        let destination = Path::new(&entry.path).with_file_name(&value);
        if destination == Path::new(&entry.path) {
            return Ok(());
        }
        if !entry.is_reference { self.complete_connected_fingerprint(&entry.asset_id)?; }
        move_path_with(Path::new(&entry.path), &destination, || {
            let conn = self.conn.lock().unwrap();
            let tx = conn.unchecked_transaction()?;
            if !entry.is_reference {
                repoint_asset_in(&tx, &entry.asset_id, Path::new(&entry.path), &destination)?;
                tx.execute(
                    "UPDATE assets SET name=?2,name_manual=1 WHERE id=?1",
                    params![
                        entry.asset_id,
                        destination
                            .file_stem()
                            .unwrap_or_default()
                            .to_string_lossy()
                    ],
                )?;
            }
            tx.execute(
                "UPDATE connected_entries SET path=?2,name=?3 WHERE id=?1",
                params![id, string(&destination), value],
            )?;
            tx.commit()?;
            Ok(())
        })?;
        if entry.is_reference {
            Ok(())
        } else {
            self.rewrite_references_for_assets(&[entry.asset_id], write_reference)
        }
    }
    pub fn trash_connection_entries(&self, ids: &[String]) -> AppResult<()> {
        self.trash_entries_with(ids, recycle)
    }
    pub fn preview_asset_originals(&self, ids: &[String]) -> AppResult<Vec<AssetOriginal>> {
        if ids.is_empty() || ids.len() > 2000 {
            return Err(invalid("请选择素材，一次最多操作 2000 项"));
        }
        let mut seen = HashSet::new();
        ids.iter()
            .filter(|id| seen.insert(id.as_str()))
            .map(|id| self.asset_original(id, true))
            .collect()
    }
    pub fn preview_original_selection(&self, ids: &[String]) -> AppResult<Vec<OriginalPreview>> {
        if ids.is_empty() || ids.len() > 2000 { return Err(invalid("请选择素材，一次最多操作 2000 项")); }
        let mut seen = HashSet::new();
        Ok(ids.iter().filter(|id| seen.insert(id.as_str())).map(|id| match self.asset_original(id, false) {
            Ok(original) => OriginalPreview::Ready(original),
            Err(e) => OriginalPreview::Unavailable { asset_id: id.clone(), error: e.to_string() },
        }).collect())
    }
    fn asset_original(&self, id: &str, verify_bytes: bool) -> AppResult<AssetOriginal> {
        let (stored, expected): (Option<String>, Option<String>) = self.conn.lock().unwrap().query_row(
            "SELECT a.store_path,COALESCE(e.fingerprint,f.sha256) FROM assets a LEFT JOIN external_assets e ON e.asset_id=a.id LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id WHERE a.id=?1", [id], |row| Ok((row.get(0)?,row.get(1)?)))
            .optional()?.ok_or_else(|| invalid("素材记录已变化，请刷新后重新选择"))?;
        let stored = Path::new(stored.as_deref().ok_or_else(|| invalid("原文件暂不可用，请重新定位后重试"))?);
        let checked = (|| -> AppResult<(PathBuf, String)> {
            if fs::symlink_metadata(stored)?.file_type().is_symlink() {
                return Err(invalid("文件已变为链接，请刷新后重试"));
            }
            let path = fs::canonicalize(stored)?;
            if !path.is_file() || !media(&path) {
                return Err(invalid("原文件暂不可用，请重新定位后重试"));
            }
            // The registered fingerprint anchors the confirmation. Always read the bytes at execution.
            if !verify_bytes {
                if let Some(hash) = expected.as_ref().filter(|hash| !hash.is_empty()) { return Ok((path, hash.clone())); }
            }
            let before = external_files::preview_key(&path, &fs::metadata(&path)?)?;
            let fingerprint = external_files::fingerprint(&path)?;
            if external_files::preview_key(&path, &fs::metadata(&path)?)? != before {
                return Err(invalid("原文件正在变化，请稍后重新确认"));
            }
            if expected.as_deref().is_some_and(|value| !value.is_empty() && value != fingerprint) {
                return Err(invalid("原文件内容已变化，请刷新后重新确认"));
            }
            self.register_connected_fingerprint(id, &path, &before, &fingerprint)?;
            Ok((path, fingerprint))
        })();
        let (path, fingerprint, missing) = match checked {
            Ok((path, fingerprint)) => (path, fingerprint, false),
            Err(AppError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound && media(stored) => {
                (stored.to_owned(), expected.unwrap_or_default(), true)
            }
            Err(error) => return Err(error),
        };
        Ok(AssetOriginal {
            asset_id: id.to_owned(),
            name: name(&path),
            path: string(&path),
            fingerprint,
            missing,
        })
    }
    pub fn trash_asset_original(&self, original: &AssetOriginal) -> AppResult<()> {
        self.apply_original_removal(original).map(|_| ())
    }
    pub(crate) fn apply_original_removal(&self, original: &AssetOriginal) -> AppResult<bool> {
        self.trash_asset_original_with(original, recycle)
    }
    pub(crate) fn trash_asset_original_with(
        &self,
        original: &AssetOriginal,
        trash: impl Fn(&Path) -> AppResult<()>,
    ) -> AppResult<bool> {
        if original.missing {
            if !media(Path::new(&original.path)) { return Err(invalid("原文件类型不支持清理")); }
            let added = self.cleanup_missing_original(original)?;
            let cleaned_refs = self.recycle_original_references(&original.path, &trash)?;
            return Ok(added > 0 || cleaned_refs);
        }
        let started = std::time::Instant::now();
        let stored: String = self.conn.lock().unwrap().query_row(
            "SELECT store_path FROM assets WHERE id=?1",
            [&original.asset_id],
            |row| row.get(0),
        )?;
        if fs::canonicalize(&stored)? != Path::new(&original.path) {
            return Err(invalid("原文件的位置已变化，请重新打开确认窗口"));
        }
        let version = stamp(Path::new(&stored))?;
        let current = self.asset_original(&original.asset_id, true)?;
        if current.missing != original.missing || current.path != original.path || current.fingerprint != original.fingerprint {
            return Err(invalid("原文件的位置或内容已变化，请重新打开确认窗口"));
        }
        let verified = std::time::Instant::now();
        let names =
            external_files::connection_path_spellings(Path::new(&stored), Path::new(&current.path));
        // Dry-run the same changes before recycling. The system shell can take seconds:
        // never hold the application's database mutex while waiting for it.
        let record = |commit: bool| -> AppResult<()> {
            let conn = self.conn.lock().unwrap();
            let tx = conn.unchecked_transaction()?;
            let registered: String = tx.query_row("SELECT store_path FROM assets WHERE id=?1", [&current.asset_id], |row| row.get(0))?;
            if registered != stored { return Err(invalid("原文件的位置已变化，请刷新后核对")); }
            tx.execute("INSERT OR REPLACE INTO trashed_asset_originals(asset_id,path,fingerprint) SELECT id,?5,?6 FROM assets WHERE id=?4 OR store_path IN (?1,?2,?3)",
                params![names[0],names[1],names[2],current.asset_id,current.path,current.fingerprint])?;
            tx.execute("UPDATE assets SET library_hidden=1 WHERE id IN (SELECT asset_id FROM trashed_asset_originals WHERE path=?1)", [&current.path])?;
            tx.execute(
                "DELETE FROM connected_entries WHERE is_reference=0 AND path IN (?1,?2,?3)",
                params![names[0], names[1], names[2]],
            )?;
            tx.execute("UPDATE connected_entries SET available=0 WHERE asset_id IN (SELECT asset_id FROM trashed_asset_originals WHERE path=?1)", [&current.path])?;
            super::project_canvas::hide_removed_original_canvas_nodes(&tx, &current.path)?;
            if commit { tx.commit()?; } else { tx.rollback()?; }
            Ok(())
        };
        record(false)?;
        if stamp(Path::new(&current.path))? != version {
            return Err(invalid("原文件正在变化，请稍后重新确认"));
        }
        let shell_start = std::time::Instant::now();
        trash(Path::new(&current.path))?;
        let recycled = std::time::Instant::now();
        match fs::symlink_metadata(&current.path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            _ => return Err(AppError::FileOperationNeedsReview("回收操作后原位置状态已变化，请刷新后核对".into())),
        }
        record(true).map_err(|error| {
            tracing::error!("original recycled but metadata update failed: {error}");
            AppError::FileOperationNeedsReview("原文件已放入回收站，但列表更新失败，请刷新后核对".into())
        })?;
        tracing::debug!(verify_ms = verified.duration_since(started).as_millis() as u64,
            preflight_ms = shell_start.duration_since(verified).as_millis() as u64,
            system_recycle_ms = recycled.duration_since(shell_start).as_millis() as u64,
            record_ms = recycled.elapsed().as_millis() as u64, "original recycled");
        self.recycle_original_references(&current.path, &trash)?;
        Ok(true)
    }
    fn recycle_original_references(&self, original_path: &str, trash: &impl Fn(&Path) -> AppResult<()>) -> AppResult<bool> {
        let entries = (|| -> AppResult<Vec<String>> {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn.prepare_cached("SELECT id FROM connected_entries WHERE is_reference=1 AND asset_id IN (
                SELECT asset_id FROM trashed_asset_originals WHERE path=?1 UNION
                SELECT asset_id FROM removed_missing_asset_originals WHERE path=?1) ORDER BY id")?;
            let rows = stmt.query_map([original_path], |row| row.get(0))?.collect::<Result<_,_>>()?;
            Ok(rows)
        })().map_err(|error| {
            tracing::warn!(%error, "original removed but references could not be enumerated");
            AppError::ReferenceCleanupIncomplete("原件已处理，但未能读取关联分身，请刷新后核对。".into())
        })?;
        let mut remaining = 0;
        let mut changed = false;
        for entry in entries {
            match self.recycle_marked_reference_with(&entry, trash) {
                Ok(true) => changed = true,
                Ok(false) => remaining += 1,
                Err(error) => {
                    tracing::warn!(%error, "could not recycle a marked reference");
                    remaining += 1;
                }
            }
        }
        if remaining > 0 {
            return Err(AppError::ReferenceCleanupIncomplete(format!("原件已处理，仍有 {remaining} 个分身未能确认回收，请检查对应文件夹。")));
        }
        Ok(changed)
    }

    /// Only a registered reference to a marked, verifiably absent original is eligible.
    /// Explicit removals and maintenance both call this under the file operation gate.
    pub(crate) fn recycle_marked_reference_with(&self, entry_id: &str, trash: impl Fn(&Path) -> AppResult<()>) -> AppResult<bool> {
        let row = self.conn.lock().unwrap().query_row(
            "SELECT e.asset_id,e.path,f.path,r.path,f.available AND r.available,a.store_path,
                t.path,m.path,t.fingerprint,x.fingerprint,c.sha256
             FROM connected_entries e JOIN connected_folders f ON f.id=e.folder_id JOIN connected_roots r ON r.id=f.root_id
             JOIN assets a ON a.id=e.asset_id LEFT JOIN trashed_asset_originals t ON t.asset_id=a.id
             LEFT JOIN removed_missing_asset_originals m ON m.asset_id=a.id LEFT JOIN external_assets x ON x.asset_id=a.id
             LEFT JOIN creative_file_fingerprints c ON c.asset_id=a.id
             WHERE e.id=?1 AND e.is_reference=1 AND (t.asset_id IS NOT NULL OR m.asset_id IS NOT NULL)",
            [entry_id], |r| Ok((r.get::<_,String>(0)?, r.get::<_,String>(1)?, r.get::<_,String>(2)?,
                r.get::<_,String>(3)?,r.get::<_,bool>(4)?,r.get::<_,Option<String>>(5)?,
                r.get::<_,Option<String>>(6)?,r.get::<_,Option<String>>(7)?,r.get::<_,Option<String>>(8)?,r.get::<_,Option<String>>(9)?,r.get::<_,Option<String>>(10)?)),
        ).optional()?;
        let Some((asset, path, folder, root, online, Some(original), trashed, missing, trash_hash, external_hash, creative_hash)) = row else { return Ok(false); };
        let path = Path::new(&path);
        let folder = Path::new(&folder);
        let original = registered_path_spelling(Path::new(&original));
        if !online || !reference(path) || !media(&original) || !original.is_absolute() ||
            path.parent() != Some(folder) || !folder.starts_with(&root) || !connection_root_readable(folder) ||
            !connection_root_readable(Path::new(&root)) || self.original_under_offline_connection(&original)? ||
            !original.parent().is_some_and(connection_root_readable) ||
            !matches!(fs::symlink_metadata(&original), Err(e) if e.kind()==std::io::ErrorKind::NotFound) ||
            [trashed.as_deref(), missing.as_deref()].into_iter().flatten().any(|p| registered_path_spelling(Path::new(p)) != original) {
            return Ok(false);
        }
        match fs::symlink_metadata(path) {
            Ok(meta) => {
                if !meta.is_file() || meta.file_type().is_symlink() || fs::canonicalize(path)? != path { return Ok(false); }
                let version = stamp(path)?;
                let value = match load_reference(path) {
                    Ok(value) => value,
                    Err(AppError::Io(error)) => return Err(error.into()),
                    Err(_) => return Ok(false),
                };
                let hashes = [trash_hash.as_deref(), external_hash.as_deref(), creative_hash.as_deref()];
                if !value.matches_original(&asset, folder, &original, hashes) ||
                    stamp(path)? != version { return Ok(false); }
                if !matches!(fs::symlink_metadata(&original), Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
                    return Ok(false);
                }
                trash(path)?;
                if !matches!(fs::symlink_metadata(path), Err(error) if error.kind()==std::io::ErrorKind::NotFound) {
                    return Err(AppError::FileOperationNeedsReview("分身回收后的文件状态已变化，请刷新后核对。".into()));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
        Ok(self.conn.lock().unwrap().execute(
            "DELETE FROM connected_entries WHERE id=?1 AND asset_id=?2 AND path=?3 AND is_reference=1",
            params![entry_id, asset, string(path)],
        )? > 0)
    }
    /// Metadata-only cleanup. Existing files can never reach a recycle callback here.
    pub(crate) fn cleanup_missing_original(&self, original: &AssetOriginal) -> AppResult<usize> {
        if !original.missing { return Err(invalid("原文件仍存在，不能清理为失效条目")); }
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let (stored, fingerprint): (String, Option<String>) = tx.query_row(
            "SELECT a.store_path,COALESCE(e.fingerprint,f.sha256) FROM assets a LEFT JOIN external_assets e ON e.asset_id=a.id LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id WHERE a.id=?1",
            [&original.asset_id], |row| Ok((row.get(0)?,row.get(1)?)))?;
        if fingerprint.as_deref().unwrap_or("") != original.fingerprint { return Err(invalid("素材记录已变化，请重新确认")); }
        if stored != original.path {
            return Err(invalid("原文件的位置已变化，请重新打开确认窗口"));
        }
        match fs::symlink_metadata(&stored) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
            Ok(_) => return Err(invalid("原文件已恢复，请重新打开确认窗口")),
        }
        // Missing originals cannot be canonicalized. Normalize only Windows path spelling;
        // never discover a replacement file or follow historical aliases during deletion.
        let canonical = registered_path_spelling(Path::new(&stored));
        let names = external_files::connection_path_spellings(Path::new(&stored), &canonical);
        let added: usize = tx.query_row("SELECT COUNT(*) FROM assets a WHERE (a.id=?4 OR a.store_path IN (?1,?2,?3)) AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals m WHERE m.asset_id=a.id)", params![names[0],names[1],names[2],original.asset_id], |row| row.get(0))?;
        tx.execute("INSERT OR REPLACE INTO removed_missing_asset_originals(asset_id,path) SELECT id,?5 FROM assets WHERE id=?4 OR store_path IN (?1,?2,?3)",
            params![names[0],names[1],names[2],original.asset_id,original.path])?;
        tx.execute("DELETE FROM connected_entries WHERE is_reference=0 AND path IN (?1,?2,?3)", params![names[0],names[1],names[2]])?;
        // Invalidate the reference stamp so an unchanged original returning between scans
        // still runs the verified index path and restores its cleaned-up library entry.
        tx.execute("UPDATE connected_entries SET available=0,mtime=NULL WHERE asset_id IN (SELECT asset_id FROM removed_missing_asset_originals WHERE path=?1)", [&original.path])?;
        super::project_canvas::hide_removed_original_canvas_nodes(&tx, &original.path)?;
        tx.commit()?;
        Ok(added)
    }
    pub fn remove_connection_references(&self, ids: &[String]) -> AppResult<()> {
        self.remove_connection_references_with(ids, recycle)
    }
    fn remove_connection_references_with(
        &self,
        ids: &[String],
        trash: impl Fn(&Path) -> AppResult<()>,
    ) -> AppResult<()> {
        if ids.is_empty() {
            return Err(invalid("请选择要移出的分身"));
        }
        let mut seen = HashSet::new();
        let ids = ids
            .iter()
            .filter(|id| seen.insert(id.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        let entries = self.resolve_connection_entries(&ids)?;
        // Already removed entries are harmless on retry after a partial failure.
        for entry in &entries {
            if !entry.is_reference || !reference(Path::new(&entry.path)) {
                return Err(invalid("只能将分身移出文件夹；原文件请使用删除原文件"));
            }
            self.writable_connection(&entry.folder_id)?;
            if load_reference(Path::new(&entry.path))?.asset_id != entry.asset_id {
                return Err(invalid("分身已变化，请刷新后重新选择"));
            }
        }
        for entry in entries {
            if load_reference(Path::new(&entry.path))?.asset_id != entry.asset_id {
                return Err(invalid("分身已变化，请刷新后重新选择"));
            }
            let conn = self.conn.lock().unwrap();
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "DELETE FROM connected_entries WHERE id=?1 AND is_reference=1",
                [&entry.id],
            )?;
            trash(Path::new(&entry.path))?;
            tx.commit().map_err(|error| {
                tracing::error!("reference recycled but metadata commit failed: {error}");
                invalid("分身已移到回收站，但文件夹更新失败，请刷新后核对")
            })?;
        }
        Ok(())
    }
    fn trash_entries_with(
        &self,
        ids: &[String],
        trash: impl Fn(&Path) -> AppResult<()>,
    ) -> AppResult<()> {
        for entry in self.resolve_connection_entries(ids)? {
            self.writable_connection(&entry.folder_id)?;
            trash(Path::new(&entry.path))?;
            self.conn
                .lock()
                .unwrap()
                .execute("DELETE FROM connected_entries WHERE id=?1", [entry.id])?;
        }
        Ok(())
    }
    pub fn trash_connected_directory(&self, paths: &LibraryPaths, id: &str) -> AppResult<()> {
        let folder = self.writable_connection(id)?;
        recycle(Path::new(&folder.path))?;
        if folder.parent_id.is_none() {
            self.disconnect_directory(paths, id)
        } else {
            self.conn
                .lock()
                .unwrap()
                .execute("DELETE FROM connected_folders WHERE id=?1", [id])?;
            Ok(())
        }
    }
}

fn repoint_asset_in(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    old: &Path,
    new: &Path,
) -> AppResult<()> {
    if old != new {
        let conflict: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM external_asset_paths WHERE path=?1 AND asset_id<>?2)",
            params![string(new), id],
            |r| r.get(0),
        )?;
        if conflict {
            return Err(invalid("目标路径仍关联另一份素材，请使用其他名称"));
        }
    }
    record_asset_move(tx, id, old, new)
}

fn check_move_destination(conn: &rusqlite::Connection, source: &[String;3], target: &[String;3]) -> AppResult<()> {
    let foreign: bool = conn.query_row("SELECT EXISTS(
        SELECT asset_id FROM external_asset_paths WHERE path IN (?1,?2,?3)
        UNION SELECT id FROM assets WHERE store_path IN (?1,?2,?3)
        EXCEPT SELECT id FROM assets WHERE store_path IN (?4,?5,?6))",
        params![target[0],target[1],target[2],source[0],source[1],source[2]], |r| r.get(0))?;
    if foreign { return Err(invalid("目标路径仍关联另一份素材，请使用其他名称")); }
    Ok(())
}

fn record_asset_move(tx: &rusqlite::Transaction<'_>, id: &str, old: &Path, new: &Path) -> AppResult<()> {
    for path in [old, new] {
        tx.execute(
            "INSERT OR IGNORE INTO external_asset_paths(asset_id,path) VALUES(?1,?2)",
            params![id, string(path)],
        )?;
    }
    let names = external_files::connection_path_spellings(old, &registered_path_spelling(old));
    tx.execute("UPDATE assets SET store_path=?2,connected_scan_key=NULL,origin_path=CASE WHEN origin_path IN (?3,?4,?5) THEN ?2 ELSE origin_path END,thumb_path=CASE WHEN thumb_path IN (?3,?4,?5) THEN ?2 ELSE thumb_path END WHERE id=?1",
        params![id,string(new),names[0],names[1],names[2]])?;
    Ok(())
}

/// Database paths switch only after the complete destination has been verified. Cross-volume
/// source cleanup follows that commit, so even an interrupted cleanup leaves a usable identity.
fn move_path_with(
    source: &Path,
    destination: &Path,
    commit: impl FnOnce() -> AppResult<()>,
) -> AppResult<()> {
    if fs::symlink_metadata(destination).is_ok() {
        return Err(invalid("目标位置已有同名文件，请使用其他名称"));
    }
    if fs::symlink_metadata(source)?.file_type().is_symlink() {
        return Err(invalid("不移动文件系统链接，请选择原文件"));
    }
    match rename_no_replace(source, destination) {
        Ok(()) => {
            if let Err(error) = commit() {
                if rename_no_replace(destination, source).is_err() {
                    return Err(AppError::FileOperationNeedsReview(format!(
                        "文件已移至 {}，资料更新失败；请重新定位该目录。详情：{error}",
                        string(destination)
                    )));
                }
                return Err(error);
            }
            Ok(())
        }
        Err(error) if is_cross_volume(&error) => copy_move_with(source, destination, commit),
        Err(error) => Err(error.into()),
    }
}
fn is_cross_volume(error: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        error.raw_os_error() == Some(17)
    }
    #[cfg(not(windows))]
    {
        error.raw_os_error() == Some(18)
    }
}
fn rename_no_replace(source: &Path, destination: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        unsafe extern "C" {
            fn renamex_np(
                from: *const std::ffi::c_char,
                to: *const std::ffi::c_char,
                flags: u32,
            ) -> i32;
        }
        let from = CString::new(source.as_os_str().as_bytes())?;
        let to = CString::new(destination.as_os_str().as_bytes())?;
        // RENAME_EXCL refuses overwrites even if another process creates the destination.
        if unsafe { renamex_np(from.as_ptr(), to.as_ptr(), 4) } == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        fs::rename(source, destination)
    }
}
fn copy_move_with(
    source: &Path,
    destination: &Path,
    commit: impl FnOnce() -> AppResult<()>,
) -> AppResult<()> {
    fn copy(
        source: &Path,
        destination: &Path,
        manifest: &mut Vec<(PathBuf, PathBuf, String)>,
    ) -> AppResult<()> {
        let metadata = fs::symlink_metadata(source)?;
        if metadata.file_type().is_symlink() {
            return Err(invalid("跨盘移动暂不支持含符号链接的目录"));
        }
        if metadata.is_dir() {
            fs::create_dir(destination)?;
            if destination.file_name().is_some_and(|name| {
                super::file_workspace::is_internal_dir_name(&name.to_string_lossy())
            }) {
                super::file_workspace::hide_existing_internal_dir(destination);
            }
            for item in fs::read_dir(source)? {
                let item = item?;
                copy(&item.path(), &destination.join(item.file_name()), manifest)?;
            }
        } else {
            let hash = external_files::fingerprint(source)?;
            let mut output = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(destination)?;
            std::io::copy(&mut fs::File::open(source)?, &mut output)?;
            output.sync_all()?;
            if external_files::fingerprint(destination)? != hash
                || external_files::fingerprint(source)? != hash
            {
                return Err(invalid("移动校验失败，原文件已保留"));
            }
            manifest.push((source.into(), destination.into(), hash));
        }
        Ok(())
    }
    let mut manifest = Vec::new();
    if let Err(error) = copy(source, destination, &mut manifest) {
        return Err(AppError::FileOperationNeedsReview(format!(
            "移动未完成，原文件已保留，目标可能有未完成的副本：{}。{error}",
            string(destination)
        )));
    }
    for (path, _, hash) in &manifest {
        if !external_files::fingerprint(path).is_ok_and(|value| value == *hash) {
            return Err(AppError::FileOperationNeedsReview("原文件在移动中发生变化，已保留两处文件".into()));
        }
    }
    commit().map_err(|error| {
        tracing::warn!("verified move copy retained after index commit failed: {error}");
        AppError::FileOperationNeedsReview("目标副本已写入，资料更新失败。原文件仍保留，请核对两处文件".into())
    })?;
    let cleanup = (|| -> AppResult<()> {
        // Check again immediately before each deletion. Unknown/new files are never removed.
        for (path, destination, hash) in &manifest {
            if external_files::fingerprint(path)? != *hash {
                return Err(invalid("原文件在移动中发生变化"));
            }
            if external_files::fingerprint(destination)? != *hash {
                return Err(invalid("目标文件在移动中发生变化，原文件已保留"));
            }
            fs::remove_file(path)?;
        }
        fn empty_directories(path: &Path) -> AppResult<()> {
            for item in fs::read_dir(path)? {
                let item = item?;
                if item.file_type()?.is_dir() {
                    empty_directories(&item.path())?;
                }
            }
            fs::remove_dir(path)?;
            Ok(())
        }
        if source.is_dir() {
            empty_directories(source)?;
        }
        Ok(())
    })();
    cleanup.map_err(|error| {
        AppError::FileOperationNeedsReview(format!(
            "文件已移至 {}，旧位置部分文件未能清理，已保留供核对。{error}",
            string(destination)
        ))
    })
}

pub(crate) fn recycle(path: &Path) -> AppResult<()> {
    #[cfg(not(target_os = "windows"))]
    use std::process::Command;
    if fs::symlink_metadata(path)?.file_type().is_symlink() {
        return Err(invalid("文件已变为链接，请刷新后重试"));
    }
    let canonical = fs::canonicalize(path)?;
    if canonical != path {
        return Err(invalid("文件位置已变化，请刷新后重试"));
    }
    let path = canonical;
    #[cfg(target_os = "windows")]
    {
        return windows_recycle::recycle(&path);
    }
    #[cfg(target_os = "macos")]
    let status = Command::new("osascript")
        .args([
            "-e",
            "on run argv",
            "-e",
            "tell application \"Finder\" to delete POSIX file (item 1 of argv)",
            "-e",
            "end run",
            "--",
        ])
        .arg(&path)
        .output()?
        .status;
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let status = Command::new("gio")
        .arg("trash")
        .arg("--")
        .arg(&path)
        .output()?
        .status;
    #[cfg(not(target_os = "windows"))]
    if !status.success() || path.exists() {
        return Err(invalid(
            "无法移到系统回收站，文件已保留；请检查权限或手动处理",
        ));
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod windows_recycle {
    use super::*;
    use windows::{
        core::{implement, HSTRING},
        Win32::{
            Foundation::E_ABORT,
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_APARTMENTTHREADED,
            },
            UI::Shell::*,
        },
    };
    #[implement(IFileOperationProgressSink)]
    struct RecycleOnly;
    // Reject any fallback to permanent deletion, including non-recyclable volumes.
    #[allow(non_snake_case, unused_variables)]
    impl IFileOperationProgressSink_Impl for RecycleOnly_Impl {
        fn StartOperations(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn FinishOperations(&self, hrresult: windows::core::HRESULT) -> windows::core::Result<()> {
            hrresult.ok()
        }
        fn PreRenameItem(
            &self,
            dwflags: u32,
            psiitem: windows::core::Ref<'_, IShellItem>,
            psznewname: &windows::core::PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostRenameItem(
            &self,
            dwflags: u32,
            psiitem: windows::core::Ref<'_, IShellItem>,
            psznewname: &windows::core::PCWSTR,
            hrrename: windows::core::HRESULT,
            psinewlycreated: windows::core::Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreMoveItem(
            &self,
            dwflags: u32,
            psiitem: windows::core::Ref<'_, IShellItem>,
            psidestinationfolder: windows::core::Ref<'_, IShellItem>,
            psznewname: &windows::core::PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostMoveItem(
            &self,
            dwflags: u32,
            psiitem: windows::core::Ref<'_, IShellItem>,
            psidestinationfolder: windows::core::Ref<'_, IShellItem>,
            psznewname: &windows::core::PCWSTR,
            hrmove: windows::core::HRESULT,
            psinewlycreated: windows::core::Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreCopyItem(
            &self,
            dwflags: u32,
            psiitem: windows::core::Ref<'_, IShellItem>,
            psidestinationfolder: windows::core::Ref<'_, IShellItem>,
            psznewname: &windows::core::PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostCopyItem(
            &self,
            dwflags: u32,
            psiitem: windows::core::Ref<'_, IShellItem>,
            psidestinationfolder: windows::core::Ref<'_, IShellItem>,
            psznewname: &windows::core::PCWSTR,
            hrcopy: windows::core::HRESULT,
            psinewlycreated: windows::core::Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreDeleteItem(
            &self,
            dwflags: u32,
            psiitem: windows::core::Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            if dwflags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 == 0 {
                Err(E_ABORT.into())
            } else {
                Ok(())
            }
        }
        fn PostDeleteItem(
            &self,
            dwflags: u32,
            psiitem: windows::core::Ref<'_, IShellItem>,
            hrdelete: windows::core::HRESULT,
            psinewlycreated: windows::core::Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            hrdelete.ok()
        }
        fn PreNewItem(
            &self,
            dwflags: u32,
            psidestinationfolder: windows::core::Ref<'_, IShellItem>,
            psznewname: &windows::core::PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostNewItem(
            &self,
            dwflags: u32,
            psidestinationfolder: windows::core::Ref<'_, IShellItem>,
            psznewname: &windows::core::PCWSTR,
            psztemplatename: &windows::core::PCWSTR,
            dwfileattributes: u32,
            hrnew: windows::core::HRESULT,
            psinewitem: windows::core::Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn UpdateProgress(&self, iworktotal: u32, iworksofar: u32) -> windows::core::Result<()> {
            Ok(())
        }
        fn ResetTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn PauseTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn ResumeTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
    }
    #[test]
    fn refuses_permanent_delete_before_shell_touches_any_file() {
        let sink: IFileOperationProgressSink = RecycleOnly.into();
        unsafe {
            assert!(sink.PreDeleteItem(0, None).is_err());
            assert!(sink
                .PreDeleteItem(TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32, None)
                .is_ok());
        }
    }
    pub(super) fn recycle(path: &Path) -> AppResult<()> {
        let path = path.to_owned();
        std::thread::spawn(move || -> AppResult<()> {
            let run = || -> windows::core::Result<()> {
                unsafe {
                    CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
                    struct Apartment;
                    impl Drop for Apartment {
                        fn drop(&mut self) {
                            unsafe {
                                CoUninitialize();
                            }
                        }
                    }
                    let _apartment = Apartment;
                    let operation: IFileOperation =
                        CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
                    operation.SetOperationFlags(
                        FOFX_RECYCLEONDELETE
                            | FOFX_EARLYFAILURE
                            | FOF_NOERRORUI
                            | FOF_SILENT
                            | FOF_NOCONFIRMATION
                            | FOF_WANTNUKEWARNING,
                    )?;
                    let raw = string(&path);
                    let shell_path = if let Some(v) = raw.strip_prefix(r"\\?\UNC\") {
                        format!(r"\\{v}")
                    } else {
                        raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_owned()
                    };
                    let item: IShellItem =
                        SHCreateItemFromParsingName(&HSTRING::from(shell_path), None)?;
                    let sink: IFileOperationProgressSink = RecycleOnly.into();
                    operation.DeleteItem(&item, &sink)?;
                    operation.PerformOperations()?;
                    if operation.GetAnyOperationsAborted()?.as_bool() {
                        return Err(E_ABORT.into());
                    }
                    Ok(())
                }
            };
            run().map_err(|e| {
                tracing::warn!("recycle failed: {e}");
                invalid("无法移到系统回收站，文件已保留；请检查权限或手动处理")
            })?;
            if path.exists() {
                return Err(invalid("文件未移到回收站，已保留原文件"));
            }
            Ok(())
        })
        .join()
        .map_err(|_| invalid("无法启动系统回收站操作，文件已保留"))?
    }
}

#[cfg(test)]
#[path = "folder_connections_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "folder_connections_read_tests.rs"]
mod read_tests;
