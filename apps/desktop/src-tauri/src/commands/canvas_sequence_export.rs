use super::local_install::spawn_managed;
use crate::{
    core::{
        canvas_sequence::{SequenceSnapshot, VideoClip},
        creative_session_contract::{CreativeNodeKind, CreativeNodeRole},
        external_files::fingerprint,
        ingest,
        paths::LibraryPaths,
        project_canvas::{insert_node_tx, touch_canvas_tx, NewCanvasNode},
        sequence_render_plan::{seconds, MediaPlan, PlanBgm, PlanVoiceClip, Preset, Segment},
    },
    db::Database,
    error::{AppError, AppResult},
    media::{
        probe,
        tools::{self, Tool},
    },
};
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use serde_json::json;
use std::{
    collections::HashMap,
    fs,
    io::{BufReader, Read},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State};

fn fail(text: impl Into<String>) -> AppError {
    AppError::Media(text.into())
}
fn now() -> i64 {
    Utc::now().timestamp()
}
const JOB_FIELDS:&str="id,origin_project_id,sequence_id,sequence_revision,status,progress,output_asset_id,output_node_id,error_code,error_message";
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportStatus {
    job_id: String,
    project_id: String,
    sequence_id: String,
    sequence_revision: i64,
    status: String,
    progress: f64,
    asset_id: Option<String>,
    node_id: Option<String>,
    error_code: Option<String>,
    error_message: Option<String>,
}
fn status(db: &Database, project: &str, id: &str) -> AppResult<ExportStatus> {
    db.lock_conn()?.query_row(&format!("SELECT {JOB_FIELDS} FROM canvas_video_export_jobs WHERE origin_project_id=?1 AND id=?2"),params![project,id],
        |r|Ok(ExportStatus{job_id:r.get(0)?,project_id:r.get(1)?,sequence_id:r.get(2)?,sequence_revision:r.get(3)?,status:r.get(4)?,
        progress:r.get(5)?,asset_id:r.get(6)?,node_id:r.get(7)?,error_code:r.get(8)?,error_message:r.get(9)?})).optional()?.ok_or_else(||fail("导出任务不存在"))
}
fn emit(app: &AppHandle, db: &Database, project: &str, id: &str) {
    if let Ok(value) = status(db, project, id) {
        let _ = app.emit("canvas-sequence://export-progress", value);
    }
}

fn voice_source(db: &Database, project: &str, asset: &str, expected_version: &str, freeze: bool)
    -> AppResult<(PathBuf, i64, Option<String>)> {
    let (version, duration) = crate::core::canvas_sequence::bgm_source(&*db.lock_conn()?, project, asset)?;
    if version != expected_version { return Err(fail("旁白原件版本已变化")); }
    let path = db.resolve_asset_original(asset)?;
    if !freeze {
        // The resolver checks readability. Compare the registered size and modification time
        // without reading the recording, even when the library already has a SHA-256.
        let fields: serde_json::Value = serde_json::from_str(&version)?;
        let meta = fs::metadata(&path)?;
        let mtime = meta.modified()?.duration_since(std::time::UNIX_EPOCH).ok().map(|v| v.as_secs() as i64);
        if fields[0].as_u64().is_some_and(|size| size != meta.len())
            || fields[1].as_i64().is_some_and(|t| Some(t) != mtime) {
            return Err(fail("旁白原件版本已变化"));
        }
        return Ok((path, duration, None));
    }
    let hash = fingerprint(&path)?;
    super::canvas_sequence_media::verify_source_version(&path, &version, &hash)?;
    Ok((path, duration, Some(hash)))
}

fn normalize_even_dimensions(w: u32, h: u32) -> Option<(u32, u32)> {
    if w < 2 || h < 2 {
        return None;
    }
    let scale = (8192.0 / f64::from(w.max(h))).min(1.0);
    let even = |n: u32| ((n / 2) * 2).clamp(2, 8192);
    Some((even((f64::from(w) * scale) as u32), even((f64::from(h) * scale) as u32)))
}

fn default_resolution(db: &Database, snap: &SequenceSnapshot) -> (u32, u32) {
    for slot in &snap.slots {
        let Some(id) = slot.asset_id.as_deref().or(slot.reference_asset_id.as_deref()) else {
            continue;
        };
        let dimensions = db.get_asset(id).ok().flatten().and_then(|asset| {
            normalize_even_dimensions(
                u32::try_from(asset.width?).ok()?,
                u32::try_from(asset.height?).ok()?,
            )
        });
        if let Some(dimensions) = dimensions {
            return dimensions;
        }
        if slot.asset_id.is_some() {
            if let Some(dimensions) = db.resolve_asset_original(id).ok()
                .and_then(|path| probe::probe(&path).ok())
                .and_then(|meta| normalize_even_dimensions(meta.width, meta.height))
            {
                return dimensions;
            }
        }
    }
    match snap.aspect_ratio.as_str() {
        "9:16" => (720, 1280),
        "1:1" => (720, 720),
        "4:3" => (960, 720),
        "3:4" => (720, 960),
        _ => (1280, 720),
    }
}

