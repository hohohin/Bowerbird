//! Narrow chat-to-canvas compiler. Model arguments never contain storage IDs or execution state.
#[path = "local_chat_canvas.rs"]
pub(crate) mod canvas;
#[path = "local_chat_sequence.rs"]
pub(crate) mod sequence;

use super::project_canvas::placement::{near, visible_obstacles, workflow_rect, Rect};
use crate::{
    db::Database,
    error::{AppError, AppResult},
};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub(super) fn error(message: &str) -> AppError {
    AppError::Other(message.into())
}
pub(super) fn invalid() -> AppError {
    error("卡片参数无效，请调整内容后重试；本次未创建卡片")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatCardDefaults {
    pub provider: String,
    pub video_channel: String,
    pub video_options: VideoDefaults,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct VideoDefaults {
    pub kind: String,
    pub model_version: String,
    pub duration: u32,
    pub video_resolution: String,
}
impl Default for ChatCardDefaults {
    fn default() -> Self {
        Self {
            provider: "codex".into(),
            video_channel: "jimeng".into(),
            video_options: VideoDefaults {
                kind: "text2video".into(),
                model_version: "seedance2.5".into(),
                duration: 5,
                video_resolution: "720p".into(),
            },
        }
    }
}
pub(crate) fn card_tool_spec() -> &'static Value {
    static TOOL: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("../../../../cloud/supabase/functions/_shared/chat-card-tool.json"))
            .expect("bundled card tool schema is valid JSON")
    });
    &TOOL
}

fn listed_image_provider(provider: &str) -> bool {
    card_tool_spec()["inputSchema"]["properties"]["cards"]["items"]["properties"]["provider"]["enum"]
        .as_array().expect("image provider catalog").iter().any(|key| key.as_str() == Some(provider))
}

