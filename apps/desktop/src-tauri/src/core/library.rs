//! 资源库 CRUD：assets / folders / tags 的结构与查询。
//! Database 的业务方法 split-impl 在本文件（连接管理仍在 db/mod.rs）。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use ulid::Ulid;

use super::material_catalog::library_membership_sql;
use crate::db::Database;
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Asset {
    pub id: String,
    pub name: String,
    pub ext: Option<String>,
    pub origin_path: Option<String>,
    pub store_path: Option<String>,
    pub thumb_path: Option<String>,
    pub size: Option<i64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub duration: Option<f64>,
    pub phash: Option<String>,
    pub colors: Option<String>,
    pub rating: Option<i64>,
    pub source: Option<String>,
    pub source_url: Option<String>,
    pub folder_id: Option<String>,
    pub created_at: Option<i64>,
    pub file_mtime: Option<i64>,
    pub generation_session_id: Option<String>,
    /// 被创作板当参考图调用的次数（generation_meta 回填 + 每次实际下发 +1）。
    #[serde(default)]
    pub reference_count: i64,
    #[serde(default)]
    pub library_hidden: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub kind: Option<String>,
    pub smart_query: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Prompt {
    pub id: String,
    pub title: Option<String>,
    pub body: String,
    pub kind: Option<String>,
    pub source_model: Option<String>,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
}

/// 创作板「用途」：命名的预设 prompt 片段，发送 codex 时作为基底注入（不进编辑器）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Preset {
    pub id: String,
    pub name: String,
    pub body: String,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
}

/// 资产 ↔ 提示词 的关联（含 role）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssetPrompt {
    pub prompt: Prompt,
    pub role: String,
}

/// 拆解分析结果（开发计划 §4.2 analyses 表，全由 codex 产出）。
/// payload 是 JSON（如 caption：`{"text": "..."}`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Analysis {
    pub id: String,
    pub asset_id: String,
    pub kind: String, // caption | keywords | ocr | layout | inspiration_card
    pub payload: String,
    pub provider: Option<String>,
    pub created_at: Option<i64>,
}

/// 生成对话一轮（回看用）：用户输入的 prompt + 本轮产出的图（store_path）。
/// `references` = 本轮实际下发的参考图（续轮含上一轮产出图）：前端各轮气泡上方画
/// 「附件」缩略图用；`ref_assets` = 同一批路径反查的完整 asset（各轮 chip 气泡
/// ReadonlyPrompt 用，与首轮对齐）。旧 meta 无此语义（早期只记首版），缺省为空。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GenerationHistoryTurn {
    /// 原始失败诊断，仅由展示边界转换；成功产物优先于同轮的迟到错误。
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub submit_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub reference_node_ids: Vec<Option<String>>,
    pub prompt: String,
    #[serde(default = "default_generation_history_media")]
    pub media: String,
    #[serde(default)]
    pub video_options: Option<serde_json::Value>,
    #[serde(default)]
    pub ratio: Option<String>,
    #[serde(default)]
    pub turn_key: Option<String>,
    /// 当时真正提交给 provider 的最终指令；旧 generation_meta 为 None。
    #[serde(default)]
    pub applied_prompt: Option<String>,
    pub prompt_raw: Option<String>,
    pub images: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub references: Vec<String>,
    /// None retains legacy successful-history semantics; false means the
    /// failure occurred before continuation references were fully resolved.
    #[serde(default)]
    pub references_resolved: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ref_assets: Vec<PromptedAsset>,
}

fn default_generation_history_media() -> String { "image".into() }

/// 某生成图所在 codex 会话的完整生成时间线（「回看生成对话」用）。
/// `references` 取首版 generation_meta 的参考图（按 store_path 反查的完整 asset，含 name/
/// thumb_path/store_path）：前端「复用到创作板」据此还原参考图，「新会话重新生成」从 store_path 派生。
/// 反查未命中且路径位于标注缓存目录（<库根>/annotations/）时，从临时文件 + sidecar 合成——
/// 「不入库」的标注图在复用提示词时不丢，且「标注」维度随之还原。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GenerationHistory {
    pub session_id: Option<String>,
    #[serde(default = "default_generation_history_media")]
    pub media: String,
    #[serde(default)]
    pub video_options: Option<serde_json::Value>,
    #[serde(default)]
    pub ratio: Option<String>,
    pub turns: Vec<GenerationHistoryTurn>,
    pub references: Vec<PromptedAsset>,
    /// 首版 generation_meta 的 dimension_sources（图 chip 被删的借用维度源图）按 asset id
    /// 反查的完整 PromptedAsset（含带车牌的 sections）：「复用生成提示词」回绑车牌取最新
    /// 反推内容用；旧 meta 无此字段为空，前端退化为 prompt_raw 内联正文回绑。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dimension_assets: Vec<PromptedAsset>,
    /// 首版 generation_meta 的 provider（codex / jimeng / cloud key）：「回看生成对话」重建的
    /// 前端 job 用它定续轮坞 provider 初值，避免即梦会话默认落到 codex。
    #[serde(default)]
    pub provider: Option<String>,
    /// 会话首轮冻结的视觉设定胶囊；只读追踪，旧 generation_meta 为 None。
    #[serde(default)]
    pub visual_profile: Option<crate::core::visual_profile::VisualProfileCapsule>,
}

/// 反推 caption 解析出的一个维度片段（动态标题 + 正文）。
/// `id` = 车牌：维度的稳定身份（反推 parse 签发、编辑按 id/标题保号）——创作板维度 chip
/// 与复用 sidecar 按它取「当下」title/body（改名/改正文都跟随），与存放它的图解耦。
/// 旧 payload 无 id = None，消费方回退「图 + 标题」寻址。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CaptionSection {
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

/// 创作板用：带反推 caption 的资产。`asset` flatten 后直接作 Asset 序列化，
/// 额外附 `caption`（最新一条 analyses(kind=caption) 的正文）与结构化维度片段。
/// `sections` 是模型实际输出的全部维度（按文档顺序），创作板据此动态生成维度下拉。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PromptedAsset {
    #[serde(flatten)]
    pub asset: Asset,
    pub caption: Option<String>,
    pub sections: Option<Vec<CaptionSection>>,
    pub dimensions: Option<BTreeMap<String, String>>,
    pub parse_status: Option<String>,
}

impl From<Asset> for PromptedAsset {
    fn from(asset: Asset) -> Self {
        PromptedAsset {
            asset,
            caption: None,
            sections: None,
            dimensions: None,
            parse_status: None,
        }
    }
}

/// 自动归类侧栏聚合用：某 source 的 tag + 资产计数（count>0）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TagCount {
    pub id: String,
    pub name: String,
    pub count: i64,
}

/// 某资产的 tag（name + source，详情页区分 auto/manual）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssetTag {
    pub name: String,
    pub source: String,
    #[serde(default)]
    pub origin: String,
}

/// 色板聚合：某颜色桶 + 资产数 + 桶代表 hex（前端色块渲染，hex 由后端注入消除双源）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColorBucket {
    pub key: String,
    pub count: i64,
    pub hex: String,
}

#[derive(Debug, Clone, Deserialize)]
struct CaptionPayload {
    sections: Option<Vec<CaptionSection>>,
    dimensions: Option<BTreeMap<String, String>>,
    parse_status: Option<String>,
}

fn parse_caption_payload(
    payload: Option<String>,
) -> (
    Option<Vec<CaptionSection>>,
    Option<BTreeMap<String, String>>,
    Option<String>,
) {
    let Some(payload) = payload else {
        return (None, None, None);
    };
    let Ok(parsed) = serde_json::from_str::<CaptionPayload>(&payload) else {
        return (None, None, None);
    };
    let sections = parsed.sections.filter(|s| !s.is_empty());
    let dimensions = parsed.dimensions.filter(|d| !d.is_empty());
    (sections, dimensions, parsed.parse_status)
}

/// analyses(kind=annotation) payload 合成的「标注」维度：取 shapes[].token（火山 Seedream
/// 交互编辑坐标标记，如 `<bbox>120 180 640 760</bbox>`）用"；"拼接为 body。payload 由前端
/// 构造（schema 见桌面端 types.ts AnnotationMeta），此处只读 token、格式异常静默跳过。
/// `id` = 车牌（anno:{analysis 行 id}，随行稳定；不入库临时图用文件名 ulid 同规则）。
fn annotation_section(payload: &str, id: String) -> Option<CaptionSection> {
    let value: serde_json::Value = serde_json::from_str(payload).ok()?;
    let tokens: Vec<&str> = value
        .get("shapes")?
        .as_array()?
        .iter()
        .filter_map(|shape| shape.get("token")?.as_str())
        .collect();
    if tokens.is_empty() {
        return None;
    }
    Some(CaptionSection {
        title: "标注".to_string(),
        body: tokens.join("；"),
        id: Some(id),
    })
}

/// 从标注缓存目录（<库根>/annotations/）合成「不入库」标注图（generation_history 参考
/// 反查兜底）：store_path 必须位于目录内且文件存在；<id>.json sidecar（save_annotation_temp
/// 写入 {name, ext, annotation}）提供原名与标注元数据（合成「标注」维度）；sidecar 缺失时
/// 退化为仅按文件合成（chip 可还原、维度不还原）；文件已删则 None（该参考被跳过）。
fn synth_annotation_asset(annotations_dir: &Path, store_path: &str) -> Option<PromptedAsset> {
    let path = Path::new(store_path);
    if !path.starts_with(annotations_dir) || !path.is_file() {
        return None;
    }
    let id = path.file_stem()?.to_str()?.to_string();
    let meta = crate::media::probe::probe(path).ok()?;
    let mut name = id.clone();
    let mut ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_string();
    let mut sections: Option<Vec<CaptionSection>> = None;
    if let Ok(sidecar) = std::fs::read_to_string(path.with_extension("json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&sidecar) {
            if let Some(n) = v.get("name").and_then(|x| x.as_str()) {
                name = n.to_string();
            }
            if let Some(e) = v.get("ext").and_then(|x| x.as_str()) {
                ext = e.to_string();
            }
            if let Some(annotation) = v.get("annotation") {
                // 车牌与「不入库插入创作板」前端同规则（anno:{文件名 ulid}），两条路径同牌。
                sections = annotation_section(
                    &annotation.to_string(),
                    format!(
                        "anno:{}",
                        path.file_stem().unwrap_or_default().to_string_lossy()
                    ),
                )
                .map(|section| vec![section]);
            }
        }
    }
    let store = path.to_string_lossy().into_owned();
    Some(PromptedAsset {
        asset: Asset {
            id,
            name,
            ext: Some(ext),
            origin_path: None,
            store_path: Some(store.clone()),
            thumb_path: Some(store),
            size: Some(meta.size as i64),
            width: Some(meta.width as i64),
            height: Some(meta.height as i64),
            duration: Some(0.0),
            phash: None,
            colors: None,
            rating: None,
            source: Some("annotation".to_string()),
            source_url: None,
            folder_id: None,
            created_at: None,
            file_mtime: None,
            generation_session_id: None,
            reference_count: 0,
            library_hidden: false,
        },
        caption: None,
        sections,
        dimensions: None,
        parse_status: None,
    })
}

pub(crate) fn asset_from_row(r: &rusqlite::Row) -> rusqlite::Result<Asset> {
    Ok(Asset {
        id: r.get("id")?,
        name: r.get("name")?,
        ext: r.get("ext")?,
        origin_path: r.get("origin_path")?,
        store_path: r.get("store_path")?,
        thumb_path: r.get("thumb_path")?,
        size: r.get("size")?,
        width: r.get("width")?,
        height: r.get("height")?,
        duration: r.get("duration")?,
        phash: r.get("phash")?,
        colors: r.get("colors")?,
        rating: r.get("rating")?,
        source: r.get("source")?,
        source_url: r.get("source_url")?,
        folder_id: r.get("folder_id")?,
        created_at: r.get("created_at")?,
        file_mtime: r.get("file_mtime")?,
        generation_session_id: r.get("generation_session_id")?,
        reference_count: r.get("reference_count")?,
        library_hidden: r.get("library_hidden")?,
    })
}

const ASSET_COLS: &str =
    "id, name, ext, origin_path, store_path, thumb_path, size, width, height, \
    duration, phash, colors, rating, source, source_url, folder_id, created_at, file_mtime, \
    generation_session_id, reference_count, library_hidden";
const ASSET_COLS_A: &str = "a.id, a.name, a.ext, a.origin_path, a.store_path, a.thumb_path, \
    a.size, a.width, a.height, a.duration, a.phash, a.colors, a.rating, a.source, \
    a.source_url, a.folder_id, a.created_at, a.file_mtime, a.generation_session_id, \
    a.reference_count, a.library_hidden";

// Search uses the current indexed revision. Reading an individual description also checks its original.
const CURRENT_MEDIA_ANALYSIS_RECORD: &str = "CASE WHEN json_valid(vt.payload) THEN
        json_extract(vt.payload,'$.current')=1 AND json_extract(vt.payload,'$.status')='completed' \
        AND a.size IS json_extract(vt.payload,'$.assetSize') \
        AND a.file_mtime IS json_extract(vt.payload,'$.assetModified') \
        AND EXISTS(SELECT 1 FROM assets vta LEFT JOIN external_assets vte ON vte.asset_id=vta.id \
            LEFT JOIN creative_file_fingerprints vtf ON vtf.asset_id=vta.id WHERE vta.id=a.id \
            AND (COALESCE(vte.fingerprint,vtf.sha256) IS json_extract(vt.payload,'$.indexedHash') \
                OR COALESCE(vte.fingerprint,vtf.sha256)=json_extract(vt.payload,'$.sourceHash'))) \
        AND (vt.kind='video_transcript' OR (
            json_type(vt.payload,'$.schemaVersion')='integer' AND json_extract(vt.payload,'$.schemaVersion')=1
            AND json_type(vt.payload,'$.current')='true'
            AND json_type(vt.payload,'$.sourceHash')='text' AND length(json_extract(vt.payload,'$.sourceHash'))=64
            AND json_extract(vt.payload,'$.sourceHash') NOT GLOB '*[^0-9a-f]*'
            AND json_type(vt.payload,'$.assetSize') IN ('integer','null')
            AND json_type(vt.payload,'$.assetModified') IN ('integer','null')
            AND json_type(vt.payload,'$.indexedHash') IN ('text','null')
            AND json_type(vt.payload,'$.stamp.size')='integer' AND json_extract(vt.payload,'$.stamp.size')>=0
            AND json_type(vt.payload,'$.stamp.modifiedNanos')='text' AND length(json_extract(vt.payload,'$.stamp.modifiedNanos'))>0
            AND json_type(vt.payload,'$.text')='text' AND length(trim(json_extract(vt.payload,'$.text')))>0
            AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id)
            AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)
        )) ELSE 0 END";

const CURRENT_VIDEO_SHOTS_RECORD: &str = "CASE WHEN json_valid(vt.payload) THEN
        json_extract(vt.payload,'$.current')=1
        AND a.size IS json_extract(vt.payload,'$.registration.assetSize')
        AND a.file_mtime IS json_extract(vt.payload,'$.registration.assetModified')
        AND EXISTS(SELECT 1 FROM assets vta LEFT JOIN external_assets vte ON vte.asset_id=vta.id
            LEFT JOIN creative_file_fingerprints vtf ON vtf.asset_id=vta.id WHERE vta.id=a.id
            AND (COALESCE(vte.fingerprint,vtf.sha256) IS json_extract(vt.payload,'$.registration.indexedHash')
                OR COALESCE(vte.fingerprint,vtf.sha256)=json_extract(vt.payload,'$.sourceHash')))
        AND NOT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=a.id)
        AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=a.id)
        ELSE 0 END";

pub(super) fn media_understanding_keyword_match(pattern: &str) -> String {
    use super::material_catalog::{AUDIO, VIDEO};
    format!("(({VIDEO} OR {AUDIO}) AND EXISTS(SELECT 1 FROM analyses vt
        LEFT JOIN video_shot_results sr ON vt.kind='video_shots' AND sr.plan_id=vt.id AND sr.visible=1
        WHERE vt.asset_id=a.id AND (vt.kind='video_transcript' OR {VIDEO})
        AND ((vt.kind IN ('video_transcript','video_analysis') AND ({CURRENT_MEDIA_ANALYSIS_RECORD}))
            OR (vt.kind='video_shots' AND sr.plan_id IS NOT NULL AND ({CURRENT_VIDEO_SHOTS_RECORD})))
        AND (CASE WHEN vt.kind='video_shots' THEN sr.texts || ' ' || COALESCE(sr.facts,'')
            WHEN json_valid(vt.payload) THEN json_extract(vt.payload,'$.text') END) LIKE {pattern} ESCAPE '\\'))")
}

/// Whether `a` (from `assets a`) currently has at least one usable saved analysis record.
pub(super) fn asset_has_analysis_sql() -> &'static str {
    use super::material_catalog::{AUDIO, IMAGE, VIDEO};
    static SQL: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        format!(
            "(({VIDEO} AND EXISTS(SELECT 1 FROM analyses vt
                WHERE vt.asset_id=a.id AND (
                    (vt.kind IN ('video_transcript','video_analysis') AND ({CURRENT_MEDIA_ANALYSIS_RECORD}))
                    OR (vt.kind='video_shots' AND ({CURRENT_VIDEO_SHOTS_RECORD})
                        AND EXISTS(SELECT 1 FROM video_shot_results sr WHERE sr.plan_id=vt.id AND sr.visible=1))
                )))
            OR ({AUDIO} AND EXISTS(SELECT 1 FROM analyses vt
                WHERE vt.asset_id=a.id AND vt.kind='video_transcript' AND ({CURRENT_MEDIA_ANALYSIS_RECORD})))
            OR ({IMAGE} AND EXISTS(SELECT 1 FROM analyses vt
                WHERE vt.asset_id=a.id AND vt.kind='caption')))"
        )
    });
    SQL.as_str()
}

/// 瀑布流「同流程合并」：列表已 `ORDER BY created_at DESC` → 同 generation_session_id 的首见者
/// 即最新一张。按 session 去重保首见、丢后续过程图；无 session（非生成图）原样全留。
/// search_assets 同为 created_at DESC 序，行为一致。泛型：Asset 与 PromptedAsset 各传
/// 一个 session 提取闭包即可（commands 层应用）。
pub fn collapse_generation_groups<T>(
    items: Vec<T>,
    session: impl Fn(&T) -> Option<&str>,
) -> Vec<T> {
    let mut seen = std::collections::HashSet::new();
    items
        .into_iter()
        .filter(|x| match session(x) {
            Some(s) => seen.insert(s.to_string()), // 新 session → 插入成功=保留(true)；已见 → false 丢弃
            None => true,                          // 非生成图：全留
        })
        .collect()
}

pub fn delete_asset_files(store_path: Option<&Path>, thumb_path: Option<&Path>) {
    let mut seen = std::collections::HashSet::new();
    for path in [store_path, thumb_path].into_iter().flatten() {
        if !seen.insert(path.to_path_buf()) {
            continue;
        }
        if let Err(error) = std::fs::remove_file(path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("delete file failed for {}: {error}", path.display());
            }
        }
    }
}

/// Capture draft pointers before asset rows cascade away. In-memory callers must supply a root.
pub(crate) fn draft_workspace_files(conn: &Connection, ids: &[String], root: Option<&Path>) -> AppResult<Vec<PathBuf>> {
    if ids.is_empty() { return Ok(Vec::new()); }
    let mut statement = conn.prepare("SELECT DISTINCT payload FROM analyses WHERE kind='draft_workspace' AND asset_id IN (SELECT value FROM json_each(?1))")?;
    let names = statement.query_map([serde_json::to_string(ids)?], |row| row.get::<_,String>(0))?.collect::<Result<Vec<_>,_>>()?;
    if names.is_empty() { return Ok(Vec::new()); }
    let root = if let Some(root) = root { root.to_path_buf() } else {
        let file: String = conn.query_row("SELECT file FROM pragma_database_list WHERE name='main'", [], |row| row.get(0))?;
        let Some(parent) = Path::new(&file).parent().filter(|parent| parent.is_absolute()) else { return Ok(Vec::new()); };
        parent.to_path_buf()
    };
    Ok(names.into_iter().filter(|name| name.strip_suffix(".json").is_some_and(|id| id.parse::<Ulid>().is_ok()))
        .map(|name| root.join("layers").join(name)).collect())
}

/// Call only after commit, while holding the connection: a shared draft/layer pointer keeps its file.
pub(crate) fn cleanup_draft_workspace_files(conn: &Connection, files: &[PathBuf]) -> Vec<String> {
    let mut failures = Vec::new();
    for file in files {
        let result = (|| -> AppResult<()> {
            let name = file.file_name().and_then(|name| name.to_str()).ok_or_else(|| AppError::Other("草稿工程路径无效".into()))?;
            if name.strip_suffix(".json").is_none_or(|id| id.parse::<Ulid>().is_err()) { return Ok(()); }
            let referenced: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM analyses WHERE kind IN ('draft_workspace','layer_workspace') AND payload=?1)", [name], |row| row.get(0))?;
            if referenced { return Ok(()); }
            let meta = match std::fs::symlink_metadata(file) {
                Ok(meta) => meta,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(error.into()),
            };
            let directory = file.parent().unwrap();
            let root = directory.parent().unwrap();
            if !meta.is_file() || meta.file_type().is_symlink()
                || std::fs::canonicalize(directory)? != std::fs::canonicalize(root)?.join("layers") {
                return Err(AppError::Other("草稿工程路径不安全，已保留文件".into()));
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 { return Err(AppError::Other("草稿工程是链接文件，已保留".into())); }
            }
            std::fs::remove_file(file)?;
            Ok(())
        })();
        if let Err(error) = result {
            tracing::warn!("draft workspace cleanup pending for {}: {error}", file.display());
            failures.push(error.to_string());
        }
    }
    failures
}

