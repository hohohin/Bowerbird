//! Resolve exact, versioned sequence sources. Called only by an explicit local edit/run.
use super::library::video_frame::{ingest_frame, VideoFrameOrigin};
use crate::core::sequence_render_plan::seconds;
use crate::{
    core::{external_files::fingerprint, ingest, library::Asset, paths::LibraryPaths},
    db::Database,
    error::{AppError, AppResult},
    media::{
        probe,
        tools::{self, Tool},
    },
};
use base64::Engine;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, sync::Arc};
use tauri::State;

fn fail(reason: impl Into<String>) -> AppError {
    AppError::Media(reason.into())
}
#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Boundary {
    First,
    Last,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedFrame {
    data_url: String,
    time_seconds: f64,
}

struct Source {
    asset_id: String,
    path: std::path::PathBuf,
    version: String,
    in_ms: i64,
    out_ms: i64,
}
fn source(db: &Database, project: &str, seq: &str, revision: i64, slot: &str) -> AppResult<Source> {
    let snap = db.sequence_get(project, seq)?;
    if snap.revision != revision {
        return Err(fail("REVISION_CONFLICT：请刷新播放线后重试"));
    }
    let s = snap
        .slots
        .iter()
        .find(|s| s.id == slot)
        .ok_or_else(|| fail("镜头已移除"))?;
    let take = s
        .takes
        .iter()
        .find(|t| Some(&t.id) == s.active_take_id.as_ref())
        .ok_or_else(|| fail("镜头尚未生成"))?;
    let clip = s
        .clip
        .as_ref()
        .ok_or_else(|| fail("镜头原件已经变化或不能读取"))?;
    Ok(Source {
        asset_id: take.asset_id.clone(),
        path: db.resolve_asset_original(&take.asset_id)?,
        version: take.source_version.clone(),
        in_ms: clip.in_ms,
        out_ms: clip.out_ms,
    })
}
pub(super) fn verify_source_version(path: &Path, version: &str, sha: &str) -> AppResult<()> {
    if version.is_empty() {
        return Ok(());
    }
    let fields: Value = serde_json::from_str(version)?;
    let meta = fs::metadata(path)?;
    let known_hash = fields[2].as_str().filter(|value| value.len() == 64);
    let recorded_time = fields[1].as_i64();
    let modified = meta
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|v| v.as_secs() as i64);
    let changed = fields[0].as_u64().is_some_and(|size| size != meta.len())
        || known_hash.is_some_and(|known| !known.eq_ignore_ascii_case(sha))
        || known_hash.is_none() && recorded_time.is_some() && modified != recorded_time;
    if changed {
        return Err(fail("镜头原件已变化，请刷新素材"));
    }
    Ok(())
}
fn check_fingerprint(src: &Source) -> AppResult<String> {
    let sha = fingerprint(&src.path)?;
    verify_source_version(&src.path, &src.version, &sha)?;
    Ok(sha)
}
fn current(
    db: &Database,
    project: &str,
    seq: &str,
    revision: i64,
    slot: &str,
    previous: &Source,
) -> AppResult<()> {
    let active = source(db, project, seq, revision, slot)?;
    if active.version != previous.version
        || active.asset_id != previous.asset_id
        || active.in_ms != previous.in_ms
        || active.out_ms != previous.out_ms
    {
        return Err(fail("镜头已更改，请重试"));
    }
    Ok(())
}
fn choose_frame(times: &str, limit: i64, boundary: Boundary) -> AppResult<(usize, f64)> {
    let mut first = None;
    let mut chosen = None;
    for (index, raw) in times
        .lines()
        .filter_map(|line| line.split(',').next()?.trim().parse::<f64>().ok())
        .enumerate()
    {
        if !raw.is_finite() {
            continue;
        }
        let base = *first.get_or_insert(raw);
        let time = raw - base;
        let us = (time * 1_000_000.).round() as i64;
        let inside = match boundary {
            Boundary::First => us <= limit * 1000,
            Boundary::Last => us < limit * 1000,
        };
        if !inside {
            break;
        }
        chosen = Some((index, time));
    }
    chosen.ok_or_else(|| fail("所选区间没有可读取的显示帧"))
}
fn display_frame(path: &Path, edge: i64, which: Boundary) -> AppResult<(usize, f64)> {
    if edge == 0 && matches!(which, Boundary::First) {
        return Ok((0, 0.));
    }
    let ffprobe = tools::resolve(Tool::Ffprobe)?;
    let meta = tools::command(ffprobe)
        .args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-select_streams",
            "v:0",
            "-show_entries",
            "frame=best_effort_timestamp_time",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()?;
    if !meta.status.success() {
        return Err(fail("本机工具无法读取显示帧时间"));
    }
    choose_frame(&String::from_utf8_lossy(&meta.stdout), edge, which)
}
pub(super) fn first_display_seconds(path: &Path, at_ms: i64) -> AppResult<f64> {
    Ok(display_frame(path, at_ms, Boundary::First)?.1)
}
fn decode_frame(src: &Source, which: Boundary) -> AppResult<(Vec<u8>, f64)> {
    let ffmpeg = tools::resolve(Tool::Ffmpeg)?;
    let edge = match which {
        Boundary::First => src.in_ms,
        Boundary::Last => src.out_ms,
    };
    let (n, t) = display_frame(&src.path, edge, which)?;
    let out = tools::command(ffmpeg)
        .args([
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
        ])
        .arg(&src.path)
        .args([
            "-map",
            "0:v:0",
            "-an",
            "-vf",
            &format!("select=eq(n\\,{n})"),
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-c:v",
            "png",
            "pipe:1",
        ])
        .output()?;
    if !out.status.success() || out.stdout.is_empty() {
        return Err(fail("无法提取裁剪边界显示帧"));
    }
    Ok((out.stdout, t))
}
#[tauri::command]
pub async fn canvas_sequence_boundary_frame(
    db: State<'_, Arc<Database>>,
    paths: State<'_, Arc<LibraryPaths>>,
    project_id: String,
    sequence_id: String,
    revision: i64,
    slot_id: String,
    position: Boundary,
    captured: Option<CapturedFrame>,
) -> AppResult<Asset> {
    let db = db.inner().clone();
    let paths = paths.inner().clone();
    tokio::task::spawn_blocking(move || {
        let src = source(&db, &project_id, &sequence_id, revision, &slot_id)?;
        let sha = check_fingerprint(&src)?;
        let (bytes, time) = if let Some(frame) = captured {
            let target = match position {
                Boundary::First => src.in_ms as f64 / 1000.,
                Boundary::Last => (src.out_ms as f64 - 0.01) / 1000.,
            };
            if !frame.time_seconds.is_finite()
                || (frame.time_seconds - target).abs() > 0.001
                || matches!(position, Boundary::Last)
                    && frame.time_seconds >= src.out_ms as f64 / 1000.
            {
                return Err(fail("截帧位置已过期"));
            }
            let png = frame
                .data_url
                .strip_prefix("data:image/png;base64,")
                .filter(|s| s.len() <= 68_000_000)
                .ok_or_else(|| fail("无效的截帧图像"))?;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(png)
                .map_err(|_| fail("无法还原截帧像素"))?;
            (bytes, frame.time_seconds)
        } else {
            decode_frame(&src, position)?
        };
        if fingerprint(&src.path)? != sha {
            return Err(fail("截帧期间原件发生变化"));
        }
        current(&db, &project_id, &sequence_id, revision, &slot_id, &src)?;
        let destination = paths.for_project(&db, Some(&project_id))?;
        ingest_frame(
            &destination,
            &db,
            &bytes,
            Some("镜头边界.png"),
            &VideoFrameOrigin {
                source_path: src.path.to_string_lossy().into_owned(),
                time,
            },
        )
    })
    .await
    .map_err(|e| fail(e.to_string()))?
}
fn reference_id(project: &str, seq: &str, slot: &str, run: &str) -> AppResult<String> {
    if run.trim().is_empty() || run.len() > 300 {
        return Err(fail("生成运行标识无效"));
    }
    let key = serde_json::to_vec(&(project, seq, slot, run))?;
    Ok(format!("sequence-ref-{:x}", Sha256::digest(key)))
}
fn recovered(db: &Database, id: &str, revision: i64) -> AppResult<Option<Asset>> {
    let raw:Option<String>=db.lock_conn()?.query_row("SELECT payload FROM analyses WHERE asset_id=?1 AND kind='sequence_reference' AND id=?2",params![id,format!("ref:{id}")],|r|r.get(0)).optional()?;
    match raw {
        None => Ok(None),
        Some(raw) => {
            let data: Value = serde_json::from_str(&raw)?;
            if data["revision"].as_i64() != Some(revision) {
                return Err(fail("同一运行已绑定其他序列版本"));
            }
            let output = db.resolve_asset_original(id)?;
            if data["outputSha256"].as_str() != Some(fingerprint(&output)?.as_str()) {
                return Err(fail("已冻结的生成参考文件发生变化"));
            }
            db.get_asset(id)
        }
    }
}
pub(super) fn encode_reference(
    original: &Path,
    output: &Path,
    start: i64,
    end: i64,
) -> AppResult<()> {
    let ff = tools::resolve(Tool::Ffmpeg).map_err(|_| fail("准备指定区间的生成参考需要 FFmpeg"))?;
    let mut command = tools::command(ff);
    let first = first_display_seconds(original, start)?;
    let duration = seconds(end - start);
    let video=format!("settb=AVTB,setpts=PTS-STARTPTS,trim=start={first:.6}:end={},setpts='max(0,PTS-{}/TB)',fps=60:start_time=0:round=up,tpad=stop_mode=clone:stop_duration=1,trim=duration={duration},pad=ceil(iw/2)*2:ceil(ih/2)*2,setsar=1",seconds(end),seconds(start));
    let audio = format!(
        "atrim=start={}:end={},asetpts=PTS-STARTPTS",
        seconds(start),
        seconds(end)
    );
    let result = command
        .args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
        ])
        .arg(original)
        .args([
            "-t",
            &duration,
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-sn",
            "-dn",
            "-vf",
            &video,
            "-af",
            &audio,
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "18",
            "-c:a",
            "aac",
            "-movflags",
            "+faststart",
        ])
        .arg(output)
        .output()?;
    if !result.status.success() {
        return Err(fail("指定区间的视频参考编码失败"));
    }
    Ok(())
}
#[tauri::command]
pub async fn canvas_sequence_prepare_reference(
    db: State<'_, Arc<Database>>,
    paths: State<'_, Arc<LibraryPaths>>,
    project_id: String,
    sequence_id: String,
    revision: i64,
    slot_id: String,
    run_id: String,
) -> AppResult<Asset> {
    let db = db.inner().clone();
    let paths = paths.inner().clone();
    tokio::task::spawn_blocking(move||{
        let id=reference_id(&project_id,&sequence_id,&slot_id,&run_id)?;
        if let Some(ready)=recovered(&db,&id,revision)?{return Ok(ready);}
        let src=source(&db,&project_id,&sequence_id,revision,&slot_id)?;let sha=check_fingerprint(&src)?;
        let scratch=tempfile::Builder::new().prefix("sequence-reference-").tempdir()?;let out=scratch.path().join("reference.mp4");
        encode_reference(&src.path,&out,src.in_ms,src.out_ms)?;
        let result=probe::probe(&out)?;let expected=(src.out_ms-src.in_ms) as f64/1000.;
        if (result.duration-expected).abs()>0.12||fingerprint(&src.path)?!=sha{return Err(fail("参考视频的时长或原件版本发生变化"));}
        current(&db,&project_id,&sequence_id,revision,&slot_id,&src)?;
        let tag=json!({"revision":revision,"sourceAssetId":src.asset_id,"sourceSha256":sha,"outputSha256":fingerprint(&out)?,"inMs":src.in_ms,"outMs":src.out_ms,"slotId":slot_id,"runId":run_id});
        let clip=ingest::GeneratedAudioClip{name:"生成参考片段".into(),duration:result.duration,project_id:None};
        let mut private_paths=(*paths).clone();
        private_paths.destination=Some(paths.root.join(".sequence-references"));
        let saved=ingest::ingest_sequence_video_with(&private_paths,&db,&out,&id,clip,"sequence-reference",true,|tx,_asset|{
            let ok:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM canvas_video_sequences WHERE project_id=?1 AND id=?2 AND revision=?3 AND deleted=0)",params![project_id,sequence_id,revision],|r|r.get(0))?;
            if !ok{return Err(fail("REVISION_CONFLICT：请重新确认生成"));}
            tx.execute("INSERT INTO analyses(id,asset_id,kind,payload,created_at) VALUES(?1,?2,'sequence_reference',?3,strftime('%s','now'))",params![format!("ref:{id}"),id,tag.to_string()])?;Ok(())
        });
        match saved{Ok(asset)=>Ok(asset),Err(err)=>recovered(&db,&id,revision)?.ok_or(err)}
    }).await.map_err(|e|fail(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn canvas_sequence_frame_at_cut_belongs_to_the_following_scene() {
        let stamps = "5.000000\n5.040000\n5.080000\n5.140000\n";
        assert_eq!(choose_frame(stamps, 80, Boundary::Last).unwrap().0, 1);
        assert_eq!(choose_frame(stamps, 80, Boundary::First).unwrap().0, 2);
        assert_eq!(choose_frame(stamps, 160, Boundary::Last).unwrap().0, 3);
    }
    #[test]
    fn canvas_sequence_reference_identity_is_immutable_per_slot_run() {
        assert_eq!(
            reference_id("p", "s", "a", "r").unwrap(),
            reference_id("p", "s", "a", "r").unwrap()
        );
        assert_ne!(
            reference_id("p", "s", "a", "r").unwrap(),
            reference_id("p", "s", "b", "r").unwrap()
        );
    }
}
