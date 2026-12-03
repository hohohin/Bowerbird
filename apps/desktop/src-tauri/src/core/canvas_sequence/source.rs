use super::{
    model::{conflict, invalid},
    EditOp, MutateRequest, SlotKind,
};
use crate::{core::external_files::fingerprint, db::Database, error::AppResult};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::{collections::BTreeSet, fs, path::Path, time::UNIX_EPOCH};

pub(super) struct PreparedSource {
    asset: String,
    stored: Option<String>,
    size: Option<i64>,
    mtime: Option<i64>,
    duration: Option<f64>,
    legacy: Option<LegacyProof>,
}

pub(crate) struct LegacyProof {
    registration: LegacyRegistration,
    disk_mtime: i64,
    sha: String,
}
#[derive(PartialEq)]
struct LegacyRegistration {
    store: String,
    origin: Option<String>,
    size: i64,
    registered_mtime: i64,
    source: String,
    used: bool,
}

fn registration(conn: &Connection, asset: &str) -> AppResult<Option<LegacyRegistration>> {
    Ok(conn
        .query_row(
            "SELECT a.store_path,a.origin_path,a.size,a.file_mtime,a.source,
                EXISTS(SELECT 1 FROM canvas_video_sequence_takes WHERE asset_id=a.id)
         FROM assets a
         WHERE a.id=?1 AND a.store_path IS NOT NULL AND a.size IS NOT NULL
           AND a.file_mtime=a.created_at
           AND a.source IN ('comfy-h3','jimeng','bowerbird-cloud','codex','openai','video-trim')
           AND NOT EXISTS(SELECT 1 FROM external_assets WHERE asset_id=a.id)
           AND NOT EXISTS(SELECT 1 FROM creative_file_fingerprints WHERE asset_id=a.id)",
            [asset],
            |r| {
                Ok(LegacyRegistration {
                    store: r.get(0)?,
                    origin: r.get(1)?,
                    size: r.get(2)?,
                    registered_mtime: r.get(3)?,
                    source: r.get(4)?,
                    used: r.get(5)?,
                })
            },
        )
        .optional()?)
}

#[cfg(windows)]
fn file_identity(file: &fs::File) -> std::io::Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION},
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The open handle outlives this call and info is writable for the complete structure.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(|error| std::io::Error::other(error.to_string()))?;
    Ok((
        info.dwVolumeSerialNumber as u64,
        ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
    ))
}
#[cfg(unix)]
fn file_identity(file: &fs::File) -> std::io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata()?;
    Ok((meta.dev(), meta.ino()))
}
fn file_state(path: &Path) -> std::io::Result<((u64, u64), u64, std::time::SystemTime)> {
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    Ok((file_identity(&file)?, meta.len(), meta.modified()?))
}

