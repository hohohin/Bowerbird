//! Canvas-unit placement shared by native generation and artifact delivery.
use rusqlite::{OptionalExtension, Transaction};

use crate::core::creative_session_contract::{CreativeNodeKind, CreativeNodeRole};
use crate::error::AppResult;

use super::{CanvasNode, ProjectCanvasSnapshot};
use super::repository::project_canvas_snapshot_tx;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug)]
pub(in crate::core) struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub(in crate::core) fn workflow_rect(node: &Value) -> Rect {
    let kind = node["kind"].as_str().unwrap_or("");
    let size = |key: &str, fallback: f64| {
        node["layoutSize"][key]
            .as_f64()
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(fallback)
    };
    Rect {
        x: node["x"].as_f64().unwrap_or(0.0),
        y: node["y"].as_f64().unwrap_or(0.0),
        width: size(
            "width",
            if kind == "trigger" {
                196.0
            } else {
                320.0
            },
        ),
        height: size(
            "height",
            if kind == "trigger" {
                92.0
            } else if kind == "comfy-video" {
                360.0
            } else {
                280.0
            },
        ),
    }
}

pub(in crate::core) fn near(card: Rect, obstacles: &[Rect], minimum_x: f64) -> (f64, f64) {
    let fits = |x: f64, y: f64| {
        x >= minimum_x
            && !obstacles.iter().any(|other| {
                x < other.x + other.width + 32.0
                    && x + card.width + 32.0 > other.x
                    && y < other.y + other.height + 32.0
                    && y + card.height + 32.0 > other.y
            })
    };
    if fits(card.x, card.y) {
        return (card.x, card.y);
    }
    let mut candidates = Vec::new();
    for other in obstacles {
        let left = other.x - card.width - 32.0;
        let right = other.x + other.width + 32.0;
        let top = other.y - card.height - 32.0;
        let bottom = other.y + other.height + 32.0;
        candidates.extend([
            (right, card.y),
            (card.x, bottom),
            (card.x, top),
            (left, card.y),
            (right, bottom),
            (right, top),
            (left, bottom),
            (left, top),
        ]);
    }
    let distance = |p: &(f64, f64)| (p.0 - card.x).powi(2) + (p.1 - card.y).powi(2);
    candidates.sort_by(|a, b| {
        distance(a)
            .total_cmp(&distance(b))
            .then(b.0.total_cmp(&a.0))
            .then(b.1.total_cmp(&a.1))
    });
    candidates
        .into_iter()
        .find(|&(x, y)| fits(x, y))
        .unwrap_or((card.x, card.y))
}

fn turn(data: &Value, output: bool) -> Option<(String, String)> {
    let data = if output { &data["execution"] } else { data };
    Some((
        data["job_id"].as_str()?.into(),
        data["turn_key"].as_str()?.into(),
    ))
}

fn gallery_key(payload: &Value) -> Option<&str> {
    ["workflow_generation_group", "conversation_id", "job_id"]
        .into_iter()
        .find_map(|key| payload[key].as_str().filter(|key| !key.is_empty()))
}

/// Presentation-only history must not reserve invisible rectangles. Source IDs,
/// files and persisted positions remain untouched.
pub(super) fn obstacles(
    tx: &Transaction<'_>,
    project: &str,
    workflow: &Value,
    excluded: &[&str],
) -> AppResult<Vec<Rect>> {
    visible_obstacles(tx, project, workflow, excluded, None)
}

// Deliveries can land inside sections. A new batch should respect unrelated sections,
// while a conversation inside a section can still create cards beside itself.
pub(in crate::core) fn visible_obstacles(
    tx: &Transaction<'_>,
    project: &str,
    workflow: &Value,
    excluded: &[&str],
    batch_source: Option<Rect>,
) -> AppResult<Vec<Rect>> {
    let snapshot = project_canvas_snapshot_tx(tx, project)?;
    Ok(obstacles_in_snapshot(&snapshot, workflow, excluded, batch_source))
}

