//! 素材接入：本地文件原位连接；新内容首次保存，网页采集可按 dHash 合并近似变体。
//! 视频/PSD/SVG 等多格式在 Phase 2 接入；Phase 1 覆盖常见光栅图。

#[cfg(test)]
#[path = "ingest_heic_tests.rs"]
mod heic_tests;
#[path = "sequence_publish.rs"]
mod sequence_publish;
pub(crate) use sequence_publish::recover as recover_sequence_publications;

use std::fs;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use chrono::Utc;
use futures_util::StreamExt;
use reqwest::header::{ACCEPT, CONTENT_LENGTH, CONTENT_TYPE, REFERER, USER_AGENT};
use ulid::Ulid;

use crate::core::library::Asset;
use crate::core::paths::LibraryPaths;
use crate::core::preset;
use crate::core::public_network::public_ip;
use crate::db::Database;
use crate::error::{AppError, AppResult};
use crate::media;

/// Existing local media stays at its original path. Only previews are cached.
pub fn ingest_file(paths: &LibraryPaths, db: &Database, source: &Path) -> AppResult<Asset> {
    let mut asset = db.index_external(paths, source)?;
    if crate::core::text_documents::text_path(source) { return db.link_external_to_library(&asset.id); }
    if db.is_external_asset(&asset.id)? {
        let input = crate::core::external_files::compatible_image(paths, Path::new(asset.store_path.as_deref().unwrap()))?;
        if asset.phash.is_none() && !media::probe::is_video(asset.ext.as_deref().unwrap_or("")) && !media::audio::is_audio(asset.ext.as_deref().unwrap_or("")) {
            asset.phash = media::phash::compute(&input).ok().flatten();
            asset.colors = media::color::extract(&input, 5).ok().and_then(|colors| serde_json::to_string(&colors).ok());
        }
        let conn = db.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        tx.execute("UPDATE external_assets SET library_member=1 WHERE asset_id=?1", [&asset.id])?;
        tx.execute("UPDATE assets SET library_hidden=0,phash=COALESCE(phash,?2),colors=COALESCE(colors,?3) WHERE id=?1",
            rusqlite::params![asset.id, asset.phash, asset.colors])?;
        tx.commit()?;
        drop(conn);
        asset.library_hidden = false;
        link_colors(db, &asset.id, asset.colors.as_deref());
    }
    asset = db.link_external_to_library(&asset.id)?;
    preset::recognize_and_prefill(db, source, &mut asset)?;
    Ok(asset)
}

/// First durable save of newly received/generated content from a temporary workspace.
/// Never use this for the user's existing local files; those use ingest_file.
pub fn ingest_new_file(paths: &LibraryPaths, db: &Database, source: &Path) -> AppResult<Asset> {
    ingest_file_with_dedup(paths, db, source, Deduplication::Exact, true)
}

pub(crate) fn ingest_video_shot_frame(paths: &LibraryPaths, db: &Database, source: &Path) -> AppResult<Asset> {
    ingest_file_with_dedup(paths, db, source, Deduplication::Exact, false)
}

