use super::{
    compile, error, invalid, near, note_snapshot, save_workflow, visible_obstacles, workflow,
    ChatCardDefaults, Rect,
};
use crate::core::{
    canvas_sequence::{
        mutate_tx, snapshot_tx, EditOp, MutateRequest, MutationResult, SequenceSnapshot, VideoClip,
    },
    creative_session_contract::{CreativeNodeKind, CreativeNodeRole},
    project_canvas::{insert_node_tx, NewCanvasNode},
};
use crate::error::AppResult;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

type Bindings = BTreeMap<String, Value>;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Assemble {
    title: String,
    aspect_ratio: Option<String>,
    clips: Vec<Piece>,
}
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Piece {
    Clip {
        candidate: String,
        in_ms: i64,
        out_ms: i64,
        speed: Option<f64>,
        beat_label: String,
        source_reason: Option<String>,
        #[serde(default)]
        alt_takes: Vec<Selected>,
    },
    Generation {
        prompt: String,
        planned_duration_ms: i64,
        beat_label: String,
        #[serde(default)]
        reference_prev_slot: bool,
    },
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selected {
    candidate: String,
    in_ms: i64,
    out_ms: i64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Read {
    sequence_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    sequence_id: String,
    slot_id: String,
    expected_revision: i64,
    action: String,
    take_id: Option<String>,
    candidate: Option<String>,
    in_ms: Option<i64>,
    out_ms: Option<i64>,
}

fn next_id() -> String {
    ulid::Ulid::new().to_string()
}
fn public_snapshot(tool: &str, snapshot: &SequenceSnapshot) -> Value {
    let slots: Vec<_> = snapshot
        .slots
        .iter()
        .map(|s| {
            let (start, end) = s
                .clip
                .as_ref()
                .map(|c| (c.in_ms, c.out_ms))
                .unwrap_or((0, s.planned_duration_ms));
            let takes: Vec<_> = s
                .takes
                .iter()
                .filter(|t| Some(&t.id) != s.active_take_id.as_ref())
                .take(3)
                .map(|t| &t.id)
                .collect();
            json!({"slotId":s.id,"kind":s.slot_kind,"inMs":start,"outMs":end,"takes":takes})
        })
        .collect();
    json!({"tool":tool,"success":true,"sequenceId":snapshot.id,"revision":snapshot.revision,"durationMs":snapshot.duration_ms,"slots":slots})
}
fn target(
    tx: &Transaction<'_>,
    chat: &str,
    turn: &str,
    requested: Option<&str>,
) -> AppResult<String> {
    let selected: Option<String> = tx.query_row(
        "SELECT json_extract(request_json,'$.sequenceSelected') FROM local_chat_turns
         WHERE conversation_id=?1 AND id=?2",
        params![chat, turn],
        |r| r.get(0),
    )?;
    let created: Option<String> = tx.query_row(
        "SELECT json_extract(result_json,'$.sequenceId') FROM local_chat_sequence_calls c
         JOIN local_chat_card_actions a ON a.conversation_id=c.conversation_id AND a.turn_id=c.turn_id
            AND a.call_id=c.call_id AND a.status='created'
         WHERE c.conversation_id=?1 AND c.turn_id=?2 AND c.tool_name='assemble_video_sequence'
           AND (?3 IS NULL OR json_extract(result_json,'$.sequenceId')=?3)
         ORDER BY a.created_at DESC,a.id DESC LIMIT 1",
        params![chat,turn,requested], |r| r.get(0),
    ).optional()?;
    if let Some(id) = requested {
        if selected.as_deref() == Some(id) || created.as_deref() == Some(id) {
            return Ok(id.to_owned());
        }
        return Err(error("请在本轮选择要编辑的播放线"));
    }
    created
        .or(selected)
        .ok_or_else(|| error("本轮没有选中的播放线"))
}
fn change(
    tx: &Transaction<'_>,
    project: &str,
    target: Option<(&str, i64)>,
    op: Value,
    history: &mut Vec<EditOp>,
) -> AppResult<MutationResult> {
    let result = mutate_tx(
        tx,
        &MutateRequest {
            project_id: project.into(),
            sequence_id: target.map(|t| t.0.into()),
            expected_revision: target.map(|t| t.1),
            gesture_id: None,
            op: serde_json::from_value(op)?,
        },
    )?;
    history.push(result.inverse_op.clone());
    Ok(result)
}

struct Batch {
    section: String,
    cards: Vec<Value>,
    native: Vec<String>,
    generated: Vec<Value>,
    members: Vec<String>,
    names: serde_json::Map<String, Value>,
    history: Vec<EditOp>,
}
impl Batch {
    fn new() -> Self {
        Self {
            section: next_id(),
            cards: vec![],
            native: vec![],
            generated: vec![],
            members: vec![],
            names: Default::default(),
            history: vec![],
        }
    }
    fn register(&mut self, id: &str, kind: &str, title: &str) {
        self.members.push(id.into());
        self.cards.push(
            json!({"alias":format!("item{}",self.cards.len()+1),"id":id,"kind":kind,"title":title}),
        );
    }
    fn asset(
        &mut self,
        tx: &Transaction<'_>,
        project: &str,
        thread: &str,
        bindings: &Bindings,
        selected: &Selected,
        speed: f64,
        label: Option<&str>,
        reason: Option<&str>,
        at: (f64, f64),
    ) -> AppResult<String> {
        let b = bindings
            .get(&selected.candidate)
            .ok_or_else(|| error("请先在本轮检索参考片段"))?;
        let asset = b["asset"].as_str().ok_or_else(invalid)?;
        if selected.in_ms < b["inMs"].as_i64().ok_or_else(invalid)?
            || selected.out_ms > b["outMs"].as_i64().ok_or_else(invalid)?
        {
            return Err(error("所选片段超出本轮授权的候选时间区间"));
        }
        let (name,width,height,duration):(String,Option<i64>,Option<i64>,i64)=tx.query_row(
            "SELECT name,width,height,CAST(ROUND(duration*1000) AS INTEGER) FROM assets WHERE id=?1",[asset],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        let mut clip = VideoClip::full(duration);
        clip.in_ms = selected.in_ms;
        clip.out_ms = selected.out_ms;
        clip.speed = speed;
        clip.beat_label = label.map(str::to_owned);
        clip.source_reason = reason.map(str::to_owned);
        clip.validate(duration)?;
        let id = next_id();
        insert_node_tx(tx,&NewCanvasNode{id:id.clone(),project_id:project.into(),thread_id:Some(thread.into()),
            kind:CreativeNodeKind::Asset,role:Some(CreativeNodeRole::Reference),asset_id:Some(asset.into()),
            payload_json:json!({"schema_version":1,"snapshot":{"name":name,"width":width,"height":height},"videoClip":clip}).to_string(),
            x:at.0,y:at.1,width:240.,height:180.,z_index:1,position_locked:false},chrono::Utc::now().timestamp())?;
        self.native.push(id.clone());
        self.register(&id, "asset", label.unwrap_or(&name));
        Ok(id)
    }
}

pub(crate) fn apply(
    tx: &Transaction<'_>,
    project: &str,
    chat: &str,
    turn: &str,
    call: &str,
    tool: &str,
    args: &Value,
    bindings: &Bindings,
) -> AppResult<(Value, Value)> {
    if tool == "get_canvas_sequence" {
        let input: Read = serde_json::from_value(args.clone())?;
        return Ok((
            public_snapshot(
                tool,
                &snapshot_tx(
                    tx,
                    project,
                    &target(tx, chat, turn, input.sequence_id.as_deref())?,
                )?,
            ),
            json!({}),
        ));
    }
    let (thread,agent,x,y,w,raw):(String,String,f64,f64,f64,String)=tx.query_row(
        "SELECT c.thread_id,c.node_id,n.x,n.y,n.width,t.card_defaults_json FROM local_chat_conversations c
         JOIN local_chat_turns t ON t.conversation_id=c.id JOIN canvas_nodes n ON n.id=c.node_id WHERE c.id=?1 AND t.id=?2",
        params![chat,turn],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)))?;
    let mut batch = Batch::new();
    let snapshot = if tool == "assemble_video_sequence" {
        let a: Assemble = serde_json::from_value(args.clone())?;
        if !(1..=30).contains(&a.clips.len())
            || a.title.trim().is_empty()
            || a.title.chars().count() > 80
        {
            return Err(invalid());
        }
        let aspect = a.aspect_ratio.unwrap_or_else(|| "16:9".into());
        let defaults: ChatCardDefaults = if raw == "{}" {
            Default::default()
        } else {
            serde_json::from_str(&raw)?
        };
        let (rev, mut doc) = workflow(tx, project)?;
        let row_heights: Vec<_> = a
            .clips
            .chunks(6)
            .map(|row| {
                row.iter()
                    .map(|p| match p {
                        Piece::Clip { alt_takes, .. } => 180. + alt_takes.len() as f64 * 204.,
                        Piece::Generation { .. } => 360.,
                    })
                    .fold(0., f64::max)
            })
            .collect();
        let width = 64. + (a.clips.len().min(6) as f64) * 380.;
        let height = 96. + row_heights.iter().sum::<f64>() + (row_heights.len() - 1) as f64 * 96.;
        let rect = Rect {
            x: x + w + 64.,
            y,
            width,
            height,
        };
        let obstacles = visible_obstacles(
            tx,
            project,
            &doc,
            &[agent.as_str()],
            Some(Rect {
                x,
                y,
                width: w,
                height: 1.,
            }),
        )?;
        let (sx, sy) = near(rect, &obstacles, rect.x);
        let mut slots = vec![];
        let mut alternatives = vec![];
        let mut previous_bindings = vec![];
        let mut row_y = sy + 64.;
        for (i, piece) in a.clips.into_iter().enumerate() {
            if i > 0 && i % 6 == 0 {
                row_y += row_heights[i / 6 - 1] + 96.;
            }
            let at = (sx + 32. + (i % 6) as f64 * 380., row_y);
            match piece {
                Piece::Clip {
                    candidate,
                    in_ms,
                    out_ms,
                    speed,
                    beat_label,
                    source_reason,
                    alt_takes,
                } => {
                    if beat_label.trim().is_empty()
                        || beat_label.chars().count() > 60
                        || source_reason
                            .as_ref()
                            .is_some_and(|s| s.chars().count() > 200)
                        || alt_takes.len() > 3
                    {
                        return Err(invalid());
                    }
                    let id = batch.asset(
                        tx,
                        project,
                        &thread,
                        bindings,
                        &Selected {
                            candidate,
                            in_ms,
                            out_ms,
                        },
                        speed.unwrap_or(1.),
                        Some(&beat_label),
                        source_reason.as_deref(),
                        at,
                    )?;
                    slots.push(json!({"slotKind":"clip","primaryNodeId":id}));
                    for (n, take) in alt_takes.iter().enumerate() {
                        let id = batch.asset(
                            tx,
                            project,
                            &thread,
                            bindings,
                            take,
                            1.,
                            None,
                            None,
                            (at.0, at.1 + 204. * (n + 1) as f64),
                        )?;
                        alternatives.push((i, id));
                    }
                }
                Piece::Generation {
                    prompt,
                    planned_duration_ms,
                    beat_label,
                    reference_prev_slot,
                } => {
                    if !(2000..=15000).contains(&planned_duration_ms)
                        || prompt.chars().count() > 4000
                        || beat_label.trim().is_empty()
                        || beat_label.chars().count() > 60
                    {
                        return Err(invalid());
                    }
                    let spec = json!({"cards":[{"kind":"generation","mediaType":"video","id":"draft","title":beat_label,"prompt":prompt,"ratio":aspect}]});
                    let mut compiled = compile(&spec, &defaults, &[], at, &next_id())?;
                    let node = compiled.nodes.pop().ok_or_else(invalid)?;
                    if reference_prev_slot {
                        let previous = i
                            .checked_sub(1)
                            .ok_or_else(|| error("首个镜头没有前一个镜头可引用"))?;
                        previous_bindings.push((batch.generated.len(), previous));
                    }
                    let id = node["id"].as_str().ok_or_else(invalid)?.to_owned();
                    batch.names.insert(id.clone(), json!(beat_label));
                    batch.register(&id, "generation", &beat_label);
                    batch.generated.push(node);
                    slots.push(json!({"slotKind":"generation","primaryNodeId":id,"plannedDurationMs":planned_duration_ms}));
                }
            }
        }
        if !batch.generated.is_empty() {
            doc["nodes"]
                .as_array_mut()
                .ok_or_else(invalid)?
                .extend(batch.generated.clone());
            if doc.get("cardNames").is_none() {
                doc["cardNames"] = json!({})
            }
            doc["cardNames"]
                .as_object_mut()
                .ok_or_else(invalid)?
                .extend(batch.names.clone());
            save_workflow(tx, project, rev, &doc)?;
        }
        let section = batch.section.clone();
        let payload = json!({"schema_version":1,"note_type":"section","text":a.title,"title":a.title,"cells":[],"member_ids":batch.members});
        insert_node_tx(
            tx,
            &NewCanvasNode {
                id: section.clone(),
                project_id: project.into(),
                thread_id: Some(thread.clone()),
                kind: CreativeNodeKind::Note,
                role: None,
                asset_id: None,
                payload_json: payload.to_string(),
                x: sx,
                y: sy,
                width,
                height,
                z_index: 0,
                position_locked: false,
            },
            chrono::Utc::now().timestamp(),
        )?;
        batch.native.push(section.clone());
        batch.register(&section, "section", &a.title);
        let mut created = change(
            tx,
            project,
            None,
            json!({"type":"create_sequence","title":a.title,"aspectRatio":aspect,"sectionNodeId":section,"slots":slots}),
            &mut batch.history,
        )?;
        for (index, node) in alternatives {
            let slot = created
                .snapshot
                .as_ref()
                .ok_or_else(invalid)?
                .slots
                .get(index)
                .ok_or_else(invalid)?
                .id
                .clone();
            created = change(
                tx,
                project,
                Some((&created.sequence_id, created.revision)),
                json!({"type":"attach_alt_take","slotId":slot,"nodeId":node}),
                &mut batch.history,
            )?;
        }
        let snapshot = created.snapshot.ok_or_else(invalid)?;
        let has_bindings = !previous_bindings.is_empty();
        let generated_start =
            doc["nodes"].as_array().ok_or_else(invalid)?.len() - batch.generated.len();
        for (node_index, slot_index) in previous_bindings {
            let slot = &snapshot.slots[slot_index];
            batch.generated[node_index]["sequenceReference"] = json!({
                "projectId":project,"sequenceId":snapshot.id,"slotId":slot.id,"position":"last",
            });
            doc["nodes"][generated_start + node_index] = batch.generated[node_index].clone();
        }
        if has_bindings {
            save_workflow(tx, project, rev + 1, &doc)?;
        }
        snapshot
    } else if tool == "edit_canvas_sequence" {
        let e: Edit = serde_json::from_value(args.clone())?;
        let id = target(tx, chat, turn, Some(&e.sequence_id))?;
        let current = snapshot_tx(tx, project, &id)?;
        if current.revision != e.expected_revision {
            return Err(error("REVISION_CONFLICT：请读取播放线的最新版本"));
        }
        let slot = current
            .slots
            .iter()
            .find(|s| s.id == e.slot_id)
            .ok_or_else(invalid)?;
        let mut revision = e.expected_revision;
        let op = match e.action.as_str() {
            "trim" if e.take_id.is_none() && e.candidate.is_none() => {
                let current = slot.clip.as_ref().ok_or_else(invalid)?;
                let start = e.in_ms.ok_or_else(invalid)?;
                let end = e.out_ms.ok_or_else(invalid)?;
                if start < current.in_ms || end > current.out_ms {
                    return Err(error("压短镜头需要在当前入出点之内"));
                }
                json!({"type":"update_clip_range","nodeId":slot.primary_node_id,"inMs":start,"outMs":end})
            }
            "switch" if e.candidate.is_none() && e.in_ms.is_none() && e.out_ms.is_none() => {
                json!({"type":"switch_active_take","slotId":e.slot_id,"takeId":e.take_id.ok_or_else(invalid)?})
            }
            "replace" if e.take_id.is_none() => {
                let selected = Selected {
                    candidate: e.candidate.ok_or_else(invalid)?,
                    in_ms: e.in_ms.ok_or_else(invalid)?,
                    out_ms: e.out_ms.ok_or_else(invalid)?,
                };
                let (sx, sy): (f64, f64) = tx.query_row(
                    "SELECT x,y+height+24 FROM canvas_nodes WHERE id=?1 AND project_id=?2",
                    params![slot.primary_node_id, project],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                let (_, doc) = workflow(tx, project)?;
                let at = near(
                    Rect {
                        x: sx,
                        y: sy,
                        width: 240.,
                        height: 180.,
                    },
                    &visible_obstacles(tx, project, &doc, &[], None)?,
                    f64::NEG_INFINITY,
                );
                let node = batch.asset(
                    tx, project, &thread, bindings, &selected, 1., None, None, at,
                )?;
                let attach = change(
                    tx,
                    project,
                    Some((&id, revision)),
                    json!({"type":"attach_alt_take","slotId":e.slot_id,"nodeId":node}),
                    &mut batch.history,
                )?;
                revision = attach.revision;
                json!({"type":"switch_active_take","slotId":e.slot_id,"targetNodeId":node})
            }
            _ => return Err(invalid()),
        };
        change(tx, project, Some((&id, revision)), op, &mut batch.history)?
            .snapshot
            .ok_or_else(invalid)?
    } else {
        return Err(invalid());
    };
    let notes = batch
        .native
        .iter()
        .map(|id| note_snapshot(tx, id)?.ok_or_else(invalid))
        .collect::<AppResult<Vec<_>>>()?;
    let footprint = json!({"notes":notes,"nodes":batch.generated,"names":batch.names,"sequence":{"id":snapshot.id,"revision":snapshot.revision,"slotId":args.get("slotId"),"undo":batch.history}});
    let action = next_id();
    let now = chrono::Utc::now().timestamp_millis();
    tx.execute("INSERT INTO local_chat_card_actions(id,conversation_id,turn_id,call_id,args_json,cards_json,footprint_json,status,created_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,'created',?8)",params![action,chat,turn,call,json!({"sequenceTool":tool,"arguments":args}).to_string(),json!(batch.cards).to_string(),footprint.to_string(),now])?;
    tx.execute(
        "UPDATE local_chat_conversations SET revision=revision+1,updated_at=?2 WHERE id=?1",
        params![chat, now],
    )?;
    Ok((public_snapshot(tool, &snapshot), json!({"actionId":action})))
}

pub(super) fn undo(
    tx: &Transaction<'_>,
    project: &str,
    sequence: &Value,
    ids: &std::collections::HashSet<String>,
) -> AppResult<()> {
    let id = sequence["id"].as_str().ok_or_else(invalid)?;
    let mut revision = sequence["revision"].as_i64().ok_or_else(invalid)?;
    for node in ids {
        let referenced:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM canvas_video_sequence_takes t JOIN canvas_video_sequence_slots s ON s.id=t.slot_id
            WHERE t.node_id=?1 AND s.sequence_id<>?2) OR EXISTS(SELECT 1 FROM canvas_video_sequence_slots WHERE source_node_id=?1 AND sequence_id<>?2)",
            params![node,id],|r|r.get(0))?;
        if referenced {
            return Err(error("其他播放线已使用这批卡片，无法撤销"));
        }
    }
    for op in sequence["undo"]
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .rev()
    {
        revision = mutate_tx(
            tx,
            &MutateRequest {
                project_id: project.into(),
                sequence_id: Some(id.into()),
                expected_revision: Some(revision),
                gesture_id: None,
                op: serde_json::from_value(op.clone())?,
            },
        )?
        .revision;
    }
    Ok(())
}
