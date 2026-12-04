//! 数据库迁移。
//! - `0001_init.sql`：§4.2 全部表
//! - `0002_fts.sql`：FTS5 同步触发器 + 存量回填
//! - `0003_templates.sql`：维度模板 seed（后交互收敛，由 0004 清空）
//! - `0004_templates_clear.sql`：清空 seed 模板行（创作板改用前端维度标签 + 图 caption）
//! - `0005_tags_source.sql`：tags 加 source 列 + seed 预置自动归类词表（P2）
//! - `0006_color_buckets.sql`：asset_colors 颜色量化桶表（P3）
//! - `0007_generation_groups.sql`：assets 加 generation_session_id + 回填（生成图同流程合并）
//! - `0008_collections.sql`：多对多收藏夹（folders.kind='collection' + asset_collections）
//! - `0009_presets.sql`：创作板「用途」预设（presets 表，命名 prompt 片段，发送时注入）
//! - `0010_projects.sql`：项目 workspace 登记 + project_assets 素材多对多成员关系
//! - `0011_dhash_fuzzy_dedupe.sql`：采集去重升级为 dHash 阈值去重；存量近重复搬进
//!   「已合并去重（重复）」收藏夹（保留高分在主瀑布流，见 hook）
//! - `0013_local_agent_runs.sql`：本机 Agent 预览 checkpoint（不复用 generation task_queue）
//! - `0014_generation_conversations.sql`：生成会话级分组（session → conversation 映射，
//!   「重新编辑 / 重试」版本分支持久归组，瀑布流同会话轮播重启不丢）
//! - `0015_manual_name_guard.sql`：assets.name_manual 手改名保护标记（autoname 条件写不覆盖）
//! - `0016_cloud_agent_runs.sql`：Cloud Agent 会话最小本地快照与最终资产关联
//! - `0017_visual_profiles.sql`：项目视觉设定本地三表（draft/confirmed 版本语义，
//!   冻结脱敏证据卡快照；AGENT-RUNTIME-PLAN §8/V1）
//! - `0018_visual_profile_extractor.sql`：视觉设定 extractor 来源列（local_baseline/cloud_model，V2）
//! - `0019_fts_prompt_body_annotation.sql`：FTS5 扩列（Phase 4 收尾）——analyses 触发器
//!   同步 prompt_body（有 sections 的反推 caption 正文）/ annotation（标注 token），
//!   0002 改名触发器不再清空新列，存量整表回填
//! - `0020_asset_reference_count.sql`：素材被创作板调用（参考）计数（assets.reference_count，
//!   hook 解析 generation_meta.payload.references 回填历史）
//! - `0021_project_canvas.sql`：一项目一画板、项目内多条创作线程及语义图
//!   （PROJECT-CANVAS-PLAN PB1；替代未发布的旧 creative-session migration）
//! - `0022_project_execution_projection.sql`：普通生成 / Agent 执行身份到
//!   project + thread 的安全投影（PROJECT-CANVAS-PLAN PB1/PB4）
//! - `0023_project_canvas_backfill.sql`：项目画板历史合并 v2 的逐来源账本与报告
//!   （PROJECT-CANVAS-PLAN PB5）

use rusqlite_migration::{Migrations, M};

/// 「已合并去重（重复）」收藏夹 id。hook 仅在确实搬入素材时才创建该收藏夹
/// （空收藏夹会污染侧栏「收藏夹」区）。
const MERGED_FOLDER_ID: &str = "merged_duplicates";