fn exact_duplicate(db: &Database, source: &Path, size: u64) -> AppResult<Option<Asset>> {
    use std::io::Read;
    let candidates = {
        let conn = db.conn.lock().unwrap();
        let visible = super::material_catalog::catalog_visibility(false);
        let mut stmt = conn.prepare(&format!("SELECT a.id, a.store_path FROM assets a
            WHERE a.size=?1 AND a.store_path IS NOT NULL AND a.library_hidden=0 AND a.source IS NOT 'annotation' AND {visible}
            AND NOT EXISTS(SELECT 1 FROM external_assets e WHERE e.asset_id=a.id)"))?;
        let rows = stmt.query_map([size as i64], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    for (id, stored) in candidates {
        let Ok(mut existing) = fs::File::open(&stored) else { continue };
        let Ok(metadata) = existing.metadata() else { continue; };
        if !metadata.is_file() || metadata.len() != size { continue; }
        let mut incoming = fs::File::open(source)?;
        let mut left = [0u8; 65536];
        let mut right = [0u8; 65536];
        let mut remaining = size;
        let mut identical = true;
        while remaining > 0 {
            let count = remaining.min(left.len() as u64) as usize;
            incoming.read_exact(&mut left[..count])?;
            if existing.read_exact(&mut right[..count]).is_err() || left[..count] != right[..count] {
                identical = false;
                break;
            }
            remaining -= count as u64;
        }
        if identical {
            if let Some(asset) = db.reusable_capture_asset(&id, &stored)? { return Ok(Some(asset)); }
        }
    }
    Ok(None)
}

// Keep the last identity check and insertion together. Image conversion, previews
// and color extraction still run outside the lock. The counter avoids a second
// byte comparison when nothing was inserted since the initial fast path.
static INGEST_REVISION: std::sync::Mutex<u64> = std::sync::Mutex::new(0);

#[derive(Clone, Copy)]
enum Deduplication<'a> { Annotation { source: &'a str, payload: &'a str }, Exact, Similar }

fn ingest_file_with_dedup(paths: &LibraryPaths, db: &Database, source: &Path, dedup: Deduplication<'_>, automatic: bool) -> AppResult<Asset> {
    // Keep the user's HEIC untouched. All consumers receive a full-size PNG,
    // including previews, classification and providers that cannot read HEIC.
    let normalized = if media::heic::is_path(source) {
        let directory = tempfile::Builder::new().prefix("bowerbird-heic-").tempdir()?;
        media::heic::convert_to_png(source, &directory.path().join("image.png"))?;
        Some(directory)
    } else { None };
    let input = normalized.as_ref().map(|directory| directory.path().join("image.png"));
    let input = input.as_deref().unwrap_or(source);
    let meta = media::probe::probe(input)?;
    let decoded = if media::probe::is_video(&meta.ext) || media::audio::is_audio(&meta.ext) || matches!(meta.ext.as_str(), "svg" | "psd") {
        None
    } else {
        Some(media::orientation::decode_oriented(input)
            .map_err(|error| AppError::Media(format!("无法解码图片 {}: {error}", source.display())))?)
    };
    let initial_revision = *INGEST_REVISION.lock().unwrap();
    if matches!(dedup, Deduplication::Exact) {
        if let Some(mut existing) = exact_duplicate(db, input, meta.size)? {
            preset::recognize_and_prefill(db, source, &mut existing)?;
            return Ok(existing);
        }
    }
    let id = Ulid::new().to_string();
    let name = source
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("untitled")
        .to_string();

    let store_path = paths.asset_store_path(&id, &meta.ext)?;
    fs::create_dir_all(store_path.parent().unwrap())?;
    fs::copy(input, &store_path)?;

    // 缩略图：图片用 image resize；视频由独立进程限时抽帧；SVG 用原文件（前端直渲染）。
    let thumb_path = if media::probe::is_video(&meta.ext) {
        let p = paths.thumb_path(&id);
        if let Err(e) = media::thumb::generate_video(&store_path, &p, 480) {
            tracing::warn!("video thumb failed for {}: {e}", source.display());
        }
        p
    } else if meta.ext == "svg" {
        store_path.clone()
    } else {
        let p = paths.thumb_path(&id);
        if meta.width > 0 && meta.height > 0 {
            let result = if cfg!(target_os = "macos") && normalized.is_some() {
                media::heic::thumbnail(input, &p, 480)
            } else if let Some(ref img) = decoded {
                media::thumb::generate_from_image(img, &p, 480)
            } else {
                media::thumb::generate(&store_path, &p, 480)
            };
            if let Err(e) = result {
                tracing::warn!("thumb failed for {}: {e}", source.display());
            }
        }
        p
    };

    let phash = if media::audio::is_audio(&meta.ext) { None } else { decoded
        .as_ref()
        .map(|img| Some(media::phash::compute_from_image(img)))
        .unwrap_or_else(|| media::phash::compute(&store_path).ok().flatten()) };

    let colors = if meta.width > 0 {
        decoded
            .as_ref()
            .map(|img| media::color::extract_from_image(img, 5))
            .or_else(|| media::color::extract(&store_path, 5).ok())
            .map(|c| serde_json::to_string(&c).unwrap_or_default())
    } else {
        None
    };

    let mut revision = INGEST_REVISION.lock().unwrap();
    let duplicate = match dedup {
        Deduplication::Similar if phash.as_deref().is_some_and(media::phash::is_high_entropy) => db.find_asset_by_phash(phash.as_deref().unwrap())?,
        Deduplication::Similar => exact_duplicate(db, input, meta.size)?,
        Deduplication::Exact if *revision != initial_revision => exact_duplicate(db, input, meta.size)?,
        _ => None,
    };
    let duplicate = match duplicate {
        Some(asset) => match asset.store_path.as_deref() {
            Some(path) => db.reusable_capture_asset(&asset.id, path)?,
            None => None,
        },
        None => None,
    };
    if let Some(mut existing) = duplicate {
        drop(revision);
        let _ = fs::remove_file(&store_path);
        let _ = fs::remove_file(&thumb_path);
        preset::recognize_and_prefill(db, source, &mut existing)?;
        return Ok(existing);
    }

    let now = Utc::now().timestamp();
    let file_mtime = fs::metadata(source)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(now);

    let annotation = match dedup { Deduplication::Annotation { source, payload } => Some((source, payload)), _ => None };
    let mut asset = Asset {
        id: id.clone(),
        name,
        ext: Some(meta.ext),
        origin_path: annotation.is_none().then(|| source.to_string_lossy().into_owned()),
        store_path: Some(store_path.to_string_lossy().into_owned()),
        // 与 ingest_generated 一致：缩略图生成失败时落 None，
        // 前端异步补封面，失败保留静态占位，不创建视频播放器。
        thumb_path: thumb_path.is_file().then(|| thumb_path.to_string_lossy().into_owned()),
        size: Some(meta.size as i64),
        width: Some(meta.width as i64),
        height: Some(meta.height as i64),
        duration: Some(meta.duration),
        phash,
        colors,
        rating: Some(0),
        source: Some(annotation.map_or("imported", |(source, _)| source).to_string()),
        source_url: annotation.map(|_| String::new()),
        folder_id: None,
        created_at: Some(now),
        file_mtime: Some(file_mtime),
        generation_session_id: None,
        reference_count: 0,
        library_hidden: false,
    };
    if let Err(error) = db.insert_saved_asset(&asset, automatic, annotation.map(|(_, payload)| payload)) {
        let _ = fs::remove_file(&store_path);
        if thumb_path != store_path { let _ = fs::remove_file(&thumb_path); }
        return Err(error);
    }
    *revision += 1;
    drop(revision);
    link_colors(db, &asset.id, asset.colors.as_deref());
    // 预设图识别：文件名命中内置 manifest → 预填 generation 身份 + meta（不调 codex）。
    if annotation.is_none() { preset::recognize_and_prefill(db, source, &mut asset)?; }
    Ok(asset)
}

/// 导入 codex 生成的图：probe → 复制到 store → 缩略图 → 入库。
///
/// 与 `ingest_file` 的区别：**不做 pHash 去重**——生成的图即便彼此相似（迭代修改的各版）
/// 也应各自保留，去重会让修订版被当重复吞掉；也不算 pHash（生成图不需要采重去重）。
/// `source_tag` 标记生成来源（`"codex"` / `"jimeng"`），落 `assets.source` 便于在库里区分 / 建智能文件夹。
pub fn ingest_generated(
    paths: &LibraryPaths,
    db: &Database,
    source: &Path,
    session_id: Option<&str>,
    source_tag: &str,
) -> AppResult<Asset> {
    ingest_generated_with_visibility(paths, db, source, session_id, source_tag, false)
}

/// Persist visibility with the asset so intermediate products never appear in browse queries.
pub fn ingest_generated_with_visibility(
    paths: &LibraryPaths,
    db: &Database,
    source: &Path,
    session_id: Option<&str>,
    source_tag: &str,
    library_hidden: bool,
) -> AppResult<Asset> {
    persist_generated(paths, db, source, session_id, source_tag, library_hidden, None, None, |_, _| Ok(()))
}

pub(crate) struct GeneratedAudioClip<'a> {
    pub name: String,
    pub duration: f64,
    pub project_id: Option<&'a str>,
}

pub(crate) fn ingest_generated_audio_clip(
    paths: &LibraryPaths,
    db: &Database,
    source: &Path,
    clip: GeneratedAudioClip<'_>,
) -> AppResult<Asset> {
    ingest_generated_audio_with(paths, db, source, clip, "audio-trim", |_, _| Ok(()))
}

pub(crate) fn ingest_generated_audio_with(
    paths: &LibraryPaths,
    db: &Database,
    source: &Path,
    clip: GeneratedAudioClip<'_>,
    source_tag: &str,
    record: impl FnOnce(&rusqlite::Transaction<'_>, &Asset) -> AppResult<()>,
) -> AppResult<Asset> {
    persist_generated(paths, db, source, None, source_tag, false, Some(clip), None, record)
}

/// Publish a verified export or private generation reference using the same transaction as its consumer.
pub(crate) fn ingest_sequence_video_with(
    paths: &LibraryPaths, db: &Database, source: &Path, id: &str, clip: GeneratedAudioClip<'_>,
    source_tag: &str, hidden: bool,
    record: impl FnOnce(&rusqlite::Transaction<'_>, &Asset) -> AppResult<()>,
) -> AppResult<Asset> {
    persist_generated(paths, db, source, None, source_tag, hidden, Some(clip), Some(id), record)
}

fn persist_generated(
    paths: &LibraryPaths,
    db: &Database,
    source: &Path,
    session_id: Option<&str>,
    source_tag: &str,
    library_hidden: bool,
    clip: Option<GeneratedAudioClip<'_>>,
    fixed_id: Option<&str>,
    record: impl FnOnce(&rusqlite::Transaction<'_>, &Asset) -> AppResult<()>,
) -> AppResult<Asset> {
    let meta = media::probe::probe(source)?;
    let id = fixed_id.map(str::to_owned).unwrap_or_else(|| Ulid::new().to_string());
    let name = source
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("generated")
        .to_string();

    let store_path = paths.asset_store_path(&id, &meta.ext)?;
    let parent = store_path.parent().unwrap();
    fs::create_dir_all(parent)?;
    let mut publication = fixed_id.map(|id| sequence_publish::Publication::begin(paths, id, &store_path)).transpose()?;
    let stage_original = publication.as_ref().map(|p|p.original_stage());
    if let Some(target) = &stage_original {
        let mut copy=fs::File::create_new(target)?;
        std::io::copy(&mut fs::File::open(source)?, &mut copy)?;
        copy.sync_all()?;
    }
    let staged = clip.as_ref().filter(|_|publication.is_none()).map(|_| -> AppResult<_> {
        let mut staged = tempfile::Builder::new().prefix(".media-publish-").suffix(".tmp").tempfile_in(parent)?;
        std::io::copy(&mut fs::File::open(source)?, staged.as_file_mut())?;
        staged.as_file().sync_all()?;
        Ok(staged)
    }).transpose()?;
    if clip.is_none() { fs::copy(source, &store_path)?; }

    let mut decoded = if clip.is_some() { None } else { media::orientation::decode_oriented(&store_path).ok() };

    let thumb_path = if media::probe::is_video(&meta.ext) {
        let p = publication.as_ref().map(|p|p.thumb_stage()).unwrap_or_else(||paths.thumb_path(&id));
        let video = if clip.is_some() { source } else { &store_path };
        if let Err(error) = media::thumb::generate_video(video, &p, 480) {
            tracing::warn!("video thumb failed for {}: {error}", source.display());
        }
        decoded = image::open(&p).ok();
        p
    } else if meta.ext == "svg" {
        store_path.clone()
    } else {
        let p = paths.thumb_path(&id);
        if meta.width > 0 && meta.height > 0 {
            if let Some(ref img) = decoded {
                if let Err(e) = media::thumb::generate_from_image(img, &p, 480) {
                    tracing::warn!("thumb failed for {}: {e}", source.display());
                }
            } else if let Err(e) = media::thumb::generate(&store_path, &p, 480) {
                tracing::warn!("thumb failed for {}: {e}", source.display());
            }
        }
        p
    };

    let colors = if meta.width > 0 {
        decoded
            .as_ref()
            .map(|img| media::color::extract_from_image(img, 5))
            .or_else(|| media::color::extract(&store_path, 5).ok())
            .map(|c| serde_json::to_string(&c).unwrap_or_default())
    } else {
        None
    };

    let now = Utc::now().timestamp();
    // A Windows file copy can preserve the original timestamp independently of the ingest time.
    let saved_file = stage_original.as_deref()
        .or_else(|| staged.as_ref().map(|file| file.path()))
        .unwrap_or(&store_path);
    let saved_mtime = fs::metadata(saved_file)?.modified()?.duration_since(UNIX_EPOCH)
        .ok().map(|time| time.as_secs() as i64);
    let mut asset = Asset {
        id: id.clone(),
        name,
        ext: Some(meta.ext),
        origin_path: Some(source.to_string_lossy().into_owned()),
        store_path: Some(store_path.to_string_lossy().into_owned()),
        thumb_path: thumb_path.is_file().then(|| thumb_path.to_string_lossy().into_owned()),
        size: Some(meta.size as i64),
        width: Some(meta.width as i64),
        height: Some(meta.height as i64),
        duration: Some(meta.duration),
        phash: None,
        colors,
        rating: Some(0),
        source: Some(source_tag.to_string()),
        source_url: None,
        folder_id: None,
        created_at: Some(now),
        file_mtime: saved_mtime,
        generation_session_id: session_id.map(|s| s.to_string()),
        reference_count: 0,
        library_hidden,
    };
    if let Some(clip) = clip {
        if publication.is_some() {
            asset.thumb_path = thumb_path.is_file().then(||paths.thumb_path(&id).to_string_lossy().into_owned());
        }
        asset.name = clip.name;
        asset.origin_path = None;
        asset.duration = Some(clip.duration);
        let mut published = false;
        let saved = db.insert_saved_asset_for_project(&asset, false, None, clip.project_id, |tx| {
            record(tx, &asset)?;
            if let Some(attempt) = publication.as_mut() {attempt.publish()?;}
            else {staged.unwrap().persist_noclobber(&store_path).map_err(|error| error.error)?;published=true;}
            Ok(())
        });
        if let Some(attempt)=publication.as_mut() {
            if let Err(error)=attempt.finish(saved.is_ok()) {tracing::warn!("sequence publication cleanup deferred: {error}");}
        }
        if let Err(error) = saved {
            if published { let _ = fs::remove_file(&store_path); }
            return Err(error);
        }
    } else {
        db.insert_asset(&asset)?;
    }
    link_colors(db, &asset.id, asset.colors.as_deref());
    Ok(asset)
}

/// 把 assets.colors（JSON hex 数组）量化成桶写入 asset_colors（P3）。
/// ingest_file / ingest_generated 共用；colors 为空或量化无桶则跳过。
fn link_colors(db: &Database, id: &str, colors: Option<&str>) {
    let Some(json) = colors else { return };
    let buckets = media::color::colors_to_buckets(json);
    if buckets.is_empty() {
        return;
    }
    if let Err(e) = db.set_asset_colors(id, &buckets) {
        tracing::warn!("link_colors {id}: {e}");
    }
}

/// 递归遍历目录，仅返回图片；生成 provider 的产物扫描保留图片边界。
/// Repair thumbnails from older versions without holding the database lock during reads or decoding.
pub(crate) fn repair_legacy_image_orientation(paths: &LibraryPaths, db: &Database) -> AppResult<usize> {
    const REPAIRED_SUFFIX: &str = ".exif-v1.jpg";
    let marker = paths.thumbnails.join(".image-orientation-v1");
    if marker.is_file() {
        return Ok(0);
    }
    let mut after = String::new();
    let mut repaired = 0;
    let mut retry = false;
    loop {
        let batch = {
            let conn = db.conn.lock().unwrap();
            let mut query = conn.prepare(
                "SELECT a.id,a.store_path,a.thumb_path,e.asset_id IS NOT NULL
                 FROM assets a LEFT JOIN external_assets e ON e.asset_id=a.id
                 WHERE a.id>?1 AND a.store_path IS NOT NULL AND lower(a.ext) IN ('jpg','jpeg','png','webp')
                 AND (a.thumb_path NOT LIKE '%' || ?2 OR (a.thumb_path IS NULL AND e.asset_id IS NULL))
                 AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)
                 AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id)
                 ORDER BY a.id LIMIT 128",
            )?;
            let rows = query.query_map(rusqlite::params![after, REPAIRED_SUFFIX], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, bool>(3)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let Some((last_id, _, _, _)) = batch.last() else { break };
        after = last_id.clone();
        for (id, stored, thumb, external) in batch {
            let result = (|| -> AppResult<bool> {
                let original = Path::new(&stored);
                let before = fs::metadata(original)?;
                if !before.is_file() || !media::orientation::has_non_identity_orientation(original) {
                    return Ok(false);
                }
                if external {
                    // Connected cards with a persisted thumbnail do not request a new one.
                    let updated = db.ensure_connected_preview(paths, &id)?;
                    return Ok(updated.is_some_and(|asset| asset.thumb_path != thumb));
                }
                let modified = before.modified()?;
                let image = media::orientation::decode_oriented(original)?;
                let staged = tempfile::Builder::new()
                    .prefix("oriented-")
                    .suffix(REPAIRED_SUFFIX)
                    .tempfile_in(&paths.thumbnails)?;
                media::thumb::generate_from_image(&image, staged.path(), 480)?;

                let conn = db.conn.lock().unwrap();
                let tx = conn.unchecked_transaction()?;
                let current = fs::metadata(original)?;
                if current.modified()? != modified || current.len() != before.len() {
                    return Err(AppError::Media("原件已变化，稍后重试缩略图修复".into()));
                }
                // A new path also refreshes previews already loaded by the WebView.
                let changed = tx.execute(
                    "UPDATE assets SET width=?4,height=?5,thumb_path=?6
                     WHERE id=?1 AND store_path=?2 AND thumb_path IS ?3
                     AND NOT EXISTS(SELECT 1 FROM external_assets WHERE asset_id=?1)
                     AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=?1)
                     AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=?1)",
                    rusqlite::params![id, stored, thumb, image.width(), image.height(), staged.path().to_string_lossy()],
                )?;
                if changed == 0 {
                    retry = true;
                    return Ok(false);
                }
                let (file, published) = staged.keep().map_err(|error| error.error)?;
                drop(file);
                if let Err(error) = tx.commit() {
                    let _ = fs::remove_file(published);
                    return Err(error.into());
                }
                Ok(true)
            })();
            match result {
                Ok(true) => repaired += 1,
                Ok(false) => {},
                Err(error) => {
                    retry = true;
                    tracing::debug!(asset_id = %id, "image orientation repair will retry: {error}");
                }
            }
        }
    }
    if !retry {
        if let Err(error) = fs::OpenOptions::new().write(true).create_new(true).open(marker) {
            if error.kind() != std::io::ErrorKind::AlreadyExists {
                tracing::debug!("could not record image orientation repair: {error}");
            }
        }
    }
    Ok(repaired)
}

pub fn walk_images(dir: &Path) -> Vec<PathBuf> {
    walk_supported(dir, false)
}

pub fn walk_media(dir: &Path) -> Vec<PathBuf> {
    walk_supported(dir, true)
}

fn walk_supported(dir: &Path, include_videos: bool) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        if let Ok(entries) = fs::read_dir(&d) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                } else if let Some(ext) = p.extension().and_then(|x| x.to_str()) {
                    if media::is_image_ext(ext) || (include_videos && (media::probe::is_video(ext) || media::audio::is_audio(ext) || crate::core::text_documents::is_text(ext))) {
                        out.push(p);
                    }
                }
            }
        }
    }
    out
}

