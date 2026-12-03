//! Desktop dispatch for the four video sequence tools. A successful call and
//! its private source bindings share one local commit, including after restart.
use crate::{
    commands::{
        video_analysis,
        video_asset_revision::{self, FileStamp, SourceUsage},
        video_shots, video_transcript,
    },
    core::local_chat::video_segment_search::{consider, Search, SequenceGrant},
    db::Database,
    error::{AppError, AppResult},
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

const SCHEMAS: &str =
    include_str!("../../../../cloud/supabase/functions/_shared/chat-video-sequence-tools.json");
pub(super) fn specs() -> Vec<Value> {
    serde_json::from_str(SCHEMAS).expect("embedded sequence tool schemas")
}
pub(super) fn supported(name: &str) -> bool {
    matches!(
        name,
        "search_library_video_segments"
            | "assemble_video_sequence"
            | "get_canvas_sequence"
            | "edit_canvas_sequence"
    )
}
fn denied() -> AppError {
    AppError::Other("本轮未获准执行此播放线操作，请检查当前项目和授权范围".into())
}

fn active(conn: &Connection, chat: &str, turn: &str) -> AppResult<Option<(String, SequenceGrant)>> {
    let row: Option<(String,String)> = conn.query_row(
        "SELECT c.project_id,json_extract(t.request_json,'$.sequenceGrant') FROM local_chat_turns t
         JOIN local_chat_conversations c ON c.id=t.conversation_id JOIN projects p ON p.id=c.project_id
         WHERE c.id=?1 AND t.id=?2 AND p.archived_at IS NULL AND t.status='running' AND c.status='running'
         AND json_type(t.request_json,'$.sequenceGrant')='object' AND json_type(t.request_json,'$.dshSkill') IS NULL",
        params![chat,turn],|r| Ok((r.get(0)?,r.get(1)?))).optional()?;
    row.map(|(p, g)| Ok((p, serde_json::from_str(&g)?)))
        .transpose()
}

pub(super) fn granted(db: &Database, chat: &str, turn: &str) -> AppResult<Option<SequenceGrant>> {
    Ok(active(&db.conn.lock().unwrap(), chat, turn)?.map(|(_, g)| g))
}

pub(super) fn replay(
    conn: &Connection,
    chat: &str,
    turn: &str,
    call: &str,
    tool: &str,
    args: &Value,
) -> AppResult<Option<Value>> {
    let row: Option<(String, String, String)> = conn
        .query_row(
            "SELECT tool_name,args_json,result_json FROM local_chat_sequence_calls
        WHERE conversation_id=?1 AND turn_id=?2 AND call_id=?3",
            params![chat, turn, call],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    row.map(|(saved, raw, result)| {
        if saved != tool || serde_json::from_str::<Value>(&raw)? != *args {
            return Err(AppError::Other("原工具调用的名称或参数已变化".into()));
        }
        Ok(serde_json::from_str(&result)?)
    })
    .transpose()
}

fn shot_search_text(descriptions: &[String; 3], facts: Option<&Value>) -> String {
    let descriptions = descriptions.join(" ");
    let Some(facts) = facts.and_then(Value::as_object) else {
        return descriptions;
    };
    let joined = |key| {
        facts
            .get(key)?
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("/")
            })
            .filter(|text| !text.is_empty())
    };
    let prefix = [
        facts
            .get("shot_size")
            .and_then(Value::as_str)
            .map(str::to_owned),
        facts
            .get("camera_motion")
            .and_then(Value::as_str)
            .map(str::to_owned),
        joined("subjects"),
        joined("season_holiday"),
        facts.get("usability").map(|score| format!("可用{score}")),
        joined("quality_issues").map(|issues| format!("问题:{issues}")),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join("·");
    let mut text = if prefix.is_empty() {
        descriptions
    } else {
        format!("{prefix} | {descriptions}")
    };
    for key in [
        "scene",
        "actions",
        "lighting",
        "mood",
        "colors",
        "on_screen_text",
    ] {
        if let Some(value) = facts.get(key) {
            if let Some(value) = value.as_str() {
                text.push(' ');
                text.push_str(value);
            } else if let Some(items) = value.as_array() {
                for item in items.iter().filter_map(Value::as_str) {
                    text.push(' ');
                    text.push_str(item);
                }
            }
        }
    }
    for key in ["product_visible", "people_count"] {
        if let Some(value) = facts.get(key) {
            text.push_str(&format!(" {key}={value}"));
        }
    }
    text
}

fn search(
    db: &Database,
    project: &str,
    grant: &SequenceGrant,
    args: &Value,
) -> AppResult<(Value, Value)> {
    let request: Search = serde_json::from_value(args.clone())?;
    let terms = request.terms()?;
    let mut after = String::new();
    let mut hits = Vec::new();
    let mut bindings = serde_json::Map::new();
    while hits.len() < request.limit {
        let page = grant.library.page(
            &db.conn.lock().unwrap(),
            project,
            &after,
            &request.orientation,
            &terms,
        )?;
        if page.is_empty() {
            break;
        }
        for (asset, duration) in page {
            after = asset.clone();
            let Ok((path, hash, stamp)) =
                video_asset_revision::snapshot_source(db, &asset, SourceUsage::VideoAnalysis)
            else {
                continue;
            };
            if !db.connected_source_matches(&asset, &path)? {
                continue;
            }
            let mut found = Vec::new();
            if let Ok((_, plan)) = video_shots::current_plan(db, &asset, &hash) {
                for (id, descriptions) in &plan.results {
                    if let Some(range) = plan.interval(id) {
                        let text = shot_search_text(descriptions, plan.facts.get(id));
                        consider(&mut found, &terms, "shot", range, &text);
                    }
                }
            }
            for (start, end, line) in video_transcript::sequence_lines(db, &asset, &stamp, &hash)? {
                consider(
                    &mut found,
                    &terms,
                    "transcript",
                    (
                        start.saturating_sub(300).max(0),
                        end.saturating_add(300).min(duration),
                    ),
                    &line,
                );
            }
            if found.is_empty() {
                if let Some(text) = video_analysis::sequence_description(db, &asset)? {
                    consider(&mut found, &terms, "description", (0, duration), &text);
                }
            }
            if found.is_empty() || FileStamp::read(&path).ok().as_ref() != Some(&stamp) {
                continue;
            }
            let segments: Vec<_>=found.into_iter().map(|segment|{
                let handle = ulid::Ulid::new().to_string();
                bindings.insert(handle.clone(),json!({"asset":asset,"hash":hash,"inMs":segment.in_ms,"outMs":segment.out_ms}));
                let mut public=json!(segment);
                public["candidate"]=json!(handle);
                public
            }).collect();
            hits.push(json!({"segments":segments}));
            if hits.len() == request.limit {
                break;
            }
        }
    }
    Ok((
        json!({"success":true,"tool":"search_library_video_segments","hits":hits}),
        Value::Object(bindings),
    ))
}

fn requested_handles(value: &Value, out: &mut std::collections::BTreeSet<String>) {
    match value {
        Value::Object(map) => {
            if let Some(handle) = map.get("candidate").and_then(Value::as_str) {
                out.insert(handle.to_owned());
            }
            for item in map.values() {
                requested_handles(item, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                requested_handles(item, out)
            }
        }
        _ => {}
    }
}

#[cfg(test)]
fn dispatch(
    db: &Database,
    chat: &str,
    turn: &str,
    call: &str,
    tool: &str,
    args: &Value,
    recover: bool,
) -> AppResult<Value> {
    dispatch_authorized(db, chat, turn, call, tool, args, recover, None)
}

fn dispatch_authorized(
    db: &Database,
    chat: &str,
    turn: &str,
    call: &str,
    tool: &str,
    args: &Value,
    recover: bool,
    owner: Option<(&crate::cloud::AuthClient, &str)>,
) -> AppResult<Value> {
    if !supported(tool) || call.is_empty() || call.len() > 200 || !args.is_object() {
        return Err(denied());
    }
    let (project, grant) = {
        let conn = db.conn.lock().unwrap();
        if let Some(prior) = replay(&conn, chat, turn, call, tool, args)? {
            return Ok(prior);
        }
        if recover || conn.query_row("SELECT EXISTS(SELECT 1 FROM local_chat_card_actions WHERE conversation_id=?1 AND turn_id=?2 AND call_id=?3)",params![chat,turn,call],|r|r.get::<_,bool>(0))? { return Err(denied()); }
        active(&conn, chat, turn)?.ok_or_else(denied)?
    };
    let writing = matches!(tool, "assemble_video_sequence" | "edit_canvas_sequence");
    if writing && !grant.allow_write {
        return Err(denied());
    }
    let mut handles = std::collections::BTreeSet::new();
    let mut sources = std::collections::BTreeMap::new();
    let mut checked = std::collections::BTreeMap::new();
    if writing {
        requested_handles(args, &mut handles);
        if handles.len() > 120 {
            return Err(denied());
        }
        for handle in handles {
            let raw:String=db.conn.lock().unwrap().query_row("SELECT entry.value FROM local_chat_sequence_calls c,
                json_each(c.private_json) entry WHERE conversation_id=?1 AND turn_id=?2 AND tool_name='search_library_video_segments'
                AND entry.key=?3 LIMIT 1",params![chat,turn,handle],|r|r.get(0)).optional()?.ok_or_else(denied)?;
            let item: Value = serde_json::from_str(&raw)?;
            let asset = item["asset"].as_str().ok_or_else(denied)?;
            if !grant
                .library
                .includes(&db.conn.lock().unwrap(), &project, asset)?
            {
                return Err(denied());
            }
            if !checked.contains_key(asset) {
                let source =
                    video_asset_revision::snapshot_source(db, asset, SourceUsage::VideoAnalysis)?;
                if !db.connected_source_matches(asset, &source.0)? {
                    return Err(denied());
                }
                checked.insert(asset.to_owned(), source);
            }
            if item["hash"] != checked[asset].1.as_str() {
                return Err(AppError::Other("原视频已变化，请重新检索".into()));
            }
            sources.insert(handle, item);
        }
    }
    let mut legacy_proofs = Vec::new();
    for (asset, (_, hash, _)) in &checked {
        if let Some(proof) =
            crate::core::canvas_sequence::prepare_legacy_source(db, asset, Some(hash))?
        {
            legacy_proofs.push((asset, proof));
        }
    }
    let read_result = if tool == "search_library_video_segments" {
        Some(search(db, &project, &grant, args)?)
    } else {
        None
    };
    let commit = || {
        let mut conn = db.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if let Some(prior) = replay(&tx, chat, turn, call, tool, args)? {
            return Ok(prior);
        }
        if active(&tx,chat,turn)?.as_ref()!=Some(&(project.clone(),grant.clone()))
        || tx.query_row("SELECT EXISTS(SELECT 1 FROM local_chat_card_actions WHERE conversation_id=?1 AND turn_id=?2 AND call_id=?3)",
            params![chat,turn,call],|r|r.get::<_,bool>(0))? {return Err(denied())}
        for (asset, (path, _, stamp)) in &checked {
            if FileStamp::read(path).as_ref().ok() != Some(stamp)
                || !grant.library.includes(&tx, &project, asset)?
            {
                return Err(denied());
            }
        }
        for (asset, proof) in &legacy_proofs {
            crate::core::canvas_sequence::save_legacy_source(&tx, asset, proof)?;
        }
        let (result, private) = if let Some((result, bindings)) = read_result {
            for item in bindings.as_object().ok_or_else(denied)?.values() {
                if !grant.library.includes(
                    &tx,
                    &project,
                    item["asset"].as_str().ok_or_else(denied)?,
                )? {
                    return Err(denied());
                }
            }
            (result, bindings)
        } else {
            crate::core::local_chat_cards::sequence::apply(
                &tx, &project, chat, turn, call, tool, args, &sources,
            )?
        };
        tx.execute("INSERT INTO local_chat_sequence_calls(conversation_id,turn_id,call_id,tool_name,args_json,result_json,private_json)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",params![chat,turn,call,tool,args.to_string(),result.to_string(),private.to_string()])?;
        tx.commit()?;
        Ok(result)
    };
    match owner {
        Some((auth, user)) => auth.with_current_user(user, commit),
        None => commit(),
    }
}

pub(super) async fn perform(
    app: &tauri::AppHandle,
    db: &Database,
    chat: &str,
    turn: &str,
    call: &str,
    tool: &str,
    args: &Value,
    account: Option<&str>,
) -> AppResult<Value> {
    use crate::cloud::{AuthClient, EntitlementService};
    use tauri::{Emitter, Manager};
    let auth = app.state::<AuthClient>();
    let entitlement = app.state::<EntitlementService>();
    let user = auth.snapshot().user_id.ok_or_else(denied)?;
    let owner = account.unwrap_or(&user);
    if matches!(tool, "assemble_video_sequence" | "edit_canvas_sequence") {
        crate::commands::canvas_workflow::require_pro(&auth, &entitlement).await?;
    }
    let owned: bool = db.conn.lock().unwrap().query_row(
        "SELECT EXISTS(SELECT 1 FROM local_chat_turns WHERE id=?1 AND conversation_id=?2
        AND json_extract(request_json,'$.sequenceAccount')=?3)",
        params![turn, chat, owner],
        |r| r.get(0),
    )?;
    if !owned {
        return Err(denied());
    }
    let db_for_task = app.state::<std::sync::Arc<Database>>().inner().clone();
    let account = owner.to_owned();
    let auth_for_task = auth.inner().clone();
    let (conversation, turn_id, call_id, name, arguments) = (
        chat.to_owned(),
        turn.to_owned(),
        call.to_owned(),
        tool.to_owned(),
        args.clone(),
    );
    let result = tokio::task::spawn_blocking(move || {
        auth_for_task.with_current_user(&account, || Ok(()))?;
        dispatch_authorized(
            &db_for_task,
            &conversation,
            &turn_id,
            &call_id,
            &name,
            &arguments,
            false,
            Some((&auth_for_task, &account)),
        )
    })
    .await
    .map_err(|_| denied())??;
    auth.with_current_user(owner, || Ok(()))?;
    if matches!(tool, "assemble_video_sequence" | "edit_canvas_sequence") {
        if let Ok(Some(state)) = db.get_local_chat(chat) {
            let payload = json!({"projectId":state.summary.project_id,"conversationId":chat,"nativeCanvasChanged":true,"sequenceId":result["sequenceId"]});
            let _ = app.emit("local-chat://cards-changed", &payload);
            let _ = app.emit("canvas-sequence://updated", &payload);
            let _ = app.emit("local-chat://updated", state);
        }
    }
    Ok(result)
}

#[cfg(test)]
#[path = "../core/local_chat_sequence_tests.rs"]
mod tests;
