//! 项目 workspace：登记项目、维护素材多对多成员关系与当前采集项目上下文。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use crate::core::ingest;
use crate::core::library::{delete_asset_files, Asset};
use crate::core::material_catalog::{IMAGE, PROJECT_VISIBLE};
use crate::core::paths::LibraryPaths;
use crate::db::Database;
use crate::error::{AppError, AppResult};

fn is_bowerbird_temporary_origin(path: &str) -> bool {
    let normalized = path.replace('\\', "/").to_ascii_lowercase();
    [
        "bowerbird-upload-",
        "bowerbird-cloud-",
        "bowerbird-dreamina-",
    ]
    .iter()
    .any(|prefix| {
        normalized.contains(&format!("/temp/{prefix}"))
            || normalized.contains(&format!("/tmp/{prefix}"))
            || ((normalized.starts_with("/var/folders/")
                || normalized.starts_with("/private/var/folders/"))
                && normalized.contains(&format!("/t/{prefix}")))
    })
}

fn asset_can_move_out(source: Option<&str>, origin_path: Option<&str>) -> bool {
    source != Some("extension")
        && origin_path.is_some_and(|path| !is_bowerbird_temporary_origin(path))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub workspace_path: String,
    pub created_at: i64,
    pub asset_count: i64,
    pub kind: String,
    pub title_source: String,
    pub updated_at: i64,
    pub last_opened_at: i64,
    pub archived_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectCreateResult {
    pub project: Project,
    pub imported_count: usize,
    pub member_count: usize,
}

#[derive(Debug, Serialize)]
pub struct ProjectAssetMoveResult {
    pub changed: usize,
}

#[derive(Debug, Default, Serialize)]
pub struct ProjectCover {
    pub asset_count: i64,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectDeleteResult {
    pub cleanup_pending: Vec<String>,
    pub removed_members: usize,
    pub deleted_assets: usize,
    pub preserved_shared: usize,
    pub moved_assets: usize,
    pub failed_moves: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectDeleteImpact {
    pub physical: super::project_deletion::ExclusiveDeleteImpact,
    pub project_asset_count: i64,
    pub thread_count: i64,
    pub node_count: i64,
    pub running_generation_count: i64,
    pub running_agent_count: i64,
    pub pending_agent_results: Vec<PendingAgentResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingAgentResult {
    pub run_id: String,
    pub created_at: i64,
}

/// 「更新项目文件」结果：本次新加入项目的素材数（0 = 文件夹没有新素材）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectRefreshResult {
    pub added_count: usize,
}

/// 删除项目时对独占素材（不被其他项目引用）的处理方式；共享素材永远保留。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectDeleteMode {
    /// 只删项目关系，素材全部留在全局。
    Keep,
    /// 独占素材文件移回 workspace 文件夹后删除资产行（不进全局、不物理删除）。
    MoveOut,
    /// 独占素材连同行一起物理删除。
    DeleteExclusive,
}

/// 右键单素材删除三选项（与「删除项目」语义对齐）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssetDeleteMode {
    /// 仅移出当前项目（素材留在全局）；非项目内时等价于 `Keep` 无操作。
    Keep,
    /// 文件移回原始位置（origin_path）并删资产行；同项目的独占素材直接删除。
    MoveOut,
    /// 从全局及所有项目物理删除（删文件 + 删行 + 级联清理）。
    Delete,
}

const PROJECT_RUNNING_GENERATION_COUNT_SQL: &str =
    "SELECT COUNT(*) FROM task_queue WHERE project_id=?1 AND status IN ('queued','running')";

// Unfinished states are counted for impact reporting, never a deletion veto.
// A succeeded + accepted run is
// unfinished until the whole artifact group has its local durable-ingest checkpoint. A primary
// final_asset_id alone can be written before later artifacts finish projecting/acknowledging.
pub(crate) const PROJECT_PENDING_AGENT_RESULT_SQL: &str =
    "status='succeeded' AND feedback_action='accept' AND (\
          final_asset_id IS NULL OR \
          COALESCE(json_extract(snapshot_json,'$._bowerbirdAgentIngestV1.schemaVersion'),0) != 1 OR \
          COALESCE(json_extract(snapshot_json,'$._bowerbirdAgentIngestV1.fingerprint'),'') = '' OR \
          json_extract(snapshot_json,'$._bowerbirdAgentIngestV1.completedAt') IS NULL\
       )";

pub(super) fn pending_agent_results(conn: &rusqlite::Connection, project: &str) -> AppResult<Vec<PendingAgentResult>> {
    let mut statement = conn.prepare(&format!(
        "SELECT run_id,created_at FROM cloud_agent_runs WHERE project_id=?1 AND ({PROJECT_PENDING_AGENT_RESULT_SQL}) ORDER BY created_at,run_id"
    ))?;
    let rows = statement.query_map([project], |row| Ok(PendingAgentResult { run_id: row.get(0)?, created_at: row.get(1)? }))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

fn project_unfinished_work_counts(
    conn: &rusqlite::Connection,
    project_id: &str,
) -> AppResult<(i64, i64)> {
    let running_generation_count: i64 =
        conn.query_row(PROJECT_RUNNING_GENERATION_COUNT_SQL, [project_id], |row| {
            row.get(0)
        })?;
    let running_agent_count: i64 =
        conn.query_row(&format!("SELECT COUNT(*) FROM cloud_agent_runs WHERE project_id=?1 AND (status NOT IN ('succeeded','failed','cancelled') OR ({PROJECT_PENDING_AGENT_RESULT_SQL}))"), [project_id], |row| {
            row.get(0)
        })?;
    let local_agent_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM local_agent_runs WHERE project_id=?1 AND status NOT IN ('succeeded','failed','cancelled')",
        [project_id], |row| row.get(0),
    )?;
    let workflow_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM canvas_workflows WHERE project_id=?1 AND (json_extract(document_json,'$.run.status') IN ('running','waiting') OR EXISTS (SELECT 1 FROM json_each(document_json,'$.runs') WHERE json_extract(value,'$.status') IN ('running','waiting')))",
        [project_id], |row| row.get(0),
    )?;
    let chat_count: i64 = conn.query_row("SELECT COUNT(*) FROM local_chat_conversations WHERE project_id=?1 AND status IN ('running','stopping')",[project_id],|row|row.get(0))?;
    Ok((
        running_generation_count + workflow_count,
        running_agent_count + local_agent_count + chat_count,
    ))
}

pub(super) fn discard_project_pending_results(conn: &rusqlite::Connection, project: &str) -> AppResult<()> {
    // Local abandonment, not a fabricated remote cancellation or successful ingest.
    // Committed with project deletion; rollback preserves the original records.
    conn.execute(&format!(
        "UPDATE cloud_agent_runs SET snapshot_json=json_set(snapshot_json,'$._bowerbirdResultAbandonedV1',json_object('reason','project_deleted','projectId',?1,'abandonedAt',unixepoch())) WHERE project_id=?1 AND (status NOT IN ('succeeded','failed','cancelled') OR ({PROJECT_PENDING_AGENT_RESULT_SQL}))"
    ), [project])?;
    // FK actions detach the indexed owner; recovery also reads the serialized job.
    conn.execute("UPDATE task_queue SET payload=json_set(payload,'$.project_id',NULL,'$.thread_id',NULL,'$.creative_session_id',NULL) WHERE project_id=?1 AND kind='generation' AND json_valid(payload)", [project])?;
    Ok(())
}

/// 单素材删除结果（前端消息提示用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssetDeleteResult {
    /// 实际从中央库删除的资产数（keep 为 0）。
    pub deleted_assets: usize,
    /// keep 模式：从当前项目移出的成员关系数。
    pub removed_members: usize,
    /// move_out 模式：成功移回原始位置的文件数。
    pub moved_files: usize,
    /// move_out 模式：移回失败的原始路径（素材保留在全局）。
    pub failed_moves: Vec<String>,
}

/// 移出目的地文件名：素材名净化（Windows 非法字符 → `_`），空则回退 store 文件名（ulid）；
/// 重名时追加资产 id 前缀防覆盖。
fn move_destination(workspace: &Path, name: &str, store_path: &Path, id: &str) -> PathBuf {
    let ext = store_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let stem: String = name
        .chars()
        .map(|c| {
            if "\\/:*?\"<>|".contains(c) || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let stem = stem.trim();
    let fallback = store_path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("asset");
    let base = if stem.is_empty() { fallback } else { stem };
    let file_name = |stem: &str| {
        if ext.is_empty() {
            stem.to_string()
        } else {
            format!("{stem}.{ext}")
        }
    };
    let candidate = workspace.join(file_name(base));
    if !candidate.exists() {
        return candidate;
    }
    let suffix: String = id.chars().take(8).collect();
    workspace.join(file_name(&format!("{base}-{suffix}")))
}

/// 移动文件：优先 rename；跨卷失败时 copy + 删除源。目标已存在则报错（不覆盖用户文件）。
fn move_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    if dst.exists() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            format!("destination exists: {}", dst.display()),
        ));
    }
    match std::fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(_) => {
            std::fs::copy(src, dst)?;
            std::fs::remove_file(src)
        }
    }
}

/// 浏览器扩展没有 WebView invoke 参数，靠该状态读取当前项目。
/// 显式导入/生成仍由前端把 project_id 快照随命令传入。
#[derive(Clone, Default)]
pub struct ActiveProjectContext(Arc<Mutex<Option<String>>>);