pub fn migrations() -> Migrations<'static> {
    Migrations::new(vec![
        M::up(include_str!("../../sql/0001_init.sql")),
        M::up(include_str!("../../sql/0002_fts.sql")),
        M::up(include_str!("../../sql/0003_templates.sql")),
        M::up(include_str!("../../sql/0004_templates_clear.sql")),
        M::up(include_str!("../../sql/0005_tags_source.sql")),
        M::up(include_str!("../../sql/0006_color_buckets.sql")),
        M::up(include_str!("../../sql/0007_generation_groups.sql")),
        M::up(include_str!("../../sql/0008_collections.sql")),
        M::up(include_str!("../../sql/0009_presets.sql")),
        M::up(include_str!("../../sql/0010_projects.sql")),
        M::up_with_hook(
            include_str!("../../sql/0011_dhash_fuzzy_dedupe.sql"),
            |tx: &rusqlite::Transaction| merge_existing_duplicates(tx),
        ),
        M::up(include_str!("../../sql/0012_projects_builtin.sql")),
        M::up(include_str!("../../sql/0013_local_agent_runs.sql")),
        M::up(include_str!("../../sql/0014_generation_conversations.sql")),
        M::up(include_str!("../../sql/0015_manual_name_guard.sql")),
        M::up(include_str!("../../sql/0016_cloud_agent_runs.sql")),
        M::up(include_str!("../../sql/0017_visual_profiles.sql")),
        M::up(include_str!("../../sql/0018_visual_profile_extractor.sql")),
        M::up(include_str!(
            "../../sql/0019_fts_prompt_body_annotation.sql"
        )),
        M::up_with_hook(
            include_str!("../../sql/0020_asset_reference_count.sql"),
            |tx: &rusqlite::Transaction| backfill_asset_reference_counts(tx),
        ),
        M::up(include_str!("../../sql/0021_project_canvas.sql")),
        M::up(include_str!(
            "../../sql/0022_project_execution_projection.sql"
        )),
        M::up(include_str!("../../sql/0023_project_canvas_backfill.sql")),
        M::up(include_str!("../../sql/0024_shared_canvas_references.sql")),
        M::up(include_str!("../../sql/0025_shared_generated_reference_inputs.sql")),
        M::up(include_str!("../../sql/0026_local_classification.sql")),
        M::up(include_str!("../../sql/0027_independent_visual_profiles.sql")),
        M::up(include_str!("../../sql/0028_canvas_zoom_10.sql")),
        M::up(include_str!("../../sql/0029_onboarding_imports.sql")),
        M::up(include_str!("../../sql/0030_canvas_only_assets.sql")),
        M::up(include_str!("../../sql/0031_canvas_workflows.sql")),
        M::up(include_str!("../../sql/0032_parallel_canvas_workflows.sql")),
        M::up(include_str!("../../sql/0033_workflow_templates.sql")),
        M::up(include_str!("../../sql/0034_external_assets.sql")),
        M::up(include_str!("../../sql/0035_generation_diagnostics.sql")),
        M::up(include_str!("../../sql/0036_classification_dimensions.sql")),
        M::up(include_str!("../../sql/0037_classification_presets.sql")),
        M::up(include_str!("../../sql/0038_creative_file_queue.sql")),
        M::up(include_str!("../../sql/0039_creative_file_fingerprints.sql")),
        M::up(include_str!("../../sql/0040_file_workspace_moves.sql")),
        M::up(include_str!("../../sql/0041_external_library_members.sql")),
        M::up(include_str!("../../sql/0042_classification_new_assets.sql")),
        M::up(include_str!("../../sql/0043_catalog_paging.sql")),
        M::up(include_str!("../../sql/0044_classification_provenance.sql")),
        M::up(include_str!("../../sql/0045_classification_english.sql")),
        M::up(include_str!("../../sql/0046_local_chat.sql")),
        M::up(include_str!("../../sql/0047_local_chat_cards.sql")),
        M::up(include_str!("../../sql/0048_folder_connections.sql")),
        M::up(include_str!("../../sql/0049_chat_providers.sql")),
        M::up(include_str!("../../sql/0050_asset_original_trash.sql")),
        M::up(include_str!("../../sql/0051_disconnected_library_assets.sql")),
        M::up(include_str!("../../sql/0052_removed_missing_asset_originals.sql")),
        M::up(include_str!("../../sql/0053_chat_dsh_providers.sql")),
        M::up(include_str!("../../sql/0054_generation_gallery_separations.sql")),
        M::up(include_str!("../../sql/0055_project_delete_without_task_veto.sql")),
        M::up(include_str!("../../sql/0056_catalog_file_lookup_indexes.sql")),
        M::up(include_str!("../../sql/0057_manual_generation_galleries.sql")),
        M::up(include_str!("../../sql/0058_library_identity.sql")),
        M::up(include_str!("../../sql/0059_chat_cloud_provider.sql")),
        M::up(include_str!("../../sql/0060_semantic_image_embeddings.sql")),
        M::up(include_str!("../../sql/0061_semantic_index_preferences.sql")),
        M::up(include_str!("../../sql/0062_connected_scan_key.sql")),
        M::up(include_str!("../../sql/0063_video_shots.sql")),
        M::up(include_str!("../../sql/0064_video_shot_queue.sql")),
        M::up_with_hook(
            include_str!("../../sql/0065_canvas_workflow_runs.sql"),
            backfill_workflow_runs,
        ),
        M::up(include_str!("../../sql/0066_canvas_video_sequences.sql")),
        M::up(include_str!("../../sql/0067_canvas_sequence_voice_track.sql")),
        M::up(include_str!("../../sql/0068_video_shot_facts.sql")),
        M::up(include_str!("../../sql/0069_connected_root_volume_identity.sql")),
    ])
}

