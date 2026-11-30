use super::model::*;
use crate::core::{creative_session_contract::AssetNodePayloadV1, project_canvas};
use crate::error::AppResult;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::json;

pub(super) fn load(conn: &Connection, project: &str, id: &str) -> AppResult<(i64, Document)> {
    let (revision, mut doc, bgm) = conn.query_row(
        "SELECT revision,title,section_node_id,aspect_ratio,fps_num,fps_den,deleted,
            CASE WHEN bgm_asset_id IS NOT NULL THEN json_set(bgm_config_json,'$.assetId',bgm_asset_id) END
         FROM canvas_video_sequences WHERE project_id=?1 AND id=?2",
        params![project, id],
        |row| Ok((row.get(0)?, Document {
            id: id.into(), project_id: project.into(), title: row.get(1)?,
            section_node_id: row.get(2)?, aspect_ratio: row.get(3)?,
            fps_num: row.get(4)?, fps_den: row.get(5)?, deleted: row.get(6)?,
            slots: Vec::new(), bgm: None, voice_clips: Vec::new(),
        }, row.get::<_, Option<String>>(7)?)),
    ).optional()?.ok_or_else(|| invalid("当前项目没有这条播放线"))?;
    doc.voice_clips = super::voice_track::load(conn, id)?;
    doc.bgm = bgm.as_deref().map(serde_json::from_str).transpose()?;
    let mut stmt=conn.prepare("SELECT id,slot_kind,source_node_id,active_take_id,planned_duration_ms,transition_json FROM canvas_video_sequence_slots WHERE sequence_id=?1 ORDER BY ordinal")?;
    let mut rows = stmt.query([id])?;
    let mut takes=conn.prepare("SELECT id,node_id,asset_id,source_version,output_key FROM canvas_video_sequence_takes WHERE slot_id=?1 ORDER BY ordinal")?;
    while let Some(r) = rows.next()? {
        let slot_id: String = r.get(0)?;
        let variants = takes
            .query_map([&slot_id], |r| {
                Ok(Take {
                    id: r.get(0)?,
                    node_id: r.get(1)?,
                    asset_id: r.get(2)?,
                    source_version: r.get(3)?,
                    output_key: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        doc.slots.push(Slot {
            id: slot_id,
            slot_kind: SlotKind::parse(&r.get::<_, String>(1)?)?,
            source_node_id: r.get(2)?,
            active_take_id: r.get(3)?,
            planned_duration_ms: r.get(4)?,
            transition: serde_json::from_str(&r.get::<_, String>(5)?)?,
            takes: variants,
        });
    }
    Ok((revision, doc))
}

pub(super) fn save(tx: &Transaction<'_>, doc: &Document, revision: i64) -> AppResult<()> {
    let now = chrono::Utc::now().timestamp();
    let bgm_config = doc.bgm.as_ref().map(serde_json::to_string).transpose()?
        .unwrap_or_else(|| "{}".to_owned());
    tx.execute("INSERT INTO canvas_video_sequences(id,project_id,title,section_node_id,aspect_ratio,
        fps_num,fps_den,revision,deleted,created_at,updated_at,state_key,bgm_asset_id,bgm_config_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10,?11,?12,json_remove(?13,'$.assetId'))
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,section_node_id=excluded.section_node_id,aspect_ratio=excluded.aspect_ratio,revision=excluded.revision,deleted=excluded.deleted,updated_at=excluded.updated_at,state_key=excluded.state_key,bgm_asset_id=excluded.bgm_asset_id,bgm_config_json=excluded.bgm_config_json",
        params![doc.id,doc.project_id,doc.title,doc.section_node_id,doc.aspect_ratio,doc.fps_num,doc.fps_den,revision,doc.deleted,now,super::id(),
            doc.bgm.as_ref().map(|b| &b.asset_id),bgm_config])?;
    tx.execute(
        "DELETE FROM canvas_video_sequence_slots WHERE sequence_id=?1",
        [&doc.id],
    )?;
    for (order, slot) in doc.slots.iter().enumerate() {
        tx.execute("INSERT INTO canvas_video_sequence_slots(id,sequence_id,ordinal,slot_kind,source_node_id,active_take_id,planned_duration_ms,transition_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",params![slot.id,doc.id,order as i64,slot.slot_kind.key(),slot.source_node_id,slot.active_take_id,slot.planned_duration_ms,serde_json::to_string(&slot.transition)?])?;
        for (order, take) in slot.takes.iter().enumerate() {
            tx.execute("INSERT INTO canvas_video_sequence_takes(id,slot_id,ordinal,node_id,asset_id,source_version,output_key) VALUES(?1,?2,?3,?4,?5,?6,?7)",params![take.id,slot.id,order as i64,take.node_id,take.asset_id,take.source_version,take.output_key])?;
        }
    }
    super::voice_track::save(tx, doc)?;
    project_canvas::touch_canvas_tx(tx, &doc.project_id, now)
}

pub(crate) fn bgm_source(conn: &Connection, project: &str, asset: &str) -> AppResult<(String, i64)> {
    let (ext, duration, version): (Option<String>, Option<f64>, String) = conn.query_row(
        "SELECT a.ext,a.duration,json_array(a.size,a.file_mtime,coalesce(e.fingerprint,f.sha256))
         FROM assets a JOIN project_assets p ON p.asset_id=a.id
         LEFT JOIN external_assets e ON e.asset_id=a.id LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id
         WHERE p.project_id=?1 AND a.id=?2 AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id)
         AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)",
        params![project,asset], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))
    ).optional()?.ok_or_else(||invalid("音频必须来自当前项目中的可用素材"))?;
    if !ext.is_some_and(|ext| crate::media::audio::is_audio(&ext)) {
        return Err(invalid("请选择音频素材"));
    }
    let duration_ms = (duration.unwrap_or_default() * 1000.).round() as i64;
    Ok((version,duration_ms))
}