// A removed slot can still be restored or exported from an immutable receipt.
fn retained_version(conn: &Connection, asset: &str) -> AppResult<bool> {
    Ok(conn.query_row("SELECT EXISTS(
       SELECT 1 FROM canvas_video_sequence_history h,json_tree(h.undo_json) j WHERE j.key='assetId' AND j.value=?1
       UNION ALL SELECT 1 FROM canvas_video_detached_nodes d,json_tree(d.relation_json) j WHERE j.key='assetId' AND j.value=?1
       UNION ALL SELECT 1 FROM canvas_video_export_jobs x,json_tree(x.frozen_plan_json) j WHERE j.key='assetId' AND j.value=?1)",[asset],|r|r.get(0))?)
}
fn prove_legacy(
    db: &Database,
    asset: &str,
    reg: LegacyRegistration,
) -> AppResult<Option<LegacyProof>> {
    let retry = || invalid("无法确认这段旧生成视频的原件，请重新选择来源");
    let store = Path::new(&reg.store);
    let resolved = db.resolve_asset_original(asset)?;
    if fs::canonicalize(store)? != fs::canonicalize(&resolved)? {
        return Err(retry());
    }
    let stored = file_state(store)?;
    let disk_mtime = stored
        .2
        .duration_since(UNIX_EPOCH)
        .map_err(|_| retry())?
        .as_secs() as i64;
    if stored.1 != reg.size as u64 {
        return Err(retry());
    }
    if disk_mtime == reg.registered_mtime {
        return Ok(None);
    }
    let origin = Path::new(reg.origin.as_deref().ok_or_else(retry)?);
    let original = file_state(origin).map_err(|_| retry())?;
    if reg.used
        || retained_version(&*db.lock_conn()?, asset)?
        || original.0 == stored.0
        || original.1 != stored.1
    {
        return Err(retry());
    }
    let sha = fingerprint(store)?;
    if sha != fingerprint(origin).map_err(|_| retry())?
        || file_state(store)? != stored
        || file_state(origin).map_err(|_| retry())? != original
    {
        return Err(retry());
    }
    Ok(Some(LegacyProof {
        registration: reg,
        disk_mtime,
        sha,
    }))
}

pub(super) fn prepare_durations(
    db: &Database,
    request: &MutateRequest,
) -> AppResult<Vec<PreparedSource>> {
    if let Some(gesture) = &request.gesture_id {
        let recorded=db.lock_conn()?.query_row("SELECT EXISTS(SELECT 1 FROM canvas_video_sequence_gestures WHERE project_id=?1 AND gesture_id=?2)",params![request.project_id,gesture],|r|r.get::<_,bool>(0))?;
        if recorded {
            return Ok(Vec::new());
        } // mutate_tx still verifies the saved request before returning its receipt.
    }
    if let EditOp::AlignSlotToVoice { voice_clip_id } = &request.op {
        let sequence=request.sequence_id.as_deref().ok_or_else(||invalid("请选择需要对齐的播放线"))?;
        let snapshot=db.sequence_get(&request.project_id,sequence)?;
        if request.expected_revision!=Some(snapshot.revision) {return Err(conflict());}
        let voice=snapshot.voice_clips.iter().find(|voice|&voice.id==voice_clip_id)
            .ok_or_else(||invalid("此播放线没有该旁白"))?;
        if voice.state!="ready" {return Err(invalid("旁白音源暂不可用"));}
    }
    let audio_id = match &request.op {
        EditOp::SetBgm { bgm } => Some(&bgm.asset_id),
        EditOp::AttachVoiceClip { asset_id, .. } => asset_id.as_ref(),
        _ => None,
    };
    if let Some(audio_id) = audio_id {
        let (_, duration) = super::bgm_source(&*db.lock_conn()?, &request.project_id, audio_id)?;
        if duration > 0 { return Ok(Vec::new()); }
        let asset = db.get_asset(audio_id)?.ok_or_else(|| invalid("音频素材不存在"))?;
        let path = db.resolve_asset_original(&asset.id)?;
        let before = fs::metadata(&path)?;
        let seconds = crate::media::audio::duration(&path)?;
        let after = fs::metadata(&path)?;
        if before.len() != after.len() || before.modified()? != after.modified()? || db.resolve_asset_original(&asset.id)? != path {
            return Err(conflict());
        }
        return Ok(vec![PreparedSource {
            asset: asset.id, stored: asset.store_path, size: asset.size, mtime: asset.file_mtime,
            duration: Some(seconds), legacy: None,
        }]);
    }
    let mut nodes = BTreeSet::new();
    let mut assets = BTreeSet::new();
    match &request.op {
        EditOp::CreateSequence {
            node_ids, slots, ..
        } => {
            nodes.extend(node_ids.iter().map(String::as_str));
            nodes.extend(
                slots
                    .iter()
                    .filter(|s| s.slot_kind == SlotKind::Clip)
                    .map(|s| s.primary_node_id.as_str()),
            );
        }
        EditOp::AttachAltTake { node_id, .. }
        | EditOp::ReplaceSlotNode { node_id, .. }
        | EditOp::UpdateClipRange { node_id, .. } => {
            nodes.insert(node_id);
        }
        EditOp::InsertSlot {
            primary_node_id,
            slot_kind: SlotKind::Clip,
            ..
        } => {
            nodes.insert(primary_node_id);
        }
        _ => {}
    }
    let adding = !matches!(request.op, EditOp::UpdateClipRange { .. });
    let mut prepared = Vec::new();
    for node in nodes {
        let candidate = db
            .lock_conn()?
            .query_row(
                "SELECT a.id,a.store_path,a.size,a.file_mtime,COALESCE(a.duration,0)<=0
             FROM canvas_nodes n JOIN assets a ON a.id=n.asset_id
             WHERE n.project_id=?1 AND n.id=?2 AND n.kind='asset' AND n.hidden_at IS NULL",
                params![request.project_id, node],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get::<_, bool>(4)?,
                    ))
                },
            )
            .optional()?;
        let Some((asset, stored, size, mtime, unknown)) = candidate else {
            continue;
        };
        if !assets.insert(asset.clone()) {
            continue;
        }
        let legacy = if adding {
            prepare_legacy_source(db, &asset, None)?
        } else {
            None
        };
        let duration = if unknown {
            let file = db.resolve_asset_original(&asset)?;
            let before = fs::metadata(&file)?;
            let seconds = crate::media::probe::probe(&file)?.duration;
            let after = fs::metadata(&file)?;
            if !seconds.is_finite() || seconds <= 0.0 {
                return Err(invalid("未能读取这段视频的时长"));
            }
            if before.len() != after.len()
                || before.modified()? != after.modified()?
                || db.resolve_asset_original(&asset)? != file
            {
                return Err(conflict());
            }
            Some(seconds)
        } else {
            None
        };
        if legacy.is_some() || duration.is_some() {
            prepared.push(PreparedSource {
                asset,
                stored,
                size,
                mtime,
                duration,
                legacy,
            });
        }
    }
    Ok(prepared)
}
pub(super) fn save_durations(conn: &Transaction<'_>, probes: Vec<PreparedSource>) -> AppResult<()> {
    for PreparedSource {
        asset,
        stored,
        size,
        mtime,
        duration,
        legacy,
    } in probes
    {
        if let Some(seconds) = duration {
            let written=conn.execute("UPDATE assets SET duration=?1 WHERE id=?2 AND store_path IS ?3 AND size IS ?4 AND file_mtime IS ?5 AND COALESCE(duration,0)<=0",params![seconds,asset,stored,size,mtime])?;
            if written==0 && !conn.query_row("SELECT EXISTS(SELECT 1 FROM assets WHERE id=?1 AND store_path IS ?2 AND size IS ?3 AND file_mtime IS ?4 AND duration>0)",params![asset,stored,size,mtime],|r|r.get::<_,bool>(0))? {return Err(conflict());}
        }
        if let Some(proof) = legacy {
            save_legacy_source(conn, &asset, &proof)?;
        }
    }
    Ok(())
}

pub(crate) fn prepare_legacy_source(
    db: &Database,
    asset: &str,
    expected_hash: Option<&str>,
) -> AppResult<Option<LegacyProof>> {
    let registration = registration(&*db.lock_conn()?, asset)?;
    let Some(reg) = registration else {
        return Ok(None);
    };
    let proof = prove_legacy(db, asset, reg)?;
    if let (Some(proof), Some(expected)) = (&proof, expected_hash) {
        if proof.sha != expected {
            return Err(conflict());
        }
    }
    Ok(proof)
}
pub(crate) fn save_legacy_source(
    conn: &Transaction<'_>,
    asset: &str,
    proof: &LegacyProof,
) -> AppResult<()> {
    if registration(conn, asset)?.as_ref() != Some(&proof.registration)
        || retained_version(conn, asset)?
    {
        return Err(conflict());
    }
    conn.execute(
        "UPDATE assets SET file_mtime=?2 WHERE id=?1",
        params![asset, proof.disk_mtime],
    )?;
    conn.execute("INSERT INTO creative_file_fingerprints(asset_id,sha256,asset_size,asset_mtime) VALUES(?1,?2,?3,?4)",params![asset,proof.sha,proof.registration.size,proof.disk_mtime])?;
    Ok(())
}