/// 导入目录下所有媒体，返回成功入库的资产（含字节相同的已有资产）。
pub fn ingest_dir(paths: &LibraryPaths, db: &Database, dir: &Path) -> AppResult<Vec<Asset>> {
    let mut assets = Vec::new();
    for p in walk_media(dir) {
        match ingest_file(paths, db, &p) {
            Ok(a) => assets.push(a),
            Err(e) => tracing::warn!("ingest failed for {}: {e}", p.display()),
        }
    }
    Ok(assets)
}

/// 浏览器扩展已经在浏览器登录态内取到图片字节；桌面端只负责落临时文件并走标准入库。
/// 这条路径避免桌面端二次下载丢失 Cookie / 授权头 / 页面会话。
const MAX_DOWNLOAD_BYTES: u64 = 50 * 1024 * 1024;
const IMAGE_ACCEPT: &str = "image/avif,image/webp,image/apng,image/*,*/*;q=0.8";

/// 浏览器扩展已经在浏览器登录态内取到图片字节；桌面端只负责落临时文件并走标准入库。
/// 这条路径避免桌面端二次下载丢失 Cookie / 授权头 / 系统代理（Pinterest 等站必需）。
pub fn ingest_from_bytes(
    paths: &LibraryPaths,
    db: &Database,
    bytes: &[u8],
    source_url: &str,
    file_name: Option<&str>,
    content_type: Option<&str>,
    source: &str,
) -> AppResult<Asset> {
    ingest_from_bytes_with_classification(paths, db, bytes, source_url, file_name, content_type, source, true)
}

pub(crate) fn ingest_from_bytes_with_classification(
    paths: &LibraryPaths, db: &Database, bytes: &[u8], source_url: &str,
    file_name: Option<&str>, content_type: Option<&str>, source: &str, automatic: bool,
) -> AppResult<Asset> {
    let dedup = if source_url.is_empty() { Deduplication::Exact } else { Deduplication::Similar };
    ingest_uploaded_image(paths, db, bytes, source_url, file_name, content_type, source, automatic, dedup)
}

