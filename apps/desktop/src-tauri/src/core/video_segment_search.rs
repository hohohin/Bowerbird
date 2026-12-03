//! Local catalog scope and bounded ranking for an explicitly authorized chat turn.
use crate::core::catalog_browser::CatalogFilter;
use crate::error::{AppError, AppResult};
use rusqlite::{params_from_iter, types::Value, Connection};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(tag = "scope", rename_all = "lowercase", deny_unknown_fields)]
pub enum SequenceScope {
    Project,
    Folder {
        #[serde(rename = "folderId")]
        folder_id: String,
    },
    All,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SequenceGrant {
    pub library: SequenceScope,
    #[serde(default)]
    pub allow_write: bool,
    pub sequence_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Search {
    pub queries: Vec<String>,
    #[serde(default)]
    pub orientation: Orientation,
    #[serde(default = "default_limit")]
    pub limit: usize,
}
fn default_limit() -> usize {
    15
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Orientation {
    #[default]
    Any,
    Landscape,
    Portrait,
}

impl Search {
    pub fn terms(&self) -> AppResult<Vec<String>> {
        if !(1..=8).contains(&self.queries.len())
            || !(1..=30).contains(&self.limit)
            || self
                .queries
                .iter()
                .any(|s| s.trim().is_empty() || s.chars().count() > 120)
        {
            return Err(AppError::Other(
                "检索需要 1–8 个有效关键词，最多返回 30 项素材".into(),
            ));
        }
        let mut out: Vec<_> = self
            .queries
            .iter()
            .map(|s| s.trim().to_lowercase())
            .collect();
        out.sort();
        out.dedup();
        Ok(out)
    }
}

impl SequenceScope {
    fn condition(&self, project: &str) -> AppResult<(String, Vec<Value>)> {
        let filter = CatalogFilter {
            kind: if matches!(self, Self::Folder { .. }) {
                "connections"
            } else {
                "all"
            }
            .into(),
            project_id: matches!(self, Self::Project).then(|| project.to_owned()),
            media: "videos".into(),
            ..Default::default()
        };
        let (mut condition, mut params) = filter.sql()?;
        if let Self::Folder { folder_id } = self {
            if folder_id.trim().is_empty() {
                return Err(AppError::Other("请选择本轮允许检索的文件夹".into()));
            }
            condition.push_str(" AND EXISTS (WITH RECURSIVE scope(id) AS (
                SELECT f.id FROM connected_folders f JOIN connected_roots r ON r.id=f.root_id
                WHERE f.id=? AND f.available=1 AND r.available=1
                UNION SELECT f.id FROM connected_folders f JOIN scope s ON f.parent_id=s.id WHERE f.available=1
            ) SELECT 1 FROM connected_entries e JOIN scope s ON s.id=e.folder_id WHERE e.asset_id=a.id AND e.available=1)");
            params.push(Value::Text(folder_id.clone()));
        }
        Ok((condition, params))
    }

    pub fn includes(&self, conn: &Connection, project: &str, asset: &str) -> AppResult<bool> {
        let (condition, mut params) = self.condition(project)?;
        params.push(Value::Text(asset.into()));
        Ok(conn.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM assets a WHERE {condition} AND a.id=?)"),
            params_from_iter(params),
            |row| row.get(0),
        )?)
    }

    pub fn page(
        &self,
        conn: &Connection,
        project: &str,
        after: &str,
        orientation: &Orientation,
        terms: &[String],
    ) -> AppResult<Vec<(String, i64)>> {
        let (condition, mut params) = self.condition(project)?;
        params.push(Value::Text(after.into()));
        let dimensions = match orientation {
            Orientation::Any => "1",
            Orientation::Portrait => "a.width>0 AND a.height>a.width",
            Orientation::Landscape => "a.height>0 AND a.width>a.height",
        };
        let mut keyword = Vec::new();
        for term in terms {
            keyword.push("(instr(lower(v.payload),?)>0 OR (v.kind='video_shots' AND EXISTS (
                SELECT 1 FROM video_shot_results sr WHERE sr.plan_id=v.id AND sr.visible=1
                AND (instr(lower(sr.texts),?)>0 OR instr(lower(COALESCE(sr.facts,'')),?)>0))))",
            );
            params.extend(std::iter::repeat_n(Value::Text(term.clone()), 3));
        }
        let keyword = keyword.join(" OR ");
        let sql = format!(
            "SELECT a.id,CAST(ROUND(a.duration*1000) AS INTEGER) FROM assets a
            WHERE {condition} AND {dimensions} AND a.id>? AND a.duration>0
            AND EXISTS (SELECT 1 FROM analyses v WHERE v.asset_id=a.id
                AND v.kind IN ('video_shots','video_transcript','video_analysis') AND ({keyword}))
            ORDER BY a.id LIMIT 64"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(params), |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub in_ms: i64,
    pub out_ms: i64,
    pub summary: String,
    pub source: &'static str,
    #[serde(skip)]
    score: usize,
}

pub fn consider(
    found: &mut Vec<Segment>,
    terms: &[String],
    source: &'static str,
    range: (i64, i64),
    text: &str,
) {
    let (in_ms, out_ms) = range;
    if in_ms < 0 || out_ms.saturating_sub(in_ms) < 200 {
        return;
    }
    let folded = text.to_lowercase();
    let matches = terms.iter().filter(|q| folded.contains(q.as_str())).count();
    if matches == 0 {
        return;
    }
    let summary = text.trim().chars().take(200).collect();
    let priority = match source {
        "shot" => 2,
        "transcript" => 1,
        _ => 0,
    };
    let score = matches * 3 + priority;
    if let Some(i) = found
        .iter()
        .position(|s| s.in_ms == in_ms && s.out_ms == out_ms)
    {
        if found[i].score >= score {
            return;
        }
        found.remove(i);
    }
    found.push(Segment {
        in_ms,
        out_ms,
        summary,
        source,
        score,
    });
    found.sort_by_key(|s| (std::cmp::Reverse(s.score), s.in_ms, s.out_ms));
    found.truncate(8);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn video_segment_search_orders_bounds_and_deduplicates() {
        let mut matches = vec![];
        let terms = vec!["苹果".to_owned()];
        for i in (0..10).rev() {
            consider(
                &mut matches,
                &terms,
                "transcript",
                (i * 1000, i * 1000 + 400),
                "一个苹果",
            );
        }
        consider(&mut matches, &terms, "shot", (0, 400), &"苹果".repeat(200));
        consider(&mut matches, &terms, "shot", (0, 199), "苹果");
        assert_eq!(matches.len(), 8);
        assert_eq!(matches[0].source, "shot");
        assert_eq!(matches[0].summary.chars().count(), 200);
        assert!(matches.iter().all(|s| s.out_ms - s.in_ms >= 200));
    }
}