pub(super) fn obstacles_in_snapshot(
    snapshot: &ProjectCanvasSnapshot,
    workflow: &Value,
    excluded: &[&str],
    batch_source: Option<Rect>,
) -> Vec<Rect> {
    let archived: HashSet<_> = snapshot
        .threads
        .iter()
        .filter(|t| t.archived_at.is_some())
        .map(|t| t.id.as_str())
        .collect();
    let mut contained: HashSet<String> = snapshot
        .group_items
        .iter()
        .map(|i| i.node_id.clone())
        .collect();
    let mut hidden = contained.clone();
    hidden.extend(excluded.iter().map(|id| id.to_string()));
    for node in workflow["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|n| n["kind"] == "comfy-video" || n["generation"]["media"] == "video")
    {
        hidden.extend(
            node["sessionNodeIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|id| id.as_str().map(String::from)),
        );
        hidden.extend(node["activeSessionNodeId"].as_str().map(String::from));
    }
    let mut nodes: Vec<_> = snapshot
        .nodes
        .iter()
        .filter(|n| {
            n.hidden_at.is_none() && !n.thread_id.as_deref().is_some_and(|t| archived.contains(t))
        })
        .map(|n| {
            (
                n,
                serde_json::from_str::<Value>(&n.payload_json).unwrap_or_default(),
            )
        })
        .collect();
    nodes.sort_by(|a, b| {
        a.0.created_at
            .cmp(&b.0.created_at)
            .then(a.0.id.cmp(&b.0.id))
    });
    let embedded: HashSet<String> = nodes
        .iter()
        .flat_map(|(_, p)| {
            p["cells"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|row| row.as_array().into_iter().flatten())
                .filter_map(|cell| {
                    cell["generation_ref"]["session_node_id"]
                        .as_str()
                        .map(String::from)
                })
        })
        .collect();
    let nodes_by_id: HashMap<_, _> = nodes.iter().map(|(node, p)| (node.id.as_str(), p)).collect();
    let workflow_nodes: HashMap<_, _> = array(&workflow["nodes"])
        .filter_map(|node| Some((node["id"].as_str()?, node)))
        .collect();
    let image_sources: Vec<_> = array(&workflow["nodes"])
        .filter(|node| node["kind"] == "generation" && node["generation"]["media"] != "video")
        .filter_map(|node| Some((format!("workflow:{}", serde_json::json!([snapshot.canvas.project_id, node["id"].as_str()?])), node)))
        .collect();
    let outputs: Vec<_> = nodes.iter().filter(|(node, _)| {
        node.kind == CreativeNodeKind::Asset && node.role == Some(CreativeNodeRole::Output) && node.asset_id.is_some()
    }).collect();
    for writer in array(&workflow["nodes"]) {
        let target = &writer["textTarget"];
        if target["image"] != true { continue; }
        let Some(note) = target["nodeId"].as_str().and_then(|id| nodes_by_id.get(id)) else { continue; };
        if !matches!(note["note_type"].as_str(), Some("text" | "images")) { continue; }
        let assets: HashSet<_> = array(&note["cells"]).flat_map(array)
            .filter(|cell| target["cellId"].is_string() && (cell["id"] == target["cellId"] || target["cellId"] == "*")
                || array(&target["cellIds"]).any(|id| id == &cell["id"]))
            .flat_map(|cell| array(&cell["image_refs"]).filter_map(|image| image["asset_id"].as_str()))
            .collect();
        if assets.is_empty() { continue; }
        for input in array(&writer["inputs"]["image"]) {
            let generator = input["nodeId"].as_str().and_then(|id| workflow_nodes.get(id))
                .filter(|node| node["kind"] == "generation");
            let session = match generator {
                Some(node) if node.get("activeSessionNodeId").is_none() => array(&node["sessionNodeIds"]).last().and_then(Value::as_str),
                Some(node) => node["activeSessionNodeId"].as_str(),
                None => input["canvasNodeId"].as_str(),
            };
            let input_turn = session.and_then(|id| nodes_by_id.get(id)).and_then(|p| turn(p, false));
            for (node, p) in &outputs {
                let asset = node.asset_id.as_deref().unwrap();
                if assets.contains(asset) && input["assetNodeId"].as_str().is_none_or(|id| id == node.id)
                    && input["assetId"].as_str().map_or_else(|| input_turn.is_some() && turn(p, true) == input_turn, |id| id == asset)
                {
                    contained.insert(node.id.clone());
                }
            }
        }
    }
    hidden.extend(contained.iter().cloned());
    hidden.extend(embedded.iter().cloned());
    let mut delivered = HashMap::<_, Vec<_>>::new();
    for (node, p) in outputs {
        if !contained.contains(&node.id) {
            if let Some(identity) = turn(p, true) {
                delivered.entry(identity).or_default().push((node, p));
            }
        }
    }
    for (group, source) in image_sources {
        let mut galleries = HashSet::new();
        let mut empty_sessions = Vec::new();
        for (node, p) in nodes.iter().filter(|(node, p)| node.kind == CreativeNodeKind::Prompt
            && (p["workflow_generation_group"] == group.as_str() || owns_session(source, &node.id)))
        {
            if p["generation_group_dissolved"] == true {
                hidden.insert(node.id.clone());
                continue;
            }
            let key = gallery_key(p).filter(|key| !key.starts_with("asset:"));
            let outputs = turn(p, false).and_then(|identity| delivered.get(&identity));
            if let Some(outputs) = outputs {
                let video_output = |output: &CanvasNode, data: &Value| output.output_is_video.unwrap_or_else(|| {
                    output.id.starts_with("workflow-video:") || output.id.starts_with("workflow-comfy:")
                        || data["snapshot"]["name"].as_str().and_then(|name| name.rsplit_once('.'))
                            .is_some_and(|(_, ext)| crate::media::probe::is_video(ext))
                });
                if outputs.iter().any(|(output, data)| video_output(output, data)) {
                    hidden.insert(node.id.clone());
                } else if let Some(key) = key.filter(|_| outputs.iter().any(|(_, data)| data["generation_group_dissolved"] != true
                    && data["workflow_source"].as_str().is_none_or(|id| source["id"] == id)
                    && data["workflow_generation_group"].as_str().is_none_or(|key| !key.starts_with("workflow:") || key == group)
                    && p["workflow_generation_group"].as_str().is_none_or(|key| !key.starts_with("workflow:") || key == group)))
                {
                    galleries.insert(key);
                }
            } else {
                let video = p["provider"].as_str().is_some_and(|provider| provider.starts_with("bowerbird-cloud-video_"));
                empty_sessions.push((node, if video { None } else { key }));
            }
        }
        hidden.extend(empty_sessions.into_iter().filter(|(_, key)| key.is_none_or(|key| !galleries.contains(key)))
            .map(|(node, _)| node.id.clone()));
    }
    let mut galleries = HashSet::new();
    let mut anchors = HashMap::<String, String>::new();
    let mut anchor_sizes = HashMap::new();
    let mut image_only = HashMap::new();
    let mut folded_turns = HashMap::new();
    let output_turns: HashSet<_> = nodes.iter()
        .filter(|(node, _)| node.kind == CreativeNodeKind::Asset && node.role == Some(CreativeNodeRole::Output))
        .map(|(_, payload)| turn(payload, true))
        .collect();
    for (node, p) in nodes
        .iter()
        .filter(|(n, _)| n.kind == CreativeNodeKind::Prompt)
    {
        // Video history is excluded from the UI; its actual video output remains visible.
        if hidden.contains(&node.id) && !embedded.contains(&node.id) {
            continue;
        }
        if p["generation_group_dissolved"] == true {
            continue;
        }
        let independent = p["workflow_generation_group"]
            .as_str()
            .is_some_and(|key| key.starts_with("asset:"));
        if independent && !embedded.contains(&node.id) {
            if output_turns.contains(&turn(p, false)) {
                hidden.insert(node.id.clone());
            }
            continue;
        }
        let mut anchor = node.id.clone();
        if let Some(key) = gallery_key(p) {
            anchor = anchors
                .entry(key.to_owned())
                .or_insert_with(|| node.id.clone())
                .clone();
            if !galleries.insert(key.to_owned()) {
                hidden.insert(node.id.clone());
            }
        }
        anchor_sizes.entry(anchor.clone()).or_insert((node.width, node.height));
        image_only.insert(anchor.clone(), matches!(p["status"].as_str(),
            Some("done" | "failed" | "cancelled" | "canceled" | "stopped" | "cancelled_local")));
        if let Some(t) = turn(p, false) {
            folded_turns.insert(t, anchor);
        }
    }
    let mut gallery_heights = HashMap::new();
    for (node, p) in &nodes {
        if node.kind != CreativeNodeKind::Asset || node.role != Some(CreativeNodeRole::Output) || contained.contains(&node.id) {
            continue;
        }
        if let Some(anchor) = turn(p, true).and_then(|t| folded_turns.get(&t)) {
            if let Some(&(anchor_width, anchor_height)) = anchor_sizes.get(anchor) {
                let width = p["snapshot"]["width"].as_f64().unwrap_or(0.0);
                let height = p["snapshot"]["height"].as_f64().unwrap_or(0.0);
                gallery_heights.insert(
                    anchor.clone(),
                    if image_only.get(anchor) == Some(&true) {
                        anchor_width
                            * if width > 0.0 && height > 0.0 {
                                height / width
                            } else {
                                1.0
                            }
                    } else {
                        anchor_height.max(340.0)
                    },
                );
            }
        }
    }
    let mut result = Vec::new();
    for (node, p) in nodes {
        if hidden.contains(&node.id) {
            continue;
        }
        if node.kind == CreativeNodeKind::Asset
            && node.role == Some(CreativeNodeRole::Output)
            && turn(&p, true).is_some_and(|t| folded_turns.contains_key(&t))
        {
            continue;
        }
        if node.kind == CreativeNodeKind::Asset && p["generation_group_dissolved"] != true {
            if let Some(key) = p["workflow_generation_group"]
                .as_str()
                .filter(|key| !key.starts_with("asset:"))
            {
                if !galleries.insert(key.to_owned()) {
                    continue;
                }
            }
        }
        if p["note_type"] == "section" && batch_source.is_none_or(|s|
            s.x >= node.x && s.y >= node.y && s.x < node.x + node.width && s.y < node.y + node.height)
        {
            continue;
        }
        result.push(Rect {
            x: node.x,
            y: node.y,
            width: node.width,
            height: gallery_heights
                .get(&node.id)
                .copied()
                .unwrap_or(node.height),
        });
    }
    result.extend(snapshot.groups.iter().map(|g| Rect {
        x: g.x,
        y: g.y,
        width: g.width,
        height: g.height,
    }));
    result.extend(
        workflow["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|n| n["kind"] != "text" && !excluded.contains(&n["id"].as_str().unwrap_or("")))
            .map(workflow_rect),
    );
    result
}

pub(super) fn workflow(tx: &Transaction<'_>, project: &str) -> AppResult<Value> {
    let json: Option<String> = tx
        .query_row(
            "SELECT document_json FROM canvas_workflows WHERE project_id=?1",
            [project],
            |row| row.get(0),
        )
        .optional()?;
    Ok(json
        .as_deref()
        .map(serde_json::from_str)
        .transpose()?
        .unwrap_or_default())
}

pub(super) fn source<'a>(workflow: &'a Value, id: &str, agent: bool) -> Option<&'a Value> {
    let runs: Vec<_> = workflow["runs"]
        .as_array()
        .map(|runs| runs.iter().collect())
        .unwrap_or_else(|| vec![&workflow["run"]]);
    for run in runs {
        for (source, step) in run["steps"].as_object().into_iter().flatten() {
            let matches = if agent {
                step["agentRunId"].as_str() == Some(id)
            } else {
                step["jobId"].as_str() == Some(id)
                    || step["localDsGenerations"]
                        .as_object()
                        .into_iter()
                        .flatten()
                        .any(|(_, g)| g["jobId"].as_str() == Some(id))
            };
            if matches {
                return workflow["nodes"]
                    .as_array()?
                    .iter()
                    .find(|node| node["id"].as_str() == Some(source));
            }
        }
    }
    None
}

fn array(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn inputs(node: &Value) -> impl Iterator<Item = &Value> {
    node["inputs"].as_object().into_iter().flat_map(|ports| ports.values()).flat_map(array)
}

fn owns_session(node: &Value, id: &str) -> bool {
    node["activeSessionNodeId"].as_str() == Some(id)
        || array(&node["sessionNodeIds"]).chain(array(&node["outputs"]["image"]["nodeIds"])).any(|candidate| candidate == id)
}

pub(super) fn generation_source<'a>(workflow: &'a Value, job: &str, prompt: &str) -> Option<&'a Value> {
    array(&workflow["nodes"]).find(|node| owns_session(node, prompt)).or_else(|| source(workflow, job, false))
}