pub(crate) fn ingest_annotation_from_bytes(
    paths: &LibraryPaths, db: &Database, bytes: &[u8], file_name: &str, screenshot: bool, annotation: Option<&str>,
) -> AppResult<Asset> {
    let source = if screenshot { "screenshot" } else { "annotation" };
    let dedup = annotation.map_or(Deduplication::Exact, |payload| Deduplication::Annotation { source, payload });
    ingest_uploaded_image(paths, db, bytes, "", Some(file_name), None, source, true, dedup)
}

fn ingest_uploaded_image(
    paths: &LibraryPaths, db: &Database, bytes: &[u8], source_url: &str,
    file_name: Option<&str>, content_type: Option<&str>, source: &str, automatic: bool, dedup: Deduplication<'_>,
) -> AppResult<Asset> {
    if bytes.is_empty() {
        return Err(AppError::Media("extension uploaded an empty image".into()));
    }
    if bytes.len() as u64 > MAX_DOWNLOAD_BYTES {
        return Err(AppError::Media(format!(
            "extension upload exceeds {} MiB limit",
            MAX_DOWNLOAD_BYTES / 1024 / 1024
        )));
    }

    // URL、文件名和 Content-Type 都可能撒谎（拖拽页面链接时甚至会返回 HTML）。
    // 以实际字节能否解码为准，同时用真实格式决定库内扩展名。
    let ext = uploaded_image_extension(bytes, content_type)?;
    let safe_stem = file_name
        .and_then(|name| Path::new(name).file_stem().and_then(|s| s.to_str()))
        .map(|stem| {
            stem.chars()
                .filter(|c| !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
                .take(80)
                .collect::<String>()
        })
        .filter(|stem| !stem.trim().is_empty())
        .unwrap_or_else(|| "extension-image".to_string());

    let tmp_dir = std::env::temp_dir().join(format!("bowerbird-upload-{}", Ulid::new()));
    fs::create_dir_all(&tmp_dir)?;
    let source_path = tmp_dir.join(format!("{safe_stem}.{ext}"));
    fs::write(&source_path, bytes)?;

    let result = (|| -> AppResult<Asset> {
        let mut asset = ingest_file_with_dedup(paths, db, &source_path, dedup, automatic)?;
        if matches!(dedup, Deduplication::Annotation { .. }) { return Ok(asset); }
        let has_temporary_origin =
            asset.origin_path.as_deref() == Some(source_path.to_string_lossy().as_ref());
        // An identical screenshot reuses the existing asset without replacing its provenance.
        if source == "screenshot" && !has_temporary_origin { return Ok(asset); }
        let conn = db.conn.lock().unwrap();
        // Also remove an existing duplicate from the pending queue; its manual
        // tag is delivered by the capture retry journal using the same asset ID.
        if !automatic { conn.execute("DELETE FROM local_auto_classification_pending WHERE asset_id=?1", [&asset.id])?; }
        if has_temporary_origin {
            conn.execute(
                "UPDATE assets SET source=?1, source_url=?2, origin_path=NULL WHERE id=?3",
                rusqlite::params![source, source_url, asset.id],
            )?;
            asset.origin_path = None;
        } else {
            conn.execute(
                "UPDATE assets SET source=?1, source_url=?2 WHERE id=?3",
                rusqlite::params![source, source_url, asset.id],
            )?;
        }
        asset.source = Some(source.to_string());
        asset.source_url = Some(source_url.to_string());
        Ok(asset)
    })();
    let _ = fs::remove_dir_all(&tmp_dir);
    result
}

fn uploaded_image_extension(bytes: &[u8], content_type: Option<&str>) -> AppResult<&'static str> {
    if media::heic::is_heic(bytes) { return Ok("heic"); }
    let is_svg = content_type
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("image/svg+xml"));
    if is_svg {
        let text = std::str::from_utf8(bytes)
            .map_err(|_| AppError::Media("browser returned invalid SVG bytes".into()))?;
        if text.trim_start().starts_with("<svg") || text.contains("<svg") {
            return Ok("svg");
        }
        return Err(AppError::Media(
            "browser response says SVG but contains no SVG".into(),
        ));
    }

    let format = image::guess_format(bytes).map_err(|_| {
        AppError::Media("browser returned content that is not a supported image".into())
    })?;
    let ext = match format {
        image::ImageFormat::Jpeg => "jpg",
        image::ImageFormat::Png => "png",
        image::ImageFormat::WebP => "webp",
        image::ImageFormat::Gif => "gif",
        image::ImageFormat::Bmp => "bmp",
        _ => {
            return Err(AppError::Media(format!(
                "browser returned unsupported image format: {format:?}"
            )))
        }
    };
    let decoded = image::load_from_memory_with_format(bytes, format)
        .map_err(|error| AppError::Media(format!("browser returned undecodable image: {error}")))?;
    let (width, height) = (decoded.width() as u64, decoded.height() as u64);
    if width > 32_768 || height > 32_768 || width.saturating_mul(height) > 100_000_000 {
        return Err(AppError::Media(format!(
            "browser image dimensions too large: {width}x{height}"
        )));
    }
    Ok(ext)
}