fn backfill_workflow_runs(tx: &rusqlite::Transaction<'_>) -> rusqlite_migration::HookResult {
    use crate::commands::canvas_workflow::sync_workflow_runs_tx;
    use rusqlite_migration::HookError;

    // Finish scanning before updating canvas_workflows. Load one document at a time.
    let projects = {
        let mut stmt = tx.prepare("SELECT project_id FROM canvas_workflows")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut stmt = tx.prepare("SELECT revision, document_json FROM canvas_workflows WHERE project_id=?1")?;
    for project_id in projects {
        let (revision, document) = stmt.query_row([&project_id], |row| {
            let document = row.get_ref(1)?.as_str().ok()
                .and_then(|raw| serde_json::from_str(raw).ok())
                .unwrap_or(serde_json::Value::Null);
            Ok((row.get(0)?, document))
        })?;
        if !sync_workflow_runs_tx(tx, &project_id, revision, &document)
            .map_err(|error| HookError::Hook(format!("workflow run backfill for {project_id}: {error}")))?
        {
            tracing::warn!(%project_id, "Skipping workflow run backfill for an invalid legacy document or run ID");
        }
    }
    Ok(())
}

/// 扫描存量资产，把 dHash 距离 ≤ [`crate::media::phash::DEDUP_HAMMING_MAX`] 的近重复对中
/// 分辨率较低 / 较晚的那张搬进「已合并去重（重复）」收藏夹。保留较高分辨率在主瀑布流；
/// 数据不删（资产行 / 文件 / 分析都在），用户可打开收藏夹查看或删除。
fn merge_existing_duplicates(tx: &rusqlite::Transaction) -> rusqlite_migration::HookResult {
    // 一次性取出所有带 phash 的资产（存量级，通常几千张内；不做 O(n²) 于超大库，
    // 但本库以千图级为目标，n² 的海明比较仍是毫秒级）。
    struct Row {
        id: String,
        phash: String,
        w: i64,
        h: i64,
        created_at: i64,
    }
    let mut stmt = tx
        .prepare("SELECT id, phash, width, height, created_at FROM assets WHERE phash IS NOT NULL")
        .map_err(rusqlite_migration::HookError::from)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Row {
                id: r.get(0)?,
                phash: r.get(1)?,
                w: r.get::<_, Option<i64>>(2)?.unwrap_or(0),
                h: r.get::<_, Option<i64>>(3)?.unwrap_or(0),
                created_at: r.get::<_, Option<i64>>(4)?.unwrap_or(0),
            })
        })
        .map_err(rusqlite_migration::HookError::from)?;
    let mut assets: Vec<Row> = Vec::new();
    for row in rows {
        assets.push(row.map_err(rusqlite_migration::HookError::from)?);
    }

    // 找出每对近重复中「应搬走」的 id（分辨率更低；分辨率相同则更晚）。
    // 只处理一次：对每对，把低分/较晚那张加入搬移集合；两张同为低分且互不包含时可能
    // 两个都进集合，但对 a-b 与 b-c 的链式近重复，用「是否已在集合」避免重复搬同一张。
    let mut to_move: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for i in 0..assets.len() {
        for j in (i + 1)..assets.len() {
            let a = &assets[i];
            let b = &assets[j];
            // 低熵保护：纯色/平滑渐变图的 dHash 会退化为全 0 / 极低置位（不同纯色可能同值），
            // 无法可靠判定身份，一律不合并。与 `find_asset_by_phash` 实时去重保持一致。
            if !crate::media::phash::is_high_entropy(&a.phash)
                || !crate::media::phash::is_high_entropy(&b.phash)
            {
                continue;
            }
            let Some(dist) = crate::media::phash::hamming(&a.phash, &b.phash) else {
                continue;
            };
            if dist > crate::media::phash::DEDUP_HAMMING_MAX {
                continue;
            }
            // 决定留哪张在主瀑布流：分辨率（宽×高）大的留；分辨率相同留更早的。
            let a_area = a.w.saturating_mul(a.h);
            let b_area = b.w.saturating_mul(b.h);
            let loser_id = if a_area > b_area {
                &b.id
            } else if b_area > a_area {
                &a.id
            } else if a.created_at <= b.created_at {
                &b.id
            } else {
                &a.id
            };
            if seen.insert(loser_id.clone()) {
                to_move.push(loser_id.clone());
            }
        }
    }

    if to_move.is_empty() {
        return Ok(());
    }

    // 有近重复才建收藏夹（避免空收藏夹污染侧栏）。
    tx.execute(
        "INSERT INTO folders (id, name, parent_id, kind, created_at) \
         VALUES (?1, '已合并去重（重复）', NULL, 'collection', strftime('%s','now'))",
        rusqlite::params![MERGED_FOLDER_ID],
    )
    .map_err(rusqlite_migration::HookError::from)?;

    for id in &to_move {
        let now = chrono::Utc::now().timestamp();
        tx.execute(
            "INSERT OR IGNORE INTO asset_collections (asset_id, folder_id, created_at) \
             VALUES (?1, ?2, ?3)",
            rusqlite::params![id, MERGED_FOLDER_ID, now],
        )
        .map_err(rusqlite_migration::HookError::from)?;
    }
    Ok(())
}