impl ChatCardDefaults {
    pub fn validate(&self) -> AppResult<()> {
        if !(listed_image_provider(&self.provider)
            || self.provider.starts_with("bowerbird-cloud-image_"))
            || self.provider.len() > 100
            || !self
                .provider
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            || !matches!(self.video_channel.as_str(), "jimeng" | "cloud")
            || !matches!(
                self.video_options.kind.as_str(),
                "text2video" | "image2video" | "frames2video" | "multimodal2video"
            )
            || !matches!(
                self.video_options.model_version.as_str(),
                "seedance2.5"
                    | "seedance2.0"
                    | "seedance2.0mini"
                    | "seedance2.0fast"
                    | "seedance2.0_vip"
                    | "seedance2.0fast_vip"
                    | "seedance1.5pro"
                    | "seedance1.0fast"
            )
            || !(4..=30).contains(&self.video_options.duration)
            || !matches!(
                self.video_options.video_resolution.as_str(),
                "480p" | "720p" | "1080p" | "4k"
            )
        {
            return Err(error("当前卡片生成选项无效，请重新选择生成选项"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedChatCard {
    pub alias: String,
    pub id: String,
    pub kind: String,
    pub title: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatCardAction {
    pub id: String,
    pub conversation_id: String,
    pub turn_id: String,
    pub call_id: String,
    pub status: String,
    pub cards: Vec<CreatedChatCard>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_status: Option<String>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub sequence_id: Option<String>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub slot_id: Option<String>,
    #[serde(skip)]
    pub fresh: bool,
    pub created_at: i64,
    pub undone_at: Option<i64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CardBatch {
    cards: Vec<CardSpec>,
    #[serde(rename = "runCard")]
    run_card: Option<String>,
    #[serde(default)]
    sections: Vec<SectionSpec>,
    #[serde(default)]
    connections: Vec<ConnectionSpec>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SectionSpec {
    id: String,
    title: String,
    members: Vec<String>,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum CardSpec {
    Generation {
        id: String,
        title: String,
        prompt: String,
        #[serde(rename = "mediaType")]
        media_type: String,
        provider: Option<String>,
        #[serde(rename = "videoChannel")]
        video_channel: Option<String>,
        #[serde(rename = "videoOptions")]
        video_options: Option<VideoDefaults>,
        ratio: Option<String>,
        #[serde(default, rename = "referenceAliases")]
        reference_aliases: Vec<String>,
    },
    #[serde(rename = "comfy-video")]
    ComfyVideo {
        id: String,
        title: String,
        prompt: String,
        mode: Option<String>,
        seconds: Option<u32>,
        ratio: Option<String>,
        resolution: Option<f64>,
        #[serde(rename = "firstFrameAlias")]
        first_frame_alias: Option<String>,
        #[serde(rename = "lastFrameAlias")]
        last_frame_alias: Option<String>,
        #[serde(default, rename = "referenceAliases")]
        reference_aliases: Vec<String>,
    },
    Content {
        id: String,
        title: String,
        text: Option<String>,
        rows: Option<Vec<Vec<String>>>,
    },
    Trigger {
        id: String,
        title: String,
        count: Option<u32>,
        #[serde(rename = "triggerMode")]
        trigger_mode: Option<String>,
        #[serde(rename = "dailyAt")]
        daily_at: Option<String>,
        #[serde(rename = "runAt")]
        run_at: Option<String>,
    },
    Loop {
        id: String,
        title: String,
        mode: String,
        count: Option<u32>,
        source: Option<String>,
        body: Vec<String>,
    },
}
impl CardSpec {
    fn identity(&self) -> (&str, &str, &str) {
        match self {
            Self::Generation { id, title, .. } => (id, title, "generation"),
            Self::ComfyVideo { id, title, .. } => (id, title, "comfy-video"),
            Self::Content { id, title, .. } => (id, title, "content"),
            Self::Trigger { id, title, .. } => (id, title, "trigger"),
            Self::Loop { id, title, .. } => (id, title, "loop"),
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConnectionSpec {
    from: String,
    to: String,
    output: String,
    input: String,
}
struct Compilation {
    cards: Vec<CreatedChatCard>,
    nodes: Vec<Value>,
    notes: Vec<Value>,
    names: serde_json::Map<String, Value>,
}

// Workflow outputs start 64 units after their producer. The regular gallery is
// 260 units wide; a local video uses a 280-unit asset card.
pub(super) fn batch_node_rect(node: &Value) -> Rect {
    let mut rect = workflow_rect(node);
    if node["kind"] == "generation" || node["kind"] == "comfy-video" {
        let ratio = node["comfyVideo"]["ratio"]
            .as_str()
            .or(node["ratio"].as_str())
            .and_then(|ratio| ratio.split_once(':'))
            .and_then(|(w, h)| Some(h.parse::<f64>().ok()? / w.parse::<f64>().ok()?))
            .filter(|aspect| aspect.is_finite() && *aspect > 0.0)
            .unwrap_or(1.0);
        rect.width += 64.0 + 280.0;
        rect.height = rect.height.max(280.0 * ratio + 32.0);
        if node["kind"] == "comfy-video" {
            rect.height = rect.height.max(720.0);
        }
    }
    rect
}

fn valid_identity(alias: &str, title: &str) -> bool {
    !alias.is_empty()
        && alias.len() <= 40
        && alias
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        && !title.trim().is_empty()
        && title.chars().count() <= 80
}

fn place_section_groups(
    sections: &[SectionSpec],
    aliases: &HashMap<String, (String, String)>,
    cards: &mut Vec<CreatedChatCard>,
    nodes: &mut [Value],
    notes: &mut Vec<Value>,
    names: &mut serde_json::Map<String, Value>,
    anchor: (f64, f64),
) -> AppResult<()> {
    let mut grouped = HashSet::new();
    let mut groups: Vec<Vec<String>> = sections
        .iter()
        .map(|section| {
            section
                .members
                .iter()
                .map(|alias| {
                    let id = aliases[alias].0.clone();
                    grouped.insert(id.clone());
                    id
                })
                .collect()
        })
        .collect();
    let ungrouped: Vec<String> = cards
        .iter()
        .filter(|card| !grouped.contains(&card.id))
        .map(|card| card.id.clone())
        .collect();
    if !ungrouped.is_empty() {
        groups.push(ungrouped);
    }
    // Content tables expand to their minimum editable row height in the canvas.
    // Persist that size now so the section and its undo footprint match the rendered card.
    for note in notes.iter_mut() {
        let rows = note["payload"]["cells"].as_array().unwrap().len();
        note["height"] = json!(note["height"]
            .as_f64()
            .unwrap()
            .max(rows as f64 * 64.0 + 46.0));
    }
    let mut grids = Vec::new();
    let mut group_widths = [0.0f64; 2];
    let mut group_heights = vec![0.0f64; (groups.len() + 1) / 2];
    for (index, members) in groups.iter().enumerate() {
        let mut widths = vec![340.0f64; members.len().min(3)];
        let mut heights = vec![600.0f64; (members.len() + 2) / 3];
        for (member_index, id) in members.iter().enumerate() {
            if let Some(note) = notes.iter().find(|note| note["id"] == *id) {
                widths[member_index % 3] =
                    widths[member_index % 3].max(note["width"].as_f64().unwrap());
                heights[member_index / 3] =
                    heights[member_index / 3].max(note["height"].as_f64().unwrap());
            } else if let Some(node) = nodes.iter().find(|n| n["id"] == *id) {
                let rect = batch_node_rect(node);
                widths[member_index % 3] = widths[member_index % 3].max(rect.width);
                heights[member_index / 3] = heights[member_index / 3].max(rect.height);
            }
        }
        let width = widths.iter().sum::<f64>() + (widths.len() - 1) as f64 * 96.0 + 144.0;
        let height = heights.iter().sum::<f64>() + (heights.len() - 1) as f64 * 104.0 + 160.0;
        group_widths[index % 2] = group_widths[index % 2].max(width);
        group_heights[index / 2] = group_heights[index / 2].max(height);
        grids.push((widths, heights, width, height));
    }
    for (index, members) in groups.iter().enumerate() {
        let (widths, heights, width, height) = &grids[index];
        let x = anchor.0
            + group_widths[..index % 2]
                .iter()
                .map(|v| v + 160.0)
                .sum::<f64>();
        let y = anchor.1
            + group_heights[..index / 2]
                .iter()
                .map(|v| v + 160.0)
                .sum::<f64>();
        for (member_index, id) in members.iter().enumerate() {
            let target = if let Some(note) = notes.iter_mut().find(|note| note["id"] == *id) {
                note
            } else {
                nodes.iter_mut().find(|node| node["id"] == *id).unwrap()
            };
            target["x"] = json!(
                x + 72.0
                    + widths[..member_index % 3]
                        .iter()
                        .map(|v| v + 96.0)
                        .sum::<f64>()
            );
            target["y"] = json!(
                y + 96.0
                    + heights[..member_index / 3]
                        .iter()
                        .map(|v| v + 104.0)
                        .sum::<f64>()
            );
        }
        if let Some(section) = sections.get(index) {
            let id = &aliases[&section.id].0;
            let title = section.title.trim();
            let payload = json!({"schema_version":1,"note_type":"section","text":title,"title":title,"cells":[],"member_ids":members});
            crate::core::creative_session_contract::parse_node_payload(
                crate::core::creative_session_contract::CreativeNodeKind::Note,
                &payload.to_string(),
            )
            .map_err(|_| invalid())?;
            notes
                .push(json!({"id":id,"payload":payload,"x":x,"y":y,"width":width,"height":height}));
            names.insert(id.clone(), json!(title));
            cards.push(CreatedChatCard {
                alias: section.id.clone(),
                id: id.clone(),
                kind: "section".into(),
                title: title.into(),
            });
        }
    }
    Ok(())
}

fn base_node(id: &str, kind: &str, x: f64, y: f64, provider: &str) -> Value {
    json!({"id":id,"kind":kind,"x":x,"y":y,"action":"describe","skill":"image-edit","prompt":"","ratio":null,"provider":provider,"inputs":{},"outputs":{},"outputPorts":[],"trigger":false})
}
pub(super) struct CardReference {
    pub(super) id: String,
    pub(super) extension: String,
}

pub(super) fn image_alias_index(alias: &str, references: &[CardReference]) -> AppResult<usize> {
    let index = alias
        .strip_prefix("image")
        .and_then(|s| s.parse::<usize>().ok())
        .filter(|i| *i > 0 && *i <= references.len() && *i <= 8)
        .ok_or_else(invalid)?;
    if alias != format!("image{index}") {
        return Err(invalid());
    }
    Ok(index - 1)
}

pub(super) fn r2v_reference_port(extension: &str) -> AppResult<&'static str> {
    if matches!(extension, "png" | "jpeg" | "jpg" | "webp" | "bmp") {
        return Ok("reference-image");
    }
    if crate::media::probe::is_video(extension) { return Ok("reference-video"); }
    if crate::media::audio::is_audio(extension) { return Ok("r2v-audio"); }
    Err(error("H3 R2V 仅支持静态图片、视频和音频参考素材"))
}
fn add_input(node: &mut Value, port: &str, mut binding: Value, label: &str) {
    let referenced = node["kind"] == "generation" && matches!(port, "text" | "image");
    if node["inputs"].get(port).is_none() {
        node["inputs"][port] = json!([]);
    }
    let inputs = node["inputs"][port].as_array_mut().unwrap();
    if inputs.iter().any(|old| {
        let mut old = old.clone();
        old.as_object_mut().unwrap().remove("slot");
        old == binding
    }) {
        return;
    }
    let slot = inputs.len() + 1;
    if referenced {
        binding["slot"] = json!(slot);
    }
    inputs.push(binding.clone());
    if referenced {
        if node.get("promptReferences").is_none() {
            node["promptReferences"] = json!([]);
        }
        let reference = format!("chat-ref-{}", ulid::Ulid::new());
        node["promptReferences"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":reference,"type":port,"input":binding,"slot":slot,"label":format!("{} {slot}",if port=="text"{"文本"}else{"图片来源"})}));
        node["prompt"] = json!(format!(
            "{}\n{}：@[{}]",
            node["prompt"].as_str().unwrap_or(""),
            label.replace("@[", "@ ["),
            reference
        ));
    }
}
/// Fields any card kind may carry. The flat tool schema lists all of them, so a model can put a
/// field on the wrong kind; such a field is dropped here instead of failing the batch. Keys
/// outside this set stay and are still rejected as unknown.
const CARD_FIELDS: &[&str] = &[
    "id",
    "kind",
    "title",
    "prompt",
    "mediaType",
    "videoChannel",
    "videoOptions",
    "provider",
    "ratio",
    "referenceAliases",
    "seconds",
    "resolution",
    "firstFrameAlias",
    "lastFrameAlias",
    "text",
    "rows",
    "count",
    "triggerMode",
    "runAt",
    "dailyAt",
    "mode",
    "source",
    "body",
];

fn normalize_card_fields(args: &mut Value) {
    let Some(cards) = args.get_mut("cards").and_then(Value::as_array_mut) else {
        return;
    };
    for card in cards {
        let Some(map) = card.as_object_mut() else {
            continue;
        };
        let kind = map
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let allowed: &[&str] = match kind.as_str() {
            "generation" => &[
                "id",
                "kind",
                "title",
                "prompt",
                "mediaType",
                "videoChannel",
                "videoOptions",
                "provider",
                "ratio",
                "referenceAliases",
            ],
            "comfy-video" => &[
                "id",
                "kind",
                "title",
                "prompt",
                "mode",
                "seconds",
                "ratio",
                "resolution",
                "firstFrameAlias",
                "lastFrameAlias",
                "referenceAliases",
            ],
            "content" => &["id", "kind", "title", "text", "rows"],
            "trigger" => &["id", "kind", "title", "count", "triggerMode", "dailyAt", "runAt"],
            "loop" => &["id", "kind", "title", "mode", "count", "source", "body"],
            _ => &["id", "kind", "title"],
        };
        map.retain(|key, _| !CARD_FIELDS.contains(&key.as_str()) || allowed.contains(&key.as_str()));
    }
}

fn trigger_schedule(
    mode: Option<&str>, daily_at: Option<&str>, run_at: Option<&str>, id: &str,
    now: chrono::DateTime<chrono::Local>,
) -> AppResult<Option<Value>> {
    use chrono::{NaiveTime, TimeZone};
    match (mode, daily_at, run_at) {
        (None | Some("manual" | "completion"), None, None) => Ok(None),
        (Some("once"), None, Some(value)) => {
            let at = chrono::DateTime::parse_from_rfc3339(value)
                .map_err(|_| error("单次执行时间需要包含日期、时间和时区"))?.timestamp_millis();
            if at <= now.timestamp_millis() { return Err(error("单次执行时间须在将来")); }
            Ok(Some(json!({"id":id,"at":at,"status":"armed"})))
        }
        (Some("daily"), Some(value), None) => {
            let time = NaiveTime::parse_from_str(value, "%H:%M")
                .map_err(|_| error("每日执行时间请使用 HH:MM"))?;
            if time.format("%H:%M").to_string() != value { return Err(invalid()); }
            let today = now.date_naive();
            let at = [today, today.succ_opt().ok_or_else(invalid)?].into_iter()
                .filter_map(|day| chrono::Local.from_local_datetime(&day.and_time(time)).earliest())
                .find(|at| *at > now).ok_or_else(invalid)?;
            Ok(Some(json!({"id":id,"at":at.timestamp_millis(),"dailyAt":value,"status":"armed"})))
        }
        _ => Err(error("请按触发方式设置时间：单次使用 runAt，每日使用 dailyAt")),
    }
}

fn compile(
    args: &Value,
    defaults: &ChatCardDefaults,
    references: &[CardReference],
    anchor: (f64, f64),
    prefix: &str,
) -> AppResult<Compilation> {
    if args.to_string().len() > 64_000 {
        return Err(invalid());
    }
    let mut args = args.clone();
    normalize_card_fields(&mut args);
    let batch: CardBatch = serde_json::from_value(args).map_err(|_| invalid())?;
    if batch.cards.is_empty()
        || batch.cards.len() > 12
        || batch.sections.len() > 12
        || batch.connections.len() > 24
    {
        return Err(invalid());
    }
    if batch
        .cards
        .iter()
        .filter(|c| matches!(c, CardSpec::Loop { .. }))
        .count()
        > 1
    {
        return Err(error("每批卡片最多包含一个循环，请将独立循环分批创建"));
    }
    let mut aliases = HashMap::new();
    let mut cards = Vec::new();
    let mut nodes = Vec::new();
    let mut notes = Vec::new();
    let mut names = serde_json::Map::new();
    for (index, spec) in batch.cards.iter().enumerate() {
        let (alias, title, kind) = spec.identity();
        if !valid_identity(alias, title) || aliases.contains_key(alias) {
            return Err(invalid());
        }
        let id = format!("chat-card-{prefix}-{index}");
        aliases.insert(alias.to_owned(), (id.clone(), kind.to_owned()));
        let x = anchor.0 + (index % 3) as f64 * 420.0;
        let y = anchor.1 + (index / 3) as f64 * 400.0;
        cards.push(CreatedChatCard {
            alias: alias.into(),
            id: id.clone(),
            kind: kind.into(),
            title: title.trim().into(),
        });
        names.insert(id.clone(), json!(title.trim()));
        if let CardSpec::Content { text, rows, .. } = spec {
            let rows = match (text, rows) {
                (Some(text), None) => vec![vec![text.clone()]],
                (None, Some(rows)) => rows.clone(),
                // Flat tool schemas sometimes produce an empty text placeholder with a table.
                (Some(text), Some(rows)) if text.is_empty() => rows.clone(),
                _ => return Err(error("内容卡片须在 text 正文和 rows 表格中选一种；本批未创建卡片")),
            };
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
                    > 24_000
            {
                return Err(invalid());
            }
            let cells:Vec<Vec<Value>>=rows.iter().enumerate().map(|(r,row)|row.iter().enumerate().map(|(c,text)|json!({"id":format!("{id}-cell-{r}-{c}"),"text":text,"bold":false,"italic":false,"align":"left"})).collect()).collect();
            let payload = json!({"schema_version":1,"note_type":"text","text":"","title":title.trim(),"cells":cells,"column_widths":vec![1;columns],"row_heights":vec![1;rows.len()]});
            crate::core::creative_session_contract::parse_node_payload(
                crate::core::creative_session_contract::CreativeNodeKind::Note,
                &payload.to_string(),
            )
            .map_err(|_| invalid())?;
            notes.push(json!({"id":id,"payload":payload,"x":x,"y":y,"width":(columns as f64*200.0).max(320.0),"height":(rows.len() as f64*80.0+48.0).clamp(160.0,2000.0)}));
            continue;
        }
        let mut node = base_node(&id, kind, x, y, &defaults.provider);
        match spec {
            CardSpec::Generation {
                prompt,
                media_type,
                video_channel,
                video_options,
                provider,
                ratio,
                reference_aliases,
                ..
            } => {
                if prompt.trim().is_empty()
                    || prompt.chars().count() > 8000
                    || prompt.contains("@[")
                    || !matches!(media_type.as_str(), "image" | "video")
                    || reference_aliases.len() > 8
                {
                    return Err(invalid());
                }
                if ratio.as_ref().is_some_and(|r| {
                    !matches!(
                        r.as_str(),
                        "1:1" | "2:3" | "3:2" | "3:4" | "4:3" | "9:16" | "16:9" | "21:9"
                    )
                }) {
                    return Err(invalid());
                }
                if let Some(provider) = provider {
                    if media_type != "image" || !listed_image_provider(provider) {
                        return Err(error("请为生图卡选择工具列出的图片生成服务，本批卡片未创建"));
                    }
                    node["provider"] = json!(provider);
                }
                node["prompt"] = json!(prompt.trim());
                if media_type == "image" && ratio.as_deref() == Some("21:9") {
                    return Err(error("图片比例不受支持，请使用常用图片比例"));
                }
                node["ratio"] = json!(ratio);
                if media_type == "image" && (video_channel.is_some() || video_options.is_some()) { return Err(invalid()); }
                if media_type == "video" {
                    let selected = ChatCardDefaults {
                        provider: defaults.provider.clone(),
                        video_channel: video_channel.clone().unwrap_or_else(|| defaults.video_channel.clone()),
                        video_options: video_options.clone().unwrap_or_else(|| defaults.video_options.clone()),
                    };
                    selected.validate()?;
                    let provider = if selected.video_channel == "cloud" {
                        format!(
                            "bowerbird-cloud-video_seedance25_{}",
                            selected.video_options.video_resolution
                        )
                    } else {
                        "jimeng".into()
                    };
                    node["provider"] = json!(provider);
                    node["generation"] = json!({"media":"video","videoChannel":selected.video_channel,"videoOptions":selected.video_options,"ratio":ratio});
                } else {
                    node["generation"] = json!({"media":"image","ratio":ratio});
                }
                let mut seen = HashSet::new();
                for alias in reference_aliases {
                    let index = image_alias_index(alias, references)?;
                    if !seen.insert(index) {
                        return Err(invalid());
                    }
                    let reference = &references[index];
                    if crate::media::audio::is_audio(&reference.extension) {
                        return Err(error("音频别名仅可连接到 H3 R2V 生成卡片"));
                    }
                    add_input(
                        &mut node,
                        "image",
                        json!({"assetId":reference.id}),
                        &format!("参考图片 {}", index + 1),
                    );
                }
            }
            CardSpec::ComfyVideo {
                mode,
                prompt,
                seconds,
                ratio,
                resolution,
                first_frame_alias,
                last_frame_alias,
                reference_aliases,
                ..
            } => {
                let mode = mode.as_deref().unwrap_or("frames");
                let r2v = mode == "r2v";
                let seconds = seconds.unwrap_or(if r2v { 5 } else { 8 });
                let ratio = ratio.as_deref().unwrap_or(if mode == "text" { "9:16" } else { "auto" });
                let resolution = resolution.unwrap_or(if r2v { 0.98 } else { 0.8 });
                if prompt.trim().is_empty()
                    || prompt.chars().count() > 8000
                    || prompt.contains("@[")
                    || !(1..=15).contains(&seconds)
                    || !matches!(ratio, "auto" | "9:16" | "16:9" | "4:3" | "3:4" | "1:1")
                    || !matches!(mode, "text" | "reference" | "frames" | "r2v")
                    || ![0.6, 0.8, 0.98, 1.0].contains(&resolution)
                    || ((mode == "text" || r2v) && (first_frame_alias.is_some() || last_frame_alias.is_some()))
                    || (mode == "reference" && last_frame_alias.is_some())
                    || (!r2v && !reference_aliases.is_empty())
                {
                    return Err(invalid());
                }
                node["prompt"] = json!(prompt.trim());
                node["provider"] = json!("comfy-video");
                node["comfyVideo"] = json!({"mode":mode,"endpoint":"http://127.0.0.1:8000","seconds":seconds,"ratio":ratio,"resolution":resolution});
                for (port, alias) in [
                    ("first-frame", first_frame_alias),
                    ("last-frame", last_frame_alias),
                ] {
                    if let Some(alias) = alias {
                        let index = image_alias_index(alias, references)?;
                        add_input(&mut node, port, json!({"assetId":references[index].id}), "");
                    }
                }
                let mut seen = HashSet::new();
                for alias in reference_aliases {
                    let index = image_alias_index(alias, references)?;
                    if !seen.insert(index) { return Err(invalid()); }
                    let reference = &references[index];
                    let port = r2v_reference_port(&reference.extension)?;
                    add_input(&mut node, port, json!({"assetId":reference.id}), "");
                }
            }
            CardSpec::Trigger { count, trigger_mode, daily_at, run_at, .. } => {
                if let Some(mode) = trigger_mode { node["triggerMode"] = json!(mode); }
                if let Some(schedule) = trigger_schedule(trigger_mode.as_deref(), daily_at.as_deref(), run_at.as_deref(), &id, chrono::Local::now())? {
                    node["triggerSchedule"] = schedule;
                }
                if count.is_some_and(|c| c > 9999) {
                    return Err(invalid());
                }
                node["triggerCount"] = json!(count.unwrap_or(1));
            }
            CardSpec::Loop {
                mode,
                count,
                source,
                body,
                ..
            } => {
                if body.is_empty() || body.len() > 10 || !matches!(mode.as_str(), "count" | "rows")
                {
                    return Err(invalid());
                }
                node["loopMode"] = json!(mode);
                node["loopStartItem"] = json!(1);
                if mode == "count" {
                    if source.is_some() || count.is_none_or(|n| !(1..=100).contains(&n)) {
                        return Err(invalid());
                    }
                    node["loopCount"] = json!(count);
                } else if count.is_some() || source.is_none() {
                    return Err(invalid());
                }
            }
            _ => unreachable!(),
        }
        nodes.push(node);
    }
    let mut section_members = HashSet::new();
    for (index, section) in batch.sections.iter().enumerate() {
        if !valid_identity(&section.id, &section.title)
            || aliases.contains_key(&section.id)
            || section.members.is_empty()
            || section.members.len() > 12
            || section.members.iter().any(|member| {
                !aliases
                    .get(member)
                    .is_some_and(|(_, kind)| kind != "section")
                    || !section_members.insert(member.clone())
            })
        {
            return Err(error(
                "分区名称或成员无效；每张新卡片只能属于一个分区，本次未创建卡片",
            ));
        }
        aliases.insert(
            section.id.clone(),
            (
                format!("chat-card-{prefix}-{}", batch.cards.len() + index),
                "section".into(),
            ),
        );
    }
    let mut body_owners = HashSet::new();
    for spec in &batch.cards {
        if let CardSpec::Loop {
            id,
            mode,
            source,
            body,
            ..
        } = spec
        {
            let loop_id = &aliases[id].0;
            if let Some(source) = source {
                let (source_id, kind) = aliases.get(source).ok_or_else(invalid)?;
                if kind != "content" {
                    return Err(invalid());
                }
                let source_note = notes.iter().find(|n| n["id"] == *source_id).unwrap();
                if !source_note["payload"]["cells"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .flat_map(|r| r.as_array().unwrap())
                    .any(|c| c["text"].as_str().is_some_and(|t| !t.trim().is_empty()))
                {
                    return Err(error("逐行循环的内容卡不能为空，请先提供至少一行内容"));
                }
                let owner = nodes.iter_mut().find(|n| n["id"] == *loop_id).unwrap();
                add_input(
                    owner,
                    "text",
                    json!({"canvasNodeId":source_id,"cellId":"*text"}),
                    "内容行",
                );
            }
            for alias in body {
                let (target, kind) = aliases.get(alias).ok_or_else(invalid)?;
                if !matches!(kind.as_str(), "generation" | "comfy-video")
                    || !body_owners.insert(alias)
                {
                    return Err(invalid());
                }
                let target = nodes.iter_mut().find(|n| n["id"] == *target).unwrap();
                let (port, label) = if mode == "rows" {
                    ("text", "当前行内容")
                } else {
                    ("iteration", "当前轮次")
                };
                add_input(
                    target,
                    "text",
                    json!({"nodeId":loop_id,"portId":port}),
                    label,
                );
            }
        }
    }
    let mut seen = HashSet::new();
    for connection in &batch.connections {
        let (from, kind) = aliases.get(&connection.from).ok_or_else(invalid)?;
        let (to, to_kind) = aliases.get(&connection.to).ok_or_else(invalid)?;
        if from == to
            || to_kind == "content"
            || !seen.insert((
                &connection.from,
                &connection.to,
                &connection.output,
                &connection.input,
            ))
        {
            return Err(invalid());
        }
        let output_type = match (kind.as_str(), connection.output.as_str()) {
            ("content", "text") => "text",
            ("generation" | "comfy-video", "image") => "image",
            ("trigger", "signal") => "signal",
            ("loop", "iteration") => "text",
            ("loop", "text")
                if nodes
                    .iter()
                    .any(|n| n["id"] == *from && n["loopMode"] == "rows") =>
            {
                "text"
            }
            _ => return Err(invalid()),
        };
        let target_mode = nodes.iter().find(|node| node["id"] == *to)
            .and_then(|node| node["comfyVideo"]["mode"].as_str());
        let source_is_video = kind == "comfy-video"
            || nodes.iter().any(|n| n["id"] == *from && n["generation"]["media"] == "video");
        let valid = match (to_kind.as_str(), connection.input.as_str()) {
            ("generation", "text" | "image" | "signal") => connection.input == output_type,
            ("comfy-video", "text" | "signal") => connection.input == output_type,
            ("comfy-video", "first-frame") => output_type == "image" && matches!(target_mode, Some("frames" | "reference")),
            ("comfy-video", "last-frame") => output_type == "image" && target_mode == Some("frames"),
            ("comfy-video", "reference-image" | "reference-video") => target_mode == Some("r2v")
                && output_type == "image" && source_is_video == (connection.input == "reference-video"),
            ("trigger", "completion") => matches!(kind.as_str(), "generation" | "comfy-video"),
            ("loop", "signal") => output_type == "signal",
            _ => false,
        };
        if !valid {
            return Err(invalid());
        }
        if source_is_video
            && (matches!(connection.input.as_str(), "first-frame" | "last-frame")
                || connection.input == "image"
                    && nodes
                        .iter()
                        .any(|n| n["id"] == *to && n["generation"]["media"] == "image"))
        {
            return Err(error(
                "视频输出不能直接接到图片生成或 H3 首尾帧，请先提取视频帧",
            ));
        }
        let binding = if kind == "content" {
            json!({"canvasNodeId":from,"cellId":"*text"})
        } else {
            json!({"nodeId":from,"portId":connection.output})
        };
        let target = nodes.iter_mut().find(|n| n["id"] == *to).unwrap();
        if matches!(connection.input.as_str(), "first-frame" | "last-frame")
            && target["inputs"][&connection.input]
                .as_array()
                .is_some_and(|inputs| !inputs.is_empty())
        {
            return Err(error(
                "H3 的首帧和尾帧各只能连接一张图片，请移除重复的图片来源",
            ));
        }
        add_input(
            target,
            &connection.input,
            binding,
            &cards.iter().find(|c| c.id == *from).unwrap().title,
        );
    }
    for node in nodes.iter().filter(|node| node["comfyVideo"]["mode"] == "r2v") {
        for (port, limit) in [("reference-image", 9), ("reference-video", 3), ("r2v-audio", 3)] {
            if node["inputs"][port].as_array().is_some_and(|inputs| inputs.len() > limit) {
                return Err(error("H3 R2V 最多连接 9 张图片、3 段视频和 3 段音频"));
            }
        }
    }
    for trigger in nodes.iter().filter(|node| node["kind"] == "trigger") {
        if trigger["inputs"]["completion"].is_array() && !trigger["triggerMode"].is_null()
            && trigger["triggerMode"] != "completion" {
            return Err(error("完成连线需要使用完成后触发方式"));
        }
    }
    if let Some(alias) = batch.run_card.as_deref() {
        let target = aliases.get(alias).and_then(|(id, _)| nodes.iter().find(|node| node["id"] == *id))
            .ok_or_else(|| error("运行目标须为本批创建的可执行卡片"))?;
        if target["kind"] == "trigger" && (target["inputs"]["completion"].is_array()
            || !target["triggerMode"].is_null() && target["triggerMode"] != "manual") {
            return Err(error("立即触发下游请选择手动触发卡"));
        }
        if target["comfyVideo"]["mode"] == "r2v"
            && ["reference-image", "reference-video", "r2v-audio"].iter().all(|port| target["inputs"][*port].as_array().is_none_or(Vec::is_empty))
        {
            return Err(error("运行 H3 R2V 前请连接至少一个参考素材"));
        }
    }
    if !batch.sections.is_empty() {
        place_section_groups(
            &batch.sections,
            &aliases,
            &mut cards,
            &mut nodes,
            &mut notes,
            &mut names,
            anchor,
        )?;
    } else {
        // Final placement uses the real content-card dimensions, not a fixed cell grid.
        let mut widths = [340.0f64; 3];
        let mut heights = vec![380.0f64; (cards.len() + 2) / 3];
        for (index, card) in cards.iter().enumerate() {
            if let Some(node) = nodes.iter().find(|n| n["id"] == card.id) {
                let rect = batch_node_rect(node);
                widths[index % 3] = widths[index % 3].max(rect.width);
                heights[index / 3] = heights[index / 3].max(rect.height);
            }
            if let Some(note) = notes.iter().find(|n| n["id"] == card.id) {
                widths[index % 3] = widths[index % 3].max(note["width"].as_f64().unwrap());
                heights[index / 3] = heights[index / 3].max(note["height"].as_f64().unwrap());
            }
        }
        for (index, card) in cards.iter().enumerate() {
            let x = anchor.0 + widths[..index % 3].iter().map(|w| w + 80.0).sum::<f64>();
            let y = anchor.1 + heights[..index / 3].iter().map(|h| h + 80.0).sum::<f64>();
            let target = if card.kind == "content" {
                notes.iter_mut().find(|n| n["id"] == card.id).unwrap()
            } else {
                nodes.iter_mut().find(|n| n["id"] == card.id).unwrap()
            };
            target["x"] = json!(x);
            target["y"] = json!(y);
        }
    }
    // Select a runnable video input mode after explicit references and batch wiring exist.
    for node in &mut nodes {
        if node["generation"]["media"] == "video" {
            let images = node["inputs"]["image"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let dynamic = images.iter().any(|i| i.get("assetId").is_none());
            let count = images.len();
            let selected = node["generation"]["videoOptions"]["kind"].as_str().unwrap_or("text2video").to_string();
            let cloud = node["generation"]["videoChannel"] == "cloud";
            let mode = if count == 0 {
                "text2video"
            } else if dynamic {
                "multimodal2video"
            } else if selected == "frames2video" && count == 2 {
                "frames2video"
            } else if selected == "multimodal2video" {
                "multimodal2video"
            } else if count == 1 {
                "image2video"
            } else {
                "multimodal2video"
            };
            let options = &mut node["generation"]["videoOptions"];
            options["kind"] = json!(mode);
            if cloud {
                options["model_version"] = json!("seedance2.5");
                if options["video_resolution"] == "4k" {
                    options["video_resolution"] = json!("720p");
                }
            }
            let model = options["model_version"].as_str().unwrap();
            let duration = options["duration"].as_u64().unwrap();
            let resolution = options["video_resolution"].as_str().unwrap();
            let valid_duration = match model {
                "seedance2.5" => (4..=30).contains(&duration),
                "seedance1.5pro" => (5..=12).contains(&duration),
                "seedance1.0fast" => (5..=10).contains(&duration),
                _ => (4..=15).contains(&duration),
            };
            let valid_resolution = match model {
                "seedance2.5" => matches!(resolution, "480p" | "720p" | "1080p"),
                "seedance2.0_vip" => matches!(resolution, "720p" | "1080p" | "4k"),
                _ => resolution == "720p",
            };
            if !valid_duration || !valid_resolution {
                return Err(error(
                    "视频时长或分辨率不适用于当前模型，请重新选择视频选项",
                ));
            }
            if (model == "seedance1.0fast" && mode != "image2video")
                || (model == "seedance1.5pro" && !matches!(mode, "image2video" | "frames2video"))
            {
                return Err(error("当前视频模型不支持这些输入，请切换视频模型后再创建"));
            }
            if cloud {
                node["provider"] = json!(format!(
                    "bowerbird-cloud-video_seedance25_{}",
                    node["generation"]["videoOptions"]["video_resolution"]
                        .as_str()
                        .unwrap()
                ));
            }
            if matches!(mode, "image2video" | "frames2video") {
                node["ratio"] = Value::Null;
                node["generation"]["ratio"] = Value::Null;
            } else if node["ratio"]
                .as_str()
                .is_some_and(|r| !matches!(r, "1:1" | "3:4" | "4:3" | "9:16" | "16:9" | "21:9"))
            {
                return Err(error("视频比例不受支持，请使用常用横竖屏比例"));
            }
        }
    }
    Ok(Compilation {
        cards,
        nodes,
        notes,
        names,
    })
}

fn action(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatCardAction> {
    let raw: String = row.get(5)?;
    let cards = serde_json::from_str(&raw).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(ChatCardAction {
        id: row.get(0)?,
        conversation_id: row.get(1)?,
        turn_id: row.get(2)?,
        call_id: row.get(3)?,
        status: row.get(4)?,
        cards,
        run_status: row.get(8)?,
        sequence_id: row.get(9)?,
        slot_id: row.get(10)?,
        fresh: false,
        created_at: row.get(6)?,
        undone_at: row.get(7)?,
    })
}
const ACTION_SELECT:&str="SELECT id,conversation_id,turn_id,call_id,status,cards_json,created_at,undone_at,json_extract(footprint_json,'$.runStatus'),json_extract(footprint_json,'$.sequence.id'),json_extract(footprint_json,'$.sequence.slotId') FROM local_chat_card_actions";
pub(crate) fn read_actions(conn: &Connection, id: &str) -> AppResult<Vec<ChatCardAction>> {
    let mut query = conn.prepare(&format!(
        "{ACTION_SELECT} WHERE conversation_id=?1 ORDER BY created_at,id"
    ))?;
    let result = query
        .query_map([id], action)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(result)
}
pub(super) fn replay(
    conn: &Connection,
    conversation: &str,
    turn: &str,
    call: &str,
    args: &Value,
) -> AppResult<Option<ChatCardAction>> {
    if conn.query_row("SELECT EXISTS(SELECT 1 FROM local_chat_sequence_calls WHERE conversation_id=?1 AND turn_id=?2 AND call_id=?3)",params![conversation,turn,call],|r|r.get::<_,bool>(0))? {
        return Err(error("同一编号已用于视频序列工具"));
    }
    let existing=conn.query_row("SELECT args_json FROM local_chat_card_actions WHERE conversation_id=?1 AND turn_id=?2 AND call_id=?3",params![conversation,turn,call],|r|r.get::<_,String>(0)).optional()?;
    if let Some(raw) = existing {
        if serde_json::from_str::<Value>(&raw)? != *args {
            return Err(error("同一工具调用编号对应的内容发生变化，本次未创建卡片"));
        }
        return Ok(Some(conn.query_row(
            &format!("{ACTION_SELECT} WHERE conversation_id=?1 AND turn_id=?2 AND call_id=?3"),
            params![conversation, turn, call],
            action,
        )?));
    }
    Ok(None)
}
pub(crate) fn workflow(conn: &Connection, project: &str) -> AppResult<(i64, Value)> {
    let found = conn
        .query_row(
            "SELECT revision,document_json FROM canvas_workflows WHERE project_id=?1",
            [project],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    match found {
        Some((revision, raw)) => Ok((revision, serde_json::from_str(&raw)?)),
        None => Ok((0, json!({"schema_version":1,"nodes":[],"run":null}))),
    }
}
pub(crate) fn save_workflow(conn: &Connection, project: &str, revision: i64, doc: &Value) -> AppResult<()> {
    crate::commands::canvas_workflow::validate(doc)?;
    let changed=conn.execute("INSERT INTO canvas_workflows(project_id,revision,document_json) SELECT ?1,?2+1,?3 WHERE ?2=0 OR EXISTS(SELECT 1 FROM canvas_workflows WHERE project_id=?1) ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision,document_json=excluded.document_json WHERE canvas_workflows.revision=?2",params![project,revision,doc.to_string()])?;
    if changed != 1 {
        return Err(error("工作流已被其他窗口修改，请重新读取后重试"));
    }
    Ok(())
}
pub(crate) fn contains_id(value: &Value, ids: &HashSet<String>) -> bool {
    match value {
        Value::String(s) => ids.contains(s),
        Value::Array(a) => a.iter().any(|v| contains_id(v, ids)),
        Value::Object(o) => o
            .iter()
            .any(|(k, v)| ids.contains(k) || contains_id(v, ids)),
        _ => false,
    }
}
fn run_references_cards(run: &Value, ids: &HashSet<String>) -> bool {
    contains_id(run, ids)
        || ["cellTexts", "cellValues"].iter().any(|field| {
            run[*field].as_object().is_some_and(|cells| {
                cells.keys().any(|key| {
                    // Runtime freezes only consumed content cells under
                    // JSON.stringify([canvasNodeId, cellId]) keys.
                    serde_json::from_str::<(String, Value)>(key)
                        .is_ok_and(|(node_id, _)| ids.contains(&node_id))
                })
            })
        })
}
// A JavaScript save serializes 420.0 as 420. That is not a user edit.
fn same_json(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_json(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| same_json(a, b)))
        }
        _ => left == right,
    }
}
pub(super) fn note_snapshot(conn: &Connection, id: &str) -> AppResult<Option<Value>> {
    Ok(conn.query_row("SELECT payload_json,x,y,width,height,z_index,position_locked,hidden_at,thread_id FROM canvas_nodes WHERE id=?1",[id],|r|Ok(json!({"id":id,"payload":serde_json::from_str::<Value>(&r.get::<_,String>(0)?).unwrap_or(Value::Null),"x":r.get::<_,f64>(1)?,"y":r.get::<_,f64>(2)?,"width":r.get::<_,f64>(3)?,"height":r.get::<_,f64>(4)?,"z":r.get::<_,i64>(5)?,"locked":r.get::<_,i64>(6)?,"hidden":r.get::<_,Option<i64>>(7)?,"thread":r.get::<_,Option<String>>(8)?}))).optional()?)
}

impl Database {
    /// Only one live callback may dispatch this action, including concurrent call-id replays.
    pub fn claim_chat_card_run(&self, action: &str, account: &str) -> AppResult<Option<(String, String)>> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let claimed = tx.execute(
            "UPDATE local_chat_card_actions SET footprint_json=json_set(footprint_json,'$.runStatus','dispatching')
             WHERE id=?1 AND status='created' AND json_extract(footprint_json,'$.runStatus')='requested'
             AND json_extract(footprint_json,'$.runAccount')=?2
             AND turn_id IN (SELECT id FROM local_chat_turns WHERE status='running')
             AND conversation_id IN (SELECT c.id FROM local_chat_conversations c JOIN projects p ON p.id=c.project_id WHERE c.status='running' AND p.archived_at IS NULL)", params![action,account],
        )?;
        if claimed == 0 { return Ok(None); }
        let target = tx.query_row("SELECT c.project_id,json_extract(a.footprint_json,'$.runTarget')
            FROM local_chat_card_actions a JOIN local_chat_conversations c ON c.id=a.conversation_id WHERE a.id=?1",
            [action], |row| Ok((row.get(0)?,row.get(1)?)))?;
        tx.commit()?;
        Ok(Some(target))
    }

    pub fn finish_chat_card_dispatch(&self, action: &str, status: &str) -> AppResult<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE local_chat_card_actions SET footprint_json=json_set(footprint_json,'$.runStatus',?2)
             WHERE id=?1 AND json_extract(footprint_json,'$.runStatus') IN ('requested','dispatching')", params![action,status],
        )?;
        Ok(())
    }

    pub fn replay_local_chat_card_action(
        &self,
        conversation: &str,
        turn: &str,
        call: &str,
        args: &Value,
    ) -> AppResult<Option<ChatCardAction>> {
        replay(&self.conn.lock().unwrap(), conversation, turn, call, args)
    }
    #[cfg(test)]
    pub fn create_local_chat_cards(&self, conversation: &str, turn: &str, call: &str, args: &Value) -> AppResult<ChatCardAction> {
        self.create_local_chat_cards_for_account(conversation, turn, call, args, "test-user")
    }

    pub fn create_local_chat_cards_for_account(
        &self,
        conversation: &str,
        turn: &str,
        call: &str,
        args: &Value,
        account: &str,
    ) -> AppResult<ChatCardAction> {
        if call.is_empty() || call.len() > 200 {
            return Err(invalid());
        }
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        if let Some(action) = replay(&tx, conversation, turn, call, args)? {
            return Ok(action);
        }
        let owner: Option<(String, String, String, Rect, String)> = tx.query_row(
            "SELECT c.project_id,c.thread_id,n.id,n.x,n.y,n.width,n.height,t.card_defaults_json
             FROM local_chat_conversations c JOIN local_chat_turns t ON t.conversation_id=c.id
             JOIN canvas_nodes n ON n.id=c.node_id JOIN projects p ON p.id=c.project_id
             WHERE c.id=?1 AND t.id=?2 AND c.status='running' AND t.status='running' AND p.archived_at IS NULL",
            params![conversation, turn], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?,
                Rect { x: r.get(3)?, y: r.get(4)?, width: r.get(5)?, height: r.get(6)? }, r.get(7)?))
        ).optional()?;
        let (project, thread, source_id, native_rect, raw_defaults) =
            owner.ok_or_else(|| error("本轮对话已结束或项目已关闭，本次未创建卡片"))?;
        let defaults = if raw_defaults == "{}" {
            ChatCardDefaults::default()
        } else {
            serde_json::from_str(&raw_defaults)?
        };
        defaults.validate()?;
        let reference_ids:Vec<String>=serde_json::from_str(&tx.query_row("SELECT reference_asset_ids FROM local_chat_messages WHERE conversation_id=?1 AND turn_id=?2 AND role='user'",params![conversation,turn],|r|r.get::<_,String>(0))?)?;
        let mut references = Vec::with_capacity(reference_ids.len());
        for id in reference_ids {
            let (ext, path): (Option<String>, Option<String>) = tx.query_row(
                "SELECT ext,store_path FROM assets WHERE id=?1", [&id], |r| Ok((r.get(0)?, r.get(1)?)),
            ).optional()?.ok_or_else(|| error("本轮参考素材已删除，本次未创建卡片"))?;
            let extension = ext.or_else(|| path.as_deref()
                .and_then(|p| std::path::Path::new(p).extension())
                .map(|suffix| suffix.to_string_lossy().into_owned()))
                .unwrap_or_default().trim_start_matches('.').to_ascii_lowercase();
            references.push(CardReference { id, extension });
        }
        let batch_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM local_chat_card_actions WHERE conversation_id=?1 AND turn_id=?2",
            params![conversation, turn],
            |r| r.get(0),
        )?;
        if batch_count >= 4 {
            return Err(error("本轮已创建 4 批卡片，请下一轮再添加"));
        }
        let (revision, mut doc) = workflow(&tx, &project)?;
        // Batch aliases can only reference newly compiled cards. Append to the latest
        // document in this transaction, preserving every unrelated run and reservation.
        let id = ulid::Ulid::new().to_string();
        let mut compiled = compile(args, &defaults, &references, (0.0, 0.0), &id)?;
        let existing = doc["nodes"].as_array().into_iter().flatten();
        let source = existing.clone().find(|n| n["id"] == source_id && n["kind"] == "agent")
            .map(workflow_rect).unwrap_or(native_rect);
        let mut occupied = visible_obstacles(&tx, &project, &doc, &[&source_id], Some(source))?;
        occupied.push(source);
        // Keep earlier generators' output slots clear when another tool call appends cards.
        occupied.extend(existing.filter(|n| n["kind"] == "generation" || n["kind"] == "comfy-video")
            .map(batch_node_rect));
        let mut batch = Rect { x: source.x + source.width + 64.0, y: source.y, width: 0.0, height: 0.0 };
        for rect in compiled.nodes.iter().map(batch_node_rect).chain(compiled.notes.iter().map(|note| Rect {
            x: note["x"].as_f64().unwrap(), y: note["y"].as_f64().unwrap(),
            width: note["width"].as_f64().unwrap(), height: note["height"].as_f64().unwrap(),
        })) {
            batch.width = batch.width.max(rect.x + rect.width);
            batch.height = batch.height.max(rect.y + rect.height);
        }
        let (x, y) = near(batch, &occupied, f64::NEG_INFINITY);
        for item in compiled.nodes.iter_mut().chain(&mut compiled.notes) {
            item["x"] = json!(item["x"].as_f64().unwrap() + x);
            item["y"] = json!(item["y"].as_f64().unwrap() + y);
        }
        for node in &compiled.nodes {
            let image_ports: &[&str] = if node["kind"] == "comfy-video" {
                &["first-frame", "last-frame"]
            } else if node["generation"]["media"] == "video" {
                &["image"]
            } else {
                &[]
            };
            for port in image_ports {
                for input in node["inputs"][*port].as_array().into_iter().flatten() {
                    if let Some(asset) = input["assetId"].as_str() {
                        let extension = references.iter().find(|reference| reference.id == asset)
                            .map_or("", |reference| reference.extension.as_str());
                        if !matches!(
                            extension,
                            "png" | "jpg" | "jpeg" | "webp" | "bmp"
                        ) {
                            return Err(error(
                                "视频参考仅支持 PNG、JPEG、WebP 和 BMP，请更换参考图",
                            ));
                        }
                    }
                }
            }
        }
        let mut used: HashSet<String> = doc["cardNames"]
            .as_object()
            .into_iter()
            .flat_map(|names| names.values())
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        for card in &mut compiled.cards {
            let original = card.title.clone();
            let mut suffix = 2;
            while used.contains(&card.title) {
                card.title = format!("{} {suffix}", original.chars().take(74).collect::<String>());
                suffix += 1;
            }
            used.insert(card.title.clone());
            compiled.names.insert(card.id.clone(), json!(card.title));
            if let Some(note) = compiled.notes.iter_mut().find(|n| n["id"] == card.id) {
                note["payload"]["title"] = json!(card.title);
                if card.kind == "section" {
                    note["payload"]["text"] = json!(card.title);
                }
            }
        }
        let nodes = doc["nodes"].as_array_mut().ok_or_else(invalid)?;
        nodes.extend(compiled.nodes.clone());
        if doc.get("cardNames").is_none() {
            doc["cardNames"] = json!({});
        }
        doc["cardNames"]
            .as_object_mut()
            .ok_or_else(invalid)?
            .extend(compiled.names.clone());
        let now = Utc::now().timestamp_millis();
        let mut note_records = Vec::new();
        for note in &compiled.notes {
            tx.execute("INSERT INTO canvas_nodes(id,project_id,thread_id,kind,payload_json,x,y,width,height,z_index,created_at,updated_at) VALUES(?1,?2,?3,'note',?4,?5,?6,?7,?8,0,?9,?9)",params![note["id"].as_str(),project,thread,note["payload"].to_string(),note["x"].as_f64(),note["y"].as_f64(),note["width"].as_f64(),note["height"].as_f64(),now/1000])?;
            note_records.push(note_snapshot(&tx, note["id"].as_str().unwrap())?.unwrap());
        }
        save_workflow(&tx, &project, revision, &doc)?;
        for reference in &references {
            tx.execute("INSERT OR IGNORE INTO project_assets(project_id,asset_id,created_at) VALUES(?1,?2,?3)",params![project,reference.id,now/1000])?;
        }
        let mut footprint = json!({"nodes":compiled.nodes,"notes":note_records,"names":compiled.names});
        let run_status = args["runCard"].as_str().map(|alias| {
            let card = compiled.cards.iter().find(|card| card.alias == alias).expect("validated run alias");
            footprint["runTarget"] = json!(&card.id);
            footprint["runAccount"] = json!(account);
            footprint["runStatus"] = json!("requested");
            "requested".to_owned()
        });
        let result = ChatCardAction {
            id: id.clone(),
            conversation_id: conversation.into(),
            turn_id: turn.into(),
            call_id: call.into(),
            status: "created".into(),
            cards: compiled.cards,
            run_status,
            sequence_id:None,
            slot_id:None,
            fresh: true,
            created_at: now,
            undone_at: None,
        };
        tx.execute("INSERT INTO local_chat_card_actions(id,conversation_id,turn_id,call_id,args_json,cards_json,footprint_json,status,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,'created',?8)",params![id,conversation,turn,call,args.to_string(),serde_json::to_string(&result.cards)?,footprint.to_string(),now])?;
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
    pub fn undo_local_chat_cards(&self, conversation: &str, action_id: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let (project,status,raw):(String,String,String)=tx.query_row("SELECT c.project_id,a.status,a.footprint_json FROM local_chat_card_actions a JOIN local_chat_conversations c ON c.id=a.conversation_id WHERE a.id=?1 AND a.conversation_id=?2",params![action_id,conversation],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?.ok_or_else(||error("找不到这次卡片操作"))?;
        if status == "undone" {
            return Ok(());
        }
        let footprint: Value = serde_json::from_str(&raw)?;
        if footprint["runStatus"] == "dispatching" && tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM local_chat_turns t JOIN local_chat_card_actions a ON a.turn_id=t.id WHERE a.id=?1 AND t.status='running')",
            [action_id], |row| row.get::<_, bool>(0),
        )? {
            return Err(error("卡片正在启动，请稍后再撤销"));
        }
        let (revision, mut doc) = workflow(&tx, &project)?;
        let ids: HashSet<String> = footprint["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(footprint["notes"].as_array().into_iter().flatten())
            .map(|n| n["id"].as_str().unwrap().to_owned())
            .collect();
        let conflict =
            || error("这些卡片已被编辑、运行或连接到其他内容，无法撤销；请在画板中手动调整");
        if run_references_cards(&doc["run"], &ids)
            || doc["runs"]
                .as_array()
                .is_some_and(|runs| runs.iter().any(|run| run_references_cards(run, &ids)))
        {
            return Err(conflict());
        }
        for original in footprint["nodes"].as_array().unwrap() {
            if !doc["nodes"]
                .as_array()
                .and_then(|nodes| nodes.iter().find(|n| n["id"] == original["id"]))
                .is_some_and(|current| {
                    let mut current = current.clone();
                    // Environment detection updates this application-owned address on mount.
                    // It is not a card edit; all inputs, options and execution state still match.
                    if original["kind"] == "comfy-video"
                        && current["comfyVideo"]["endpoint"].is_string()
                    {
                        current["comfyVideo"]["endpoint"] =
                            original["comfyVideo"]["endpoint"].clone();
                    }
                    same_json(&current, original)
                })
            {
                return Err(conflict());
            }
        }
        for (id, name) in footprint["names"].as_object().unwrap() {
            if doc["cardNames"][id] != *name {
                return Err(conflict());
            }
        }
        for node in doc["nodes"].as_array().ok_or_else(invalid)? {
            if !ids.contains(node["id"].as_str().unwrap_or("")) && contains_id(node, &ids) {
                return Err(conflict());
            }
        }
        for note in footprint["notes"].as_array().unwrap() {
            if !note_snapshot(&tx, note["id"].as_str().unwrap())?
                .as_ref()
                .is_some_and(|current| same_json(current, note))
            {
                return Err(conflict());
            }
        }
        let mut statement = tx.prepare("SELECT id,payload_json FROM canvas_nodes")?;
        for entry in
            statement.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        {
            let (id, raw) = entry?;
            if !ids.contains(&id) && contains_id(&serde_json::from_str(&raw)?, &ids) {
                return Err(conflict());
            }
        }
        drop(statement);
        let mut statement =
            tx.prepare("SELECT document_json FROM canvas_workflows WHERE project_id<>?1")?;
        for raw in statement.query_map([&project], |r| r.get::<_, String>(0))? {
            if contains_id(&serde_json::from_str(&raw?)?, &ids) {
                return Err(conflict());
            }
        }
        drop(statement);
        if let Some(sequence) = footprint.get("sequence") {
            sequence::undo(&tx,&project,sequence,&ids)?;
        }
        for id in &ids {
            let linked:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM canvas_edges WHERE from_node_id=?1 OR to_node_id=?1) OR EXISTS(SELECT 1 FROM canvas_group_items WHERE node_id=?1)",[id],|r|r.get(0))?;
            if linked {
                return Err(conflict());
            }
        }
        doc["nodes"]
            .as_array_mut()
            .unwrap()
            .retain(|n| !ids.contains(n["id"].as_str().unwrap_or("")));
        if let Some(names) = doc["cardNames"].as_object_mut() {
            for id in &ids {
                names.remove(id);
            }
        }
        save_workflow(&tx, &project, revision, &doc)?;
        for note in footprint["notes"].as_array().unwrap() {
            tx.execute(
                "DELETE FROM canvas_nodes WHERE id=?1",
                [note["id"].as_str().unwrap()],
            )?;
        }
        let now = Utc::now().timestamp_millis();
        tx.execute(
            "UPDATE local_chat_card_actions SET status='undone',undone_at=?2 WHERE id=?1",
            params![action_id, now],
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
        Ok(())
    }
    pub fn local_chat_provider_tool_version(&self, id: &str) -> AppResult<i64> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT provider_tool_version FROM local_chat_conversations WHERE id=?1",
            [id],
            |r| r.get(0),
        )?)
    }
    pub fn set_local_chat_provider_tool_version(&self, id: &str, version: i64) -> AppResult<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE local_chat_conversations SET provider_tool_version=?2 WHERE id=?1",
            params![id, version],
        )?;
        Ok(())
    }
    pub fn replace_local_chat_provider_thread(
        &self,
        id: &str,
        expected_old: &str,
        new_id: &str,
        version: i64,
    ) -> AppResult<()> {
        let changed=self.conn.lock().unwrap().execute("UPDATE local_chat_conversations SET provider_thread_id=?3,provider_tool_version=?4 WHERE id=?1 AND provider_thread_id=?2",params![id,expected_old,new_id,version])?;
        if changed != 1 {
            return Err(error("对话运行身份已变化，请刷新后继续"));
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "local_chat_cards_tests.rs"]
mod tests;
