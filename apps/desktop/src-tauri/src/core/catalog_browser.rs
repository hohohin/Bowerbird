//! Bounded catalog reads. Counts and pages share exactly the same filter contract.
use super::{
    library::{asset_from_row, asset_has_analysis_sql, media_understanding_keyword_match, Asset},
    material_catalog::{catalog_prompts, CatalogTag, MaterialCatalog, AUDIO, IMAGE, VIDEO, TEXT, catalog_visibility},
};
use crate::{
    db::Database,
    error::{AppError, AppResult},
    media::color,
};
use rusqlite::{params_from_iter, types::Value};
use super::generation_gallery::with_gallery_cache;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

// Use the durable conversation mapping, with legacy single-session fallback.
// Prefixes prevent a non-generated asset ID from colliding with a session ID.
pub(super) const GENERATED: &str = "(a.generation_session_id IS NOT NULL OR COALESCE(a.source='comfy-h3',0) OR a.id IN (SELECT asset_id FROM workflow_asset_groups) OR a.id IN (SELECT asset_id FROM other_generated_groups))";
pub(super) const GENERATION_GROUP: &str = "COALESCE((SELECT w.group_key FROM workflow_asset_groups w WHERE w.asset_id=a.id),CASE WHEN a.generation_session_id IS NOT NULL THEN 'generation:'||COALESCE((SELECT g.conversation_id FROM generation_conversations g WHERE g.session_id=a.generation_session_id),a.generation_session_id) END,(SELECT g.group_key FROM other_generated_groups g WHERE g.asset_id=a.id),'asset:'||a.id)";
pub(super) fn gallery_eligible() -> String {
    format!("({GENERATED} OR 'asset:'||a.id IN (SELECT source_key FROM generation_gallery_merges))")
}
pub(super) fn generation_resolved_group() -> String {
    format!("COALESCE((SELECT group_key FROM generation_gallery_merges WHERE source_key='asset:'||a.id),(SELECT group_key FROM generation_gallery_merges WHERE source_key={GENERATION_GROUP}),{GENERATION_GROUP})")
}
pub(super) fn generation_display_group(individual: &str) -> String {
    let group = generation_resolved_group();
    format!("CASE WHEN {group} IN (SELECT group_key FROM generation_gallery_separations) THEN {individual} ELSE {group} END")
}
fn gallery_count() -> String {
    let group = generation_display_group("'asset:'||a.id");
    let eligible = gallery_eligible();
    format!("COUNT(CASE WHEN NOT {eligible} THEN 1 END)+COUNT(DISTINCT CASE WHEN {eligible} THEN {group} END)")
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogFilter {
    pub kind: String,
    pub id: Option<String>,
    pub project_id: Option<String>,
    pub media: String,
    pub query: Option<String>,
    pub generated: Option<bool>,
    pub color: Option<String>,
    pub first_asset_id: Option<String>,
}

#[derive(Serialize)]
pub struct CatalogOverview {
    pub catalog: MaterialCatalog,
    pub total: i64,
    pub untagged: i64,
}

#[derive(Clone, Serialize)]
pub struct CatalogPageAsset {
    #[serde(flatten)]
    pub asset: Asset,
    pub project_count: i64,
    pub is_reference: bool,
    #[serde(default)]
    pub has_analysis: bool,
}

const CATALOG_REFERENCE_COLUMNS: &str = "a.*,
    (SELECT COUNT(*) FROM project_assets pa JOIN projects p ON p.id=pa.project_id
        WHERE pa.asset_id=a.id AND p.archived_at IS NULL) AS catalog_project_count,
    EXISTS(SELECT 1 FROM connected_entries ce WHERE ce.asset_id=a.id AND ce.is_reference=1 AND ce.available=1) AS catalog_reference";

fn catalog_reference_columns() -> &'static str {
    static COLUMNS: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        format!("{CATALOG_REFERENCE_COLUMNS}, {} AS catalog_has_analysis", asset_has_analysis_sql())
    });
    COLUMNS.as_str()
}

fn catalog_page_asset_from_row(row: &rusqlite::Row) -> rusqlite::Result<CatalogPageAsset> {
    Ok(CatalogPageAsset {
        asset: asset_from_row(row)?,
        project_count: row.get("catalog_project_count")?,
        is_reference: row.get("catalog_reference")?,
        has_analysis: row.get("catalog_has_analysis")?,
    })
}

#[derive(Serialize)]
pub struct CatalogGraphAsset {
    pub id: String,
    pub name: String,
    pub store_path: Option<String>,
    pub thumb_path: Option<String>,
    pub tag_ids: Vec<String>,
}

#[derive(Serialize)]
pub struct CatalogGraphPage {
    pub assets: Vec<CatalogGraphAsset>,
    pub after: Option<String>,
}

#[derive(Serialize)]
pub struct CatalogColorBatch {
    pub after: Option<String>,
    pub more: bool,
    pub failed: usize,
    pub updated: usize,
}

impl CatalogFilter {
    fn gallery_sql(&self, columns: &str, provenance: &str) -> AppResult<(String, Vec<Value>)> {
        let group = generation_display_group("'asset:'||a.id");
        let (condition, values) = self.sql()?;
        let eligible = gallery_eligible();
        let mut bindings = Vec::new();
        let (group_first, page_first) = match &self.first_asset_id {
            Some(id) => {
                bindings.push(Value::Text(id.clone()));
                ("a.id=? DESC, ", "a.id=? DESC, ")
            }
            None => ("", ""),
        };
        bindings.extend(values.iter().cloned());
        bindings.extend(values);
        if let Some(id) = &self.first_asset_id { bindings.push(Value::Text(id.clone())); }
        // Keep the main scan on the existing date index. Ordinary library items
        // do not participate in window sorting or materialize full asset rows.
        Ok((format!("WITH {provenance}, generated AS (SELECT a.id,ROW_NUMBER() OVER (PARTITION BY {group} ORDER BY {group_first}a.created_at DESC,a.id DESC) AS generation_rank FROM assets a INDEXED BY idx_assets_generation_session_id WHERE {condition} AND {eligible}) SELECT {columns} FROM assets a INDEXED BY idx_assets_catalog_order WHERE {condition} AND (NOT {eligible} OR a.id IN (SELECT id FROM generated WHERE generation_rank=1)) ORDER BY {page_first}a.created_at DESC,a.id LIMIT ? OFFSET ?"), bindings))
    }

    pub(super) fn sql(&self) -> AppResult<(String, Vec<Value>)> {
        self.sql_with_entry_name(false)
    }

    pub(super) fn sql_with_entry_name(&self, entry_name: bool) -> AppResult<(String, Vec<Value>)> {
        self.sql_for_scope(entry_name, false)
    }

