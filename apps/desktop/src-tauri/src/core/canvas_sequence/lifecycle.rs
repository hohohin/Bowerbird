use super::{model::*, storage};
use crate::error::AppResult;
use rusqlite::{params, Transaction};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
struct Detached {
    previous_key: String,
    detached_key: String,
    #[serde(default)]
    voice_links: Vec<String>,
    loose: bool,
    section: bool,
    slot: Option<Slot>,
    replacement: Option<Slot>,
    after: Option<String>,
    before: Option<String>,
    index: usize,
    prior_transition: Option<Transition>,
}

pub(crate) fn detach_node_tx(tx: &Transaction<'_>, project: &str, node: &str) -> AppResult<bool> {
    let mut stmt=tx.prepare("SELECT DISTINCT q.id FROM canvas_video_sequences q LEFT JOIN canvas_video_sequence_slots s ON s.sequence_id=q.id LEFT JOIN canvas_video_sequence_takes t ON t.slot_id=s.id WHERE q.project_id=?1 AND (q.deleted=0 OR EXISTS(SELECT 1 FROM canvas_video_sequence_slots z WHERE z.sequence_id=q.id)) AND (q.section_node_id=?2 OR t.node_id=?2 OR s.source_node_id=?2)")?;
    let ids = stmt
        .query_map(params![project, node], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for seq in &ids {
        let (rev, mut doc) = storage::load(tx, project, seq)?;
        let mut record = Detached {
            previous_key: super::state_key(tx, project, seq)?,
            detached_key: String::new(),
            voice_links: Vec::new(),
            loose: doc.deleted,
            section: doc.section_node_id.as_deref() == Some(node),
            slot: None,
            replacement: None,
            after: None,
            before: None,
            index: 0,
            prior_transition: None,
        };
        if record.section {
            doc.section_node_id = None;
        }
        if let Some(index) = doc
            .slots
            .iter()
            .position(|s| s.source_node_id == node || s.takes.iter().any(|t| t.node_id == node))
        {
            record.index = index;
            record.after = index.checked_sub(1).map(|i| doc.slots[i].id.clone());
            record.before = doc.slots.get(index + 1).map(|s| s.id.clone());
            record.prior_transition = index
                .checked_sub(1)
                .map(|i| doc.slots[i].transition.clone());
            record.slot = Some(doc.slots[index].clone());
            let s = &mut doc.slots[index];
            s.takes.retain(|t| t.node_id != node);
            if !s
                .takes
                .iter()
                .any(|t| s.active_take_id.as_ref() == Some(&t.id))
            {
                s.active_take_id = s.takes.first().map(|t| t.id.clone());
            }
            if s.slot_kind == SlotKind::Clip && s.source_node_id == node {
                if let Some(active) = storage::selected(s) {
                    s.source_node_id = active.node_id.clone();
                }
            }
            if s.slot_kind == SlotKind::Clip && s.takes.is_empty()
                || s.slot_kind != SlotKind::Clip && s.source_node_id == node
            {
                let removed=doc.slots.remove(index);
                for voice in &mut doc.voice_clips {
                    if voice.linked_slot_id.as_ref()==Some(&removed.id) {
                        record.voice_links.push(voice.id.clone());
                        voice.linked_slot_id=None;
                    }
                }
            } else {
                record.replacement = Some(s.clone());
            }
            // The new neighbors were never connected by this dissolve.
            if let Some(i) = index.checked_sub(1) {
                doc.slots[i].transition = Transition::Cut;
            }
            if let Some(last) = doc.slots.last_mut() {
                last.transition = Transition::Cut;
            }
        }
        storage::save(tx, &doc, rev + 1)?;
        record.detached_key = super::state_key(tx, project, seq)?;
        tx.execute("INSERT OR REPLACE INTO canvas_video_detached_nodes(node_id,sequence_id,relation_json) VALUES(?1,?2,?3)",params![node,seq,serde_json::to_string(&record)?])?;
    }
    let tracked: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM canvas_video_detached_nodes WHERE node_id=?1)",
        [node],
        |r| r.get(0),
    )?;
    Ok(tracked)
}

pub(crate) fn restore_node_tx(tx: &Transaction<'_>, project: &str, node: &str) -> AppResult<()> {
    let mut stmt=tx.prepare("SELECT d.sequence_id,d.relation_json FROM canvas_video_detached_nodes d JOIN canvas_video_sequences s ON s.id=d.sequence_id WHERE d.node_id=?1 AND s.project_id=?2")?;
    let rows = stmt
        .query_map(params![node, project], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, raw) in rows {
        let record: Detached = serde_json::from_str(&raw)?;
        let (rev, mut doc) = storage::load(tx, project, &id)?;
        let unchanged = super::state_key(tx, project, &id)? == record.detached_key;
        if !doc.deleted || (record.loose && unchanged) {
            if record.section && doc.section_node_id.is_none() {
                doc.section_node_id = Some(node.into());
            }
            if let Some(original) = record.slot {
                if let Some(replacement) = record.replacement {
                    let index = doc
                        .slots
                        .iter()
                        .position(|s| s == &replacement)
                        .ok_or_else(conflict)?;
                    doc.slots[index] = original;
                } else {
                    let index = record
                        .before
                        .as_ref()
                        .and_then(|id| doc.slots.iter().position(|s| &s.id == id))
                        .or_else(|| {
                            record.after.as_ref().and_then(|id| {
                                doc.slots.iter().position(|s| &s.id == id).map(|i| i + 1)
                            })
                        })
                        .unwrap_or_else(|| record.index.min(doc.slots.len()));
                    for voice in &mut doc.voice_clips {
                        if voice.linked_slot_id.is_none() && record.voice_links.contains(&voice.id) {
                            voice.linked_slot_id=Some(original.id.clone());
                        }
                    }
                    doc.slots.insert(index, original);
                }
                if let (Some(prior), Some(t)) = (record.after, record.prior_transition) {
                    if let Some(s) = doc
                        .slots
                        .iter_mut()
                        .find(|s| s.id == prior && s.transition == Transition::Cut)
                    {
                        s.transition = t;
                    }
                }
            }
            storage::view(tx, &doc, rev + 1)?;
            storage::save(tx, &doc, rev + 1)?;
            if unchanged {
                super::restore_key(tx, &id, &record.previous_key)?;
            }
        }
        tx.execute(
            "DELETE FROM canvas_video_detached_nodes WHERE node_id=?1 AND sequence_id=?2",
            params![node, id],
        )?;
    }
    Ok(())
}
