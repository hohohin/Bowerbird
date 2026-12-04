use crate::{
    core::{external_files::{preview_key, DEFERRED_FINGERPRINT_BYTES}, folder_connections::registered_path_spelling, library::Analysis},
    db::Database,
    error::{AppError, AppResult},
    media::{audio, probe},
};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
    time::SystemTime,
};

const HUGE_FINGERPRINT_BYTES: u64 = 512 * 1024 * 1024;
const SAMPLE_CHUNK_BYTES: usize = 4 * 1024 * 1024;

static ACTIVE_MEDIA_WORK: AtomicUsize = AtomicUsize::new(0);

pub(super) struct MediaWorkGuard;

impl MediaWorkGuard {
    pub(super) fn acquire() -> Self {
        ACTIVE_MEDIA_WORK.fetch_add(1, Ordering::Relaxed);
        Self
    }
}

impl Drop for MediaWorkGuard {
    fn drop(&mut self) {
        ACTIVE_MEDIA_WORK.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(super) fn has_active_media_work() -> bool {
    ACTIVE_MEDIA_WORK.load(Ordering::Relaxed) > 0
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileStamp {
    size: u64,
    modified_nanos: String,
}

impl FileStamp {
    pub(super) fn parts(&self) -> (u64, &str) {
        (self.size, &self.modified_nanos)
    }

    pub(super) fn read(path: &Path) -> AppResult<Self> {
        let metadata = fs::metadata(path)?;
        let modified = metadata
            .modified()?
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or_else(
                |before| format!("-{}", before.duration().as_nanos()),
                |after| after.as_nanos().to_string(),
            );
        Ok(Self {
            size: metadata.len(),
            modified_nanos: modified,
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Registration {
    asset_size: Option<i64>,
    asset_modified: Option<i64>,
    indexed_hash: Option<String>,
}

impl Registration {
    pub(super) fn matches(&self, current: &Self, source_hash: &str) -> bool {
        current.asset_size == self.asset_size
            && current.asset_modified == self.asset_modified
            && (current.indexed_hash == self.indexed_hash
                || current.indexed_hash.as_deref() == Some(source_hash)
                || (source_hash.starts_with("fast1:")
                    && self.indexed_hash.as_deref().unwrap_or("").is_empty()
                    && current.indexed_hash.as_deref().is_some_and(|h| !h.is_empty())))
    }
}

fn invalid(message: &str) -> AppError {
    AppError::Other(message.into())
}

pub(super) fn registration(db: &Database, asset_id: &str) -> AppResult<Registration> {
    read_registration(&db.conn.lock().unwrap(), asset_id)
}

pub(super) fn read_registration(conn: &rusqlite::Connection, asset_id: &str) -> AppResult<Registration> {
    conn.query_row(
        "SELECT a.size,a.file_mtime,COALESCE(e.fingerprint,f.sha256) FROM assets a \
         LEFT JOIN external_assets e ON e.asset_id=a.id LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id \
         WHERE a.id=?1 AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id) \
         AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)",
        [asset_id], |row| Ok(Registration { asset_size: row.get(0)?, asset_modified: row.get(1)?, indexed_hash: row.get(2)? }),
    ).optional()?.ok_or_else(|| invalid("原件已移除，请刷新素材库后重试"))
}

#[derive(Clone, Copy)]
pub(super) enum SourceUsage {
    VideoAnalysis,
    Transcript,
}

pub(super) fn source(db: &Database, asset_id: &str, usage: SourceUsage) -> AppResult<PathBuf> {
    let asset = db
        .get_asset(asset_id)?
        .ok_or_else(|| invalid("素材已不存在，请刷新素材库"))?;
    let ext = asset.ext.as_deref().unwrap_or_default();
    if !probe::is_video(ext) && !(matches!(usage, SourceUsage::Transcript) && audio::is_audio(ext)) {
        return Err(invalid(match usage {
            SourceUsage::VideoAnalysis => "请选择视频素材查看画面描述",
            SourceUsage::Transcript => "请选择音频或视频素材进行转录",
        }));
    }
    db.resolve_asset_original(asset_id)
}

pub(super) fn source_version_token(path: &Path) -> AppResult<String> {
    let key = preview_key(&registered_path_spelling(path), &fs::metadata(path)?)?;
    Ok(version_token(&key))
}

fn version_token(key: &str) -> String {
    format!("v1:{:x}", Sha256::digest(key.as_bytes()))
}

pub(super) fn snapshot_source(
    db: &Database, asset_id: &str, usage: SourceUsage,
) -> AppResult<(PathBuf, String, FileStamp)> {
    snapshot_source_with_progress(db, asset_id, usage, &mut |_| {})
}

pub(super) fn snapshot_source_with_progress(
    db: &Database, asset_id: &str, usage: SourceUsage, on_progress: &mut dyn FnMut(u8),
) -> AppResult<(PathBuf, String, FileStamp)> {
    snapshot(db, asset_id, usage, false, on_progress)
}

pub(super) fn quote_snapshot(
    db: &Database, asset_id: &str,
) -> AppResult<(PathBuf, String, FileStamp)> {
    snapshot(db, asset_id, SourceUsage::Transcript, true, &mut |_| {})
}

fn read_sample_window(
    file: &mut fs::File,
    offset: u64,
    buffer: &mut [u8],
    hash: &mut ring::digest::Context,
) -> AppResult<()> {
    file.seek(SeekFrom::Start(offset))?;
    let mut filled = 0;
    while filled < buffer.len() {
        let count = file.read(&mut buffer[filled..])?;
        if count == 0 {
            break;
        }
        filled += count;
    }
    hash.update(&buffer[..filled]);
    Ok(())
}

fn sampled_content_hash(path: &Path, size: u64, on_progress: &mut dyn FnMut(u8)) -> AppResult<String> {
    let mut file = fs::File::open(path)?;
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    hash.update(&size.to_le_bytes());
    let mut buffer = vec![0u8; SAMPLE_CHUNK_BYTES];
    let head_offset = 0u64;
    let mid_offset = (size / 2).saturating_sub(SAMPLE_CHUNK_BYTES as u64 / 2);
    let tail_offset = size.saturating_sub(SAMPLE_CHUNK_BYTES as u64);
    for (offset, pct) in [(head_offset, 33u8), (mid_offset, 66u8), (tail_offset, 99u8)] {
        read_sample_window(&mut file, offset, &mut buffer, &mut hash)?;
        on_progress(pct);
    }
    let hex: String = hash
        .finish()
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Ok(format!("fast1:{hex}"))
}

fn snapshot(
    db: &Database, asset_id: &str, usage: SourceUsage, defer_large: bool, on_progress: &mut dyn FnMut(u8),
) -> AppResult<(PathBuf, String, FileStamp)> {
    let path = source(db, asset_id, usage)?;
    let before = FileStamp::read(&path)?;
    let canonical = registered_path_spelling(&path);
    let metadata = fs::metadata(&path)?;
    let key = preview_key(&canonical, &metadata)?;
    let cached: Option<String> = db.conn.lock().unwrap().query_row(
        "SELECT COALESCE(NULLIF(e.fingerprint,''), CASE WHEN f.asset_size=?3 THEN NULLIF(f.sha256,'') END)
         FROM assets a LEFT JOIN external_assets e ON e.asset_id=a.id
         LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id
         WHERE a.id=?1 AND a.connected_scan_key=?2 AND a.size=?3
         AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id)
         AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)",
        params![asset_id, key, metadata.len() as i64], |row| row.get(0),
    ).optional()?.flatten();
    let cached = cached.filter(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()));
    let hash = if let Some(hash) = cached {
        if !db.connected_source_matches(asset_id, &path)? {
            return Err(invalid("读取期间原件已变化，请重试"));
        }
        hash.to_ascii_lowercase()
    } else if defer_large && metadata.len() > DEFERRED_FINGERPRINT_BYTES {
        version_token(&key)
    } else if metadata.len() >= HUGE_FINGERPRINT_BYTES {
        on_progress(0);
        sampled_content_hash(&path, metadata.len(), on_progress)?
    } else {
        crate::core::external_files::fingerprint_dedup(&path, &key, metadata.len(), on_progress)?
    };
    if FileStamp::read(&path)? != before || preview_key(&canonical, &fs::metadata(&path)?)? != key {
        return Err(invalid("读取期间原件已变化，请重试"));
    }
    if !hash.starts_with("v1:") && !hash.starts_with("fast1:") {
        db.register_connected_fingerprint(asset_id, &path, &key, &hash)?;
    }
    Ok((path, hash, before))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_revision_reuses_only_registered_hash_for_unchanged_original() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("original.mp4");
        fs::write(&path, b"first").unwrap();
        let key = preview_key(&registered_path_spelling(&path), &fs::metadata(&path).unwrap()).unwrap();
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        let expected = crate::core::external_files::fingerprint(&path).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("INSERT INTO assets(id,name,ext,store_path,size,connected_scan_key) VALUES('v','clip','mp4',?1,5,?2)",
                params![path.to_str().unwrap(), key]).unwrap();
            conn.execute("INSERT INTO external_assets(asset_id,fingerprint) VALUES('v',?1)", [&expected]).unwrap();
        }
        let (_, cached, _) = snapshot_source_with_progress(&db, "v", SourceUsage::Transcript, &mut |_| panic!("unexpected file read")).unwrap();
        assert_eq!(cached, expected);
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("UPDATE external_assets SET fingerprint='' WHERE asset_id='v'", []).unwrap();
            conn.execute("INSERT INTO creative_file_fingerprints(asset_id,sha256,asset_size) VALUES('v',?1,5)", [&expected]).unwrap();
        }
        let (_, from_creative, _) = snapshot_source_with_progress(&db, "v", SourceUsage::Transcript, &mut |_| panic!("unexpected file read")).unwrap();
        assert_eq!(from_creative, expected);
        assert_eq!(registration(&db, "v").unwrap().indexed_hash.as_ref(), Some(&expected));
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("UPDATE external_assets SET fingerprint='' WHERE asset_id='v'", []).unwrap();
            conn.execute("UPDATE creative_file_fingerprints SET asset_size=4,sha256=?1 WHERE asset_id='v'", ["a".repeat(64)]).unwrap();
        }
        let mut reread = false;
        let (_, checked, _) = snapshot_source_with_progress(&db, "v", SourceUsage::Transcript, &mut |_| reread = true).unwrap();
        assert!(reread);
        assert_eq!(checked, expected);
        fs::write(&path, b"replacement").unwrap();
        let mut updates = vec![];
        let (_, changed, _) = snapshot_source_with_progress(&db, "v", SourceUsage::Transcript, &mut |n| updates.push(n)).unwrap();
        assert_eq!(changed, crate::core::external_files::fingerprint(&path).unwrap());
        assert_ne!(changed, cached);
        assert_eq!(updates, [0, 99]);
    }