impl ActiveProjectContext {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self) -> Option<String> {
        self.0.lock().unwrap().clone()
    }

    pub fn set(&self, project_id: Option<String>) {
        *self.0.lock().unwrap() = project_id;
    }
}

fn project_from_row(row: &rusqlite::Row) -> rusqlite::Result<Project> {
    // Migration 0021 used creation time independently for each missing timestamp.
    let created_at = row.get("created_at")?;
    Ok(Project {
        id: row.get("id")?,
        name: row.get("name")?,
        workspace_path: row.get("workspace_path")?,
        created_at,
        asset_count: row.get("asset_count")?,
        kind: row.get("kind")?,
        title_source: row.get("title_source")?,
        updated_at: row.get::<_, Option<i64>>("updated_at")?.unwrap_or(created_at),
        last_opened_at: row.get::<_, Option<i64>>("last_opened_at")?.unwrap_or(created_at),
        archived_at: row.get("archived_at")?,
    })
}

// System identity is independent of the editable title and never inferred from a name match.
const QUICK_GENERATION_WORKSPACE_KEY: &str = "system:quick-generation";

fn quick_generation_project_id(
    tx: &rusqlite::Transaction<'_>,
    workspace_for: impl FnOnce(&str, &str) -> AppResult<String>,
) -> AppResult<String> {
    if let Some(id) = tx.query_row(
        "SELECT id FROM projects WHERE workspace_key=?1",
        [QUICK_GENERATION_WORKSPACE_KEY],
        |row| row.get::<_, String>(0),
    ).optional()? {
        return Ok(id);
    }
    let id = ulid::Ulid::new().to_string();
    let name = "快速生成";
    let workspace = workspace_for(&id, name)?;
    tx.execute(
        "INSERT INTO projects (id,name,workspace_path,workspace_key,kind,created_at,title_source,updated_at,last_opened_at) \
         VALUES (?1,?2,?3,?4,'blank',strftime('%s','now'),'manual',strftime('%s','now'),strftime('%s','now'))",
        rusqlite::params![id, name, workspace, QUICK_GENERATION_WORKSPACE_KEY],
    )?;
    Ok(id)
}

impl Database {
    /// Resolve the frozen target at submission time without changing the active workspace.
    pub fn prepare_library_generation_project(
        &self,
        project_id: Option<&str>,
        workspace_for: impl FnOnce(&str, &str) -> AppResult<String>,
    ) -> AppResult<Project> {
        let conn = self.conn.lock().unwrap();
        let tx = rusqlite::Transaction::new_unchecked(&conn, rusqlite::TransactionBehavior::Immediate)?;
        let id = match project_id {
            Some(id) => id.to_string(),
            None => quick_generation_project_id(&tx, workspace_for)?,
        };
        let project = tx.query_row(
            "SELECT p.*, COUNT(pa.asset_id) AS asset_count FROM projects p \
             LEFT JOIN project_assets pa ON pa.project_id=p.id AND pa.asset_id IN (SELECT id FROM assets WHERE library_hidden=0) \
             WHERE p.id=?1 GROUP BY p.id",
            [&id], project_from_row,
        ).optional()?.ok_or_else(|| AppError::Other("所选项目已不存在，请重新选择项目".into()))?;
        if project.archived_at.is_some() {
            return Err(AppError::Other("项目已归档，请选择其他项目".into()));
        }
        tx.execute(
            "INSERT OR IGNORE INTO project_canvases (project_id,draft_json,created_at,updated_at) \
             VALUES (?1,'{\"schema_version\":1}',strftime('%s','now'),strftime('%s','now'))",
            [&id],
        )?;
        tx.commit()?;
        Ok(project)
    }