pub(super) fn asset_version(conn: &Connection, id: &str) -> AppResult<(String, i64)> {
    let row=conn.query_row("SELECT a.ext,a.duration,json_array(a.size,a.file_mtime,coalesce(e.fingerprint,f.sha256)) FROM assets a LEFT JOIN external_assets e ON e.asset_id=a.id LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id WHERE a.id=?1 AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id) AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)",[id],|r|Ok((r.get::<_,Option<String>>(0)?,r.get::<_,Option<f64>>(1)?,r.get::<_,String>(2)?))).optional()?.ok_or_else(||invalid("视频原件已移除"))?;
    if !row.0.is_some_and(|e| crate::media::probe::is_video(&e)) {
        return Err(invalid("镜头需要有效的视频素材"));
    }
    let ms = (row.1.unwrap_or_default() * 1000.).round() as i64;
    if ms < 200 {
        return Err(invalid("视频时长未知或不足 200 毫秒，请重新读取原件"));
    }
    Ok((row.2, ms))
}
pub(super) fn asset_node(
    conn: &Connection,
    project: &str,
    node: &str,
) -> AppResult<(String, AssetNodePayloadV1)> {
    let (asset,payload)=conn.query_row("SELECT asset_id,payload_json FROM canvas_nodes WHERE project_id=?1 AND id=?2 AND kind='asset' AND hidden_at IS NULL AND asset_id IS NOT NULL",params![project,node],|r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()?.ok_or_else(||invalid("项目中没有这张可用的视频卡"))?;
    Ok((asset, serde_json::from_str(&payload)?))
}
pub(super) fn selected<'a>(s: &'a Slot) -> Option<&'a Take> {
    s.takes
        .iter()
        .find(|t| Some(&t.id) == s.active_take_id.as_ref())
}
pub(super) fn take_clip(conn: &Connection, p: &str, t: &Take) -> AppResult<(VideoClip, i64)> {
    let (asset, payload) = asset_node(conn, p, &t.node_id)?;
    let (version, duration) = asset_version(conn, &asset)?;
    if asset != t.asset_id || version != t.source_version {
        return Err(invalid("视频原件版本已变化，请重新选择此素材"));
    }
    let clip = payload
        .video_clip
        .unwrap_or_else(|| VideoClip::full(duration));
    clip.validate(duration)?;
    Ok((clip, duration))
}
pub(super) fn view(
    conn: &Connection,
    doc: &Document,
    revision: i64,
) -> AppResult<SequenceSnapshot> {
    let mut slots = vec![];
    let mut time = 0i64;
    let mut incoming = 0i64;
    let flow = if doc.slots.iter().any(|s| s.slot_kind != SlotKind::Clip) || doc.voice_clips.iter().any(|v| v.voice_node_id.is_some()) {
        let raw: Option<String> = conn
            .query_row(
                "SELECT document_json FROM canvas_workflows WHERE project_id=?1",
                [&doc.project_id],
                |r| r.get(0),
            )
            .optional()?;
        raw.as_deref()
            .map(serde_json::from_str::<serde_json::Value>)
            .transpose()?
    } else {
        None
    };
    for (index, slot) in doc.slots.iter().enumerate() {
        let active = selected(slot);
        let mut media_error = None;
        let clip = match active
            .map(|t| take_clip(conn, &doc.project_id, t))
            .transpose()
        {
            Ok(value) => value.map(|(clip, _)| clip),
            Err(crate::error::AppError::Other(msg)) => {
                media_error = Some(msg);
                None
            }
            Err(err) => return Err(err),
        };
        let card = flow
            .as_ref()
            .and_then(|f| f["nodes"].as_array())
            .and_then(|nodes| {
                nodes
                    .iter()
                    .find(|n| n["id"].as_str() == Some(&slot.source_node_id))
            });
        let prompt = card.and_then(|n| n["prompt"].as_str()).map(str::to_owned);
        let reference_asset_id = card
            .and_then(|n| n["inputs"].as_object())
            .into_iter()
            .flat_map(|inputs| inputs.iter())
            .filter(|(port, _)| {
                matches!(port.as_str(), "image" | "first-frame" | "reference-image")
            })
            .flat_map(|(_, value)| value.as_array().into_iter().flatten())
            .find_map(|input| {
                input["assetId"]
                    .as_str()
                    .or_else(|| input["assetIds"].get(0)?.as_str())
            })
            .map(str::to_owned);
        if clip.is_none() && (slot.slot_kind == SlotKind::Clip || card.is_none()) {
            media_error.get_or_insert_with(|| "镜头引用已失效".to_owned());
        }
        let state = if media_error.is_some() {
            "unavailable"
        } else if clip.is_some() {
            "ready"
        } else {
            "pending"
        };
        let effective = clip
            .as_ref()
            .map_or(slot.planned_duration_ms, VideoClip::effective_ms);
        let overlap = slot.transition.overlap();
        if matches!(slot.transition, Transition::Dissolve { .. })
            && (overlap <= 0 || index + 1 == doc.slots.len())
            || overlap >= effective
            || incoming >= effective
            || incoming.saturating_add(overlap) > effective
        {
            return Err(invalid("叠化时长超过了相邻镜头的可用时间"));
        }
        slots.push(SnapshotSlot {
            slot: slot.clone(),
            primary_node_id: if slot.slot_kind == SlotKind::Clip {
                active.map(|t| t.node_id.clone()).unwrap_or_default()
            } else {
                slot.source_node_id.clone()
            },
            state: state.into(),
            prompt,
            reference_asset_id,
            media_error,
            asset_id: active
                .filter(|_| clip.is_some())
                .map(|t| t.asset_id.clone()),
            clip,
            start_ms: time,
            effective_ms: effective,
        });
        time = time
            .checked_add(effective - overlap)
            .ok_or_else(|| invalid("成片时长超出范围"))?;
        incoming = overlap;
    }
    let latest_export=conn.query_row("SELECT id,status,progress,output_asset_id,output_node_id,error_code,error_message FROM canvas_video_export_jobs WHERE project_id=?1 AND sequence_id=?2 ORDER BY created_at DESC,id DESC LIMIT 1",params![doc.project_id,doc.id],|r|Ok(json!({"id":r.get::<_,String>(0)?,"status":r.get::<_,String>(1)?,"progress":r.get::<_,f64>(2)?,"outputAssetId":r.get::<_,Option<String>>(3)?,"outputNodeId":r.get::<_,Option<String>>(4)?,"errorCode":r.get::<_,Option<String>>(5)?,"errorMessage":r.get::<_,Option<String>>(6)?}))).optional()?;
    Ok(SequenceSnapshot {
        id: doc.id.clone(),
        project_id: doc.project_id.clone(),
        title: doc.title.clone(),
        section_node_id: doc.section_node_id.clone(),
        revision,
        aspect_ratio: doc.aspect_ratio.clone(),
        fps_num: doc.fps_num,
        fps_den: doc.fps_den,
        duration_ms: time,
        bgm: doc.bgm.clone(),
        voice_clips: doc.voice_clips.iter().map(|v| v.snapshot(conn, &doc.project_id, flow.as_ref())).collect::<AppResult<_>>()?,
        slots,
        latest_export,
        loose: doc.deleted,
    })
}
