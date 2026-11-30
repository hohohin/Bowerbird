use super::project_canvas::run_canvas_db;
use crate::{
    core::canvas_sequence::{MutateRequest, MutationResult, SequenceSnapshot},
    db::Database,
    error::AppResult,
};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

#[tauri::command]
pub async fn canvas_sequence_list(
    db: State<'_, Arc<Database>>,
    project_id: String,
    include_loose: Option<bool>,
) -> AppResult<Vec<SequenceSnapshot>> {
    run_canvas_db(db.inner(), move |db| {
        db.sequence_list_with_loose(&project_id, include_loose.unwrap_or(false))
    })
    .await
}
#[tauri::command]
pub async fn canvas_sequence_get(
    db: State<'_, Arc<Database>>,
    project_id: String,
    sequence_id: String,
) -> AppResult<SequenceSnapshot> {
    run_canvas_db(db.inner(), move |db| {
        db.sequence_get(&project_id, &sequence_id)
    })
    .await
}
#[tauri::command]
pub async fn canvas_sequence_mutate(
    app: AppHandle,
    db: State<'_, Arc<Database>>,
    request: MutateRequest,
) -> AppResult<MutationResult> {
    let project = request.project_id.clone();
    let result = run_canvas_db(db.inner(), move |db| db.sequence_mutate(&request)).await?;
    let _=app.emit("canvas-sequence://updated",serde_json::json!({"projectId":project,"sequenceId":result.sequence_id,"revision":result.revision}));
    let _ = app.emit("project-canvas://nodes-changed", project);
    Ok(result)
}
