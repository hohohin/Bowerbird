//! Read-only canvas inspection and copy-based workflow adaptation for local Agent chats.
use super::super::project_canvas::placement::{near, visible_obstacles, Rect};
use super::{
    batch_node_rect, error, image_alias_index, invalid, note_snapshot, r2v_reference_port, replay,
    save_workflow, workflow, CardReference, ChatCardAction, CreatedChatCard,
};
use crate::core::creative_session_contract::{parse_node_payload, CreativeNodeKind};
use crate::db::Database;
use crate::error::AppResult;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const MAX_LIST_LIMIT: usize = 200;
const DEFAULT_LIST_LIMIT: usize = 100;
const MAX_READ_CARDS: usize = 20;
const MAX_READ_IMAGES: usize = 4;
const MAX_CLONE_CARDS: usize = 24;
const MAX_DOCUMENT_TEXT_CHARS: usize = 24_000;
const MAX_OUTPUT_TEXT_CHARS: usize = 4_000;

#[derive(Clone)]
struct AssetMeta {
    name: String,
    ext: String,
    width: Option<i64>,
    height: Option<i64>,
    duration: Option<f64>,
}

#[derive(Clone)]
struct CanvasNoteRow {
    id: String,
    payload: Value,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    z_index: i64,
}

#[derive(Clone)]
struct CanvasAssetRow {
    id: String,
    asset_id: Option<String>,
    role: Option<String>,
    payload: Value,
    x: f64,
    y: f64,
}

struct VisibleCanvas {
    agent_node_id: String,
    revision: i64,
    doc: Value,
    card_names: HashMap<String, String>,
    workflow_nodes: Vec<Value>,
    workflow_by_id: HashMap<String, Value>,
    text_writers_by_target: HashMap<String, Vec<Value>>,
    notes: Vec<CanvasNoteRow>,
    note_by_id: HashMap<String, CanvasNoteRow>,
    assets: Vec<CanvasAssetRow>,
    asset_card_by_id: HashMap<String, CanvasAssetRow>,
    asset_cards_by_asset_id: HashMap<String, Vec<String>>,
    asset_meta: HashMap<String, AssetMeta>,
    section_by_member: HashMap<String, (String, String)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    query: Option<String>,
    kinds: Option<Vec<String>>,
    section_id: Option<String>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadArgs {
    card_ids: Vec<String>,
    #[serde(default)]
    include_images: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CloneArgs {
    source_card_ids: Vec<String>,
    #[serde(default)]
    replace_inputs: Vec<ReplaceInputSpec>,
    #[serde(default)]
    overrides: Vec<CloneOverrideSpec>,
    section_title: Option<String>,
    run_card: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReplaceInputSpec {
    from_card_id: String,
    to_card_id: Option<String>,
    to_attachment_alias: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CloneOverrideSpec {
    source_card_id: String,
    title: Option<String>,
    prompt: Option<String>,
    text: Option<String>,
    rows: Option<Vec<Vec<String>>>,
    #[serde(default)]
    add_inputs: Vec<AddInputSpec>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddInputSpec {
    port: String,
    card_id: Option<String>,
    attachment_alias: Option<String>,
}

enum ReplacementTarget {
    Asset {
        asset_id: String,
        asset_node_id: Option<String>,
        extension: String,
    },
    Note {
        canvas_node_id: String,
    },
    Workflow {
        node_id: String,
    },
}

fn truncate_chars(text: &str, max_chars: usize) -> (String, bool) {
    let mut chars = text.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    let truncated = chars.next().is_some();
    (collected, truncated)
}

fn compact_preview(text: &str, max_chars: usize) -> String {
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let (snippet, truncated) = truncate_chars(&normalized, max_chars);
    if truncated {
        format!("{snippet}…")
    } else {
        snippet
    }
}

fn asset_kind(ext: &str) -> &'static str {
    if crate::media::probe::is_video(ext) {
        "video"
    } else if crate::media::audio::is_audio(ext) {
        "audio"
    } else {
        "image"
    }
}

fn is_static_image_ext(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "bmp")
}

fn extension_from_asset_row(ext: Option<&str>, path: Option<&str>) -> String {
    ext.map(str::to_owned)
        .or_else(|| {
            path.and_then(|p| std::path::Path::new(p).extension())
                .map(|suffix| suffix.to_string_lossy().into_owned())
        })
        .unwrap_or_default()
        .trim_start_matches('.')
        .to_ascii_lowercase()
}

fn extract_at_tokens(text: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("@[") {
        let after = &rest[start + 2..];
        let Some(end) = after.find(']') else {
            break;
        };
        let token = &after[..end];
        if !token.is_empty() {
            tokens.push(token);
        }
        rest = &after[end + 1..];
    }
    tokens
}

fn active_turn_context(
    conn: &Connection,
    conversation_id: &str,
    turn_id: &str,
) -> AppResult<(String, String, String, Rect, String)> {
    let row: Option<(String, String, String, Rect, String, bool)> = conn
        .query_row(
            "SELECT c.project_id,c.thread_id,n.id,n.x,n.y,n.width,n.height,t.card_defaults_json,
                    json_type(t.request_json,'$.dshSkill') IS NOT NULL
             FROM local_chat_conversations c
             JOIN local_chat_turns t ON t.conversation_id=c.id
             JOIN canvas_nodes n ON n.id=c.node_id
             JOIN projects p ON p.id=c.project_id
             WHERE c.id=?1 AND t.id=?2 AND c.status='running' AND t.status='running' AND p.archived_at IS NULL",
            params![conversation_id, turn_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    Rect {
                        x: r.get(3)?,
                        y: r.get(4)?,
                        width: r.get(5)?,
                        height: r.get(6)?,
                    },
                    r.get(7)?,
                    r.get(8)?,
                ))
            },
        )
        .optional()?;
    let (project, thread, node_id, rect, defaults, has_skill) =
        row.ok_or_else(|| error("本轮对话已结束或项目已关闭，无法访问画布卡片"))?;
    if has_skill {
        return Err(error("当前技能对话未开放画布卡片工具"));
    }
    Ok((project, thread, node_id, rect, defaults))
}

fn load_asset_meta(conn: &Connection, ids: &[String]) -> AppResult<HashMap<String, AssetMeta>> {
    let mut map = HashMap::new();
    let mut stmt =
        conn.prepare("SELECT name,ext,store_path,width,height,duration FROM assets WHERE id=?1")?;
    for id in ids {
        if id.is_empty() || map.contains_key(id) {
            continue;
        }
        if let Some(meta) = stmt
            .query_row([id], |r| {
                let name: String = r.get(0)?;
                let ext: Option<String> = r.get(1)?;
                let path: Option<String> = r.get(2)?;
                Ok(AssetMeta {
                    name,
                    ext: extension_from_asset_row(ext.as_deref(), path.as_deref()),
                    width: r.get(3)?,
                    height: r.get(4)?,
                    duration: r.get(5)?,
                })
            })
            .optional()?
        {
            map.insert(id.clone(), meta);
        }
    }
    Ok(map)
}

fn collect_asset_ids_from_value(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for key in ["assetId", "asset_id"] {
                if let Some(id) = map.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    out.push(id.to_owned());
                }
            }
            if let Some(ids) = map.get("assetIds").and_then(Value::as_array) {
                for id in ids.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()) {
                    out.push(id.to_owned());
                }
            }
            for child in map.values() {
                collect_asset_ids_from_value(child, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_asset_ids_from_value(item, out);
            }
        }
        _ => {}
    }
}