pub(super) fn prepare_plan(
    db: &Database,
    project: &str,
    sequence: &str,
    preset: Option<Preset>,
    freeze: bool,
) -> AppResult<MediaPlan> {
    let snap = db.sequence_get(project, sequence)?;
    let output = preset.unwrap_or_else(|| {
        let (width, height) = default_resolution(db, &snap);
        Preset {
            width,
            height,
            fps: snap.fps_num as f64 / snap.fps_den as f64,
            crf: 22,
            include_placeholder_fallback: false,
        }
    });
    output.validate()?;
    let mut segments = Vec::with_capacity(snap.slots.len());
    let mut hashes: HashMap<PathBuf, String> = HashMap::new();
    for (i, s) in snap.slots.iter().enumerate() {
        if s.state == "unavailable" {
            return Err(fail(
                s.media_error.as_deref().unwrap_or("原件已变化或无法读取"),
            ));
        }
        let asset = s.asset_id.as_deref();
        let mut poster = None;
        if asset.is_none() {
            if let Some(id) = s.reference_asset_id.as_deref() {
                poster = Some(db.resolve_asset_original(id)?);
            }
        }
        let path = asset.map(|id| db.resolve_asset_original(id)).transpose()?;
        let take = s
            .takes
            .iter()
            .find(|t| Some(&t.id) == s.active_take_id.as_ref());
        let version = take.map(|t| t.source_version.clone()).unwrap_or_default();
        let mut hash = None;
        if freeze {
            if let Some(input) = path.as_ref().or(poster.as_ref()) {
                let bytes = match hashes.get(input) {
                    Some(existing) => existing.clone(),
                    None => {
                        let h = fingerprint(input)?;
                        hashes.insert(input.clone(), h.clone());
                        h
                    }
                };
                if path.is_some() {
                    super::canvas_sequence_media::verify_source_version(input, &version, &bytes)?;
                }
                hash = Some(bytes);
            }
        }
        let clip = s
            .clip
            .clone()
            .unwrap_or_else(|| VideoClip::full(s.planned_duration_ms));
        let title = clip
            .beat_label
            .clone()
            .or_else(|| s.prompt.as_deref().map(|v| v.chars().take(80).collect()))
            .or_else(|| asset.and_then(|id| db.get_asset(id).ok().flatten().map(|a| a.name)))
            .unwrap_or_else(|| format!("待生成镜头 {}", i + 1));
        segments.push(Segment {
            slot_id: s.id.clone(),
            node_id: s.primary_node_id.clone(),
            asset_id: s.asset_id.clone(),
            title,
            path,
            version,
            sha256: hash,
            poster_path: poster,
            in_ms: clip.in_ms,
            out_ms: clip.out_ms,
            speed: clip.speed,
            gain: if clip.muted { 0.0 } else { clip.volume },
            fade_in_ms: clip.fade_in_ms,
            fade_out_ms: clip.fade_out_ms,
            start_ms: s.start_ms,
            duration_ms: s.effective_ms,
            overlap_next_ms: s.transition.overlap(),
        });
    }
    let bgm = match snap.bgm {
        Some(settings) => {
            let (version, duration_ms) = crate::core::canvas_sequence::bgm_source(
                &*db.lock_conn()?, project, &settings.asset_id)?;
            settings.validate(duration_ms)?;
            let path = db.resolve_asset_original(&settings.asset_id)?;
            let sha256 = if freeze {
                let hash = fingerprint(&path)?;
                super::canvas_sequence_media::verify_source_version(&path, &version, &hash)?;
                Some(hash)
            } else { None };
            Some(PlanBgm { settings, path, version, duration_ms, sha256 })
        }
        None => None,
    };
    let mut voice_clips = Vec::new();
    let mut voice_sources = HashMap::new();
    for clip in snap.voice_clips {
        if clip.state != "ready" || clip.muted || clip.volume <= 0. || clip.start_ms >= snap.duration_ms {
            continue;
        }
        let (Some(asset), Some(expected_version)) = (clip.asset_id, clip.source_version) else { continue };
        // Multiple blocks can refer to the same original. Resolve and check it once per plan.
        let source = match voice_sources.entry((asset.clone(), expected_version.clone())) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let source = match voice_source(db, project, &asset, &expected_version, freeze) {
                    Ok(source) => Some(source),
                    Err(error @ AppError::Db(_)) => return Err(error),
                    Err(_) => None,
                };
                entry.insert(source)
            }
        };
        let Some((path, source_ms, hash)) = source else { continue };
        let out_ms = clip.out_ms.min(*source_ms).min(clip.in_ms.saturating_add(snap.duration_ms - clip.start_ms));
        if out_ms <= clip.in_ms { continue; }
        voice_clips.push(PlanVoiceClip {
            id: clip.id, asset_id: asset, path: path.clone(), version: expected_version, sha256: hash.clone(),
            start_ms: clip.start_ms, in_ms: clip.in_ms, out_ms, volume: clip.volume, duck_bgm_db: clip.duck_bgm_db,
        });
    }
    let mut plan = MediaPlan {
        project_id: project.into(),
        sequence_id: sequence.into(),
        section_node_id: snap.section_node_id,
        revision: snap.revision,
        title: snap.title,
        preset: output,
        bgm,
        voice_clips,
        duration_ms: 0,
        segments,
    };
    plan.place()?;
    if plan.duration_ms != snap.duration_ms {
        return Err(fail("播放与编辑的时间线不一致"));
    }
    Ok(plan)
}
#[tauri::command]
pub async fn canvas_sequence_preview_plan(
    app: AppHandle,
    db: State<'_, Arc<Database>>,
    project_id: String,
    sequence_id: String,
) -> AppResult<MediaPlan> {
    let db = db.inner().clone();
    let plan = tokio::task::spawn_blocking(move || {
        prepare_plan(&db, &project_id, &sequence_id, None, false)
    }).await.map_err(|error| fail(error.to_string()))??;
    if let Some(bgm) = &plan.bgm {
        app.asset_protocol_scope().allow_file(&bgm.path).map_err(|error| fail(error.to_string()))?;
    }
    for voice in &plan.voice_clips {
        app.asset_protocol_scope().allow_file(&voice.path).map_err(|error| fail(error.to_string()))?;
    }
    Ok(plan)
}
#[tauri::command]
pub fn canvas_sequence_export_status(
    db: State<'_, Arc<Database>>,
    project_id: String,
    job_id: String,
) -> AppResult<ExportStatus> {
    status(&db, &project_id, &job_id)
}
#[tauri::command]
pub fn canvas_sequence_export_cancel(
    app: AppHandle,
    db: State<'_, Arc<Database>>,
    project_id: String,
    job_id: String,
) -> AppResult<ExportStatus> {
    db.lock_conn()?.execute("UPDATE canvas_video_export_jobs SET status='cancelled',updated_at=?3 WHERE id=?1 AND origin_project_id=?2 AND status IN ('queued','running')",params![job_id,project_id,now()])?;
    emit(&app, &db, &project_id, &job_id);
    status(&db, &project_id, &job_id)
}
fn preflight() -> AppResult<()> {
    for tool in [Tool::Ffmpeg, Tool::Ffprobe] {
        tools::resolve(tool).map_err(|_| fail(tools::TOOLS_NOT_READY))?;
    }
    Ok(())
}
fn launch(
    app: AppHandle,
    db: Arc<Database>,
    paths: Arc<LibraryPaths>,
    id: String,
    plan: MediaPlan,
) {
    tauri::async_runtime::spawn_blocking(move || {
        let project = plan.project_id.clone();
        let result = run(&db, &paths, &id, &plan, || emit(&app, &db, &project, &id));
        if result.is_ok() {
            let _ = app.emit("library://assets-changed", ());
            let _ = app.emit(
                "canvas-sequence://updated",
                json!({"projectId":plan.project_id,"sequenceId":plan.sequence_id}),
            );
        }
        if let Err(error) = result {
            if let Ok(c) = db.lock_conn() {
                let _=c.execute("UPDATE canvas_video_export_jobs SET status='failed',error_code='EXPORT_FAILED',error_message=?2,updated_at=?3 WHERE id=?1 AND status IN ('running','queued')",params![id,error.to_string(),now()]);
            }
        }
        emit(&app, &db, &project, &id);
    });
}
fn store_job(db: &Database, id: &str, plan: &MediaPlan) -> AppResult<bool> {
    let json = serde_json::to_string(plan)?;
    let conn = db.lock_conn()?;
    let matches: Option<(String, String)> = conn
        .query_row(
            "SELECT origin_project_id,frozen_plan_json FROM canvas_video_export_jobs WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((project, existing)) = matches {
        if project == plan.project_id && json == existing {
            return Ok(false);
        }
        return Err(fail("同一导出请求的内容已改变"));
    }
    conn.execute("INSERT INTO canvas_video_export_jobs(id,origin_project_id,project_id,sequence_id,sequence_revision,status,progress,frozen_plan_json,created_at,updated_at) VALUES(?1,?2,?2,?3,?4,'queued',0,?5,?6,?6)",params![id,plan.project_id,plan.sequence_id,plan.revision,json,now()])?;
    Ok(true)
}
fn existing_start(
    db: &Database,
    id: &str,
    project: &str,
    sequence: &str,
    preset: &Preset,
) -> AppResult<bool> {
    let raw: Option<String> = db
        .lock_conn()?
        .query_row(
            "SELECT frozen_plan_json FROM canvas_video_export_jobs WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(false);
    };
    let prior: MediaPlan = serde_json::from_str(&raw)?;
    if prior.project_id != project || prior.sequence_id != sequence || prior.preset != *preset {
        return Err(fail("同一导出请求的目标或输出规格已改变"));
    }
    Ok(true)
}
fn job_key(request: Option<&str>) -> AppResult<String> {
    match request {
        None => Ok(ulid::Ulid::new().to_string()),
        Some(value) => {
            let parsed = uuid::Uuid::parse_str(value).map_err(|_| fail("导出请求标识无效"))?;
            Ok(parsed.simple().to_string())
        }
    }
}
#[tauri::command]
pub async fn canvas_sequence_export_start(
    app: AppHandle,
    db: State<'_, Arc<Database>>,
    paths: State<'_, Arc<LibraryPaths>>,
    project_id: String,
    sequence_id: String,
    preset: Preset,
    request_id: Option<String>,
) -> AppResult<String> {
    let db = db.inner().clone();
    let paths = paths.inner().clone();
    let id = job_key(request_id.as_deref())?;
    tokio::task::spawn_blocking(move || {
        if existing_start(&db, &id, &project_id, &sequence_id, &preset)? {
            return Ok(id);
        }
        preflight()?;
        let plan = prepare_plan(&db, &project_id, &sequence_id, Some(preset), true)?;
        let missing = plan.segments.iter().filter(|s| s.path.is_none()).count();
        if missing > 0 && !plan.preset.include_placeholder_fallback {
            return Err(fail(format!(
                "仍有 {missing} 个未生成镜头，请先生成或选择按占位画面导出样片"
            )));
        }
        match store_job(&db, &id, &plan) {
            Ok(true) => launch(app, db, paths, id.clone(), plan),
            Ok(false) => {}
            Err(error) => {
                if !existing_start(&db, &id, &project_id, &sequence_id, &plan.preset)? {
                    return Err(error);
                }
            }
        }
        Ok(id)
    })
    .await
    .map_err(|e| fail(e.to_string()))?
}
fn retry_plan(db: &Database, project: &str, job: &str) -> AppResult<MediaPlan> {
    let raw: String = db.lock_conn()?.query_row(
        "SELECT frozen_plan_json FROM canvas_video_export_jobs
         WHERE id=?1 AND project_id=?2 AND status IN ('failed','interrupted','cancelled')",
        params![job, project],
        |row| row.get(0),
    ).optional()?.ok_or_else(|| fail("只能重试已失败、取消或中断的原项目任务"))?;
    Ok(serde_json::from_str(&raw)?)
}
#[tauri::command]
pub async fn canvas_sequence_export_retry(
    app: AppHandle,
    db: State<'_, Arc<Database>>,
    paths: State<'_, Arc<LibraryPaths>>,
    project_id: String,
    job_id: String,
    request_id: Option<String>,
) -> AppResult<String> {
    let db = db.inner().clone();
    let paths = paths.inner().clone();
    tokio::task::spawn_blocking(move || {
        preflight()?;
        let plan = retry_plan(&db, &project_id, &job_id)?;
        let id = job_key(request_id.as_deref())?;
        if store_job(&db, &id, &plan)? {
            launch(app, db, paths, id.clone(), plan);
        }
        Ok(id)
    }).await.map_err(|error| fail(error.to_string()))?
}
pub fn recover_exports(db: &Database, paths: &LibraryPaths) -> AppResult<()> {
    ingest::recover_sequence_publications(db, paths)?;
    let conn = db.lock_conn()?;
    let mut stmt = conn.prepare("SELECT id FROM canvas_video_export_jobs")?;
    let ids = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    conn.execute("UPDATE canvas_video_export_jobs SET status='interrupted',error_code='INTERRUPTED',error_message='应用退出，可用冻结的原版重试',updated_at=?1 WHERE status IN ('queued','running')",[now()])?;
    drop(conn);
    for id in ids {
        if owned_id(&id) {
            let _ = fs::remove_dir_all(paths.root.join(".sequence-export").join(id));
        }
    }
    Ok(())
}
fn owned_id(id: &str) -> bool {
    (id.len() == 26 || id.len() == 32) && id.bytes().all(|c| c.is_ascii_alphanumeric())
}
fn active_job(db: &Database, id: &str) -> AppResult<bool> {
    Ok(db.lock_conn()?.query_row("SELECT EXISTS(SELECT 1 FROM canvas_video_export_jobs WHERE id=?1 AND status='running' AND project_id IS NOT NULL)",[id],|r|r.get(0))?)
}
pub(super) fn has_audio(path: &Path) -> AppResult<bool> {
    let probe = tools::resolve(Tool::Ffprobe)?;
    let out = tools::command(probe)
        .args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=index",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()?;
    if !out.status.success() {
        return Err(fail("读取源视频音轨失败"));
    }
    Ok(!out.stdout.is_empty())
}
fn run(
    db: &Database,
    paths: &LibraryPaths,
    id: &str,
    plan: &MediaPlan,
    notify: impl Fn(),
) -> AppResult<()> {
    let changed=db.lock_conn()?.execute("UPDATE canvas_video_export_jobs SET status='running',updated_at=?2 WHERE id=?1 AND status='queued' AND project_id IS NOT NULL",params![id,now()])?;
    if changed != 1 {
        return Err(fail("任务已取消或原项目已删除"));
    }
    let root = paths.root.join(".sequence-export");
    fs::create_dir_all(&root)?;
    let directory = root.join(id);
    fs::create_dir(&directory)?;
    let scratch = Scratch(directory);
    let output = scratch.0.join("output.mp4");
    let log_path = paths
        .root
        .join(".sequence-export-logs")
        .join(format!("{id}.log"));
    fs::create_dir_all(log_path.parent().unwrap())?;
    db.lock_conn()?.execute(
        "UPDATE canvas_video_export_jobs SET diagnostic_log_path=?2 WHERE id=?1",
        params![id, log_path.to_string_lossy()],
    )?;
    let ffmpeg = tools::resolve(Tool::Ffmpeg)?;
    let mut command = tools::command(ffmpeg);
    command.current_dir(&scratch.0).args([
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-filter_complex_threads",
        "2",
    ]);
    let mut display_starts = vec![0.; plan.segments.len()];
    let mut audio = Vec::new();
    let mut staged: HashMap<PathBuf, PathBuf> = HashMap::new();
    for (i, s) in plan.segments.iter().enumerate() {
        if !active_job(db, id)? {
            return Err(fail("导出已取消"));
        }
        if let Some(original) = s.path.as_ref().or(s.poster_path.as_ref()) {
            let frozen = if let Some(existing) = staged.get(original) {
                existing.clone()
            } else {
                let file = scratch.0.join(format!(
                    "input-{i}.{}",
                    original
                        .extension()
                        .and_then(|x| x.to_str())
                        .filter(|ext| ext.bytes().all(|c| c.is_ascii_alphanumeric()))
                        .unwrap_or("media")
                ));
                fs::copy(original, &file)?;
                if Some(fingerprint(&file)?).as_ref() != s.sha256.as_ref() {
                    return Err(fail("原件已修改，此冻结版本无法导出"));
                }
                staged.insert(original.clone(), file.clone());
                file
            };
            if s.path.is_some() {
                audio.push(has_audio(&frozen)?);
                display_starts[i] =
                    super::canvas_sequence_media::first_display_seconds(&frozen, s.in_ms)?;
            } else {
                command.args([
                    "-loop",
                    "1",
                    "-framerate",
                    &plan.preset.fps.to_string(),
                    "-t",
                    &seconds(s.duration_ms),
                ]);
                audio.push(false);
            }
            command
                .args(["-protocol_whitelist", "file,pipe", "-i"])
                .arg(frozen);
        } else {
            fs::write(scratch.0.join(format!("caption-{i}.txt")), &s.title)?;
            let dims = format!(
                "color=c=0x252a2e:s={}x{}:r={}:d={}",
                plan.preset.width,
                plan.preset.height,
                plan.preset.fps,
                seconds(s.duration_ms)
            );
            command.args(["-f", "lavfi", "-i", &dims]);
            audio.push(false);
        }
    }
    if let Some(bgm) = &plan.bgm {
        if !active_job(db, id)? { return Err(fail("导出已取消")); }
        let frozen = scratch.0.join("background-audio");
        fs::copy(&bgm.path, &frozen)?;
        if Some(fingerprint(&frozen)?).as_ref() != bgm.sha256.as_ref() {
            return Err(fail("背景音乐原件已修改，此冻结版本无法导出"));
        }
        command.args(["-protocol_whitelist", "file,pipe", "-i"]).arg(frozen);
    }
    let mut staged_voice = HashMap::new();
    for (i, clip) in plan.voice_clips.iter().enumerate() {
        if !active_job(db, id)? { return Err(fail("导出已取消")); }
        let key = (&clip.path, &clip.sha256);
        let frozen = match staged_voice.get(&key) {
            Some(file) => file,
            None => {
                let file = scratch.0.join(format!("voice-{i}"));
                fs::copy(&clip.path, &file).map_err(|e| fail(format!("无法读取冻结的旁白原件：{e}")))?;
                if Some(fingerprint(&file)?).as_ref() != clip.sha256.as_ref() {
                    return Err(fail("旁白原件已修改，此冻结版本无法导出"));
                }
                staged_voice.entry(key).or_insert(file)
            }
        };
        command.args(["-protocol_whitelist", "file,pipe", "-i"]).arg(frozen);
    }
    let graph = plan.filters_at(&audio, &display_starts)?;
    fs::write(scratch.0.join("filters.txt"), graph)?;
    command
        .args([
            "-filter_complex_script",
            "filters.txt",
            "-map",
            "[vout]",
            "-map",
            "[aout]",
        ])
        .args(crate::media::encode::h264_args(ffmpeg, crate::media::encode::H264Profile::Export { crf: plan.preset.crf })?)
        .args([
            "-threads",
            "4",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            "-progress",
            "pipe:1",
            "-nostats",
        ])
        .arg(&output);
    let log = fs::File::create(&log_path)?;
    let mut child = spawn_managed(&mut command, Some(&log))?;
    let mut reader = BufReader::new(fs::File::open(&log_path)?);
    let mut tail = String::new();
    let mut published = Instant::now()
        .checked_sub(Duration::from_secs(1))
        .unwrap_or_else(Instant::now);
    loop {
        if !active_job(db, id)? {
            child.kill_and_wait()?;
            return Err(fail("导出已取消或原项目已删除"));
        }
        let exit = child.try_wait()?;
        if published.elapsed() >= Duration::from_millis(250) || exit.is_some() {
            let mut bytes = Vec::new();
            reader.read_to_end(&mut bytes)?;
            tail.push_str(&String::from_utf8_lossy(&bytes));
            let cut = tail.rfind('\n').map(|n| n + 1).unwrap_or(0);
            let progress = tail[..cut]
                .lines()
                .filter_map(|line| {
                    line.trim()
                        .strip_prefix("out_time_us=")?
                        .parse::<i64>()
                        .ok()
                })
                .last();
            tail.drain(..cut);
            if let Some(us) = progress {
                let amount = (us as f64 / (1000.0 * plan.duration_ms as f64)).clamp(0.0, 0.999);
                db.lock_conn()?.execute("UPDATE canvas_video_export_jobs SET progress=MAX(progress,?2),updated_at=?3 WHERE id=?1 AND status='running'",params![id,amount,now()])?;
                notify();
            }
            published = Instant::now();
        }
        if let Some(exit) = exit {
            if !exit.success() {
                return Err(fail(format!(
                    "FFmpeg 导出失败，请查看诊断日志 {}",
                    log_path.display()
                )));
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    let meta = probe::probe(&output)?;
    if meta.width != plan.preset.width
        || meta.height != plan.preset.height
        || (meta.duration - plan.duration_ms as f64 / 1000.0).abs() > 0.3
    {
        return Err(fail("编码完成，但画幅或成片时长与冻结版本不符"));
    }
    let destination = paths.for_project(db, Some(&plan.project_id))?;
    let asset_id = format!("sequence-{id}");
    let node_id = format!("sequence-output-{id}");
    let title = format!("{} · 导出", plan.title);
    let clip = ingest::GeneratedAudioClip {
        name: title,
        duration: meta.duration,
        project_id: Some(&plan.project_id),
    };
    ingest::ingest_sequence_video_with(
        &destination,
        db,
        &output,
        &asset_id,
        clip,
        "canvas-sequence",
        false,
        |tx, asset| {
            let ok=tx.execute("UPDATE canvas_video_export_jobs SET status='succeeded',progress=1,output_asset_id=?2,updated_at=?3 WHERE id=?1 AND project_id=?4 AND status='running'",params![id,asset.id,now(),plan.project_id])?;
            if ok != 1 {
                return Err(fail("导出已取消或原项目已删除"));
            }
            let anchor = plan
                .section_node_id
                .as_deref()
                .or_else(|| plan.segments.last().map(|s| s.node_id.as_str()));
            let(x,y):(f64,f64)=tx.query_row("SELECT x+width+48,y FROM canvas_nodes WHERE id=?1 AND project_id=?2 AND hidden_at IS NULL",params![anchor,plan.project_id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.unwrap_or((32.,32.));
            let height = 240. * meta.height as f64 / meta.width as f64;
            let payload=json!({"schema_version":1,"snapshot":{"name":asset.name,"width":meta.width,"height":meta.height}}).to_string();
            let node = NewCanvasNode {
                id: node_id.clone(),
                project_id: plan.project_id.clone(),
                thread_id: None,
                kind: CreativeNodeKind::Asset,
                role: Some(CreativeNodeRole::Reference),
                asset_id: Some(asset.id.clone()),
                payload_json: payload,
                x,
                y,
                width: 240.,
                height,
                z_index: 0,
                position_locked: false,
            };
            insert_node_tx(tx, &node, now())?;
            touch_canvas_tx(tx, &plan.project_id, now())?;
            tx.execute(
                "UPDATE canvas_video_export_jobs SET output_node_id=?2 WHERE id=?1",
                params![id, node_id],
            )?;
            Ok(())
        },
    )?;
    Ok(())
}
struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    include!("canvas_sequence_bgm_export_tests.rs");
    include!("canvas_sequence_voice_export_tests.rs");

    #[test]
    fn canvas_sequence_export_normalizes_odd_and_oversized_dimensions() {
        assert_eq!(normalize_even_dimensions(1921, 1081), Some((1920, 1080)));
        assert_eq!(normalize_even_dimensions(16_384, 9217), Some((8192, 4608)));
        assert_eq!(normalize_even_dimensions(2, 16_384), Some((2, 8192)));
        assert_eq!(normalize_even_dimensions(640, 1), None);
    }

    #[test]
    fn canvas_sequence_export_defaults_follow_slots_and_explicit_presets_override() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_project("p", "sequence", "blank:p", "blank:p", "blank").unwrap();
        db.ensure_project_canvas("p").unwrap();
        let temp = tempfile::tempdir().unwrap();
        for (id, width, height) in [("wide", 1920, 1080), ("tall", 720, 1280)] {
            let path = temp.path().join(format!("{id}.mp4"));
            fs::write(&path, include_bytes!("../../tests/fixtures/media/fragmented.mp4")).unwrap();
            let conn = db.lock_conn().unwrap();
            conn.execute(
                "INSERT INTO assets(id,name,ext,store_path,duration,width,height) VALUES (?1,?1,'mp4',?2,1,?3,?4)",
                params![id, path.to_str().unwrap(), width, height],
            ).unwrap();
            conn.execute(
                "INSERT INTO canvas_nodes(id,project_id,kind,asset_id,role,payload_json,x,y,width,height,created_at,updated_at)
                 VALUES(?1,'p','asset',?1,'reference','{\"schema_version\":1,\"snapshot\":{\"name\":\"clip\"}}',0,0,240,135,1,1)",
                [id],
            ).unwrap();
        }
        let created = db.sequence_mutate(&serde_json::from_value(json!({
            "projectId":"p","op":{"type":"create_sequence","nodeIds":["wide","tall"],"aspectRatio":"1:1"}
        })).unwrap()).unwrap();
        let snap = created.snapshot.unwrap();
        let dimensions = |preset: Preset| (preset.width, preset.height);
        let plan = prepare_plan(&db, "p", &snap.id, None, false).unwrap();
        assert_eq!(dimensions(plan.preset), (1920, 1080));
        let explicit = Preset { width: 960, height: 540, fps: 30., crf: 18, include_placeholder_fallback: true };
        let plan = prepare_plan(&db, "p", &snap.id, Some(explicit.clone()), false).unwrap();
        assert_eq!(serde_json::to_value(plan.preset).unwrap(), serde_json::to_value(&explicit).unwrap());
        assert!(prepare_plan(&db, "p", &snap.id, Some(Preset { width: 961, ..explicit }), false).is_err());

        db.sequence_mutate(&serde_json::from_value(json!({
            "projectId":"p","sequenceId":snap.id,"expectedRevision":snap.revision,
            "op":{"type":"reorder_slots","orderedSlotIds":[snap.slots[1].id,snap.slots[0].id]}
        })).unwrap()).unwrap();
        let plan = prepare_plan(&db, "p", &snap.id, None, false).unwrap();
        assert_eq!(dimensions(plan.preset), (720, 1280));

        let mut pending = snap.clone();
        pending.slots[0].state = "pending".into();
        pending.slots[0].asset_id = None;
        assert_eq!(default_resolution(&db, &pending), (720, 1280));
        pending.slots[0].reference_asset_id = Some("wide".into());
        assert_eq!(default_resolution(&db, &pending), (1920, 1080));

        db.lock_conn().unwrap().execute("UPDATE assets SET width=NULL,height=1 WHERE id='wide'", []).unwrap();
        let original = db.resolve_asset_original("wide").unwrap();
        let meta = probe::probe(&original).unwrap();
        assert_eq!(Some(default_resolution(&db, &snap)), normalize_even_dimensions(meta.width, meta.height));
        fs::remove_file(original).unwrap();
        assert_eq!(default_resolution(&db, &snap), (720, 1280));
        pending.slots.pop();
        assert_eq!(default_resolution(&db, &pending), (720, 720));
    }

    #[test]
    #[ignore = "requires FFmpeg and ffprobe"]
    fn canvas_sequence_real_mixed_workflow_receipt_to_final_mp4() {
        let temp = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::init(temp.path().join("library")).unwrap();
        let db = Database::open(&paths.db).unwrap();
        db.migrate().unwrap();
        db.create_project("p", "sequence", "blank:p", "blank:p", "blank")
            .unwrap();
        db.ensure_project_canvas("p").unwrap();
        let ff = tools::resolve(Tool::Ffmpeg).unwrap();
        let install_clip = |id: &str, color: &str| {
            let filename = temp.path().join(format!("{id}.mp4"));
            let exit = tools::command(&ff)
                .args([
                    "-v",
                    "error",
                    "-y",
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("color={color}:s=160x90:r=25:d=0.8"),
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=441:duration=0.8",
                ])
                .args(crate::media::encode::test_h264_args(ff))
                .args([
                    "-c:a",
                    "aac",
                ])
                .arg(&filename)
                .status()
                .unwrap();
            assert!(exit.success());
            let metadata = fs::metadata(&filename).unwrap();
            let mtime = metadata
                .modified()
                .unwrap()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64;
            db.lock_conn().unwrap().execute("INSERT INTO assets(id,name,ext,store_path,duration,size,file_mtime,width,height) VALUES(?1,?1,'mp4',?2,0.8,?3,?4,160,90)",params![id,filename.to_string_lossy(),metadata.len() as i64,mtime]).unwrap();
        };
        install_clip("real-a", "red");
        install_clip("real-b", "blue");
        let conn = db.lock_conn().unwrap();
        for (node, asset) in [("a", "real-a"), ("b", "real-b")] {
            conn.execute("INSERT INTO canvas_nodes(id,project_id,kind,asset_id,role,payload_json,x,y,width,height,created_at,updated_at) VALUES(?1,'p','asset',?2,'reference','{\"schema_version\":1,\"snapshot\":{\"name\":\"shot\"}}',0,0,160,90,1,1)",params![node,asset]).unwrap();
        }
        let card = |id: &str| json!({"id":id,"kind":"comfy-video","provider":"comfy-video","prompt":"衔接运动","x":100,"y":100,"action":"describe","skill":"image-edit","ratio":null,"inputs":{},"outputs":{},"outputPorts":[],"trigger":false,"comfyVideo":{"mode":"frames","seconds":5,"ratio":"auto","resolution":0.8,"endpoint":"http://127.0.0.1:8000"}});
        conn.execute(
            "INSERT INTO canvas_workflows(project_id,revision,document_json)VALUES('p',1,?1)",
            [json!({"schema_version":1,"nodes":[card("generated")],"run":null}).to_string()],
        )
        .unwrap();
        drop(conn);
        let mutate = |args| {
            db.sequence_mutate(&serde_json::from_value(args).unwrap())
                .unwrap()
        };
        let created = mutate(
            json!({"projectId":"p","op":{"type":"create_sequence","slots":[{"slotKind":"clip","primaryNodeId":"a"},{"slotKind":"clip","primaryNodeId":"b"},{"slotKind":"generation","primaryNodeId":"generated","plannedDurationMs":800}]}}),
        );
        let seq = created.sequence_id;
        let first = created.snapshot.unwrap().slots;
        let mut bridge = card("bridge");
        bridge["sequenceInputs"] = json!({"firstFrame":{"projectId":"p","sequenceId":seq,"slotId":first[0].id,"position":"last"},"lastFrame":{"projectId":"p","sequenceId":seq,"slotId":first[1].id,"position":"first"}});
        mutate(
            json!({"projectId":"p","sequenceId":seq,"expectedRevision":created.revision,"op":{"type":"create_bridge","leftSlotId":first[0].id,"rightSlotId":first[1].id,"card":bridge}}),
        );
        let preset = Preset {
            width: 160,
            height: 90,
            fps: 25.,
            crf: 20,
            include_placeholder_fallback: false,
        };
        let before = prepare_plan(&db, "p", &seq, Some(preset.clone()), false).unwrap();
        assert_eq!(
            before.segments.iter().filter(|s| s.path.is_none()).count(),
            2
        );
        let mut flow = crate::core::local_chat_cards::workflow(&db.lock_conn().unwrap(), "p")
            .unwrap()
            .1;
        assert!(flow["run"].is_null());
        // Explicit mock provider completion; no provider API, GPU or Cloud account is contacted.
        install_clip("bridge-product", "lime");
        install_clip("generation-product", "yellow");
        flow["run"] = json!({"id":"confirmed-run","steps":{"bridge":{"status":"done","generatedAssetIds":["bridge-product"]},"generated":{"status":"done","generatedAssetIds":["generation-product"]}}});
        let mut conn = db.lock_conn().unwrap();
        let tx = conn.transaction().unwrap();
        tx.execute(
            "UPDATE canvas_workflows SET revision=revision+1,document_json=?1 WHERE project_id='p'",
            [flow.to_string()],
        )
        .unwrap();
        crate::core::canvas_sequence::sync_outputs_tx(&tx, "p", &flow).unwrap();
        crate::core::canvas_sequence::sync_outputs_tx(&tx, "p", &flow).unwrap();
        tx.commit().unwrap();
        drop(conn);
        let plan = prepare_plan(&db, "p", &seq, Some(preset), true).unwrap();
        assert_eq!(
            plan.segments
                .iter()
                .map(|s| s.asset_id.as_deref().unwrap())
                .collect::<Vec<_>>(),
            vec!["real-a", "bridge-product", "real-b", "generation-product"]
        );
        assert!(plan.segments.iter().all(|s| s.sha256.is_some()));
        assert_eq!(plan.duration_ms, 3200);
        let job = job_key(None).unwrap();
        assert!(store_job(&db, &job, &plan).unwrap());
        run(&db, &paths, &job, &plan, || {}).unwrap();
        let completed = status(&db, "p", &job).unwrap();
        assert_eq!(completed.status, "succeeded");
        assert!(completed.node_id.is_some());
        let output = db
            .resolve_asset_original(&completed.asset_id.unwrap())
            .unwrap();
        let mut pixels = Vec::new();
        for slot in &plan.segments {
            let shot = tools::command(&ff)
                .args(["-v", "error", "-ss", &seconds(slot.start_ms + 400), "-i"])
                .arg(&output)
                .args([
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale=1:1",
                    "-pix_fmt",
                    "rgb24",
                    "-f",
                    "rawvideo",
                    "pipe:1",
                ])
                .output()
                .unwrap();
            assert!(shot.status.success());
            pixels.push(shot.stdout);
        }
        assert!(pixels[0][0] > 230 && pixels[0][2] < 20);
        assert!(pixels[1][1] > 230 && pixels[1][0] < 20);
        assert!(pixels[2][2] > 230 && pixels[2][0] < 20);
        assert!(pixels[3][0] > 230 && pixels[3][1] > 230 && pixels[3][2] < 20);
        if let Some(destination) = std::env::var_os("BOWERBIRD_TEST_MIXED_RESULT") {
            fs::copy(&output, destination).unwrap();
        }
        eprintln!(
            "mixed native sequence {}ms, four observed center pixels {:?}, output node {:?}",
            plan.duration_ms, pixels, completed.node_id
        );
    }

    #[test]
    fn publication_crash_worker() {
        let Some(root) = std::env::var_os("BOWERBIRD_TEST_EXPORT_ROOT") else {
            return;
        };
        let paths = LibraryPaths::init(root.into()).unwrap();
        let db = Database::open(&paths.db).unwrap();
        let (id, raw): (String, String) = db
            .lock_conn()
            .unwrap()
            .query_row(
                "SELECT id,frozen_plan_json FROM canvas_video_export_jobs WHERE status='queued'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        run(
            &db,
            &paths,
            &id,
            &serde_json::from_str(&raw).unwrap(),
            || {},
        )
        .unwrap();
        panic!("parent should kill at pre-commit publication");
    }

    #[test]
    #[ignore = "requires installed FFmpeg/ffprobe and native codecs"]
    fn canvas_sequence_real_export_crash_cancel_retry_and_concurrent_reference() {
        let temp = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::init(temp.path().join("library")).unwrap();
        let db = Database::open(&paths.db).unwrap();
        db.migrate().unwrap();
        db.create_project("p", "test", "blank:p", "blank:p", "blank")
            .unwrap();
        db.ensure_project_canvas("p").unwrap();
        let source = temp.path().join("marker.mp4");
        let ff = tools::resolve(Tool::Ffmpeg).unwrap();
        let status = tools::command(&ff)
            .args([
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=red:s=160x90:r=10:d=0.1",
                "-f",
                "lavfi",
                "-i",
                "color=blue:s=160x90:r=10:d=0.9",
                "-filter_complex",
                "[0:v][1:v]concat=n=2:v=1:a=0",
            ])
            .args(crate::media::encode::test_h264_args(ff))
            .arg(&source)
            .status()
            .unwrap();
        assert!(status.success());
        let inputs: Vec<_> = match std::env::var_os("BOWERBIRD_TEST_SEQUENCE_FIXTURES") {
            Some(folder) => {
                let mut files: Vec<_> = fs::read_dir(folder)
                    .unwrap()
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("mp4"))
                    .collect();
                files.sort();
                assert_eq!(files.len(), 5);
                files
            }
            None => vec![],
        };
        let segments = std::iter::once(&source)
            .chain(inputs.iter())
            .enumerate()
            .map(|(i, path)| Segment {
                slot_id: format!("slot-{i}"),
                node_id: format!("card-{i}"),
                title: format!("shot-{i}"),
                asset_id: Some(format!("source-{i}")),
                path: Some(path.clone()),
                version: String::new(),
                sha256: Some(fingerprint(path).unwrap()),
                poster_path: None,
                in_ms: 41,
                out_ms: 841,
                fade_in_ms: 0,
                fade_out_ms: 0,
                speed: 1.,
                gain: 1.,
                start_ms: 0,
                duration_ms: 800,
                overlap_next_ms: 0,
            })
            .collect();
        let mut plan = MediaPlan {
            project_id: "p".into(),
            sequence_id: "seq".into(),
            revision: 1,
            title: "sequence".into(),
            section_node_id: None,
            preset: Preset {
                width: 160,
                height: 90,
                fps: 25.,
                crf: 18,
                include_placeholder_fallback: false,
            },
            duration_ms: 0,
            bgm: None,
            voice_clips: Vec::new(),
            segments,
        };
        plan.place().unwrap();
        let crash = job_key(None).unwrap();
        assert!(store_job(&db, &crash, &plan).unwrap());
        let marker = temp.path().join("before-commit");
        let mut child = tools::command(&std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::canvas_sequence_export::tests::publication_crash_worker",
                "--nocapture",
            ])
            .env("BOWERBIRD_TEST_EXPORT_ROOT", &paths.root)
            .env("BOWERBIRD_TEST_PAUSE_PUBLISHED", &marker)
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(75);
        while !marker.exists() {
            let exit = child.try_wait().unwrap();
            if exit.is_some() || Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("export process did not reach pre-commit marker: {exit:?}");
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let asset_id = format!("sequence-{crash}");
        let target = paths.asset_store_path(&asset_id, "mp4").unwrap();
        let thumb = paths.thumb_path(&asset_id);
        assert!(target.is_file() && thumb.is_file());
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(db.get_asset(&asset_id).unwrap().is_none());
        recover_exports(&db, &paths).unwrap();
        assert!(
            !target.exists()
                && !thumb.exists()
                && !paths.root.join(".sequence-export").join(&crash).exists()
        );
        assert_eq!(
            super::status(&db, "p", &crash).unwrap().status,
            "interrupted"
        );
        let cancelled = job_key(None).unwrap();
        store_job(&db, &cancelled, &plan).unwrap();
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| run(&db, &paths, &cancelled, &plan, || {}));
            let log = paths
                .root
                .join(".sequence-export-logs")
                .join(format!("{cancelled}.log"));
            let deadline = Instant::now() + Duration::from_secs(40);
            while !log.is_file() {
                assert!(
                    !worker.is_finished() && Instant::now() < deadline,
                    "worker never opened its FFmpeg log"
                );
                std::thread::sleep(Duration::from_millis(2));
            }
            assert_eq!(db.lock_conn().unwrap().execute("UPDATE canvas_video_export_jobs SET status='cancelled' WHERE id=?1 AND status='running'",[&cancelled]).unwrap(),1);
            assert!(worker.join().unwrap().is_err());
        });
        assert!(!paths
            .root
            .join(".sequence-export")
            .join(&cancelled)
            .exists());
        assert!(db
            .get_asset(&format!("sequence-{cancelled}"))
            .unwrap()
            .is_none());
        let raw: String = db
            .lock_conn()
            .unwrap()
            .query_row(
                "SELECT frozen_plan_json FROM canvas_video_export_jobs WHERE id=?1",
                [&crash],
                |r| r.get(0),
            )
            .unwrap();
        let frozen: MediaPlan = serde_json::from_str(&raw).unwrap();
        let retry = job_key(None).unwrap();
        assert!(store_job(&db, &retry, &frozen).unwrap());
        assert!(!store_job(&db, &retry, &frozen).unwrap());
        assert!(existing_start(&db, &retry, "p", "seq", &frozen.preset).unwrap());
        assert!(existing_start(&db, &retry, "other", "seq", &frozen.preset).is_err());
        run(&db, &paths, &retry, &frozen, || {}).unwrap();
        let job = super::status(&db, "p", &retry).unwrap();
        assert_eq!(job.status, "succeeded");
        assert_eq!(job.progress, 1.);
        assert!(job.node_id.is_some());
        let published = db.get_asset(&job.asset_id.unwrap()).unwrap().unwrap();
        let output = PathBuf::from(published.store_path.unwrap());
        assert!(PathBuf::from(published.thumb_path.unwrap()).is_file());
        let pix = |path: &Path| {
            let p = tools::command(&ff)
                .args(["-v", "error", "-i"])
                .arg(path)
                .args([
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale=1:1",
                    "-pix_fmt",
                    "rgb24",
                    "-f",
                    "rawvideo",
                    "pipe:1",
                ])
                .output()
                .unwrap();
            assert!(p.status.success());
            p.stdout
        };
        let reference = temp.path().join("range.mp4");
        super::super::canvas_sequence_media::encode_reference(&source, &reference, 41, 841)
            .unwrap();
        assert!(
            pix(&output)[0] > 225 && pix(&reference)[0] > 225,
            "non-frame-aligned 41ms first frame should be red, not the blue frame at 100ms"
        );
        let private_id = format!("sequence-ref-{}", "a".repeat(64));
        let successes = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..2)
                .map(|_| {
                    scope.spawn(|| {
                        ingest::ingest_sequence_video_with(
                            &paths,
                            &db,
                            &reference,
                            &private_id,
                            ingest::GeneratedAudioClip {
                                name: "reference".into(),
                                duration: 0.8,
                                project_id: None,
                            },
                            "sequence-reference",
                            true,
                            |_, _| Ok(()),
                        )
                    })
                })
                .collect();
            handles
                .into_iter()
                .filter_map(|h| h.join().unwrap().ok())
                .count()
        });
        assert_eq!(successes, 1);
        recover_exports(&db, &paths).unwrap();
        assert!(paths.thumb_path(&private_id).is_file());
        assert!(db.get_asset(&private_id).unwrap().unwrap().library_hidden);
        eprintln!("verified {} real clips, hard-kill before SQLite commit, cancel, immutable retry and concurrent thumbnail ownership",frozen.segments.len());
    }

    #[test]
    fn canvas_sequence_request_identity_is_a_single_safe_directory_component() {
        let id = job_key(Some("b221bdd9-65ca-4eee-a377-e1c1c5fdd168")).unwrap();
        assert!(owned_id(&id));
        assert!(job_key(Some("../other")).is_err());
        assert!(!owned_id("../other"));
    }
}