/// 下载扩展采集的图，按实际内容识别格式后走统一 ingest 流水线。
pub async fn ingest_from_url(
    paths: &LibraryPaths,
    db: &Database,
    url: &str,
    source_url: Option<&str>,
) -> AppResult<Asset> {
    let resp = tokio::time::timeout(Duration::from_secs(30), download_response(url, source_url, IMAGE_ACCEPT))
        .await.map_err(|_| AppError::Media("图片下载超时，请重新采集".into()))??;
    if !resp.status().is_success() {
        return Err(AppError::Media(format!(
            "download {url} status {}",
            resp.status()
        )));
    }
    validate_remote_url(resp.url().as_str())?;
    if resp
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|size| size > MAX_DOWNLOAD_BYTES)
    {
        return Err(AppError::Media(format!(
            "download exceeds {} MiB limit",
            MAX_DOWNLOAD_BYTES / 1024 / 1024
        )));
    }
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let mut bytes = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| AppError::Media(format!("read body: {e}")))?;
        if bytes.len() as u64 + chunk.len() as u64 > MAX_DOWNLOAD_BYTES {
            return Err(AppError::Media(format!(
                "download exceeds {} MiB limit",
                MAX_DOWNLOAD_BYTES / 1024 / 1024
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    let ext = downloaded_image_extension(content_type.as_deref(), &bytes)?;
    let source_path = std::env::temp_dir().join(format!("bowerbird-{}.{}", Ulid::new(), ext));
    fs::write(&source_path, &bytes)?;

    let ingested = ingest_new_file(paths, db, &source_path);
    let source_path_text = source_path.to_string_lossy().into_owned();
    let _ = fs::remove_file(&source_path);
    let mut asset = ingested?;
    let has_temporary_origin = asset.origin_path.as_deref() == Some(source_path_text.as_str());
    // 标记来源为 extension + source_url。
    let source_url = source_url.filter(|value| is_http_url(value)).unwrap_or(url);
    {
        let conn = db.conn.lock().unwrap();
        if has_temporary_origin {
            conn.execute(
                "UPDATE assets SET source='extension', source_url=?1, origin_path=NULL WHERE id=?2",
                rusqlite::params![source_url, asset.id],
            )?;
            asset.origin_path = None;
        } else {
            conn.execute(
                "UPDATE assets SET source='extension', source_url=?1 WHERE id=?2",
                rusqlite::params![source_url, asset.id],
            )?;
        }
    }
    asset.source = Some("extension".to_string());
    asset.source_url = Some(source_url.to_string());
    Ok(asset)
}

// Resolve, reject mixed/non-public DNS answers, and pin the entire connection to
// the approved addresses. Repeat for each redirect; a proxy must not resolve instead.
pub(crate) async fn download_response(raw: &str, source_url: Option<&str>, accept: &str) -> AppResult<reqwest::Response> {
    let mut url = reqwest::Url::parse(raw).map_err(|_| AppError::Media("图片地址无效".into()))?;
    for _ in 0..6 {
        validate_remote_url(url.as_str())?;
        let host = url.host_str().unwrap().trim_matches(['[', ']']);
        let port = url.port_or_known_default().unwrap();
        let addresses: Vec<SocketAddr> = tokio::net::lookup_host((host, port)).await?.collect();
        if !public_addresses(&addresses) {
            return Err(AppError::Media("图片地址未指向公网服务".into()));
        }
        let client = reqwest::Client::builder().no_proxy().resolve_to_addrs(host, &addresses)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(30))
            .build().map_err(|error| AppError::Media(error.to_string()))?;
        let mut request = client.get(url.clone())
            .header(USER_AGENT, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Bowerbird/0.1")
            .header(ACCEPT, accept);
        if let Some(referer) = source_url.filter(|value| is_http_url(value)) {
            request = request.header(REFERER, referer);
        }
        let response = request.send().await.map_err(|error| AppError::Media(error.without_url().to_string()))?;
        if !response.status().is_redirection() { return Ok(response); }
        url = response.headers().get(reqwest::header::LOCATION)
            .and_then(|header| header.to_str().ok())
            .and_then(|location| url.join(location).ok())
            .ok_or_else(|| AppError::Media("图片跳转地址无效".into()))?;
    }
    Err(AppError::Media("图片地址跳转次数过多".into()))
}

fn public_addresses(addresses: &[SocketAddr]) -> bool {
    !addresses.is_empty() && addresses.iter().all(|address| public_ip(address.ip()))
}

fn downloaded_image_extension(content_type: Option<&str>, bytes: &[u8]) -> AppResult<&'static str> {
    if media::heic::is_heic(bytes) { return Ok("heic"); }
    if content_type.is_some_and(|value| {
        value
            .split(';')
            .next()
            .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("image/svg+xml"))
    }) {
        return Ok("svg");
    }
    let format = image::guess_format(bytes)
        .map_err(|_| AppError::Media("download is not a supported image".to_string()))?;
    match format {
        image::ImageFormat::Jpeg => Ok("jpg"),
        image::ImageFormat::Png => Ok("png"),
        image::ImageFormat::WebP => Ok("webp"),
        image::ImageFormat::Gif => Ok("gif"),
        image::ImageFormat::Bmp => Ok("bmp"),
        image::ImageFormat::Tiff => Ok("tiff"),
        _ => Err(AppError::Media(format!(
            "unsupported downloaded image format: {format:?}"
        ))),
    }
}

fn validate_remote_url(value: &str) -> AppResult<()> {
    if is_safe_remote_url(value) {
        Ok(())
    } else {
        Err(AppError::Media(
            "unsafe or invalid download url".to_string(),
        ))
    }
}

fn is_http_url(value: &str) -> bool {
    reqwest::Url::parse(value)
        .ok()
        .is_some_and(|url| matches!(url.scheme(), "http" | "https"))
}

fn is_safe_remote_url(value: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.eq_ignore_ascii_case("localhost") || host.ends_with(".localhost") {
        return false;
    }
    let ip_host = host
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host);
    ip_host.parse::<IpAddr>().map(public_ip).unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::paths::LibraryPaths;
    use crate::db::Database;
    use image::{DynamicImage, ImageBuffer, ImageFormat, Rgb};
    use std::io::Cursor;
    use ulid::Ulid;

    use crate::media::phash::testutil::make_photo_file;

    struct Tmp {
        dir: PathBuf,
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn setup() -> (Tmp, LibraryPaths, Database) {
        let dir = std::env::temp_dir().join(format!("bb-test-{}", Ulid::new()));
        std::fs::create_dir_all(&dir).unwrap();
        let paths = LibraryPaths::init(dir.clone()).unwrap();
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        (Tmp { dir }, paths, db)
    }

    #[test]
    fn managed_ingest_preserves_exif_bytes_and_derives_oriented_media() {
        use crate::media::orientation::tests::{assert_oriented, write_oriented_fixture};

        let (temp, paths, db) = setup();
        let source = temp.dir.join("phone.jpg");
        write_oriented_fixture(&source, 6);
        let original = fs::read(&source).unwrap();
        let asset = ingest_file_with_dedup(&paths, &db, &source, Deduplication::Exact, false).unwrap();
        let asset = db.get_asset(&asset.id).unwrap().unwrap();
        assert_eq!((asset.width, asset.height), (Some(64), Some(96)));
        let thumb = image::open(asset.thumb_path.unwrap()).unwrap();
        assert_oriented(&thumb, 6);
        assert_eq!(fs::read(asset.store_path.unwrap()).unwrap(), original);
        assert_eq!(fs::read(&source).unwrap(), original);
        assert_eq!(ingest_new_file(&paths, &db, &source).unwrap().id, asset.id);
    }

    #[test]
    fn managed_orientation_repair_rebuilds_old_pixels_and_retries_unavailable_originals() {
        use crate::media::orientation::tests::{assert_oriented, write_oriented_fixture};

        let (temp, paths, db) = setup();
        let mut legacy = Vec::new();
        for (extension, orientation) in [("png", 8), ("webp", 3), ("jpg", 1)] {
            let source = temp.dir.join(format!("phone.{extension}"));
            write_oriented_fixture(&source, orientation);
            let asset = ingest_new_file(&paths, &db, &source).unwrap();
            let thumb = asset.thumb_path.as_ref().unwrap();
            let stored = asset.store_path.as_ref().unwrap();
            media::thumb::generate_from_image(&image::open(stored).unwrap(), Path::new(thumb), 480).unwrap();
            db.conn.lock().unwrap().execute(
                "UPDATE assets SET width=96,height=64 WHERE id=?1", [&asset.id],
            ).unwrap();
            legacy.push((asset, fs::read(&source).unwrap(), orientation));
        }
        let offline = legacy[1].0.store_path.as_deref().unwrap();
        fs::remove_file(offline).unwrap();
        assert_eq!(repair_legacy_image_orientation(&paths, &db).unwrap(), 1);
        fs::write(offline, &legacy[1].1).unwrap();
        assert_eq!(repair_legacy_image_orientation(&paths, &db).unwrap(), 1);
        assert_eq!(repair_legacy_image_orientation(&paths, &db).unwrap(), 0);
        for (asset, original, orientation) in legacy {
            let repaired = db.get_asset(&asset.id).unwrap().unwrap();
            assert_eq!(repaired.thumb_path == asset.thumb_path, orientation == 1);
            let expected = if orientation == 8 { (64, 96) } else { (96, 64) };
            assert_eq!((repaired.width, repaired.height), (Some(expected.0), Some(expected.1)));
            assert_oriented(&image::open(repaired.thumb_path.unwrap()).unwrap(), orientation);
            assert_eq!(fs::read(repaired.store_path.unwrap()).unwrap(), original);
        }
    }

    fn make_png(path: &Path, w: u32, h: u32, rgb: [u8; 3]) {
        let img: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_pixel(w, h, Rgb(rgb));
        img.save(path).unwrap();
    }

    /// 带渐变的图（避免纯色图 dHash 退化为全 0）。
    fn make_gradient(path: &Path, seed: u8) {
        let img: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_fn(64, 64, |x, y| {
            Rgb([
                ((x * 4 + seed as u32) % 256) as u8,
                ((y * 4 + seed as u32) % 256) as u8,
                seed,
            ])
        });
        img.save(path).unwrap();
    }

    fn png_bytes(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let image = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(w, h, Rgb(rgb)));
        let mut bytes = Cursor::new(Vec::new());
        image.write_to(&mut bytes, ImageFormat::Png).unwrap();
        bytes.into_inner()
    }

    #[test]
    fn generated_file_records_the_stored_copy_timestamp() {
        let (_temp, paths, db) = setup();
        let original = paths.root.join("generated.png");
        make_png(&original, 20, 12, [2, 40, 127]);
        let historical = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        fs::OpenOptions::new().write(true).open(&original).unwrap().set_modified(historical).unwrap();
        let saved = ingest_generated(&paths, &db, &original, Some("run"), "comfy-video").unwrap();
        let stored = db.get_asset(&saved.id).unwrap().unwrap();
        let on_disk = fs::metadata(stored.store_path.unwrap()).unwrap().modified().unwrap()
            .duration_since(UNIX_EPOCH).unwrap().as_secs() as i64;
        assert_eq!(stored.file_mtime, Some(on_disk));
        #[cfg(windows)]
        assert_ne!(stored.file_mtime, stored.created_at);
    }

    #[test]
    fn screenshot_bytes_are_persisted_in_library_and_retry_reuses_asset() {
        let (_tmp, paths, db) = setup();
        let bytes = png_bytes(48, 32, [18, 85, 140]);
        let save = || ingest_from_bytes(&paths, &db, &bytes, "", Some("截图.png"), Some("image/png"), "screenshot").unwrap();
        let first = save();
        let retry = save();
        assert_eq!(first.id, retry.id);
        assert_eq!(db.count_assets(None).unwrap(), 1);
        assert_eq!(first.source.as_deref(), Some("screenshot"));
        assert_eq!(first.origin_path, None);
        assert_eq!(std::fs::read(first.store_path.as_ref().unwrap()).unwrap(), bytes);
        assert!(Path::new(first.store_path.as_ref().unwrap()).starts_with(&paths.root));
    }

    #[test]
    fn simultaneous_captures_resolve_to_one_analysis_target() {
        let (_tmp, paths, db) = setup();
        let bytes = png_bytes(64, 64, [12, 24, 36]);
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            let workers: Vec<_> = (0..4).map(|_| scope.spawn(|| {
                barrier.wait();
                ingest_from_bytes(&paths, &db, &bytes, "https://site.test/source", Some("capture.png"),
                    Some("image/png"), "extension").unwrap().id
            })).collect();
            let ids: Vec<_> = workers.into_iter().map(|worker| worker.join().unwrap()).collect();
            assert!(ids.iter().all(|id| id == &ids[0]));
        });
        assert_eq!(db.count_assets(None).unwrap(), 1);
    }

    #[test]
    fn screenshot_duplicate_keeps_existing_source() {
        let (_tmp, paths, db) = setup();
        let bytes = png_bytes(48, 32, [18, 85, 140]);
        let original = ingest_from_bytes(&paths, &db, &bytes, "https://example.com/original.png", Some("原图.png"), Some("image/png"), "extension").unwrap();
        let screenshot = ingest_from_bytes(&paths, &db, &bytes, "", Some("截图.png"), Some("image/png"), "screenshot").unwrap();
        assert_eq!(screenshot.id, original.id);
        assert_eq!(screenshot.source, original.source);
        assert_eq!(screenshot.source_url, original.source_url);
        assert_eq!(db.get_asset(&original.id).unwrap().unwrap().source_url, original.source_url);
    }

    #[test]
    fn recapture_persists_bytes_when_previous_original_is_missing_removed_or_hidden() {
        for approximate in [true, false] {
            for previous_state in ["missing", "cleaned", "trashed", "hidden", "disconnected", "directory", "null"] {
                let (tmp, mut paths, db) = setup();
                let files = super::super::file_workspace::FileWorkspace::open(
                    tmp.dir.join("files.json"), tmp.dir.join("BowerbirdLibrary"),
                ).unwrap();
                paths.files = Some(std::sync::Arc::new(files));
                let input = make_photo_file(&tmp.dir, "photo.png", 320, 7);
                let bytes = fs::read(&input).unwrap();
                let capture = || {
                    if approximate {
                        ingest_from_bytes(&paths, &db, &bytes, "https://example.com/photo", Some("photo.png"),
                            Some("image/png"), "extension").unwrap()
                    } else {
                        // URL downloads and other byte-exact imports use this same durable entry point.
                        ingest_new_file(&paths, &db, &input).unwrap()
                    }
                };
                let previous = capture();
                let original = previous.store_path.as_ref().unwrap();
                match previous_state {
                    "missing" => fs::remove_file(original).unwrap(),
                    "cleaned" => { db.conn.lock().unwrap().execute(
                        "INSERT INTO removed_missing_asset_originals(asset_id,path) VALUES(?1,?2)",
                        rusqlite::params![previous.id, original],
                    ).unwrap(); }
                    "trashed" => { db.conn.lock().unwrap().execute(
                        "INSERT INTO trashed_asset_originals(asset_id,path,fingerprint) VALUES(?1,?2,?3)",
                        rusqlite::params![previous.id, original, super::super::external_files::fingerprint(Path::new(original)).unwrap()],
                    ).unwrap(); }
                    "hidden" => { db.conn.lock().unwrap().execute(
                        "UPDATE assets SET library_hidden=1 WHERE id=?1", [&previous.id],
                    ).unwrap(); }
                    "disconnected" => { db.conn.lock().unwrap().execute(
                        "INSERT INTO disconnected_library_assets(asset_id) VALUES(?1)", [&previous.id],
                    ).unwrap(); }
                    "directory" => { fs::remove_file(original).unwrap(); fs::create_dir(original).unwrap(); }
                    "null" => { db.conn.lock().unwrap().execute(
                        "UPDATE assets SET store_path=NULL WHERE id=?1", [&previous.id],
                    ).unwrap(); }
                    _ => unreachable!(),
                }
                let retained = serde_json::to_value(db.get_asset(&previous.id).unwrap()).unwrap();
                assert!(db.reusable_capture_asset(&previous.id, original).unwrap().is_none());
                let captured = capture();
                assert_ne!(captured.id, previous.id, "{approximate}/{previous_state}");
                assert_eq!(fs::read(captured.store_path.as_ref().unwrap()).unwrap(), bytes);
                assert!(Path::new(captured.store_path.as_ref().unwrap()).starts_with(
                    paths.files.as_ref().unwrap().ensure_root().unwrap().join("收集箱")));
                assert_eq!(capture().id, captured.id);
                assert_eq!(serde_json::to_value(db.get_asset(&previous.id).unwrap()).unwrap(), retained);
                let conn = db.conn.lock().unwrap();
                for (state, table) in [("cleaned", "removed_missing_asset_originals"), ("trashed", "trashed_asset_originals")] {
                    let count: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE asset_id=?1"),
                        [&previous.id], |row| row.get(0)).unwrap();
                    assert_eq!(count, i64::from(previous_state == state));
                }
            }
        }
    }

    #[test]
    fn capture_rechecks_selected_original_path_before_reuse() {
        let (tmp, paths, db) = setup();
        let original = make_photo_file(&tmp.dir, "original.png", 320, 7);
        let first = ingest_new_file(&paths, &db, &original).unwrap();
        let previous_path = first.store_path.as_deref().unwrap();
        assert!(db.reusable_capture_asset(&first.id, previous_path).unwrap().is_some());
        let current_path = tmp.dir.join("current.png");
        fs::copy(previous_path, &current_path).unwrap();
        db.conn.lock().unwrap().execute("UPDATE assets SET store_path=?2 WHERE id=?1",
            rusqlite::params![first.id, current_path.to_string_lossy()]).unwrap();
        assert!(db.reusable_capture_asset(&first.id, previous_path).unwrap().is_none());
        let captured = ingest_new_file(&paths, &db, &original).unwrap();
        assert_eq!(captured.id, first.id);
        assert_eq!(Path::new(captured.store_path.as_deref().unwrap()), current_path);
    }

    #[test]
    fn approximate_capture_skips_a_missing_larger_match_and_keeps_the_readable_one() {
        let (tmp, paths, db) = setup();
        let full = make_photo_file(&tmp.dir, "large.png", 640, 42);
        let first = ingest_new_file(&paths, &db, &full).unwrap();
        let smaller = tmp.dir.join("smaller.png");
        image::open(&full).unwrap().resize_exact(160,160,image::imageops::FilterType::Lanczos3).save(&smaller).unwrap();
        let second = ingest_new_file(&paths, &db, &smaller).unwrap();
        assert_ne!(first.id, second.id);
        let hash = second.phash.as_deref().unwrap();
        assert_eq!(db.find_asset_by_phash(hash).unwrap().unwrap().id, first.id);
        fs::remove_file(first.store_path.as_ref().unwrap()).unwrap();
        assert_eq!(db.find_asset_by_phash(hash).unwrap().unwrap().id, second.id);
        let captured = ingest_from_bytes(&paths,&db,&fs::read(smaller).unwrap(),
            "https://example.com/photo",None,Some("image/png"),"extension").unwrap();
        assert_eq!(captured.id, second.id);
    }

    #[test]
    fn uploaded_bytes_use_real_format_and_extension_source() {
        let (_tmp, paths, db) = setup();
        let bytes = png_bytes(32, 24, [12, 34, 56]);

        let asset = ingest_from_bytes(
            &paths,
            &db,
            &bytes,
            "https://example.com/image-without-extension",
            Some("claimed.webp"),
            Some("image/webp"),
            "extension",
        )
        .unwrap();

        assert_eq!(asset.ext.as_deref(), Some("png"));
        assert_eq!(asset.width, Some(32));
        assert_eq!(asset.height, Some(24));
        assert_eq!(asset.source.as_deref(), Some("extension"));
        assert_eq!(asset.origin_path, None);
        assert_eq!(
            asset.source_url.as_deref(),
            Some("https://example.com/image-without-extension")
        );
        assert!(asset
            .store_path
            .as_deref()
            .is_some_and(|path| path.ends_with(".png")));
        assert_eq!(db.count_assets(None).unwrap(), 1);
    }

    #[test]
    #[ignore = "requires ffmpeg on PATH (fixture generation + poster extraction); no provider"]
    fn generated_video_ingest_probes_short_clip_and_real_poster() {
        let (_tmp, paths, db) = setup();
        let source = paths.root.join("short.mp4");
        let mut command = crate::media::tools::command(crate::media::tools::resolve(crate::media::tools::Tool::Ffmpeg).unwrap());
        #[cfg(target_os = "windows")]
        { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
        let output = command.args(["-y", "-f", "lavfi", "-i", "color=c=red:s=120x240:r=25", "-t", "0.4", "-pix_fmt", "yuv420p"])
            .arg(&source).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        let asset = ingest_generated(&paths, &db, &source, Some("video-session"), "jimeng").unwrap();
        assert_eq!(asset.ext.as_deref(), Some("mp4"));
        assert_eq!((asset.width, asset.height), (Some(120), Some(240)));
        assert!((asset.duration.unwrap() - 0.4).abs() < 0.05);
        let poster = image::open(asset.thumb_path.as_deref().unwrap()).unwrap();
        assert!(poster.width() <= 480 && poster.height() <= 480);
        assert!(asset.colors.is_some());
        assert_eq!(asset.source.as_deref(), Some("jimeng"));
        assert_eq!(asset.generation_session_id.as_deref(), Some("video-session"));
        let bad = paths.root.join("broken.mp4");
        std::fs::write(&bad, b"not a video").unwrap();
        assert!(ingest_generated(&paths, &db, &bad, Some("video-session"), "jimeng").is_err());
        assert_eq!(db.count_assets(None).unwrap(), 1);
    }

    /// 干净机器回归：本机没有 ffmpeg/ffprobe（显式指向不存在路径，禁止回退搜索）时，
    /// 生成视频仍能完成入库——宽高/时长来自进程内 mp4 解析，缩略图缺失落 None。
    #[test]
    fn generated_video_ingests_without_local_ffmpeg() {
        std::env::set_var("BOWERBIRD_FFMPEG_BINARY", "/nonexistent/bb-test-ffmpeg");
        std::env::set_var("BOWERBIRD_FFPROBE_BINARY", "/nonexistent/bb-test-ffprobe");
        let (_tmp, paths, db) = setup();
        let source = paths.root.join("clean-machine.mp4");
        let file = std::fs::File::create(&source).unwrap();
        let mut writer = mp4::Mp4Writer::write_start(
            file,
            &mp4::Mp4Config {
                major_brand: (*b"isom").into(),
                minor_version: 512,
                compatible_brands: vec![(*b"isom").into(), (*b"mp41").into()],
                timescale: 1000,
            },
        )
        .unwrap();
        writer
            .add_track(&mp4::TrackConfig {
                track_type: mp4::TrackType::Video,
                timescale: 1000,
                language: "und".to_string(),
                media_conf: mp4::MediaConfig::AvcConfig(mp4::AvcConfig {
                    width: 320,
                    height: 180,
                    seq_param_set: vec![0x67, 0x42, 0x00, 0x1e],
                    pic_param_set: vec![0x68],
                }),
            })
            .unwrap();
        writer
            .write_sample(
                1,
                &mp4::Mp4Sample {
                    start_time: 0,
                    duration: 5000,
                    rendering_offset: 0,
                    is_sync: true,
                    bytes: mp4::Bytes::new(),
                },
            )
            .unwrap();
        writer.write_end().unwrap();

        let asset = ingest_generated(&paths, &db, &source, Some("video-session"), "jimeng").unwrap();
        assert_eq!((asset.width, asset.height), (Some(320), Some(180)));
        assert!((asset.duration.unwrap() - 5.0).abs() < 1e-6);
        assert_eq!(asset.thumb_path, None);
        assert_eq!(db.count_assets(None).unwrap(), 1);

        std::env::remove_var("BOWERBIRD_FFMPEG_BINARY");
        std::env::remove_var("BOWERBIRD_FFPROBE_BINARY");
    }

    #[test]
    fn uploaded_bytes_reject_empty_html_and_fake_svg() {
        let (_tmp, paths, db) = setup();

        assert!(ingest_from_bytes(
            &paths,
            &db,
            &[],
            "https://example.com/empty",
            None,
            Some("image/png"),
            "extension",
        )
        .is_err());
        assert!(ingest_from_bytes(
            &paths,
            &db,
            b"<!doctype html><title>login</title>",
            "https://example.com/login",
            Some("image.jpg"),
            Some("text/html"),
            "extension",
        )
        .is_err());
        assert!(ingest_from_bytes(
            &paths,
            &db,
            b"not actually svg",
            "https://example.com/fake.svg",
            Some("fake.svg"),
            Some("image/svg+xml"),
            "extension",
        )
        .is_err());
        assert_eq!(db.count_assets(None).unwrap(), 0);
    }

    #[test]
    fn downloaded_format_uses_content_not_url_suffix() {
        let webp_header = b"RIFF\x00\x00\x00\x00WEBP";
        assert_eq!(
            downloaded_image_extension(Some("image/webp"), webp_header).unwrap(),
            "webp"
        );
        assert_eq!(
            downloaded_image_extension(Some("image/svg+xml; charset=utf-8"), b"<svg/>").unwrap(),
            "svg"
        );
        assert!(downloaded_image_extension(Some("text/html"), b"<html></html>").is_err());
    }

    #[test]
    fn remote_url_rejects_local_targets() {
        assert!(!public_addresses(&[]));
        assert!(!public_addresses(&["8.8.8.8:443".parse().unwrap(), "[3fff:fff:ffff::1]:443".parse().unwrap()]));
        assert!(!is_safe_remote_url("https://[3fff::1]/image.png"));
        assert!(!public_addresses(&["8.8.8.8:443".parse().unwrap(), "[::ffff:127.0.0.1]:443".parse().unwrap()]));
        assert!(public_addresses(&["8.8.8.8:443".parse().unwrap()]));
        assert!(is_safe_remote_url("https://sns-webpic-qc.xhscdn.com/a"));
        assert!(!is_safe_remote_url("file:///tmp/a.png"));
        assert!(!is_safe_remote_url("http://localhost/a.png"));
        assert!(!is_safe_remote_url("http://127.0.0.1/a.png"));
        assert!(!is_safe_remote_url("http://192.168.1.2/a.png"));
        assert!(!is_safe_remote_url("http://[::1]/a.png"));
    }

    #[test]
    fn ingest_basic_and_dedupe() {
        let (tmp, paths, db) = setup();
        // 用高熵（照片感）图：纯色图 dHash 会退化为全 0（无法可靠判重，见踩坑「纯色图 dHash 退化」），
        // 低熵保护下不去重；真实素材都是高熵，用照片感图验证去重。
        let img_path = make_photo_file(&tmp.dir, "test.png", 320, 7);

        let asset = ingest_file(&paths, &db, &img_path).unwrap();
        assert_eq!(Path::new(asset.store_path.as_deref().unwrap()), fs::canonicalize(&img_path).unwrap());
        assert_eq!(asset.store_path, asset.origin_path);
        assert!(db.is_external_asset(&asset.id).unwrap());
        assert!(walk_media(&paths.images).is_empty());
        assert_eq!(asset.width, Some(320));
        assert_eq!(asset.height, Some(320));
        assert!(asset.phash.is_some(), "phash should be computed");
        assert_eq!(db.count_assets(None).unwrap(), 1);

        // 缩略图文件应存在
        let thumb = asset.thumb_path.as_deref().unwrap();
        assert!(Path::new(thumb).exists(), "thumb file should exist");

        // 去重：再导入同一张 → 不新增
        assert_eq!(ingest_file(&paths, &db, &img_path).unwrap().id, asset.id);
        assert_eq!(
            db.count_assets(None).unwrap(),
            1,
            "duplicate should be deduped"
        );
    }

    #[test]
    fn local_import_preserves_similar_revisions_and_recovers_missing_files() {
        let (tmp, paths, db) = setup();
        let original = make_photo_file(&tmp.dir, "original.png", 320, 7);
        let first = ingest_file(&paths, &db, &original).unwrap();
        let revised = tmp.dir.join("revised.png");
        let mut image = image::open(&original).unwrap().to_rgb8();
        image.put_pixel(100, 100, image::Rgb([255, 0, 0]));
        image.save(&revised).unwrap();
        let hash = crate::media::phash::compute(&revised).unwrap().unwrap();
        assert_eq!(db.find_asset_by_phash(&hash).unwrap().unwrap().id, first.id,
            "the old approximate importer would discard this revision");
        let second = ingest_file(&paths, &db, &revised).unwrap();
        assert_ne!(first.id, second.id);
        assert_eq!(ingest_file(&paths, &db, &revised).unwrap().id, second.id);
        let bytes = fs::read(&revised).unwrap();
        fs::remove_file(&revised).unwrap();
        assert!(ingest_file(&paths, &db, &revised).is_err());
        fs::write(&revised, bytes).unwrap();
        let restored = ingest_file(&paths, &db, &revised).unwrap();
        assert!(Path::new(restored.store_path.as_ref().unwrap()).is_file());
        assert_eq!(restored.id, second.id);
        assert!(walk_media(&paths.images).is_empty());
    }

    #[test]
    fn connected_svg_keeps_original_as_browser_preview() {
        let (tmp, paths, db) = setup();
        let source = tmp.dir.join("shape.svg");
        let bytes = br#"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="red"/></svg>"#;
        fs::write(&source, bytes).unwrap();
        let asset = ingest_file(&paths, &db, &source).unwrap();
        assert_eq!(asset.ext.as_deref(), Some("svg"));
        assert_eq!(asset.thumb_path, asset.store_path);
        assert_eq!(fs::read(asset.store_path.unwrap()).unwrap(), bytes);
        assert!(walk_media(&paths.images).is_empty());
    }

    #[test]
    fn local_import_rejects_corrupt_images_without_creating_assets() {
        let (tmp, paths, db) = setup();
        let source = tmp.dir.join("broken.png");
        fs::write(&source, b"not an image").unwrap();
        assert!(ingest_file(&paths, &db, &source).is_err());
        assert!(ingest_file(&paths, &db, &tmp.dir.join("missing.png")).is_err());
        assert_eq!(db.count_assets(None).unwrap(), 0);
    }

    /// 报告 bug 的回归：浏览器扩展把同一张图以两种分辨率采集（如 Pinterest 236w 缩略图
    /// 与完整图），精确 phash 相等匹配会漏 → 瀑布流出现两张一样素材。
    /// dHash 阈值去重后：第二张（不同分辨率）应归并到第一张，不新增资产。
    #[test]
    fn same_image_at_different_resolutions_dedupes() {
        let (tmp, paths, db) = setup();
        // 构造一张有真实照片结构（有限带宽纹理，非纯色/渐变，避免低熵退化）的图，
        // 再生成低分辨率的变体。
        let dir = tmp.dir.join("variants");
        std::fs::create_dir_all(&dir).unwrap();
        let full = make_photo_file(&dir, "full.png", 640, 0);
        // 低分辨率变体（模拟浏览器网格缩略图），用与浏览器一致的低通缩放。
        let small_path = dir.join("small.png");
        let small_img = image::open(&full).unwrap().resize_exact(
            236,
            236,
            image::imageops::FilterType::Triangle,
        );
        small_img.save(&small_path).unwrap();

        let first = ingest_file_with_dedup(&paths, &db, &full, Deduplication::Similar, true).unwrap();
        assert_eq!(db.count_assets(None).unwrap(), 1);

        // 导入低清变体：应被模糊去重归并到高分图，不新增。
        let merged = ingest_file_with_dedup(&paths, &db, &small_path, Deduplication::Similar, true).unwrap();
        assert_eq!(
            db.count_assets(None).unwrap(),
            1,
            "同一张图的不同分辨率变体应被去重，只保留 1 条"
        );
        assert_eq!(merged.id, first.id, "应归并到已存在的资产");
    }

    #[test]
    fn ingest_browser_uploaded_bytes() {
        let (tmp, paths, db) = setup();
        let source = tmp.dir.join("browser-source.png");
        make_png(&source, 37, 29, [12, 34, 56]);
        let bytes = std::fs::read(&source).unwrap();

        let asset = ingest_from_bytes(
            &paths,
            &db,
            &bytes,
            "https://example.test/protected/image?id=42",
            Some("captured.png"),
            Some("image/png"),
            "extension",
        )
        .unwrap();

        assert_eq!(asset.name, "captured");
        assert_eq!(asset.source.as_deref(), Some("extension"));
        assert_eq!(asset.origin_path, None);
        assert_eq!(
            asset.source_url.as_deref(),
            Some("https://example.test/protected/image?id=42")
        );
        assert_eq!(asset.width, Some(37));
        assert_eq!(asset.height, Some(29));
        assert!(Path::new(asset.store_path.as_deref().unwrap()).exists());
        assert_eq!(db.count_assets(None).unwrap(), 1);
    }

    #[test]
    fn browser_upload_uses_byte_format_instead_of_name() {
        let (tmp, paths, db) = setup();
        let source = tmp.dir.join("actual.webp");
        make_png(&source, 31, 23, [42, 84, 126]);
        let bytes = std::fs::read(&source).unwrap();

        let asset = ingest_from_bytes(
            &paths,
            &db,
            &bytes,
            "https://example.test/image-without-extension",
            Some("extension-image"),
            Some("application/octet-stream"),
            "extension",
        )
        .unwrap();

        // image::save follows the .webp extension above, so byte sniffing must win over metadata.
        assert_eq!(asset.ext.as_deref(), Some("webp"));
        assert!(asset.store_path.as_deref().unwrap().ends_with(".webp"));
        assert!(Path::new(asset.thumb_path.as_deref().unwrap()).exists());
    }

    #[test]
    fn browser_upload_rejects_html_without_creating_asset() {
        let (_tmp, paths, db) = setup();
        let html = b"<!DOCTYPE html><html><body>not an image</body></html>";

        let error = ingest_from_bytes(
            &paths,
            &db,
            html,
            "https://example.test/page",
            Some("extension-image"),
            Some("text/html; charset=utf-8"),
            "extension",
        )
        .unwrap_err();

        assert!(error.to_string().contains("not a supported image"));
        assert_eq!(db.count_assets(None).unwrap(), 0);
    }

    #[test]
    fn ingest_multiple_different() {
        let (tmp, paths, db) = setup();
        make_gradient(&tmp.dir.join("a.png"), 10);
        make_gradient(&tmp.dir.join("b.png"), 120);
        make_gradient(&tmp.dir.join("c.png"), 200);

        let assets = ingest_dir(&paths, &db, &tmp.dir).unwrap();
        assert_eq!(
            assets.len(),
            3,
            "three distinct images should all be ingested"
        );
        assert_eq!(db.count_assets(None).unwrap(), 3);
    }

    #[test]
    fn first_save_survives_temporary_source_cleanup_and_reuses_saved_original() {
        let (tmp, paths, db) = setup();
        let source = tmp.dir.join("received.png");
        make_png(&source, 37, 29, [12, 34, 56]);
        let bytes = fs::read(&source).unwrap();
        let first = ingest_new_file(&paths, &db, &source).unwrap();
        assert_ne!(first.store_path, first.origin_path);
        assert_eq!(ingest_new_file(&paths, &db, &source).unwrap().id, first.id);
        fs::remove_file(&source).unwrap();
        let stored = Path::new(first.store_path.as_deref().unwrap());
        assert_eq!(fs::read(stored).unwrap(), bytes);
        assert_eq!(ingest_file(&paths, &db, stored).unwrap().id, first.id);
        assert_eq!(walk_media(&paths.images).len(), 1);
    }

    #[test]
    fn delete_removes_db_row_and_files() {
        let (tmp, paths, db) = setup();
        let img_path = tmp.dir.join("del.png");
        make_png(&img_path, 100, 80, [10, 20, 30]);

        let asset = ingest_new_file(&paths, &db, &img_path).unwrap();
        let store = asset.store_path.clone().unwrap();
        let thumb = asset.thumb_path.clone().unwrap();
        assert!(
            Path::new(&store).exists(),
            "store file should exist before delete"
        );
        assert!(
            Path::new(&thumb).exists(),
            "thumb file should exist before delete"
        );

        db.delete_asset(&asset.id).unwrap();

        assert_eq!(db.count_assets(None).unwrap(), 0, "db row should be gone");
        assert!(
            !Path::new(&store).exists(),
            "store file should be physically deleted"
        );
        assert!(
            !Path::new(&thumb).exists(),
            "thumb file should be physically deleted"
        );
    }

    #[test]
    fn set_assets_folder_moves_assets() {
        let (tmp, paths, db) = setup();
        make_gradient(&tmp.dir.join("a.png"), 10);
        make_gradient(&tmp.dir.join("b.png"), 120);
        let a1 = ingest_file(&paths, &db, &tmp.dir.join("a.png")).unwrap();
        let a2 = ingest_file(&paths, &db, &tmp.dir.join("b.png")).unwrap();

        let fid = "01TESTFOLDER".to_string();
        db.create_folder(&fid, "测试", None).unwrap();

        db.set_assets_folder(&[a1.id.clone(), a2.id.clone()], &fid)
            .unwrap();

        let g1 = db.get_asset(&a1.id).unwrap().unwrap();
        let g2 = db.get_asset(&a2.id).unwrap().unwrap();
        assert_eq!(g1.folder_id.as_deref(), Some("01TESTFOLDER"));
        assert_eq!(g2.folder_id.as_deref(), Some("01TESTFOLDER"));
    }

    #[test]
    fn walk_filters_non_images() {
        let (tmp, _paths, _db) = setup();
        for name in ["a.png", "b.jpg", "c.txt", "d.gif", "e.md"] {
            std::fs::write(tmp.dir.join(name), b"x").unwrap();
        }
        let found = walk_images(&tmp.dir);
        let exts: Vec<String> = found
            .iter()
            .filter_map(|p| p.extension().and_then(|e| e.to_str()).map(String::from))
            .collect();
        assert!(exts.contains(&"png".to_string()));
        assert!(exts.contains(&"jpg".to_string()));
        assert!(exts.contains(&"gif".to_string()));
        assert!(!exts.contains(&"txt".to_string()));
        assert!(!exts.contains(&"md".to_string()));
        let media = walk_media(&tmp.dir);
        assert!(media.iter().any(|path| path.ends_with("c.txt")));
        assert!(media.iter().any(|path| path.ends_with("e.md")));
    }
}