/// 文件 stem 净化（`rename_asset_files` 用）：替换 Windows 非法字符与控制字符
/// （对齐 projects.rs `move_destination` 的替换表）、trim 首尾空白 + 尾随 `.`/空格、
/// 限长 64 字符；空或命中 Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）→ 回退 id。
pub(crate) fn sanitize_file_stem(raw: &str, id: &str) -> String {
    let mut s: String = raw
        .chars()
        .map(|c| {
            if "/\\:*?\"<>|".contains(c) || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    s = s
        .trim()
        .trim_end_matches(|c| c == '.' || c == ' ')
        .to_string();
    if s.is_empty() {
        return id.to_string();
    }
    if s.chars().count() > 64 {
        s = s.chars().take(64).collect();
    }
    // Windows 保留名：带扩展名也算（CON.txt 同样保留）。
    let base = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if RESERVED.contains(&base.as_str()) {
        let suffix: String = id.chars().take(6).collect();
        return format!("{s}_{suffix}");
    }
    s
}

/// 同目录换名目标（`rename_asset_files` 用）：保留旧扩展名；目标已存在且不是自身 →
/// 追加 `_<id 前6>`（对齐 move_destination 防覆盖）。
fn unique_destination(old: &Path, stem: &str, id: &str) -> PathBuf {
    let parent = old.parent().unwrap_or_else(|| Path::new("."));
    let ext = old.extension().and_then(|v| v.to_str()).unwrap_or("");
    let file_name = |stem: &str| {
        if ext.is_empty() {
            stem.to_string()
        } else {
            format!("{stem}.{ext}")
        }
    };
    let candidate = parent.join(file_name(stem));
    if candidate == old || !candidate.exists() {
        candidate
    } else {
        let suffix: String = id.chars().take(6).collect();
        parent.join(file_name(&format!("{stem}_{suffix}")))
    }
}

/// 移动文件：优先 rename（同卷）；跨卷/失败时 copy + 删除源（与 projects.rs `move_file` 同款）。
fn rename_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    match std::fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(_) => {
            std::fs::copy(src, dst)?;
            std::fs::remove_file(src)
        }
    }
}

impl Database {
    pub fn insert_asset(&self, a: &Asset) -> AppResult<()> {
        self.insert_asset_with_auto_classification(a, true)
    }

    pub(crate) fn insert_asset_with_auto_classification(&self, a: &Asset, automatic: bool) -> AppResult<()> {
        self.insert_saved_asset(a, automatic, None)
    }

    pub(crate) fn insert_saved_asset(&self, a: &Asset, automatic: bool, annotation: Option<&str>) -> AppResult<()> {
        self.insert_saved_asset_for_project(a, automatic, annotation, None, |_| Ok(()))
    }

