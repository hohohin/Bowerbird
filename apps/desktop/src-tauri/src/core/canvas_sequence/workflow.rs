use super::{
    id,
    model::*,
    nodes::{apply_node, video_payload, NodeEdit},
    storage,
};
use crate::{
    core::{
        creative_session_contract::{CreativeNodeKind, CreativeNodeRole},
        project_canvas::NewCanvasNode,
    },
    error::AppResult,
};
use rusqlite::{OptionalExtension, Transaction};
use serde_json::Value;

pub(super) fn create_draft(
    tx: &Transaction<'_>,
    project: &str,
    card: &Value,
    inputs: Value,
    mode: &str,
    changes: &mut Vec<NodeEdit>,
) -> AppResult<String> {
    let id = card["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .ok_or_else(|| invalid("缺少视频卡标识"))?;
    let fields = [
        "id",
        "kind",
        "x",
        "y",
        "action",
        "skill",
        "prompt",
        "ratio",
        "provider",
        "inputs",
        "outputs",
        "outputPorts",
        "trigger",
        "comfyVideo",
        "sequenceInputs",
    ];
    if card
        .as_object()
        .is_none_or(|m| m.keys().any(|k| !fields.contains(&k.as_str())))
        || card["kind"] != "comfy-video"
        || card["provider"] != "comfy-video"
        || card["trigger"] != false
        || card["outputs"] != serde_json::json!({})
        || card["inputs"] != serde_json::json!({})
        || card["outputPorts"] != serde_json::json!([])
        || card["sequenceInputs"] != inputs
        || card["comfyVideo"]["mode"] != mode
        || !(1..=15).contains(&card["comfyVideo"]["seconds"].as_i64().unwrap_or(0))
        || card["prompt"].as_str().is_none_or(|s| s.len() > 16000)
        || card["x"].as_f64().is_none()
        || card["y"].as_f64().is_none()
    {
        return Err(invalid("播放线需要未运行且引用当前镜头的视频草稿"));
    }
    apply_node(
        tx,
        project,
        NodeEdit::WorkflowDraft {
            card: card.clone(),
            added: true,
        },
        changes,
    )?;
    Ok(id.to_owned())
}

pub(super) fn hydrate(
    tx: &Transaction<'_>,
    seq: &mut Document,
    flow: &Value,
    edits: &mut Vec<NodeEdit>,
) -> AppResult<bool> {
    let runs: Vec<&Value> = match flow["runs"].as_array() {
        Some(runs) => runs.iter().collect(),
        None => flow
            .get("run")
            .filter(|r| r.is_object())
            .into_iter()
            .collect(),
    };
    let mut changed = false;
    for slot in &mut seq.slots {
        let sources = flow["nodes"].as_array().into_iter().flatten().filter(|n| {
            let bound = &n["sequenceInputs"]["referenceVideo"];
            let derivative = bound["projectId"].as_str() == Some(&seq.project_id)
                && bound["sequenceId"].as_str() == Some(&seq.id)
                && bound["slotId"].as_str() == Some(&slot.id);
            derivative
                || slot.slot_kind != SlotKind::Clip
                    && n["id"].as_str() == Some(&slot.source_node_id)
        });
        for card in sources {
            let Some(card_id) = card["id"].as_str() else {
                continue;
            };
            let primary = slot.slot_kind != SlotKind::Clip && card_id == slot.source_node_id;
            let mut latest = None;
            let latest_run = runs
                .iter()
                .rposition(|run| run["steps"].get(card_id).is_some());
            for (run_index, run) in runs.iter().enumerate() {
                let Some(run_id) = run["id"].as_str() else {
                    continue;
                };
                let step = &run["steps"][card_id];
                if step["status"] != "done" {
                    continue;
                }
                let mut output: Vec<&str> = step["generatedAssetIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                if output.is_empty() {
                    output.extend(step["assetId"].as_str());
                }
                if output.is_empty() {
                    output.extend(
                        step["agentOutputs"]["image"]["assetIds"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str),
                    );
                }
                // Native H3/Seedance completes the step and saves the node's concrete output in the same workflow revision.
                // Only the last run can claim this mutable node field; archived runs need their own frozen output.
                if output.is_empty() && latest_run == Some(run_index) {
                    output.extend(
                        card["outputs"]["image"]["assetIds"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str),
                    );
                }
                for asset in output {
                    let key = if primary {
                        serde_json::to_string(&(run_id, step["turnKey"].as_str(), asset))?
                    } else {
                        serde_json::to_string(&(card_id, run_id, step["turnKey"].as_str(), asset))?
                    };
                    if let Some(known) = slot
                        .takes
                        .iter()
                        .find(|t| t.output_key.as_deref() == Some(&key))
                    {
                        latest = Some((known.id.clone(), false));
                        continue;
                    }
                    let Some((name, width, height, ext)) = tx
                        .query_row(
                            "SELECT name,width,height,ext FROM assets WHERE id=?1",
                            [asset],
                            |r| {
                                Ok((
                                    r.get::<_, String>(0)?,
                                    r.get::<_, Option<u32>>(1)?,
                                    r.get::<_, Option<u32>>(2)?,
                                    r.get::<_, Option<String>>(3)?,
                                ))
                            },
                        )
                        .optional()?
                    else {
                        continue;
                    };
                    if !ext.is_some_and(|ext| crate::media::probe::is_video(&ext)) {
                        continue;
                    }
                    let Ok((version, _)) = storage::asset_version(tx, asset) else {
                        continue;
                    };
                    let node = NewCanvasNode {
                        id: id(),
                        project_id: seq.project_id.clone(),
                        thread_id: None,
                        kind: CreativeNodeKind::Asset,
                        asset_id: Some(asset.to_owned()),
                        role: Some(CreativeNodeRole::Reference),
                        payload_json: serde_json::to_string(&video_payload(name, width, height))?,
                        x: card["x"].as_f64().unwrap_or(0.),
                        y: card["y"].as_f64().unwrap_or(0.)
                            + card["layoutSize"]["height"].as_f64().unwrap_or(280.)
                            + 24.
                            + (slot.takes.len() as f64) * 160.,
                        width: 240.,
                        height: 135.,
                        z_index: 0,
                        position_locked: false,
                    };
                    let node_id = node.id.clone();
                    apply_node(
                        tx,
                        &seq.project_id,
                        NodeEdit::Instance { node, added: true },
                        edits,
                    )?;
                    if let Some(section) = seq.section_node_id.as_ref() {
                        apply_node(
                            tx,
                            &seq.project_id,
                            NodeEdit::Member {
                                section: section.clone(),
                                node: node_id.clone(),
                                added: true,
                            },
                            edits,
                        )?;
                    }
                    let take = Take {
                        id: id(),
                        node_id,
                        asset_id: asset.to_owned(),
                        source_version: version,
                        output_key: Some(key),
                    };
                    latest = Some((take.id.clone(), true));
                    slot.takes.push(take);
                    changed = true;
                }
            }
            if primary {
                if let Some((active, true)) = latest {
                    slot.active_take_id = Some(active);
                }
            }
        }
    }
    Ok(changed)
}
pub(super) fn shorten_dissolves(tx:&Transaction<'_>,seq:&mut Document) {
    let project = &seq.project_id;
    // A shorter new output can invalidate a dissolve. Preserve cuts and shorten only affected boundaries.
    for index in 0..seq.slots.len().saturating_sub(1) {
        let length = |s: &Slot| {
            storage::selected(s)
                .and_then(|t| storage::take_clip(tx, project, t).ok())
                .map_or(s.planned_duration_ms, |(c, _)| c.effective_ms())
        };
        let incoming = if index == 0 {
            0
        } else {
            seq.slots[index - 1].transition.overlap()
        };
        let left = length(&seq.slots[index]);
        let right = length(&seq.slots[index + 1]);
        let max = (left - incoming).min(left - 1).min(right - 1).max(0);
        if seq.slots[index].transition.overlap() > max {
            seq.slots[index].transition = if max == 0 {
                Transition::Cut
            } else {
                Transition::Dissolve { duration_ms: max }
            };
        }
    }
}
pub(crate) fn sync_outputs_tx(tx: &Transaction<'_>, project: &str, flow: &Value) -> AppResult<Vec<(String,i64)>> {
    let mut query=tx.prepare("SELECT id FROM canvas_video_sequences q WHERE project_id=?1 AND deleted=0 AND (EXISTS(SELECT 1 FROM canvas_video_sequence_slots s WHERE s.sequence_id=q.id AND s.slot_kind<>'clip') OR EXISTS(SELECT 1 FROM canvas_video_sequence_voice_clips v WHERE v.sequence_id=q.id AND v.voice_node_id IS NOT NULL) OR EXISTS(SELECT 1 FROM json_each(?2,'$.nodes') n WHERE json_extract(n.value,'$.sequenceInputs.referenceVideo.sequenceId')=q.id))")?;
    let ids = query
        .query_map(rusqlite::params![project, flow.to_string()], |r| {
            r.get::<_, String>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut changed = Vec::new();
    for id in ids {
        let (rev, mut seq) = storage::load(tx, project, &id)?;
        let voices_changed = super::voice_track::refresh(tx, &mut seq, flow)?;
        if hydrate(tx, &mut seq, flow, &mut vec![])? || voices_changed {
            shorten_dissolves(tx, &mut seq);
            storage::save(tx, &seq, rev + 1)?;
            changed.push((id,rev+1));
        }
    }
    Ok(changed)
}