    #[test]
    fn sampled_hash_detects_head_mid_tail_changes_and_registration_allows_fast1_backfill() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("huge_sample.mov");
        let size = (SAMPLE_CHUNK_BYTES as u64) * 3 + 1024;
        {
            let file = fs::File::create(&path).unwrap();
            file.set_len(size).unwrap();
        }
        let mut updates = vec![];
        let base = sampled_content_hash(&path, size, &mut |p| updates.push(p)).unwrap();
        assert!(base.starts_with("fast1:"));
        assert_eq!(updates, [33, 66, 99]);

        // Mutating head, middle, and tail windows must each change the sampled hash.
        for offset in [0u64, size / 2, size - 16] {
            let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
            file.seek(SeekFrom::Start(offset)).unwrap();
            std::io::Write::write_all(&mut file, b"MUTATION").unwrap();
            let next = sampled_content_hash(&path, size, &mut |_| {}).unwrap();
            assert_ne!(next, base, "expected change at offset {offset}");
            file.seek(SeekFrom::Start(offset)).unwrap();
            std::io::Write::write_all(&mut file, &[0u8; 8]).unwrap();
        }

        let reg_empty = Registration {
            asset_size: Some(size as i64),
            asset_modified: Some(12345),
            indexed_hash: Some(String::new()),
        };
        let reg_filled = Registration {
            asset_size: Some(size as i64),
            asset_modified: Some(12345),
            indexed_hash: Some("a".repeat(64)),
        };
        assert!(reg_empty.matches(&reg_filled, &base));
        assert!(!reg_empty.matches(&reg_filled, &"b".repeat(64)));
        let reg_other = Registration {
            asset_size: Some(size as i64),
            asset_modified: Some(12345),
            indexed_hash: Some("c".repeat(64)),
        };
        assert!(!reg_other.matches(&reg_filled, &base));
    }
}