/// Match the desktop presentation boundary without moving executable workflow state.
pub(super) fn generation_workflow_can_replace(card: &Value, workflow: &Value, snapshot: &ProjectCanvasSnapshot) -> bool {
    let Some(id) = card["id"].as_str().filter(|_| matches!(card["kind"].as_str(), Some("generation" | "comfy-video"))) else {
        return false;
    };
    let mut pending: Vec<_> = array(&workflow["nodes"]).filter(|node| matches!(node["kind"].as_str(), Some("trigger" | "loop")))
        .filter_map(|node| node["id"].as_str()).collect();
    let mut visited = HashSet::new();
    while let Some(producer) = pending.pop() {
        if producer == id { return false; }
        if !visited.insert(producer) { continue; }
        let source = array(&workflow["nodes"]).find(|node| node["id"] == producer);
        for node in array(&workflow["nodes"]) {
            if inputs(node).any(|input| input["nodeId"] == producer || source.is_some_and(|source| {
                let Some(target) = input["canvasNodeId"].as_str() else { return false; };
                array(&source["resultNodeIds"]).any(|result| result == target)
                    || (source["textTarget"]["nodeId"] == target
                        && (matches!(input["cellId"].as_str(), Some("*" | "*text" | "*latest" | "*latest-image"))
                            || input["cellId"] == source["textTarget"]["cellId"]
                            || array(&source["textTarget"]["cellIds"]).any(|cell| cell == &input["cellId"])))
            })) {
                pending.extend(node["id"].as_str());
            }
        }
    }
    let runs = workflow["runs"].as_array().map(|runs| runs.iter().collect::<Vec<_>>()).unwrap_or_else(|| vec![&workflow["run"]]);
    if runs.into_iter().any(|run| matches!(run["status"].as_str(), Some("running" | "waiting"))
        && array(&run["loop"]["bodyIds"]).any(|body| body == id)) { return false; }
    !array(&workflow["nodes"]).any(|node| {
        if node["kind"] == "trigger" && inputs(node).any(|input| input["nodeId"] == id
            || input["canvasNodeId"].as_str().or_else(|| input["pendingCompletionSession"].as_str()).is_some_and(|target| {
                owns_session(card, target) || array(&card["resultNodeIds"]).any(|result| result == target)
            })) {
            return true;
        }
        let target = &node["textTarget"];
        if target["image"] != true || !array(&node["inputs"]["image"]).any(|input| input["nodeId"] == id && input["portId"] == "image") {
            return false;
        }
        let Some(table) = snapshot.nodes.iter().find(|node| node.kind == CreativeNodeKind::Note
            && node.hidden_at.is_none() && target["nodeId"] == node.id.as_str()) else { return false; };
        let note: Value = serde_json::from_str(&table.payload_json).unwrap_or_default();
        if !matches!(note["note_type"].as_str(), Some("text" | "images")) { return false; }
        let mut cells = array(&note["cells"]).flat_map(array);
        if target["appendAxis"].is_string() {
            cells.any(|cell| array(&target["axisCellIds"]).any(|id| id == &cell["id"]))
        } else {
            target["append"] == true || cells.any(|cell| cell["id"] == target["cellId"])
        }
    })
}

