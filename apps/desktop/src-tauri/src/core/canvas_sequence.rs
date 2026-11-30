//! Local canvas video sequences. Transaction entry points are shared by desktop and approved Agent actions.
mod edit;
mod lifecycle;
mod model;
mod nodes;
mod source;
mod storage;
mod workflow;
mod voice_track;
pub(crate) use lifecycle::{detach_node_tx, restore_node_tx};
pub(crate) use storage::bgm_source;
pub(crate) use source::{prepare_legacy_source, save_legacy_source};
#[cfg(test)]
mod tests;
use crate::{db::Database, error::AppResult};
use model::{conflict, invalid, Document};
pub use model::{
    Bgm, EditOp, MutateRequest, MutationResult, SequenceSnapshot, Slot, SlotInput, SlotKind,
    SnapshotSlot, Take, Transition, VideoClip,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
pub(crate) use workflow::sync_outputs_tx;

fn id() -> String {
    ulid::Ulid::new().to_string()
}
#[derive(Serialize, Deserialize)]
struct History {
    current_key: String,
    target_key: String,
    current: Document,
    target: Document,
    node_edits: Vec<nodes::NodeEdit>,
    #[serde(default)]
    peer: Option<PeerHistory>,
}

#[derive(Serialize, Deserialize)]
struct PeerHistory {
    current_key: String,
    target_key: String,
    current: Document,
    target: Document,
    revision: i64,
}

fn state_key(tx: &Transaction<'_>, project: &str, id: &str) -> AppResult<String> {
    Ok(tx
        .query_row(
            "SELECT state_key FROM canvas_video_sequences WHERE project_id=?1 AND id=?2",
            params![project, id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_default())
}
fn restore_key(tx: &Transaction<'_>, id: &str, key: &str) -> AppResult<()> {
    tx.execute(
        "UPDATE canvas_video_sequences SET state_key=?2 WHERE id=?1",
        params![id, key],
    )?;
    Ok(())
}

pub fn snapshot_tx(
    conn: &Connection,
    project: &str,
    sequence: &str,
) -> AppResult<SequenceSnapshot> {
    let (revision, doc) = storage::load(conn, project, sequence)?;
    if doc.deleted {
        return Err(invalid("播放线已删除"));
    }
    storage::view(conn, &doc, revision)
}
pub fn mutate_tx(tx: &Transaction<'_>, request: &MutateRequest) -> AppResult<MutationResult> {
    let project = &request.project_id;
    let signature = serde_json::to_string(request)?;
    if let Some(gesture) = &request.gesture_id {
        if gesture.is_empty() || gesture.len() > 128 {
            return Err(invalid("画板操作标识无效"));
        }
        if let Some((old,result))=tx.query_row("SELECT request_json,result_json FROM canvas_video_sequence_gestures WHERE project_id=?1 AND gesture_id=?2",params![project,gesture],|r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()? {
            if old!=signature{return Err(conflict());}
            return Ok(serde_json::from_str(&result)?);
        }
    }
    let (revision, before) = if let EditOp::CreateSequence {
        title,
        aspect_ratio,
        section_node_id,
        ..
    } = &request.op
    {
        if request.sequence_id.is_some() || request.expected_revision.is_some() {
            return Err(invalid("新建播放线无需指定现有序列或修订号"));
        }
        edit::check_section(tx, project, section_node_id.as_deref())?;
        let title = title.as_deref().unwrap_or("未命名序列").trim();
        let aspect = aspect_ratio.as_deref().unwrap_or("16:9");
        if title.is_empty()
            || title.chars().count() > 80
            || !["16:9", "9:16", "1:1", "4:3", "3:4"].contains(&aspect)
        {
            return Err(invalid("序列名称或画幅无效"));
        }
        (
            0,
            Document {
                id: id(),
                project_id: project.clone(),
                title: title.into(),
                section_node_id: section_node_id.clone(),
                aspect_ratio: aspect.into(),
                fps_num: 30,
                fps_den: 1,
                bgm: None,
                slots: vec![],
                voice_clips: vec![],
                deleted: true,
            },
        )
    } else {
        let seq = request
            .sequence_id
            .as_deref()
            .ok_or_else(|| invalid("缺少播放线 ID"))?;
        let (rev, doc) = storage::load(tx, project, seq)?;
        if request.expected_revision != Some(rev) {
            return Err(conflict());
        }
        let loose = doc.deleted && doc.slots.len() == 1;
        if doc.deleted
            && !matches!(request.op, EditOp::Restore { .. })
            && !(loose
                && matches!(
                    request.op,
                    EditOp::InsertSlot { .. } | EditOp::JoinSequences { .. }
                ))
        {
            return Err(invalid("播放线已删除"));
        }
        (rev, doc)
    };
    let previous_key = state_key(tx, project, &before.id)?;
    let mut restored_key = None;
    let mut current = before.clone();
    let mut node_edits = vec![];
    let mut peer = None;
    if let EditOp::Restore { token } = &request.op {
        let raw:String=tx.query_row("SELECT undo_json FROM canvas_video_sequence_history WHERE token=?1 AND sequence_id=?2",params![token,current.id],|r|r.get(0)).optional()?.ok_or_else(conflict)?;
        let history: History = serde_json::from_str(&raw)?;
        if current != history.current || previous_key != history.current_key {
            return Err(conflict());
        }
        // Release owned take references before undoing creation of a split/independent instance.
        tx.execute(
            "DELETE FROM canvas_video_sequence_slots WHERE sequence_id=?1",
            [&current.id],
        )?;
        restored_key = Some(history.target_key);
        if let Some(previous) = history.peer {
            let (version, actual) = storage::load(tx, project, &previous.current.id)?;
            let key = state_key(tx, project, &actual.id)?;
            if version < previous.revision
                || key != previous.current_key
                || actual != previous.current
            {
                return Err(conflict());
            }
            tx.execute(
                "DELETE FROM canvas_video_sequence_slots WHERE sequence_id=?1",
                [&actual.id],
            )?;
            peer = Some(PeerHistory {
                current_key: previous.target_key,
                target_key: key,
                current: previous.target,
                target: actual,
                revision: version + 1,
            });
        }
        for action in history.node_edits {
            action.apply(tx, project)?;
            node_edits.push(action);
        }
        current = history.target;
        tx.execute(
            "DELETE FROM canvas_video_sequence_history WHERE token=?1",
            [token],
        )?;
    } else if let EditOp::DisconnectSlots {
        left_slot_id,
        right_slot_id,
    } = &request.op
    {
        let left = edit::slot_index(&current, left_slot_id)?;
        if current.slots.get(left + 1).map(|s| &s.id) != Some(right_slot_id) {
            return Err(conflict());
        }
        let mut right = current.clone();
        right.bgm = None;
        right.voice_clips.clear();
        let sequence = storage::view(tx, &current, revision)?;
        let split_time = sequence.slots[left + 1].start_ms;
        right.id = id();
        right.title = format!("{} · 2", current.title);
        right.slots.clear();
        right.deleted = true;
        let absent = right.clone();
        right.slots = current.slots.split_off(left + 1);
        for (mut v, source) in std::mem::take(&mut current.voice_clips).into_iter().zip(sequence.voice_clips) {
            let on_right = match &v.linked_slot_id {
                Some(slot) => right.slots.iter().any(|s| &s.id == slot),
                None => v.start_ms >= split_time,
            };
            if on_right {
                v.start_ms = (v.start_ms - split_time).max(0);
                right.voice_clips.push(v);
            } else {
                if v.linked_slot_id.is_none() && v.start_ms < split_time {
                    let cut = source.in_ms.saturating_add(split_time - v.start_ms);
                    if source.out_ms > cut {
                        let mut tail = v.clone();
                        tail.id = id();
                        tail.start_ms = 0;
                        tail.in_ms = cut;
                        v.out_ms = Some(cut);
                        right.voice_clips.push(tail);
                    }
                }
                current.voice_clips.push(v);
            }
        }
        current.slots[left].transition = Transition::Cut;
        current.deleted = current.slots.len() < 2;
        right.deleted = right.slots.len() < 2;
        peer = Some(PeerHistory {
            current_key: id(),
            target_key: String::new(),
            current: right,
            target: absent,
            revision: 1,
        });
    } else if let EditOp::JoinSequences {
        left_slot_id,
        right_slot_id,
        other_sequence_id,
        other_revision,
    } = &request.op
    {
        let (version, mut other) = storage::load(tx, project, other_sequence_id)?;
        if version != *other_revision
            || other.id == current.id
            || current.slots.last().map(|s| &s.id) != Some(left_slot_id)
            || other.slots.first().map(|s| &s.id) != Some(right_slot_id)
        {
            return Err(conflict());
        }
        let previous = other.clone();
        tx.execute(
            "DELETE FROM canvas_video_sequence_slots WHERE sequence_id=?1",
            [&other.id],
        )?;
        let left_duration = storage::view(tx, &current, revision)?.duration_ms;
        for mut voice in other.voice_clips.drain(..) {
            voice.start_ms = voice.start_ms.checked_add(left_duration).ok_or_else(|| invalid("旁白位置超出范围"))?;
            current.voice_clips.push(voice);
        }
        current.slots.append(&mut other.slots);
        current.deleted = false;
        other.deleted = true;
        peer = Some(PeerHistory {
            current_key: id(),
            target_key: state_key(tx, project, &other.id)?,
            current: other,
            target: previous,
            revision: version + 1,
        });
    } else {
        current.deleted = false;
        edit::apply(tx, &mut current, &request.op, &mut node_edits)?;
        if matches!(
            request.op,
            EditOp::CreateSequence { .. } | EditOp::InsertSlot { .. }
        ) && current.slots.iter().any(|s| s.slot_kind != SlotKind::Clip)
        {
            if let Some(raw) = tx
                .query_row(
                    "SELECT document_json FROM canvas_workflows WHERE project_id=?1",
                    [project],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            {
                workflow::hydrate(
                    tx,
                    &mut current,
                    &serde_json::from_str(&raw)?,
                    &mut node_edits,
                )?;
            }
        }
    }
    edit::check_section(tx, project, current.section_node_id.as_deref())?;
    let next = revision + 1;
    let snapshot = if current.deleted {
        None
    } else {
        Some(storage::view(tx, &current, next)?)
    };
    storage::save(tx, &current, next)?;
    if let Some(key) = restored_key {
        restore_key(tx, &current.id, &key)?;
    }
    if let Some(ref p) = peer {
        storage::view(tx, &p.current, p.revision)?;
        storage::save(tx, &p.current, p.revision)?;
        restore_key(tx, &p.current.id, &p.current_key)?;
    }
    let token = id();
    let inverse: Vec<_> = node_edits
        .iter()
        .rev()
        .map(nodes::NodeEdit::inverse)
        .collect();
    let history = History {
        current_key: state_key(tx, project, &current.id)?,
        target_key: previous_key,
        current: current.clone(),
        target: before,
        node_edits: inverse,
        peer,
    };
    tx.execute(
        "INSERT INTO canvas_video_sequence_history(token,sequence_id,undo_json) VALUES(?1,?2,?3)",
        params![token, current.id, serde_json::to_string(&history)?],
    )?;
    let result = MutationResult {
        sequence_id: current.id,
        revision: next,
        snapshot,
        inverse_op: EditOp::Restore { token },
    };
    if let Some(gesture) = &request.gesture_id {
        tx.execute("INSERT INTO canvas_video_sequence_gestures(project_id,gesture_id,request_json,result_json) VALUES(?1,?2,?3,?4)",params![project,gesture,signature,serde_json::to_string(&result)?])?;
    }
    Ok(result)
}
impl Database {
    pub fn sequence_get(&self, project: &str, id: &str) -> AppResult<SequenceSnapshot> {
        let mut snapshot=self.with_canvas_reader(|conn| {
            let tx = conn.transaction()?;
            snapshot_tx(&tx, project, id)
        })?;
        voice_track::check_originals(self,std::slice::from_mut(&mut snapshot))?;
        Ok(snapshot)
    }
    pub fn sequence_list(&self, project: &str) -> AppResult<Vec<SequenceSnapshot>> {
        self.sequence_list_with_loose(project, false)
    }
    pub fn sequence_list_with_loose(
        &self,
        project: &str,
        include_loose: bool,
    ) -> AppResult<Vec<SequenceSnapshot>> {
        let mut snapshots:Vec<SequenceSnapshot>=self.with_canvas_reader(|conn|{
            let tx=conn.transaction()?;
            let mut stmt=tx.prepare("SELECT id FROM canvas_video_sequences WHERE project_id=?1 AND (deleted=0 OR (?2 AND EXISTS(SELECT 1 FROM canvas_video_sequence_slots s WHERE s.sequence_id=canvas_video_sequences.id))) ORDER BY updated_at DESC,id")?;
            let ids=stmt.query_map(params![project,include_loose],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            ids.iter().map(|id| { let (rev,doc)=storage::load(&tx,project,id)?; storage::view(&tx,&doc,rev) }).collect()
        })?;
        voice_track::check_originals(self,&mut snapshots)?;
        Ok(snapshots)
    }
    pub fn sequence_mutate(&self, request: &MutateRequest) -> AppResult<MutationResult> {
        let probes = source::prepare_durations(self, request)?;
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        source::save_durations(&tx, probes)?;
        let mut result = mutate_tx(&tx, request)?;
        tx.commit()?;
        drop(conn);
        if let Some(snapshot) = &mut result.snapshot {
            // The gesture has committed. A subsequent read failure must not turn its receipt into an error.
            if let Err(error) = voice_track::check_originals(self, std::slice::from_mut(snapshot)) {
                tracing::warn!("checking narration originals after a sequence edit: {error}");
            }
        }
        Ok(result)
    }
}
