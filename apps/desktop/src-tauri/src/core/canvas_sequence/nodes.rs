use super::{
    id,
    model::*,
    storage::{asset_node, asset_version},
};
use crate::{
    core::{
        creative_session_contract::{AssetNodePayloadV1, CreativeNodeKind, CreativeNodeRole},
        project_canvas::{insert_node_tx, NewCanvasNode},
    },
    error::AppResult,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

#[derive(Debug, Copy, Clone, Serialize, Deserialize)]
pub(super) enum DurationField { ComfyOptions, SeedanceOptions, HyperFramesTarget }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) enum NodeEdit {
    WorkflowDuration {
        node: String,
        field: DurationField,
        before: Option<serde_json::Value>,
        after: Option<serde_json::Value>,
    },
    WorkflowDraft {
        card: serde_json::Value,
        added: bool,
    },
    Clip {
        node: String,
        before: Option<VideoClip>,
        after: Option<VideoClip>,
    },
    Instance {
        node: NewCanvasNode,
        added: bool,
    },
    Member {
        section: String,
        node: String,
        added: bool,
    },
}
impl NodeEdit {
    pub fn inverse(&self) -> Self {
        match self {
            Self::WorkflowDuration {node,field,before,after} => Self::WorkflowDuration {
                node:node.clone(),field:*field,before:after.clone(),after:before.clone(),
            },
            Self::WorkflowDraft { card, added } => Self::WorkflowDraft {
                card: card.clone(),
                added: !*added,
            },
            Self::Clip {
                node,
                before,
                after,
            } => Self::Clip {
                node: node.clone(),
                before: after.clone(),
                after: before.clone(),
            },
            Self::Instance { node, added } => Self::Instance {
                node: node.clone(),
                added: !added,
            },
            Self::Member {
                section,
                node,
                added,
            } => Self::Member {
                section: section.clone(),
                node: node.clone(),
                added: !added,
            },
        }
    }
    pub fn apply(&self, tx: &Transaction<'_>, project: &str) -> AppResult<()> {
        let now = chrono::Utc::now().timestamp();
        match self {
            Self::WorkflowDuration {node,field,before,after} => {
                use crate::core::local_chat_cards::{save_workflow,workflow};
                let (revision,mut flow)=workflow(tx,project)?;
                let card=flow["nodes"].as_array_mut().and_then(|nodes|nodes.iter_mut().find(|n|n["id"]==*node)).ok_or_else(conflict)?;
                let (owner,field) = match field {
                    DurationField::ComfyOptions => (card, "comfyVideo"),
                    DurationField::SeedanceOptions => (&mut card["generation"], "videoOptions"),
                    DurationField::HyperFramesTarget => (card, "targetDurationMs"),
                };
                let map=owner.as_object_mut().ok_or_else(conflict)?;
                if map.get(field)!=before.as_ref() {return Err(conflict());}
                if let Some(value)=after {map.insert(field.into(),value.clone());} else {map.remove(field);}
                save_workflow(tx,project,revision,&flow)?;
                crate::commands::canvas_workflow::sync_workflow_runs_tx(tx,project,revision+1,&flow)?;
            }
            Self::WorkflowDraft { card, added } => {
                use crate::core::local_chat_cards::{contains_id, save_workflow, workflow};
                let (revision, mut flow) = workflow(tx, project)?;
                let id = card["id"].as_str().ok_or_else(conflict)?;
                let cards = flow["nodes"].as_array_mut().ok_or_else(conflict)?;
                let index = cards.iter().position(|n| n["id"].as_str() == Some(id));
                if *added {
                    if index.is_some() {
                        return Err(conflict());
                    }
                    cards.push(card.clone());
                } else {
                    let i = index.ok_or_else(conflict)?;
                    if cards[i] != *card {
                        return Err(conflict());
                    }
                    cards.remove(i);
                    if contains_id(&flow, &std::collections::HashSet::from([id.to_string()])) {
                        return Err(conflict());
                    }
                }
                save_workflow(tx, project, revision, &flow)?;
                crate::commands::canvas_workflow::sync_workflow_runs_tx(
                    tx,
                    project,
                    revision + 1,
                    &flow,
                )?;
            }
            Self::Clip {
                node,
                before,
                after,
            } => {
                let (_, mut payload) = asset_node(tx, project, node)?;
                if &payload.video_clip != before {
                    return Err(conflict());
                }
                payload.video_clip = after.clone();
                tx.execute("UPDATE canvas_nodes SET payload_json=?3,updated_at=?4 WHERE project_id=?1 AND id=?2",params![project,node,serde_json::to_string(&payload)?,now])?;
            }
            Self::Instance { node, added: true } => {
                insert_node_tx(tx, node, now)?;
            }
            Self::Instance { node, added: false } => {
                // Preserve peers' layout/edit/wiring when a split-generated node has acquired new uses.
                let changed=tx.execute("DELETE FROM canvas_nodes WHERE id=?1 AND project_id=?2 AND asset_id=?3 AND x=?4 AND y=?5 AND width=?6 AND height=?7 AND payload_json=?8 AND hidden_at IS NULL AND NOT EXISTS(SELECT 1 FROM canvas_edges WHERE from_node_id=?1 OR to_node_id=?1) AND NOT EXISTS(SELECT 1 FROM canvas_group_items WHERE node_id=?1) AND NOT EXISTS(SELECT 1 FROM canvas_nodes AS section, json_each(section.payload_json,'$.member_ids') AS member WHERE section.project_id=?2 AND section.kind='note' AND member.value=?1)",
                    params![node.id,project,node.asset_id,node.x,node.y,node.width,node.height,node.payload_json])?;
                if changed != 1 {
                    return Err(conflict());
                }
            }
            Self::Member {
                section,
                node,
                added,
            } => {
                let raw:String=tx.query_row("SELECT payload_json FROM canvas_nodes WHERE project_id=?1 AND id=?2 AND kind='note' AND hidden_at IS NULL AND json_extract(payload_json,'$.note_type')='section'",params![project,section],|r|r.get(0)).optional()?.ok_or_else(conflict)?;
                let mut note: serde_json::Value = serde_json::from_str(&raw)?;
                if note.get("member_ids").is_none() {
                    note["member_ids"] = serde_json::json!([]);
                }
                let members = note["member_ids"].as_array_mut().ok_or_else(conflict)?;
                if members.iter().any(|m| m.as_str() == Some(node)) == *added {
                    return Err(conflict());
                }
                if *added {
                    members.push(serde_json::Value::String(node.clone()));
                } else {
                    members.retain(|m| m.as_str() != Some(node));
                }
                tx.execute(
                    "UPDATE canvas_nodes SET payload_json=?2,updated_at=?3 WHERE id=?1",
                    params![section, note.to_string(), now],
                )?;
            }
        }
        Ok(())
    }
}