/// Find the authoritative gallery anchor and detect earlier visible outputs.
pub(super) fn generation_workflow_history<'a>(source: &Value, snapshot: &'a ProjectCanvasSnapshot) -> (Option<&'a CanvasNode>, bool) {
    let group = format!("workflow:{}", serde_json::json!([snapshot.canvas.project_id, source["id"]]));
    let video = source["kind"] == "comfy-video" || source["generation"]["media"] == "video";
    let archived: HashSet<_> = snapshot.threads.iter().filter(|thread| thread.archived_at.is_some()).map(|thread| thread.id.as_str()).collect();
    let grouped: HashSet<_> = snapshot.group_items.iter().map(|item| item.node_id.as_str()).collect();
    let visible = snapshot.nodes.iter().filter(|node| node.hidden_at.is_none()
        && node.thread_id.as_deref().is_none_or(|thread| !archived.contains(thread)));
    let opposite_turns: HashSet<_> = visible.clone().filter(|node| node.output_is_video == Some(!video))
        .filter_map(|node| serde_json::from_str(&node.payload_json).ok().and_then(|data| turn(&data, true))).collect();
    let mut turns = HashSet::new();
    let mut anchor: Option<&CanvasNode> = None;
    for node in visible.clone().filter(|node| node.kind == CreativeNodeKind::Prompt) {
        let data: Value = serde_json::from_str(&node.payload_json).unwrap_or_default();
        if data["workflow_generation_group"] != group.as_str() && !owns_session(source, &node.id) { continue; }
        if let Some(key) = turn(&data, false) {
            if opposite_turns.contains(&key) { continue; }
            turns.insert(key);
        }
        if data["generation_group_dissolved"] != true && anchor.is_none_or(|old| (node.created_at, &node.id) < (old.created_at, &old.id)) {
            anchor = Some(node);
        }
    }
    let has_product = visible.filter(|node| node.kind == CreativeNodeKind::Asset && node.role == Some(CreativeNodeRole::Output)
        && node.asset_id.is_some() && !grouped.contains(node.id.as_str())
        && node.output_is_video.is_none_or(|output_is_video| output_is_video == video)).any(|node| {
        let data: Value = serde_json::from_str(&node.payload_json).unwrap_or_default();
        data["workflow_generation_group"] == group.as_str() || turn(&data, true).is_some_and(|key| turns.contains(&key))
            || ((node.id.starts_with("workflow-comfy:") || node.id.starts_with("workflow-video:"))
                && (data["workflow_source"].is_string() && data["workflow_source"] == source["id"]
                    || array(&source["resultNodeIds"]).any(|id| id == node.id.as_str())))
    });
    (anchor, has_product)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_edges_replace_fixed_downward_steps() {
        let card = Rect {
            x: 384.0,
            y: 0.0,
            width: 260.0,
            height: 148.0,
        };
        let obstacle = Rect {
            x: 384.0,
            y: 0.0,
            width: 260.0,
            height: 180.0,
        };
        // Nearest legal edge is above this obstacle, 180 units away, not a 420-unit jump.
        assert_eq!(near(card, &[obstacle], 384.0), (384.0, -180.0));
        let blocked_top = Rect {
            x: 384.0,
            y: -400.0,
            width: 260.0,
            height: 400.0,
        };
        assert_eq!(near(card, &[obstacle, blocked_top], 384.0), (384.0, 212.0));
        assert_eq!(
            grid(&[(190.0, 180.0); 6]),
            vec![
                (0.0, 0.0),
                (222.0, 0.0),
                (444.0, 0.0),
                (0.0, 212.0),
                (222.0, 212.0),
                (444.0, 212.0)
            ]
        );
        assert_eq!(
            workflow_rect(
                &serde_json::json!({"kind":"generation","layoutSize":{"width":320,"height":156}})
            )
            .height,
            156.0
        );
    }
}

pub(super) fn grid(sizes: &[(f64, f64)]) -> Vec<(f64, f64)> {
    let columns = if sizes.len() <= 2 {
        1
    } else if sizes.len() <= 4 {
        2
    } else {
        3
    };
    let widths: Vec<f64> = (0..columns)
        .map(|col| {
            sizes
                .iter()
                .enumerate()
                .filter(|(i, _)| i % columns == col)
                .map(|(_, s)| s.0)
                .fold(0.0, f64::max)
        })
        .collect();
    let (mut y, mut height) = (0.0, 0.0_f64);
    sizes
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let col = i % columns;
            if col == 0 && i > 0 {
                y += height + 32.0;
                height = 0.0;
            }
            height = height.max(s.1);
            (widths[..col].iter().map(|w| w + 32.0).sum(), y)
        })
        .collect()
}
