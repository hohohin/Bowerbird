use super::{
    edit::slot_index,
    model::*,
    nodes::{apply_node, set_clip, NodeEdit},
    storage,
};
use crate::error::{AppError, AppResult};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct VoiceClip {
    pub id: String,
    pub voice_node_id: Option<String>,
    pub asset_id: Option<String>,
    pub linked_slot_id: Option<String>,
    pub start_ms: i64,
    pub in_ms: i64,
    pub out_ms: Option<i64>,
    pub volume: f64,
    pub muted: bool,
    pub duck_bgm_db: f64,
    resolved_job_id: Option<String>,
    card_missing: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotVoiceClip {
    pub id: String,
    pub voice_node_id: Option<String>,
    pub asset_id: Option<String>,
    pub linked_slot_id: Option<String>,
    pub start_ms: i64,
    pub in_ms: i64,
    pub out_ms: i64,
    pub volume: f64,
    pub muted: bool,
    pub duck_bgm_db: f64,
    pub state: String,
    pub source_version: Option<String>,
    pub source_duration_ms: Option<i64>,
}

// A present null restores automatic source length or removes the slot binding.
fn nullable<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceClipPatch {
    pub start_ms: Option<i64>,
    pub in_ms: Option<i64>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub out_ms: Option<Option<i64>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub linked_slot_id: Option<Option<String>>,
    pub volume: Option<f64>,
    pub muted: Option<bool>,
    pub duck_bgm_db: Option<f64>,
}

pub(super) fn load(conn: &Connection, seq: &str) -> AppResult<Vec<VoiceClip>> {
    let mut query = conn.prepare("SELECT id,voice_node_id,asset_id,linked_slot_id,start_ms,in_ms,out_ms,volume,muted,duck_bgm_db,resolved_job_id,card_missing FROM canvas_video_sequence_voice_clips WHERE sequence_id=?1 ORDER BY ordinal")?;
    let clips = query
        .query_map([seq], |r| {
            Ok(VoiceClip {
                id: r.get(0)?,
                voice_node_id: r.get(1)?,
                asset_id: r.get(2)?,
                linked_slot_id: r.get(3)?,
                start_ms: r.get(4)?,
                in_ms: r.get(5)?,
                out_ms: r.get(6)?,
                volume: r.get(7)?,
                muted: r.get(8)?,
                duck_bgm_db: r.get(9)?,
                resolved_job_id: r.get(10)?,
                card_missing: r.get(11)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(clips)
}

pub(super) fn save(tx: &Transaction<'_>, doc: &Document) -> AppResult<()> {
    tx.execute(
        "DELETE FROM canvas_video_sequence_voice_clips WHERE sequence_id=?1",
        [&doc.id],
    )?;
    let mut insert = tx.prepare("INSERT INTO canvas_video_sequence_voice_clips(sequence_id,ordinal,id,voice_node_id,asset_id,linked_slot_id,start_ms,in_ms,out_ms,volume,muted,duck_bgm_db,resolved_job_id,card_missing) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)")?;
    for (i, v) in doc.voice_clips.iter().enumerate() {
        insert.execute(params![
            doc.id,
            i as i64,
            v.id,
            v.voice_node_id,
            v.asset_id,
            v.linked_slot_id,
            v.start_ms,
            v.in_ms,
            v.out_ms,
            v.volume,
            v.muted,
            v.duck_bgm_db,
            v.resolved_job_id,
            v.card_missing
        ])?;
    }
    Ok(())
}

fn card<'a>(flow: Option<&'a Value>, id: &str) -> Option<&'a Value> {
    flow?["nodes"]
        .as_array()?
        .iter()
        .find(|c| c["id"] == id && c["kind"] == "voice")
}

impl VoiceClip {
    pub(super) fn snapshot(
        &self,
        conn: &Connection,
        project: &str,
        flow: Option<&Value>,
    ) -> AppResult<SnapshotVoiceClip> {
        let has_card = self
            .voice_node_id
            .as_ref()
            .is_none_or(|id| card(flow, id).is_some());
        let source = match self.asset_id.as_deref().filter(|_| has_card) {
            Some(asset) => match storage::bgm_source(conn, project, asset) {
                Ok((v, duration)) if duration > 0 => Some((v, duration)),
                Ok(_) | Err(AppError::Other(_)) => None,
                Err(e) => return Err(e),
            },
            None => None,
        };
        let (version, duration) = source.unzip();
        let out_ms = duration.map_or(self.out_ms.unwrap_or(0), |d| {
            self.out_ms.unwrap_or(d).min(d)
        });
        let in_ms = self.in_ms.min(out_ms.saturating_sub(1).max(0));
        let state = if duration.is_some() {
            "ready"
        } else if has_card && self.asset_id.is_none() {
            "pending"
        } else {
            "unavailable"
        };
        Ok(SnapshotVoiceClip {
            id: self.id.clone(),
            voice_node_id: self.voice_node_id.clone(),
            asset_id: self.asset_id.clone(),
            linked_slot_id: self.linked_slot_id.clone(),
            start_ms: self.start_ms,
            in_ms,
            out_ms,
            volume: self.volume,
            muted: self.muted,
            duck_bgm_db: self.duck_bgm_db,
            state: state.into(),
            source_version: version,
            source_duration_ms: duration,
        })
    }

    fn resolve_card(&mut self, conn: &Connection, project: &str, flow: &Value) -> AppResult<bool> {
        let Some(id) = self.voice_node_id.as_deref() else {
            return Ok(false);
        };
        let node = card(Some(flow), id);
        let was_missing = self.card_missing;
        self.card_missing = node.is_none();
        let changed = was_missing != self.card_missing;
        let Some(asset) = node
            .and_then(|n| n.pointer("/outputs/image/assetIds/0"))
            .and_then(Value::as_str)
        else {
            return Ok(changed);
        };
        // Only a published full-speech job for this project can enter the narration track.
        // A job notification alone has neither a committed workflow output nor an audio identity.
        let runs = flow["runs"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(flow.get("run"));
        let mut has_request = false;
        let mut eligible = Vec::new();
        let mut newest_active: Option<&str> = None;
        for run in runs {
            let step = &run["steps"][id];
            let request = &step["voiceRequest"];
            if !request.is_object() || !request["previewKey"].is_null() {
                continue;
            }
            has_request = true;
            let Some(job) = request["jobId"].as_str() else {
                continue;
            };
            if step["status"] == "done" && request["assetId"] == asset {
                if let Some(key) = request["key"].as_str() {
                    eligible.push((job, key));
                }
            }
            if matches!(
                step["status"].as_str(),
                Some("running" | "waiting" | "pending" | "done")
            ) {
                newest_active = newest_active.max(Some(job));
            }
        }
        let expected = eligible.into_iter().max_by_key(|(job, _)| *job);
        if has_request && expected.is_none() {
            return Ok(changed);
        }
        let (job_id, request_key) = expected.unzip();
        let job:Option<String>=conn.query_row(
            "SELECT json_extract(a.payload,'$.id')
             FROM analyses a JOIN project_assets p ON p.asset_id=a.asset_id AND p.project_id=?2
             WHERE a.kind='voice_generation' AND a.asset_id=?1 AND json_extract(a.payload,'$.project')=?2
               AND a.id='voice:' || json_extract(a.payload,'$.id') AND json_extract(a.payload,'$.purpose')='speech'
               AND coalesce(json_extract(a.payload,'$.provider'),'voxcpm2')='voxcpm2'
               AND (?3 IS NULL OR (json_extract(a.payload,'$.id')=?3 AND json_extract(a.payload,'$.request_key')=?4))
             ORDER BY a.id DESC LIMIT 1",
            params![asset,project,job_id,request_key], |r|r.get(0)).optional()?;
        let Some(job) = job else { return Ok(changed) };
        if self
            .resolved_job_id
            .as_ref()
            .is_some_and(|previous| previous >= &job)
            || newest_active.is_some_and(|newer| newer > job.as_str())
        {
            return Ok(changed);
        }
        match storage::bgm_source(conn, project, asset) {
            Ok((_, duration)) if duration > 0 => {}
            Ok(_) | Err(AppError::Other(_)) => return Ok(changed),
            Err(e) => return Err(e),
        }
        self.asset_id = Some(asset.into());
        self.resolved_job_id = Some(job);
        Ok(true)
    }
}

pub(super) fn refresh(tx: &Transaction<'_>, doc: &mut Document, flow: &Value) -> AppResult<bool> {
    let mut changed = false;
    for voice in &mut doc.voice_clips {
        changed |= voice.resolve_card(tx, &doc.project_id, flow)?;
    }
    Ok(changed)
}

pub(super) fn index(doc: &Document, id: &str) -> AppResult<usize> {
    doc.voice_clips
        .iter()
        .position(|v| v.id == id)
        .ok_or_else(|| invalid("此播放线没有该旁白"))
}

pub(super) fn attach(
    tx: &Transaction<'_>,
    doc: &mut Document,
    node: &Option<String>,
    asset: &Option<String>,
    slot: &Option<String>,
    start: i64,
) -> AppResult<()> {
    if node.is_some() == asset.is_some() || start < 0 {
        return Err(invalid("请选择一张配音卡或一个音频素材，并设置有效起点"));
    }
    if let Some(s) = slot {
        slot_index(doc, s)?;
    }
    let mut v = VoiceClip {
        id: super::id(),
        voice_node_id: node.clone(),
        asset_id: asset.clone(),
        linked_slot_id: slot.clone(),
        start_ms: start,
        in_ms: 0,
        out_ms: None,
        volume: 1.,
        muted: false,
        duck_bgm_db: -10.,
        resolved_job_id: None,
        card_missing: false,
    };
    if let Some(node) = node {
        let (_, flow) = crate::core::local_chat_cards::workflow(tx, &doc.project_id)?;
        if card(Some(&flow), node).is_none() {
            return Err(invalid("找不到当前项目的配音卡"));
        }
        v.resolve_card(tx, &doc.project_id, &flow)?;
    } else if let Some(asset) = asset {
        if storage::bgm_source(tx, &doc.project_id, asset)?.1 <= 0 {
            return Err(invalid("无法读取旁白原音频的时长"));
        }
    }
    doc.voice_clips.push(v);
    Ok(())
}

pub(super) fn update(
    tx: &Transaction<'_>,
    doc: &mut Document,
    id: &str,
    p: &VoiceClipPatch,
) -> AppResult<()> {
    let i = index(doc, id)?;
    if let Some(Some(s)) = &p.linked_slot_id {
        slot_index(doc, s)?;
    }
    let v = &mut doc.voice_clips[i];
    if let Some(link) = &p.linked_slot_id {
        v.linked_slot_id = link.clone();
    }
    if let Some(n) = p.start_ms {
        v.start_ms = n;
    }
    if let Some(n) = p.in_ms {
        v.in_ms = n;
    }
    if let Some(n) = p.out_ms {
        v.out_ms = n;
    }
    if let Some(n) = p.volume {
        v.volume = n;
    }
    if let Some(n) = p.duck_bgm_db {
        v.duck_bgm_db = n;
    }
    if let Some(n) = p.muted {
        v.muted = n;
    }
    if v.in_ms < 0
        || v.start_ms < 0
        || !(0.0..=2.0).contains(&v.volume)
        || !(-60.0..=0.).contains(&v.duck_bgm_db)
        || v.out_ms.is_some_and(|end| end <= v.in_ms)
    {
        return Err(invalid("旁白的时间、音量或闪避量无效"));
    }
    if p.in_ms.is_some() || p.out_ms.is_some() {
        let asset = v
            .asset_id
            .as_deref()
            .ok_or_else(|| invalid("旁白还没有生成音频"))?;
        let (_, duration) = storage::bgm_source(tx, &doc.project_id, asset)?;
        if v.in_ms >= duration || v.out_ms.is_some_and(|end| end > duration) {
            return Err(invalid("剪裁超出旁白原音频范围"));
        }
    }
    Ok(())
}

pub(super) fn align(
    tx: &Transaction<'_>,
    doc: &mut Document,
    id: &str,
    changes: &mut Vec<NodeEdit>,
) -> AppResult<()> {
    let v = &doc.voice_clips[index(doc, id)?];
    let (_, flow) = crate::core::local_chat_cards::workflow(tx, &doc.project_id)?;
    let voice = v.snapshot(tx, &doc.project_id, Some(&flow))?;
    if voice.state != "ready" {
        return Err(invalid("旁白音源暂不可用"));
    }
    let duration = voice.out_ms - voice.in_ms;
    let linked = voice
        .linked_slot_id
        .as_deref()
        .ok_or_else(|| invalid("请先为旁白绑定镜头"))?;
    let i = slot_index(doc, linked)?;
    let slot = &mut doc.slots[i];
    if let Some(take) = storage::selected(slot) {
        let (mut clip, source) = storage::take_clip(tx, &doc.project_id, take)?;
        let min = 200.max((200.0 * clip.speed).ceil() as i64);
        let span = ((duration as f64 * clip.speed).round() as i64).max(min);
        clip.out_ms = clip.in_ms.saturating_add(span).min(source);
        let available = clip.effective_ms();
        clip.fade_in_ms = clip.fade_in_ms.min(available);
        clip.fade_out_ms = clip.fade_out_ms.min(available - clip.fade_in_ms);
        return set_clip(tx, &doc.project_id, take, clip, changes);
    }
    let card = flow["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|n| n["id"] == slot.source_node_id)
        .ok_or_else(|| invalid("视频生成卡已移除"))?;
    use super::nodes::DurationField;
    if card["kind"] == "agent" && card["skill"] == "hyperframes" {
        let actual = duration.max(500);
        let before = card.get("targetDurationMs").cloned();
        if before.as_ref().and_then(Value::as_i64) != Some(actual) {
            apply_node(
                tx,
                &doc.project_id,
                NodeEdit::WorkflowDuration {
                    node: slot.source_node_id.clone(),
                    field: DurationField::HyperFramesTarget,
                    before,
                    after: Some(json!(actual)),
                },
                changes,
            )?;
        }
        slot.planned_duration_ms = actual;
        return Ok(());
    }
    let (field, mut config, min, max) = match card["kind"].as_str() {
        Some("comfy-video") => (
            "comfyVideo",
            json!({"endpoint":"http://127.0.0.1:8000","seconds":8,"ratio":"auto","resolution":0.8}),
            1,
            15,
        ),
        Some("generation") if card["generation"]["media"] == "video" => {
            let model = card
                .pointer("/generation/videoOptions/model_version")
                .and_then(Value::as_str)
                .unwrap_or("seedance2.5");
            let (min, max) = match model {
                "seedance2.5" => (4, 30),
                "seedance1.5pro" => (5, 12),
                "seedance1.0fast" => (5, 10),
                _ => (4, 15),
            };
            (
                "videoOptions",
                json!({"kind":"text2video","model_version":"seedance2.5","duration":5,"video_resolution":"720p"}),
                min,
                max,
            )
        }
        _ => return Err(invalid("此卡没有可设置的生成时长")),
    };
    let before = if field == "comfyVideo" {
        card.get(field)
    } else {
        card["generation"].get(field)
    }
    .cloned();
    let time_field = if field == "comfyVideo" {
        "seconds"
    } else {
        "duration"
    };
    let seconds = ((duration.saturating_add(500)) / 1000).clamp(min, max);
    if let Some(original) = &before {
        config = original.clone();
    }
    config[time_field] = json!(seconds);
    if before.as_ref() != Some(&config) {
        apply_node(
            tx,
            &doc.project_id,
            NodeEdit::WorkflowDuration {
                node: slot.source_node_id.clone(),
                field: if field == "comfyVideo" {
                    DurationField::ComfyOptions
                } else {
                    DurationField::SeedanceOptions
                },
                before,
                after: Some(config),
            },
            changes,
        )?;
    }
    slot.planned_duration_ms = seconds * 1000;
    Ok(())
}

// Test registered primary and alias paths after releasing the sequence transaction. Playback and
// export validate the exact original/version when opening it.
pub(super) fn check_originals(
    db: &crate::db::Database,
    snapshots: &mut [SequenceSnapshot],
) -> AppResult<()> {
    let ids: std::collections::BTreeSet<_> = snapshots
        .iter()
        .flat_map(|s| &s.voice_clips)
        .filter(|v| v.state == "ready")
        .filter_map(|v| v.asset_id.as_deref())
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let paths=db.with_canvas_reader(|conn| {
        let mut query=conn.prepare("SELECT store_path FROM assets WHERE id=?1 AND store_path IS NOT NULL UNION SELECT path FROM external_asset_paths WHERE asset_id=?1")?;
        ids.iter().map(|id|Ok((id.to_string(),query.query_map([id],|r|r.get::<_,String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?))).collect::<AppResult<Vec<_>>>()
    })?;
    let missing: std::collections::HashSet<_> = paths
        .into_iter()
        .filter(|(_, paths)| !paths.iter().any(|p| std::path::Path::new(p).is_file()))
        .map(|(id, _)| id)
        .collect();
    for voice in snapshots.iter_mut().flat_map(|s| &mut s.voice_clips) {
        if voice.asset_id.as_ref().is_some_and(|a| missing.contains(a)) {
            voice.state = "unavailable".into();
        }
    }
    Ok(())
}