    fn sql_for_scope(&self, entry_name: bool, project_overview: bool) -> AppResult<(String, Vec<Value>)> {
        let mut clauses = vec![
            if self.kind == "connections" { super::material_catalog::CONNECTION_ENTRY_VISIBLE.into() } else { catalog_visibility(project_overview || self.project_id.is_some()) },
            match self.media.as_str() {
                "all" => format!("({IMAGE} OR {VIDEO} OR {AUDIO} OR {TEXT})"),
                "images" => IMAGE.to_string(),
                "videos" => VIDEO.to_string(),
                "audios" => AUDIO.to_string(),
                "texts" => TEXT.to_string(),
                _ => return Err(AppError::Other("未知素材类型".into())),
            },
        ];
        let mut values = Vec::new();
        if let Some(project) = &self.project_id {
            clauses.push(format!("{}EXISTS(SELECT 1 FROM project_assets pa WHERE pa.asset_id=a.id AND pa.project_id=?)", if self.kind == "connections" { "" } else { "a.library_hidden=0 AND " }));
            values.push(Value::Text(project.clone()));
        }
        if let Some(query) = self.query.as_deref().filter(|q| !q.is_empty()) {
            let transcript = media_understanding_keyword_match("?");
            let entry = if entry_name { " OR e.name LIKE ? ESCAPE '\\'" } else { "" };
            clauses.push(format!("(a.name LIKE ? ESCAPE '\\' OR {transcript}{entry})"));
            let pattern = format!(
                "%{}%",
                query
                    .replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_")
            );
            values.push(Value::Text(pattern.clone()));
            if entry_name { values.push(Value::Text(pattern.clone())); }
            values.push(Value::Text(pattern));
        }
        if let Some(generated) = self.generated {
            clauses.push(if generated { GENERATED.into() } else { format!("NOT {GENERATED}") });
        }
        if let Some(color) = &self.color {
            clauses.push(
                "EXISTS(SELECT 1 FROM asset_colors c WHERE c.asset_id=a.id AND c.bucket=?)".into(),
            );
            values.push(Value::Text(color.clone()));
        }
        match self.kind.as_str() {
            "all" => (),
            "connections" => {
                clauses.push("EXISTS(SELECT 1 FROM connected_entries ce WHERE ce.asset_id=a.id)".into());
            },
            "tags" => {
                if let Some(id) = &self.id {
                    if id == "__catalog_untagged__" {
                        clauses.push(
                            "NOT EXISTS(SELECT 1 FROM asset_tags t WHERE t.asset_id=a.id)".into(),
                        );
                    } else {
                        clauses.push("EXISTS(SELECT 1 FROM asset_tags t WHERE t.asset_id=a.id AND t.tag_id=?)".into());
                        values.push(Value::Text(id.clone()));
                    }
                }
            }
            "collections" => {
                if let Some(id) = &self.id {
                    clauses.push("EXISTS(WITH RECURSIVE scope(id) AS (SELECT id FROM folders WHERE id=? AND kind='collection' UNION SELECT f.id FROM folders f JOIN scope s ON f.parent_id=s.id WHERE f.kind='collection') SELECT 1 FROM asset_collections ac JOIN scope s ON s.id=ac.folder_id WHERE ac.asset_id=a.id)".into());
                    values.push(Value::Text(id.clone()));
                } else {
                    clauses.push("0".into());
                }
            }
            _ => return Err(AppError::Other("未知素材视图".into())),
        }
        Ok((clauses.join(" AND "), values))
    }
}