/// 0020 历史回填：每条 generation_meta 的 payload.references 是「该次生成实际下发的参考图
/// store_path 列表」——按条去重后给命中的资产各 +N（N = 出现在多少次生成调用中）。
/// 坏 payload / 库外路径安全跳过。
fn backfill_asset_reference_counts(tx: &rusqlite::Transaction) -> rusqlite_migration::HookResult {
    let mut stmt = tx
        .prepare("SELECT payload FROM analyses WHERE kind = 'generation_meta'")
        .map_err(rusqlite_migration::HookError::from)?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(rusqlite_migration::HookError::from)?;
    let mut counts: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    for row in rows {
        let payload = row.map_err(rusqlite_migration::HookError::from)?;
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&payload) else {
            continue;
        };
        let Some(list) = value.get("references").and_then(|v| v.as_array()) else {
            continue;
        };
        // 一条 meta = 一次生成调用：同一资产在同一次里只计 1。
        let mut seen = std::collections::HashSet::new();
        for item in list {
            if let Some(path) = item.as_str() {
                if !path.is_empty() && seen.insert(path.to_string()) {
                    *counts.entry(path.to_string()).or_insert(0) += 1;
                }
            }
        }
    }
    drop(stmt);
    for (path, times) in counts {
        tx.execute(
            "UPDATE assets SET reference_count = reference_count + ?1 WHERE store_path = ?2",
            rusqlite::params![times, path],
        )
        .map_err(rusqlite_migration::HookError::from)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn connected_root_volume_upgrade_preserves_old_roots_with_null_identity() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        let migrations = super::migrations();
        migrations.to_version(&mut conn, 68).unwrap();
        conn.execute("INSERT INTO connected_roots(id,path,available) VALUES('old','/photos',0)", [])
            .unwrap();
        migrations.to_version(&mut conn, 69).unwrap();
        let columns: i64 = conn.query_row(
            "SELECT COUNT(*) FROM pragma_table_info('connected_roots')
             WHERE name IN ('volume_id','volume_relative_path') AND type='TEXT'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(columns, 2);
        let row: (String, bool, Option<String>, Option<String>) = conn.query_row(
            "SELECT path,available,volume_id,volume_relative_path FROM connected_roots WHERE id='old'",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).unwrap();
        assert_eq!(row, ("/photos".into(), false, None, None));
    }

    #[test]
    fn shot_facts_upgrade_preserves_existing_results_and_receipts() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        let migrations = super::migrations();
        migrations.to_version(&mut conn, 67).unwrap();
        conn.execute_batch(
            "INSERT INTO assets(id,name,store_path) VALUES('v','video','video.mp4');
             INSERT INTO analyses(id,asset_id,kind,payload) VALUES('p','v','video_shots','{}');
             INSERT INTO video_shot_results(plan_id,interval_id,texts,visible)
                VALUES('p','0-5000','[\"d\",\"f\",\"m\"]',1);
             INSERT INTO video_shot_receipts(asset_id,source_hash,shot_id,task_key,result)
                VALUES('v','hash','0-5000','key','[\"d\",\"f\",\"m\"]');",
        )
        .unwrap();
        migrations.to_version(&mut conn, 68).unwrap();
        for (table, texts) in [
            ("video_shot_results", "texts"),
            ("video_shot_receipts", "result"),
        ] {
            let row: (String, Option<String>) = conn
                .query_row(&format!("SELECT {texts},facts FROM {table}"), [], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .unwrap();
            assert_eq!(row, (r#"["d","f","m"]"#.into(), None));
            let column_type: String = conn
                .query_row(
                    &format!("SELECT type FROM pragma_table_info('{table}') WHERE name='facts'"),
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(column_type, "TEXT");
        }
    }

    #[test]
    fn voice_track_upgrades_real_0066_database_without_changing_sequence_history() {
        let dir=tempfile::tempdir().unwrap();
        let path=dir.path().join("canvas.sqlite");
        let ms=super::migrations();
        let mut conn=rusqlite::Connection::open(&path).unwrap();
        conn.pragma_update(None,"foreign_keys",true).unwrap();
        ms.to_version(&mut conn,66).unwrap();
        conn.execute_batch("INSERT INTO projects(id,name,workspace_path,workspace_key,created_at) VALUES('p','p','p','p',1);
            INSERT INTO canvas_video_sequences(id,project_id,title,aspect_ratio,revision,created_at,updated_at) VALUES('s','p','before 0067','16:9',1,1,1);
            INSERT INTO canvas_video_sequence_history(token,sequence_id,undo_json) VALUES('t','s','{}');").unwrap();
        drop(conn);
        let mut conn=rusqlite::Connection::open(path).unwrap();
        conn.pragma_update(None,"foreign_keys",true).unwrap();
        ms.to_latest(&mut conn).unwrap();
        assert_eq!(conn.query_row("SELECT undo_json FROM canvas_video_sequence_history WHERE token='t'",[],|r|r.get::<_,String>(0)).unwrap(),"{}");
        assert_eq!(conn.query_row("SELECT count(*) FROM canvas_video_sequence_voice_clips",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        conn.execute_batch("INSERT INTO canvas_video_sequence_voice_clips(sequence_id,id,ordinal,asset_id,start_ms,in_ms,volume,muted,duck_bgm_db) VALUES('s','v',0,'audio',0,0,1,0,-10);
            DELETE FROM canvas_video_sequences WHERE id='s';").unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM canvas_video_sequence_voice_clips",[],|r|r.get::<_,i64>(0)).unwrap(),0);
    }
    #[test]
    fn catalog_file_lookup_indexes_preserve_aliases_and_avoid_table_scans() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        super::migrations().to_latest(&mut conn).unwrap();
        for id in ["first", "alias"] {
            conn.execute("INSERT INTO assets(id,name,store_path) VALUES(?1,?1,'/same/file.png')", [id]).unwrap();
            conn.execute("INSERT INTO external_assets(asset_id,fingerprint) VALUES(?1,'same-content')", [id]).unwrap();
        }
        for (sql, index) in [
            ("SELECT id FROM assets WHERE store_path='/same/file.png'", "idx_assets_store_path"),
            ("SELECT asset_id FROM external_assets WHERE fingerprint='same-content'", "idx_external_assets_fingerprint"),
        ] {
            let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            let details = stmt.query_map([], |row| row.get::<_, String>(3)).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
            assert!(details.iter().any(|detail| detail.contains("SEARCH") && detail.contains(index)), "{details:?}");
        }
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM assets WHERE store_path='/same/file.png'", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 2);
    }
    use super::*;

    #[test]
    fn workflow_runs_upgrade_backfills_in_order_and_preserves_legacy_documents() {
        use rusqlite::params;
        use serde_json::{json, Value};

        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        let ms = migrations();
        ms.to_version(&mut conn, 64).unwrap();
        let legacy = json!({"id":"legacy","status":"waiting","steps":{"draw":{"jobId":"accepted"}}});
        let first = json!({"id":"z-first","status":"done","unknown":{"inputs":["asset",null]}});
        let second = json!({"id":"a-last","steps":{"deliver":{"pending":true}}});
        let unreadable = format!(r#"{{"schema_version":1,"extra":{}0{}}}"#, "[".repeat(160), "]".repeat(160));
        assert!(serde_json::from_str::<Value>(&unreadable).is_err());
        let fixtures = [
            ("single", json!({"schema_version":1,"run":legacy}).to_string(), Some(vec![legacy])),
            ("multiple", json!({"schema_version":1,"runs":[first,second],"run":second}).to_string(), Some(vec![first,second])),
            ("empty", r#"{ "schema_version": 1, "runs": [], "run": {"id":"ignored"} }"#.into(), Some(vec![])),
            ("duplicate", r#"{"schema_version":1,"runs":[{"id":"dup"},{"id":"dup"}]}"#.into(), None),
            ("missing-id", r#"{"schema_version":1,"runs":[{"id":"valid"},{"status":"waiting"}]}"#.into(), None),
            ("empty-id", r#"{"schema_version":1,"run":{"id":""}}"#.into(), None),
            ("wrong-id-type", r#"{"schema_version":1,"run":{"id":7}}"#.into(), None),
            ("wrong-runs-type", r#"{"schema_version":1,"runs":{},"run":{"id":"ignored"}}"#.into(), None),
            ("unreadable", unreadable, None),
        ];
        for (index, (id, document, _)) in fixtures.iter().enumerate() {
            conn.execute(
                "INSERT INTO projects(id,name,workspace_path,workspace_key,created_at) VALUES(?1,?1,?1,?1,1)",
                [id],
            ).unwrap();
            conn.execute(
                "INSERT INTO canvas_workflows(project_id,revision,document_json) VALUES(?1,?2,?3)",
                params![id, index + 1, document],
            ).unwrap();
        }

        ms.to_latest(&mut conn).unwrap();
        assert_eq!(
            conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            69
        );
        let verify = |conn: &rusqlite::Connection| {
            for (index, (id, document, expected)) in fixtures.iter().enumerate() {
                let revision = (index + 1) as i64;
                let (saved, marker): (String, Option<i64>) = conn.query_row(
                    "SELECT document_json,runs_synced_revision FROM canvas_workflows WHERE project_id=?1",
                    [id], |row| Ok((row.get(0)?, row.get(1)?)),
                ).unwrap();
                assert_eq!(&saved, document, "{id}");
                assert_eq!(marker, expected.as_ref().map(|_| revision), "{id}");
                let mut stmt = conn.prepare(
                    "SELECT run_id,ordinal,document_revision,status,run_json FROM canvas_workflow_runs
                     WHERE project_id=?1 ORDER BY ordinal",
                ).unwrap();
                let rows = stmt.query_map([id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, usize>(1)?, row.get::<_, i64>(2)?,
                        row.get::<_, Option<String>>(3)?, row.get::<_, String>(4)?))
                }).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
                let expected = expected.as_deref().unwrap_or_default();
                assert_eq!(rows.len(), expected.len(), "{id}");
                for (ordinal, ((run_id, position, row_revision, status, raw), run)) in rows.iter().zip(expected).enumerate() {
                    assert_eq!(Some(run_id.as_str()), run["id"].as_str());
                    assert_eq!((*position, *row_revision), (ordinal, revision));
                    assert_eq!(status.as_deref(), run["status"].as_str());
                    assert_eq!(serde_json::from_str::<Value>(raw).unwrap(), *run);
                }
            }
        };
        verify(&conn);
        let tx = conn.transaction().unwrap();
        backfill_workflow_runs(&tx).unwrap();
        tx.commit().unwrap();
        verify(&conn);

        conn.execute("DELETE FROM projects WHERE id='multiple'", []).unwrap();
        assert_eq!(conn.query_row(
            "SELECT count(*) FROM canvas_workflow_runs WHERE project_id='multiple'", [],
            |row| row.get::<_, i64>(0),
        ).unwrap(), 0);
        assert_eq!(conn.query_row("SELECT count(*) FROM canvas_workflow_runs", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    }

    #[test]
    fn project_delete_upgrade_removes_existing_task_vetoes() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        let ms = migrations();
        ms.to_version(&mut conn, 54).unwrap();
        conn.execute_batch("INSERT INTO projects(id,name,workspace_path,workspace_key,created_at) VALUES('p','p','p','p',1);
            INSERT INTO task_queue(id,kind,payload,status,created_at,project_id) VALUES('q','generation','{}','running',1,'p');
            INSERT INTO canvas_workflows(project_id,revision,document_json) VALUES('p',1,'{\"schema_version\":1,\"runs\":[{\"status\":\"waiting\"}]}');").unwrap();
        assert!(conn.execute("DELETE FROM projects WHERE id='p'", []).is_err());
        ms.to_latest(&mut conn).unwrap();
        conn.execute("DELETE FROM projects WHERE id='p'", []).unwrap();
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM task_queue WHERE id='q' AND project_id IS NULL AND status='running'", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM canvas_workflows", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    }

    #[test]
    fn classification_english_upgrade_preserves_rules_assignments_and_revision() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        let ms = migrations();
        ms.to_version(&mut conn, 44).unwrap();
        conn.execute_batch("INSERT INTO assets(id,name) VALUES('a','图片');
            INSERT INTO tags(id,name,source,classification_description,classification_enabled) VALUES('t','旧标签','manual','原有排除条件',0);
            INSERT INTO asset_tags(asset_id,tag_id,origin) VALUES('a','t','manual');
            UPDATE local_classification_state SET revision=8;").unwrap();
        ms.to_latest(&mut conn).unwrap();
        let rule: (String, String, bool, Option<String>) = conn.query_row(
            "SELECT name,classification_description,classification_enabled,classification_english FROM tags WHERE id='t'", [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).unwrap();
        assert_eq!(rule, ("旧标签".into(), "原有排除条件".into(), false, None));
        assert_eq!(conn.query_row("SELECT origin FROM asset_tags WHERE asset_id='a' AND tag_id='t'", [], |r| r.get::<_, String>(0)).unwrap(), "manual");
        assert_eq!(conn.query_row("SELECT revision FROM local_classification_state", [], |r| r.get::<_, i64>(0)).unwrap(), 8);
        ms.to_latest(&mut conn).unwrap();
    }

    #[test]
    fn external_library_members_upgrade_keeps_old_references_hidden() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        let ms = migrations();
        ms.to_version(&mut conn, 40).unwrap();
        conn.execute_batch("INSERT INTO assets(id,name,library_hidden,created_at) VALUES('external','reference',1,1);
            INSERT INTO external_assets(asset_id,fingerprint) VALUES('external','hash');").unwrap();
        ms.to_latest(&mut conn).unwrap();
        conn.execute("UPDATE assets SET library_hidden=0 WHERE id='external'", []).unwrap();
        let hidden = || conn.query_row("SELECT library_hidden FROM assets WHERE id='external'", [], |r| r.get::<_, bool>(0)).unwrap();
        assert!(hidden());
        conn.execute("UPDATE external_assets SET library_member=1 WHERE asset_id='external'", []).unwrap();
        conn.execute("UPDATE assets SET library_hidden=0 WHERE id='external'", []).unwrap();
        assert!(!hidden());
        assert_eq!(conn.query_row("SELECT fingerprint FROM external_assets WHERE asset_id='external'", [], |r| r.get::<_, String>(0)).unwrap(), "hash");
    }

    #[test]
    fn classification_dimensions_upgrade_preserves_tags_assignments_and_observations() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        migrations().to_version(&mut conn, 35).unwrap();
        conn.execute_batch("INSERT INTO assets(id,name,created_at) VALUES('a','旧图',1);
            INSERT INTO tags(id,name,source,classification_description) VALUES('t','梦幻','manual','情绪');
            INSERT INTO asset_tags(asset_id,tag_id,origin) VALUES('a','t','manual');
            INSERT INTO local_visual_observations VALUES('a','jev-choice-dimensions/cloud-discovery-v5','旧结果',1);").unwrap();
        migrations().to_latest(&mut conn).unwrap();
        assert_eq!(conn.query_row("SELECT classification_dimension FROM tags WHERE id='t'", [], |r| r.get::<_, Option<String>>(0)).unwrap(), None);
        assert_eq!(conn.query_row("SELECT origin FROM asset_tags WHERE asset_id='a' AND tag_id='t'", [], |r| r.get::<_, String>(0)).unwrap(), "manual");
        assert_eq!(conn.query_row("SELECT description FROM local_visual_observations WHERE asset_id='a'", [], |r| r.get::<_, String>(0)).unwrap(), "旧结果");
        assert!(conn.execute("UPDATE tags SET classification_dimension='invalid'", []).is_err());
    }

    #[test]
    fn canvas_zoom_upgrade_preserves_view_and_constraints() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        migrations().to_version(&mut conn, 27).unwrap();
        conn.execute_batch(r#"
            INSERT INTO projects(id,name,workspace_path,workspace_key,created_at) VALUES ('zoom-p','Project','blank:zoom-p','blank:zoom-p',1),('zoom-q','Other','blank:zoom-q','blank:zoom-q',1);
            INSERT INTO project_canvases(project_id,draft_json,created_at,updated_at) VALUES ('zoom-p','{}',1,1),('zoom-q','{}',1,1);
            INSERT INTO creative_threads(id,project_id,title,origin,created_at,updated_at) VALUES ('zoom-t','zoom-p','Thread','direct',1,1);
            INSERT INTO canvas_nodes(id,project_id,kind,payload_json,x,y,width,height,z_index,created_at,updated_at) VALUES ('zoom-n','zoom-p','note','{"schema_version":1,"text":"keep"}',10,20,300,180,1,1,1);
            INSERT INTO canvas_views(project_id,pan_x,pan_y,zoom,source_panel_width,active_node_id,focused_thread_id,view_mode,timeline_scope,updated_at) VALUES ('zoom-p',12,34,0.35,280,'zoom-n','zoom-t','canvas','all',123);
        "#).unwrap();
        let before: String = conn.query_row("SELECT json_array(project_id,pan_x,pan_y,zoom,source_panel_width,active_node_id,focused_thread_id,view_mode,timeline_scope,updated_at) FROM canvas_views WHERE project_id='zoom-p'", [], |row| row.get(0)).unwrap();
        migrations().to_latest(&mut conn).unwrap();
        let after: String = conn.query_row("SELECT json_array(project_id,pan_x,pan_y,zoom,source_panel_width,active_node_id,focused_thread_id,view_mode,timeline_scope,updated_at) FROM canvas_views WHERE project_id='zoom-p'", [], |row| row.get(0)).unwrap();
        assert_eq!(before, after);
        conn.execute("UPDATE canvas_views SET zoom=0.1 WHERE project_id='zoom-p'", []).unwrap();
        assert!(conn.execute("UPDATE canvas_views SET zoom=0.09 WHERE project_id='zoom-p'", []).is_err());
        assert!(conn.execute("UPDATE canvas_views SET zoom=2.5 WHERE project_id='zoom-p'", []).is_err());
        assert!(conn.execute("INSERT INTO canvas_views(project_id,active_node_id,updated_at) VALUES ('zoom-q','zoom-n',1)", []).is_err());
        assert!(conn.execute("UPDATE canvas_views SET project_id='zoom-q' WHERE project_id='zoom-p'", []).is_err());
        assert_eq!(conn.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
        migrations().to_latest(&mut conn).unwrap();
    }
    use crate::media::phash;
    use image::RgbImage;

    use crate::media::phash::testutil::make_photo;

    #[test]
    fn migration_0022_preserves_agent_runs_and_adds_project_thread_projection_keys() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        let ms = migrations();
        ms.to_version(&mut conn, 21).unwrap();
        conn.execute(
            "INSERT INTO cloud_agent_runs (run_id,conversation_id,skill_id,status,intent_prompt,reference_asset_ids,snapshot_json,created_at,updated_at) VALUES ('run-old','conv-old','skill','queued','prompt','[]','{}',1,1)",
            [],
        )
        .unwrap();

        ms.to_latest(&mut conn).unwrap();

        let preserved: (String, Option<String>, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT run_id,project_id,thread_id,creative_launch_id FROM cloud_agent_runs WHERE run_id='run-old'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(preserved, ("run-old".into(), None, None, None));
        let mapping_table: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='cloud_agent_artifact_assets'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(mapping_table, 1);
    }

    #[test]
    fn migration_0021_enforces_one_canvas_per_project_and_project_scoped_threads() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        migrations().to_version(&mut conn, 21).unwrap();
        conn.execute(
            "INSERT INTO projects (id,name,workspace_path,workspace_key,created_at,kind) VALUES ('p1','一','blank:p1','blank:p1',1,'blank'),('p2','二','blank:p2','blank:p2',1,'blank')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO project_canvases (project_id,draft_json,created_at,updated_at) VALUES ('p1','{\"schema_version\":1}',1,1)",
            [],
        )
        .unwrap();
        assert!(conn.execute(
            "INSERT INTO project_canvases (project_id,draft_json,created_at,updated_at) VALUES ('p1','{\"schema_version\":1}',2,2)",
            [],
        ).is_err());
        conn.execute(
            "INSERT INTO creative_threads (id,project_id,title,origin,created_at,updated_at) VALUES ('t1','p1','线程','direct',1,1)",
            [],
        )
        .unwrap();
        assert!(conn.execute(
            "INSERT INTO canvas_nodes (id,project_id,thread_id,kind,role,payload_json,x,y,width,height,created_at,updated_at) VALUES ('bad','p2','t1','prompt',NULL,'{\"schema_version\":1,\"text\":\"x\"}',0,0,100,100,1,1)",
            [],
        ).is_err());
    }

    /// 0020 回填：v19 旧库（无 reference_count）插入资产生成 meta 后升到最新，
    /// generation_meta.payload.references 命中的资产按次数累加；同条 meta 内重复去重；
    /// 库外路径无副作用。
    #[test]
    fn migration_0020_backfills_reference_counts_from_generation_meta() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        let ms = migrations();
        ms.to_version(&mut conn, 19).unwrap();

        conn.execute(
            "INSERT INTO assets (id, name, store_path, created_at) VALUES \
             ('ref-1', 'a', '/lib/a.png', 1), ('ref-2', 'b', '/lib/b.png', 1)",
            [],
        )
        .unwrap();
        // 两次生成调用都用了 a.png（第二次还重复列了一次，应去重）；b.png 一次；c.png 库外。
        for refs in [
            r#"{ "prompt": "p", "references": ["/lib/a.png"] }"#,
            r#"{ "prompt": "p", "references": ["/lib/a.png", "/lib/a.png", "/lib/b.png"] }"#,
            r#"{ "prompt": "p", "references": ["/lib/c.png"] }"#,
        ] {
            conn.execute(
                "INSERT INTO analyses (id, asset_id, kind, payload) \
                 VALUES (lower(hex(randomblob(16))), 'ref-1', 'generation_meta', ?1)",
                rusqlite::params![refs],
            )
            .unwrap();
        }

        ms.to_latest(&mut conn).unwrap();

        let count = |id: &str| -> i64 {
            conn.query_row(
                "SELECT reference_count FROM assets WHERE id = ?1",
                rusqlite::params![id],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(count("ref-1"), 2, "a.png 被两次生成调用引用");
        assert_eq!(count("ref-2"), 1, "b.png 被一次生成调用引用");
    }

    /// 升级到 v10（旧库状态）后插入近重复资产，再升级到最新（0011 hook 应把低清变体
    /// 搬进「已合并去重」收藏夹，保留高清在主瀑布流）。
    #[test]
    fn migration_0011_moves_existing_near_duplicates() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        let ms = migrations();
        ms.to_version(&mut conn, 10).unwrap();

        // 构造高清 + 低清变体，计算真实 phash。
        let tmp = std::env::temp_dir().join(format!("bb-mig-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&tmp).unwrap();
        let full = tmp.join("full.png");
        make_photo(640, 0).save(&full).unwrap();
        let small = tmp.join("small.png");
        image::DynamicImage::ImageRgb8(make_photo(640, 0))
            .resize_exact(236, 236, image::imageops::FilterType::Triangle)
            .save(&small)
            .unwrap();
        let full_hash = phash::compute(&full).unwrap().unwrap();
        let small_hash = phash::compute(&small).unwrap().unwrap();
        assert!(
            phash::hamming(&full_hash, &small_hash).unwrap() <= phash::DEDUP_HAMMING_MAX,
            "变体距离 {} 应在阈值内",
            phash::hamming(&full_hash, &small_hash).unwrap()
        );

        // v10 旧库：直接插入两行（高清先、低清后）。
        conn.execute(
            "INSERT INTO assets (id, name, phash, width, height, created_at) \
             VALUES ('full-1', 'full', ?1, 640, 640, 100), ('small-1', 'small', ?2, 236, 236, 200)",
            rusqlite::params![full_hash, small_hash],
        )
        .unwrap();

        // 升级到最新 → 0011 hook 执行。
        ms.to_latest(&mut conn).unwrap();

        // 收藏夹应已创建。
        let folder: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM folders WHERE id = 'merged_duplicates' AND kind = 'collection'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(folder, 1, "应创建「已合并去重」收藏夹");

        // 低清变体应被搬进收藏夹；高清应在主瀑布流（不在收藏夹）。
        let in_collection = |id: &str| -> bool {
            conn.query_row(
                "SELECT COUNT(*) FROM asset_collections WHERE asset_id = ?1 AND folder_id = 'merged_duplicates'",
                rusqlite::params![id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
                > 0
        };
        assert!(in_collection("small-1"), "低清变体应进收藏夹");
        assert!(!in_collection("full-1"), "高清应保留在主瀑布流");
    }

    /// 无近重复时不应创建空收藏夹（避免污染侧栏）。
    #[test]
    fn migration_0011_no_duplicates_creates_no_folder() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        let ms = migrations();
        ms.to_version(&mut conn, 10).unwrap();

        let tmp = std::env::temp_dir().join(format!("bb-mig-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&tmp).unwrap();
        let a = tmp.join("a.png");
        make_photo(320, 0).save(&a).unwrap();
        let b = tmp.join("b.png");
        make_photo(320, 1).save(&b).unwrap();
        let ha = phash::compute(&a).unwrap().unwrap();
        let hb = phash::compute(&b).unwrap().unwrap();
        assert!(
            phash::hamming(&ha, &hb).unwrap() > phash::DEDUP_HAMMING_MAX,
            "两张不同图距离 {} 应大于阈值",
            phash::hamming(&ha, &hb).unwrap()
        );
        conn.execute(
            "INSERT INTO assets (id, name, phash, width, height, created_at) \
             VALUES ('a-1', 'a', ?1, 320, 320, 100), ('b-1', 'b', ?2, 320, 320, 200)",
            rusqlite::params![ha, hb],
        )
        .unwrap();

        ms.to_latest(&mut conn).unwrap();
        let folder: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM folders WHERE id = 'merged_duplicates'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(folder, 0, "无近重复时不应创建收藏夹");
    }

    /// 两张不同的低熵图（纯色，dHash 退化且可能相同）不应被误合并。
    #[test]
    fn migration_0011_does_not_merge_low_entropy_different_images() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        let ms = migrations();
        ms.to_version(&mut conn, 10).unwrap();

        // 两张不同纯色图：dHash 都退化（可能全 0 或极低熵）。若没有低熵保护，
        // 它们会被误判为「同一张」而合并。
        let red: [u8; 3] = [255, 0, 0];
        let green: [u8; 3] = [0, 255, 0];
        let make_flat = |name: &str, color: [u8; 3], dir: &std::path::Path| {
            let mut img = RgbImage::new(64, 64);
            for px in img.pixels_mut() {
                *px = image::Rgb(color);
            }
            let p = dir.join(name);
            img.save(&p).unwrap();
            p
        };
        let tmp = std::env::temp_dir().join(format!("bb-mig-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&tmp).unwrap();
        let ha = phash::compute(&make_flat("red.png", red, &tmp))
            .unwrap()
            .unwrap();
        let hb = phash::compute(&make_flat("green.png", green, &tmp))
            .unwrap()
            .unwrap();
        // 两种纯色的 dHash 大概率都低熵（置位 bit 少）。
        assert!(!phash::is_high_entropy(&ha) || !phash::is_high_entropy(&hb));

        conn.execute(
            "INSERT INTO assets (id, name, phash, width, height, created_at) \
             VALUES ('red-1', 'red', ?1, 64, 64, 100), ('green-1', 'green', ?2, 64, 64, 200)",
            rusqlite::params![ha, hb],
        )
        .unwrap();

        ms.to_latest(&mut conn).unwrap();
        let in_collection = |id: &str| -> bool {
            conn.query_row(
                "SELECT COUNT(*) FROM asset_collections WHERE asset_id = ?1 AND folder_id = 'merged_duplicates'",
                rusqlite::params![id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
                > 0
        };
        assert!(!in_collection("red-1"), "低熵图 red 不应被误合并");
        assert!(!in_collection("green-1"), "低熵图 green 不应被误合并");
    }
}