    pub fn project_delete_impact(&self, project_id: &str) -> AppResult<ProjectDeleteImpact> {
        let conn = self.conn.lock().unwrap();
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)",
            [project_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(AppError::NotFound(format!("project {project_id}")));
        }
        let count = |sql: &str| -> AppResult<i64> {
            Ok(conn.query_row(sql, [project_id], |row| row.get(0))?)
        };
        let (running_generation_count, running_agent_count) =
            project_unfinished_work_counts(&conn, project_id)?;
        Ok(ProjectDeleteImpact {
            physical: Default::default(),
            project_asset_count: count("SELECT COUNT(*) FROM project_assets WHERE project_id=?1")?,
            thread_count: count("SELECT COUNT(*) FROM creative_threads WHERE project_id=?1")?,
            node_count: count("SELECT COUNT(*) FROM canvas_nodes WHERE project_id=?1")?,
            running_generation_count,
            running_agent_count,
            pending_agent_results: pending_agent_results(&conn, project_id)?,
        })
    }

    pub fn create_project(
        &self,
        id: &str,
        name: &str,
        workspace_path: &str,
        workspace_key: &str,
        kind: &str,
    ) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO projects (id, name, workspace_path, workspace_key, kind, created_at, title_source, updated_at, last_opened_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, strftime('%s','now'), 'manual', strftime('%s','now'), strftime('%s','now'))",
            rusqlite::params![id, name, workspace_path, workspace_key, kind],
        )?;
        Ok(())
    }

    pub fn project_covers(&self) -> AppResult<std::collections::HashMap<String, ProjectCover>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(&format!(
            "WITH members AS (
                SELECT pa.project_id, pa.asset_id, pa.created_at,
                    COALESCE(NULLIF(a.thumb_path,''), CASE WHEN {IMAGE} THEN NULLIF(a.store_path,'') END) AS path
                FROM project_assets pa JOIN assets a ON a.id=pa.asset_id
                JOIN projects p ON p.id=pa.project_id
                WHERE p.archived_at IS NULL AND a.library_hidden=0 AND {PROJECT_VISIBLE}
            ), ranked AS (
                SELECT project_id, path, COUNT(*) OVER (PARTITION BY project_id) AS asset_count,
                    ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY path IS NULL, created_at DESC, asset_id) AS position
                FROM members
            )
            SELECT project_id, asset_count, path FROM ranked WHERE position<=3 ORDER BY project_id, position"
        ))?;
        let mut covers = std::collections::HashMap::<String, ProjectCover>::new();
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let cover = covers.entry(row.get(0)?).or_default();
            cover.asset_count = row.get(1)?;
            if let Some(path) = row.get(2)? {
                cover.paths.push(path);
            }
        }
        Ok(covers)
    }

    pub fn list_projects(&self) -> AppResult<Vec<Project>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT p.id, p.name, p.workspace_path, p.created_at, p.kind, p.title_source, p.updated_at, p.last_opened_at, p.archived_at, COUNT(pa.asset_id) AS asset_count \
             FROM projects p LEFT JOIN project_assets pa ON pa.project_id = p.id AND pa.asset_id IN (SELECT id FROM assets WHERE library_hidden=0) \
             WHERE p.archived_at IS NULL GROUP BY p.id ORDER BY COALESCE(p.last_opened_at, p.created_at) DESC, p.created_at DESC, p.id DESC",
        )?;
        let rows = stmt.query_map([], project_from_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_project(&self, id: &str) -> AppResult<Option<Project>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT p.id, p.name, p.workspace_path, p.created_at, p.kind, p.title_source, p.updated_at, p.last_opened_at, p.archived_at, COUNT(pa.asset_id) AS asset_count \
             FROM projects p LEFT JOIN project_assets pa ON pa.project_id = p.id AND pa.asset_id IN (SELECT id FROM assets WHERE library_hidden=0) \
             WHERE p.id = ?1 GROUP BY p.id",
            rusqlite::params![id],
            project_from_row,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn add_assets_to_project(
        &self,
        project_id: &str,
        asset_ids: &[String],
    ) -> AppResult<usize> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)",
            rusqlite::params![project_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(AppError::NotFound(format!("project {project_id}")));
        }
        let mut added = 0;
        for asset_id in asset_ids {
            added += tx.execute(
                "INSERT OR IGNORE INTO project_assets (project_id, asset_id, created_at) \
                 VALUES (?1, ?2, strftime('%s','now'))",
                rusqlite::params![project_id, asset_id],
            )?;
        }
        // Explicit library membership makes indexed local references visible;
        // hidden generation/layer intermediates retain their existing policy.
        for asset_id in asset_ids {
            tx.execute("UPDATE external_assets SET library_member=1 WHERE asset_id=?1", [asset_id])?;
            tx.execute(
                "UPDATE assets SET library_hidden=0 WHERE id=?1 AND id IN (SELECT asset_id FROM external_assets)",
                [asset_id],
            )?;
        }
        tx.commit()?;
        Ok(added)
    }

    /// Move library membership while retaining each canvas instance and its creative history.
    pub fn move_assets_to_project(
        &self,
        source_project_id: Option<&str>,
        target_project_id: &str,
        asset_ids: &[String],
    ) -> AppResult<ProjectAssetMoveResult> {
        if source_project_id == Some(target_project_id) {
            return Err(AppError::Other("请选择与来源不同的目标项目".into()));
        }
        let ids: std::collections::BTreeSet<_> = asset_ids.iter().collect();
        if ids.is_empty() {
            return Err(AppError::Other("请先选择要移动的素材".into()));
        }
        let selection = serde_json::to_string(&ids)?;
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        for project_id in [Some(target_project_id), source_project_id].into_iter().flatten() {
            let available: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1 AND archived_at IS NULL)",
                [project_id], |row| row.get(0),
            )?;
            if !available {
                return Err(AppError::Other("所选项目已不存在或已归档，请重新选择项目".into()));
            }
        }
        let (available, changed): (usize, usize) = tx.query_row(
            "SELECT COUNT(*), COUNT(*) FILTER (WHERE a.library_hidden<>0 OR e.library_member=0
               OR target.asset_id IS NULL OR source.asset_id IS NOT NULL)
             FROM json_each(?1) s JOIN assets a ON a.id=s.value
             LEFT JOIN external_assets e ON e.asset_id=a.id
             LEFT JOIN project_assets target ON target.project_id=?2 AND target.asset_id=a.id
             LEFT JOIN project_assets source ON source.project_id=?3 AND source.asset_id=a.id
             WHERE NOT EXISTS(SELECT 1 FROM trashed_asset_originals t WHERE t.asset_id=a.id)
               AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals m WHERE m.asset_id=a.id)",
            rusqlite::params![selection, target_project_id, source_project_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if available != ids.len() {
            return Err(AppError::Other("部分素材已移除或清理，请刷新后重新选择".into()));
        }
        tx.execute(
            "INSERT INTO project_assets(project_id,asset_id,created_at)
             SELECT ?2,value,strftime('%s','now') FROM json_each(?1) WHERE true
             ON CONFLICT(project_id,asset_id) DO NOTHING",
            rusqlite::params![selection, target_project_id],
        )?;
        // Explicit placement in a project library also restores a canvas-only asset to browsing.
        // The external visibility trigger requires library_member before changing library_hidden.
        tx.execute("UPDATE external_assets SET library_member=1 WHERE library_member=0
            AND asset_id IN (SELECT value FROM json_each(?1))", [&selection])?;
        tx.execute("UPDATE assets SET library_hidden=0 WHERE library_hidden=1
            AND id IN (SELECT value FROM json_each(?1))", [&selection])?;
        if let Some(source) = source_project_id {
            tx.execute("DELETE FROM project_assets WHERE project_id=?2
                AND asset_id IN (SELECT value FROM json_each(?1))", rusqlite::params![selection, source])?;
        }
        tx.commit()?;
        Ok(ProjectAssetMoveResult { changed })
    }

    pub fn remove_assets_from_project(
        &self,
        project_id: &str,
        asset_ids: &[String],
        remove_canvas_instances: bool,
    ) -> AppResult<usize> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let mut removed = 0;
        for asset_id in asset_ids {
            if remove_canvas_instances {
                super::project_canvas::hide_empty_generation_cards_for_asset(&tx, asset_id, Some(project_id))?;
                super::project_canvas::hide_asset_canvas_nodes(&tx, asset_id, Some(project_id))?;
            }
            removed += tx.execute(
                "DELETE FROM project_assets WHERE project_id = ?1 AND asset_id = ?2",
                rusqlite::params![project_id, asset_id],
            )?;
        }
        tx.commit()?;
        Ok(removed)
    }

    pub fn delete_project(
        &self,
        project_id: &str,
        mode: ProjectDeleteMode,
    ) -> AppResult<ProjectDeleteResult> {
        if mode == ProjectDeleteMode::DeleteExclusive {
            return Err(AppError::Other(
                "物理删除需要文件影响确认，请使用 delete_project_exclusive".into(),
            ));
        }
        let conn = self.conn.lock().unwrap();
        // Abandon pending delivery and detach execution records in the deletion transaction.
        let tx = conn.unchecked_transaction()?;
        let (workspace_path, kind): (String, String) = tx
            .query_row(
                "SELECT workspace_path, kind FROM projects WHERE id = ?1",
                rusqlite::params![project_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| AppError::NotFound(format!("project {project_id}")))?;
        discard_project_pending_results(&tx, project_id)?;
        // 预置项目（如「欢迎来到园丁鸟」）：workspace_path 是虚拟值，无真实目录可移出，
        // 成员素材（source='sample'）应留全局供未来按 source 清理。强制 Keep 语义，忽略传入 mode。
        // 空白项目（kind="blank"）没有 workspace，「移出」无处可移（MoveOut 会把文件移到相对
        // 路径），同样降级 Keep；Keep / DeleteExclusive 语义不变。
        let mode = match (kind.as_str(), mode) {
            ("builtin", _) => ProjectDeleteMode::Keep,
            ("blank", ProjectDeleteMode::MoveOut) => ProjectDeleteMode::Keep,
            (_, mode) => mode,
        };

        let members: Vec<(String, String, Option<String>, Option<String>, bool)> = {
            let mut stmt = tx.prepare(
                "SELECT a.id, a.name, a.store_path, a.thumb_path, EXISTS(\
                   SELECT 1 FROM project_assets other \
                   WHERE other.asset_id = a.id AND other.project_id != ?1\
                 ) OR EXISTS(SELECT 1 FROM connected_entries WHERE asset_id=a.id) AS shared \
                 FROM project_assets current JOIN assets a ON a.id = current.asset_id \
                 WHERE current.project_id = ?1 AND a.id NOT IN (SELECT asset_id FROM external_assets)",
            )?;
            let rows = stmt.query_map(rusqlite::params![project_id], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            out
        };

        let preserved_shared = members.iter().filter(|member| member.4).count();

        // 移出模式：先把独占素材文件移回 workspace（成功的才删行，失败的保留在全局），再统一删行删项目。
        if mode == ProjectDeleteMode::MoveOut {
            let workspace = PathBuf::from(&workspace_path);
            let mut moved_ids: Vec<String> = Vec::new();
            let mut moved_thumbs: Vec<Option<String>> = Vec::new();
            let mut failed_moves: Vec<String> = Vec::new();
            for (asset_id, name, store_path, thumb_path, shared) in &members {
                if *shared {
                    continue;
                }
                match store_path {
                    Some(store) => {
                        let src = PathBuf::from(store);
                        let dst = move_destination(&workspace, name, &src, asset_id);
                        match move_file(&src, &dst) {
                            Ok(()) => {
                                moved_ids.push(asset_id.clone());
                                moved_thumbs.push(thumb_path.clone());
                            }
                            Err(error) => {
                                tracing::warn!(
                                    "move asset {asset_id} out to {} failed: {error}",
                                    dst.display()
                                );
                                failed_moves.push(name.clone());
                            }
                        }
                    }
                    // 无实体文件的资产只删行。
                    None => moved_ids.push(asset_id.clone()),
                }
            }
            let moved_assets = moved_ids.len();
            let draft_files = super::library::draft_workspace_files(&tx, &moved_ids, None)?;
            for asset_id in &moved_ids {
                tx.execute(
                    "DELETE FROM assets WHERE id = ?1",
                    rusqlite::params![asset_id],
                )?;
            }
            tx.execute(
                "DELETE FROM projects WHERE id = ?1",
                rusqlite::params![project_id],
            )?;
            tx.commit()?;
            let cleanup_pending = super::library::cleanup_draft_workspace_files(&conn, &draft_files);
            drop(conn);

            // 缩略图是 Bowerbird 生成的中间产物，不随文件移出，直接删除。
            for thumb_path in moved_thumbs.into_iter().flatten() {
                delete_asset_files(None, Some(Path::new(&thumb_path)));
            }

            return Ok(ProjectDeleteResult {
                cleanup_pending,
                removed_members: members.len(),
                deleted_assets: 0,
                preserved_shared,
                moved_assets,
                failed_moves,
            });
        }

        tx.execute(
            "DELETE FROM projects WHERE id = ?1",
            rusqlite::params![project_id],
        )?;
        tx.commit()?;
        drop(conn);

        Ok(ProjectDeleteResult {
            cleanup_pending: Vec::new(),
            removed_members: members.len(),
            deleted_assets: 0,
            preserved_shared: members.len(),
            moved_assets: 0,
            failed_moves: Vec::new(),
        })
    }

    /// 单素材删除（右键菜单），三选项语义与「删除项目」对齐：
    /// - `Keep`：仅移出当前项目（素材留全局）。`project_id=None` 时无操作。
    /// - `MoveOut`：文件移回原始位置（origin_path）并删资产行；项目视图中的共享素材只移出
    ///   当前项目，中央素材库中的操作则从园丁鸟及全部项目移除。
    /// - `Delete`：从全局及所有项目物理删除。
    pub fn delete_asset_with_mode(
        &self,
        asset_id: &str,
        mode: AssetDeleteMode,
        project_id: Option<&str>,
    ) -> AppResult<AssetDeleteResult> {
        let conn = self.conn.lock().unwrap();
        // 直接在当前持有连接上取行（self.get_asset() 会再锁 conn，死锁）。
        let (name, origin_path, store_path, thumb_path, source): (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = conn
            .query_row(
                "SELECT name, origin_path, store_path, thumb_path, source FROM assets WHERE id = ?1",
                rusqlite::params![asset_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?
            .ok_or_else(|| AppError::NotFound(format!("asset {asset_id}")))?;

        if mode == AssetDeleteMode::MoveOut && conn.query_row("SELECT EXISTS(SELECT 1 FROM external_assets WHERE asset_id=?1)", [asset_id], |r| r.get::<_,bool>(0))? {
            return Err(AppError::Other("外部原图不由园丁鸟管理，请移除引用".into()));
        }
        if mode == AssetDeleteMode::MoveOut
            && !asset_can_move_out(source.as_deref(), origin_path.as_deref())
        {
            return Err(AppError::Other(
                "该素材没有可恢复的原始文件位置，请使用物理删除".into(),
            ));
        }

        // 共享判定只适用于项目视图。全局素材库没有“当前项目”可供只删一份关系；若把
        // project_id=None 代入 SQL，任何项目引用都会被误判为共享，最终既不删行也不删关系。
        let shared_in_other_project = if let Some(pid) = project_id {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM project_assets pa \
                     WHERE pa.asset_id = ?1 AND pa.project_id != ?2)",
                rusqlite::params![asset_id, pid],
                |r| r.get(0),
            )?
        } else {
            false
        };

        match mode {
            AssetDeleteMode::Keep => {
                // 仅移出当前项目：素材留全局。
                let mut removed_members = 0;
                if let Some(pid) = project_id {
                    let tx = conn.unchecked_transaction()?;
                    crate::core::project_canvas::hide_asset_canvas_nodes(&tx, asset_id, Some(pid))?;
                    removed_members = tx.execute(
                        "DELETE FROM project_assets WHERE project_id = ?1 AND asset_id = ?2",
                        rusqlite::params![pid, asset_id],
                    )?;
                    tx.commit()?;
                }
                Ok(AssetDeleteResult {
                    deleted_assets: 0,
                    removed_members,
                    moved_files: 0,
                    failed_moves: Vec::new(),
                })
            }
            AssetDeleteMode::Delete => {
                // 从全局及所有项目物理删除（删行删文件，成员关系由 ON DELETE CASCADE 清理）。
                drop(conn); // 先释放锁，delete_asset 内部会再拿锁（文件 IO 前 drop）。
                self.delete_asset(asset_id)?;
                Ok(AssetDeleteResult {
                    deleted_assets: 1,
                    removed_members: 0,
                    moved_files: 0,
                    failed_moves: Vec::new(),
                })
            }
            AssetDeleteMode::MoveOut => {
                if shared_in_other_project {
                    // 共享素材：仍被其它项目引用，不能从库删除，库内文件也不能动（行保留、
                    // 缩略图/详情页仍按 store_path 渲染）。只移出当前项目视图；原始文件在位
                    // 即算「已恢复」，原始文件不在时如实报告失败。
                    let mut removed_members = 0;
                    if let Some(pid) = project_id {
                        let tx = conn.unchecked_transaction()?;
                        crate::core::project_canvas::hide_asset_canvas_nodes(&tx, asset_id, Some(pid))?;
                        removed_members = tx.execute(
                            "DELETE FROM project_assets WHERE project_id = ?1 AND asset_id = ?2",
                            rusqlite::params![pid, asset_id],
                        )?;
                        tx.commit()?;
                    }
                    let origin_exists = origin_path
                        .as_deref()
                        .map(Path::new)
                        .is_some_and(|p| p.exists());
                    return Ok(AssetDeleteResult {
                        deleted_assets: 0,
                        removed_members,
                        moved_files: 0,
                        failed_moves: if origin_exists {
                            Vec::new()
                        } else {
                            vec![name.clone()]
                        },
                    });
                }

                // 独占素材的「移出园丁鸟」：把素材文件交回原始位置。原始位置优先取 origin_path；
                // 原文件已不在（被移动/删除，或扩展临时目录已清）时把库内文件移回 origin_path。
                let mut restored = false;
                let mut failed_moves = Vec::new();
                let mut moved_files = 0;
                if let Some(dst) = origin_path.as_deref().map(Path::new) {
                    if dst.exists() {
                        // 原文件仍在原始位置：素材已就位，库内只是副本，无需移动。
                        restored = true;
                    } else if let Some(src) = store_path.as_deref().map(Path::new) {
                        // 原文件已不在：把库内文件移回原始位置（move_file 目标不存在时才走到这里）。
                        match move_file(src, dst) {
                            Ok(()) => {
                                restored = true;
                                moved_files = 1;
                            }
                            Err(error) => {
                                tracing::warn!(
                                    "move asset {asset_id} back to {} failed: {error}",
                                    dst.display()
                                );
                                failed_moves.push(name.clone());
                            }
                        }
                    } else {
                        failed_moves.push(name.clone());
                    }
                } else {
                    failed_moves.push(name.clone());
                }

                // 恢复成功（或原文件本就在位）→ 从库删行，ON DELETE CASCADE 清掉全部项目关系。
                if restored {
                    if store_path.as_deref() == origin_path.as_deref() {
                        // 兼容旧库/迁移数据中 store_path 直接指向原文件的记录：只删 DB 与独立
                        // 缩略图，绝不能调用 delete_asset 把用户原文件一并物理删除。
                        let tx = conn.unchecked_transaction()?;
                        let draft_files = super::library::draft_workspace_files(&tx, &[asset_id.to_string()], None)?;
                        crate::core::project_canvas::hide_asset_canvas_nodes(&tx, asset_id, None)?;
                        tx.execute(
                            "DELETE FROM assets WHERE id = ?1",
                            rusqlite::params![asset_id],
                        )?;
                        tx.commit()?;
                        super::library::cleanup_draft_workspace_files(&conn, &draft_files);
                        let removable_thumb = thumb_path
                            .as_deref()
                            .filter(|path| Some(*path) != origin_path.as_deref());
                        drop(conn);
                        delete_asset_files(None, removable_thumb.map(Path::new));
                    } else {
                        drop(conn);
                        self.delete_asset(asset_id)?;
                    }
                    Ok(AssetDeleteResult {
                        deleted_assets: 1,
                        removed_members: 0,
                        moved_files,
                        failed_moves: Vec::new(),
                    })
                } else {
                    // 恢复失败：素材保留在全局，不删任何东西。
                    Ok(AssetDeleteResult {
                        deleted_assets: 0,
                        removed_members: 0,
                        moved_files,
                        failed_moves,
                    })
                }
            }
        }
    }
}

/// 「更新项目文件」：重新扫描项目 workspace 文件夹，把新增图片导入中央库并加入项目。
/// 约定 18 项目不监听文件夹，本函数只做**单向增量**——已导入过的文件（origin_path 命中）
/// 直接跳过：既省去全量重拷贝/重算 pHash，也避免低熵纯色图等不可去重文件被重复入库；
/// 文件夹里删掉的文件不动（刷新不删素材）。新文件走 [`ingest::ingest_file`]，视觉去重
/// 命中已有资产时只新增项目关系。返回（本次涉及的资产, 新增成员数），命令层据此触发
/// 自动分析（已有 caption 的资产内部会跳过）与结果提示。
pub fn refresh_workspace_assets(
    paths: &LibraryPaths,
    db: &Database,
    workspace: &Path,
    project_id: &str,
) -> AppResult<(Vec<Asset>, usize)> {
    let existing = db.list_origin_paths()?;
    let mut assets = Vec::new();
    for p in ingest::walk_media(workspace) {
        if existing.contains(p.to_string_lossy().as_ref()) {
            continue;
        }
        match ingest::ingest_file(paths, db, &p) {
            Ok(a) => assets.push(a),
            Err(e) => tracing::warn!("refresh ingest failed for {}: {e}", p.display()),
        }
    }
    // 文件夹里多个新文件视觉去重命中同一已有资产时按 id 归并。
    let mut unique = std::collections::HashMap::new();
    for asset in assets {
        unique.entry(asset.id.clone()).or_insert(asset);
    }
    let assets: Vec<_> = unique.into_values().collect();
    if assets.is_empty() {
        return Ok((assets, 0));
    }
    let ids: Vec<String> = assets.iter().map(|a| a.id.clone()).collect();
    let added = db.add_assets_to_project(project_id, &ids)?;
    Ok((assets, added))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::library::Asset;

    fn db() -> Database {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db
    }

    #[test]
    fn legacy_project_timestamps_survive_reopen_without_rewriting_rows() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("library.db");
        {
            let mut conn = rusqlite::Connection::open(&path).unwrap();
            crate::db::migrations::migrations().to_version(&mut conn, 65).unwrap();
            conn.execute_batch(
                "INSERT INTO projects(id,name,workspace_path,workspace_key,created_at,updated_at,last_opened_at) VALUES
                 ('legacy','legacy','a','a',30,90,NULL),
                 ('current','current','b','b',20,80,25),
                 ('unfilled','unfilled','c','c',10,NULL,NULL),
                 ('opened','opened','d','d',5,NULL,40);"
            ).unwrap();
        }
        for _ in 0..2 {
            let db = Database::open(&path).unwrap();
            db.migrate().unwrap();
            let projects = db.list_projects().unwrap();
            let order: Vec<_> = projects.iter().map(|p| p.id.as_str()).collect();
            assert_eq!(order, ["opened", "legacy", "current", "unfilled"]);
            for (listed, expected) in projects.iter().zip([(5, 40), (90, 30), (80, 25), (10, 10)]) {
                assert_eq!((listed.updated_at, listed.last_opened_at), expected);
                let same = db.get_project(&listed.id).unwrap().unwrap();
                assert_eq!((same.updated_at, same.last_opened_at), expected);
            }
            let untouched: i64 = db.conn.lock().unwrap().query_row(
                "SELECT count(*) FROM projects WHERE
                 (id='legacy' AND updated_at=90 AND last_opened_at IS NULL) OR
                 (id='unfilled' AND updated_at IS NULL AND last_opened_at IS NULL) OR
                 (id='opened' AND updated_at IS NULL AND last_opened_at=40)",
                [], |row| row.get(0)
            ).unwrap();
            assert_eq!(untouched, 3);
        }
    }

    fn prepare_quick_project(db: &Database) -> Project {
        db.prepare_library_generation_project(None, |id, _| Ok(format!("/tmp/{id}"))).unwrap()
    }

    #[test]
    fn library_generation_default_is_lazy_unique_and_not_matched_by_name() {
        let db = db();
        assert!(db.list_projects().unwrap().is_empty());
        db.create_project("user-project", "快速生成", "/tmp/user-project", "blank:user-project", "blank").unwrap();
        let first = prepare_quick_project(&db);
        let second = db.prepare_library_generation_project(None, |_, _| panic!("must reuse directory")).unwrap();
        assert_ne!(first.id, "user-project");
        assert_eq!(first.id, second.id);
        assert_eq!(first.name, "快速生成");
        assert_eq!(db.list_projects().unwrap().len(), 2);
        assert_eq!(db.get_project_canvas(&first.id).unwrap().unwrap().project_id, first.id);
        assert!(!db.title_canvas_project_from_first_prompt(&first.id, "a prompt").unwrap());
    }

    #[test]
    fn library_generation_default_survives_rename_and_recreates_after_delete() {
        let db = db();
        let first = prepare_quick_project(&db);
        db.rename_canvas_project(&first.id, "我的快速作品").unwrap();
        let renamed = prepare_quick_project(&db);
        assert_eq!(renamed.id, first.id);
        assert_eq!(renamed.name, "我的快速作品");
        db.delete_project(&first.id, ProjectDeleteMode::Keep).unwrap();
        let replacement = prepare_quick_project(&db);
        assert_ne!(replacement.id, first.id);
        assert_eq!(replacement.name, "快速生成");
        assert!(db.get_project_canvas(&first.id).unwrap().is_none());
    }

    #[test]
    fn library_generation_selected_project_preserves_draft_and_rejects_missing() {
        let db = db();
        put_project(&db, "selected");
        db.ensure_project_canvas("selected").unwrap();
        let draft = r#"{"schema_version":1,"composer":{"text":"keep me"}}"#;
        db.update_project_canvas_draft("selected", draft).unwrap();
        let selected = db.prepare_library_generation_project(Some("selected"), |_, _| panic!("must not create directory")).unwrap();
        assert_eq!(selected.id, "selected");
        assert_eq!(db.get_project_canvas("selected").unwrap().unwrap().draft_json, draft);
        for missing in ["", "deleted"] {
            assert!(db.prepare_library_generation_project(Some(missing), |_, _| panic!("must not fall back")).is_err());
        }
        assert_eq!(db.list_projects().unwrap().len(), 1);
    }

    #[test]
    fn library_generation_creation_rolls_back_when_directory_or_canvas_fails() {
        let db = db();
        assert!(db.prepare_library_generation_project(None, |_, _| Err(AppError::Other("directory unavailable".into()))).is_err());
        assert!(db.list_projects().unwrap().is_empty());
        db.conn.lock().unwrap().execute_batch("CREATE TRIGGER reject_canvas BEFORE INSERT ON project_canvases BEGIN SELECT RAISE(ABORT, 'injected canvas failure'); END;").unwrap();
        assert!(db.prepare_library_generation_project(None, |id, _| Ok(format!("/tmp/{id}"))).is_err());
        assert!(db.list_projects().unwrap().is_empty());
        db.conn.lock().unwrap().execute_batch("DROP TRIGGER reject_canvas;").unwrap();
        prepare_quick_project(&db);
        assert_eq!(db.list_projects().unwrap().len(), 1);
    }

    #[test]
    fn library_generation_concurrent_requests_share_one_project() {
        let db = Arc::new(db());
        let created = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let requests: Vec<_> = (0..8).map(|_| {
            let db = db.clone();
            let created = created.clone();
            std::thread::spawn(move || db.prepare_library_generation_project(None, |id, _| {
                created.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(format!("/tmp/{id}"))
            }).unwrap().id)
        }).collect();
        let ids: Vec<_> = requests.into_iter().map(|request| request.join().unwrap()).collect();
        assert!(ids.iter().all(|id| id == &ids[0]));
        assert_eq!(created.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(db.list_projects().unwrap().len(), 1);
    }

    #[test]
    fn library_generation_reopen_keeps_project_and_real_directory() {
        let directory = tempfile::tempdir().unwrap();
        let database_path = directory.path().join("library.sqlite");
        let config_path = directory.path().join("files.json");
        let root = directory.path().join("files");
        let create = || {
            let db = Database::open(&database_path).unwrap();
            db.migrate().unwrap();
            let files = crate::core::file_workspace::FileWorkspace::open(config_path.clone(), root.clone()).unwrap();
            db.prepare_library_generation_project(None, |id, name| Ok(files.project_directory(id, name)?.to_string_lossy().into_owned())).unwrap()
        };
        let first = create();
        let reopened = create();
        assert_eq!(reopened.id, first.id);
        assert_eq!(reopened.workspace_path, first.workspace_path);
        assert!(Path::new(&reopened.workspace_path).is_dir());
        assert_eq!(std::fs::read_dir(root.join("项目")).unwrap().count(), 1);
    }

    fn put_asset(db: &Database, id: &str) {
        put_asset_with_store(db, id, None);
    }

    fn put_asset_with_store(db: &Database, id: &str, store_path: Option<&Path>) {
        db.insert_asset(&Asset {
            id: id.into(),
            name: id.into(),
            ext: Some("png".into()),
            origin_path: None,
            store_path: store_path.map(|p| p.to_string_lossy().into_owned()),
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
            folder_id: None,
            created_at: Some(0),
            file_mtime: Some(0),
            generation_session_id: None,
            reference_count: 0,
            library_hidden: false,
        })
        .unwrap();
    }

    fn put_project(db: &Database, id: &str) {
        put_project_at(db, id, &format!("/tmp/{id}"));
    }

    fn put_project_at(db: &Database, id: &str, workspace: &str) {
        db.create_project(id, id, workspace, workspace, "user")
            .unwrap();
    }

    #[test]
    fn project_membership_is_many_to_many_and_idempotent() {
        let db = db();
        put_asset(&db, "a1");
        put_project(&db, "p1");
        put_project(&db, "p2");
        let ids = vec!["a1".to_string()];
        assert_eq!(db.add_assets_to_project("p1", &ids).unwrap(), 1);
        assert_eq!(db.add_assets_to_project("p1", &ids).unwrap(), 0);
        assert_eq!(db.add_assets_to_project("p2", &ids).unwrap(), 1);
        assert_eq!(
            db.list_projects()
                .unwrap()
                .iter()
                .map(|p| p.asset_count)
                .sum::<i64>(),
            2
        );
    }

    #[test]
    fn move_assets_to_project_keeps_other_memberships_and_source_canvas_history() {
        let db = db();
        for project in ["source", "target", "other"] { put_project(&db, project); }
        for id in ["shared", "second"] { put_asset(&db, id); }
        let ids = vec!["shared".into(), "second".into(), "shared".into()];
        db.add_assets_to_project("source", &ids).unwrap();
        db.add_assets_to_project("other", &ids).unwrap();
        db.add_assets_to_project("target", &["shared".into()]).unwrap();
        db.conn.lock().unwrap().execute_batch(r#"
            UPDATE assets SET library_hidden=1 WHERE id='shared';
            INSERT INTO creative_threads(id,project_id,title,origin,created_at,updated_at)
                VALUES('thread','source','已完成的生成','direct',1,1);
            INSERT INTO canvas_nodes(id,project_id,thread_id,kind,asset_id,role,payload_json,
                x,y,width,height,created_at,updated_at)
                VALUES('card','source','thread','asset','shared','output','{"schema_version":1}',11,22,100,100,1,1);
        "#).unwrap();

        assert_eq!(db.material_catalog_assets("tags", None, Some("target")).unwrap().len(), 0);
        assert_eq!(db.move_assets_to_project(Some("source"), "target", &ids).unwrap().changed, 2);
        assert_eq!(db.move_assets_to_project(Some("source"), "target", &ids).unwrap().changed, 0);
        assert_eq!(db.get_project("source").unwrap().unwrap().asset_count, 0);
        for project in ["target", "other"] {
            assert_eq!(db.get_project(project).unwrap().unwrap().asset_count, 2);
            assert_eq!(db.material_catalog_assets("tags", None, Some(project)).unwrap().len(), 2);
        }
        let intact: bool = db.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM canvas_nodes n JOIN creative_threads t ON t.id=n.thread_id
             WHERE n.id='card' AND n.project_id='source' AND n.asset_id='shared' AND n.role='output'
             AND n.hidden_at IS NULL AND n.x=11 AND n.y=22 AND t.project_id='source' AND t.title='已完成的生成')",
            [], |row| row.get(0),
        ).unwrap();
        assert!(intact);
    }

    #[test]
    fn move_assets_to_project_from_global_restores_visibility_and_keeps_disconnections() {
        let db = db();
        for project in ["other", "target"] { put_project(&db, project); }
        let ids = vec!["managed".to_owned(), "external".to_owned()];
        for id in &ids { put_asset(&db, id); }
        db.add_assets_to_project("other", &ids).unwrap();
        db.conn.lock().unwrap().execute_batch("
            UPDATE assets SET library_hidden=1;
            INSERT INTO external_assets(asset_id,fingerprint,library_member) VALUES('external','fp',0);
            INSERT INTO disconnected_library_assets(asset_id) VALUES('external');
        ").unwrap();

        assert_eq!(db.move_assets_to_project(None, "target", &ids).unwrap().changed, 2);
        assert_eq!(db.move_assets_to_project(None, "target", &ids).unwrap().changed, 0);
        for project in ["other", "target"] {
            assert_eq!(db.material_catalog_assets("tags", None, Some(project)).unwrap().len(), 2);
        }
        let global = db.material_catalog_assets("tags", None, None).unwrap();
        assert_eq!(global.len(), 1);
        assert_eq!(global[0].id, "managed");
        let external_visible: bool = db.conn.lock().unwrap().query_row(
            "SELECT library_member FROM external_assets WHERE asset_id='external'", [], |row| row.get(0),
        ).unwrap();
        assert!(external_visible);
    }

    #[test]
    fn move_assets_to_project_rejects_invalid_batch_and_rolls_back_failed_source_removal() {
        let db = db();
        for project in ["source", "target", "archived"] { put_project(&db, project); }
        for id in ["valid", "cleaned", "trashed"] { put_asset(&db, id); }
        let ids = vec!["valid".into()];
        db.add_assets_to_project("source", &ids).unwrap();
        db.conn.lock().unwrap().execute_batch("
            UPDATE projects SET archived_at=4 WHERE id='archived';
            UPDATE assets SET library_hidden=1 WHERE id='valid';
            INSERT INTO removed_missing_asset_originals VALUES('cleaned','/missing');
            INSERT INTO trashed_asset_originals VALUES('trashed','/gone','fingerprint');
        ").unwrap();
        for unavailable in ["cleaned", "trashed", "nonexistent"] {
            assert!(db.move_assets_to_project(Some("source"), "target", &["valid".into(), unavailable.into()]).is_err());
        }
        for target in ["archived", "source", "nonexistent"] {
            assert!(db.move_assets_to_project(Some("source"), target, &ids).is_err());
        }
        assert!(db.move_assets_to_project(Some("archived"), "target", &ids).is_err());
        db.conn.lock().unwrap().execute_batch("
            CREATE TRIGGER reject_source_remove BEFORE DELETE ON project_assets
            BEGIN SELECT RAISE(ABORT,'injected failure'); END;
        ").unwrap();
        assert!(db.move_assets_to_project(Some("source"), "target", &ids).is_err());
        assert!(db.get_asset("valid").unwrap().unwrap().library_hidden);
        let projects: String = db.conn.lock().unwrap().query_row(
            "SELECT group_concat(project_id) FROM project_assets WHERE asset_id='valid'", [], |row| row.get(0),
        ).unwrap();
        assert_eq!(projects, "source");
    }

    #[test]
    fn unconfirmed_legacy_physical_project_deletion_is_rejected() {
        let db = db();
        put_asset(&db, "exclusive");
        put_project(&db, "p1");
        db.add_assets_to_project("p1", &["exclusive".into()])
            .unwrap();
        assert!(db
            .delete_project("p1", ProjectDeleteMode::DeleteExclusive)
            .is_err());
        assert!(db.get_asset("exclusive").unwrap().is_some());
        assert!(db.get_project("p1").unwrap().is_some());
    }

    #[test]
    fn deleting_project_without_cleanup_keeps_all_assets() {
        let db = db();
        put_asset(&db, "a1");
        put_project(&db, "p1");
        db.add_assets_to_project("p1", &["a1".into()]).unwrap();

        let result = db.delete_project("p1", ProjectDeleteMode::Keep).unwrap();
        assert_eq!(result.deleted_assets, 0);
        assert_eq!(result.preserved_shared, 1);
        assert!(db.get_asset("a1").unwrap().is_some());
    }

    #[test]
    fn project_delete_counts_but_never_blocks_unfinished_agent_states() {
        let db = db();
        put_asset(&db, "ingested-final");
        put_project(&db, "p1");
        let runs = [
            ("local", "awaiting_local_task", None, None, "{}"),
            ("cancelling", "cancel_requested", None, None, "{}"),
            ("feedback", "awaiting_result_feedback", None, None, "{}"),
            ("future", "future_agent_state", None, None, "{}"),
            ("accepted-pending", "succeeded", Some("accept"), None, "{}"),
            ("succeeded", "succeeded", None, None, "{}"),
            (
                "accepted-ingested",
                "succeeded",
                Some("accept"),
                Some("ingested-final"),
                r#"{"_bowerbirdAgentIngestV1":{"schemaVersion":1,"fingerprint":"group-hash","completedAt":1}}"#,
            ),
            ("failed", "failed", None, None, "{}"),
            ("cancelled", "cancelled", None, None, "{}"),
        ];
        {
            let conn = db.conn.lock().unwrap();
            for (run_id, status, feedback_action, final_asset_id, snapshot_json) in runs {
                conn.execute(
                    "INSERT INTO cloud_agent_runs (run_id,conversation_id,skill_id,status,intent_prompt,reference_asset_ids,project_id,snapshot_json,feedback_action,final_asset_id,created_at,updated_at) \
                     VALUES (?1,?2,'skill',?3,'prompt','[]','p1',?4,?5,?6,1,1)",
                    rusqlite::params![
                        run_id,
                        format!("conversation-{run_id}"),
                        status,
                        snapshot_json,
                        feedback_action,
                        final_asset_id
                    ],
                )
                .unwrap();
            }
        }

        let impact = db.project_delete_impact("p1").unwrap();
        assert_eq!(impact.running_agent_count, 5);

        db.delete_project("p1", ProjectDeleteMode::Keep).unwrap();
        assert!(db.get_project("p1").unwrap().is_none());
        let conn = db.conn.lock().unwrap();
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM cloud_agent_runs WHERE json_extract(snapshot_json,'$._bowerbirdResultAbandonedV1.reason')='project_deleted'", [], |r| r.get::<_, i64>(0)).unwrap(), 5);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM cloud_agent_runs", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            9,
            "删除项目不得删除 Agent 审计"
        );
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM cloud_agent_runs WHERE project_id IS NOT NULL",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }

    #[test]
    fn deleting_blank_project_degrades_move_out_to_keep() {
        let db = db();
        put_asset(&db, "a1");
        // 空白项目：无 workspace（空路径），kind="blank"，key 用 id 派生避免 UNIQUE 冲突。
        db.create_project("p1", "空白", "", "blank:p1", "blank")
            .unwrap();
        db.add_assets_to_project("p1", &["a1".into()]).unwrap();

        // 「移出」无 workspace 可回，降级 Keep：项目删除、素材留在全局、不产生任何移动。
        let result = db.delete_project("p1", ProjectDeleteMode::MoveOut).unwrap();
        assert_eq!(result.moved_assets, 0);
        assert_eq!(result.deleted_assets, 0);
        assert!(db.get_asset("a1").unwrap().is_some());
        assert!(db.get_project("p1").unwrap().is_none());
    }

    #[test]
    fn moving_project_out_moves_exclusive_and_preserves_shared() {
        let stamp = ulid::Ulid::new().to_string();
        let workspace = std::env::temp_dir().join(format!("bowerbird-ws-{stamp}"));
        let store_dir = std::env::temp_dir().join(format!("bowerbird-store-{stamp}"));
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&store_dir).unwrap();
        let exclusive_file = store_dir.join("exclusive-src.png");
        let shared_file = store_dir.join("shared-src.png");
        std::fs::write(&exclusive_file, b"exclusive").unwrap();
        std::fs::write(&shared_file, b"shared").unwrap();

        let db = db();
        put_asset_with_store(&db, "exclusive", Some(&exclusive_file));
        put_asset_with_store(&db, "shared", Some(&shared_file));
        put_project_at(&db, "p1", &workspace.to_string_lossy());
        put_project(&db, "p2");
        db.add_assets_to_project("p1", &["shared".into(), "exclusive".into()])
            .unwrap();
        db.add_assets_to_project("p2", &["shared".into()]).unwrap();

        let result = db.delete_project("p1", ProjectDeleteMode::MoveOut).unwrap();
        assert_eq!(result.removed_members, 2);
        assert_eq!(result.moved_assets, 1);
        assert_eq!(result.preserved_shared, 1);
        assert!(result.failed_moves.is_empty());
        // 独占素材：文件移回 workspace（用素材名命名）、库里原文件消失、资产行删除。
        assert!(!exclusive_file.exists());
        assert!(workspace.join("exclusive.png").exists());
        assert!(db.get_asset("exclusive").unwrap().is_none());
        // 共享素材：文件与资产行都保留。
        assert!(shared_file.exists());
        assert!(db.get_asset("shared").unwrap().is_some());

        let _ = std::fs::remove_dir_all(&workspace);
        let _ = std::fs::remove_dir_all(&store_dir);
    }

    #[test]
    fn move_destination_sanitizes_name_and_avoids_overwrite() {
        let stamp = ulid::Ulid::new().to_string();
        let workspace = std::env::temp_dir().join(format!("bowerbird-dst-{stamp}"));
        std::fs::create_dir_all(&workspace).unwrap();
        let store = Path::new("library/images/2026/07/01ABC.ulid.png");
        // 非法字符净化。
        let dst = move_destination(&workspace, "a/b:c*?\"<>|", store, "01ABCDEFGH99");
        assert_eq!(dst.file_name().unwrap(), "a_b_c______.png");
        // 空名回退 store 文件名。
        let dst = move_destination(&workspace, "  ", store, "01ABCDEFGH99");
        assert_eq!(dst.file_name().unwrap(), "01ABC.ulid.png");
        // 重名追加 id 前缀，不覆盖已有文件。
        std::fs::write(workspace.join("dup.png"), b"existing").unwrap();
        let dst = move_destination(&workspace, "dup", store, "01ABCDEFGH99");
        assert_eq!(dst.file_name().unwrap(), "dup-01ABCDEF.png");
        let _ = std::fs::remove_dir_all(&workspace);
    }

    #[test]
    fn asset_deletion_hides_canvas_instances_in_the_correct_projects() {
        for mode in [AssetDeleteMode::Keep, AssetDeleteMode::Delete] {
            let db = db();
            put_asset(&db, "a1");
            put_project(&db, "p1");
            put_project(&db, "p2");
            for (id, project) in [("n1", "p1"), ("n2", "p1"), ("n3", "p2")] {
                db.add_assets_to_project(project, &["a1".into()]).unwrap();
                db.conn.lock().unwrap().execute(
                    "INSERT INTO canvas_nodes (id,project_id,kind,asset_id,role,payload_json,x,y,width,height,created_at,updated_at)
                     VALUES (?1,?2,'asset','a1','reference','{\"schema_version\":1,\"snapshot\":{\"name\":\"素材\"}}',0,0,190,180,1,1)",
                    rusqlite::params![id, project],
                ).unwrap();
            }
            let table = if mode == AssetDeleteMode::Keep { "project_assets" } else { "assets" };
            db.conn.lock().unwrap().execute_batch(&format!(
                "CREATE TRIGGER reject_test_delete BEFORE DELETE ON {table} BEGIN SELECT RAISE(ABORT, 'delete failed'); END;"
            )).unwrap();
            assert!(db.delete_asset_with_mode("a1", mode, Some("p1")).is_err());
            for id in ["n1", "n2", "n3"] {
                assert!(db.get_canvas_node(id).unwrap().unwrap().hidden_at.is_none());
            }
            assert!(db.get_asset("a1").unwrap().is_some());
            assert_eq!(db.get_project("p1").unwrap().unwrap().asset_count, 1);
            db.conn.lock().unwrap().execute_batch("DROP TRIGGER reject_test_delete").unwrap();
            db.delete_asset_with_mode("a1", mode, Some("p1")).unwrap();
            for id in ["n1", "n2", "n3"] {
                let node = db.get_canvas_node(id).unwrap().unwrap();
                assert_eq!(node.hidden_at.is_some(), mode == AssetDeleteMode::Delete || id != "n3");
                assert_eq!(node.asset_id.is_none(), mode == AssetDeleteMode::Delete);
            }
            assert_eq!(db.get_asset("a1").unwrap().is_some(), mode == AssetDeleteMode::Keep);
        }
    }

    #[test]
    fn asset_delete_keep_only_removes_project_membership() {
        let db = db();
        put_asset(&db, "a1");
        put_project(&db, "p1");
        db.add_assets_to_project("p1", &["a1".into()]).unwrap();

        let result = db
            .delete_asset_with_mode("a1", AssetDeleteMode::Keep, Some("p1"))
            .unwrap();
        assert_eq!(result.deleted_assets, 0);
        assert_eq!(result.removed_members, 1);
        // 素材留全局。
        assert!(db.get_asset("a1").unwrap().is_some());
    }

    #[test]
    fn asset_delete_delete_removes_row_and_all_memberships() {
        let db = db();
        put_asset(&db, "a1");
        put_project(&db, "p1");
        put_project(&db, "p2");
        db.add_assets_to_project("p1", &["a1".into()]).unwrap();
        db.add_assets_to_project("p2", &["a1".into()]).unwrap();

        let result = db
            .delete_asset_with_mode("a1", AssetDeleteMode::Delete, None)
            .unwrap();
        assert_eq!(result.deleted_assets, 1);
        assert!(db.get_asset("a1").unwrap().is_none());
        // 两个项目的成员关系都被级联清理。
        assert_eq!(db.get_project("p1").unwrap().unwrap().asset_count, 0);
        assert_eq!(db.get_project("p2").unwrap().unwrap().asset_count, 0);
    }

    #[test]
    fn asset_move_out_moves_shared_back_and_keeps_row() {
        let stamp = ulid::Ulid::new().to_string();
        let origin_dir = std::env::temp_dir().join(format!("bowerbird-origin-{stamp}"));
        let store_dir = std::env::temp_dir().join(format!("bowerbird-store2-{stamp}"));
        std::fs::create_dir_all(&origin_dir).unwrap();
        std::fs::create_dir_all(&store_dir).unwrap();
        let origin_file = origin_dir.join("shared.png");
        let store_file = store_dir.join("shared-ulid.png");
        std::fs::write(&origin_file, b"original").unwrap();
        std::fs::write(&store_file, b"library copy").unwrap();

        let db = db();
        put_asset_with_store(&db, "shared", Some(&store_file));
        // 直接把 origin_path 改成源文件。
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET origin_path = ?1 WHERE id = 'shared'",
                rusqlite::params![origin_file.to_string_lossy().to_string()],
            )
            .unwrap();
        }
        put_project(&db, "p1");
        put_project(&db, "p2");
        db.add_assets_to_project("p1", &["shared".into()]).unwrap();
        db.add_assets_to_project("p2", &["shared".into()]).unwrap();

        // 共享素材：原始文件仍在 → 视为已就位（无需移动），资产行保留在全局（含库内副本），
        // 项目 p1 成员关系被移除。
        let result = db
            .delete_asset_with_mode("shared", AssetDeleteMode::MoveOut, Some("p1"))
            .unwrap();
        assert_eq!(result.deleted_assets, 0);
        assert_eq!(result.moved_files, 0);
        assert!(db.get_asset("shared").unwrap().is_some());
        assert_eq!(db.get_project("p1").unwrap().unwrap().asset_count, 0);
        assert_eq!(db.get_project("p2").unwrap().unwrap().asset_count, 1);
        assert!(store_file.exists());

        let _ = std::fs::remove_dir_all(&origin_dir);
        let _ = std::fs::remove_dir_all(&store_dir);
    }

    #[test]
    fn asset_move_out_exclusive_removes_row() {
        let stamp = ulid::Ulid::new().to_string();
        let origin_dir = std::env::temp_dir().join(format!("bowerbird-origin2-{stamp}"));
        let store_dir = std::env::temp_dir().join(format!("bowerbird-store3-{stamp}"));
        std::fs::create_dir_all(&origin_dir).unwrap();
        std::fs::create_dir_all(&store_dir).unwrap();
        let origin_file = origin_dir.join("exclusive.png");
        let store_file = store_dir.join("exclusive-ulid.png");
        std::fs::write(&origin_file, b"original").unwrap();
        std::fs::write(&store_file, b"library copy").unwrap();

        let db = db();
        put_asset_with_store(&db, "ex", Some(&store_file));
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET origin_path = ?1 WHERE id = 'ex'",
                rusqlite::params![origin_file.to_string_lossy().to_string()],
            )
            .unwrap();
        }
        put_project(&db, "p1");
        db.add_assets_to_project("p1", &["ex".into()]).unwrap();

        // 独占素材：原始文件仍在 → 视为已就位（无需移动），资产行从库删除、文件保留在原始位置。
        let result = db
            .delete_asset_with_mode("ex", AssetDeleteMode::MoveOut, Some("p1"))
            .unwrap();
        assert_eq!(result.deleted_assets, 1);
        assert_eq!(result.moved_files, 0);
        assert!(db.get_asset("ex").unwrap().is_none());
        assert_eq!(db.get_project("p1").unwrap().unwrap().asset_count, 0);
        // 原始文件还在；库内副本已随删行被删除。
        assert!(origin_file.exists());
        assert!(!store_file.exists());

        let _ = std::fs::remove_dir_all(&origin_dir);
        let _ = std::fs::remove_dir_all(&store_dir);
    }

    #[test]
    fn mac_temporary_origins_cannot_be_restored_to_deleted_capture_folders() {
        for root in ["/var/folders/ab/session/T", "/private/var/folders/ab/session/T"] {
            for prefix in ["bowerbird-upload-", "bowerbird-cloud-", "bowerbird-dreamina-"] {
                assert!(!asset_can_move_out(Some("imported"), Some(&format!("{root}/{prefix}01ABC/image.png"))));
            }
        }
        assert!(asset_can_move_out(Some("imported"), Some("/Users/test/Pictures/T/bowerbird-upload-project/image.png")));
    }

    #[test]
    fn byte_import_move_out_is_rejected_but_physical_delete_works() {
        let stamp = ulid::Ulid::new().to_string();
        let store_dir = std::env::temp_dir().join(format!("bowerbird-collected-{stamp}"));
        let upload_dir = std::env::temp_dir().join(format!("bowerbird-upload-{stamp}"));
        std::fs::create_dir_all(&store_dir).unwrap();
        let store_file = store_dir.join("collected.png");
        std::fs::write(&store_file, b"collected").unwrap();

        let db = db();
        put_asset_with_store(&db, "collected", Some(&store_file));
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET source = 'imported', origin_path = ?1 WHERE id = 'collected'",
                rusqlite::params![upload_dir.join("file.png").to_string_lossy().to_string()],
            )
            .unwrap();
        }

        let error = db
            .delete_asset_with_mode("collected", AssetDeleteMode::MoveOut, None)
            .unwrap_err();
        assert!(error.to_string().contains("没有可恢复的原始文件位置"));
        assert!(db.get_asset("collected").unwrap().is_some());
        assert!(store_file.exists());

        let result = db
            .delete_asset_with_mode("collected", AssetDeleteMode::Delete, None)
            .unwrap();
        assert_eq!(result.deleted_assets, 1);
        assert!(db.get_asset("collected").unwrap().is_none());
        assert!(!store_file.exists());

        let _ = std::fs::remove_dir_all(&store_dir);
    }

    #[test]
    fn asset_move_out_from_global_removes_row_even_when_used_by_projects() {
        let stamp = ulid::Ulid::new().to_string();
        let origin_dir = std::env::temp_dir().join(format!("bowerbird-origin-global-{stamp}"));
        let store_dir = std::env::temp_dir().join(format!("bowerbird-store-global-{stamp}"));
        std::fs::create_dir_all(&origin_dir).unwrap();
        std::fs::create_dir_all(&store_dir).unwrap();
        let origin_file = origin_dir.join("global.png");
        let store_file = store_dir.join("global-ulid.png");
        std::fs::write(&origin_file, b"original").unwrap();
        std::fs::write(&store_file, b"library copy").unwrap();

        let db = db();
        put_asset_with_store(&db, "global", Some(&store_file));
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET origin_path = ?1 WHERE id = 'global'",
                rusqlite::params![origin_file.to_string_lossy().to_string()],
            )
            .unwrap();
        }
        put_project(&db, "p1");
        put_project(&db, "p2");
        db.add_assets_to_project("p1", &["global".into()]).unwrap();
        db.add_assets_to_project("p2", &["global".into()]).unwrap();

        // 全局素材库没有“当前项目”可供只移出一份关系；“移出园丁鸟”必须删除中央资产，
        // project_assets 关系随资产行级联清理，画板节点则由 schema 保留 snapshot。
        let result = db
            .delete_asset_with_mode("global", AssetDeleteMode::MoveOut, None)
            .unwrap();
        assert_eq!(result.deleted_assets, 1);
        assert!(result.failed_moves.is_empty());
        assert!(db.get_asset("global").unwrap().is_none());
        assert_eq!(db.get_project("p1").unwrap().unwrap().asset_count, 0);
        assert_eq!(db.get_project("p2").unwrap().unwrap().asset_count, 0);
        assert!(origin_file.exists());
        assert!(!store_file.exists());

        let _ = std::fs::remove_dir_all(&origin_dir);
        let _ = std::fs::remove_dir_all(&store_dir);
    }

    #[test]
    fn asset_move_out_preserves_original_when_store_path_is_origin_path() {
        let stamp = ulid::Ulid::new().to_string();
        let dir = std::env::temp_dir().join(format!("bowerbird-same-path-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let original = dir.join("original.png");
        let thumb = dir.join("thumb.jpg");
        std::fs::write(&original, b"original").unwrap();
        std::fs::write(&thumb, b"thumbnail").unwrap();

        let db = db();
        put_asset_with_store(&db, "same", Some(&original));
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET origin_path = ?1, thumb_path = ?2 WHERE id = 'same'",
                rusqlite::params![
                    original.to_string_lossy().to_string(),
                    thumb.to_string_lossy().to_string(),
                ],
            )
            .unwrap();
        }

        let result = db
            .delete_asset_with_mode("same", AssetDeleteMode::MoveOut, None)
            .unwrap();
        assert_eq!(result.deleted_assets, 1);
        assert!(db.get_asset("same").unwrap().is_none());
        assert!(original.exists(), "移出不能删除用户原文件");
        assert!(!thumb.exists(), "独立的库缩略图应清理");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn asset_move_out_moves_library_file_back_when_origin_missing() {
        let stamp = ulid::Ulid::new().to_string();
        let origin_dir = std::env::temp_dir().join(format!("bowerbird-origin3-{stamp}"));
        let store_dir = std::env::temp_dir().join(format!("bowerbird-store4-{stamp}"));
        std::fs::create_dir_all(&origin_dir).unwrap();
        std::fs::create_dir_all(&store_dir).unwrap();
        let origin_file = origin_dir.join("gone.png");
        let store_file = store_dir.join("gone-ulid.png");
        // 原始文件已不在（用户删了/移动了）。
        std::fs::write(&store_file, b"library copy").unwrap();

        let db = db();
        put_asset_with_store(&db, "gone", Some(&store_file));
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET origin_path = ?1 WHERE id = 'gone'",
                rusqlite::params![origin_file.to_string_lossy().to_string()],
            )
            .unwrap();
        }
        put_project(&db, "p1");
        db.add_assets_to_project("p1", &["gone".into()]).unwrap();

        // 独占素材：库内文件真实移回原始位置 + 资产行删除。
        let result = db
            .delete_asset_with_mode("gone", AssetDeleteMode::MoveOut, Some("p1"))
            .unwrap();
        assert_eq!(result.deleted_assets, 1);
        assert_eq!(result.moved_files, 1);
        assert!(db.get_asset("gone").unwrap().is_none());
        assert!(origin_file.exists());
        assert!(!store_file.exists());

        let _ = std::fs::remove_dir_all(&origin_dir);
        let _ = std::fs::remove_dir_all(&store_dir);
    }

    #[test]
    fn asset_move_out_shared_with_missing_origin_keeps_library_copy() {
        let stamp = ulid::Ulid::new().to_string();
        let origin_dir = std::env::temp_dir().join(format!("bowerbird-origin4-{stamp}"));
        let store_dir = std::env::temp_dir().join(format!("bowerbird-store5-{stamp}"));
        std::fs::create_dir_all(&origin_dir).unwrap();
        std::fs::create_dir_all(&store_dir).unwrap();
        let origin_file = origin_dir.join("missing.png"); // 原始文件不存在
        let store_file = store_dir.join("missing-ulid.png");
        std::fs::write(&store_file, b"library copy").unwrap();

        let db = db();
        put_asset_with_store(&db, "missing", Some(&store_file));
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE assets SET origin_path = ?1 WHERE id = 'missing'",
                rusqlite::params![origin_file.to_string_lossy().to_string()],
            )
            .unwrap();
        }
        put_project(&db, "p1");
        put_project(&db, "p2");
        db.add_assets_to_project("p1", &["missing".into()]).unwrap();
        db.add_assets_to_project("p2", &["missing".into()]).unwrap();

        // 共享素材：原始文件不在 → 不能动库内文件（会破坏 p2 的引用），如实报告失败。
        let result = db
            .delete_asset_with_mode("missing", AssetDeleteMode::MoveOut, Some("p1"))
            .unwrap();
        assert_eq!(result.deleted_assets, 0);
        assert_eq!(result.removed_members, 1);
        assert!(!result.failed_moves.is_empty());
        assert!(db.get_asset("missing").unwrap().is_some());
        assert!(store_file.exists());
        assert_eq!(db.get_project("p2").unwrap().unwrap().asset_count, 1);

        let _ = std::fs::remove_dir_all(&origin_dir);
        let _ = std::fs::remove_dir_all(&store_dir);
    }

    #[test]
    fn refresh_workspace_assets_imports_only_new_files() {
        use image::{ImageBuffer, Rgb};

        let stamp = ulid::Ulid::new().to_string();
        let base = std::env::temp_dir().join(format!("bowerbird-refresh-{stamp}"));
        let workspace = base.join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let paths = LibraryPaths::init(base.join("lib")).unwrap();
        let db = db();
        put_project_at(&db, "p1", &workspace.to_string_lossy());

        let gradient = |path: &Path, seed: u8| {
            let img: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_fn(64, 64, |x, y| {
                Rgb([
                    ((x * 4 + seed as u32) % 256) as u8,
                    ((y * 4 + seed as u32) % 256) as u8,
                    seed,
                ])
            });
            img.save(path).unwrap();
        };
        // 低熵纯色图：dHash 退化不做视觉去重，防重复入库只能靠 origin_path 跳过。
        let solid = |path: &Path| {
            let img: ImageBuffer<Rgb<u8>, Vec<u8>> =
                ImageBuffer::from_pixel(64, 64, Rgb([200, 30, 30]));
            img.save(path).unwrap();
        };
        gradient(&workspace.join("a.png"), 11);
        gradient(&workspace.join("b.png"), 77);
        solid(&workspace.join("solid.png"));

        // 首次刷新 = 建项式全量导入。
        let (_, added) = refresh_workspace_assets(&paths, &db, &workspace, "p1").unwrap();
        assert_eq!(added, 3);
        assert_eq!(db.count_assets(None).unwrap(), 3);
        assert_eq!(db.get_project("p1").unwrap().unwrap().asset_count, 3);

        // 无变化再刷：零新增，纯色图不被重复入库。
        let (_, added) = refresh_workspace_assets(&paths, &db, &workspace, "p1").unwrap();
        assert_eq!(added, 0);
        assert_eq!(db.count_assets(None).unwrap(), 3);

        // 文件夹新增文件 → 只补新文件；被删掉的文件不回收素材（单向增量）。
        gradient(&workspace.join("c.png"), 33);
        let _ = std::fs::remove_file(workspace.join("a.png"));
        let (_, added) = refresh_workspace_assets(&paths, &db, &workspace, "p1").unwrap();
        assert_eq!(added, 1);
        assert_eq!(db.count_assets(None).unwrap(), 4);
        assert_eq!(db.get_project("p1").unwrap().unwrap().asset_count, 4);

        let _ = std::fs::remove_dir_all(&base);
    }
}