impl Database {
    /// Read topology and previews without full asset metadata or one query per tag.
    /// Limit assets before joining memberships, so a multi-tag asset is never split.
    pub fn catalog_graph_page(
        &self,
        filter: &CatalogFilter,
        after: Option<&str>,
        limit: i64,
    ) -> AppResult<CatalogGraphPage> {
        let (condition, mut values) = filter.sql()?;
        let limit = limit.clamp(1, 512);
        values.push(Value::Text(after.unwrap_or("").to_string()));
        values.push(Value::Integer(limit));
        let conn = self.browser_connection();
        with_gallery_cache(&conn, filter.generated.is_some(), |conn, provenance| {
            let mut stmt = conn.prepare(&format!(
                "WITH {provenance}, page AS (SELECT a.id,a.name,a.store_path,a.thumb_path FROM assets a WHERE {condition} AND a.id>? ORDER BY a.id LIMIT ?) \
                 SELECT a.id,a.name,a.store_path,a.thumb_path,t.tag_id FROM page a LEFT JOIN asset_tags t ON t.asset_id=a.id ORDER BY a.id,t.tag_id"
            ))?;
            let mut assets: Vec<CatalogGraphAsset> = Vec::new();
            let mut rows = stmt.query(params_from_iter(values))?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                if assets.last().map(|asset| asset.id.as_str()) != Some(id.as_str()) {
                    assets.push(CatalogGraphAsset {
                        id,
                        name: row.get(1)?,
                        store_path: row.get(2)?,
                        thumb_path: row.get(3)?,
                        tag_ids: Vec::new(),
                    });
                }
                if let Some(tag) = row.get::<_, Option<String>>(4)? {
                    assets.last_mut().unwrap().tag_ids.push(tag);
                }
            }
            let after = if assets.len() == limit as usize {
                assets.last().map(|asset| asset.id.clone())
            } else {
                None
            };
            Ok(CatalogGraphPage { assets, after })
        })
    }

    /// Repair only missing color indexes, in small user-requested batches. Existing
    /// managed colors are reused; old external references need their preview once.
    pub fn catalog_prepare_colors(
        &self,
        filter: &CatalogFilter,
        after: Option<&str>,
    ) -> AppResult<CatalogColorBatch> {
        if matches!(filter.media.as_str(), "audios" | "texts") { return Ok(CatalogColorBatch { after: None, more: false, failed: 0, updated: 0 }); }
        let mut filter = filter.clone();
        filter.color = None;
        let (condition, mut values) = filter.sql()?;
        values.push(Value::Text(after.unwrap_or("").to_string()));
        let rows = {
            let conn = self.conn.lock().unwrap();
            with_gallery_cache(&conn, filter.generated.is_some(), |conn, provenance| {
                let mut stmt = conn.prepare(&format!("WITH {provenance} SELECT a.id,a.thumb_path,a.colors FROM assets a WHERE {condition} AND a.id>? AND (a.colors IS NULL OR a.colors<>'[]') AND NOT EXISTS(SELECT 1 FROM asset_colors c WHERE c.asset_id=a.id) ORDER BY a.id LIMIT 60"))?;
                let rows = stmt
                    .query_map(params_from_iter(values), |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })?
        };
        let mut result = CatalogColorBatch {
            after: rows.last().map(|r| r.0.clone()),
            more: rows.len() == 60,
            failed: 0,
            updated: 0,
        };
        for (id, path, saved) in rows {
            let colors = if let Some(saved) = saved {
                Ok(saved)
            } else {
                // Use the indexed thumbnail, never silently accept changed external bytes.
                path.as_deref()
                    .ok_or_else(|| AppError::Other("素材缩略图缺失".into()))
                    .and_then(|preview| color::extract(std::path::Path::new(preview), 5))
                    .and_then(|colors| {
                        serde_json::to_string(&colors).map_err(|e| AppError::Other(e.to_string()))
                    })
            };
            let Ok(colors) = colors else {
                result.failed += 1;
                continue;
            };
            let buckets = color::colors_to_buckets(&colors);
            let mut conn = self.conn.lock().unwrap();
            let tx = conn.transaction()?;
            // A deleted/moved asset must not receive a stale color result.
            if tx.execute(
                "UPDATE assets SET colors=?2 WHERE id=?1 AND thumb_path IS ?3",
                rusqlite::params![id, colors, path],
            )? > 0
            {
                for bucket in buckets {
                    tx.execute(
                        "INSERT OR IGNORE INTO asset_colors(asset_id,bucket) VALUES(?1,?2)",
                        rusqlite::params![id, bucket],
                    )?;
                }
                result.updated += 1;
            }
            tx.commit()?;
        }
        Ok(result)
    }

    pub fn catalog_overview(
        &self,
        filter: &CatalogFilter,
        context_project: Option<&str>,
    ) -> AppResult<CatalogOverview> {
        let gallery_count = gallery_count();
        let (condition, values) = filter.sql()?;
        let flat = filter.kind == "all";
        let collections = if flat { Vec::new() } else { self.list_collections()? };
        let conn = self.browser_connection();
        with_gallery_cache(&conn, true, |conn, provenance| {
            let total = conn.query_row(
                &format!("WITH {provenance} SELECT {gallery_count} FROM assets a WHERE {condition}"),
                params_from_iter(&values),
                |r| r.get(0),
            )?;
            if flat {
                return Ok(CatalogOverview {
                    total,
                    untagged: 0,
                    catalog: MaterialCatalog {
                        tags: Vec::new(),
                        collections,
                        prompts: Vec::new(),
                        tag_asset_ids: BTreeMap::new(),
                    },
                });
            }
            let untagged = if filter.media == "images" {
                conn.query_row(&format!("WITH {provenance} SELECT {gallery_count} FROM assets a WHERE {condition} AND NOT EXISTS(SELECT 1 FROM asset_tags t WHERE t.asset_id=a.id)"), params_from_iter(&values), |r| r.get(0))?
            } else {
                0
            };
            // Aggregate once, rather than scanning all memberships once per tag.
            let mut counts = BTreeMap::new();
            let mut stmt = conn.prepare(&format!("WITH {provenance} SELECT t.tag_id,{gallery_count} FROM assets a JOIN asset_tags t ON t.asset_id=a.id WHERE {condition} GROUP BY t.tag_id"))?;
            for row in stmt.query_map(params_from_iter(&values), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })? {
                let (id, count) = row?;
                counts.insert(id, count);
            }
            let mut project_counts = BTreeMap::new();
            if let Some(project) = context_project {
                let mut stmt = conn.prepare(&format!("SELECT t.tag_id,COUNT(*) FROM project_assets pa JOIN assets a ON a.id=pa.asset_id JOIN asset_tags t ON t.asset_id=a.id WHERE pa.project_id=? AND {IMAGE} AND NOT EXISTS(SELECT 1 FROM removed_missing_asset_originals m WHERE m.asset_id=a.id) GROUP BY t.tag_id"))?;
                for row in stmt.query_map([project], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                })? {
                    let (id, count) = row?;
                    project_counts.insert(id, count);
                }
            }
            let mut stmt = conn.prepare("SELECT id,name,classification_description FROM tags")?;
            let tags = stmt
                .query_map([], |r| {
                    let id: String = r.get(0)?;
                    Ok(CatalogTag {
                        count: *counts.get(&id).unwrap_or(&0),
                        project_count: *project_counts.get(&id).unwrap_or(&0),
                        id,
                        name: r.get(1)?,
                        description: r.get(2)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(CatalogOverview {
                total,
                untagged,
                catalog: MaterialCatalog {
                    tags,
                    collections,
                    prompts: catalog_prompts(conn, context_project)?,
                    tag_asset_ids: BTreeMap::new(),
                },
            })
        })
    }

    pub fn catalog_page(
        &self,
        filter: &CatalogFilter,
        offset: i64,
        limit: i64,
    ) -> AppResult<Vec<Asset>> {
        self.catalog_page_rows(filter, offset, limit, "a.*", asset_from_row)
    }

    pub fn catalog_page_with_references(
        &self, filter: &CatalogFilter, offset: i64, limit: i64,
    ) -> AppResult<Vec<CatalogPageAsset>> {
        self.catalog_page_rows(filter, offset, limit, catalog_reference_columns(), catalog_page_asset_from_row)
    }

    pub fn catalog_project_counts(&self, filter: &CatalogFilter) -> AppResult<BTreeMap<String, i64>> {
        let filter = CatalogFilter { kind: "all".into(), id: None, project_id: None, ..filter.clone() };
        let (condition, values) = filter.sql_for_scope(false, true)?;
        let count = gallery_count();
        let conn = self.browser_connection();
        with_gallery_cache(&conn, true, |conn, provenance| {
            let mut stmt = conn.prepare(&format!("WITH {provenance}
                SELECT pa.project_id,{count} FROM project_assets pa
                JOIN projects p ON p.id=pa.project_id JOIN assets a ON a.id=pa.asset_id
                WHERE p.archived_at IS NULL AND a.library_hidden=0 AND {condition} GROUP BY pa.project_id"))?;
            let rows = stmt.query_map(params_from_iter(values), |row| Ok((row.get(0)?, row.get(1)?)))?;
            Ok(rows.collect::<Result<BTreeMap<_, _>, _>>()?)
        })
    }

    fn catalog_page_rows<T>(
        &self, filter: &CatalogFilter, offset: i64, limit: i64, columns: &str,
        map: impl FnMut(&rusqlite::Row) -> rusqlite::Result<T>,
    ) -> AppResult<Vec<T>> {
        let conn = self.browser_connection();
        with_gallery_cache(&conn, true, |conn, provenance| {
            let (sql, mut values) = filter.gallery_sql(columns, provenance)?;
            values.push(Value::Integer(limit.clamp(1, 240)));
            values.push(Value::Integer(offset.max(0)));
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params_from_iter(values), map)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Explicit selection only. IDs stay lightweight and use the same order as the gallery.
    pub fn catalog_ids(
        &self,
        filter: &CatalogFilter,
        offset: i64,
        limit: i64,
    ) -> AppResult<Vec<String>> {
        let conn = self.browser_connection();
        with_gallery_cache(&conn, true, |conn, provenance| {
            let (sql, mut values) = filter.gallery_sql("a.id", provenance)?;
            values.push(Value::Integer(limit.clamp(1, 2000)));
            values.push(Value::Integer(offset.max(0)));
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params_from_iter(values), |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Carousel members obey the exact same scope as the page (including tags,
    /// search, media and project visibility), not the unfiltered global group.
    pub fn catalog_generation_groups(&self, filter: &CatalogFilter, asset_ids: &[String]) -> AppResult<HashMap<String, Vec<Asset>>> {
        self.catalog_generation_group_rows(filter, asset_ids, "a.*", asset_from_row)
    }

    pub fn catalog_generation_groups_with_references(&self, filter: &CatalogFilter, asset_ids: &[String]) -> AppResult<HashMap<String, Vec<CatalogPageAsset>>> {
        self.catalog_generation_group_rows(filter, asset_ids, catalog_reference_columns(), catalog_page_asset_from_row)
    }

    fn catalog_generation_group_rows<T: Clone>(
        &self, filter: &CatalogFilter, asset_ids: &[String], columns: &str,
        map: impl Fn(&rusqlite::Row) -> rusqlite::Result<T>,
    ) -> AppResult<HashMap<String, Vec<T>>> {
        if asset_ids.is_empty() { return Ok(HashMap::new()); }
        let group = generation_display_group("'asset:'||a.id");
        let (condition, mut values) = filter.sql()?;
        let ids = &asset_ids[..asset_ids.len().min(240)];
        values.extend(ids.iter().cloned().map(Value::Text));
        let placeholders = vec!["?"; ids.len()].join(",");
        let conn = self.browser_connection();
        with_gallery_cache(&conn, true, |conn, provenance| {
            let eligible = gallery_eligible();
            let mut stmt = conn.prepare(&format!("WITH {provenance} SELECT {columns},{group} AS group_key FROM assets a WHERE {condition} AND {eligible} AND {group} IN (SELECT {group} FROM assets a WHERE a.id IN ({placeholders})) ORDER BY a.created_at,a.id"))?;
            let mut groups: HashMap<String, Vec<(String, T)>> = HashMap::new();
            for row in stmt.query_map(params_from_iter(values), |row| Ok((row.get::<_, String>("group_key")?, row.get("id")?, map(row)?)))? {
                let (key, id, asset) = row?;
                groups.entry(key).or_default().push((id, asset));
            }
            let mut result = HashMap::new();
            for group in groups.into_values() {
                for id in ids.iter().filter(|id| group.iter().any(|(member, _)| member == *id)) {
                    result.insert(id.clone(), group.iter().map(|(_, asset)| asset.clone()).collect());
                }
            }
            Ok(result)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Database {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_project("p", "Project", "/p", "/p", "user")
            .unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch("DELETE FROM tags;
                INSERT INTO tags(id,name) VALUES('a','Alpha'),('b','Beta');
                INSERT INTO assets(id,name,ext,created_at,generation_session_id,library_hidden) VALUES
                ('a','100%_海报','png',10,NULL,0),('b','poster','JPG',10,'generated',0),
                ('c','untagged','webp',NULL,NULL,0),('d','movie','mp4',9,NULL,0),
                ('e','hidden','png',20,NULL,1),('f','external','png',11,NULL,1);
                INSERT INTO external_assets(asset_id,fingerprint) VALUES('f','test');
                INSERT INTO asset_tags(asset_id,tag_id) VALUES('a','a'),('a','b'),('b','a'),('e','b');
                INSERT INTO project_assets(project_id,asset_id,created_at) VALUES('p','a',1),('p','e',1),('p','f',1);
                INSERT INTO asset_colors(asset_id,bucket) VALUES('a','red'),('b','blue');").unwrap();
        }
        db
    }
    fn filter() -> CatalogFilter {
        CatalogFilter {
            kind: "all".into(),
            media: "images".into(),
            ..Default::default()
        }
    }
    #[test]
    fn explorer_capture_order_stays_inside_the_filtered_scope_and_pages() {
        let db = fixture();
        let base = CatalogFilter { kind: "tags".into(), id: Some("a".into()), ..filter() };
        assert_eq!(db.catalog_ids(&base, 0, 10).unwrap(), ["a", "b"]);
        let capture = CatalogFilter { first_asset_id: Some("b".into()), ..base };
        assert_eq!(db.catalog_ids(&capture, 0, 1).unwrap(), ["b"]);
        assert_eq!(db.catalog_ids(&capture, 1, 1).unwrap(), ["a"]);
        assert_eq!(db.catalog_page(&capture, 0, 1).unwrap()[0].id, "b");
        assert_eq!(db.catalog_overview(&capture, None).unwrap().total, 2);
        let project = CatalogFilter { project_id: Some("p".into()), ..capture };
        assert_eq!(db.catalog_ids(&project, 0, 10).unwrap(), ["a"]);
    }
    #[test]
    fn project_sections_match_filtered_pages_and_flag_shared_assets() {
        let db = fixture();
        for id in ["q", "archived"] {
            db.create_project(id, id, id, id, "user").unwrap();
        }
        db.conn.lock().unwrap().execute_batch("
            UPDATE projects SET archived_at=1 WHERE id='archived';
            INSERT INTO assets(id,name,ext,created_at,generation_session_id)
                VALUES('older','poster draft','jpg',1,'generated');
            INSERT INTO asset_colors(asset_id,bucket) VALUES('older','blue');
            INSERT INTO project_assets(project_id,asset_id,created_at) VALUES
                ('p','b',1),('p','older',1),('q','a',1),('q','b',1),('q','older',1),('q','d',1),('archived','a',1);
            INSERT INTO connected_roots(id,path) VALUES('root','/ref');
            INSERT INTO connected_folders(id,root_id,path,name) VALUES('folder','root','/ref','Ref');
            INSERT INTO connected_entries(id,folder_id,asset_id,path,name,is_reference)
                VALUES('reference','folder','a','/ref/a.bowerbird','a',1);
        ").unwrap();
        for filter in [
            filter(),
            CatalogFilter { media: "videos".into(), ..filter() },
            CatalogFilter { generated: Some(true), color: Some("blue".into()), query: Some("poster".into()), ..filter() },
            CatalogFilter { generated: Some(false), color: Some("red".into()), query: Some("%_".into()), ..filter() },
        ] {
            let counts = db.catalog_project_counts(&filter).unwrap();
            assert!(!counts.contains_key("archived"));
            for project in ["p", "q"] {
                let scoped = CatalogFilter { project_id: Some(project.into()), ..filter.clone() };
                let page = db.catalog_page_with_references(&scoped, 0, 60).unwrap();
                assert_eq!(counts.get(project).copied().unwrap_or_default(), page.len() as i64);
                for item in page {
                    match item.asset.id.as_str() {
                        "a" => { assert_eq!(item.project_count, 2); assert!(item.is_reference); }
                        "b" => { assert_eq!(item.project_count, 2); assert!(!item.is_reference); }
                        "d" => assert_eq!(item.project_count, 1),
                        other => panic!("Unexpected grouped or hidden row: {other}"),
                    }
                }
            }
        }
        let scoped = CatalogFilter { project_id: Some("p".into()), ..filter() };
        let groups = db.catalog_generation_groups_with_references(&scoped, &["b".into()]).unwrap();
        assert!(groups["b"].iter().any(|item| item.asset.id == "older" && item.project_count == 2));
    }
    #[test]
    fn gallery_cache_observes_local_rolled_back_and_external_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("library.db");
        let db = Database::open(&path).unwrap();
        db.migrate().unwrap();
        db.create_project("p","p","/p","/p","user").unwrap();
        let remote = rusqlite::Connection::open(&path).unwrap();
        remote.execute_batch(r#"INSERT INTO assets(id,name,ext,created_at) VALUES('a','a','HEIC',1),('b','b','HEIF',2);
            INSERT INTO canvas_workflows(project_id,revision,document_json) VALUES('p',1,
            '{"runs":[{"steps":{"src":{"generatedAssetIds":["a","b"]}}}]}');"#).unwrap();
        let ids = || db.catalog_ids(&filter(),0,60).unwrap();
        assert_eq!(ids(), ["b"]);
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("UPDATE assets SET thumb_path='changed' WHERE id='a'", []).unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            tx.execute("DELETE FROM canvas_workflows", []).unwrap();
            tx.rollback().unwrap();
        }
        assert_eq!(ids(), ["b"]);
        assert_eq!(db.browser_connection().query_row("SELECT COUNT(*) FROM catalog_cache_version", [], |r| r.get::<_, u32>(0)).unwrap(), 1);
        // Agent image outputs are individual assets, including HEIC/HEIF.
        db.conn.lock().unwrap().execute("UPDATE canvas_workflows SET document_json=json_set(document_json,'$.runs[0].steps.src.agentRunId','run')", []).unwrap();
        assert_eq!(ids(), ["b","a"]);
        remote.execute("UPDATE canvas_workflows SET document_json=json_remove(document_json,'$.runs[0].steps.src.agentRunId')", []).unwrap();
        assert_eq!(ids(), ["b"]);
        remote.execute("DELETE FROM canvas_workflows", []).unwrap();
        assert_eq!(ids(), ["b","a"]);
    }

    #[test]
    #[ignore = "synthetic scoped gallery EXPLAIN and timings"]
    fn gallery_cache_bounds_repeated_history_work() {
        use crate::core::generation_gallery::{WORKFLOW_GALLERY_CTE, CACHED_GALLERY_CTE};
        use std::time::Instant;
        let f = CatalogFilter { project_id: Some("p".into()), ..filter() };
        for projects in [0, 100] {
            let db = fixture();
            for i in 0..projects {
                let id = format!("other{i}");
                db.create_project(&id,&id,&id,&id,"blank").unwrap();
                let runs: Vec<_> = (0..20).map(|n| serde_json::json!({"steps":{"img":{"jobId":format!("job{i}-{n}"),"generatedAssetIds":[format!("output{i}-{n}")]}}})).collect();
                db.conn.lock().unwrap().execute("INSERT INTO canvas_workflows(project_id,revision,document_json) VALUES(?1,1,?2)",
                    rusqlite::params![id,serde_json::json!({"runs":runs}).to_string()]).unwrap();
            }
            let start = Instant::now();
            let cold = db.catalog_page(&f,0,1).unwrap();
            let cold_ms = start.elapsed().as_secs_f64()*1000.;
            assert_eq!(cold[0].id, "a");
            let start = Instant::now();
            db.catalog_overview(&f,None).unwrap();
            let overview_ms = start.elapsed().as_secs_f64()*1000.;
            println!("gallery projects={projects} production cold_page_ms={cold_ms:.2} warm_overview_ms={overview_ms:.2}");
            let conn = db.conn.lock().unwrap();
            for (label, provenance) in [("legacy",WORKFLOW_GALLERY_CTE),("cached",CACHED_GALLERY_CTE)] {
                let (sql, mut values) = f.gallery_sql("a.id",provenance).unwrap();
                values.extend([Value::Integer(1),Value::Integer(0)]);
                let mut plan = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
                let nodes: Vec<String> = plan.query_map(params_from_iter(&values), |r|r.get(3)).unwrap().collect::<Result<_,_>>().unwrap();
                let expands = nodes.iter().any(|n| n.contains("workflow_steps"));
                assert_eq!(expands,label=="legacy");
                let start = Instant::now();
                let mut stmt = conn.prepare(&sql).unwrap();
                let ids = stmt.query_map(params_from_iter(&values),|r|r.get::<_,String>(0)).unwrap().collect::<Result<Vec<_>,_>>().unwrap();
                assert_eq!(ids,["a"]);
                println!("gallery projects={projects} query={label} page_ms={:.2} vm_steps={} expands_workflows={expands}",
                    start.elapsed().as_secs_f64()*1000.,stmt.get_status(rusqlite::StatementStatus::VmStep));
            }
        }
    }

    #[test]
    fn all_media_includes_each_kind_and_keeps_visibility() {
        let db = fixture();
        db.conn.lock().unwrap().execute_batch("INSERT INTO assets(id,name,ext,created_at,library_hidden) VALUES('audio','sound','mp3',12,0),('text','note','md',13,0);").unwrap();
        let all = CatalogFilter { media: "all".into(), ..filter() };
        let ids = db.catalog_ids(&all, 0, 2000).unwrap();
        for id in ["a", "d", "audio", "text"] { assert!(ids.contains(&id.to_string()), "missing {id}"); }
        assert!(!ids.contains(&"e".to_string()));
        let project = CatalogFilter { project_id: Some("p".into()), ..all };
        assert!(!db.catalog_ids(&project, 0, 2000).unwrap().contains(&"audio".to_string()));
    }
    #[test]
    fn graph_batches_keep_all_memberships_without_duplicate_images() {
        let db = fixture();
        let first = db.catalog_graph_page(&filter(), None, 1).unwrap();
        assert_eq!(first.assets.len(), 1);
        assert_eq!(first.assets[0].id, "a");
        assert_eq!(first.assets[0].tag_ids, vec!["a", "b"]);
        assert_eq!(first.after.as_deref(), Some("a"));
        let rest = db
            .catalog_graph_page(&filter(), first.after.as_deref(), 512)
            .unwrap();
        assert_eq!(
            rest.assets
                .iter()
                .map(|a| a.id.as_str())
                .collect::<Vec<_>>(),
            vec!["b", "c", "f"]
        );
        assert!(rest.assets[1].tag_ids.is_empty());
        assert!(rest.after.is_none());
        let mut expected = db.catalog_ids(&filter(), 0, 2000).unwrap();
        expected.sort();
        let all = db.catalog_graph_page(&filter(), None, 512).unwrap();
        assert_eq!(
            all.assets.iter().map(|a| a.id.clone()).collect::<Vec<_>>(),
            expected
        );
        let project = db
            .catalog_graph_page(
                &CatalogFilter {
                    project_id: Some("p".into()),
                    ..filter()
                },
                None,
                512,
            )
            .unwrap();
        assert_eq!(project.assets.len(), 1);
        assert_eq!(project.assets[0].id, "a");
        assert_eq!(project.assets[0].tag_ids, vec!["a", "b"]);
    }

    #[test]
    fn graph_filters_and_limit_match_catalog_visibility() {
        let db = fixture();
        for f in [
            CatalogFilter {
                query: Some("%_".into()),
                ..filter()
            },
            CatalogFilter {
                generated: Some(true),
                ..filter()
            },
            CatalogFilter {
                color: Some("red".into()),
                ..filter()
            },
            CatalogFilter {
                project_id: Some("missing".into()),
                ..filter()
            },
        ] {
            let mut expected = db.catalog_ids(&f, 0, 2000).unwrap();
            expected.sort();
            assert_eq!(
                db.catalog_graph_page(&f, None, 512)
                    .unwrap()
                    .assets
                    .into_iter()
                    .map(|a| a.id)
                    .collect::<Vec<_>>(),
                expected
            );
        }
        assert_eq!(
            db.catalog_graph_page(&filter(), None, -1)
                .unwrap()
                .assets
                .len(),
            1
        );
        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            for i in 0..520 {
                tx.execute(
                    "INSERT INTO assets(id,name,ext) VALUES(?1,'graph','jpg')",
                    [format!("graph-{i:06}")],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        let first = db.catalog_graph_page(&filter(), None, i64::MAX).unwrap();
        assert_eq!(first.assets.len(), 512);
        let second = db
            .catalog_graph_page(&filter(), first.after.as_deref(), 512)
            .unwrap();
        assert_eq!(second.assets.len(), 12);
        assert!(second.after.is_none());
    }

    #[test]
    fn bounded_pages_have_stable_ties_null_dates_and_unique_ids() {
        let db = fixture();
        let f = filter();
        let ids = db.catalog_ids(&f, 0, 2000).unwrap();
        assert_eq!(ids, vec!["f", "a", "b", "c"]);
        let paged = (0..4)
            .flat_map(|offset| {
                db.catalog_page(&f, offset, 1)
                    .unwrap()
                    .into_iter()
                    .map(|a| a.id)
            })
            .collect::<Vec<_>>();
        assert_eq!(paged, ids);
        assert!(db.catalog_page(&f, 4, 60).unwrap().is_empty());
        assert_eq!(db.catalog_page(&f, -4, -1).unwrap().len(), 1);
    }

    #[test]
    fn flat_overview_skips_metadata_and_tags_overview_keeps_it() {
        let db = fixture();
        let collection = db.save_collection_node(None, "Collection", None).unwrap();
        db.conn.lock().unwrap().execute_batch(r#"
            INSERT INTO task_queue(id,kind,payload,created_at,project_id)
            VALUES('example','generation','{"prompt":"A test prompt"}',1,'p');
        "#).unwrap();

        let flat = db.catalog_overview(&filter(), Some("p")).unwrap();
        assert_eq!(flat.total, 4);
        assert_eq!(flat.untagged, 0);
        assert!(flat.catalog.tags.is_empty());
        assert!(flat.catalog.collections.is_empty());
        assert!(flat.catalog.prompts.is_empty());
        assert!(flat.catalog.tag_asset_ids.is_empty());

        let tags_filter = CatalogFilter { kind: "tags".into(), ..filter() };
        let overview = db.catalog_overview(&tags_filter, Some("p")).unwrap();
        assert_eq!(overview.total, 4);
        assert_eq!(overview.untagged, 2);
        assert!(overview.catalog.tag_asset_ids.is_empty());
        assert_eq!(overview.catalog.collections[0].id, collection);
        assert_eq!(overview.catalog.prompts, ["A test prompt"]);
        let tag = overview.catalog.tags.iter().find(|tag| tag.id == "a").unwrap();
        assert_eq!(tag.count, 2);
        assert_eq!(tag.project_count, 1);
    }
    #[test]
    fn counts_ids_and_pages_share_filters_and_project_visibility() {
        let db = fixture();
        for (f, expected) in [
            (
                CatalogFilter {
                    query: Some("%_".into()),
                    ..filter()
                },
                vec!["a"],
            ),
            (
                CatalogFilter {
                    generated: Some(true),
                    ..filter()
                },
                vec!["b"],
            ),
            (
                CatalogFilter {
                    generated: Some(false),
                    color: Some("red".into()),
                    ..filter()
                },
                vec!["a"],
            ),
            (
                CatalogFilter {
                    project_id: Some("p".into()),
                    ..filter()
                },
                vec!["a"],
            ),
            (
                CatalogFilter {
                    project_id: Some("missing".into()),
                    ..filter()
                },
                vec![],
            ),
            (
                CatalogFilter {
                    media: "videos".into(),
                    ..filter()
                },
                vec!["d"],
            ),
            (
                CatalogFilter {
                    kind: "tags".into(),
                    id: Some("b".into()),
                    ..filter()
                },
                vec!["a"],
            ),
            (
                CatalogFilter {
                    kind: "tags".into(),
                    id: Some("__catalog_untagged__".into()),
                    ..filter()
                },
                vec!["f", "c"],
            ),
        ] {
            assert_eq!(db.catalog_ids(&f, 0, 2000).unwrap(), expected);
            assert_eq!(
                db.catalog_overview(&f, Some("p")).unwrap().total,
                expected.len() as i64
            );
            assert_eq!(
                db.catalog_page(&f, 0, 60)
                    .unwrap()
                    .into_iter()
                    .map(|a| a.id)
                    .collect::<Vec<_>>(),
                expected
            );
        }
        assert!(db
            .catalog_page(
                &CatalogFilter {
                    media: "bogus".into(),
                    ..filter()
                },
                0,
                60
            )
            .is_err());
    }
    #[test]
    fn conversation_gallery_collapses_before_paging_and_filters_every_member() {
        let db = fixture();
        db.record_generation_conversation("generated", "conversation").unwrap();
        db.record_generation_conversation("continuation", "conversation").unwrap();
        {
            let conn = db.conn.lock().unwrap();
            for index in 0..75 {
                conn.execute("INSERT INTO assets(id,name,ext,created_at,generation_session_id) VALUES(?1,?1,'png',10,'continuation')", [format!("g{index:03}")]).unwrap();
            }
            conn.execute_batch("INSERT INTO assets(id,name,ext,created_at,generation_session_id) VALUES('video','video','mp4',30,'continuation'),('other','other','png',9,'independent');
                INSERT INTO asset_tags(asset_id,tag_id) VALUES('g000','a');
                INSERT INTO project_assets(project_id,asset_id,created_at) VALUES('p','g000',1),('p','g001',1);
                INSERT INTO asset_colors(asset_id,bucket) VALUES('g000','blue');").unwrap();
        }
        let f = CatalogFilter { generated: Some(true), ..filter() };
        assert_eq!(db.catalog_overview(&f, None).unwrap().total, 2);
        assert_eq!(db.catalog_ids(&f, 0, 1).unwrap(), vec!["g074"]);
        assert_eq!(db.catalog_page(&f, 1, 1).unwrap()[0].id, "other");
        let group = db.catalog_generation_groups(&f, &["g074".into()]).unwrap();
        assert_eq!(group["g074"].len(), 76);
        assert_eq!(group["g074"].first().unwrap().id, "b");
        assert_eq!(group["g074"].last().unwrap().id, "g074");
        for (scope, expected) in [
            (CatalogFilter { project_id: Some("p".into()), ..f.clone() }, vec!["g000", "g001"]),
            (CatalogFilter { kind: "tags".into(), id: Some("a".into()), ..f.clone() }, vec!["b", "g000"]),
            (CatalogFilter { color: Some("blue".into()), ..f.clone() }, vec!["b", "g000"]),
            (CatalogFilter { query: Some("g07".into()), ..f.clone() }, vec!["g070", "g071", "g072", "g073", "g074"]),
            (CatalogFilter { media: "videos".into(), ..f.clone() }, vec!["video"]),
        ] {
            let head = db.catalog_ids(&scope, 0, 60).unwrap();
            assert_eq!(head, vec![expected.last().unwrap().to_string()]);
            assert_eq!(db.catalog_overview(&scope, None).unwrap().total, 1);
            let groups = db.catalog_generation_groups(&scope, &head).unwrap();
            assert_eq!(groups[&head[0]].iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), expected);
        }
        db.conn.lock().unwrap().execute("UPDATE assets SET library_hidden=1 WHERE id='g074'", []).unwrap();
        assert_eq!(db.catalog_ids(&f, 0, 1).unwrap(), vec!["g073"]);
        assert_eq!(db.catalog_generation_groups(&f, &["g073".into()]).unwrap()["g073"].len(), 75);
    }
    #[test]
    fn nested_collections_dedupe_and_empty_scope_does_not_read_whole_library() {
        let db = fixture();
        let root = db.save_collection_node(None, "Root", None).unwrap();
        let child = db.save_collection_node(None, "Child", Some(&root)).unwrap();
        db.set_collection_members(&root, &["a".into()], true)
            .unwrap();
        db.set_collection_members(&child, &["a".into(), "b".into()], true)
            .unwrap();
        let mut f = CatalogFilter {
            kind: "collections".into(),
            id: Some(root),
            ..filter()
        };
        assert_eq!(db.catalog_ids(&f, 0, 2000).unwrap(), vec!["a", "b"]);
        f.id = None;
        assert_eq!(db.catalog_overview(&f, None).unwrap().total, 0);
    }
    #[test]
    fn page_size_is_capped_even_for_an_untrusted_caller() {
        let db = fixture();
        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            for i in 0..250 {
                tx.execute(
                    "INSERT INTO assets(id,name,ext) VALUES(?1,'extra','jpg')",
                    [format!("x{i:06}")],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        assert_eq!(db.catalog_page(&filter(), 0, i64::MAX).unwrap().len(), 240);
    }
    #[test]
    fn missing_colors_reuse_saved_values_and_failed_thumbnails_do_not_stop_batch() {
        let db = fixture();
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE assets SET colors='[\"#D92424\"]' WHERE id='c'", [])
            .unwrap();
        let f = CatalogFilter {
            color: Some("red".into()),
            ..filter()
        };
        assert_eq!(db.catalog_ids(&f, 0, 60).unwrap(), vec!["a"]);
        let batch = db.catalog_prepare_colors(&f, None).unwrap();
        assert_eq!(batch.updated, 1);
        assert_eq!(batch.failed, 1);
        assert!(!batch.more);
        assert_eq!(db.catalog_ids(&f, 0, 60).unwrap(), vec!["a", "c"]);
        assert_eq!(db.catalog_prepare_colors(&f, None).unwrap().updated, 0);
        assert_eq!(
            db.catalog_prepare_colors(&f, batch.after.as_deref())
                .unwrap()
                .failed,
            0
        );
    }
    #[test]
    #[ignore = "explicit synthetic 300k benchmark; no real files or model calls"]
    fn benchmark_300k_catalog() {
        let db = fixture();
        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            for i in 0..300_000 {
                let id = format!("bench-{i:026}");
                tx.execute("INSERT INTO assets(id,name,ext,created_at,width,height,store_path,thumb_path) VALUES(?1,?1,'jpg',?2,1200,800,'/synthetic.jpg','/synthetic-thumb.jpg')",rusqlite::params![id,i]).unwrap();
                tx.execute(
                    "INSERT INTO asset_tags(asset_id,tag_id) VALUES(?1,'a'),(?1,'b')",
                    [id],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        for offset in [0, 150_000, 299_940] {
            let start = std::time::Instant::now();
            let page = db.catalog_page(&filter(), offset, 60).unwrap();
            assert_eq!(page.len(), 60);
            eprintln!("300k page offset={offset}: {:?}", start.elapsed());
        }
        let start = std::time::Instant::now();
        let summary = db.catalog_overview(&filter(), None).unwrap();
        assert_eq!(summary.total, 300_004);
        eprintln!(
            "300k summary kind=all: {:?}; response bytes={}",
            start.elapsed(),
            serde_json::to_vec(&summary).unwrap().len()
        );
        assert!(summary.catalog.tags.is_empty());
        assert!(summary.catalog.tag_asset_ids.is_empty());
    }

    #[test]
    fn catalog_page_and_connection_entries_report_current_has_analysis() {
        let db = fixture();
        let hash = "a".repeat(64);
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch(&format!(
                "INSERT INTO assets(id,name,ext,size,file_mtime,created_at) VALUES
                    ('img-cap','img-cap','png',10,20,100),
                    ('img-meta','img-meta','png',10,20,101),
                    ('vid-fast','vid-fast','mp4',10,20,102),
                    ('vid-tr','vid-tr','mp4',10,20,103),
                    ('vid-shots-ok','vid-shots-ok','mp4',10,20,104),
                    ('vid-shots-cuts','vid-shots-cuts','mp4',10,20,105),
                    ('vid-noaudio','vid-noaudio','mp4',10,20,106),
                    ('vid-nospeech','vid-nospeech','mp4',10,20,107),
                    ('vid-running','vid-running','mp4',10,20,108),
                    ('vid-stale','vid-stale','mp4',99,20,109),
                    ('aud-tr','aud-tr','mp3',10,20,110),
                    ('aud-none','aud-none','wav',10,20,111);
                 INSERT INTO creative_file_fingerprints(asset_id,sha256) VALUES
                    ('vid-fast','{hash}'),('vid-tr','{hash}'),('vid-shots-ok','{hash}'),
                    ('vid-shots-cuts','{hash}'),('vid-noaudio','{hash}'),('vid-nospeech','{hash}'),
                    ('vid-running','{hash}'),('vid-stale','{hash}'),('aud-tr','{hash}');
                 INSERT INTO analyses(id,asset_id,kind,payload,created_at) VALUES
                    ('an-cap','img-cap','caption','{{\"text\":\"caption\"}}',1),
                    ('an-meta','img-meta','generation_meta','{{\"prompt\":\"hi\"}}',1),
                    ('an-draft','img-meta','draft_workspace','01AN0000000000000000000000',1),
                    ('an-ann','img-meta','annotation','{{}}',1),
                    ('an-fast','vid-fast','video_analysis','{{\"schemaVersion\":1,\"current\":true,\"status\":\"completed\",\"sourceHash\":\"{hash}\",\"assetSize\":10,\"assetModified\":20,\"indexedHash\":\"{hash}\",\"stamp\":{{\"size\":10,\"modifiedNanos\":\"1\"}},\"text\":\"scene\"}}',1),
                    ('an-tr','vid-tr','video_transcript','{{\"current\":true,\"status\":\"completed\",\"sourceHash\":\"{hash}\",\"assetSize\":10,\"assetModified\":20,\"indexedHash\":\"{hash}\",\"text\":\"hello\"}}',1),
                    ('an-shots-ok','vid-shots-ok','video_shots','{{\"current\":true,\"sourceHash\":\"{hash}\",\"registration\":{{\"assetSize\":10,\"assetModified\":20,\"indexedHash\":\"{hash}\"}}}}',1),
                    ('an-shots-cuts','vid-shots-cuts','video_shots','{{\"current\":true,\"sourceHash\":\"{hash}\",\"registration\":{{\"assetSize\":10,\"assetModified\":20,\"indexedHash\":\"{hash}\"}}}}',1),
                    ('an-noaudio','vid-noaudio','video_transcript','{{\"current\":true,\"status\":\"no_audio\",\"sourceHash\":\"{hash}\",\"assetSize\":10,\"assetModified\":20,\"indexedHash\":\"{hash}\",\"text\":\"\"}}',1),
                    ('an-nospeech','vid-nospeech','video_transcript','{{\"current\":true,\"status\":\"no_speech\",\"sourceHash\":\"{hash}\",\"assetSize\":10,\"assetModified\":20,\"indexedHash\":\"{hash}\",\"text\":\"\"}}',1),
                    ('an-running','vid-running','video_transcript','{{\"current\":true,\"status\":\"running\",\"sourceHash\":\"{hash}\",\"assetSize\":10,\"assetModified\":20,\"indexedHash\":\"{hash}\",\"text\":\"\"}}',1),
                    ('an-stale','vid-stale','video_analysis','{{\"schemaVersion\":1,\"current\":true,\"status\":\"completed\",\"sourceHash\":\"{hash}\",\"assetSize\":10,\"assetModified\":20,\"indexedHash\":\"{hash}\",\"stamp\":{{\"size\":10,\"modifiedNanos\":\"1\"}},\"text\":\"stale\"}}',1),
                    ('an-aud','aud-tr','video_transcript','{{\"current\":true,\"status\":\"completed\",\"sourceHash\":\"{hash}\",\"assetSize\":10,\"assetModified\":20,\"indexedHash\":\"{hash}\",\"text\":\"speech\"}}',1);
                 INSERT INTO video_shot_results(plan_id,interval_id,texts,visible) VALUES
                    ('an-shots-ok','0-1000','[\"shot\"]',1),
                    ('an-shots-cuts','0-1000','[\"hidden\"]',0);
                 INSERT INTO connected_roots(id,path) VALUES('r-ha','/r-ha');
                 INSERT INTO connected_folders(id,root_id,path,name) VALUES('f-ha','r-ha','/r-ha','F');
                 INSERT INTO connected_entries(id,folder_id,asset_id,path,name,is_reference) VALUES
                    ('ce-fast','f-ha','vid-fast','/r-ha/fast.mp4','fast.mp4',0),
                    ('ce-cuts','f-ha','vid-shots-cuts','/r-ha/cuts.mp4','cuts.mp4',0);"
            )).unwrap();
        }

        let page = db.catalog_page_with_references(
            &CatalogFilter { kind: "all".into(), media: "all".into(), ..Default::default() },
            0, 60,
        ).unwrap();
        let by_id: HashMap<String, bool> = page.into_iter().map(|row| (row.asset.id, row.has_analysis)).collect();
        for expected_true in ["img-cap", "vid-fast", "vid-tr", "vid-shots-ok", "aud-tr"] {
            assert_eq!(by_id.get(expected_true), Some(&true), "{expected_true} should report has_analysis=true");
        }
        for expected_false in ["img-meta", "vid-shots-cuts", "vid-noaudio", "vid-nospeech", "vid-running", "vid-stale", "aud-none"] {
            assert_eq!(by_id.get(expected_false), Some(&false), "{expected_false} should report has_analysis=false");
        }

        let entries = db.read_connection_entries(&["ce-fast".into(), "ce-cuts".into()]).unwrap();
        assert!(entries[0].has_analysis);
        assert!(!entries[1].has_analysis);
    }
}