pub(super) fn apply_node(
    tx: &Transaction<'_>,
    project: &str,
    edit: NodeEdit,
    changes: &mut Vec<NodeEdit>,
) -> AppResult<()> {
    edit.apply(tx, project)?;
    changes.push(edit);
    Ok(())
}

pub(super) fn clone_card(
    tx: &Transaction<'_>,
    doc: &Document,
    source: &str,
    changes: &mut Vec<NodeEdit>,
) -> AppResult<String> {
    let (asset, mut payload) = asset_node(tx, &doc.project_id, source)?;
    payload.execution = None;
    payload.workflow_source = None;
    payload.workflow_generation_group = None;
    let (x, y, width, height, z_index) = tx.query_row(
        "SELECT x+width+32,y,width,height,z_index FROM canvas_nodes WHERE id=?1",
        [source],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    let node = NewCanvasNode {
        id: id(),
        project_id: doc.project_id.clone(),
        thread_id: None,
        kind: CreativeNodeKind::Asset,
        asset_id: Some(asset),
        role: Some(CreativeNodeRole::Reference),
        payload_json: serde_json::to_string(&payload)?,
        x,
        y,
        width,
        height,
        z_index,
        position_locked: false,
    };
    let new_id = node.id.clone();
    apply_node(
        tx,
        &doc.project_id,
        NodeEdit::Instance { node, added: true },
        changes,
    )?;
    if let Some(section) = &doc.section_node_id {
        apply_node(
            tx,
            &doc.project_id,
            NodeEdit::Member {
                section: section.clone(),
                node: new_id.clone(),
                added: true,
            },
            changes,
        )?;
    }
    Ok(new_id)
}

pub(super) fn create_take(
    tx: &Transaction<'_>,
    doc: &Document,
    node: &str,
    changes: &mut Vec<NodeEdit>,
) -> AppResult<Take> {
    if doc
        .slots
        .iter()
        .flat_map(|s| &s.takes)
        .any(|t| t.node_id == node)
    {
        return Err(invalid("同一播放线不能重复使用同一张画板卡"));
    }
    let occupied:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM canvas_video_sequence_takes AS t JOIN canvas_video_sequence_slots AS s ON s.id=t.slot_id WHERE t.node_id=?1 AND s.sequence_id<>?2)",params![node,doc.id],|r|r.get(0))?;
    let actual = if occupied {
        clone_card(tx, doc, node, changes)?
    } else {
        node.to_owned()
    };
    let (asset, payload) = asset_node(tx, &doc.project_id, &actual)?;
    let (version, duration) = asset_version(tx, &asset)?;
    if let Some(clip) = payload.video_clip {
        clip.validate(duration)?;
    }
    Ok(Take {
        id: id(),
        node_id: actual,
        asset_id: asset,
        source_version: version,
        output_key: None,
    })
}

pub(super) fn set_clip(
    tx: &Transaction<'_>,
    project: &str,
    take: &Take,
    new: VideoClip,
    changes: &mut Vec<NodeEdit>,
) -> AppResult<()> {
    let (asset, payload) = asset_node(tx, project, &take.node_id)?;
    let (version, duration) = asset_version(tx, &asset)?;
    if asset != take.asset_id || version != take.source_version {
        return Err(conflict());
    }
    new.validate(duration)?;
    apply_node(
        tx,
        project,
        NodeEdit::Clip {
            node: take.node_id.clone(),
            before: payload.video_clip,
            after: Some(new),
        },
        changes,
    )
}

pub(super) fn video_payload(
    name: String,
    width: Option<u32>,
    height: Option<u32>,
) -> AssetNodePayloadV1 {
    AssetNodePayloadV1 {
        schema_version: 1,
        snapshot: crate::core::creative_session_contract::AssetSnapshotV1 {
            name,
            width,
            height,
        },
        video_clip: None,
        execution: None,
        workflow_source: None,
        workflow_generation_group: None,
        draft_document_id: None,
    }
}