pub(super) struct RevisionGuard<'a> {
    pub path: &'a Path,
    pub stamp: &'a FileStamp,
    pub registration: &'a Registration,
    pub source_hash: &'a str,
}

pub(super) fn save_revision(
    db: &Database,
    row: &Analysis,
    select_revision: bool,
    guard: Option<RevisionGuard<'_>>,
) -> AppResult<()> {
    let mut conn = db.conn.lock().unwrap();
    let tx = conn.transaction()?;
    if let Some(guard) = guard {
        // Overwrite trimming uses this database lock across the file replacement.
        if FileStamp::read(guard.path).as_ref().ok() != Some(guard.stamp)
            || !guard.registration.matches(&read_registration(&tx, &row.asset_id)?, guard.source_hash)
        {
            return Err(invalid("原件已变化，请重新核对后再转录"));
        }
    }
    if select_revision {
        tx.execute("UPDATE analyses SET payload=json_set(payload,'$.current',json('false')) \
            WHERE asset_id=?1 AND kind=?2 AND id<>?3 AND json_valid(payload) AND json_extract(payload,'$.current')=1",
            params![row.asset_id, row.kind, row.id])?;
    }
    // A task may finish after a different revision was selected or a trim cleared it.
    let updated = tx.execute(
        "INSERT INTO analyses(id,asset_id,kind,payload,provider,created_at) \
         VALUES(?1,?2,?3,?4,?5,strftime('%s','now')) \
         ON CONFLICT(id) DO UPDATE SET payload=CASE WHEN NOT ?6 \
             AND (CASE WHEN json_valid(analyses.payload) THEN json_extract(analyses.payload,'$.current')=0 END) \
             THEN json_set(excluded.payload,'$.current',json('false')) ELSE excluded.payload END, \
             provider=excluded.provider \
         WHERE analyses.asset_id=excluded.asset_id AND analyses.kind=excluded.kind",
        params![row.id, row.asset_id, row.kind, row.payload, row.provider, select_revision],
    )?;
    if updated != 1 {
        return Err(invalid("分析结果与当前素材版本不匹配"));
    }
    tx.commit()?;
    Ok(())
}