    pub(super) fn insert_saved_asset_for_project(
        &self,
        a: &Asset,
        automatic: bool,
        annotation: Option<&str>,
        project_id: Option<&str>,
        publish: impl FnOnce(&rusqlite::Transaction<'_>) -> AppResult<()>,
    ) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO assets (id, name, ext, origin_path, store_path, thumb_path, size, width, \
             height, duration, phash, colors, rating, source, source_url, folder_id, created_at, \
             file_mtime, generation_session_id, library_hidden) \
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)",
            rusqlite::params![
                a.id,
                a.name,
                a.ext,
                a.origin_path,
                a.store_path,
                a.thumb_path,
                a.size,
                a.width,
                a.height,
                a.duration,
                a.phash,
                a.colors,
                a.rating,
                a.source,
                a.source_url,
                a.folder_id,
                a.created_at,
                a.file_mtime,
                a.generation_session_id,
                a.library_hidden,
            ],
        )?;
        // A manual drop must never become visible to the background classifier.
        if !automatic { tx.execute("DELETE FROM local_auto_classification_pending WHERE asset_id=?1", [&a.id])?; }
        if let Some(payload) = annotation {
            tx.execute("INSERT INTO analyses(id,asset_id,kind,payload,created_at) VALUES(?1,?2,'annotation',?3,strftime('%s','now'))",
                rusqlite::params![ulid::Ulid::new().to_string(),a.id,payload])?;
        }
        if let Some(project) = project_id {
            tx.execute("INSERT INTO project_assets(project_id,asset_id,created_at) VALUES(?1,?2,strftime('%s','now'))",
                rusqlite::params![project, a.id])?;
        }
        publish(&tx)?;
        tx.commit()?;
        Ok(())
    }

    /// folder_id = None 表示「全部」。若 folder_id 指向智能文件夹，按其 smart_query 过滤。
    pub fn list_assets(
        &self,
        folder_id: Option<&str>,
        project_id: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> AppResult<Vec<Asset>> {
        self.list_assets_ex(folder_id, project_id, false, limit, offset)
    }

    /// 同 [list_assets]；hide_in_projects = true 时排除已加入任一项目的素材
    /// （设置「在全局素材中隐藏项目素材」。仅全局视图传 true——项目视图本来就只显示项目素材）。
    pub fn list_assets_ex(
        &self,
        folder_id: Option<&str>,
        project_id: Option<&str>,
        hide_in_projects: bool,
        limit: i64,
        offset: i64,
    ) -> AppResult<Vec<Asset>> {
        if let Some(fid) = folder_id {
            if let Some(folder) = self.get_folder(fid)? {
                if folder.kind.as_deref() == Some("smart") {
                    return self.list_assets_smart_ex(
                        folder.smart_query.as_deref().unwrap_or(""),
                        project_id,
                        hide_in_projects,
                        limit,
                        offset,
                    );
                }
            }
        }
        let conn = self.conn.lock().unwrap();
        let membership = library_membership_sql("assets.id", Some("?2"));
        let sql = format!(
            "SELECT {ASSET_COLS} FROM assets \
             WHERE library_hidden=0 AND {membership} AND (?1 IS NULL OR folder_id IS ?1) \
             AND (?2 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
                 WHERE pa.asset_id = assets.id AND pa.project_id IS ?2)) \
             AND (?3 = 0 OR ?2 IS NOT NULL OR NOT EXISTS(SELECT 1 FROM project_assets pa \
                 WHERE pa.asset_id = assets.id)) \
             ORDER BY created_at DESC LIMIT ?4 OFFSET ?5"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            rusqlite::params![folder_id, project_id, hide_in_projects, limit, offset],
            asset_from_row,
        )?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn count_assets(&self, project_id: Option<&str>) -> AppResult<i64> {
        self.count_assets_ex(project_id, false)
    }

    /// 同 [count_assets]；hide_in_projects = true 时只数未加入任一项目的素材。
    pub fn count_assets_ex(
        &self,
        project_id: Option<&str>,
        hide_in_projects: bool,
    ) -> AppResult<i64> {
        let conn = self.conn.lock().unwrap();
        let membership = library_membership_sql("a.id", Some("?1"));
        let n: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM assets a WHERE a.library_hidden=0 AND {membership} AND (?1 IS NULL OR EXISTS(\
               SELECT 1 FROM project_assets pa WHERE pa.asset_id = a.id AND pa.project_id IS ?1\
             )) AND (?2 = 0 OR ?1 IS NOT NULL OR NOT EXISTS(\
               SELECT 1 FROM project_assets pa WHERE pa.asset_id = a.id\
             ))"),
            rusqlite::params![project_id, hide_in_projects],
            |r| r.get(0),
        )?;
        Ok(n)
    }

    /// autoname 专用改名：仅当名字非用户手改（name_manual=0）时更新，返回是否实际写入。
    /// 命中 0002_fts.sql 的 `AFTER UPDATE OF name` 触发器，FTS5 索引自动同步。
    /// 手改名保护：生成图命名 / 反推后重命名 / 采集入库命名一律走这里，不覆盖手改的名字。
    pub fn update_asset_name_if_auto(&self, id: &str, name: &str) -> AppResult<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE assets SET name = ?1 WHERE id = ?2 AND name_manual = 0",
            rusqlite::params![name, id],
        )?;
        Ok(n > 0)
    }

    /// 名字是否由用户手动设定（手改名保护标记；查询失败按未手改处理，宁多跑一次命名）。
    pub fn name_is_manual(&self, id: &str) -> AppResult<bool> {
        let conn = self.conn.lock().unwrap();
        let v: i64 = conn
            .query_row(
                "SELECT name_manual FROM assets WHERE id = ?1",
                rusqlite::params![id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(0);
        Ok(v != 0)
    }

    /// 手动重命名素材：同步改磁盘文件名（store/thumb 同目录换名）+ DB name/store_path/thumb_path。
    /// 文件名 = 净化后的新名（对齐 projects.rs move_destination 的净化 + Windows 保留名/尾随点空格），
    /// 同目录重名时追加 `_<id 前6>`（不覆盖）；扩展名保留旧值。svg（thumb==store）的 thumb 跟随 store。
    /// 先 rename 文件、后改 DB（FTS 由 0002 的 `AFTER UPDATE OF name` 触发器自动同步）；
    /// DB 失败时回滚已移动的文件（best-effort），避免 DB 指向已改名文件造成破图。
    /// 仅供用户手动改名调用——autoname 仍走 `update_asset_name_if_auto`（只改 DB，不跟随；
    /// 且写回置 name_manual=1，此后 autoname 条件写不再覆盖，手改名保护）。
    pub fn rename_asset_files(&self, id: &str, new_name: &str) -> AppResult<()> {
        if self.is_external_asset(id)? {
            self.conn.lock().unwrap().execute("UPDATE assets SET name=?2,name_manual=1 WHERE id=?1", rusqlite::params![id,new_name])?;
            return Ok(());
        }
        // 先取路径，drop conn 后再做文件 IO（delete_asset 同模式）。
        let (store_path, thumb_path) = {
            let conn = self.conn.lock().unwrap();
            let row: Option<(Option<String>, Option<String>)> = conn
                .query_row(
                    "SELECT store_path, thumb_path FROM assets WHERE id = ?1",
                    rusqlite::params![id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            row.unwrap_or((None, None))
        };
        let Some(store_path) = store_path else {
            return Err(AppError::Other("该素材没有本地文件，无法重命名".into()));
        };
        let old_store = Path::new(&store_path);
        // 新 stem：净化新名（空/保留名回退 id）；同目录冲突追加 `_<id 前6>`。
        let stem = sanitize_file_stem(new_name, id);
        let new_store = unique_destination(old_store, &stem, id);
        let new_store_str = new_store.to_string_lossy().into_owned();
        let thumb_follows_store = thumb_path.as_deref() == Some(&store_path);
        let new_thumb = if thumb_follows_store {
            Some(new_store_str.clone())
        } else {
            thumb_path.as_deref().map(|tp| {
                unique_destination(Path::new(tp), &stem, id)
                    .to_string_lossy()
                    .into_owned()
            })
        };

        // 文件 rename（同卷优先，失败 copy+delete 回退——与 projects.rs move_file 同款）。
        let store_moved = if old_store != new_store.as_path() {
            rename_file(old_store, &new_store)?;
            true
        } else {
            false
        };
        let thumb_moved = if thumb_follows_store {
            // thumb==store（svg）：旧 thumb 已随 store 的 rename 移走，无需单独移动。
            false
        } else if let (Some(old_tp), Some(new_tp)) = (thumb_path.as_deref(), new_thumb.as_deref()) {
            if old_tp != new_tp {
                rename_file(Path::new(old_tp), Path::new(new_tp))?;
                true
            } else {
                false
            }
        } else {
            false
        };

        // 写回 DB；失败回滚已移动的文件，避免 DB 指向已改名文件造成破图。
        let db_result = self.update_asset_paths(id, new_name, &new_store_str, new_thumb.as_deref());
        if let Err(e) = db_result {
            if store_moved {
                let _ = std::fs::rename(&new_store, old_store);
            }
            if thumb_moved {
                if let (Some(old_tp), Some(new_tp)) = (thumb_path.as_deref(), new_thumb.as_deref())
                {
                    let _ = std::fs::rename(new_tp, old_tp);
                }
            }
            return Err(e);
        }
        Ok(())
    }

    /// `rename_asset_files` 的 DB 写回（name + store/thumb 路径 + 置手改名保护标记）。
    fn update_asset_paths(
        &self,
        id: &str,
        name: &str,
        store_path: &str,
        thumb_path: Option<&str>,
    ) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE assets SET name = ?1, store_path = ?2, thumb_path = ?3, name_manual = 1 WHERE id = ?4",
            rusqlite::params![name, store_path, thumb_path, id],
        )?;
        Ok(())
    }

    /// Recheck a selected capture target before discarding newly received content.
    /// File IO happens before the database lock; the final query checks current ownership.
    pub(super) fn reusable_capture_asset(&self, id: &str, expected_path: &str) -> AppResult<Option<Asset>> {
        let Ok(file) = std::fs::File::open(expected_path) else { return Ok(None); };
        let Ok(metadata) = file.metadata() else { return Ok(None); };
        if !metadata.is_file() || metadata.len() == 0 { return Ok(None); }
        let conn = self.conn.lock().unwrap();
        let visible = super::material_catalog::catalog_visibility(false);
        let sql = format!("SELECT {ASSET_COLS_A} FROM assets a
            WHERE a.id=?1 AND a.store_path=?2 AND a.library_hidden=0 AND {visible}");
        Ok(conn.query_row(&sql, rusqlite::params![id, expected_path], asset_from_row).optional()?)
    }

    /// 按 dHash 阈值找「近似重复」的已有资产（采集去重）。
    ///
    /// 同一张图被以不同分辨率采集（Pinterest 236w 网格缩略图 vs 原图 / srcset 变体）时，
    /// dHash 距离很小（实测个位数），精确相等匹配会漏 → 瀑布流出现两张一样的素材。
    /// 故从精确匹配升级为海明距离 ≤ [`crate::media::phash::DEDUP_HAMMING_MAX`] 的阈值匹配：
    /// 对带 phash 的存量资产做一次扫描（千图级，毫秒级），命中即视为重复。
    /// 多张命中时保留分辨率最大（更早，防抖动）的那张——高分图入库后，低分变体被归并掉。
    /// 低熵保护：纯色/平滑渐变等低熵图的 dHash 会退化为全 0 / 极低置位（不同纯色可能同值），
    /// 无法可靠判定身份，一律不做去重（见踩坑「纯色图 dHash 退化」）。
    pub fn find_asset_by_phash(&self, phash: &str) -> AppResult<Option<Asset>> {
        if !crate::media::phash::is_high_entropy(phash) {
            // 新图低熵：退化哈希不可信，不去重（否则会误并两张不同的纯色图）。
            return Ok(None);
        }
        let candidates = {
            let conn = self.conn.lock().unwrap();
            let visible = super::material_catalog::catalog_visibility(false);
            let sql = format!("SELECT {ASSET_COLS_A} FROM assets a
                WHERE a.phash IS NOT NULL AND a.library_hidden=0 AND a.source IS NOT 'annotation' AND {visible}");
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map([], asset_from_row)?.collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let mut best: Option<Asset> = None;
        for asset in candidates {
            let Some(candidate) = asset.phash.as_deref() else {
                continue;
            };
            // 存量低熵哈希同样不可信，跳过。
            if !crate::media::phash::is_high_entropy(candidate) {
                continue;
            }
            let Some(dist) = crate::media::phash::hamming(phash, candidate) else {
                continue;
            };
            if dist > crate::media::phash::DEDUP_HAMMING_MAX {
                continue;
            }
            // Historical hashes survive file removal. Reusing one must still provide an original.
            // Probe only near matches, outside the SQLite mutex (a path may be on a slow disk).
            let Some(path) = asset.store_path.as_deref() else { continue; };
            let Ok(file) = std::fs::File::open(path) else { continue; };
            let Ok(metadata) = file.metadata() else { continue; };
            if !metadata.is_file() || metadata.len() == 0 { continue; }
            let area = |a: &Asset| a.width.unwrap_or(0).saturating_mul(a.height.unwrap_or(0));
            if best.as_ref().is_none_or(|b| area(b) < area(&asset)) {
                best = Some(asset);
            }
        }
        Ok(best)
    }

    /// 库内全部素材的 origin_path 集合（项目刷新用：workspace 里已导入过的文件直接跳过，
    /// 避免对不可去重文件——低熵纯色图等——重复入库）。
    pub fn list_origin_paths(&self) -> AppResult<std::collections::HashSet<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT origin_path FROM assets WHERE origin_path IS NOT NULL AND id NOT IN (SELECT asset_id FROM external_assets)")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = std::collections::HashSet::new();
        for row in rows {
            out.insert(row?);
        }
        Ok(out)
    }

    pub fn delete_asset(&self, id: &str) -> AppResult<()> {
        // 先取出磁盘路径（删 DB 后查不到）。asset_prompts/asset_tags/analyses
        // 由外键 ON DELETE CASCADE 自动清理（foreign_keys 在连接打开时已启用）。
        let conn = self.conn.lock().unwrap();
        let external: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM external_assets WHERE asset_id=?1)", [id], |r| r.get(0))?;
        let (store_path, thumb_path): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT store_path, thumb_path FROM assets WHERE id = ?1",
                rusqlite::params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .unwrap_or((None, None));
        let draft_files = draft_workspace_files(&conn, &[id.to_string()], None)?;
        let tx = conn.unchecked_transaction()?;
        crate::core::project_canvas::hide_empty_generation_cards_for_asset(&tx, id, None)?;
        crate::core::project_canvas::hide_asset_canvas_nodes(&tx, id, None)?;
        tx.execute("DELETE FROM assets WHERE id = ?1", rusqlite::params![id])?;
        tx.commit()?;
        cleanup_draft_workspace_files(&conn, &draft_files);
        drop(conn); // 释放锁后再做文件 IO，避免阻塞其它 DB 操作。
        // External previews are shared cache files; neither they nor originals belong to this row.
        if !external {
            delete_asset_files(store_path.as_deref().map(Path::new), thumb_path.as_deref().map(Path::new));
        }
        Ok(())
    }

    /// 批量移动若干资产到指定文件夹（「以选中建立文件夹」等场景）。
    pub fn set_assets_folder(&self, ids: &[String], folder_id: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        for id in ids {
            tx.execute(
                "UPDATE assets SET folder_id = ?1 WHERE id = ?2",
                rusqlite::params![folder_id, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_folders(&self) -> AppResult<Vec<Folder>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT id, name, parent_id, kind, smart_query FROM folders ORDER BY name")?;
        let rows = stmt.query_map([], |r| {
            Ok(Folder {
                id: r.get(0)?,
                name: r.get(1)?,
                parent_id: r.get(2)?,
                kind: r.get(3)?,
                smart_query: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn create_folder(&self, id: &str, name: &str, parent_id: Option<&str>) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO folders (id, name, parent_id, kind, created_at) VALUES (?1, ?2, ?3, 'folder', strftime('%s','now'))",
            rusqlite::params![id, name, parent_id],
        )?;
        Ok(())
    }

    pub fn get_folder(&self, id: &str) -> AppResult<Option<Folder>> {
        let conn = self.conn.lock().unwrap();
        let f = conn
            .query_row(
                "SELECT id, name, parent_id, kind, smart_query FROM folders WHERE id = ?1",
                rusqlite::params![id],
                |r| {
                    Ok(Folder {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        parent_id: r.get(2)?,
                        kind: r.get(3)?,
                        smart_query: r.get(4)?,
                    })
                },
            )
            .optional()?;
        Ok(f)
    }

    /// 改文件夹名。排除 root（可信层防护，前端已过滤）。
    /// FTS5 不受影响：library_fts 只跟 assets.name，folders 表操作不触碰它。
    pub fn rename_folder(&self, id: &str, name: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE folders SET name = ?1 WHERE id = ?2 AND id != 'root'",
            rusqlite::params![name, id],
        )?;
        Ok(())
    }

    /// 删文件夹。排除 root。依赖外键：普通夹素材 ON DELETE SET NULL 回「全部」、
    /// smart 夹无影响（查询型）、子夹 CASCADE（当前 flat 无嵌套）。
    pub fn delete_folder(&self, id: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM folders WHERE id = ?1 AND id != 'root'",
            rusqlite::params![id],
        )?;
        Ok(())
    }

    /// 智能文件夹。smart_query 简化为 `source:<s>` 或 `ext:<e>` 前缀语法。
    pub fn create_smart_folder(&self, id: &str, name: &str, smart_query: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO folders (id, name, parent_id, kind, smart_query, created_at) \
             VALUES (?1, ?2, NULL, 'smart', ?3, strftime('%s','now'))",
            rusqlite::params![id, name, smart_query],
        )?;
        Ok(())
    }

    pub fn create_collection(&self, id: &str, name: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO folders (id, name, parent_id, kind, created_at) \
             VALUES (?1, ?2, NULL, 'collection', strftime('%s','now'))",
            rusqlite::params![id, name],
        )?;
        Ok(())
    }

    pub fn list_collections(&self) -> AppResult<Vec<Folder>> {
        let conn = self.browser_connection();
        let mut stmt = conn.prepare(
            "SELECT id, name, parent_id, kind, smart_query \
             FROM folders WHERE kind = 'collection' ORDER BY name",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Folder {
                id: r.get(0)?,
                name: r.get(1)?,
                parent_id: r.get(2)?,
                kind: r.get(3)?,
                smart_query: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn list_collections_for_asset(&self, asset_id: &str) -> AppResult<Vec<Folder>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT f.id, f.name, f.parent_id, f.kind, f.smart_query \
             FROM folders f JOIN asset_collections ac ON ac.folder_id = f.id \
             WHERE ac.asset_id = ?1 AND f.kind = 'collection' \
             ORDER BY f.name",
        )?;
        let rows = stmt.query_map(rusqlite::params![asset_id], |r| {
            Ok(Folder {
                id: r.get(0)?,
                name: r.get(1)?,
                parent_id: r.get(2)?,
                kind: r.get(3)?,
                smart_query: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn add_asset_to_collection(&self, asset_id: &str, collection_id: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO asset_collections (asset_id, folder_id, created_at) \
             VALUES (?1, ?2, strftime('%s','now'))",
            rusqlite::params![asset_id, collection_id],
        )?;
        Ok(())
    }

    pub fn remove_asset_from_collection(
        &self,
        asset_id: &str,
        collection_id: &str,
    ) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM asset_collections WHERE asset_id = ?1 AND folder_id = ?2",
            rusqlite::params![asset_id, collection_id],
        )?;
        Ok(())
    }

    pub fn list_assets_by_collection(
        &self,
        collection_id: &str,
        project_id: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> AppResult<Vec<Asset>> {
        self.list_assets_by_collection_ex(collection_id, project_id, false, limit, offset)
    }

    /// 同 [list_assets_by_collection]；hide_in_projects = true 时排除已加入任一项目的素材。
    pub fn list_assets_by_collection_ex(
        &self,
        collection_id: &str,
        project_id: Option<&str>,
        hide_in_projects: bool,
        limit: i64,
        offset: i64,
    ) -> AppResult<Vec<Asset>> {
        let conn = self.conn.lock().unwrap();
        let membership = library_membership_sql("a.id", Some("?2"));
        let sql = format!(
            "SELECT {ASSET_COLS_A} FROM assets a \
             JOIN asset_collections ac ON ac.asset_id = a.id \
             WHERE a.library_hidden=0 AND {membership} AND ac.folder_id = ?1 \
             AND (?2 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
                 WHERE pa.asset_id = a.id AND pa.project_id IS ?2)) \
             AND (?5 = 0 OR ?2 IS NOT NULL OR NOT EXISTS(SELECT 1 FROM project_assets pa \
                 WHERE pa.asset_id = a.id)) \
             ORDER BY a.created_at DESC LIMIT ?3 OFFSET ?4"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            rusqlite::params![collection_id, project_id, limit, offset, hide_in_projects],
            asset_from_row,
        )?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 创建「用途」预设（命名 prompt 片段，发送时作为基底注入）。
    pub fn create_preset(&self, id: &str, name: &str, body: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO presets (id, name, body, created_at, updated_at) \
             VALUES (?1, ?2, ?3, strftime('%s','now'), strftime('%s','now'))",
            rusqlite::params![id, name, body],
        )?;
        Ok(())
    }

    /// 全部用途，按 name 排序。
    pub fn list_presets(&self) -> AppResult<Vec<Preset>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT id, name, body, created_at, updated_at FROM presets ORDER BY name")?;
        let rows = stmt.query_map([], |r| {
            Ok(Preset {
                id: r.get(0)?,
                name: r.get(1)?,
                body: r.get(2)?,
                created_at: r.get(3)?,
                updated_at: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 改用途的 name + body（更新 updated_at）。
    pub fn update_preset(&self, id: &str, name: &str, body: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE presets SET name = ?1, body = ?2, updated_at = strftime('%s','now') WHERE id = ?3",
            rusqlite::params![name, body, id],
        )?;
        Ok(())
    }

    pub fn delete_preset(&self, id: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM presets WHERE id = ?1", rusqlite::params![id])?;
        Ok(())
    }

    /// 按 smart_query 过滤资产。前缀：`source:xxx` / `ext:xxx` / `tag:<name>`（未知前缀返回全部）；
    /// `source:generated` / `source:!generated` 特判走 generation_session_id 非空/为空。
    /// `tag:` 走 asset_tags JOIN——不进 FTS（0002 触发器不维护 tags 列，见 P2 设计）。
    pub fn list_assets_smart(
        &self,
        query: &str,
        project_id: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> AppResult<Vec<Asset>> {
        self.list_assets_smart_ex(query, project_id, false, limit, offset)
    }

    /// 同 [list_assets_smart]；hide_in_projects = true 时排除已加入任一项目的素材。
    pub fn list_assets_smart_ex(
        &self,
        query: &str,
        project_id: Option<&str>,
        hide_in_projects: bool,
        limit: i64,
        offset: i64,
    ) -> AppResult<Vec<Asset>> {
        let conn = self.conn.lock().unwrap();
        let tag_membership = library_membership_sql("assets.id", Some("?3"));
        let membership = library_membership_sql("assets.id", Some("?4"));
        if let Some(name) = query.strip_prefix("tag:") {
            let sql = format!(
                "SELECT {ASSET_COLS} FROM assets WHERE library_hidden=0 AND {tag_membership} AND id IN (\
                   SELECT at.asset_id FROM asset_tags at JOIN tags t ON t.id = at.tag_id WHERE t.name = ?4\
                 ) AND (?3 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
                   WHERE pa.asset_id = assets.id AND pa.project_id IS ?3)) \
                 AND (?5 = 0 OR ?3 IS NOT NULL OR NOT EXISTS(SELECT 1 FROM project_assets pa \
                   WHERE pa.asset_id = assets.id)) \
                 ORDER BY created_at DESC LIMIT ?1 OFFSET ?2"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(
                rusqlite::params![limit, offset, project_id, name, hide_in_projects],
                asset_from_row,
            )?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            return Ok(out);
        }
        // 「生成图」视图：任一 provider（codex / 即梦 / Bowerbird Cloud）出图入库时都写
        // generation_session_id，按它过滤比枚举 source 值更面向未来（新 provider 自动覆盖）。
        // source:!generated 是取反（侧栏「隐藏生成图」段）：只看导入/外部素材。
        if query == "source:generated" || query == "source:!generated" {
            let cond = if query == "source:generated" {
                "generation_session_id IS NOT NULL"
            } else {
                "generation_session_id IS NULL"
            };
            let sql = format!(
                "SELECT {ASSET_COLS} FROM assets WHERE library_hidden=0 AND {tag_membership} AND {cond} \
                 AND (?3 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
                   WHERE pa.asset_id = assets.id AND pa.project_id IS ?3)) \
                 AND (?4 = 0 OR ?3 IS NOT NULL OR NOT EXISTS(SELECT 1 FROM project_assets pa \
                   WHERE pa.asset_id = assets.id)) \
                 ORDER BY created_at DESC LIMIT ?1 OFFSET ?2"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(
                rusqlite::params![limit, offset, project_id, hide_in_projects],
                asset_from_row,
            )?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            return Ok(out);
        }
        let (cond, val): (&str, String) = if let Some(v) = query.strip_prefix("source:") {
            ("source = ?3", v.to_string())
        } else if let Some(v) = query.strip_prefix("ext:") {
            ("ext = ?3", v.to_string())
        } else {
            ("1=1", String::new())
        };
        let sql = format!(
            "SELECT {ASSET_COLS} FROM assets WHERE library_hidden=0 AND {membership} AND {cond} \
             AND (?4 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
               WHERE pa.asset_id = assets.id AND pa.project_id IS ?4)) \
             AND (?5 = 0 OR ?4 IS NOT NULL OR NOT EXISTS(SELECT 1 FROM project_assets pa \
               WHERE pa.asset_id = assets.id)) \
             ORDER BY created_at DESC LIMIT ?1 OFFSET ?2"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            rusqlite::params![limit, offset, val, project_id, hide_in_projects],
            asset_from_row,
        )?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    // ============ 提示词体系（核心枢纽，§5.4）============
    pub fn create_prompt(
        &self,
        id: &str,
        title: Option<&str>,
        body: &str,
        kind: Option<&str>,
        source_model: Option<&str>,
    ) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO prompts (id, title, body, kind, source_model, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, strftime('%s','now'), strftime('%s','now'))",
            rusqlite::params![id, title, body, kind, source_model],
        )?;
        Ok(())
    }

    pub fn update_prompt(&self, id: &str, title: Option<&str>, body: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE prompts SET title = ?1, body = ?2, updated_at = strftime('%s','now') WHERE id = ?3",
            rusqlite::params![title, body, id],
        )?;
        Ok(())
    }

    pub fn get_prompt(&self, id: &str) -> AppResult<Option<Prompt>> {
        let conn = self.conn.lock().unwrap();
        let p = conn
            .query_row(
                "SELECT id, title, body, kind, source_model, created_at, updated_at \
                 FROM prompts WHERE id = ?1",
                rusqlite::params![id],
                |r| {
                    Ok(Prompt {
                        id: r.get(0)?,
                        title: r.get(1)?,
                        body: r.get(2)?,
                        kind: r.get(3)?,
                        source_model: r.get(4)?,
                        created_at: r.get(5)?,
                        updated_at: r.get(6)?,
                    })
                },
            )
            .optional()?;
        Ok(p)
    }

    pub fn delete_prompt(&self, id: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM prompts WHERE id = ?1", rusqlite::params![id])?;
        Ok(())
    }

    pub fn link_prompt(&self, asset_id: &str, prompt_id: &str, role: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO asset_prompts (asset_id, prompt_id, role) VALUES (?1, ?2, ?3)",
            rusqlite::params![asset_id, prompt_id, role],
        )?;
        Ok(())
    }

    pub fn unlink_prompt(&self, asset_id: &str, prompt_id: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM asset_prompts WHERE asset_id = ?1 AND prompt_id = ?2",
            rusqlite::params![asset_id, prompt_id],
        )?;
        Ok(())
    }

    pub fn list_prompts_by_asset(&self, asset_id: &str) -> AppResult<Vec<AssetPrompt>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT p.id, p.title, p.body, p.kind, p.source_model, p.created_at, p.updated_at, ap.role \
             FROM prompts p JOIN asset_prompts ap ON ap.prompt_id = p.id \
             WHERE ap.asset_id = ?1 ORDER BY ap.rowid",
        )?;
        let rows = stmt.query_map(rusqlite::params![asset_id], |r| {
            Ok(AssetPrompt {
                prompt: Prompt {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    body: r.get(2)?,
                    kind: r.get(3)?,
                    source_model: r.get(4)?,
                    created_at: r.get(5)?,
                    updated_at: r.get(6)?,
                },
                role: r.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 取某资产指定角色的提示词正文（assemble_pack 用）。
    pub fn prompt_bodies_for_asset(&self, asset_id: &str, role: &str) -> AppResult<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT p.body FROM prompts p JOIN asset_prompts ap ON ap.prompt_id = p.id \
             WHERE ap.asset_id = ?1 AND ap.role = ?2",
        )?;
        let rows = stmt.query_map(rusqlite::params![asset_id, role], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn get_asset(&self, id: &str) -> AppResult<Option<Asset>> {
        let conn = self.conn.lock().unwrap();
        let sql = format!("SELECT {ASSET_COLS} FROM assets WHERE id = ?1");
        let a = conn
            .query_row(&sql, rusqlite::params![id], asset_from_row)
            .optional()?;
        Ok(a)
    }

    /// Exact canvas hydration lookup. Unlike the browsing queries this never
    /// paginates or collapses generation sessions, and preserves first-seen
    /// request order while ignoring duplicate/unknown ids.
    pub fn get_assets_by_ids(&self, ids: &[String]) -> AppResult<Vec<Asset>> {
        let conn = self.conn.lock().unwrap();
        let sql = format!("SELECT {ASSET_COLS} FROM assets WHERE id = ?1");
        let mut stmt = conn.prepare(&sql)?;
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for id in ids {
            if !seen.insert(id.as_str()) {
                continue;
            }
            if let Some(asset) = stmt
                .query_row(rusqlite::params![id], asset_from_row)
                .optional()?
            {
                out.push(asset);
            }
        }
        Ok(out)
    }

    /// 素材被创作板调用（参考）计数：本次生成实际下发的参考图（store_path）各 +1。
    /// 单次调用内去重；库外 / 临时标注文件不命中（UPDATE 0 行，无副作用）。
    pub fn bump_asset_reference_counts(&self, store_paths: &[String]) -> AppResult<()> {
        let mut unique: Vec<&String> = {
            let mut seen = std::collections::HashSet::new();
            store_paths
                .iter()
                .filter(|p| !p.trim().is_empty())
                .filter(|p| seen.insert(p.as_str()))
                .collect()
        };
        unique.sort_unstable(); // 顺序稳定，便于测试断言与日志对账
        let conn = self.conn.lock().unwrap();
        for path in unique {
            conn.execute(
                "UPDATE assets SET reference_count = reference_count + 1 WHERE store_path = ?1",
                rusqlite::params![path],
            )?;
        }
        Ok(())
    }

    /// 按下发顺序反查参考图的素材名（store_path → assets.name），供生成 instruction
    /// 注入「第 N 张 = 名字」对应清单（prompt 里 @名 与 ULID 存储名不一致，靠清单对号）。
    /// 库外 / 临时标注文件不命中 → None。
    pub fn asset_names_by_store_paths(
        &self,
        store_paths: &[String],
    ) -> AppResult<Vec<Option<String>>> {
        let conn = self.conn.lock().unwrap();
        store_paths
            .iter()
            .map(|path| {
                conn.query_row(
                    "SELECT name FROM assets WHERE store_path = ?1",
                    rusqlite::params![path],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(AppError::from)
            })
            .collect()
    }

    /// 关键词搜索（Eagle 式多维度命中）。
    ///
    /// 语法：空白分词 → 多词 AND；`-词` 排除（该词命中任何维度的资产被剔除）。
    /// 每个词按字面子串匹配以下任一维度：
    /// - 文件名（assets.name）/ 来源网址（assets.source_url）
    /// - 标签（tags 表 JOIN——FTS 的 tags 列从未被维护，见 0002 设计）
    /// - prompt 正文（prompts.body，经 asset_prompts 关联）
    /// - 反推提示词正文（0019 扩列）：analyses(kind=caption) 任意 section 的 body
    ///   （光影/构图/背景… 全维度可搜）。**仍只认带 sections 的正式反推**——未反推/
    ///   旧格式 payload 没有结构化维度，搜不到（刻意行为，不是 bug），与 library_fts
    ///   prompt_body 列的入索引口径一致。
    /// - 所在文件夹名（folders.name）
    /// - 项目名（projects.name）：命中项目名 → 该项目**全部**素材入选。
    ///
    /// 全维度 LIKE 子串（% _ \ 转义为字面）。FTS5 只索引 name 且 trigram <3 字符
    /// 无法分词，多维度下统一 LIKE 语义更简单；library_fts 其余列由 0019 触发器
    /// 保持同步（prompt_body/annotation），为后续索引化预留一致数据。
    pub fn search_assets(
        &self,
        query: &str,
        project_id: Option<&str>,
        limit: i64,
    ) -> AppResult<Vec<Asset>> {
        self.search_assets_ex(query, project_id, false, limit)
    }

    /// 同 [search_assets]；hide_in_projects = true 时排除已加入任一项目的素材。
    pub fn search_assets_ex(
        &self,
        query: &str,
        project_id: Option<&str>,
        hide_in_projects: bool,
        limit: i64,
    ) -> AppResult<Vec<Asset>> {
        // 分词：`-` 前缀为排除词；词内字符按字面匹配（LIKE 转义 % _ \）。
        let like = |t: &str| {
            format!(
                "%{}%",
                t.replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_")
            )
        };
        let mut pos: Vec<String> = Vec::new();
        let mut neg: Vec<String> = Vec::new();
        for term in query.split_whitespace() {
            if let Some(t) = term.strip_prefix('-').filter(|t| !t.is_empty()) {
                neg.push(like(t));
            } else {
                pos.push(like(term));
            }
        }
        if pos.is_empty() {
            return Ok(Vec::new());
        }
        // 每个词一个参数位 ?N；term_cond 生成该词的多维度 OR 块（正词取原式、负词包 NOT）。
        let term_cond = |p: usize| {
            let media_text = media_understanding_keyword_match(&format!("?{p}"));
            format!(
                "(a.name LIKE ?{p} ESCAPE '\\' \
                  OR COALESCE(a.source_url,'') LIKE ?{p} ESCAPE '\\' \
                  OR {media_text} \
                  OR EXISTS(SELECT 1 FROM asset_tags at JOIN tags t ON t.id = at.tag_id \
                    WHERE at.asset_id = a.id AND t.name LIKE ?{p} ESCAPE '\\') \
                  OR EXISTS(SELECT 1 FROM asset_prompts ap JOIN prompts pm ON pm.id = ap.prompt_id \
                    WHERE ap.asset_id = a.id AND pm.body LIKE ?{p} ESCAPE '\\') \
                  OR EXISTS(SELECT 1 FROM analyses an, json_each(an.payload, '$.sections') s \
                    WHERE an.asset_id = a.id AND an.kind = 'caption' \
                      AND json_extract(s.value, '$.body') LIKE ?{p} ESCAPE '\\') \
                  OR EXISTS(SELECT 1 FROM folders f WHERE f.id = a.folder_id \
                    AND f.name LIKE ?{p} ESCAPE '\\') \
                  OR EXISTS(SELECT 1 FROM project_assets pa JOIN projects pr \
                    ON pr.id = pa.project_id \
                    WHERE pa.asset_id = a.id AND pr.name LIKE ?{p} ESCAPE '\\'))"
            )
        };
        let mut patterns: Vec<String> = Vec::new();
        let mut conds: Vec<String> = Vec::new();
        for t in pos {
            patterns.push(t);
            conds.push(term_cond(patterns.len()));
        }
        for t in neg {
            patterns.push(t);
            conds.push(format!("NOT {}", term_cond(patterns.len())));
        }
        let n = patterns.len();
        let membership = library_membership_sql("a.id", Some(&format!("?{}", n + 1)));
        let sql = format!(
            "SELECT a.id, a.name, a.ext, a.origin_path, a.store_path, a.thumb_path, \
             a.size, a.width, a.height, a.duration, a.phash, a.colors, a.rating, a.source, \
             a.source_url, a.folder_id, a.created_at, a.file_mtime, a.generation_session_id, \
             a.reference_count, a.library_hidden \
             FROM assets a \
             WHERE a.library_hidden=0 AND {membership} AND {} \
             AND (?{} IS NULL OR EXISTS(SELECT 1 FROM project_assets pf \
                 WHERE pf.asset_id = a.id AND pf.project_id IS ?{})) \
             AND (?{} = 0 OR ?{} IS NOT NULL OR NOT EXISTS(SELECT 1 FROM project_assets pg \
                 WHERE pg.asset_id = a.id)) \
             ORDER BY a.created_at DESC LIMIT ?{}",
            conds.join(" AND "),
            n + 1,
            n + 1,
            n + 2,
            n + 1,
            n + 3
        );
        let mut vals: Vec<rusqlite::types::Value> = patterns
            .into_iter()
            .map(rusqlite::types::Value::Text)
            .collect();
        vals.push(
            project_id
                .map(|p| rusqlite::types::Value::from(p.to_string()))
                .unwrap_or(rusqlite::types::Value::Null),
        );
        vals.push(rusqlite::types::Value::from(hide_in_projects));
        vals.push(rusqlite::types::Value::from(limit));
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(vals), asset_from_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    // ============ 拆解分析（§5.6，Phase 5）============
    pub(crate) fn current_video_analysis_payload(&self, asset_id: &str) -> AppResult<Option<String>> {
        let video = super::material_catalog::VIDEO;
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row(
            &format!("SELECT vt.payload FROM analyses vt JOIN assets a ON a.id=vt.asset_id
                      WHERE a.id=?1 AND {video} AND vt.kind='video_analysis' AND ({CURRENT_MEDIA_ANALYSIS_RECORD})
                      ORDER BY vt.created_at DESC,vt.id DESC LIMIT 1"),
            [asset_id], |row| row.get(0),
        ).optional()?)
    }

    pub fn insert_analysis(&self, a: &Analysis) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO analyses (id, asset_id, kind, payload, provider, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, strftime('%s','now'))",
            rusqlite::params![a.id, a.asset_id, a.kind, a.payload, a.provider],
        )?;
        Ok(())
    }

    pub fn list_analyses_by_asset(&self, asset_id: &str) -> AppResult<Vec<Analysis>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, asset_id, kind, payload, provider, created_at FROM analyses \
             WHERE asset_id = ?1 ORDER BY created_at DESC, rowid DESC",
        )?;
        let rows = stmt.query_map(rusqlite::params![asset_id], |r| {
            Ok(Analysis {
                id: r.get(0)?,
                asset_id: r.get(1)?,
                kind: r.get(2)?,
                payload: r.get(3)?,
                provider: r.get(4)?,
                created_at: r.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 该资产是否已有指定 kind 的分析结果（采集即命名用：已有 caption 则跳过，避免重复调 codex）。
    pub fn has_analysis(&self, asset_id: &str, kind: &str) -> AppResult<bool> {
        let conn = self.conn.lock().unwrap();
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM analyses WHERE asset_id = ?1 AND kind = ?2)",
            rusqlite::params![asset_id, kind],
            |r| r.get(0),
        )?;
        Ok(exists)
    }

    /// 该资产当前是否已有可用的分析数据（按素材类型与原件版本语义判定）。
    pub fn asset_has_analysis(&self, asset_id: &str) -> AppResult<bool> {
        let conn = self.conn.lock().unwrap();
        let exists: bool = conn
            .query_row(
                &format!("SELECT {} FROM assets a WHERE a.id = ?1", asset_has_analysis_sql()),
                rusqlite::params![asset_id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(false);
        Ok(exists)
    }

    /// 会话级分组持久化：记 session → conversation（「重新编辑 / 重试」版本分支归组）。
    /// 幂等（session 为主键，重复写覆盖）；分组查询 [`Database::list_generation_group`] 据此
    /// 把 session 组扩成 conversation 组。
    pub fn record_generation_conversation(
        &self,
        session_id: &str,
        conversation_id: &str,
    ) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO generation_conversations (session_id, conversation_id) VALUES (?1, ?2) \
             ON CONFLICT(session_id) DO UPDATE SET conversation_id=excluded.conversation_id",
            rusqlite::params![session_id, conversation_id],
        )?;
        Ok(())
    }

    /// Same display group as the catalog, including workflow provenance and
    /// persisted dissolution. Execution history is queried separately.
    pub fn list_generation_group(
        &self,
        asset_id: &str,
        project_id: Option<&str>,
    ) -> AppResult<Vec<Asset>> {
        let conn = self.conn.lock().unwrap();
        let group = super::catalog_browser::generation_display_group("'asset:'||a.id");
        let sql = format!(
            "WITH {} SELECT a.* FROM assets a WHERE a.library_hidden=0
             AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals m WHERE m.asset_id=a.id)
             AND {} AND {group}=(SELECT {group} FROM assets a WHERE a.id=?1)
             AND (?2 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa WHERE pa.asset_id=a.id AND pa.project_id=?2))
             ORDER BY a.created_at,a.id",
            super::generation_gallery::WORKFLOW_GALLERY_CTE, super::catalog_browser::gallery_eligible()
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params![asset_id, project_id], asset_from_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 取某生成图所在 codex 会话的完整生成时间线（「回看生成对话」用）：每轮 prompt + 该轮
    /// 产出的图（store_path）。从 generation_meta 重建——按 created_at ASC, id ASC 排序，相邻
    /// 相同 prompt 合并为同一轮（一次 codex_create_image 产多张图 → 多行同 prompt、时序相邻）。
    /// `first_references` 取首版 generation_meta 的参考图，供前端「新会话重新生成」复用。
    /// 非生成图（assets.generation_session_id 为 NULL）→ session_id=None、turns 空。
    pub fn generation_history(
        &self,
        asset_id: &str,
        project_id: Option<&str>,
        annotations_dir: Option<&Path>,
    ) -> AppResult<GenerationHistory> {
        let conn = self.conn.lock().unwrap();
        // 先取会话 id；asset 不存在、无 session_id 或不在项目 scope → 空 history。
        let session_id: Option<String> = conn
            .query_row(
                "SELECT generation_session_id FROM assets a WHERE a.id = ?1 \
                 AND (?2 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
                   WHERE pa.asset_id = a.id AND pa.project_id IS ?2))",
                rusqlite::params![asset_id, project_id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten();
        let Some(session_id) = session_id else {
            return Ok(GenerationHistory {
                session_id: None,
                media: "image".into(),
                video_options: None,
                ratio: None,
                turns: vec![],
                references: vec![],
                dimension_assets: vec![],
                provider: None,
                visual_profile: None,
            });
        };
        Self::history_for_session(&conn, Some(&session_id), None, project_id, annotations_dir)
    }

    /// 首轮任务 payload 可能尚无 session_id；从已入库产物找回实际簿记会话。
    pub fn generation_history_by_job(
        &self,
        job_id: &str,
        annotations_dir: Option<&Path>,
    ) -> AppResult<Option<GenerationHistory>> {
        let conn = self.conn.lock().unwrap();
        let session_id: Option<String> = conn.query_row(
            "SELECT json_extract(an.payload, '$.session_id') \
             FROM analyses an JOIN assets a ON a.id = an.asset_id \
             WHERE an.kind = 'generation_meta' \
               AND json_extract(an.payload, '$.job_id') = ?1 \
               AND json_extract(an.payload, '$.session_id') IS NOT NULL \
             ORDER BY an.created_at DESC, an.id DESC LIMIT 1",
            [job_id],
            |row| row.get(0),
        ).optional()?;
        let history = Self::history_for_session(&conn, session_id.as_deref(), Some(job_id), None, annotations_dir)?;
        Ok((session_id.is_some() || !history.turns.is_empty()).then_some(history))
    }

    /// 按 session_id 直取完整生成时间线（会话面板历史恢复用，全局不过滤项目）。
    /// 重建逻辑与 [`Database::generation_history`] 同源（helper 复用）。
    pub fn generation_history_by_session(
        &self,
        session_id: &str,
        annotations_dir: Option<&Path>,
    ) -> AppResult<GenerationHistory> {
        let conn = self.conn.lock().unwrap();
        Self::history_for_session(&conn, Some(session_id), None, None, annotations_dir)
    }

    /// 从 generation_meta 重建某 session 的各轮 prompt + 产出图（「回看生成对话」与
    /// 会话面板历史恢复共用）：按 created_at ASC, id ASC 排序，相邻相同 prompt 合并为
    /// 同一轮（一次 codex_create_image 产多张图 → 多行同 prompt、时序相邻）。
    /// `first_references` 取首版 generation_meta 的参考图，供前端「新会话重新生成」复用。
    fn history_for_session(
        conn: &Connection,
        session_id: Option<&str>,
        job_id: Option<&str>,
        project_id: Option<&str>,
        annotations_dir: Option<&Path>,
    ) -> AppResult<GenerationHistory> {
        let mut stmt = conn.prepare(
            "SELECT json_extract(an.payload, '$.prompt'), json_extract(an.payload, '$.prompt_raw'), a.store_path, an.payload, an.created_at \
             FROM analyses an JOIN assets a ON a.id = an.asset_id \
             WHERE an.kind = 'generation_meta' \
               AND json_extract(an.payload, '$.session_id') = ?1 \
               AND (?2 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
                 WHERE pa.asset_id = a.id AND pa.project_id IS ?2)) \
             ORDER BY an.created_at ASC, an.id ASC",
        )?;
        let mut turns: Vec<GenerationHistoryTurn> = Vec::new();
        let mut turn_times = Vec::new();
        let mut first_references: Vec<String> = Vec::new();
        let mut first_dimension_sources: Vec<String> = Vec::new();
        let mut first_provider: Option<String> = None;
        let mut first_visual_profile = None;
        let mut refs_done = false;
        let rows = stmt.query_map(rusqlite::params![session_id, project_id], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?, // prompt
                r.get::<_, Option<String>>(1)?, // prompt_raw
                r.get::<_, Option<String>>(2)?, // store_path
                r.get::<_, String>(3)?,         // payload
                r.get::<_, i64>(4)?,            // created_at (seconds)
            ))
        })?;
        for row in rows {
            let (prompt, prompt_raw, store_path, payload, created_at) = row?;
            let payload_value = serde_json::from_str::<serde_json::Value>(&payload).ok();
            // 首版 generation_meta 的参考图 / 借用维度源图与 provider（供「新会话重新生成」
            // 复用、复用回绑车牌、续轮坞初值）。
            if !refs_done {
                refs_done = true;
                if let Some(v) = payload_value.as_ref() {
                    if let Some(arr) = v.get("references").and_then(|x| x.as_array()) {
                        first_references = arr
                            .iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect();
                    }
                    if let Some(arr) = v.get("dimension_sources").and_then(|x| x.as_array()) {
                        first_dimension_sources = arr
                            .iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect();
                    }
                    if let Some(p) = v.get("provider").and_then(|x| x.as_str()) {
                        first_provider = Some(p.to_string());
                    }
                    first_visual_profile = v
                        .get("visual_profile_capsule")
                        .cloned()
                        .and_then(|value| serde_json::from_value(value).ok());
                }
            }
            let (Some(prompt), Some(path)) = (prompt, store_path) else {
                continue;
            };
            let row_applied_prompt = payload_value
                .as_ref()
                .and_then(|v| v.get("applied_prompt"))
                .and_then(|x| x.as_str())
                .map(String::from);
            let row_turn_key = payload_value
                .as_ref()
                .and_then(|v| v.get("turn_key"))
                .and_then(|x| x.as_str())
                .map(String::from);
            let row_submit_id = payload_value.as_ref().and_then(|v| v.get("submit_id"))
                .and_then(|v| v.as_str()).map(String::from);
            // 本轮实际下发的参考图（同轮多行的 payload 相同；相邻同 prompt 跨轮合并时保留首行）。
            let row_refs: Vec<String> = payload_value
                .as_ref()
                .and_then(|v| {
                    v.get("references").and_then(|x| x.as_array()).map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                })
                .unwrap_or_default();
            // 相邻同 prompt = 同一轮多图，合并；否则开新轮（首轮的 prompt_raw 随新轮记一次）。
            if turns
                .last()
                .is_some_and(|turn| match (&turn.turn_key, &row_turn_key) {
                    (Some(left), Some(right)) => left == right,
                    (None, None) => {
                        turn.prompt == prompt && turn.applied_prompt == row_applied_prompt
                            && turn.submit_id == row_submit_id
                    }
                    _ => false,
                })
            {
                turns.last_mut().unwrap().images.push(path);
            } else {
                turns.push(GenerationHistoryTurn {
                    error: None,
                    submit_id: row_submit_id,
                    project_id: payload_value.as_ref().and_then(|v| v.get("project_id")).and_then(|v| v.as_str()).map(String::from),
                    provider: payload_value.as_ref().and_then(|v| v.get("provider")).and_then(|v| v.as_str()).map(String::from),
                    reference_node_ids: payload_value.as_ref().and_then(|v| v.get("reference_node_ids")).cloned().and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default(),
                    prompt,
                    media: payload_value.as_ref().and_then(|v| v.get("media")).and_then(|v| v.as_str()).unwrap_or("image").into(),
                    video_options: payload_value.as_ref().and_then(|v| v.get("video_options")).filter(|v| !v.is_null()).cloned(),
                    ratio: payload_value.as_ref().and_then(|v| v.get("ratio")).and_then(|v| v.as_str()).map(String::from),
                    turn_key: row_turn_key,
                    applied_prompt: row_applied_prompt,
                    prompt_raw,
                    images: vec![path],
                    references: row_refs,
                    references_resolved: None,
                    ref_assets: Vec::new(),
                });
                turn_times.push((created_at.saturating_mul(1000), 0));
            }
        }
        Self::merge_failed_generation_attempts(conn, session_id, job_id, project_id, &mut turns, &mut turn_times)?;
        // 首版参考图：按 store_path 反查完整 asset（复用还原参考图用；图已删则该项缺失、被跳过）。
        // 反查未命中的路径若位于标注缓存目录，从临时文件 + sidecar 合成「不入库」标注图，
        // 复用提示词时参考图与「标注」维度都不丢。按 first_references 原顺序输出。
        let references = if first_references.is_empty() {
            Vec::new()
        } else {
            let by_path = Self::lookup_ref_assets_by_path(
                conn,
                &first_references,
                project_id,
                annotations_dir,
            )?;
            let mut seen = std::collections::HashSet::new();
            first_references
                .iter()
                .filter(|p| seen.insert((*p).clone()))
                .filter_map(|p| by_path.get(p).cloned())
                .collect()
        };
        // 各轮参考图反查（每轮 chip 气泡 / 附件缩略图，与首轮展示对齐）：全部轮的 references
        // 一次反查（同首版同一来源），同图跨轮复用。
        let mut all_ref_paths: Vec<String> = turns
            .iter()
            .flat_map(|t| t.references.iter().cloned())
            .collect();
        all_ref_paths.sort();
        all_ref_paths.dedup();
        if !all_ref_paths.is_empty() {
            let by_path =
                Self::lookup_ref_assets_by_path(conn, &all_ref_paths, project_id, annotations_dir)?;
            for t in turns.iter_mut() {
                if t.references.is_empty() {
                    continue;
                }
                t.ref_assets = t
                    .references
                    .iter()
                    .filter_map(|p| by_path.get(p).cloned())
                    .collect();
            }
        }
        // 借用维度源图（图 chip 被删、只借维度的资产）按 id 反查完整 PromptedAsset：id 已知
        // （来自用户自己的稿子），不过滤 project；未命中（资产已删 / 标注临时文件）跳过，
        // 前端退化为 prompt_raw 内联正文回绑。
        let dimension_assets = {
            let mut seen = std::collections::HashSet::new();
            first_dimension_sources
                .iter()
                .filter(|id| seen.insert((*id).clone()))
                .filter_map(|id| Self::prompted_asset_by_id(conn, id).ok().flatten())
                .collect()
        };
        Ok(GenerationHistory {
            session_id: session_id.map(String::from),
            media: turns.first().map(|turn| turn.media.clone()).unwrap_or_else(|| "image".into()),
            video_options: turns.first().and_then(|turn| turn.video_options.clone()),
            ratio: turns.first().and_then(|turn| turn.ratio.clone()),
            turns,
            references,
            dimension_assets,
            provider: first_provider,
            visual_profile: first_visual_profile,
        })
    }

    /// Failure has no generation_meta asset. Restore only explicitly failed
    /// diagnostics, never infer failure from an interrupted/unknown request.
    fn merge_failed_generation_attempts(
        conn: &Connection,
        session_id: Option<&str>,
        job_id: Option<&str>,
        project_id: Option<&str>,
        turns: &mut Vec<GenerationHistoryTurn>,
        times: &mut Vec<(i64, i64)>,
    ) -> AppResult<()> {
        let mut stmt = conn.prepare(
            "SELECT d.turn_key,d.request_json,d.resolved_references_json,d.status,d.error,d.created_at,d.rowid,d.phase \
             FROM generation_diagnostics d WHERE d.turn_key IS NOT NULL AND \
               (d.job_id=?1 OR (?2 IS NOT NULL AND (json_extract(d.request_json,'$.sessionId')=?2 OR d.job_id IN (\
                 SELECT json_extract(an.payload,'$.job_id') FROM analyses an WHERE an.kind='generation_meta' \
                 AND json_extract(an.payload,'$.session_id')=?2)))) \
               AND (?3 IS NULL OR json_extract(d.request_json,'$.projectId')=?3) \
             ORDER BY d.created_at,d.rowid",
        )?;
        let rows = stmt.query_map(rusqlite::params![job_id, session_id, project_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?, row.get::<_, Option<String>>(4)?, row.get::<_, i64>(5)?, row.get::<_, i64>(6)?, row.get::<_, String>(7)?))
        })?;
        let mut seen = std::collections::HashSet::new();
        for row in rows {
            let (turn_key, request, resolved_refs, status, error, created, ordinal, phase) = row?;
            if turn_key.trim().is_empty() { continue; }
            if let Some(index) = turns.iter().position(|turn| turn.turn_key.as_deref() == Some(&turn_key)) {
                if seen.insert(turn_key) { times[index] = (created, ordinal); }
                continue;
            }
            if status != "failed" { continue; }
            let Ok(request) = serde_json::from_str::<serde_json::Value>(&request) else { continue; };
            let Some(prompt) = request["prompt"].as_str() else { continue; };
            let resolved = resolved_refs.as_deref().and_then(|value| serde_json::from_str::<serde_json::Value>(value).ok());
            let references_resolved = request["exactReferences"].as_bool() == Some(true)
                || request["sessionId"].as_str().is_none_or(|session| session.trim().is_empty())
                || (resolved.as_ref().is_some_and(|value| value.is_array())
                    && matches!(phase.as_str(), "preflight" | "entitlement" | "task_setup" | "provider" | "ingestion"));
            let references: Vec<String> = resolved.as_ref().and_then(|value| value.as_array()).map(|items| {
                items.iter().filter_map(|item| item["path"].as_str().map(String::from)).collect()
            }).unwrap_or_else(|| request["referenceImages"].as_array().into_iter().flatten()
                .filter_map(|item| item.as_str().map(String::from)).collect());
            let reference_node_ids = request["referenceNodeIds"].as_array().filter(|ids| !ids.is_empty()).map(|ids| {
                references.iter().map(|path| request["referenceImages"].as_array()
                    .and_then(|paths| paths.iter().position(|value| value.as_str() == Some(path)))
                    .and_then(|index| ids.get(index)).and_then(|id| id.as_str()).map(String::from)).collect()
            }).unwrap_or_default();
            turns.push(GenerationHistoryTurn {
                error: Some(error.unwrap_or_else(|| "生成失败".into())),
                submit_id: None,
                project_id: request["projectId"].as_str().map(String::from),
                provider: request["provider"].as_str().map(String::from),
                reference_node_ids,
                prompt: prompt.into(),
                media: request["media"].as_str().unwrap_or("image").into(),
                video_options: request.get("videoOptions").filter(|value| !value.is_null()).cloned(),
                ratio: request["ratio"].as_str().map(String::from),
                turn_key: Some(turn_key.clone()),
                applied_prompt: None,
                prompt_raw: request["promptRaw"].as_str().map(String::from),
                images: Vec::new(), references, references_resolved: Some(references_resolved), ref_assets: Vec::new(),
            });
            seen.insert(turn_key);
            times.push((created, ordinal));
        }
        let mut ordered = times.drain(..).zip(turns.drain(..)).collect::<Vec<_>>();
        ordered.sort_by_key(|(time, _)| *time);
        for (time, turn) in ordered { times.push(time); turns.push(turn); }
        Ok(())
    }

    /// 按 store_path 反查完整 asset → PromptedAsset 映射（generation_meta 参考图共用）：
    /// 项目 scope 过滤不可见资产；未命中且位于标注缓存目录（<库根>/annotations/）时从
    /// 临时文件 + sidecar 合成「不入库」标注图。
    pub(crate) fn generation_reference_assets(&self, paths: &[String], annotations_dir: Option<&Path>) -> AppResult<Vec<PromptedAsset>> {
        let conn = self.conn.lock().unwrap();
        let by_path = Self::lookup_ref_assets_by_path(&conn, paths, None, annotations_dir)?;
        Ok(paths.iter().filter_map(|path| by_path.get(path).cloned()).collect())
    }

    fn lookup_ref_assets_by_path(
        conn: &Connection,
        paths: &[String],
        project_id: Option<&str>,
        annotations_dir: Option<&Path>,
    ) -> AppResult<HashMap<String, PromptedAsset>> {
        let mut out: HashMap<String, PromptedAsset> = HashMap::new();
        if paths.is_empty() {
            return Ok(out);
        }
        let placeholders = (1..=paths.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!("SELECT {ASSET_COLS} FROM assets WHERE store_path IN ({placeholders})");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(paths.iter()), |r| {
            asset_from_row(r)
        })?;
        for r in rows {
            let asset = r?;
            if let Some(project_id) = project_id {
                let visible: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM project_assets \
                     WHERE project_id = ?1 AND asset_id = ?2)",
                    rusqlite::params![project_id, &asset.id],
                    |row| row.get(0),
                )?;
                if !visible {
                    continue;
                }
            }
            if let Some(p) = &asset.store_path {
                out.insert(p.clone(), PromptedAsset::from(asset));
            }
        }
        if let Some(dir) = annotations_dir {
            for path in paths {
                if !out.contains_key(path) {
                    if let Some(synth) = synth_annotation_asset(dir, path) {
                        out.insert(path.clone(), synth);
                    }
                }
            }
        }
        Ok(out)
    }

    /// 取某会话「最后一个有图轮」的产出图（截前 10 张，服务端参考图上限）——即梦/Cloud 续轮
    /// 的服务端权威回退：前端 job.turns 是易失内存（重启恢复/回看重建可能缺历史轮），续轮未显式
    /// 携带参考图时从这里取上一轮产出图，避免即梦 text2image 丢上一轮图。
    /// 历史 images 字段也保存视频路径；最新产出轮是视频时返回空，不回退到更早图片。
    pub fn last_generated_images_for_session(&self, session_id: &str) -> Vec<String> {
        let Ok(conn) = self.conn.lock() else {
            return Vec::new();
        };
        Self::history_for_session(&conn, Some(session_id), None, None, None)
            .map(|h| {
                h.turns
                    .into_iter()
                    .rev()
                    .find(|t| !t.images.is_empty())
                    .filter(|t| t.media != "video")
                    .map(|t| t.images.into_iter()
                        // Older metadata may omit media; never auto-attach video files.
                        .filter(|p| !Path::new(p).extension().and_then(|e| e.to_str())
                            .is_some_and(crate::media::probe::is_video))
                        .take(10).collect())
                    .unwrap_or_default()
            })
            .unwrap_or_default()
    }

    /// 会话某端（首/末）generation_meta 轮的 provider。首端判断会话「原生引擎」（codex thread
    /// 是否可 resume——非 codex 原生的会话切 codex 不能拿 submit_id 去 resume）；末端判断上一
    /// 轮产出引擎（codex resume 后看不到其他引擎的轮，需显式附最新产出图交接）。无 meta 返回 None。
    pub fn session_generation_provider(&self, session_id: &str, last: bool) -> Option<String> {
        let conn = self.conn.lock().ok()?;
        let order = if last { "DESC" } else { "ASC" };
        let sql = format!(
            "SELECT json_extract(payload, '$.provider') FROM analyses \
             WHERE kind = 'generation_meta' \
               AND json_extract(payload, '$.session_id') = ?1 \
             ORDER BY created_at {order}, id {order} LIMIT 1"
        );
        conn.query_row(&sql, rusqlite::params![session_id], |r| {
            r.get::<_, Option<String>>(0)
        })
        .ok()
        .flatten()
    }

    /// 会话最近一次记录的 codex thread 句柄（最新一条 codex_thread 非空的 meta）——非 codex
    /// 原生会话（即梦/Cloud 会话）切 codex 后，连续 codex 轮共享 thread 的续接依据；首轮
    /// （还没有任何 codex 轮）返回 None → 开新 thread，完成时由 finalize 落句柄。
    pub fn session_codex_thread(&self, session_id: &str) -> Option<String> {
        let conn = self.conn.lock().ok()?;
        conn.query_row(
            "SELECT json_extract(payload, '$.codex_thread') FROM analyses \
             WHERE kind = 'generation_meta' \
               AND json_extract(payload, '$.session_id') = ?1 \
               AND json_extract(payload, '$.codex_thread') IS NOT NULL \
             ORDER BY created_at DESC, id DESC LIMIT 1",
            rusqlite::params![session_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten()
    }

    /// 创作板用：有 caption（反推）或 annotation（图片标注）的资产 + 最新 caption 正文与维度。
    /// 缩略图槽的 prompt 内容来自 caption / dimensions；标注图（无 caption）只带「标注」维度。
    pub fn list_prompted_assets(&self, project_id: Option<&str>) -> AppResult<Vec<PromptedAsset>> {
        let conn = self.conn.lock().unwrap();
        // 无 JOIN → ASSET_COLS 不需表前缀；caption 取最新 analyses(kind=caption) 的 $.text。
        // caption_payload 用于反序列化结构化 dimensions；旧 payload 只有 text 时也兼容。
        // EXISTS 含 annotation：标注入库跳过 auto-analyze（无 caption），靠 annotation 行进此列表。
        let sql = format!(
            "SELECT {ASSET_COLS}, (\
               SELECT json_extract(payload, '$.text') FROM analyses \
               WHERE asset_id = assets.id AND kind = 'caption' \
               ORDER BY created_at DESC LIMIT 1\
             ) AS caption, (\
               SELECT payload FROM analyses \
               WHERE asset_id = assets.id AND kind = 'caption' \
               ORDER BY created_at DESC LIMIT 1\
             ) AS caption_payload \
             FROM assets \
             WHERE EXISTS (SELECT 1 FROM analyses \
               WHERE asset_id = assets.id AND kind IN ('caption', 'annotation')) \
             AND (?1 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
               WHERE pa.asset_id = assets.id AND pa.project_id IS ?1)) \
             ORDER BY created_at DESC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params![project_id], |r| {
            let (sections, dimensions, parse_status) =
                parse_caption_payload(r.get::<_, Option<String>>("caption_payload")?);
            Ok(PromptedAsset {
                asset: asset_from_row(r)?,
                caption: r.get::<_, Option<String>>("caption")?,
                sections,
                dimensions,
                parse_status,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        // 「标注」维度：每资产取最新一条 annotation（insert_analysis 的 created_at 为秒级，
        // 同秒多行时按 rowid 决胜——后插入者覆盖，与「最新一条」语义一致），
        // 由 payload.shapes[].token（火山 <bbox>/<point> 坐标标记）合成维度追加在
        // caption sections 之后——用户在创作板选「标注」即把坐标注入 prompt。
        let mut annotations: HashMap<String, (String, String)> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT asset_id, id, payload FROM analyses \
                 WHERE kind = 'annotation' ORDER BY created_at ASC, rowid ASC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            for r in rows {
                let (asset_id, id, payload) = r?;
                annotations.insert(asset_id, (id, payload));
            }
        }
        for p in &mut out {
            let Some((id, payload)) = annotations.get(&p.asset.id) else {
                continue;
            };
            if let Some(section) = annotation_section(payload, format!("anno:{id}")) {
                match p.sections.as_mut() {
                    // 反推 sections 已含同名维度时不重复追加。
                    Some(sections) if sections.iter().any(|s| s.title == section.title) => {}
                    Some(sections) => sections.push(section),
                    None => p.sections = Some(vec![section]),
                }
            }
        }
        Ok(out)
    }

    /// 按 id 取单个 PromptedAsset（创作板编辑器挑图补拉用）：caption / sections /「标注」
    /// 维度合成与 `list_prompted_assets` 同源（不 collapse、不过滤 project——id 已由前端
    /// 持有，补拉只为拿到完整字段）。背景：瀑布流列表经 collapse_generation_groups 折叠，
    /// 同会话过程图不在前端已加载资产集合里，轮播 / 右键「插入创作板」点到它们时编辑器
    /// 查表 miss——不补拉会插出 IMG 占位 chip 且发送时不带该图。资产不存在返回 None。
    pub fn get_prompted_asset(&self, asset_id: &str) -> AppResult<Option<PromptedAsset>> {
        let conn = self.conn.lock().unwrap();
        Self::prompted_asset_by_id(&conn, asset_id)
    }

    /// [`Database::get_prompted_asset`] 的连接级实现：generation_history 的 dimension_sources
    /// 反查共用（已持有 conn 锁，不能再走 &self 方法）。
    fn prompted_asset_by_id(conn: &Connection, asset_id: &str) -> AppResult<Option<PromptedAsset>> {
        let sql = format!(
            "SELECT {ASSET_COLS}, (\
               SELECT json_extract(payload, '$.text') FROM analyses \
               WHERE asset_id = assets.id AND kind = 'caption' \
               ORDER BY created_at DESC LIMIT 1\
             ) AS caption, (\
               SELECT payload FROM analyses \
               WHERE asset_id = assets.id AND kind = 'caption' \
               ORDER BY created_at DESC LIMIT 1\
             ) AS caption_payload \
             FROM assets WHERE id = ?1"
        );
        let Some(mut p) = conn
            .query_row(&sql, rusqlite::params![asset_id], |r| {
                let (sections, dimensions, parse_status) =
                    parse_caption_payload(r.get::<_, Option<String>>("caption_payload")?);
                Ok(PromptedAsset {
                    asset: asset_from_row(r)?,
                    caption: r.get::<_, Option<String>>("caption")?,
                    sections,
                    dimensions,
                    parse_status,
                })
            })
            .optional()?
        else {
            return Ok(None);
        };
        // 「标注」维度：最新一条 annotation（list_prompted_assets 的单资产等价实现）。
        let annotation = conn
            .query_row(
                "SELECT id, payload FROM analyses WHERE asset_id = ?1 AND kind = 'annotation' \
                 ORDER BY created_at DESC, rowid DESC LIMIT 1",
                rusqlite::params![asset_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .ok()
            .and_then(|(id, payload)| annotation_section(&payload, format!("anno:{id}")));
        if let Some(section) = annotation {
            match p.sections.as_mut() {
                Some(sections) if sections.iter().any(|s| s.title == section.title) => {}
                Some(sections) => sections.push(section),
                None => p.sections = Some(vec![section]),
            }
        }
        Ok(Some(p))
    }

    /// 有 caption（反推数据）的资产 id 集合（轻量，供瀑布流标 🏷️，不拉 caption 正文）。
    /// project 过滤与 list_prompted_assets 一致（生成组未 collapse，仅用于 id 存在性判断）。
    pub fn list_captioned_asset_ids(&self, project_id: Option<&str>) -> AppResult<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT assets.id FROM assets \
             WHERE EXISTS (SELECT 1 FROM analyses WHERE asset_id = assets.id AND kind = 'caption') \
             AND (?1 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
               WHERE pa.asset_id = assets.id AND pa.project_id IS ?1))",
        )?;
        let rows = stmt.query_map(rusqlite::params![project_id], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn delete_analysis(&self, id: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM analyses WHERE id = ?1", rusqlite::params![id])?;
        Ok(())
    }

    /// 按 id 取单条分析结果（编辑反推维度前校验 kind 用）。
    pub fn get_analysis(&self, id: &str) -> AppResult<Option<Analysis>> {
        let conn = self.conn.lock().unwrap();
        let out = conn
            .query_row(
                "SELECT id, asset_id, kind, payload, provider, created_at FROM analyses WHERE id = ?1",
                rusqlite::params![id],
                |r| {
                    Ok(Analysis {
                        id: r.get(0)?,
                        asset_id: r.get(1)?,
                        kind: r.get(2)?,
                        payload: r.get(3)?,
                        provider: r.get(4)?,
                        created_at: r.get(5)?,
                    })
                },
            )
            .optional()?;
        Ok(out)
    }

    /// 编辑反推维度后写回 payload（维度正文 / 重算的 text 与 dimensions）。
    pub fn update_analysis_payload(&self, id: &str, payload: &str) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE analyses SET payload = ?2 WHERE id = ?1",
            rusqlite::params![id, payload],
        )?;
        Ok(())
    }

    // ============ 标签 / 自动归类（P2）============
    // tags 表（0001_init.sql）早就在；source 列由 0005 加（auto=codex / manual=用户）。
    // 不碰 FTS：tag 检索走 list_assets_smart 的 tag: JOIN（0002 触发器不维护 tags 列）。

    /// 幂等取/建 tag。name UNIQUE 兜底；source 区分 auto(codex) / manual(用户)。
    pub fn get_or_create_tag(&self, name: &str, source: &str) -> AppResult<String> {
        let conn = self.conn.lock().unwrap();
        if let Some(id) = conn
            .query_row(
                "SELECT id FROM tags WHERE name = ?1",
                rusqlite::params![name],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            return Ok(id);
        }
        let id = Ulid::new().to_string();
        conn.execute(
            "INSERT OR IGNORE INTO tags (id, name, source) VALUES (?1, ?2, ?3)",
            rusqlite::params![id, name, source],
        )?;
        Ok(id)
    }

    /// 全量替换某资产在指定 source 下的 tag 关联（删该 source 旧关联 + 插新）。
    /// auto 与 manual 互不干扰（按 source 隔离）。
    pub fn set_asset_tags(
        &self,
        asset_id: &str,
        tag_ids: &[String],
        source: &str,
    ) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "DELETE FROM asset_tags WHERE asset_id = ?1 \
             AND tag_id IN (SELECT id FROM tags WHERE source = ?2) \
             AND NOT (tag_id IN (SELECT id FROM tags WHERE name = '#ai生成') \
               AND EXISTS (SELECT 1 FROM analyses WHERE asset_id = ?1 AND kind = 'replication_source'))",
            rusqlite::params![asset_id, source],
        )?;
        for tid in tag_ids {
            tx.execute(
                "INSERT OR IGNORE INTO asset_tags (asset_id, tag_id) VALUES (?1, ?2)",
                rusqlite::params![asset_id, tid],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// 某资产的全部 tag：按 source 再 name 排序（详情页区分 auto/manual）。
    pub fn list_asset_tags(&self, asset_id: &str) -> AppResult<Vec<AssetTag>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT t.name, t.source, at.origin FROM tags t \
             JOIN asset_tags at ON at.tag_id = t.id WHERE at.asset_id = ?1 \
             ORDER BY t.source, t.name",
        )?;
        let rows = stmt.query_map(rusqlite::params![asset_id], |r| {
            Ok(AssetTag {
                name: r.get::<_, String>(0)?,
                source: r.get::<_, String>(1)?,
                origin: r.get::<_, String>(2)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 该资产是否已有 auto tag（防顶手改：自动归类仅对无 auto tag 的图跑）。
    pub fn has_auto_tag(&self, asset_id: &str) -> AppResult<bool> {
        let conn = self.conn.lock().unwrap();
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM asset_tags at JOIN tags t ON t.id = at.tag_id \
             WHERE at.asset_id = ?1 AND t.source = 'auto')",
            rusqlite::params![asset_id],
            |r| r.get(0),
        )?;
        Ok(exists)
    }

    /// 侧栏聚合：某 source 的 tag + 每个的资产计数（count>0），不受 list_assets 的 500 限制。
    pub fn list_tags_with_count(
        &self,
        source: &str,
        project_id: Option<&str>,
    ) -> AppResult<Vec<TagCount>> {
        let conn = self.conn.lock().unwrap();
        let membership = library_membership_sql("assets.id", Some("?2"));
        let mut stmt = conn.prepare(&format!(
            "SELECT t.id, t.name, COUNT(at.asset_id) AS cnt FROM tags t \
             LEFT JOIN asset_tags at ON at.tag_id = t.id AND at.asset_id IN (SELECT id FROM assets WHERE library_hidden=0 AND {membership}) \
             WHERE (?1 = 'all' OR t.source = ?1) AND (?2 IS NULL OR EXISTS(\
               SELECT 1 FROM project_assets pa \
               WHERE pa.asset_id = at.asset_id AND pa.project_id IS ?2\
             )) \
             GROUP BY t.id HAVING cnt > 0 OR ?1 = 'all' ORDER BY cnt DESC, t.name",
        ))?;
        let rows = stmt.query_map(rusqlite::params![source, project_id], |r| {
            Ok(TagCount {
                id: r.get::<_, String>(0)?,
                name: r.get::<_, String>(1)?,
                count: r.get::<_, i64>(2)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 取某资产最新 caption 的正文 $.text（批量重归类喂给 codex 用）；无则 None。
    pub fn latest_caption_text(&self, asset_id: &str) -> AppResult<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let text: Option<String> = conn
            .query_row(
                "SELECT json_extract(payload, '$.text') FROM analyses \
                 WHERE asset_id = ?1 AND kind = 'caption' ORDER BY created_at DESC LIMIT 1",
                rusqlite::params![asset_id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten();
        Ok(text)
    }

    /// 取某资产最新 generation_meta 的 $.prompt（铺开发 provider 用的完整 prompt，含
    /// 【维度】：正文 与 @图 的【维度】引用）；cloud 纯文本命名喂维度数据用；无则 None。
    pub fn latest_generation_prompt(&self, asset_id: &str) -> AppResult<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let text: Option<String> = conn
            .query_row(
                "SELECT json_extract(payload, '$.prompt') FROM analyses \
                 WHERE asset_id = ?1 AND kind = 'generation_meta' ORDER BY created_at DESC LIMIT 1",
                rusqlite::params![asset_id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten();
        Ok(text)
    }

    // ============ 颜色量化桶（P3）============
    // asset_colors(asset_id, bucket) 多对多；与 asset_tags 对称。不进 FTS（结构化查询）。

    /// 全量替换某资产的颜色桶（事务 DELETE + INSERT OR IGNORE，幂等）。
    pub fn set_asset_colors(&self, asset_id: &str, buckets: &[&str]) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "DELETE FROM asset_colors WHERE asset_id = ?1",
            rusqlite::params![asset_id],
        )?;
        for b in buckets {
            tx.execute(
                "INSERT OR IGNORE INTO asset_colors (asset_id, bucket) VALUES (?1, ?2)",
                rusqlite::params![asset_id, b],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// 按颜色桶筛选资产，带 folder 上下文（folder + color 叠加）。folder_id=None 表示全库。
    pub fn list_assets_by_color(
        &self,
        folder_id: Option<&str>,
        project_id: Option<&str>,
        bucket: &str,
        limit: i64,
        offset: i64,
    ) -> AppResult<Vec<Asset>> {
        self.list_assets_by_color_ex(folder_id, project_id, bucket, false, limit, offset)
    }

    /// 同 [list_assets_by_color]；hide_in_projects = true 时排除已加入任一项目的素材。
    pub fn list_assets_by_color_ex(
        &self,
        folder_id: Option<&str>,
        project_id: Option<&str>,
        bucket: &str,
        hide_in_projects: bool,
        limit: i64,
        offset: i64,
    ) -> AppResult<Vec<Asset>> {
        let conn = self.conn.lock().unwrap();
        let membership = library_membership_sql("assets.id", Some("?4"));
        let sql = format!(
            "SELECT {ASSET_COLS} FROM assets \
             WHERE library_hidden=0 AND {membership} AND (?3 IS NULL OR folder_id IS ?3) \
             AND (?4 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
               WHERE pa.asset_id = assets.id AND pa.project_id IS ?4)) \
             AND id IN (SELECT asset_id FROM asset_colors WHERE bucket = ?5) \
             AND (?6 = 0 OR ?4 IS NOT NULL OR NOT EXISTS(SELECT 1 FROM project_assets pa \
               WHERE pa.asset_id = assets.id)) \
             ORDER BY created_at DESC LIMIT ?1 OFFSET ?2"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            rusqlite::params![
                limit,
                offset,
                folder_id,
                project_id,
                bucket,
                hide_in_projects
            ],
            asset_from_row,
        )?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 全库色板：每个桶 + 资产数（count>0），hex 从 color::BUCKETS 注入。不受 500 限制。
    pub fn palette_overview(&self, project_id: Option<&str>) -> AppResult<Vec<ColorBucket>> {
        let conn = self.conn.lock().unwrap();
        let membership = library_membership_sql("a.id", Some("?1"));
        let mut stmt = conn.prepare(&format!(
            "SELECT ac.bucket, COUNT(*) AS cnt FROM asset_colors ac JOIN assets a ON a.id=ac.asset_id AND a.library_hidden=0 AND {membership} \
             WHERE (?1 IS NULL OR EXISTS(SELECT 1 FROM project_assets pa \
               WHERE pa.asset_id = ac.asset_id AND pa.project_id IS ?1)) \
             GROUP BY ac.bucket HAVING cnt > 0 ORDER BY cnt DESC LIMIT 12",
        ))?;
        let rows = stmt.query_map(rusqlite::params![project_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })?;
        let mut out = Vec::new();
        for r in rows {
            let (key, count) = r?;
            let hex = crate::media::color::BUCKETS
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, h)| h.to_string())
                .unwrap_or_else(|| "#888888".to_string());
            out.push(ColorBucket { key, count, hex });
        }
        Ok(out)
    }

    /// 列出所有有 colors 的 (id, colors_json)，供重建色板（P3 recompute_colors）。
    pub fn list_colors_for_recompute(&self) -> AppResult<Vec<(String, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id, colors FROM assets WHERE colors IS NOT NULL")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ulid::Ulid;

    /// 手改名保护：手动改名（rename_asset_files 的 DB 写回）置 name_manual=1，
    /// 此后 autoname 条件写 update_asset_name_if_auto 不再覆盖。
    #[test]
    fn manual_name_guard_blocks_auto_rename() {
        let db = db();
        let id = put_asset(&db, "ig_hash");
        // 未手改：autoname 可写。
        assert!(db.update_asset_name_if_auto(&id, "自动名").unwrap());
        assert_eq!(db.get_asset(&id).unwrap().unwrap().name, "自动名");
        assert!(!db.name_is_manual(&id).unwrap());
        // 手动改名的 DB 写回（update_asset_paths 为私有，同模块测试直接驱动）。
        db.update_asset_paths(&id, "我的名字", &format!("/tmp/{id}.png"), None)
            .unwrap();
        assert!(db.name_is_manual(&id).unwrap());
        assert_eq!(db.get_asset(&id).unwrap().unwrap().name, "我的名字");
        // 手改后：autoname 条件写不生效，名字保持手改值。
        assert!(!db.update_asset_name_if_auto(&id, "又一个自动名").unwrap());
        assert_eq!(db.get_asset(&id).unwrap().unwrap().name, "我的名字");
    }

    fn db() -> Database {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db
    }

    #[test]
    fn search_current_visible_video_shot_results() {
        use crate::core::catalog_browser::CatalogFilter;
        let db = db();
        db.conn.lock().unwrap().execute_batch(r#"
            INSERT INTO assets(id,name,ext,store_path,size,file_mtime,created_at)
                VALUES ('video','sample','mp4','/test.mp4',42,123,1);
            INSERT INTO analyses(id,asset_id,kind,payload,created_at) VALUES ('plan','video','video_shots',
                '{"current":true,"sourceHash":"hash","registration":{"assetSize":42,"assetModified":123,"indexedHash":null}}',1);
            INSERT INTO video_shot_results(plan_id,interval_id,texts,facts,visible) VALUES
                ('plan','0-5000','["窗边挥手","",""]','{"scene":"候车室"}',1),
                ('plan','0-3000','["旧切点","",""]','{"scene":"旧站台"}',0);
        "#).unwrap();
        let check = |query: &str, expected: &[&str]| {
            let assets = db.search_assets(query, None, 10).unwrap();
            assert_eq!(assets.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), expected);
            let filter = CatalogFilter {
                kind: "all".into(), media: "all".into(), query: Some(query.into()), ..Default::default()
            };
            assert_eq!(db.catalog_ids(&filter, 0, 10).unwrap(), expected);
        };
        check("窗边", &["video"]);
        check("候车室", &["video"]);
        check("旧切点", &[]);
        check("旧站台", &[]);
        for update in ["size=43", "size=42,file_mtime=124"] {
            db.conn.lock().unwrap().execute(&format!("UPDATE assets SET {update} WHERE id='video'"), []).unwrap();
            check("窗边", &[]);
            check("候车室", &[]);
        }
    }

    fn put_asset(db: &Database, name: &str) -> String {
        put_asset_at(db, name, 0)
    }

    fn put_asset_at(db: &Database, name: &str, created_at: i64) -> String {
        let id = Ulid::new().to_string();
        db.insert_asset(&Asset {
            id: id.clone(),
            name: name.to_string(),
            ext: Some("png".into()),
            origin_path: None,
            store_path: Some(format!("/tmp/{id}.png")),
            thumb_path: None,
            size: Some(0),
            width: Some(10),
            height: Some(10),
            duration: Some(0.0),
            phash: None,
            colors: None,
            rating: Some(0),
            source: Some("imported".into()),
            source_url: None,
            folder_id: None,
            created_at: Some(created_at),
            file_mtime: Some(0),
            generation_session_id: None,
            reference_count: 0,
            library_hidden: false,
        })
        .unwrap();
        id
    }

    /// 造带真实磁盘文件的 asset（store + 独立 thumb；thumb_follows=true 时 thumb==store，svg 场景）。
    /// 返回 (store, thumb) 路径，测试结束时调用方负责 remove_dir_all 清理目录。
    fn put_asset_with_files(
        db: &Database,
        dir: &std::path::Path,
        id: &str,
        ext: &str,
        thumb_follows: bool,
    ) -> (std::path::PathBuf, std::path::PathBuf) {
        let store = dir.join("images").join(format!("{id}.{ext}"));
        let thumb = if thumb_follows {
            store.clone()
        } else {
            dir.join("thumbnails").join(format!("{id}.jpg"))
        };
        std::fs::create_dir_all(store.parent().unwrap()).unwrap();
        if !thumb_follows {
            std::fs::create_dir_all(thumb.parent().unwrap()).unwrap();
        }
        std::fs::write(&store, b"x").unwrap();
        std::fs::write(&thumb, b"y").unwrap();
        db.insert_asset(&Asset {
            id: id.to_string(),
            name: id.to_string(),
            ext: Some(ext.to_string()),
            origin_path: None,
            store_path: Some(store.to_string_lossy().into_owned()),
            thumb_path: Some(thumb.to_string_lossy().into_owned()),
            size: Some(1),
            width: Some(10),
            height: Some(10),
            duration: Some(0.0),
            phash: None,
            colors: None,
            rating: None,
            source: Some("imported".into()),
            source_url: None,
            folder_id: None,
            created_at: None,
            file_mtime: None,
            generation_session_id: None,
            reference_count: 0,
            library_hidden: false,
        })
        .unwrap();
        (store, thumb)
    }

    #[test]
    fn rename_asset_files_renames_disk_and_db() {
        let db = db();
        let stamp = Ulid::new().to_string();
        let dir = std::env::temp_dir().join(format!("bb-rename-{stamp}"));
        let (store, thumb) = put_asset_with_files(&db, &dir, &stamp, "png", false);

        db.rename_asset_files(&stamp, "夏日·海滩").unwrap();

        let a = db.get_asset(&stamp).unwrap().unwrap();
        assert_eq!(a.name, "夏日·海滩");
        let new_store = a.store_path.unwrap();
        let new_thumb = a.thumb_path.unwrap();
        assert!(new_store.ends_with("夏日·海滩.png"), "got {new_store}");
        assert!(new_thumb.ends_with("夏日·海滩.jpg"), "got {new_thumb}");
        assert!(Path::new(&new_store).exists());
        assert!(Path::new(&new_thumb).exists());
        assert!(!store.exists(), "旧 store 文件应被移走");
        assert!(!thumb.exists(), "旧 thumb 文件应被移走");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rename_asset_files_sanitizes_and_avoids_overwrite() {
        let db = db();
        let stamp = Ulid::new().to_string();
        let dir = std::env::temp_dir().join(format!("bb-rename2-{stamp}"));
        let (_store, _thumb) = put_asset_with_files(&db, &dir, &stamp, "png", false);
        // 同目录先占一个「冲突名.png」，改名命中它时不得覆盖。
        let conflict = dir.join("images").join("冲突名.png");
        std::fs::write(&conflict, b"other").unwrap();

        // 非法字符全净化成 _；目标已被占 → 追加 `_<id 前6>`。
        db.rename_asset_files(&stamp, "冲突名/\\:*?\"<>|").unwrap();

        let a = db.get_asset(&stamp).unwrap().unwrap();
        let new_store = a.store_path.unwrap();
        assert!(new_store.contains("冲突名_"), "got {new_store}");
        let file_name = Path::new(&new_store).file_name().unwrap().to_string_lossy();
        assert!(
            !file_name.chars().any(|c| "\\/:*?\"<>|".contains(c)),
            "非法字符应被净化，got {file_name}"
        );
        assert!(Path::new(&new_store).exists());
        assert!(conflict.exists(), "已有文件不应被覆盖");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rename_asset_files_svg_thumb_follows_store() {
        let db = db();
        let stamp = Ulid::new().to_string();
        let dir = std::env::temp_dir().join(format!("bb-rename3-{stamp}"));
        let (store, _thumb) = put_asset_with_files(&db, &dir, &stamp, "svg", true);

        db.rename_asset_files(&stamp, "矢量图").unwrap();

        let a = db.get_asset(&stamp).unwrap().unwrap();
        assert!(a.store_path.as_deref().unwrap().ends_with("矢量图.svg"));
        assert_eq!(a.thumb_path, a.store_path, "svg 的 thumb 应跟随 store 路径");
        assert!(!store.exists(), "旧 svg 文件应被移走");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_by_name() {
        let db = db();
        let id = put_asset(&db, "cyberpunk-cityscape");
        put_asset(&db, "portrait-001");
        let r = db.search_assets("cyberpunk", None, 10).unwrap();
        assert!(r.iter().any(|a| a.id == id), "应按文件名命中");
        assert_eq!(r.len(), 1);
    }

    #[test]
    fn search_special_chars_no_syntax_error() {
        let db = db();
        let id = put_asset(&db, "it's a \"test\" (copy)");
        // 含 ' " ( ) % 的输入按字面匹配，不报错、不构成通配
        let r = db
            .search_assets("it's a \"test\" (copy)", None, 10)
            .unwrap();
        assert!(r.iter().any(|a| a.id == id), "特殊字符应按字面命中");
        let _ = db.search_assets("'", None, 10).unwrap();
        assert!(db.search_assets("   ", None, 10).unwrap().is_empty());
    }

    #[test]
    fn search_short_query_and_literal_wildcards() {
        let db = db();
        let id = put_asset(&db, "风景参考");
        put_asset(&db, "portrait-001");
        // 「风景」2 字中文短词也应命中文件名
        let r = db.search_assets("风景", None, 10).unwrap();
        assert!(r.iter().any(|a| a.id == id), "短中文词应命中文件名");
        assert_eq!(r.len(), 1);
        // 含 % _ 通配符的输入按字面匹配，不构成通配
        assert!(db.search_assets("%", None, 10).unwrap().is_empty());
    }

    #[test]
    fn search_matches_tags() {
        let db = db();
        let id = put_asset(&db, "portrait-001");
        let tid = db.get_or_create_tag("灵感", "manual").unwrap();
        db.set_asset_tags(&id, &[tid], "manual").unwrap();
        // 搜「灵」：文件名不含，应经标签命中
        let r = db.search_assets("灵", None, 10).unwrap();
        assert!(r.iter().any(|a| a.id == id), "短词应能经标签命中");
        // 多字标签词命中不受影响
        let r = db.search_assets("灵感", None, 10).unwrap();
        assert!(r.iter().any(|a| a.id == id), "标签词应命中");
    }

    #[test]
    fn search_matches_source_url() {
        let db = db();
        let id = put_asset(&db, "01HASHXYZ"); // hash 名本身搜不出内容词
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET source='extension', \
                 source_url='https://dribbble.com/shots/123' WHERE id=?1",
                rusqlite::params![id],
            )
            .unwrap();
        }
        let r = db.search_assets("dribbble", None, 10).unwrap();
        assert!(r.iter().any(|a| a.id == id), "应按来源网址/域名命中");
    }

    #[test]
    fn search_matches_prompt_body() {
        let db = db();
        let id = put_asset(&db, "generated-001");
        db.create_prompt("pm1", None, "一只白猫坐在窗台上，赛博朋克风格", None, None)
            .unwrap();
        db.link_prompt(&id, "pm1", "main").unwrap();
        let r = db.search_assets("赛博朋克", None, 10).unwrap();
        assert!(r.iter().any(|a| a.id == id), "应按 prompt 正文命中");
    }

    #[test]
    fn search_matches_caption_sections() {
        let db = db();
        let id = put_asset(&db, "photo-001");
        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: id.clone(),
            kind: "caption".to_string(),
            payload: serde_json::json!({
                "sections": [
                    { "title": "构图", "body": "竖幅近景，主体居中" },
                    { "title": "反推提示词", "body": "一只发光的白色小羊在草地上奔跑" }
                ]
            })
            .to_string(),
            provider: None,
            created_at: None,
        })
        .unwrap();
        // 0019 扩列：任意 section 正文都可搜（不只「反推提示词」）
        let r = db.search_assets("小羊", None, 10).unwrap();
        assert!(
            r.iter().any(|a| a.id == id),
            "应按反推「反推提示词」维度命中"
        );
        let r = db.search_assets("竖幅", None, 10).unwrap();
        assert!(
            r.iter().any(|a| a.id == id),
            "0019 扩列后构图等其它 section 正文也应可搜"
        );
        // 刻意行为保留：未反推（无 sections）的图搜不到
        let raw = put_asset(&db, "photo-002");
        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: raw.clone(),
            kind: "caption".to_string(),
            payload: serde_json::json!({ "text": "命名\n一张逆光的城市风景照片" }).to_string(),
            provider: None,
            created_at: None,
        })
        .unwrap();
        assert!(
            db.search_assets("逆光", None, 10).unwrap().is_empty(),
            "基础分析（无 sections）不入搜索维度"
        );
    }

    #[test]
    fn bump_asset_reference_counts_dedupes_and_ignores_unknown_paths() {
        let db = db();
        let a = put_asset(&db, "ref-a");
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET store_path = '/lib/a.png' WHERE id = ?1",
                rusqlite::params![a],
            )
            .unwrap();
        }
        // 同一次调用内 a.png 出现两次 → 只 +1；库外/空白路径无副作用。
        db.bump_asset_reference_counts(&[
            "/lib/a.png".into(),
            "/lib/a.png".into(),
            "/tmp/annotation.png".into(),
            "  ".into(),
        ])
        .unwrap();
        db.bump_asset_reference_counts(&["/lib/a.png".into()])
            .unwrap();
        let count: i64 = {
            let conn = db.conn.lock().unwrap();
            conn.query_row(
                "SELECT reference_count FROM assets WHERE id = ?1",
                rusqlite::params![a],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(count, 2);
    }

    #[test]
    fn asset_names_by_store_paths_keeps_order_and_none_for_unknown() {
        let db = db();
        let a = put_asset(&db, "ref-a");
        let b = put_asset(&db, "ref-b");
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET store_path = '/lib/a.png', name = 'wai.png' WHERE id = ?1",
                rusqlite::params![a],
            )
            .unwrap();
            conn.execute(
                "UPDATE assets SET store_path = '/lib/b.jpg', name = '黑骨螺_05.jpg' WHERE id = ?1",
                rusqlite::params![b],
            )
            .unwrap();
        }
        // 与下发顺序一一对应；库外/临时标注文件 → None。
        let names = db
            .asset_names_by_store_paths(&[
                "/lib/b.jpg".into(),
                "/tmp/annotation.png".into(),
                "/lib/a.png".into(),
            ])
            .unwrap();
        assert_eq!(
            names,
            vec![
                Some("黑骨螺_05.jpg".to_string()),
                None,
                Some("wai.png".to_string())
            ]
        );
    }

    #[test]
    fn fts_syncs_prompt_body_and_annotation_columns() {
        let db = db();
        let id = put_asset(&db, "fts-001");
        let caption_id = Ulid::new().to_string();
        db.insert_analysis(&Analysis {
            id: caption_id.clone(),
            asset_id: id.clone(),
            kind: "caption".to_string(),
            payload: serde_json::json!({
                "text": "- **光影**：逆光轮廓光",
                "sections": [ { "title": "光影", "body": "逆光轮廓光" } ]
            })
            .to_string(),
            provider: None,
            created_at: None,
        })
        .unwrap();
        let fts_row = |aid: &str| -> (String, String) {
            let conn = db.conn.lock().unwrap();
            conn.query_row(
                "SELECT prompt_body, annotation FROM library_fts WHERE asset_id = ?1",
                rusqlite::params![aid],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .unwrap()
        };
        let (body, _) = fts_row(&id);
        assert_eq!(
            body, "- **光影**：逆光轮廓光",
            "反推正文应进 prompt_body 列"
        );

        // 标注 token 进 annotation 列
        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: id.clone(),
            kind: "annotation".to_string(),
            payload: serde_json::json!({
                "shapes": [ { "token": "<bbox>100 100 200 200</bbox>" } ]
            })
            .to_string(),
            provider: None,
            created_at: None,
        })
        .unwrap();
        let (body, anno) = fts_row(&id);
        assert_eq!(body, "- **光影**：逆光轮廓光");
        assert_eq!(
            anno, "<bbox>100 100 200 200</bbox>",
            "标注 token 应进 annotation 列"
        );

        // 改名不清空两列（0002 的 fts_au 会清空；0019 重建后保留）
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET name='改过的名字' WHERE id=?1",
                rusqlite::params![id],
            )
            .unwrap();
        }
        let (body, anno) = fts_row(&id);
        assert_eq!(body, "- **光影**：逆光轮廓光", "改名后 prompt_body 应保留");
        assert_eq!(
            anno, "<bbox>100 100 200 200</bbox>",
            "改名后 annotation 应保留"
        );

        // 删除 caption → 该列回空（行仍在，name 完整）
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "DELETE FROM analyses WHERE id = ?1",
                rusqlite::params![caption_id],
            )
            .unwrap();
        }
        let (body, anno) = fts_row(&id);
        assert_eq!(body, "", "删 caption 后 prompt_body 应回空");
        assert_eq!(
            anno, "<bbox>100 100 200 200</bbox>",
            "annotation 不受 caption 删除影响"
        );

        // 坏 JSON 的 caption 行不炸触发器，安全降级为空
        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: id.clone(),
            kind: "caption".to_string(),
            payload: "不是 JSON 的原始文本".to_string(),
            provider: None,
            created_at: None,
        })
        .unwrap();
        let (body, _) = fts_row(&id);
        assert_eq!(body, "", "非法 payload 应安全降级为空串");
    }

    #[test]
    fn search_matches_folder_and_project_name() {
        let db = db();
        // 项目名命中 → 该项目全部素材入选（即使文件名与搜索词无关）
        let m1 = put_asset(&db, "01AAA");
        let m2 = put_asset(&db, "02BBB");
        let outside = put_asset(&db, "03CCC");
        db.create_project("pj1", "品牌视觉", "/tmp/pj1", "/tmp/pj1", "user")
            .unwrap();
        db.add_assets_to_project("pj1", &[m1.clone(), m2.clone()])
            .unwrap();
        let r = db.search_assets("品牌视觉", None, 100).unwrap();
        let ids: Vec<&str> = r.iter().map(|a| a.id.as_str()).collect();
        assert!(
            ids.contains(&m1.as_str()) && ids.contains(&m2.as_str()),
            "项目名命中应返回项目内全部素材"
        );
        assert!(!ids.contains(&outside.as_str()), "项目外资产不入选");

        // 文件夹名命中 → 夹内资产
        let fid = Ulid::new().to_string();
        db.create_folder(&fid, "灵感收藏", None).unwrap();
        db.set_assets_folder(&[outside.clone()], &fid).unwrap();
        let r = db.search_assets("灵感", None, 100).unwrap();
        assert!(r.iter().any(|a| a.id == outside), "应按文件夹名命中");
    }

    #[test]
    fn search_multi_term_and_exclusion() {
        let db = db();
        let city = put_asset(&db, "city-night");
        put_asset(&db, "forest-day");
        // 多词 AND：两个词都命中才入选
        let r = db.search_assets("city night", None, 10).unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].id, city);
        // 排除词：night 命中 city-night，但 -city 把它剔除
        assert!(db
            .search_assets("night -city", None, 10)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn analysis_roundtrip() {
        let db = db();
        let aid = put_asset(&db, "x");
        let an_id = Ulid::new().to_string();
        db.insert_analysis(&Analysis {
            id: an_id.clone(),
            asset_id: aid.clone(),
            kind: "caption".to_string(),
            payload: r#"{"text":"a city scene"}"#.to_string(),
            provider: Some("mock".into()),
            created_at: None,
        })
        .unwrap();
        let list = db.list_analyses_by_asset(&aid).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].kind, "caption");
        // 单条读取：命中 / 未命中
        assert_eq!(db.get_analysis(&an_id).unwrap().unwrap().asset_id, aid);
        assert!(db.get_analysis("no-such-id").unwrap().is_none());
        // 编辑维度后写回 payload
        db.update_analysis_payload(&an_id, r#"{"text":"a night scene"}"#)
            .unwrap();
        assert_eq!(
            db.get_analysis(&an_id).unwrap().unwrap().payload,
            r#"{"text":"a night scene"}"#
        );
        db.delete_analysis(&an_id).unwrap();
        assert_eq!(db.list_analyses_by_asset(&aid).unwrap().len(), 0);
    }

    #[test]
    fn generation_history_preserves_unresolved_continuation_reference_semantics() {
        let db = db();
        for (name, phase, exact, session, expected) in [
            ("ipc", None, false, Some("old-session"), false),
            ("validation", Some("validation"), false, Some("old-session"), false),
            ("reference-resolution", Some("reference_resolution"), false, Some("old-session"), false),
            ("preflight", Some("preflight"), false, Some("old-session"), true),
            ("exact", Some("validation"), true, Some("old-session"), true),
            ("first", None, false, None, true),
        ] {
            let attempt = db.begin_generation_diagnostic(&serde_json::json!({
                "jobId":name,"turnKey":name,"prompt":"test","sessionId":session,"exactReferences":exact,
                "referenceImages":["/picked.png"]
            })).unwrap();
            if let Some(phase) = phase {
                db.generation_diagnostic_phase(&attempt, name, phase, Some(&["/picked.png".into()])).unwrap();
            }
            db.finish_generation_diagnostic(&attempt, name, Some("failed before provider")).unwrap();
            let history = db.generation_history_by_job(name, None).unwrap().unwrap();
            assert_eq!(history.turns[0].references_resolved, Some(expected), "{name}");
            assert_eq!(history.turns[0].references, vec!["/picked.png"]);
        }
    }

    #[test]
    fn generation_history_failed_references_keep_resolved_order_and_node_alignment() {
        let db = db();
        let attempt = db.begin_generation_diagnostic(&serde_json::json!({
            "jobId":"failed-with-merged-refs","turnKey":"failed-turn","prompt":"change background",
            "referenceImages":["/picked.png"],"referenceNodeIds":["picked-node"]
        })).unwrap();
        db.generation_diagnostic_phase(&attempt, "failed-with-merged-refs", "provider", Some(&["/base.png".into(), "/picked.png".into()])).unwrap();
        db.finish_generation_diagnostic(&attempt, "failed-with-merged-refs", Some("failed")).unwrap();
        let history = db.generation_history_by_job("failed-with-merged-refs", None).unwrap().unwrap();
        assert_eq!(history.turns[0].references, vec!["/base.png", "/picked.png"]);
        assert_eq!(history.turns[0].reference_node_ids, vec![None, Some("picked-node".into())]);
    }

    #[test]
    fn generation_history_restores_failed_retry_turns_after_reopen() {
        let path = std::env::temp_dir().join(format!("bowerbird-retry-history-{}.db", ulid::Ulid::new()));
        let db = Database::open(&path).unwrap();
        db.migrate().unwrap();
        let attempt = |job: &str, turn: &str, session: Option<&str>, order: i64, error: Option<&str>| {
            let id = db.begin_generation_diagnostic(&serde_json::json!({
                "jobId":job,"turnKey":turn,"sessionId":session,"prompt":"same prompt",
                "promptRaw":"original prompt","provider":"codex-cli","projectId":"project-retry",
                "referenceImages":["/ref/base.png"],"referenceNodeIds":["ref-node"],"ratio":"16:9"
            })).unwrap();
            db.finish_generation_diagnostic(&id, job, error).unwrap();
            db.conn.lock().unwrap().execute("UPDATE generation_diagnostics SET created_at=?2 WHERE attempt_id=?1", rusqlite::params![id, order * 1000]).unwrap();
        };
        attempt("same-job", "failed-first", None, 1, Some("first failure"));
        db.begin_generation_diagnostic(&serde_json::json!({"jobId":"same-job","turnKey":"unknown","prompt":"interrupted"})).unwrap();
        attempt("other-job", "other-failure", None, 2, Some("other failure"));
        let before = db.generation_history_by_job("same-job", None).unwrap().unwrap();
        assert!(before.session_id.is_none());
        assert_eq!(before.turns.len(), 1);
        assert_eq!(before.turns[0].error.as_deref(), Some("first failure"));

        for (turn, asset, order) in [("success-retry", "first-image", 3), ("success-again", "second-image", 5)] {
            attempt("same-job", turn, (order > 3).then_some("retry-session"), order, None);
            db.conn.lock().unwrap().execute("INSERT INTO assets(id,name,store_path,generation_session_id) VALUES(?1,?1,?2,'retry-session')", rusqlite::params![asset, format!("/result/{asset}.png")]).unwrap();
            db.insert_analysis(&Analysis {
                id: format!("meta-{asset}"), asset_id: asset.into(), kind: "generation_meta".into(),
                payload: serde_json::json!({"job_id":"same-job","turn_key":turn,"prompt":"same prompt","session_id":"retry-session","provider":"codex-cli"}).to_string(),
                provider: Some("codex-cli".into()), created_at: Some(order),
            }).unwrap();
        }
        attempt("same-job", "failed-continuation", Some("retry-session"), 4, Some("continuation failure"));
        // A later duplicate diagnostic must neither replace success nor split/reorder its turn.
        attempt("same-job", "success-retry", Some("retry-session"), 6, Some("late transport failure"));
        drop(db);
        let reopened = Database::open(&path).unwrap();
        for history in [
            reopened.generation_history_by_job("same-job", None).unwrap().unwrap(),
            reopened.generation_history_by_session("retry-session", None).unwrap(),
            reopened.generation_history("first-image", None, None).unwrap(),
        ] {
            assert_eq!(history.session_id.as_deref(), Some("retry-session"));
            assert_eq!(history.turns.iter().map(|turn| turn.turn_key.as_deref().unwrap()).collect::<Vec<_>>(),
                vec!["failed-first", "success-retry", "failed-continuation", "success-again"]);
            assert_eq!(history.turns[0].error.as_deref(), Some("first failure"));
            assert!(history.turns[1].error.is_none());
            assert_eq!(history.turns[2].error.as_deref(), Some("continuation failure"));
            assert!(history.turns[3].error.is_none());
            assert_eq!(history.turns[0].references, vec!["/ref/base.png"]);
            assert_eq!(history.turns[0].reference_node_ids, vec![Some("ref-node".into())]);
            assert_eq!(history.turns[0].prompt_raw.as_deref(), Some("original prompt"));
            assert_eq!(history.turns[1].images, vec!["/result/first-image.png"]);
        }
        assert!(crate::core::task_queue::Task::list_running(&reopened).unwrap().is_empty());
        drop(reopened);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    #[test]
    fn generation_history_rebuilds_turns_with_images() {
        // 同一会话两轮 generation_meta：首轮 2 图（同 prompt）合并为一轮多图、次轮 1 图；
        // first_references 取首版参考图；另一会话被排除；非生成图返回空。回看历史的核心契约。
        let db = db();
        // put_asset 辅助不设 generation_session_id，故生成图直接 insert_asset 带 session。
        fn put_gen(db: &Database, id: &str, session: &str) {
            db.insert_asset(&Asset {
                id: id.into(),
                name: id.into(),
                ext: Some("png".into()),
                origin_path: None,
                store_path: Some(format!("/tmp/{id}.png")),
                thumb_path: None,
                size: Some(0),
                width: Some(10),
                height: Some(10),
                duration: Some(0.0),
                phash: None,
                colors: None,
                rating: Some(0),
                source: Some("codex".into()),
                source_url: None,
                folder_id: None,
                created_at: None,
                file_mtime: Some(0),
                generation_session_id: Some(session.into()),
                reference_count: 0,
                library_hidden: false,
            })
            .unwrap();
        }
        put_gen(&db, "g1", "sess-H");
        put_gen(&db, "g2", "sess-H");
        put_gen(&db, "g3", "sess-H");
        put_gen(&db, "g4", "sess-B"); // 别的会话（应被排除）

        fn put_meta(
            db: &Database,
            id: &str,
            aid: &str,
            prompt: &str,
            sid: &str,
            refs: Option<Vec<&str>>,
        ) {
            let payload = match refs {
                Some(rs) => serde_json::json!({
                    "prompt": prompt,
                    "applied_prompt": format!("{prompt}\n\n【项目视觉设定 v2】\n必须保持：色彩=低饱和"),
                    "prompt_raw": format!("{prompt}（未铺开）"),
                    "session_id": sid,
                    "references": rs,
                }),
                None => serde_json::json!({
                    "prompt": prompt,
                    "applied_prompt": format!("{prompt}\n\n【项目视觉设定 v2】\n必须保持：色彩=低饱和"),
                    "prompt_raw": format!("{prompt}（未铺开）"),
                    "session_id": sid,
                }),
            };
            db.insert_analysis(&Analysis {
                id: id.to_string(),
                asset_id: aid.to_string(),
                kind: "generation_meta".to_string(),
                payload: payload.to_string(),
                provider: Some("codex-cli".into()),
                created_at: None,
            })
            .unwrap();
        }

        let session = "sess-H";
        // 参考图：真实 asset（store_path 与 generation_meta.references 对应），供 references 反查。
        fn put_ref(db: &Database, id: &str, store_path: &str) {
            db.insert_asset(&Asset {
                id: id.into(),
                name: id.into(),
                ext: Some("png".into()),
                origin_path: None,
                store_path: Some(store_path.into()),
                thumb_path: None,
                size: Some(0),
                width: Some(10),
                height: Some(10),
                duration: Some(0.0),
                phash: None,
                colors: None,
                rating: Some(0),
                source: Some("imported".into()),
                source_url: None,
                folder_id: None,
                created_at: None,
                file_mtime: Some(0),
                generation_session_id: None,
                reference_count: 0,
                library_hidden: false,
            })
            .unwrap();
        }
        put_ref(&db, "ra", "/ref/a.png");
        put_ref(&db, "rb", "/ref/b.png");
        put_meta(
            &db,
            "02T1A",
            "g1",
            "首版",
            session,
            Some(vec!["/ref/a.png", "/ref/b.png"]),
        );
        put_meta(&db, "02T1B", "g2", "首版", session, None); // 同轮另一图（合并）
        put_meta(&db, "02T2", "g3", "修改1", session, None);
        put_meta(&db, "02XX", "g4", "别的会话", "sess-B", None); // 排除

        let h = db.generation_history("g1", None, None).unwrap();
        assert_eq!(h.session_id.as_deref(), Some(session));
        assert_eq!(h.turns.len(), 2, "两轮：首版（2图合并）+ 修改1");
        assert_eq!(h.turns[0].prompt, "首版");
        assert!(h.turns[0]
            .applied_prompt
            .as_deref()
            .is_some_and(|prompt| prompt.contains("必须保持：色彩=低饱和")));
        assert_eq!(h.turns[0].prompt_raw.as_deref(), Some("首版（未铺开）"));
        assert_eq!(h.turns[0].images.len(), 2);
        assert_eq!(h.turns[1].prompt, "修改1");
        assert_eq!(h.turns[1].images.len(), 1);
        // 按轮重建的本轮参考图（气泡「附件」缩略图用）：首轮取该轮 meta 的 references，
        // 未记参考的轮为空；ref_assets 为同路径反查的完整 asset（chip 气泡用）。
        assert_eq!(h.turns[0].references.len(), 2);
        assert!(h.turns[1].references.is_empty());
        assert_eq!(h.turns[0].ref_assets.len(), 2);
        assert!(h.turns[1].ref_assets.is_empty());
        // 首版参考图按 store_path 反查为完整 asset（复用还原用）。
        let ref_ids: Vec<String> = h.references.iter().map(|a| a.asset.id.clone()).collect();
        assert_eq!(ref_ids.len(), 2, "两参考图均命中");
        assert!(ref_ids.contains(&"ra".to_string()));
        assert!(ref_ids.contains(&"rb".to_string()));

        // 非生成图（无 generation_session_id）→ 空 history。
        let plain = put_asset(&db, "plain");
        let h2 = db.generation_history(&plain, None, None).unwrap();
        assert!(h2.session_id.is_none());
        assert!(h2.turns.is_empty());
    }

    #[test]
    fn generation_history_by_session_scopes_to_requested_session() {
        // 会话面板历史恢复：按 session_id 直取时间线（不经资产反查），只含该 session 的轮，
        // 与 generation_history 同一重建逻辑；未知 session 返回空 turns。
        let db = db();
        fn put_gen(db: &Database, id: &str, session: &str) {
            db.insert_asset(&Asset {
                id: id.into(),
                name: id.into(),
                ext: Some("png".into()),
                origin_path: None,
                store_path: Some(format!("/tmp/{id}.png")),
                thumb_path: None,
                size: Some(0),
                width: Some(10),
                height: Some(10),
                duration: Some(0.0),
                phash: None,
                colors: None,
                rating: Some(0),
                source: Some("codex".into()),
                source_url: None,
                folder_id: None,
                created_at: None,
                file_mtime: Some(0),
                generation_session_id: Some(session.into()),
                reference_count: 0,
                library_hidden: false,
            })
            .unwrap();
        }
        put_gen(&db, "s1", "sess-R");
        put_gen(&db, "s2", "sess-R");
        put_gen(&db, "o1", "sess-OTHER");
        for (id, aid, prompt, sid) in [
            ("02A1", "s1", "轮1", "sess-R"),
            ("02A2", "s2", "轮2", "sess-R"),
            ("02B1", "o1", "别会话", "sess-OTHER"),
        ] {
            db.insert_analysis(&Analysis {
                id: id.into(),
                asset_id: aid.into(),
                kind: "generation_meta".into(),
                payload: serde_json::json!({ "prompt": prompt, "session_id": sid }).to_string(),
                provider: Some("codex-cli".into()),
                created_at: None,
            })
            .unwrap();
        }

        let h = db.generation_history_by_session("sess-R", None).unwrap();
        assert_eq!(h.session_id.as_deref(), Some("sess-R"));
        assert_eq!(
            h.turns
                .iter()
                .map(|t| t.prompt.as_str())
                .collect::<Vec<_>>(),
            vec!["轮1", "轮2"],
            "只含请求 session 的轮"
        );

        let none = db.generation_history_by_session("sess-NOPE", None).unwrap();
        assert_eq!(none.session_id.as_deref(), Some("sess-NOPE"));
        assert!(none.turns.is_empty());
    }

    #[test]
    fn generation_history_by_job_recovers_first_turn_session_and_full_history() {
        let db = db();
        for (index, job, session, prompt) in [
            (1, "job-first", "session-1", "first prompt"),
            (2, "job-next", "session-1", "revise prompt"),
            (3, "job-other", "session-other", "unrelated prompt"),
        ] {
            let asset_id = put_asset(&db, &format!("recovered-{index}"));
            db.insert_analysis(&Analysis {
                id: format!("recovered-meta-{index}"), asset_id,
                kind: "generation_meta".into(), provider: Some("codex-cli".into()),
                created_at: Some(index),
                payload: serde_json::json!({
                    "job_id": job, "session_id": session, "prompt": prompt,
                    "prompt_raw": format!("raw {prompt}"), "turn_key": format!("turn-{index}"),
                }).to_string(),
            }).unwrap();
        }
        // The caller has only the original job ID: no provider session was in its payload.
        let history = db.generation_history_by_job("job-first", None).unwrap().unwrap();
        assert_eq!(history.session_id.as_deref(), Some("session-1"));
        assert_eq!(history.turns.len(), 2);
        assert_eq!(history.turns[0].prompt, "first prompt");
        assert_eq!(history.turns[0].prompt_raw.as_deref(), Some("raw first prompt"));
        assert_eq!(history.turns[1].prompt, "revise prompt");
        assert_eq!(history.turns[0].images.len(), 1);
        assert!(db.generation_history_by_job("unknown-job", None).unwrap().is_none());
    }

    #[test]
    fn generation_video_history_retains_each_turn_options_and_ratio() {
        let db = db();
        let options = serde_json::json!({"kind":"text2video", "model_version":"seedance2.5", "duration":30,"video_resolution":"480p"});
        for (index, ratio) in [(1, "9:16"), (2, "21:9")] {
            let id = put_asset(&db, &format!("video-{index}"));
            db.insert_analysis(&Analysis { id:format!("video-meta-{index}"), asset_id:id,
                kind:"generation_meta".into(), provider:Some("jimeng".into()), created_at:Some(index),
                payload:serde_json::json!({"prompt":"bird", "submit_id":format!("submit-{index}"), "turn_key":format!("turn-{index}"), "session_id":"video-session", "media":"video", "provider":"jimeng", "video_options":options, "ratio":ratio, "references":[]}).to_string() }).unwrap();
        }
        let history = db.generation_history_by_session("video-session", None).unwrap();
        assert_eq!(history.media, "video");
        assert_eq!(history.video_options, Some(options.clone()));
        assert_eq!(history.ratio.as_deref(), Some("9:16"));
        assert_eq!(history.turns.len(), 2);
        assert_eq!(history.turns[0].submit_id.as_deref(), Some("submit-1"));
        assert_eq!(history.turns[1].submit_id.as_deref(), Some("submit-2"));
        assert_eq!(history.turns[1].ratio.as_deref(), Some("21:9"));
        assert_eq!(history.turns[1].video_options, Some(options));
        assert!(history.turns.iter().all(|turn| turn.references.is_empty()));
    }

    #[test]
    fn legacy_video_history_does_not_merge_different_official_tasks() {
        let db = db();
        for index in [1, 2] {
            let id = put_asset(&db, &format!("legacy-video-{index}"));
            db.insert_analysis(&Analysis {
                id: format!("legacy-video-meta-{index}"), asset_id: id,
                kind: "generation_meta".into(), provider: Some("jimeng".into()), created_at: Some(index),
                payload: serde_json::json!({"prompt":"same", "submit_id":format!("submit-{index}"),
                    "session_id":"legacy-video-session", "media":"video", "provider":"jimeng"}).to_string(),
            }).unwrap();
        }
        let history = db.generation_history_by_session("legacy-video-session", None).unwrap();
        assert_eq!(history.turns.len(), 2);
        assert_eq!(history.turns[0].submit_id.as_deref(), Some("submit-1"));
        assert_eq!(history.turns[1].submit_id.as_deref(), Some("submit-2"));
    }

    #[test]
    fn last_generated_images_takes_last_imaged_turn_capped() {
        // 续轮服务端回退：取「最后一个有图的轮」（末尾失败轮无 meta 不影响）、单轮超 10 张截前
        // 10（服务端参考图上限）、无图会话 / 未知 session 返回空。
        let db = db();
        fn put_gen(db: &Database, id: &str, session: &str) {
            db.insert_asset(&Asset {
                id: id.into(),
                name: id.into(),
                ext: Some("png".into()),
                origin_path: None,
                store_path: Some(format!("/tmp/{id}.png")),
                thumb_path: None,
                size: Some(0),
                width: Some(10),
                height: Some(10),
                duration: Some(0.0),
                phash: None,
                colors: None,
                rating: Some(0),
                source: Some("jimeng".into()),
                source_url: None,
                folder_id: None,
                created_at: None,
                file_mtime: Some(0),
                generation_session_id: Some(session.into()),
                reference_count: 0,
                library_hidden: false,
            })
            .unwrap();
        }
        fn put_meta(db: &Database, id: &str, aid: &str, prompt: &str, sid: &str) {
            db.insert_analysis(&Analysis {
                id: id.into(),
                asset_id: aid.into(),
                kind: "generation_meta".into(),
                payload: serde_json::json!({
                    "prompt": prompt, "session_id": sid, "provider": "jimeng"
                })
                .to_string(),
                provider: Some("jimeng".into()),
                created_at: None,
            })
            .unwrap();
        }
        // created_at 秒级同值 → 行序由 id 决定，用有序 id 固定插入顺序。
        // sess-L：轮1 1 图、轮2 2 图（末轮）→ 取轮2 的两张。
        put_gen(&db, "l1", "sess-L");
        put_gen(&db, "l2", "sess-L");
        put_gen(&db, "l3", "sess-L");
        put_meta(&db, "03A1", "l1", "首版", "sess-L");
        put_meta(&db, "03A2", "l2", "修改1", "sess-L");
        put_meta(&db, "03A3", "l3", "修改1", "sess-L"); // 同轮第二图（相邻同 prompt 合并）
        let imgs = db.last_generated_images_for_session("sess-L");
        assert_eq!(
            imgs,
            vec!["/tmp/l2.png".to_string(), "/tmp/l3.png".to_string()]
        );

        // sess-C：单轮 12 图（同 prompt 相邻合并）→ 截前 10。
        for i in 0..12 {
            let id = format!("c{i}");
            put_gen(&db, &id, "sess-C");
            put_meta(&db, &format!("03B{i:02}"), &id, "大批量", "sess-C");
        }
        let capped = db.last_generated_images_for_session("sess-C");
        assert_eq!(capped.len(), 10);
        assert_eq!(capped[0], "/tmp/c0.png");

        // 未知 session / 无图会话 → 空。
        assert!(db.last_generated_images_for_session("sess-NOPE").is_empty());
    }

    #[test]
    fn last_generated_images_does_not_inject_video_or_fall_back_to_an_older_image() {
        let db = db();
        for (session, turn, ext, media) in [
            ("image-video", 1, "png", Some("image")),
            ("image-video", 2, "mp4", Some("video")),
            ("legacy-video", 1, "MOV", None),
            ("video-image", 1, "mp4", Some("video")),
            ("video-image", 2, "PNG", Some("image")),
            ("video-poster", 1, "png", Some("video")),
        ] {
            let id = put_asset(&db, &format!("{session}-{turn}"));
            let path = format!("/tmp/{session}-{turn}.{ext}");
            db.conn.lock().unwrap().execute(
                "UPDATE assets SET store_path = ?1, ext = ?2 WHERE id = ?3",
                rusqlite::params![path, ext, id],
            ).unwrap();
            let mut payload = serde_json::json!({"session_id":session, "provider":"jimeng", "prompt":"test", "turn_key":turn.to_string()});
            if let Some(media) = media { payload["media"] = media.into(); }
            db.insert_analysis(&Analysis {
                // Stable same-second ordering: independently generated ULIDs in one millisecond
                // have random suffixes and do not encode this fixture's turn sequence.
                id: format!("{session}-{turn:02}"), asset_id: id, kind: "generation_meta".into(),
                provider: Some("jimeng".into()), created_at: Some(turn), payload: payload.to_string(),
            }).unwrap();
        }
        for session in ["image-video", "legacy-video", "video-poster"] {
            assert!(db.last_generated_images_for_session(session).is_empty(), "{session}");
        }
        assert_eq!(db.last_generated_images_for_session("video-image"), vec!["/tmp/video-image-2.PNG"]);
        // Filtering implicit image references must not remove videos from history.
        let history = db.generation_history_by_session("image-video", None).unwrap();
        assert_eq!(history.turns.len(), 2);
        assert_eq!(history.turns[1].images, vec!["/tmp/image-video-2.mp4"]);
    }

    #[test]
    fn session_generation_provider_first_and_last() {
        // 跨引擎会话判定：首端 = 原生引擎（codex thread 可否 resume），末端 = 上一轮产出
        // 引擎（codex resume 后看不到别家轮，需附最新产出图）。混合会话两端不同。
        let db = db();
        fn put_gen(db: &Database, id: &str, session: &str) {
            db.insert_asset(&Asset {
                id: id.into(),
                name: id.into(),
                ext: Some("png".into()),
                origin_path: None,
                store_path: Some(format!("/tmp/{id}.png")),
                thumb_path: None,
                size: Some(0),
                width: Some(10),
                height: Some(10),
                duration: Some(0.0),
                phash: None,
                colors: None,
                rating: Some(0),
                source: Some("codex".into()),
                source_url: None,
                folder_id: None,
                created_at: None,
                file_mtime: Some(0),
                generation_session_id: Some(session.into()),
                reference_count: 0,
                library_hidden: false,
            })
            .unwrap();
        }
        fn put_meta(db: &Database, id: &str, aid: &str, prompt: &str, sid: &str, provider: &str) {
            db.insert_analysis(&Analysis {
                id: id.into(),
                asset_id: aid.into(),
                kind: "generation_meta".into(),
                payload: serde_json::json!({
                    "prompt": prompt, "session_id": sid, "provider": provider
                })
                .to_string(),
                provider: Some(provider.into()),
                created_at: None,
            })
            .unwrap();
        }
        // sess-MIX：轮1 codex → 轮2 jimeng（codex-即梦-codex 场景的中间态）。
        put_gen(&db, "m1", "sess-MIX");
        put_gen(&db, "m2", "sess-MIX");
        put_meta(&db, "04A1", "m1", "首版", "sess-MIX", "codex-cli");
        put_meta(&db, "04A2", "m2", "修改1", "sess-MIX", "jimeng");
        assert_eq!(
            db.session_generation_provider("sess-MIX", false).as_deref(),
            Some("codex-cli"),
            "首端 = 原生引擎"
        );
        assert_eq!(
            db.session_generation_provider("sess-MIX", true).as_deref(),
            Some("jimeng"),
            "末端 = 上一轮产出引擎"
        );
        // 无 meta 的会话两端都为 None。
        assert!(db
            .session_generation_provider("sess-EMPTY", false)
            .is_none());
        assert!(db.session_generation_provider("sess-EMPTY", true).is_none());
    }

    #[test]
    fn session_codex_thread_returns_latest_recorded_handle() {
        // 非 codex 原生会话的 codex thread 句柄：取**最新**一条记录了 codex_thread 的 meta
        // （连续 codex 轮共享 thread；中间夹的即梦轮不带句柄不影响）；未记录返回 None。
        let db = db();
        fn put_gen(db: &Database, id: &str, session: &str) {
            db.insert_asset(&Asset {
                id: id.into(),
                name: id.into(),
                ext: Some("png".into()),
                origin_path: None,
                store_path: Some(format!("/tmp/{id}.png")),
                thumb_path: None,
                size: Some(0),
                width: Some(10),
                height: Some(10),
                duration: Some(0.0),
                phash: None,
                colors: None,
                rating: Some(0),
                source: Some("jimeng".into()),
                source_url: None,
                folder_id: None,
                created_at: None,
                file_mtime: Some(0),
                generation_session_id: Some(session.into()),
                reference_count: 0,
                library_hidden: false,
            })
            .unwrap();
        }
        fn put_meta(
            db: &Database,
            id: &str,
            aid: &str,
            prompt: &str,
            sid: &str,
            provider: &str,
            thread: Option<&str>,
        ) {
            db.insert_analysis(&Analysis {
                id: id.into(),
                asset_id: aid.into(),
                kind: "generation_meta".into(),
                payload: serde_json::json!({
                    "prompt": prompt, "session_id": sid, "provider": provider,
                    "codex_thread": thread,
                })
                .to_string(),
                provider: Some(provider.into()),
                created_at: None,
            })
            .unwrap();
        }
        // sess-X：轮1 jimeng → 轮2 codex（新 thread T2）→ 轮3 jimeng → 轮4 codex（resume T2）。
        put_gen(&db, "x1", "sess-X");
        put_gen(&db, "x2", "sess-X");
        put_gen(&db, "x3", "sess-X");
        put_gen(&db, "x4", "sess-X");
        put_meta(&db, "05A1", "x1", "首版", "sess-X", "jimeng", None);
        put_meta(
            &db,
            "05A2",
            "x2",
            "修改1",
            "sess-X",
            "codex-cli",
            Some("T2"),
        );
        put_meta(&db, "05A3", "x3", "修改2", "sess-X", "jimeng", None);
        put_meta(
            &db,
            "05A4",
            "x4",
            "修改3",
            "sess-X",
            "codex-cli",
            Some("T2"),
        );
        assert_eq!(db.session_codex_thread("sess-X").as_deref(), Some("T2"));
        // 未记录句柄的会话 → None（首轮 codex 前的状态）。
        assert!(db.session_codex_thread("sess-EMPTY").is_none());
    }

    #[test]
    fn generation_history_synthesizes_annotation_cache_references() {
        // 「不入库」标注图（<annotations>/ 临时文件 + sidecar）作为 generation_meta 参考：
        // assets 表反查未命中 → 由缓存目录合成（含「标注」维度）；文件已删的缓存路径被跳过。
        let db = db();
        let gid = Ulid::new().to_string();
        db.insert_asset(&Asset {
            id: gid.clone(),
            name: "g".into(),
            ext: Some("png".into()),
            origin_path: None,
            store_path: Some(format!("/tmp/{gid}.png")),
            thumb_path: None,
            size: Some(0),
            width: Some(10),
            height: Some(10),
            duration: Some(0.0),
            phash: None,
            colors: None,
            rating: Some(0),
            source: Some("codex".into()),
            source_url: None,
            folder_id: None,
            created_at: None,
            file_mtime: Some(0),
            generation_session_id: Some("sess-anno".into()),
            reference_count: 0,
            library_hidden: false,
        })
        .unwrap();

        // 缓存目录：temp1 有文件 + sidecar；gone 只有 meta 引用、文件不存在。
        let tmp = std::env::temp_dir().join(format!("bb-anno-{}", Ulid::new()));
        let anno_dir = tmp.join("annotations");
        std::fs::create_dir_all(&anno_dir).unwrap();
        std::fs::write(anno_dir.join("temp1.png"), b"png-bytes").unwrap();
        std::fs::write(
            anno_dir.join("temp1.json"),
            r#"{"name":"原稿-标注","ext":"png","annotation":{"schema_version":1,
                "shapes":[{"type":"rect","token":"<bbox>10 20 30 40</bbox>"}]}}"#,
        )
        .unwrap();
        let temp1_path = anno_dir.join("temp1.png").to_string_lossy().into_owned();
        let gone_path = anno_dir.join("gone.png").to_string_lossy().into_owned();

        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: gid.clone(),
            kind: "generation_meta".to_string(),
            payload: serde_json::json!({
                "prompt": "改这里",
                "session_id": "sess-anno",
                "references": [temp1_path, gone_path],
            })
            .to_string(),
            provider: None,
            created_at: None,
        })
        .unwrap();

        let h = db.generation_history(&gid, None, Some(&anno_dir)).unwrap();
        assert_eq!(h.turns.len(), 1);
        // gone.png 不存在 → 跳过；temp1 合成成功。
        assert_eq!(h.references.len(), 1);
        let synth = &h.references[0];
        assert_eq!(synth.asset.id, "temp1");
        assert_eq!(synth.asset.name, "原稿-标注");
        assert_eq!(synth.asset.source.as_deref(), Some("annotation"));
        assert!(synth
            .asset
            .store_path
            .as_deref()
            .is_some_and(|p| p.ends_with("temp1.png")));
        // 「标注」维度随 sidecar 还原，复用提示词时坐标 token 可完整展开。
        let sections = synth.sections.as_ref().expect("应有标注维度");
        assert_eq!(sections.len(), 1);
        assert_eq!(sections[0].title, "标注");
        assert_eq!(sections[0].body, "<bbox>10 20 30 40</bbox>");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn collapse_generation_groups_keeps_latest_per_session() {
        // 纯函数测试：列表已 created_at DESC，同 session 首见=最新，去重保首见；非生成图全留。
        let mk = |id: &str, session: Option<&str>| Asset {
            id: id.into(),
            name: id.into(),
            ext: None,
            origin_path: None,
            store_path: None,
            thumb_path: None,
            size: None,
            width: None,
            height: None,
            duration: None,
            phash: None,
            colors: None,
            rating: None,
            source: None,
            source_url: None,
            folder_id: None,
            created_at: None,
            file_mtime: None,
            generation_session_id: session.map(String::from),
            reference_count: 0,
            library_hidden: false,
        };
        let items = vec![
            mk("a1", Some("s1")), // s1 最新
            mk("a2", Some("s1")), // s1 过程图（应丢）
            mk("b1", None),       // 非生成图（留）
            mk("c1", Some("s2")), // s2
        ];
        let out = collapse_generation_groups(items, |a| a.generation_session_id.as_deref());
        let ids: Vec<&str> = out.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, vec!["a1", "b1", "c1"]);
    }

    #[test]
    fn list_generation_group_returns_session_siblings_ordered() {
        // 同 session 的图按 id ASC（时序）返回；异 session 不混入；非生成图（无 session）返回空。
        let db = db();
        fn put_codex(db: &Database, id: &str, session: &str) {
            db.insert_asset(&Asset {
                id: id.into(),
                name: id.into(),
                ext: Some("png".into()),
                origin_path: None,
                store_path: Some(format!("/tmp/{id}.png")),
                thumb_path: None,
                size: Some(0),
                width: Some(10),
                height: Some(10),
                duration: Some(0.0),
                phash: None,
                colors: None,
                rating: Some(0),
                source: Some("codex".into()),
                source_url: None,
                folder_id: None,
                created_at: Some(0),
                file_mtime: Some(0),
                generation_session_id: Some(session.into()),
                reference_count: 0,
                library_hidden: false,
            })
            .unwrap();
        }
        put_codex(&db, "01A", "sess-A");
        put_codex(&db, "01B", "sess-A");
        put_codex(&db, "01C", "sess-A");
        put_codex(&db, "02X", "sess-B"); // 异 session

        let group = db.list_generation_group("01A", None).unwrap();
        let ids: Vec<&str> = group.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, vec!["01A", "01B", "01C"]); // id ASC = 过程顺序
        assert!(!ids.contains(&"02X"));

        // 非生成图（无 session）→ 子查询 NULL → 空。
        let plain = put_asset(&db, "plain");
        assert!(db.list_generation_group(&plain, None).unwrap().is_empty());
    }

    #[test]
    fn list_generation_group_merges_conversation_versions() {
        // 同 conversation 的各版本 session（「重新编辑 / 重试」分支）并成一组：id ASC（末位 =
        // 最新版本产出），组内任一成员视角同组；无映射 session 不混入；映射写入幂等。
        let db = db();
        fn put_codex(db: &Database, id: &str, session: &str) {
            db.insert_asset(&Asset {
                id: id.into(),
                name: id.into(),
                ext: Some("png".into()),
                origin_path: None,
                store_path: Some(format!("/tmp/{id}.png")),
                thumb_path: None,
                size: Some(0),
                width: Some(10),
                height: Some(10),
                duration: Some(0.0),
                phash: None,
                colors: None,
                rating: Some(0),
                source: Some("codex".into()),
                source_url: None,
                folder_id: None,
                created_at: Some(0),
                file_mtime: Some(0),
                generation_session_id: Some(session.into()),
                reference_count: 0,
                library_hidden: false,
            })
            .unwrap();
        }
        put_codex(&db, "01A", "sess-A");
        put_codex(&db, "02B", "sess-B"); // 版本分支（重试 / 编辑后新版）
        put_codex(&db, "03C", "sess-C"); // 另一会话，不归组
        db.record_generation_conversation("sess-A", "conv-1")
            .unwrap();
        db.record_generation_conversation("sess-B", "conv-1")
            .unwrap();

        let group = db.list_generation_group("01A", None).unwrap();
        let ids: Vec<&str> = group.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, vec!["01A", "02B"]); // 跨 session 并组，id ASC
                                             // 组内另一成员视角同组（瀑布流各成员卡片拿到同一份组）。
        assert_eq!(db.list_generation_group("02B", None).unwrap().len(), 2);
        // 无映射的 session 仍自成一组。
        let g3 = db.list_generation_group("03C", None).unwrap();
        assert_eq!(
            g3.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
            vec!["03C"]
        );
        // 重复写映射幂等，分组不变。
        db.record_generation_conversation("sess-B", "conv-1")
            .unwrap();
        assert_eq!(db.list_generation_group("02B", None).unwrap().len(), 2);
    }

    #[test]
    fn prompted_assets_filter_and_caption() {
        // list_prompted_assets 只返回有 caption 的资产，并带最新 caption 正文与结构化维度。
        let db = db();
        let a1 = put_asset(&db, "with-caption");
        let _a2 = put_asset(&db, "no-caption"); // 未反推，不应出现

        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: a1.clone(),
            kind: "caption".to_string(),
            payload: serde_json::json!({
                "schema_version": 1,
                "text": "a neon-lit city street",
                "sections": [
                    { "title": "类型", "body": "摄影 / 街景" },
                    { "title": "光影", "body": "neon rim light" },
                    { "title": "色调", "body": "cyan and magenta" }
                ],
                "dimensions": {
                    "light": "neon rim light",
                    "palette": "cyan and magenta"
                },
                "parse_status": "partial"
            })
            .to_string(),
            provider: Some("codex-cli".into()),
            created_at: None,
        })
        .unwrap();

        let r = db.list_prompted_assets(None).unwrap();
        assert_eq!(r.len(), 1, "只应有 1 个有 caption 的资产");
        assert_eq!(r[0].asset.id, a1);
        assert_eq!(
            r[0].caption.as_deref(),
            Some("a neon-lit city street"),
            "应取最新 caption 的 $.text"
        );
        assert_eq!(r[0].parse_status.as_deref(), Some("partial"));
        let sections = r[0].sections.as_ref().expect("应有 sections");
        assert_eq!(sections.len(), 3);
        assert_eq!(sections[0].title, "类型");
        assert_eq!(sections[1].body, "neon rim light");
        assert_eq!(
            r[0].dimensions
                .as_ref()
                .and_then(|d| d.get("light"))
                .map(String::as_str),
            Some("neon rim light")
        );
    }

    #[test]
    fn prompted_assets_support_legacy_caption_payload() {
        let db = db();
        let a1 = put_asset(&db, "legacy-caption");

        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: a1.clone(),
            kind: "caption".to_string(),
            payload: r#"{"text":"legacy raw caption"}"#.to_string(),
            provider: Some("codex-cli".into()),
            created_at: None,
        })
        .unwrap();

        let r = db.list_prompted_assets(None).unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].caption.as_deref(), Some("legacy raw caption"));
        assert!(r[0].dimensions.is_none());
        assert!(r[0].parse_status.is_none());
    }

    #[test]
    fn get_prompted_asset_by_id() {
        // 按 id 补拉（创作板挑图查表 miss 用）：caption/标注 维度合成与 list 版同源；
        // 无 caption 的普通资产也返回（纯参考图），id 不存在返回 None。
        let db = db();
        let a1 = put_asset(&db, "captioned");
        let a2 = put_asset(&db, "caption-plus-annotation");
        let a3 = put_asset(&db, "plain");

        let caption_payload = serde_json::json!({
            "schema_version": 1,
            "text": "a neon-lit city street",
            "sections": [{ "title": "光影", "body": "neon rim light" }]
        })
        .to_string();
        for asset_id in [a1.clone(), a2.clone()] {
            db.insert_analysis(&Analysis {
                id: Ulid::new().to_string(),
                asset_id: asset_id.clone(),
                kind: "caption".to_string(),
                payload: caption_payload.clone(),
                provider: Some("codex-cli".into()),
                created_at: None,
            })
            .unwrap();
        }
        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: a2.clone(),
            kind: "annotation".to_string(),
            payload: serde_json::json!({
                "schema_version": 1,
                "source_asset_id": "src",
                "shapes": [
                    { "type": "rect", "x1": 120, "y1": 180, "x2": 640, "y2": 760,
                       "color": "#ff4d4d", "token": "<bbox>120 180 640 760</bbox>" }
                ]
            })
            .to_string(),
            provider: None,
            created_at: None,
        })
        .unwrap();

        let p1 = db
            .get_prompted_asset(&a1)
            .unwrap()
            .expect("有 caption 应返回");
        assert_eq!(p1.caption.as_deref(), Some("a neon-lit city street"));
        assert_eq!(
            p1.sections.as_ref().unwrap()[0].body,
            "neon rim light",
            "sections 合成应与 list_prompted_assets 同源"
        );

        let p2 = db.get_prompted_asset(&a2).unwrap().expect("应返回");
        let sections = p2.sections.as_ref().expect("应有 sections");
        assert_eq!(sections.len(), 2, "caption 光影 + 追加标注");
        assert_eq!(sections[1].title, "标注");
        assert_eq!(sections[1].body, "<bbox>120 180 640 760</bbox>");

        let p3 = db
            .get_prompted_asset(&a3)
            .unwrap()
            .expect("无 caption 普通资产也应返回");
        assert!(p3.caption.is_none());
        assert!(p3.sections.is_none());

        assert!(db.get_prompted_asset("no-such-id").unwrap().is_none());
    }

    #[test]
    fn exact_asset_hydration_preserves_requested_order_without_collapsing() {
        let db = db();
        let ids = (0..501)
            .map(|index| put_asset(&db, &format!("asset-{index}")))
            .collect::<Vec<_>>();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE assets SET generation_session_id = 'shared-session' WHERE id IN (?1, ?2)",
                rusqlite::params![ids[0], ids[1]],
            )
            .unwrap();
        let expected = ids.iter().rev().cloned().collect::<Vec<_>>();
        let mut requested = expected.clone();
        requested.insert(1, "missing".to_string());
        requested.push(expected[0].clone());
        let assets = db.get_assets_by_ids(&requested).unwrap();
        assert_eq!(
            assets.into_iter().map(|asset| asset.id).collect::<Vec<_>>(),
            expected,
            "exact hydration must exceed the 500-item browser page, preserve order, dedupe, and retain both members of one generation session",
        );
    }

    #[test]
    fn prompted_assets_include_annotation_dimension() {
        // 标注图（无 caption）也进 list_prompted_assets，且 caption sections 之后追加
        // 「标注」维度（body = 火山坐标 token 拼接）；多条 annotation 取最新（后插入覆盖）。
        let db = db();
        let a1 = put_asset(&db, "annotation-only");
        let a2 = put_asset(&db, "caption-plus-annotation");
        let _a3 = put_asset(&db, "plain");

        for asset_id in [a1.clone(), a2.clone()] {
            db.insert_analysis(&Analysis {
                id: Ulid::new().to_string(),
                asset_id: asset_id.clone(),
                kind: "annotation".to_string(),
                payload: serde_json::json!({
                    "schema_version": 1,
                    "source_asset_id": "src",
                    "shapes": [
                        { "type": "rect", "x1": 120, "y1": 180, "x2": 640, "y2": 760,
                           "color": "#ff4d4d", "token": "<bbox>120 180 640 760</bbox>" },
                        { "type": "arrow", "x1": 520, "y1": 460, "x2": 700, "y2": 300,
                           "color": "#ffd21e", "token": "<point>520 460</point> → <point>700 300</point>" }
                    ]
                })
                .to_string(),
                provider: None,
                created_at: None,
            })
            .unwrap();
        }
        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: a1.clone(),
            kind: "caption".to_string(),
            payload: r#"{"text":"annotated caption later"}"#.to_string(),
            provider: Some("codex-cli".into()),
            created_at: None,
        })
        .unwrap();
        // a1 的第二条 annotation（更晚插入）：应覆盖第一条，只留 arrow token。
        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: a1.clone(),
            kind: "annotation".to_string(),
            payload: serde_json::json!({
                "schema_version": 1,
                "shapes": [
                    { "type": "arrow", "x1": 10, "y1": 20, "x2": 30, "y2": 40,
                       "token": "<point>10 20</point> → <point>30 40</point>" }
                ]
            })
            .to_string(),
            provider: None,
            created_at: None,
        })
        .unwrap();

        let r = db.list_prompted_assets(None).unwrap();
        assert_eq!(r.len(), 2, "annotation 资产应进列表，plain 不进");
        let by_id = |id: &str| r.iter().find(|p| p.asset.id == id).unwrap();

        let p1 = by_id(&a1);
        let sections = p1.sections.as_ref().expect("a1 应有 sections");
        assert_eq!(sections.len(), 1, "最新 annotation 覆盖旧的");
        assert_eq!(sections[0].title, "标注");
        assert_eq!(
            sections[0].body,
            "<point>10 20</point> → <point>30 40</point>"
        );

        let p2 = by_id(&a2);
        assert!(p2.caption.is_none(), "a2 无 caption");
        let sections = p2.sections.as_ref().expect("a2 应有标注维度");
        assert_eq!(sections.len(), 1);
        assert_eq!(
            sections[0].body,
            "<bbox>120 180 640 760</bbox>；<point>520 460</point> → <point>700 300</point>"
        );
    }

    #[test]
    fn prompted_assets_annotation_appended_after_caption_sections() {
        // caption + annotation 并存：「标注」追加在反推维度之后，不覆盖。
        let db = db();
        let a1 = put_asset(&db, "both");
        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: a1.clone(),
            kind: "caption".to_string(),
            payload: serde_json::json!({
                "text": "caption",
                "sections": [{ "title": "光影", "body": "rim light" }]
            })
            .to_string(),
            provider: None,
            created_at: None,
        })
        .unwrap();
        db.insert_analysis(&Analysis {
            id: Ulid::new().to_string(),
            asset_id: a1.clone(),
            kind: "annotation".to_string(),
            payload: serde_json::json!({
                "shapes": [{ "type": "rect", "token": "<bbox>0 0 999 999</bbox>" }]
            })
            .to_string(),
            provider: None,
            created_at: None,
        })
        .unwrap();

        let r = db.list_prompted_assets(None).unwrap();
        assert_eq!(r.len(), 1);
        let sections = r[0].sections.as_ref().unwrap();
        assert_eq!(
            sections
                .iter()
                .map(|s| s.title.as_str())
                .collect::<Vec<_>>(),
            vec!["光影", "标注"],
            "标注维度应追加在 caption sections 之后"
        );
    }

    #[test]
    fn rename_and_delete_folder_guard_root_and_null_assets() {
        let db = db();
        let fid = Ulid::new().to_string();
        db.create_folder(&fid, "临时", None).unwrap();

        let aid = Ulid::new().to_string();
        db.insert_asset(&Asset {
            id: aid.clone(),
            name: "x".into(),
            ext: Some("png".into()),
            origin_path: None,
            store_path: None,
            thumb_path: None,
            size: Some(0),
            width: Some(1),
            height: Some(1),
            duration: Some(0.0),
            phash: None,
            colors: None,
            rating: Some(0),
            source: Some("imported".into()),
            source_url: None,
            folder_id: Some(fid.clone()),
            created_at: Some(0),
            file_mtime: Some(0),
            generation_session_id: None,
            reference_count: 0,
            library_hidden: false,
        })
        .unwrap();

        // rename 改名生效。
        db.rename_folder(&fid, "改名后").unwrap();
        assert_eq!(db.get_folder(&fid).unwrap().unwrap().name, "改名后");

        // root 受保护：改名/删除都不生效（名仍「全部」、行仍在）。
        db.rename_folder("root", "hack").unwrap();
        assert_eq!(db.get_folder("root").unwrap().unwrap().name, "全部");
        db.delete_folder("root").unwrap();
        assert!(db.get_folder("root").unwrap().is_some());

        // 删普通夹：夹消失，素材 folder_id 被 FK 置 NULL（回到「全部」）。
        db.delete_folder(&fid).unwrap();
        assert!(db.get_folder(&fid).unwrap().is_none());
        let a = db.get_asset(&aid).unwrap().unwrap();
        assert!(
            a.folder_id.is_none(),
            "删夹后素材应回全部（folder_id NULL）"
        );
    }

    #[test]
    fn tags_get_or_create_idempotent_and_source_isolated() {
        let db = db();
        // get_or_create 幂等（同名返回同 id；seed 已有「风景」也走查同一行）
        let id1 = db.get_or_create_tag("风景", "auto").unwrap();
        let id2 = db.get_or_create_tag("风景", "auto").unwrap();
        assert_eq!(id1, id2);

        let aid = put_asset(&db, "x");
        let auto_id = db.get_or_create_tag("风景", "auto").unwrap();
        db.set_asset_tags(&aid, &[auto_id], "auto").unwrap();
        let manual_id = db.get_or_create_tag("我的收藏", "manual").unwrap();
        db.set_asset_tags(&aid, &[manual_id], "manual").unwrap();

        assert!(db.has_auto_tag(&aid).unwrap());
        let names: Vec<String> = db
            .list_asset_tags(&aid)
            .unwrap()
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert!(names.contains(&"风景".to_string()));
        assert!(names.contains(&"我的收藏".to_string()));

        // 重设 auto（换类别）不应误删 manual
        let auto2 = db.get_or_create_tag("人像", "auto").unwrap();
        db.set_asset_tags(&aid, &[auto2], "auto").unwrap();
        let names: Vec<String> = db
            .list_asset_tags(&aid)
            .unwrap()
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert!(!names.contains(&"风景".to_string()), "旧 auto 应被替换");
        assert!(names.contains(&"人像".to_string()));
        assert!(
            names.contains(&"我的收藏".to_string()),
            "manual 不应被 auto 操作误删"
        );
    }

    #[test]
    fn list_assets_smart_tag_prefix_filters() {
        let db = db();
        let a1 = put_asset(&db, "有标签");
        let _a2 = put_asset(&db, "无标签");
        let tid = db.get_or_create_tag("风景", "auto").unwrap();
        db.set_asset_tags(&a1, &[tid], "auto").unwrap();

        let r = db.list_assets_smart("tag:风景", None, 100, 0).unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].id, a1);
        // 未知标签 → 空（不是返回全部）
        assert_eq!(
            db.list_assets_smart("tag:不存在", None, 100, 0)
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn list_tags_with_count_only_returns_used() {
        let db = db();
        let a1 = put_asset(&db, "x");
        let tid = db.get_or_create_tag("风景", "auto").unwrap();
        db.set_asset_tags(&a1, &[tid], "auto").unwrap();
        // 另建一个 auto tag 但不关联任何资产 → 不出现（HAVING count>0）
        let _ = db.get_or_create_tag("静物", "auto").unwrap();

        let counts = db.list_tags_with_count("auto", None).unwrap();
        assert_eq!(
            counts.len(),
            1,
            "只有被用到的 auto tag 才出现（seed 其余 count=0）"
        );
        assert_eq!(counts[0].name, "风景");
        assert_eq!(counts[0].count, 1);
    }

    #[test]
    fn collection_roundtrip_and_guards() {
        let db = db();
        let a1 = put_asset_at(&db, "a1", 1);
        let a2 = put_asset_at(&db, "a2", 2);
        let c1 = Ulid::new().to_string();
        let c2 = Ulid::new().to_string();
        db.create_collection(&c1, "收藏 A").unwrap();
        db.create_collection(&c2, "收藏 B").unwrap();

        let collections = db.list_collections().unwrap();
        assert_eq!(collections.len(), 2);
        assert!(collections
            .iter()
            .all(|f| f.kind.as_deref() == Some("collection")));

        // 幂等：重复收藏不产生重复行。
        db.add_asset_to_collection(&a1, &c1).unwrap();
        db.add_asset_to_collection(&a1, &c1).unwrap();
        db.add_asset_to_collection(&a1, &c2).unwrap();
        let linked = db.list_collections_for_asset(&a1).unwrap();
        assert_eq!(linked.len(), 2);

        // collection 查询只返回关联资产，并按 created_at DESC。
        db.add_asset_to_collection(&a2, &c1).unwrap();
        let assets = db.list_assets_by_collection(&c1, None, 100, 0).unwrap();
        let ids: Vec<&str> = assets.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, vec![a2.as_str(), a1.as_str()]);

        // 普通文件夹不能作为收藏目标（trigger 防误用）。
        let fid = Ulid::new().to_string();
        db.create_folder(&fid, "普通夹", None).unwrap();
        assert!(db.add_asset_to_collection(&a1, &fid).is_err());

        // 删除收藏夹只清关系，不删素材。
        db.delete_folder(&c1).unwrap();
        assert!(db.get_asset(&a1).unwrap().is_some());
        assert_eq!(
            db.list_assets_by_collection(&c1, None, 100, 0)
                .unwrap()
                .len(),
            0
        );
        assert_eq!(db.list_collections_for_asset(&a1).unwrap().len(), 1);

        // 删除素材清理收藏关系。
        db.delete_asset(&a1).unwrap();
        assert!(db.list_collections_for_asset(&a1).unwrap().is_empty());
    }

    #[test]
    fn preset_crud_roundtrip() {
        let db = db();
        db.create_preset("p1", "用途B", "body-b").unwrap();
        db.create_preset("p2", "用途A", "body-a").unwrap();

        // list 按 name 排序（用途A < 用途B）。
        let list = db.list_presets().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].name, "用途A");
        assert_eq!(list[1].body, "body-b");

        // update 改 name + body。
        db.update_preset("p1", "用途C", "body-c").unwrap();
        let p1 = db
            .list_presets()
            .unwrap()
            .into_iter()
            .find(|p| p.id == "p1")
            .unwrap();
        assert_eq!(p1.name, "用途C");
        assert_eq!(p1.body, "body-c");

        // delete。
        db.delete_preset("p2").unwrap();
        assert_eq!(db.list_presets().unwrap().len(), 1);
    }

    #[test]
    fn project_scope_intersects_library_queries() {
        let db = db();
        let in_project = put_asset_at(&db, "cyberpunk-project", 2);
        let outside = put_asset_at(&db, "cyberpunk-global", 1);
        db.create_project("p1", "P1", "/tmp/p1", "/tmp/p1", "user")
            .unwrap();
        db.add_assets_to_project("p1", std::slice::from_ref(&in_project))
            .unwrap();

        assert_eq!(db.count_assets(None).unwrap(), 2);
        assert_eq!(db.count_assets(Some("p1")).unwrap(), 1);
        assert_eq!(
            db.list_assets(None, Some("p1"), 100, 0).unwrap()[0].id,
            in_project
        );
        let search = db.search_assets("cyberpunk", Some("p1"), 100).unwrap();
        assert_eq!(search.len(), 1);
        assert_eq!(search[0].id, in_project);
        assert_ne!(outside, in_project);
    }

    #[test]
    fn hide_in_projects_filters_global_queries() {
        let db = db();
        let in_project = put_asset_at(&db, "cyberpunk-project", 2);
        let outside = put_asset_at(&db, "cyberpunk-global", 1);
        db.create_project("p1", "P1", "/tmp/p1", "/tmp/p1", "user")
            .unwrap();
        db.add_assets_to_project("p1", std::slice::from_ref(&in_project))
            .unwrap();

        // 全局视图 + hide：只剩未入项目的素材（list / count / search / smart / color）。
        let list = db.list_assets_ex(None, None, true, 100, 0).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, outside);
        assert_eq!(db.count_assets_ex(None, true).unwrap(), 1);
        let search = db.search_assets_ex("cyberpunk", None, true, 100).unwrap();
        assert_eq!(search.len(), 1);
        assert_eq!(search[0].id, outside);
        let smart = db.list_assets_smart_ex("", None, true, 100, 0).unwrap();
        assert_eq!(smart.len(), 1);
        assert_eq!(smart[0].id, outside);

        // 项目视图不受 hide 影响：仍显示项目素材。
        let list = db.list_assets_ex(None, Some("p1"), true, 100, 0).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, in_project);
        assert_eq!(db.count_assets_ex(Some("p1"), true).unwrap(), 1);

        // hide=false：行为与旧签名一致（全局 2 / 项目 1）。
        assert_eq!(
            db.list_assets_ex(None, None, false, 100, 0).unwrap().len(),
            2
        );
        assert_eq!(db.count_assets_ex(None, false).unwrap(), 2);
    }

    #[test]
    fn asset_colors_set_idempotent_and_palette_and_folder_filter() {
        let db = db();
        let a1 = put_asset(&db, "红图"); // put_asset 返回 id(String)
        let a2 = put_asset(&db, "蓝图");

        // a1 放进一个夹（测 folder + color 叠加）
        let fid = "01TESTCOLORFOLDER".to_string();
        db.create_folder(&fid, "色夹", None).unwrap();
        db.set_assets_folder(&[a1.clone()], &fid).unwrap();

        // set 桶（幂等：重复跑不重复）
        db.set_asset_colors(&a1, &["red", "orange"]).unwrap();
        db.set_asset_colors(&a1, &["red", "orange"]).unwrap();
        db.set_asset_colors(&a2, &["blue"]).unwrap();

        // palette_overview：3 桶，hex 从 BUCKETS 注入
        let pal = db.palette_overview(None).unwrap();
        assert_eq!(pal.len(), 3);
        let red = pal.iter().find(|c| c.key == "red").unwrap();
        assert_eq!(red.count, 1);
        assert_eq!(red.hex, "#D92424");

        // 全库 red → a1
        let reds = db.list_assets_by_color(None, None, "red", 100, 0).unwrap();
        assert_eq!(reds.len(), 1);
        assert_eq!(reds[0].id, a1);

        // 带文件夹：色夹里 blue → 空（a2 不在夹）；色夹里 red → a1
        assert!(db
            .list_assets_by_color(Some(&fid), None, "blue", 100, 0)
            .unwrap()
            .is_empty());
        let in_folder = db
            .list_assets_by_color(Some(&fid), None, "red", 100, 0)
            .unwrap();
        assert_eq!(in_folder.len(), 1);
        assert_eq!(in_folder[0].id, a1);
    }
}
