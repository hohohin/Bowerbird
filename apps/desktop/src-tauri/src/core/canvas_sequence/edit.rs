use super::{
    id,
    model::*,
    nodes::*,
    storage::{selected, take_clip},
};
use crate::error::AppResult;
use rusqlite::{params, Transaction};

pub(super) fn slot_index(doc: &Document, id: &str) -> AppResult<usize> {
    doc.slots
        .iter()
        .position(|s| s.id == id)
        .ok_or_else(|| invalid("此镜头已移出播放线"))
}
pub(super) fn check_section(
    tx: &Transaction<'_>,
    project: &str,
    section: Option<&str>,
) -> AppResult<()> {
    if let Some(id) = section {
        let valid:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM canvas_nodes WHERE project_id=?1 AND id=?2 AND kind='note' AND hidden_at IS NULL AND json_extract(payload_json,'$.note_type')='section')",params![project,id],|r|r.get(0))?;
        if !valid {
            return Err(invalid("请选择本项目的画板分区"));
        }
    }
    Ok(())
}
fn workflow_node(tx: &Transaction<'_>, project: &str, node: &str) -> AppResult<()> {
    let valid:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM canvas_workflows AS w,json_each(w.document_json,'$.nodes') AS n WHERE w.project_id=?1 AND json_extract(n.value,'$.id')=?2 AND (json_extract(n.value,'$.kind')='comfy-video' OR (json_extract(n.value,'$.kind')='generation' AND json_extract(n.value,'$.generation.media')='video') OR (json_extract(n.value,'$.kind')='agent' AND json_extract(n.value,'$.skill')='hyperframes')))",params![project,node],|r|r.get(0))?;
    if !valid {
        return Err(invalid("当前项目没有该视频生成卡"));
    }
    Ok(())
}
pub(super) fn insert(
    tx: &Transaction<'_>,
    doc: &mut Document,
    index: usize,
    kind: SlotKind,
    node: &str,
    planned: i64,
    changes: &mut Vec<NodeEdit>,
) -> AppResult<()> {
    if index > doc.slots.len() || planned < 500 {
        return Err(invalid("镜头位置或占位时长无效"));
    }
    if doc.slots.iter().any(|s| s.source_node_id == node) {
        return Err(invalid("播放线不能再次连接同一张卡"));
    }
    let take = if kind == SlotKind::Clip {
        Some(create_take(tx, doc, node, changes)?)
    } else {
        workflow_node(tx, &doc.project_id, node)?;
        None
    };
    doc.slots.insert(
        index,
        Slot {
            id: id(),
            slot_kind: kind,
            source_node_id: take
                .as_ref()
                .map_or_else(|| node.into(), |t| t.node_id.clone()),
            active_take_id: take.as_ref().map(|t| t.id.clone()),
            planned_duration_ms: planned,
            transition: Transition::Cut,
            takes: take.into_iter().collect(),
        },
    );
    Ok(())
}
pub(super) fn apply(
    tx: &Transaction<'_>,
    doc: &mut Document,
    op: &EditOp,
    changes: &mut Vec<NodeEdit>,
) -> AppResult<()> {
    match op {
        EditOp::CreateSequence {
            node_ids, slots, ..
        } => {
            if node_ids.is_empty() == slots.is_empty() {
                return Err(invalid("创建播放线时请选择至少一个镜头并使用一种输入形式"));
            }
            let mut seen = std::collections::HashSet::new();
            if node_ids
                .iter()
                .chain(slots.iter().map(|s| &s.primary_node_id))
                .any(|id| !seen.insert(id))
            {
                return Err(invalid("请用不同的画板实例组成播放线"));
            }
            for node in node_ids {
                insert(
                    tx,
                    doc,
                    doc.slots.len(),
                    SlotKind::Clip,
                    node,
                    5000,
                    changes,
                )?;
            }
            for slot in slots {
                insert(
                    tx,
                    doc,
                    doc.slots.len(),
                    slot.slot_kind,
                    &slot.primary_node_id,
                    slot.planned_duration_ms,
                    changes,
                )?;
            }
        }
        EditOp::InsertSlot {
            index,
            slot_kind,
            primary_node_id,
            planned_duration_ms,
        } => insert(
            tx,
            doc,
            *index,
            *slot_kind,
            primary_node_id,
            *planned_duration_ms,
            changes,
        )?,
        EditOp::RemoveSlot { slot_id } => {
            let i = slot_index(doc, slot_id)?;
            doc.slots.remove(i);
            for voice in &mut doc.voice_clips {
                if voice.linked_slot_id.as_ref() == Some(slot_id) { voice.linked_slot_id = None; }
            }
            if let Some(last) = doc.slots.last_mut() {
                last.transition = Transition::Cut;
            }
        }
        EditOp::ReorderSlots { ordered_slot_ids } => {
            if ordered_slot_ids.len() != doc.slots.len() {
                return Err(invalid("镜头顺序必须包含原有的全部镜头"));
            }
            let mut ordered = Vec::with_capacity(doc.slots.len());
            for id in ordered_slot_ids {
                let i = slot_index(doc, id)?;
                ordered.push(doc.slots.remove(i));
            }
            doc.slots = ordered;
            if let Some(last) = doc.slots.last_mut() {
                last.transition = Transition::Cut;
            }
        }
        EditOp::UpdateClipRange {
            node_id,
            in_ms,
            out_ms,
            speed,
            volume,
            muted,
            fade_in_ms,
            fade_out_ms,
        } => {
            let take = doc
                .slots
                .iter()
                .flat_map(|s| &s.takes)
                .find(|t| t.node_id == *node_id)
                .ok_or_else(|| invalid("片段不属于当前播放线"))?;
            let (mut clip, _) = take_clip(tx, &doc.project_id, take)?;
            clip.in_ms = *in_ms;
            clip.out_ms = *out_ms;
            if let Some(v) = speed {
                clip.speed = *v;
            }
            if let Some(v) = volume {
                clip.volume = *v;
            }
            if let Some(v) = muted {
                clip.muted = *v;
            }
            if let Some(v) = fade_in_ms {
                clip.fade_in_ms = *v;
            }
            if let Some(v) = fade_out_ms {
                clip.fade_out_ms = *v;
            }
            set_clip(tx, &doc.project_id, take, clip, changes)?;
        }
        EditOp::AttachVoiceClip { voice_node_id, asset_id, linked_slot_id, start_ms } =>
            super::voice_track::attach(tx, doc, voice_node_id, asset_id, linked_slot_id, *start_ms)?,
        EditOp::UpdateVoiceClip { voice_clip_id, patch } =>
            super::voice_track::update(tx, doc, voice_clip_id, patch)?,
        EditOp::RemoveVoiceClip { voice_clip_id } => {
            let index = super::voice_track::index(doc, voice_clip_id)?;
            doc.voice_clips.remove(index);
        }
        EditOp::AlignSlotToVoice { voice_clip_id } => {
            super::voice_track::align(tx, doc, voice_clip_id, changes)?;
            super::workflow::shorten_dissolves(tx,doc);
        }
        EditOp::SetBgm { bgm } => {
            let (_, duration) = super::bgm_source(tx, &doc.project_id, &bgm.asset_id)?;
            bgm.validate(duration)?;
            doc.bgm = Some(bgm.clone());
        }
        EditOp::ClearBgm => doc.bgm = None,
        EditOp::SetTransition {
            slot_id,
            transition,
        } => {
            let i = slot_index(doc, slot_id)?;
            doc.slots[i].transition = transition.clone();
        }
        EditOp::AttachAltTake { slot_id, node_id } => {
            let i = slot_index(doc, slot_id)?;
            let take = create_take(tx, doc, node_id, changes)?;
            let slot = &mut doc.slots[i];
            if slot.active_take_id.is_none() {
                slot.active_take_id = Some(take.id.clone());
            }
            slot.takes.push(take);
        }
        EditOp::SwitchActiveTake {
            slot_id,
            target_node_id,
            take_id,
        } => {
            let i = slot_index(doc, slot_id)?;
            let slot = &mut doc.slots[i];
            if target_node_id.is_some() == take_id.is_some() {
                return Err(invalid("请选择一个明确的镜头版本"));
            }
            let take = slot
                .takes
                .iter()
                .find(|t| {
                    Some(&t.id) == take_id.as_ref() || Some(&t.node_id) == target_node_id.as_ref()
                })
                .ok_or_else(|| invalid("备选版本不属于该镜头"))?;
            take_clip(tx, &doc.project_id, take)?;
            slot.active_take_id = Some(take.id.clone());
        }
        EditOp::ReplaceSlotNode { slot_id, node_id } => {
            let i = slot_index(doc, slot_id)?;
            let slot = &doc.slots[i];
            if slot.slot_kind != SlotKind::Clip {
                return Err(invalid("只有视频素材镜头可直接切换来源"));
            }
            if let Some(active) = selected(slot).filter(|take| take.node_id == *node_id) {
                take_clip(tx, &doc.project_id, active)?;
                return Ok(());
            }
            if let Some(existing) = slot.takes.iter().find(|take| take.node_id == *node_id) {
                take_clip(tx, &doc.project_id, existing)?;
                doc.slots[i].active_take_id = Some(existing.id.clone());
            } else {
                let take = create_take(tx, doc, node_id, changes)?;
                let slot = &mut doc.slots[i];
                if selected(slot).is_some_and(|active| active.node_id == slot.source_node_id)
                    || slot.takes.len() <= 1
                {
                    slot.source_node_id = take.node_id.clone();
                }
                let active = slot.takes.iter().position(|take| Some(&take.id) == slot.active_take_id.as_ref());
                slot.active_take_id = Some(take.id.clone());
                if let Some(active) = active {
                    slot.takes[active] = take;
                } else {
                    slot.takes.push(take);
                }
            }
            super::workflow::shorten_dissolves(tx, doc);
        }
        EditOp::SplitSlot {
            slot_id,
            at_timeline_offset_ms,
        } => {
            let i = slot_index(doc, slot_id)?;
            let slot = &doc.slots[i];
            let take = selected(slot)
                .cloned()
                .ok_or_else(|| invalid("先为镜头生成视频再分割"))?;
            let (clip, total) = take_clip(tx, &doc.project_id, &take)?;
            if *at_timeline_offset_ms <= 0 || *at_timeline_offset_ms >= clip.effective_ms() {
                return Err(invalid("分割点应位于镜头内"));
            }
            let cut = clip.in_ms + ((*at_timeline_offset_ms as f64) * clip.speed).round() as i64;
            let mut left = clip.clone();
            left.out_ms = cut;
            left.fade_out_ms = 0;
            let mut right = clip;
            right.in_ms = cut;
            right.fade_in_ms = 0;
            left.validate(total)?;
            right.validate(total)?;
            let clone = clone_card(tx, doc, &take.node_id, changes)?;
            let other = create_take(tx, doc, &clone, changes)?;
            set_clip(tx, &doc.project_id, &other, right, changes)?;
            set_clip(tx, &doc.project_id, &take, left, changes)?;
            let transition = std::mem::replace(&mut doc.slots[i].transition, Transition::Cut);
            doc.slots.insert(
                i + 1,
                Slot {
                    id: id(),
                    slot_kind: SlotKind::Clip,
                    source_node_id: other.node_id.clone(),
                    active_take_id: Some(other.id.clone()),
                    planned_duration_ms: 5000,
                    transition,
                    takes: vec![other],
                },
            );
        }
        EditOp::CreateBridge {
            left_slot_id,
            right_slot_id,
            card,
        } => {
            let left = slot_index(doc, left_slot_id)?;
            if doc.slots.get(left + 1).map(|s| &s.id) != Some(right_slot_id) {
                return Err(conflict());
            }
            let inputs = serde_json::json!({"firstFrame":{"projectId":doc.project_id,"sequenceId":doc.id,"slotId":left_slot_id,"position":"last"},
                  "lastFrame":{"projectId":doc.project_id,"sequenceId":doc.id,"slotId":right_slot_id,"position":"first"}});
            let node = super::workflow::create_draft(
                tx,
                &doc.project_id,
                card,
                inputs,
                "frames",
                changes,
            )?;
            insert(
                tx,
                doc,
                left + 1,
                SlotKind::Bridge,
                &node,
                card["comfyVideo"]["seconds"].as_i64().unwrap_or(5) * 1000,
                changes,
            )?;
        }
        EditOp::CreateDerivative { slot_id, card } => {
            let i = slot_index(doc, slot_id)?;
            if doc.slots[i].active_take_id.is_none() {
                return Err(invalid("请选择已有成品的镜头"));
            }
            let inputs = serde_json::json!({"referenceVideo":{"projectId":doc.project_id,"sequenceId":doc.id,"slotId":slot_id}});
            super::workflow::create_draft(tx, &doc.project_id, card, inputs, "r2v", changes)?;
        }
        EditOp::DeleteSequence => {
            doc.deleted = true;
            doc.slots.clear();
        }
        EditOp::DisconnectSlots { .. } | EditOp::JoinSequences { .. } | EditOp::Restore { .. } => {
            return Err(invalid("内部历史恢复顺序错误"))
        }
    }
    Ok(())
}