impl VisibleCanvas {
    fn load(conn: &Connection, project_id: &str, agent_node_id: &str) -> AppResult<Self> {
        let archived_threads: HashSet<String> = {
            let mut stmt = conn.prepare(
                "SELECT id FROM creative_threads WHERE project_id=?1 AND archived_at IS NOT NULL",
            )?;
            let rows = stmt
                .query_map([project_id], |r| r.get::<_, String>(0))?
                .collect::<Result<HashSet<_>, _>>()?;
            rows
        };
        let mut notes = Vec::new();
        let mut note_by_id = HashMap::new();
        let mut assets = Vec::new();
        let mut asset_card_by_id = HashMap::new();
        let mut asset_cards_by_asset_id: HashMap<String, Vec<String>> = HashMap::new();
        let mut needed_asset_ids = Vec::new();

        {
            let mut stmt = conn.prepare(
                "SELECT id,thread_id,kind,asset_id,role,payload_json,x,y,width,height,z_index
                 FROM canvas_nodes WHERE project_id=?1 AND hidden_at IS NULL
                 ORDER BY y ASC, x ASC, id ASC",
            )?;
            let rows = stmt.query_map([project_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, f64>(6)?,
                    r.get::<_, f64>(7)?,
                    r.get::<_, f64>(8)?,
                    r.get::<_, f64>(9)?,
                    r.get::<_, i64>(10)?,
                ))
            })?;
            for row in rows {
                let (id, thread_id, kind, asset_id, role, raw_payload, x, y, width, height, z_index) =
                    row?;
                if thread_id
                    .as_deref()
                    .is_some_and(|t| archived_threads.contains(t))
                {
                    continue;
                }
                let payload: Value = serde_json::from_str(&raw_payload).unwrap_or(Value::Null);
                if kind == "note" {
                    if payload["note_type"] == "chat" {
                        continue;
                    }
                    collect_asset_ids_from_value(&payload, &mut needed_asset_ids);
                    let note = CanvasNoteRow {
                        id: id.clone(),
                        payload,
                        x,
                        y,
                        width,
                        height,
                        z_index,
                    };
                    note_by_id.insert(id, note.clone());
                    notes.push(note);
                } else if kind == "asset" {
                    if let Some(aid) = &asset_id {
                        needed_asset_ids.push(aid.clone());
                        asset_cards_by_asset_id
                            .entry(aid.clone())
                            .or_default()
                            .push(id.clone());
                    }
                    let asset_row = CanvasAssetRow {
                        id: id.clone(),
                        asset_id,
                        role,
                        payload,
                        x,
                        y,
                    };
                    asset_card_by_id.insert(id, asset_row.clone());
                    assets.push(asset_row);
                }
            }
        }

        let (revision, doc) = workflow(conn, project_id)?;
        let card_names: HashMap<String, String> = doc["cardNames"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.trim().to_owned())))
            .filter(|(_, v)| !v.is_empty())
            .collect();

        let mut workflow_nodes = Vec::new();
        let mut workflow_by_id = HashMap::new();
        let mut text_writers_by_target: HashMap<String, Vec<Value>> = HashMap::new();

        for node in doc["nodes"].as_array().into_iter().flatten() {
            let Some(id) = node["id"].as_str() else {
                continue;
            };
            collect_asset_ids_from_value(node, &mut needed_asset_ids);
            if node["kind"] == "text" {
                if let Some(target_id) = node["textTarget"]["nodeId"].as_str() {
                    text_writers_by_target
                        .entry(target_id.to_owned())
                        .or_default()
                        .push(node.clone());
                }
                continue;
            }
            workflow_by_id.insert(id.to_owned(), node.clone());
            workflow_nodes.push(node.clone());
        }

        let asset_meta = load_asset_meta(conn, &needed_asset_ids)?;

        let mut section_by_member = HashMap::new();
        for note in &notes {
            if note.payload["note_type"] != "section" {
                continue;
            }
            let title = card_names
                .get(&note.id)
                .cloned()
                .or_else(|| {
                    note.payload["title"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                })
                .or_else(|| {
                    let t = note.payload["text"].as_str().unwrap_or("").trim();
                    (!t.is_empty()).then(|| t.to_owned())
                })
                .unwrap_or_else(|| "分区".into());
            for member in note.payload["member_ids"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                section_by_member
                    .entry(member.to_owned())
                    .or_insert_with(|| (note.id.clone(), title.clone()));
            }
        }

        Ok(Self {
            agent_node_id: agent_node_id.to_owned(),
            revision,
            doc,
            card_names,
            workflow_nodes,
            workflow_by_id,
            text_writers_by_target,
            notes,
            note_by_id,
            assets,
            asset_card_by_id,
            asset_cards_by_asset_id,
            asset_meta,
            section_by_member,
        })
    }

    fn note_kind(&self, note: &CanvasNoteRow) -> &'static str {
        match note.payload["note_type"].as_str() {
            Some("document") => "document",
            Some("section") => "section",
            _ => "content",
        }
    }

    fn workflow_title(&self, node: &Value) -> String {
        if let Some(id) = node["id"].as_str() {
            if let Some(name) = self.card_names.get(id) {
                return name.clone();
            }
        }
        match node["kind"].as_str().unwrap_or("") {
            "generation" => {
                if node["generation"]["media"] == "video" {
                    "视频生成".into()
                } else {
                    "图片生成".into()
                }
            }
            "comfy-video" => "H3 视频".into(),
            "instruction" => "指令卡片".into(),
            "trigger" => "触发器".into(),
            "loop" => "循环".into(),
            "voice" => "角色声音".into(),
            "agent" => "Agent".into(),
            "visual-profile" => "视觉规范".into(),
            "skill" => "技能".into(),
            "planner" => "编排".into(),
            "director3d" => "3D 导演".into(),
            _ => "工作流卡片".into(),
        }
    }

    fn note_title(&self, note: &CanvasNoteRow) -> String {
        if let Some(name) = self.card_names.get(&note.id) {
            return name.clone();
        }
        if let Some(title) = note.payload["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return title.to_owned();
        }
        match note.payload["note_type"].as_str() {
            Some("document") => "文档卡片".into(),
            Some("section") => {
                let text = note.payload["text"].as_str().unwrap_or("").trim();
                if text.is_empty() {
                    "分区".into()
                } else {
                    compact_preview(text, 40)
                }
            }
            Some("bubble") => "气泡".into(),
            Some("images") => "图片集合".into(),
            _ => "内容卡片".into(),
        }
    }

    fn asset_title(&self, asset: &CanvasAssetRow) -> String {
        if let Some(name) = self.card_names.get(&asset.id) {
            return name.clone();
        }
        if let Some(meta) = asset.asset_id.as_deref().and_then(|id| self.asset_meta.get(id)) {
            if !meta.name.trim().is_empty() {
                return meta.name.clone();
            }
        }
        if let Some(name) = asset.payload["snapshot"]["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return name.to_owned();
        }
        "素材".into()
    }

    fn card_title(&self, id: &str) -> Option<String> {
        if let Some(node) = self.workflow_by_id.get(id) {
            return Some(self.workflow_title(node));
        }
        if let Some(note) = self.note_by_id.get(id) {
            return Some(self.note_title(note));
        }
        if let Some(asset) = self.asset_card_by_id.get(id) {
            return Some(self.asset_title(asset));
        }
        None
    }

    fn matching_asset_card(&self, asset_id: &str, prefer_section: Option<&str>) -> Option<String> {
        let candidates = self.asset_cards_by_asset_id.get(asset_id)?;
        if let Some(section) = prefer_section {
            if let Some(found) = candidates
                .iter()
                .find(|id| self.section_by_member.get(*id).is_some_and(|(s, _)| s == section))
            {
                return Some(found.clone());
            }
        }
        candidates.first().cloned()
    }

    fn resolve_binding_source(
        &self,
        binding: &Value,
        prefer_section: Option<&str>,
    ) -> (Option<String>, Option<String>, Option<String>, Option<String>, Option<String>) {
        if let Some(node_id) = binding["nodeId"].as_str().filter(|s| !s.is_empty()) {
            let title = self.card_title(node_id);
            let port = binding["portId"].as_str().map(str::to_owned);
            return (Some(node_id.to_owned()), title, port, None, None);
        }
        if let Some(canvas_id) = binding["canvasNodeId"].as_str().filter(|s| !s.is_empty()) {
            let title = self.card_title(canvas_id);
            let cell = binding["cellId"].as_str().map(str::to_owned);
            return (Some(canvas_id.to_owned()), title, None, cell, None);
        }
        if let Some(asset_node_id) = binding["assetNodeId"].as_str().filter(|s| !s.is_empty()) {
            let title = self.card_title(asset_node_id);
            let asset_name = binding["assetId"]
                .as_str()
                .and_then(|aid| self.asset_meta.get(aid))
                .map(|m| m.name.clone());
            return (Some(asset_node_id.to_owned()), title, None, None, asset_name);
        }
        if let Some(asset_id) = binding["assetId"].as_str().filter(|s| !s.is_empty()) {
            let asset_name = self.asset_meta.get(asset_id).map(|m| m.name.clone());
            if let Some(card_id) = self.matching_asset_card(asset_id, prefer_section) {
                let title = self.card_title(&card_id).or_else(|| asset_name.clone());
                return (Some(card_id), title, None, None, asset_name);
            }
            return (
                Some(format!("asset:{asset_id}")),
                asset_name.clone(),
                None,
                None,
                asset_name,
            );
        }
        (None, None, None, None, None)
    }

    fn note_rows(note: &CanvasNoteRow) -> Vec<Vec<String>> {
        note.payload["cells"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|row| {
                row.as_array()
                    .into_iter()
                    .flatten()
                    .map(|cell| cell["text"].as_str().unwrap_or("").to_owned())
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    fn note_summary(note: &CanvasNoteRow) -> String {
        if note.payload["note_type"] == "document" {
            return compact_preview(note.payload["text"].as_str().unwrap_or(""), 120);
        }
        if note.payload["note_type"] == "section" {
            let count = note.payload["member_ids"]
                .as_array()
                .map_or(0, Vec::len);
            return format!("包含 {count} 张卡片");
        }
        let rows = Self::note_rows(note);
        if rows.is_empty() {
            return compact_preview(note.payload["text"].as_str().unwrap_or(""), 120);
        }
        let r = rows.len();
        let c = rows.first().map_or(0, Vec::len);
        let joined = rows
            .iter()
            .flatten()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .take(4)
            .collect::<Vec<_>>()
            .join(" | ");
        let preview = compact_preview(&joined, 110);
        if r == 1 && c == 1 {
            preview
        } else if preview.is_empty() {
            format!("{r}行×{c}列")
        } else {
            format!("{r}行×{c}列：{preview}")
        }
    }

    fn workflow_summary(&self, node: &Value) -> String {
        let kind = node["kind"].as_str().unwrap_or("");
        let prompt = compact_preview(node["prompt"].as_str().unwrap_or(""), 100);
        match kind {
            "generation" => {
                let media = node["generation"]["media"].as_str().unwrap_or("image");
                let provider = node["provider"].as_str().unwrap_or("");
                if prompt.is_empty() {
                    format!("{media} · {provider}")
                } else {
                    format!("{media} · {provider}：{prompt}")
                }
            }
            "comfy-video" => {
                let mode = node["comfyVideo"]["mode"].as_str().unwrap_or("frames");
                if prompt.is_empty() {
                    format!("H3 {mode}")
                } else {
                    format!("H3 {mode}：{prompt}")
                }
            }
            "loop" => {
                let mode = node["loopMode"].as_str().unwrap_or("images");
                if mode == "count" {
                    let count = node["loopCount"].as_u64().unwrap_or(1);
                    format!("循环 {count} 次")
                } else {
                    format!("循环 ({mode})")
                }
            }
            "trigger" => {
                let mode = node["triggerMode"].as_str().unwrap_or("manual");
                format!("触发 ({mode})")
            }
            _ => prompt,
        }
    }

    fn workflow_connections(&self, node: &Value) -> Vec<Value> {
        let card_id = node["id"].as_str().unwrap_or("");
        let prefer_section = self.section_by_member.get(card_id).map(|(s, _)| s.as_str());
        let mut out = Vec::new();
        if let Some(inputs) = node["inputs"].as_object() {
            for (port, bindings) in inputs {
                for binding in bindings.as_array().into_iter().flatten() {
                    let (from_id, from_title, from_port, from_cell, asset_name) =
                        self.resolve_binding_source(binding, prefer_section);
                    if let Some(from_id) = from_id {
                        let mut item = json!({
                            "port": port,
                            "fromCardId": from_id,
                        });
                        if let Some(title) = from_title {
                            item["fromCardTitle"] = json!(title);
                        }
                        if let Some(p) = from_port {
                            item["fromPort"] = json!(p);
                        }
                        if let Some(c) = from_cell {
                            item["fromCellId"] = json!(c);
                        }
                        if let Some(name) = asset_name {
                            item["assetName"] = json!(name);
                        }
                        out.push(item);
                    }
                }
            }
        }
        out
    }

    fn note_connections(&self, note_id: &str) -> Vec<Value> {
        let mut out = Vec::new();
        for writer in self.text_writers_by_target.get(note_id).into_iter().flatten() {
            out.extend(self.workflow_connections(writer));
        }
        out
    }
}

fn asset_details(
    conn: &Connection,
    asset_id: &str,
) -> AppResult<(Vec<String>, Option<String>, Option<String>, Option<String>)> {
    let tags = {
        let mut stmt = conn.prepare(
            "SELECT t.name FROM asset_tags at JOIN tags t ON t.id=at.tag_id
             WHERE at.asset_id=?1 ORDER BY t.name",
        )?;
        let rows = stmt
            .query_map([asset_id], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let caption: Option<String> = conn
        .query_row(
            "SELECT json_extract(payload,'$.text') FROM analyses
             WHERE asset_id=?1 AND kind='caption' ORDER BY created_at DESC LIMIT 1",
            [asset_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .filter(|s| !s.trim().is_empty());
    let generation_prompt: Option<String> = conn
        .query_row(
            "SELECT json_extract(payload,'$.prompt') FROM analyses
             WHERE asset_id=?1 AND kind='generation_meta' ORDER BY created_at DESC LIMIT 1",
            [asset_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .filter(|s| !s.trim().is_empty());
    let annotation_raw: Option<String> = conn
        .query_row(
            "SELECT payload FROM analyses WHERE asset_id=?1 AND kind='annotation'
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
            [asset_id],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    let annotation = annotation_raw.and_then(|raw| {
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        if let Some(text) = parsed["text"].as_str().filter(|s| !s.trim().is_empty()) {
            return Some(text.to_owned());
        }
        if let Some(items) = parsed["items"].as_array() {
            let texts: Vec<_> = items
                .iter()
                .filter_map(|item| {
                    item["text"]
                        .as_str()
                        .or_else(|| item["label"].as_str())
                        .or_else(|| item["note"].as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
                .collect();
            if !texts.is_empty() {
                return Some(texts.join("；"));
            }
        }
        None
    });
    Ok((tags, caption, generation_prompt, annotation))
}

fn annotate_readable_prompt(prompt: &str, refs: &[Value], canvas: &VisibleCanvas, prefer_section: Option<&str>) -> String {
    let mut out = String::with_capacity(prompt.len());
    let mut rest = prompt;
    while let Some(start) = rest.find("@[") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find(']') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let ref_id = &after[..end];
        if let Some(entry) = refs.iter().find(|r| r["id"].as_str() == Some(ref_id)) {
            let label = entry["label"].as_str().unwrap_or("");
            let (from_id, from_title, _, _, _) =
                canvas.resolve_binding_source(&entry["input"], prefer_section);
            match (from_id, from_title) {
                (Some(fid), Some(ftitle)) => {
                    out.push_str(&format!("@[{ref_id} | {label} -> {fid} ({ftitle})]"));
                }
                (Some(fid), None) => {
                    out.push_str(&format!("@[{ref_id} | {label} -> {fid}]"));
                }
                _ => {
                    out.push_str(&format!("@[{ref_id} | {label}]"));
                }
            }
        } else {
            out.push_str(&rest[start..start + 2 + end + 1]);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

pub(crate) fn list_cards(
    conn: &Connection,
    conversation_id: &str,
    turn_id: &str,
    args: &Value,
) -> AppResult<Value> {
    let input: ListArgs = serde_json::from_value(args.clone())
        .map_err(|_| error("list_canvas_cards 参数格式无效"))?;
    let limit = input.limit.unwrap_or(DEFAULT_LIST_LIMIT);
    if limit == 0 || limit > MAX_LIST_LIMIT {
        return Err(error("limit 须在 1 到 200 之间"));
    }
    let query = input
        .query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let kind_filter: Option<HashSet<String>> = input
        .kinds
        .map(|items| items.into_iter().collect());

    let (project_id, _, agent_node_id, _, _) =
        active_turn_context(conn, conversation_id, turn_id)?;
    let canvas = VisibleCanvas::load(conn, &project_id, &agent_node_id)?;

    let mut all_cards: Vec<(f64, f64, String, String, Value)> = Vec::new();
    let mut sections_list = Vec::new();

    for node in &canvas.workflow_nodes {
        let Some(id) = node["id"].as_str() else {
            continue;
        };
        let kind = node["kind"].as_str().unwrap_or("");
        let title = canvas.workflow_title(node);
        let summary = canvas.workflow_summary(node);
        let x = node["x"].as_f64().unwrap_or(0.0);
        let y = node["y"].as_f64().unwrap_or(0.0);
        let connections = canvas.workflow_connections(node);
        let section = canvas.section_by_member.get(id);
        let mut item = json!({
            "cardId": id,
            "category": "workflow",
            "kind": kind,
            "title": title,
            "position": { "x": x.round() as i64, "y": y.round() as i64 },
            "summary": summary,
            "connections": connections,
        });
        if id == canvas.agent_node_id {
            item["isCurrentAgent"] = json!(true);
        }
        if let Some((sid, stitle)) = section {
            item["sectionId"] = json!(sid);
            item["sectionTitle"] = json!(stitle);
        }
        let search_blob = format!(
            "{} {} {} {}",
            title,
            node["prompt"].as_str().unwrap_or(""),
            summary,
            section.map_or("", |(_, t)| t.as_str())
        )
        .to_lowercase();
        all_cards.push((y, x, id.to_owned(), search_blob, item));
    }

    for note in &canvas.notes {
        let kind = canvas.note_kind(note);
        let title = canvas.note_title(note);
        let summary = VisibleCanvas::note_summary(note);
        let section = canvas.section_by_member.get(&note.id);
        let connections = canvas.note_connections(&note.id);
        let mut item = json!({
            "cardId": note.id,
            "category": if kind == "section" { "section" } else { "note" },
            "kind": kind,
            "title": title,
            "position": { "x": note.x.round() as i64, "y": note.y.round() as i64 },
            "summary": summary,
        });
        if !connections.is_empty() {
            item["connections"] = json!(connections);
        }
        if let Some((sid, stitle)) = section {
            item["sectionId"] = json!(sid);
            item["sectionTitle"] = json!(stitle);
        }
        if kind == "section" {
            let member_count = note.payload["member_ids"]
                .as_array()
                .map_or(0, Vec::len);
            item["memberCount"] = json!(member_count);
            sections_list.push(json!({
                "cardId": note.id,
                "title": title,
                "memberCount": member_count,
            }));
        }
        let rows_text = VisibleCanvas::note_rows(note)
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" ");
        let search_blob = format!(
            "{} {} {} {} {}",
            title,
            note.payload["text"].as_str().unwrap_or(""),
            rows_text,
            summary,
            section.map_or("", |(_, t)| t.as_str())
        )
        .to_lowercase();
        all_cards.push((note.y, note.x, note.id.clone(), search_blob, item));
    }

    for asset in &canvas.assets {
        let title = canvas.asset_title(asset);
        let meta = asset.asset_id.as_deref().and_then(|id| canvas.asset_meta.get(id));
        let kind = meta.map_or("image", |m| asset_kind(&m.ext));
        let (tags, caption, _, _) = match asset.asset_id.as_deref() {
            Some(aid) => asset_details(conn, aid)?,
            None => (Vec::new(), None, None, None),
        };
        let mut summary_parts = Vec::new();
        if let Some(m) = meta {
            if let (Some(w), Some(h)) = (m.width, m.height) {
                summary_parts.push(format!("{w}×{h}"));
            }
            if let Some(dur) = m.duration {
                summary_parts.push(format!("{dur:.1}s"));
            }
        }
        if !tags.is_empty() {
            summary_parts.push(format!("标签:{}", tags.join(",")));
        }
        if let Some(cap) = &caption {
            summary_parts.push(compact_preview(cap, 80));
        }
        let summary = summary_parts.join(" · ");
        let section = canvas.section_by_member.get(&asset.id);
        let mut item = json!({
            "cardId": asset.id,
            "category": "asset",
            "kind": kind,
            "title": title,
            "position": { "x": asset.x.round() as i64, "y": asset.y.round() as i64 },
            "summary": summary,
        });
        if let Some(role) = &asset.role {
            item["role"] = json!(role);
        }
        if let Some((sid, stitle)) = section {
            item["sectionId"] = json!(sid);
            item["sectionTitle"] = json!(stitle);
        }
        let search_blob = format!(
            "{} {} {} {} {}",
            title,
            tags.join(" "),
            caption.as_deref().unwrap_or(""),
            summary,
            section.map_or("", |(_, t)| t.as_str())
        )
        .to_lowercase();
        all_cards.push((asset.y, asset.x, asset.id.clone(), search_blob, item));
    }

    all_cards.sort_by(|a, b| {
        a.0.total_cmp(&b.0)
            .then_with(|| a.1.total_cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });

    let project_card_count = all_cards.len();
    let mut matched = Vec::new();
    for (_, _, _, blob, item) in all_cards {
        if let Some(target_section) = input.section_id.as_deref() {
            if item["sectionId"].as_str() != Some(target_section) {
                continue;
            }
        }
        if let Some(kinds) = &kind_filter {
            let cat = item["category"].as_str().unwrap_or("");
            let kind = item["kind"].as_str().unwrap_or("");
            let matches_kind = kinds.contains(kind)
                || (cat == "asset" && kinds.contains("asset"))
                || (cat == "note" && kind == "content" && kinds.contains("content"));
            if !matches_kind {
                continue;
            }
        }
        if let Some(q) = &query {
            if !blob.contains(q) {
                continue;
            }
        }
        matched.push(item);
    }

    let total_matched = matched.len();
    let truncated = total_matched > limit;
    matched.truncate(limit);

    Ok(json!({
        "success": true,
        "tool": "list_canvas_cards",
        "projectCardCount": project_card_count,
        "totalMatched": total_matched,
        "truncated": truncated,
        "sections": sections_list,
        "cards": matched,
    }))
}

pub(crate) fn read_cards(
    conn: &Connection,
    conversation_id: &str,
    turn_id: &str,
    args: &Value,
    supports_images: bool,
) -> AppResult<(Value, Vec<(String, String)>)> {
    let input: ReadArgs = serde_json::from_value(args.clone())
        .map_err(|_| error("read_canvas_cards 参数格式无效"))?;
    if input.card_ids.is_empty() || input.card_ids.len() > MAX_READ_CARDS {
        return Err(error("cardIds 须包含 1 到 20 个卡片 ID"));
    }
    let mut seen = HashSet::new();
    for id in &input.card_ids {
        if id.trim().is_empty() || !seen.insert(id) {
            return Err(error("cardIds 不能包含空值或重复 ID"));
        }
    }

    let (project_id, _, agent_node_id, _, _) =
        active_turn_context(conn, conversation_id, turn_id)?;
    let canvas = VisibleCanvas::load(conn, &project_id, &agent_node_id)?;

    let mut cards = Vec::new();
    let mut missing = Vec::new();
    let mut requested_images: Vec<(String, String)> = Vec::new();

    for card_id in &input.card_ids {
        if let Some(node) = canvas.workflow_by_id.get(card_id) {
            let kind = node["kind"].as_str().unwrap_or("");
            let title = canvas.workflow_title(node);
            let section = canvas.section_by_member.get(card_id);
            let prefer_section = section.map(|(s, _)| s.as_str());
            let prompt = node["prompt"].as_str().unwrap_or("");
            let refs_arr = node["promptReferences"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let readable_prompt = annotate_readable_prompt(prompt, refs_arr, &canvas, prefer_section);

            let prompt_refs: Vec<Value> = refs_arr
                .iter()
                .map(|r| {
                    let (from_id, from_title, from_port, from_cell, asset_name) =
                        canvas.resolve_binding_source(&r["input"], prefer_section);
                    let mut entry = json!({
                        "refId": r["id"],
                        "type": r["type"],
                        "label": r["label"],
                    });
                    if !r["slot"].is_null() {
                        entry["slot"] = r["slot"].clone();
                    }
                    if let Some(dir) = r["direction"].as_str() {
                        entry["direction"] = json!(dir);
                    }
                    if let Some(fid) = from_id {
                        entry["fromCardId"] = json!(fid);
                    }
                    if let Some(ftitle) = from_title {
                        entry["fromCardTitle"] = json!(ftitle);
                    }
                    if let Some(fp) = from_port {
                        entry["fromPort"] = json!(fp);
                    }
                    if let Some(fc) = from_cell {
                        entry["fromCellId"] = json!(fc);
                    }
                    if let Some(name) = asset_name {
                        entry["assetName"] = json!(name);
                    }
                    entry
                })
                .collect();

            let mut inputs_map = serde_json::Map::new();
            if let Some(inputs) = node["inputs"].as_object() {
                for (port, bindings) in inputs {
                    let list: Vec<Value> = bindings
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|binding| {
                            let (from_id, from_title, from_port, from_cell, asset_name) =
                                canvas.resolve_binding_source(binding, prefer_section);
                            let mut item = json!({});
                            if let Some(fid) = from_id {
                                item["fromCardId"] = json!(fid);
                            }
                            if let Some(ftitle) = from_title {
                                item["fromCardTitle"] = json!(ftitle);
                            }
                            if let Some(fp) = from_port {
                                item["fromPort"] = json!(fp);
                            }
                            if let Some(fc) = from_cell {
                                item["fromCellId"] = json!(fc);
                            }
                            if let Some(name) = asset_name {
                                item["assetName"] = json!(name);
                            }
                            if !binding["slot"].is_null() {
                                item["slot"] = binding["slot"].clone();
                            }
                            if !binding["referenceRanks"].is_null() {
                                item["referenceRanks"] = binding["referenceRanks"].clone();
                            }
                            if !binding["videoFrame"].is_null() {
                                item["videoFrame"] = binding["videoFrame"].clone();
                            }
                            if !binding["videoAudio"].is_null() {
                                item["videoAudio"] = binding["videoAudio"].clone();
                            }
                            item
                        })
                        .collect();
                    if !list.is_empty() {
                        inputs_map.insert(port.clone(), Value::Array(list));
                    }
                }
            }

            let mut settings = serde_json::Map::new();
            for key in [
                "provider",
                "ratio",
                "action",
                "skill",
                "triggerMode",
                "triggerCount",
                "loopMode",
                "loopCount",
                "loopStartItem",
                "chatProvider",
                "voice",
            ] {
                if !node[key].is_null() {
                    settings.insert(key.to_owned(), node[key].clone());
                }
            }
            if !node["generation"].is_null() {
                settings.insert("generation".into(), node["generation"].clone());
            }
            if let Some(comfy) = node["comfyVideo"].as_object() {
                let mut clean = comfy.clone();
                clean.remove("endpoint");
                settings.insert("comfyVideo".into(), Value::Object(clean));
            }

            let mut entry = json!({
                "cardId": card_id,
                "category": "workflow",
                "kind": kind,
                "title": title,
                "position": {
                    "x": node["x"].as_f64().unwrap_or(0.0).round() as i64,
                    "y": node["y"].as_f64().unwrap_or(0.0).round() as i64,
                },
                "prompt": prompt,
                "readablePrompt": readable_prompt,
                "promptReferences": prompt_refs,
                "inputs": Value::Object(inputs_map),
                "settings": Value::Object(settings),
            });
            if card_id == &canvas.agent_node_id {
                entry["isCurrentAgent"] = json!(true);
            }
            if let Some((sid, stitle)) = section {
                entry["sectionId"] = json!(sid);
                entry["sectionTitle"] = json!(stitle);
            }
            if let Some(text) = node["outputs"]["text"]["text"].as_str().filter(|s| !s.trim().is_empty()) {
                let (snippet, truncated) = truncate_chars(text, MAX_OUTPUT_TEXT_CHARS);
                entry["latestTextOutput"] = json!(snippet);
                if truncated {
                    entry["latestTextOutputTruncated"] = json!(true);
                }
            }
            cards.push(entry);
            continue;
        }

        if let Some(note) = canvas.note_by_id.get(card_id) {
            let kind = canvas.note_kind(note);
            let title = canvas.note_title(note);
            let note_type = note.payload["note_type"].as_str().unwrap_or("text");
            let mut entry = json!({
                "cardId": card_id,
                "category": if kind == "section" { "section" } else { "note" },
                "kind": kind,
                "noteType": note_type,
                "title": title,
                "position": { "x": note.x.round() as i64, "y": note.y.round() as i64 },
            });
            if let Some((sid, stitle)) = canvas.section_by_member.get(card_id) {
                entry["sectionId"] = json!(sid);
                entry["sectionTitle"] = json!(stitle);
            }
            if note_type == "document" {
                let raw = note.payload["text"].as_str().unwrap_or("");
                let (text, truncated) = truncate_chars(raw, MAX_DOCUMENT_TEXT_CHARS);
                entry["text"] = json!(text);
                if truncated {
                    entry["truncated"] = json!(true);
                }
            } else if note_type == "section" {
                entry["memberCardIds"] = note.payload["member_ids"].clone();
                if note.payload["artboard"].is_object() {
                    entry["isArtboard"] = json!(true);
                }
            } else {
                let rows = VisibleCanvas::note_rows(note);
                if rows.len() == 1 && rows[0].len() == 1 {
                    entry["text"] = json!(rows[0][0]);
                }
                entry["rows"] = json!(rows);
                let mut cell_image_refs = Vec::new();
                for (r_idx, row) in note.payload["cells"].as_array().into_iter().flatten().enumerate() {
                    for (c_idx, cell) in row.as_array().into_iter().flatten().enumerate() {
                        for img in cell["image_refs"].as_array().into_iter().flatten() {
                            if let Some(aid) = img["asset_id"].as_str() {
                                let name = canvas.asset_meta.get(aid).map(|m| m.name.clone());
                                let canvas_id = canvas.matching_asset_card(aid, None);
                                cell_image_refs.push(json!({
                                    "row": r_idx,
                                    "col": c_idx,
                                    "token": img["token"],
                                    "assetName": name,
                                    "fromCardId": canvas_id.unwrap_or_else(|| format!("asset:{aid}")),
                                }));
                            }
                        }
                    }
                }
                if !cell_image_refs.is_empty() {
                    entry["cellImageRefs"] = json!(cell_image_refs);
                }
                let connections = canvas.note_connections(card_id);
                if !connections.is_empty() {
                    entry["connections"] = json!(connections);
                }
            }
            cards.push(entry);
            continue;
        }

        if let Some(asset) = canvas.asset_card_by_id.get(card_id) {
            let title = canvas.asset_title(asset);
            let meta = asset.asset_id.as_deref().and_then(|id| canvas.asset_meta.get(id));
            let kind = meta.map_or("image", |m| asset_kind(&m.ext));
            let (tags, caption, generation_prompt, annotation) = match asset.asset_id.as_deref() {
                Some(aid) => asset_details(conn, aid)?,
                None => (Vec::new(), None, None, None),
            };
            let mut entry = json!({
                "cardId": card_id,
                "category": "asset",
                "kind": kind,
                "title": title,
                "position": { "x": asset.x.round() as i64, "y": asset.y.round() as i64 },
                "tags": tags,
            });
            if let Some(role) = &asset.role {
                entry["role"] = json!(role);
            }
            if let Some((sid, stitle)) = canvas.section_by_member.get(card_id) {
                entry["sectionId"] = json!(sid);
                entry["sectionTitle"] = json!(stitle);
            }
            if let Some(m) = meta {
                entry["width"] = json!(m.width);
                entry["height"] = json!(m.height);
                entry["duration"] = json!(m.duration);
            }
            if let Some(cap) = caption {
                entry["caption"] = json!(cap);
            }
            if let Some(gp) = generation_prompt {
                entry["generationPrompt"] = json!(gp);
            }
            if let Some(ann) = annotation {
                entry["annotation"] = json!(ann);
            }
            if input.include_images && kind == "image" {
                if let Some(aid) = asset.asset_id.as_deref() {
                    if supports_images {
                        if requested_images.len() < MAX_READ_IMAGES {
                            requested_images.push((card_id.clone(), aid.to_owned()));
                            entry["visualPreviewAttached"] = json!(true);
                        } else {
                            entry["visualPreviewAttached"] = json!(false);
                            entry["visualNote"] = json!("单次最多附带 4 张画布图片预览");
                        }
                    } else {
                        entry["visualPreviewAttached"] = json!(false);
                        entry["visualNote"] = json!("当前对话通道仅接收文本与素材元数据，未附带图片像素");
                    }
                }
            }
            cards.push(entry);
            continue;
        }

        missing.push(card_id.clone());
    }

    Ok((
        json!({
            "success": true,
            "tool": "read_canvas_cards",
            "cards": cards,
            "missingCardIds": missing,
        }),
        requested_images,
    ))
}

fn binding_matches_from_card(
    binding: &Value,
    from_card_id: &str,
    from_asset_id: Option<&str>,
) -> bool {
    if binding["nodeId"].as_str() == Some(from_card_id)
        || binding["canvasNodeId"].as_str() == Some(from_card_id)
        || binding["assetNodeId"].as_str() == Some(from_card_id)
    {
        return true;
    }
    if let Some(aid) = from_asset_id {
        if binding["assetId"].as_str() == Some(aid) && binding.get("assetNodeId").is_none() {
            return true;
        }
    }
    if let Some(explicit_aid) = from_card_id.strip_prefix("asset:") {
        if binding["assetId"].as_str() == Some(explicit_aid) {
            return true;
        }
    }
    false
}

fn validate_target_media_for_port(
    node_kind: &str,
    comfy_mode: Option<&str>,
    is_video_gen: bool,
    port: &str,
    extension: Option<&str>,
) -> AppResult<()> {
    let Some(ext) = extension else {
        return Ok(());
    };
    if (node_kind == "comfy-video" && matches!(port, "first-frame" | "last-frame" | "reference-image"))
        || (is_video_gen && port == "image")
    {
        if !is_static_image_ext(ext) {
            return Err(error("视频参考仅支持 PNG、JPEG、WebP 和 BMP 图片，请更换目标素材"));
        }
    } else if node_kind == "comfy-video" && port == "reference-video" {
        if !crate::media::probe::is_video(ext) {
            return Err(error("reference-video 端口仅支持视频素材"));
        }
    } else if node_kind == "comfy-video" && matches!(port, "r2v-audio" | "reference-audio") {
        if !crate::media::audio::is_audio(ext) {
            return Err(error("音频输入端口仅支持音频素材"));
        }
    } else if node_kind == "generation" && !is_video_gen && port == "image" && crate::media::audio::is_audio(ext) {
        return Err(error("音频素材不能作为图片生成参考"));
    }
    if node_kind == "comfy-video" && comfy_mode == Some("r2v") {
        let _ = r2v_reference_port(ext)?;
    }
    Ok(())
}

fn build_replacement_binding(
    original: &Value,
    port: &str,
    target: &ReplacementTarget,
    node_kind: &str,
    comfy_mode: Option<&str>,
    is_video_gen: bool,
) -> AppResult<Value> {
    let mut next = serde_json::Map::new();
    for meta_key in ["slot", "referenceRanks", "autoConnect", "mediaFilter"] {
        if let Some(v) = original.get(meta_key) {
            next.insert(meta_key.to_owned(), v.clone());
        }
    }
    match target {
        ReplacementTarget::Asset {
            asset_id,
            asset_node_id,
            extension,
        } => {
            validate_target_media_for_port(node_kind, comfy_mode, is_video_gen, port, Some(extension))?;
            next.insert("assetId".into(), json!(asset_id));
            if let Some(nid) = asset_node_id {
                next.insert("assetNodeId".into(), json!(nid));
            }
            if let Some(frame) = original.get("videoFrame") {
                if crate::media::probe::is_video(extension) {
                    let mut frame = frame.clone();
                    if let Some(obj) = frame.as_object_mut() {
                        obj.insert("assetId".into(), json!(asset_id));
                    }
                    next.insert("videoFrame".into(), frame);
                }
            }
            if let Some(audio) = original.get("videoAudio") {
                if crate::media::probe::is_video(extension) || crate::media::audio::is_audio(extension) {
                    let mut audio = audio.clone();
                    if let Some(obj) = audio.as_object_mut() {
                        obj.insert("assetId".into(), json!(asset_id));
                    }
                    next.insert("videoAudio".into(), audio);
                }
            }
        }
        ReplacementTarget::Note { canvas_node_id } => {
            next.insert("canvasNodeId".into(), json!(canvas_node_id));
            next.insert(
                "cellId".into(),
                json!(if port == "text" { "*text" } else { "*" }),
            );
        }
        ReplacementTarget::Workflow { node_id } => {
            next.insert("nodeId".into(), json!(node_id));
            next.insert(
                "portId".into(),
                json!(if port == "text" { "text" } else { "image" }),
            );
        }
    }
    Ok(Value::Object(next))
}

fn remap_binding(
    binding: &Value,
    port: &str,
    node_kind: &str,
    comfy_mode: Option<&str>,
    is_video_gen: bool,
    id_map: &HashMap<String, String>,
    cell_id_map: &HashMap<(String, String), String>,
    auto_connect_map: &mut HashMap<String, String>,
    replacements: &[(String, Option<String>, &ReplacementTarget)],
) -> AppResult<Option<Value>> {
    for (from_id, from_aid, target) in replacements {
        if binding_matches_from_card(binding, from_id, from_aid.as_deref()) {
            let mut replaced = build_replacement_binding(
                binding,
                port,
                target,
                node_kind,
                comfy_mode,
                is_video_gen,
            )?;
            if let Some(old_ac) = replaced.get("autoConnect").and_then(Value::as_str).map(str::to_owned) {
                let new_ac = auto_connect_map
                    .entry(old_ac)
                    .or_insert_with(|| uuid::Uuid::new_v4().to_string())
                    .clone();
                replaced["autoConnect"] = json!(new_ac);
            }
            return Ok(Some(replaced));
        }
    }

    let mut next = binding.clone();
    let Some(map) = next.as_object_mut() else {
        return Ok(Some(next));
    };
    map.remove("pendingCompletionSession");
    if let Some(old_ac) = map.get("autoConnect").and_then(Value::as_str).map(str::to_owned) {
        let new_ac = auto_connect_map
            .entry(old_ac)
            .or_insert_with(|| uuid::Uuid::new_v4().to_string())
            .clone();
        map.insert("autoConnect".into(), json!(new_ac));
    }

    if let Some(old_node) = map.get("nodeId").and_then(Value::as_str).map(str::to_owned) {
        if let Some(new_node) = id_map.get(&old_node) {
            map.insert("nodeId".into(), json!(new_node));
        } else if port == "signal" || map.get("portId").and_then(Value::as_str) == Some("signal") {
            return Ok(None);
        }
    }
    if let Some(old_canvas) = map.get("canvasNodeId").and_then(Value::as_str).map(str::to_owned) {
        if let Some(new_canvas) = id_map.get(&old_canvas) {
            map.insert("canvasNodeId".into(), json!(new_canvas));
            if let Some(old_cell) = map.get("cellId").and_then(Value::as_str).map(str::to_owned) {
                if let Some(new_cell) = cell_id_map.get(&(old_canvas, old_cell)) {
                    map.insert("cellId".into(), json!(new_cell));
                }
            }
        }
    }
    if let Some(old_asset_node) = map.get("assetNodeId").and_then(Value::as_str).map(str::to_owned) {
        if let Some(new_asset_node) = id_map.get(&old_asset_node) {
            map.insert("assetNodeId".into(), json!(new_asset_node));
        }
    }
    Ok(Some(Value::Object(map.clone())))
}

fn remap_binding_array(
    bindings: &Value,
    port: &str,
    node_kind: &str,
    comfy_mode: Option<&str>,
    is_video_gen: bool,
    id_map: &HashMap<String, String>,
    cell_id_map: &HashMap<(String, String), String>,
    auto_connect_map: &mut HashMap<String, String>,
    replacements: &[(String, Option<String>, &ReplacementTarget)],
) -> AppResult<Vec<Value>> {
    let mut out = Vec::new();
    for binding in bindings.as_array().into_iter().flatten() {
        if let Some(remapped) = remap_binding(
            binding,
            port,
            node_kind,
            comfy_mode,
            is_video_gen,
            id_map,
            cell_id_map,
            auto_connect_map,
            replacements,
        )? {
            out.push(remapped);
        }
    }
    Ok(out)
}

fn clone_note_payload(
    note: &CanvasNoteRow,
    new_id: &str,
    override_spec: Option<&CloneOverrideSpec>,
    cell_id_map: &mut HashMap<(String, String), String>,
) -> AppResult<(Value, f64, f64)> {
    let note_type = note.payload["note_type"].as_str().unwrap_or("text");
    let mut payload = note.payload.clone();
    let mut width = note.width;
    let mut height = note.height;

    if note_type == "document" {
        if let Some(spec) = override_spec {
            if spec.rows.is_some() {
                return Err(error("文档卡片只能修改 text 正文，不能使用 rows 表格"));
            }
            if let Some(text) = &spec.text {
                if text.chars().count() > MAX_DOCUMENT_TEXT_CHARS {
                    return Err(error("文档内容过长"));
                }
                payload["text"] = json!(text);
            }
        }
        parse_node_payload(CreativeNodeKind::Note, &payload.to_string()).map_err(|_| invalid())?;
        return Ok((payload, width, height));
    }

    let rows_override = if let Some(spec) = override_spec {
        match (&spec.text, &spec.rows) {
            (Some(text), None) => Some(vec![vec![text.clone()]]),
            (None, Some(rows)) => Some(rows.clone()),
            (Some(text), Some(rows)) if text.is_empty() => Some(rows.clone()),
            (Some(_), Some(_)) => {
                return Err(error("内容卡片须在 text 正文和 rows 表格中选一种"))
            }
            (None, None) => None,
        }
    } else {
        None
    };

    if let Some(rows) = rows_override {
        let columns = rows.first().map_or(0, Vec::len);
        if rows.is_empty()
            || rows.len() > 100
            || columns == 0
            || columns > 12
            || rows.iter().any(|r| r.len() != columns)
            || rows
                .iter()
                .flatten()
                .map(|s| s.chars().count())
                .sum::<usize>()
                > MAX_DOCUMENT_TEXT_CHARS
        {
            return Err(invalid());
        }
        let cells: Vec<Vec<Value>> = rows
            .iter()
            .enumerate()
            .map(|(r, row)| {
                row.iter()
                    .enumerate()
                    .map(|(c, text)| {
                        json!({
                            "id": format!("{new_id}-cell-{r}-{c}"),
                            "text": text,
                            "bold": false,
                            "italic": false,
                            "align": "left"
                        })
                    })
                    .collect()
            })
            .collect();
        if let Some(old_rows) = note.payload["cells"].as_array() {
            for (r, old_row) in old_rows.iter().enumerate() {
                for (c, old_cell) in old_row.as_array().into_iter().flatten().enumerate() {
                    if r < rows.len() && c < columns {
                        if let Some(old_cid) = old_cell["id"].as_str() {
                            cell_id_map.insert(
                                (note.id.clone(), old_cid.to_owned()),
                                format!("{new_id}-cell-{r}-{c}"),
                            );
                        }
                    }
                }
            }
        }
        payload["text"] = json!("");
        payload["cells"] = json!(cells);
        payload["column_widths"] = json!(vec![1; columns]);
        payload["row_heights"] = json!(vec![1; rows.len()]);
        width = width.max((columns as f64 * 200.0).max(320.0));
        height = height.max((rows.len() as f64 * 64.0 + 46.0).clamp(160.0, 2000.0));
    } else if let Some(cells) = payload.get_mut("cells").and_then(Value::as_array_mut) {
        for (r, row) in cells.iter_mut().enumerate() {
            for (c, cell) in row.as_array_mut().into_iter().flatten().enumerate() {
                if let Some(obj) = cell.as_object_mut() {
                    obj.remove("generation_ref");
                    let new_cid = format!("{new_id}-cell-{r}-{c}");
                    if let Some(old_cid) = obj.get("id").and_then(Value::as_str).map(str::to_owned) {
                        cell_id_map.insert((note.id.clone(), old_cid), new_cid.clone());
                    }
                    obj.insert("id".into(), json!(new_cid));
                }
            }
        }
    }

    parse_node_payload(CreativeNodeKind::Note, &payload.to_string()).map_err(|_| invalid())?;
    Ok((payload, width, height))
}

fn deduplicate_title(base: &str, used: &mut HashSet<String>) -> String {
    let trimmed = base.trim();
    let original = if trimmed.is_empty() { "卡片" } else { trimmed };
    let mut candidate = original.to_owned();
    let mut suffix = 2;
    while used.contains(&candidate) {
        candidate = format!("{} {suffix}", original.chars().take(74).collect::<String>());
        suffix += 1;
    }
    used.insert(candidate.clone());
    candidate
}

pub(crate) fn clone_cards_for_account(
    db: &Database,
    conversation: &str,
    turn: &str,
    call: &str,
    args: &Value,
    account: &str,
) -> AppResult<ChatCardAction> {
    if call.is_empty() || call.len() > 200 {
        return Err(invalid());
    }
    if args.to_string().len() > 128_000 {
        return Err(invalid());
    }
    let conn = db.conn.lock().unwrap();
    let tx = conn.unchecked_transaction()?;
    if let Some(action) = replay(&tx, conversation, turn, call, args)? {
        return Ok(action);
    }

    let (project, thread, agent_node_id, _, _) =
        active_turn_context(&tx, conversation, turn)?;
    let batch_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM local_chat_card_actions WHERE conversation_id=?1 AND turn_id=?2",
        params![conversation, turn],
        |r| r.get(0),
    )?;
    if batch_count >= 4 {
        return Err(error("本轮已创建 4 批卡片，请下一轮再添加"));
    }

    let input: CloneArgs = serde_json::from_value(args.clone())
        .map_err(|_| error("clone_canvas_cards 参数格式无效"))?;
    if input.source_card_ids.is_empty()
        || input.source_card_ids.len() > MAX_CLONE_CARDS
        || input.replace_inputs.len() > MAX_CLONE_CARDS
        || input.overrides.len() > MAX_CLONE_CARDS
    {
        return Err(invalid());
    }
    if let Some(st) = input.section_title.as_deref() {
        if st.trim().is_empty() || st.chars().count() > 80 {
            return Err(error("sectionTitle 须为 1 到 80 个字符"));
        }
    }

    let mut source_seen = HashSet::new();
    for id in &input.source_card_ids {
        if id.trim().is_empty() || !source_seen.insert(id.clone()) {
            return Err(error("sourceCardIds 不能包含空值或重复 ID"));
        }
    }
    let mut override_map: HashMap<String, &CloneOverrideSpec> = HashMap::new();
    for spec in &input.overrides {
        if !source_seen.contains(&spec.source_card_id) {
            return Err(error("overrides 中的 sourceCardId 必须包含在 sourceCardIds 中"));
        }
        if override_map
            .insert(spec.source_card_id.clone(), spec)
            .is_some()
        {
            return Err(error("overrides 中不能包含重复的 sourceCardId"));
        }
        if let Some(title) = &spec.title {
            if title.trim().is_empty() || title.chars().count() > 80 {
                return Err(error("卡片标题须为 1 到 80 个字符"));
            }
        }
    }

    let reference_ids: Vec<String> = serde_json::from_str(&tx.query_row(
        "SELECT reference_asset_ids FROM local_chat_messages WHERE conversation_id=?1 AND turn_id=?2 AND role='user'",
        params![conversation, turn],
        |r| r.get::<_, String>(0),
    )?)?;
    let mut references = Vec::with_capacity(reference_ids.len());
    for id in reference_ids {
        let (ext, path): (Option<String>, Option<String>) = tx
            .query_row(
                "SELECT ext,store_path FROM assets WHERE id=?1",
                [&id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| error("本轮参考素材已删除，本次未复制卡片"))?;
        references.push(CardReference {
            id,
            extension: extension_from_asset_row(ext.as_deref(), path.as_deref()),
        });
    }

    let canvas = VisibleCanvas::load(&tx, &project, &agent_node_id)?;

    // Validate all requested sourceCardIds are clonable workflow or content/document cards.
    for id in &input.source_card_ids {
        if let Some(wf) = canvas.workflow_by_id.get(id) {
            let kind = wf["kind"].as_str().unwrap_or("");
            if matches!(kind, "planner" | "director3d") {
                return Err(error("暂不支持复制该类型卡片"));
            }
            continue;
        }
        if let Some(note) = canvas.note_by_id.get(id) {
            if note.payload["note_type"] == "section" {
                return Err(error("不能直接复制分区卡片，请改为列出分区内的工作流与内容卡片 ID，并可选用 sectionTitle 自动归入新分区"));
            }
            continue;
        }
        if canvas.asset_card_by_id.contains_key(id) {
            return Err(error("不能直接复制素材原件卡片，如需替换参考素材请使用 replaceInputs"));
        }
        return Err(error(&format!("画布上找不到可复制的卡片：{id}")));
    }

    // Gather companion kind:"text" writer/source nodes linked to cloned notes.
    let mut companion_text_nodes: Vec<Value> = Vec::new();
    for node in canvas.doc["nodes"].as_array().into_iter().flatten() {
        if node["kind"] != "text" {
            continue;
        }
        let target_id = node["textTarget"]["nodeId"].as_str();
        let source_id = node["textSource"].as_str();
        if target_id.is_some_and(|id| source_seen.contains(id))
            || source_id.is_some_and(|id| source_seen.contains(id))
        {
            companion_text_nodes.push(node.clone());
        }
    }

    // Validate and resolve replaceInputs.
    let mut resolved_targets = Vec::with_capacity(input.replace_inputs.len());
    for spec in &input.replace_inputs {
        let target = match (&spec.to_card_id, &spec.to_attachment_alias) {
            (Some(cid), None) => {
                if let Some(asset) = canvas.asset_card_by_id.get(cid) {
                    let aid = asset
                        .asset_id
                        .clone()
                        .ok_or_else(|| error("目标素材卡片缺少关联原件，无法作为输入"))?;
                    let ext = canvas
                        .asset_meta
                        .get(&aid)
                        .map(|m| m.ext.clone())
                        .unwrap_or_default();
                    ReplacementTarget::Asset {
                        asset_id: aid,
                        asset_node_id: Some(cid.clone()),
                        extension: ext,
                    }
                } else if let Some(note) = canvas.note_by_id.get(cid) {
                    if note.payload["note_type"] == "section" {
                        return Err(error("replaceInputs 的目标不能是分区卡片"));
                    }
                    ReplacementTarget::Note {
                        canvas_node_id: cid.clone(),
                    }
                } else if canvas.workflow_by_id.contains_key(cid) {
                    ReplacementTarget::Workflow {
                        node_id: cid.clone(),
                    }
                } else {
                    return Err(error(&format!("replaceInputs 找不到目标卡片：{cid}")));
                }
            }
            (None, Some(alias)) => {
                let idx = image_alias_index(alias, &references)?;
                ReplacementTarget::Asset {
                    asset_id: references[idx].id.clone(),
                    asset_node_id: None,
                    extension: references[idx].extension.clone(),
                }
            }
            _ => {
                return Err(error("replaceInputs 每项须在 toCardId 和 toAttachmentAlias 中二选一"));
            }
        };
        let from_aid = canvas
            .asset_card_by_id
            .get(&spec.from_card_id)
            .and_then(|a| a.asset_id.clone());
        resolved_targets.push((spec.from_card_id.clone(), from_aid, target));
    }
    let replacements: Vec<(String, Option<String>, &ReplacementTarget)> = resolved_targets
        .iter()
        .map(|(f, a, t)| (f.clone(), a.clone(), t))
        .collect();

    // Allocate fresh IDs.
    let batch_id = ulid::Ulid::new().to_string();
    let mut id_map: HashMap<String, String> = HashMap::new();
    for (idx, old_id) in input.source_card_ids.iter().enumerate() {
        id_map.insert(old_id.clone(), format!("chat-card-{batch_id}-{idx}"));
    }
    let companion_offset = input.source_card_ids.len();
    for (idx, node) in companion_text_nodes.iter().enumerate() {
        if let Some(old_id) = node["id"].as_str() {
            id_map.insert(
                old_id.to_owned(),
                format!("chat-card-{batch_id}-{}", companion_offset + idx),
            );
        }
    }

    let mut cell_id_map: HashMap<(String, String), String> = HashMap::new();
    let mut auto_connect_map: HashMap<String, String> = HashMap::new();

    let mut cloned_notes: Vec<(String, String, Value, f64, f64, i64, String)> = Vec::new();
    let mut cloned_note_ids: HashSet<String> = HashSet::new();
    for old_id in &input.source_card_ids {
        let Some(note) = canvas.note_by_id.get(old_id) else {
            continue;
        };
        let new_id = id_map[old_id].clone();
        let spec = override_map.get(old_id).copied();
        let (mut payload, w, h) = clone_note_payload(note, &new_id, spec, &mut cell_id_map)?;
        let default_title = format!("{} 副本", canvas.note_title(note));
        let desired_title = spec
            .and_then(|s| s.title.as_deref())
            .map(str::trim)
            .unwrap_or(&default_title)
            .to_owned();
        let kind_label = canvas.note_kind(note).to_owned();
        payload["title"] = json!(desired_title);
        cloned_note_ids.insert(new_id.clone());
        cloned_notes.push((
            old_id.clone(),
            new_id,
            payload,
            w,
            h,
            note.z_index,
            kind_label,
        ));
    }

    let mut cloned_nodes: Vec<Value> = Vec::new();
    let mut desired_titles: HashMap<String, String> = HashMap::new();
    let mut card_entries: Vec<CreatedChatCard> = Vec::new();
    let mut visible_cloned_ids: Vec<String> = Vec::new();
    let mut visible_rects: Vec<Rect> = Vec::new();

    for (old_id, new_id, payload, w, h, _, kind_label) in &cloned_notes {
        let note = &canvas.note_by_id[old_id];
        desired_titles.insert(
            new_id.clone(),
            payload["title"].as_str().unwrap_or("内容卡片").to_owned(),
        );
        visible_cloned_ids.push(new_id.clone());
        visible_rects.push(Rect {
            x: note.x,
            y: note.y,
            width: *w,
            height: *h,
        });
        card_entries.push(CreatedChatCard {
            alias: old_id.clone(),
            id: new_id.clone(),
            kind: kind_label.clone(),
            title: desired_titles[new_id].clone(),
        });
    }

    // Clone workflow nodes (and companion text nodes).
    let workflow_sources: Vec<(String, Value, bool)> = input
        .source_card_ids
        .iter()
        .filter_map(|id| {
            canvas
                .workflow_by_id
                .get(id)
                .map(|node| (id.clone(), node.clone(), true))
        })
        .chain(companion_text_nodes.iter().filter_map(|node| {
            node["id"]
                .as_str()
                .map(|id| (id.to_owned(), node.clone(), false))
        }))
        .collect();

    for (old_id, original, is_visible) in workflow_sources {
        let new_id = id_map[&old_id].clone();
        let mut node = original.clone();
        node["id"] = json!(new_id);
        node["outputs"] = json!({});
        node["outputPorts"] = json!([]);
        node["sessionNodeIds"] = json!([]);
        node["resultNodeIds"] = json!([]);
        node["activeSessionNodeId"] = Value::Null;
        if let Some(obj) = node.as_object_mut() {
            for transient in [
                "chatConversationId",
                "resultGroupId",
                "profileCache",
                "describeCache",
                "planning",
                "templateInstance",
                "triggerSchedule",
                "completionSeen",
                "directorVideoId",
                "directorVideoRenderKey",
                "sequenceReference",
                "sequenceInputs",
            ] {
                obj.remove(transient);
            }
        }

        let node_kind = node["kind"].as_str().unwrap_or("").to_owned();
        let is_video_gen = node_kind == "generation" && node["generation"]["media"] == "video";
        let comfy_mode = node["comfyVideo"]["mode"].as_str().map(str::to_owned);

        // Remap textSource / textTarget on companion kind:"text" nodes.
        if node_kind == "text" {
            if let Some(old_src) = node["textSource"].as_str().map(str::to_owned) {
                if let Some(new_src) = id_map.get(&old_src) {
                    node["textSource"] = json!(new_src);
                }
            }
            if let Some(old_target) = node["textTarget"]["nodeId"].as_str().map(str::to_owned) {
                if let Some(new_target) = id_map.get(&old_target) {
                    node["textTarget"]["nodeId"] = json!(new_target);
                    if let Some(old_cell) =
                        node["textTarget"]["cellId"].as_str().map(str::to_owned)
                    {
                        if let Some(new_cell) = cell_id_map.get(&(old_target.clone(), old_cell)) {
                            node["textTarget"]["cellId"] = json!(new_cell);
                        }
                    }
                    for field in ["cellIds", "axisCellIds"] {
                        if let Some(arr) = node["textTarget"]
                            .get_mut(field)
                            .and_then(Value::as_array_mut)
                        {
                            for item in arr {
                                if let Some(cid) = item.as_str().map(str::to_owned) {
                                    if let Some(new_cell) =
                                        cell_id_map.get(&(old_target.clone(), cid))
                                    {
                                        *item = json!(new_cell);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // Remap inputs.
        if let Some(old_inputs) = original["inputs"].as_object() {
            let mut next_inputs = serde_json::Map::new();
            for (port, bindings) in old_inputs {
                let remapped = remap_binding_array(
                    bindings,
                    port,
                    &node_kind,
                    comfy_mode.as_deref(),
                    is_video_gen,
                    &id_map,
                    &cell_id_map,
                    &mut auto_connect_map,
                    &replacements,
                )?;
                if !remapped.is_empty() {
                    next_inputs.insert(port.clone(), Value::Array(remapped));
                }
            }
            node["inputs"] = Value::Object(next_inputs);
        }

        // Remap savedComfyAudio & savedComfyR2V.
        if let Some(audio) = original.get("savedComfyAudio") {
            let remapped = remap_binding_array(
                audio,
                "reference-audio",
                &node_kind,
                comfy_mode.as_deref(),
                is_video_gen,
                &id_map,
                &cell_id_map,
                &mut auto_connect_map,
                &replacements,
            )?;
            if remapped.is_empty() {
                node.as_object_mut().unwrap().remove("savedComfyAudio");
            } else {
                node["savedComfyAudio"] = Value::Array(remapped);
            }
        }
        if let Some(r2v) = original.get("savedComfyR2V").and_then(Value::as_object) {
            let mut next_r2v = serde_json::Map::new();
            for (port, bindings) in r2v {
                let remapped = remap_binding_array(
                    bindings,
                    port,
                    &node_kind,
                    comfy_mode.as_deref(),
                    is_video_gen,
                    &id_map,
                    &cell_id_map,
                    &mut auto_connect_map,
                    &replacements,
                )?;
                if !remapped.is_empty() {
                    next_r2v.insert(port.clone(), Value::Array(remapped));
                }
            }
            if next_r2v.is_empty() {
                node.as_object_mut().unwrap().remove("savedComfyR2V");
            } else {
                node["savedComfyR2V"] = Value::Object(next_r2v);
            }
        }

        let spec = override_map.get(&old_id).copied();
        if let Some(spec) = spec {
            if spec.text.is_some() || spec.rows.is_some() {
                return Err(error("工作流卡片请使用 prompt 字段调整提示词，不能使用 text 或 rows"));
            }
            for add in &spec.add_inputs {
                let target = match (&add.card_id, &add.attachment_alias) {
                    (Some(cid), None) => {
                        if let Some(asset) = canvas.asset_card_by_id.get(cid) {
                            let aid = asset
                                .asset_id
                                .clone()
                                .ok_or_else(|| error("目标素材卡片缺少关联原件"))?;
                            let ext = canvas
                                .asset_meta
                                .get(&aid)
                                .map(|m| m.ext.clone())
                                .unwrap_or_default();
                            ReplacementTarget::Asset {
                                asset_id: aid,
                                asset_node_id: Some(cid.clone()),
                                extension: ext,
                            }
                        } else if let Some(note) = canvas.note_by_id.get(cid) {
                            if note.payload["note_type"] == "section" {
                                return Err(error("addInputs 不能连接分区卡片"));
                            }
                            ReplacementTarget::Note {
                                canvas_node_id: id_map.get(cid).cloned().unwrap_or_else(|| cid.clone()),
                            }
                        } else if canvas.workflow_by_id.contains_key(cid) {
                            ReplacementTarget::Workflow {
                                node_id: id_map.get(cid).cloned().unwrap_or_else(|| cid.clone()),
                            }
                        } else {
                            return Err(error(&format!("addInputs 找不到目标卡片：{cid}")));
                        }
                    }
                    (None, Some(alias)) => {
                        let idx = image_alias_index(alias, &references)?;
                        ReplacementTarget::Asset {
                            asset_id: references[idx].id.clone(),
                            asset_node_id: None,
                            extension: references[idx].extension.clone(),
                        }
                    }
                    _ => {
                        return Err(error("addInputs 每项须在 cardId 和 attachmentAlias 中二选一"));
                    }
                };
                if node_kind == "comfy-video" {
                    let mode = comfy_mode.as_deref().unwrap_or("frames");
                    let allowed = match mode {
                        "text" => add.port == "text",
                        "reference" => matches!(add.port.as_str(), "text" | "first-frame"),
                        "frames" => matches!(add.port.as_str(), "text" | "first-frame" | "last-frame"),
                        "r2v" => matches!(
                            add.port.as_str(),
                            "text" | "reference-image" | "reference-video" | "r2v-audio"
                        ),
                        _ => false,
                    };
                    if !allowed {
                        return Err(error(&format!(
                            "H3 {mode} 模式不支持添加 {} 端口输入",
                            add.port
                        )));
                    }
                } else if !matches!(add.port.as_str(), "image" | "text") {
                    return Err(error(&format!("该卡片不支持 {} 输入端口", add.port)));
                }
                let binding = build_replacement_binding(
                    &json!({}),
                    &add.port,
                    &target,
                    &node_kind,
                    comfy_mode.as_deref(),
                    is_video_gen,
                )?;
                if node["inputs"].get(&add.port).is_none() {
                    node["inputs"][&add.port] = json!([]);
                }
                let arr = node["inputs"][&add.port].as_array_mut().unwrap();
                if matches!(add.port.as_str(), "first-frame" | "last-frame") && !arr.is_empty() {
                    return Err(error("H3 首帧/尾帧端口最多只能连接一张图片"));
                }
                if !arr.iter().any(|existing| existing == &binding) {
                    arr.push(binding);
                }
            }

            if let Some(new_prompt) = &spec.prompt {
                let trimmed = new_prompt.trim();
                if trimmed.is_empty() || trimmed.chars().count() > 8000 {
                    return Err(error("prompt 须为 1 到 8000 个字符"));
                }
                let valid_ref_ids: HashSet<&str> = original["promptReferences"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|r| r["id"].as_str())
                    .collect();
                for token in extract_at_tokens(trimmed) {
                    if !valid_ref_ids.contains(token) {
                        let available: Vec<&str> = valid_ref_ids.iter().copied().collect();
                        return Err(error(&format!(
                            "override prompt 包含无效引用 @[{token}]；该卡片可用引用为：{available:?}"
                        )));
                    }
                }
                node["prompt"] = json!(trimmed);
                if let Some(obj) = node.as_object_mut() {
                    for cache in ["h3Prompt", "videoPrompt", "voicePrompt"] {
                        obj.remove(cache);
                    }
                }
            }
        }

        // Remap surviving promptReferences and rewrite @[old_ref_id] -> @[new_ref_id].
        if let Some(old_refs) = original["promptReferences"].as_array() {
            let mut prompt_text = node["prompt"].as_str().unwrap_or("").to_owned();
            let used_tokens: HashSet<String> = extract_at_tokens(&prompt_text)
                .into_iter()
                .map(str::to_owned)
                .collect();
            let mut next_refs = Vec::new();
            for r in old_refs {
                let Some(old_ref_id) = r["id"].as_str() else {
                    continue;
                };
                if !used_tokens.contains(old_ref_id) {
                    continue;
                }
                let new_ref_id = format!("clone-ref-{}", ulid::Ulid::new());
                let ref_port = r["type"].as_str().unwrap_or("image");
                let mut cloned_ref = r.clone();
                cloned_ref["id"] = json!(new_ref_id);
                if let Some(remapped_input) = remap_binding(
                    &r["input"],
                    ref_port,
                    &node_kind,
                    comfy_mode.as_deref(),
                    is_video_gen,
                    &id_map,
                    &cell_id_map,
                    &mut auto_connect_map,
                    &replacements,
                )? {
                    if let Some(aid) = remapped_input["assetId"].as_str() {
                        cloned_ref["assetId"] = json!(aid);
                    } else if let Some(obj) = cloned_ref.as_object_mut() {
                        obj.remove("assetId");
                    }
                    cloned_ref["input"] = remapped_input;
                }
                prompt_text = prompt_text.replace(&format!("@[{old_ref_id}]"), &format!("@[{new_ref_id}]"));
                next_refs.push(cloned_ref);
            }
            node["prompt"] = json!(prompt_text);
            if next_refs.is_empty() {
                node.as_object_mut().unwrap().remove("promptReferences");
            } else {
                node["promptReferences"] = Value::Array(next_refs);
            }
        }

        // Reconcile videoOptions.kind if video generation inputs changed.
        if is_video_gen {
            let count = node["inputs"]["image"].as_array().map_or(0, Vec::len);
            let dynamic = node["inputs"]["image"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|i| i.get("assetId").is_none());
            if let Some(kind_val) = node["generation"]["videoOptions"]["kind"].as_str() {
                let next_mode = if count == 0 {
                    "text2video"
                } else if dynamic || count > 2 {
                    "multimodal2video"
                } else if kind_val == "text2video" && count == 1 {
                    "image2video"
                } else if kind_val == "text2video" {
                    "multimodal2video"
                } else {
                    kind_val
                };
                node["generation"]["videoOptions"]["kind"] = json!(next_mode);
            }
        }

        if is_visible {
            let default_title = format!("{} 副本", canvas.workflow_title(&original));
            let desired_title = spec
                .and_then(|s| s.title.as_deref())
                .map(str::trim)
                .unwrap_or(&default_title)
                .to_owned();
            desired_titles.insert(new_id.clone(), desired_title.clone());
            visible_cloned_ids.push(new_id.clone());
            visible_rects.push(batch_node_rect(&node));
            card_entries.push(CreatedChatCard {
                alias: old_id,
                id: new_id,
                kind: node_kind,
                title: desired_title,
            });
        }
        cloned_nodes.push(node);
    }

    // Check R2V limits on cloned comfy-video cards.
    for node in cloned_nodes.iter().filter(|n| n["comfyVideo"]["mode"] == "r2v") {
        for (port, limit) in [("reference-image", 9), ("reference-video", 3), ("r2v-audio", 3)] {
            if node["inputs"][port].as_array().is_some_and(|inputs| inputs.len() > limit) {
                return Err(error("H3 R2V 最多连接 9 张图片、3 段视频和 3 段音频"));
            }
        }
    }

    // Validate runCard if specified.
    if let Some(run_alias) = input.run_card.as_deref() {
        let Some(run_id) = id_map.get(run_alias) else {
            return Err(error("runCard 必须是 sourceCardIds 中的一张工作流卡片"));
        };
        let target = cloned_nodes
            .iter()
            .find(|n| n["id"] == *run_id)
            .ok_or_else(|| error("runCard 必须是可执行的工作流卡片"))?;
        let kind = target["kind"].as_str().unwrap_or("");
        if !matches!(kind, "generation" | "comfy-video" | "loop" | "trigger") {
            return Err(error("runCard 仅支持 generation、comfy-video、loop 或 trigger 卡片"));
        }
        if kind == "trigger"
            && (target["inputs"]["completion"].is_array()
                || (!target["triggerMode"].is_null() && target["triggerMode"] != "manual"))
        {
            return Err(error("立即触发下游请选择手动触发卡"));
        }
        if target["comfyVideo"]["mode"] == "r2v"
            && ["reference-image", "reference-video", "r2v-audio"]
                .iter()
                .all(|port| target["inputs"][*port].as_array().is_none_or(Vec::is_empty))
        {
            return Err(error("运行 H3 R2V 前请连接至少一个参考素材"));
        }
    }

    // Compute relative layout & collision-free placement.
    let min_x = visible_rects.iter().map(|r| r.x).fold(f64::INFINITY, f64::min);
    let min_y = visible_rects.iter().map(|r| r.y).fold(f64::INFINITY, f64::min);
    let max_x = visible_rects
        .iter()
        .map(|r| r.x + r.width)
        .fold(f64::NEG_INFINITY, f64::max);
    let max_y = visible_rects
        .iter()
        .map(|r| r.y + r.height)
        .fold(f64::NEG_INFINITY, f64::max);

    let (pad_left, pad_top, pad_right, pad_bottom) = if input.section_title.is_some() {
        (72.0, 96.0, 72.0, 64.0)
    } else {
        (0.0, 0.0, 0.0, 0.0)
    };
    let bbox_w = (max_x - min_x).max(320.0) + pad_left + pad_right;
    let bbox_h = (max_y - min_y).max(280.0) + pad_top + pad_bottom;
    let target_rect = Rect {
        x: max_x + 64.0,
        y: min_y - pad_top,
        width: bbox_w,
        height: bbox_h,
    };
    let occupied = visible_obstacles(&tx, &project, &canvas.doc, &[], None)?;
    let (placed_x, placed_y) = near(target_rect, &occupied, f64::NEG_INFINITY);
    let dx = (placed_x + pad_left) - min_x;
    let dy = (placed_y + pad_top) - min_y;

    for node in &mut cloned_nodes {
        let nx = node["x"].as_f64().unwrap_or(0.0) + dx;
        let ny = node["y"].as_f64().unwrap_or(0.0) + dy;
        node["x"] = json!(nx);
        node["y"] = json!(ny);
    }

    let mut note_inserts: Vec<(String, Value, f64, f64, f64, f64, i64)> = Vec::new();
    for (old_id, new_id, payload, w, h, z, _) in cloned_notes {
        let orig = &canvas.note_by_id[&old_id];
        note_inserts.push((new_id, payload, orig.x + dx, orig.y + dy, w, h, z));
    }

    // Deduplicate card titles against existing doc.cardNames.
    let mut used_titles: HashSet<String> = canvas.card_names.values().cloned().collect();
    let mut final_names = serde_json::Map::new();
    for card in &mut card_entries {
        let final_title = deduplicate_title(&desired_titles[&card.id], &mut used_titles);
        card.title = final_title.clone();
        final_names.insert(card.id.clone(), json!(final_title));
    }
    for (new_id, payload, _, _, _, _, _) in &mut note_inserts {
        if let Some(title) = final_names.get(new_id).and_then(Value::as_str) {
            payload["title"] = json!(title);
        }
    }

    if let Some(section_title) = input.section_title.as_deref() {
        let section_id = format!("chat-card-{batch_id}-section");
        let final_title = deduplicate_title(section_title, &mut used_titles);
        let payload = json!({
            "schema_version": 1,
            "note_type": "section",
            "text": final_title,
            "title": final_title,
            "cells": [],
            "member_ids": visible_cloned_ids,
        });
        parse_node_payload(CreativeNodeKind::Note, &payload.to_string()).map_err(|_| invalid())?;
        final_names.insert(section_id.clone(), json!(final_title));
        card_entries.push(CreatedChatCard {
            alias: "section".into(),
            id: section_id.clone(),
            kind: "section".into(),
            title: final_title,
        });
        note_inserts.push((section_id, payload, placed_x, placed_y, bbox_w, bbox_h, 0));
    }

    // Merge into workflow document and validate before writing anything.
    let mut next_doc = canvas.doc;
    if next_doc.get("nodes").and_then(Value::as_array).is_none() {
        next_doc["nodes"] = json!([]);
    }
    next_doc["nodes"]
        .as_array_mut()
        .ok_or_else(invalid)?
        .extend(cloned_nodes.clone());
    if next_doc.get("cardNames").is_none() {
        next_doc["cardNames"] = json!({});
    }
    next_doc["cardNames"]
        .as_object_mut()
        .ok_or_else(invalid)?
        .extend(final_names.clone());

    let now = Utc::now().timestamp_millis();
    let mut note_records = Vec::new();
    for (nid, payload, x, y, w, h, z) in &note_inserts {
        tx.execute(
            "INSERT INTO canvas_nodes(id,project_id,thread_id,kind,payload_json,x,y,width,height,z_index,created_at,updated_at)
             VALUES(?1,?2,?3,'note',?4,?5,?6,?7,?8,?9,?10,?10)",
            params![nid, project, thread, payload.to_string(), x, y, w, h, z, now / 1000],
        )?;
        note_records.push(note_snapshot(&tx, nid)?.unwrap());
    }
    save_workflow(&tx, &project, canvas.revision, &next_doc)?;
    for reference in &references {
        tx.execute(
            "INSERT OR IGNORE INTO project_assets(project_id,asset_id,created_at) VALUES(?1,?2,?3)",
            params![project, reference.id, now / 1000],
        )?;
    }

    let mut footprint = json!({
        "nodes": cloned_nodes,
        "notes": note_records,
        "names": final_names,
    });
    let run_status = input.run_card.as_deref().map(|source_alias| {
        let target_id = &id_map[source_alias];
        footprint["runTarget"] = json!(target_id);
        footprint["runAccount"] = json!(account);
        footprint["runStatus"] = json!("requested");
        "requested".to_owned()
    });

    let result = ChatCardAction {
        id: batch_id.clone(),
        conversation_id: conversation.into(),
        turn_id: turn.into(),
        call_id: call.into(),
        status: "created".into(),
        cards: card_entries,
        run_status,
        sequence_id: None,
        slot_id: None,
        fresh: true,
        created_at: now,
        undone_at: None,
    };
    tx.execute(
        "INSERT INTO local_chat_card_actions(id,conversation_id,turn_id,call_id,args_json,cards_json,footprint_json,status,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,'created',?8)",
        params![
            batch_id,
            conversation,
            turn,
            call,
            args.to_string(),
            serde_json::to_string(&result.cards)?,
            footprint.to_string(),
            now
        ],
    )?;
    tx.execute(
        "UPDATE local_chat_conversations SET revision=revision+1,updated_at=?2 WHERE id=?1",
        params![conversation, now],
    )?;
    tx.execute(
        "UPDATE project_canvases SET updated_at=?2 WHERE project_id=?1",
        params![project, now / 1000],
    )?;
    tx.commit()?;
    Ok(result)
}

#[cfg(test)]
#[path = "local_chat_canvas_tests.rs"]
mod tests;
