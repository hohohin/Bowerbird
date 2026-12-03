//! Tauri commands（前端 invoke 入口）。

pub mod agent;
pub mod audio;
pub mod audio_trim;
pub mod voice;
pub mod voice_setup;
pub mod text_documents;
pub mod document_attachments;
pub mod agent_ds;
pub mod agent_z;
pub mod cloud;
pub mod cloud_agent;
pub mod codex;
pub mod local_chat;
pub mod local_chat_cards;
pub mod collect;
pub mod jimeng;
#[cfg(target_os = "macos")]
mod macos_terminal;
pub mod library;
pub mod media_import;
pub mod material_catalog;
pub(crate) mod semantic_search;
pub mod asset_archive;
pub mod layers;
pub mod drafts;
pub mod layer_text;
pub mod layer_export;
pub mod local_classification;
pub mod preset;
pub mod canvas_sequence;
pub mod canvas_sequence_export;
pub mod canvas_sequence_media;
pub mod project_canvas;
pub mod canvas_workflow;
pub mod workflow_templates;
pub mod projects;
pub mod prompt;
pub mod settings;
pub mod screenshot;
pub mod source_browser;
pub mod pinterest_search;
pub mod source_browser_capture;
pub mod source_browser_network;
pub mod source_browser_jobs;
pub mod source_browser_stream;
pub mod visual_profile;
pub mod quick_transfer;

use std::sync::Arc;

use tauri::State;

use crate::core::task_queue::{Task, TaskStatus};
use crate::db::Database;
use crate::error::AppError;

/// 简单回显，验证 invoke 双向通信。
#[tauri::command]
pub async fn ping(name: String) -> Result<String, AppError> {
    Ok(format!("pong, {name}"))
}

/// 数据库健康：表数 + FTS5 是否启用 + 队列计数。
#[tauri::command]
pub async fn db_health(db: State<'_, Arc<Database>>) -> Result<String, AppError> {
    let tables = {
        let conn = db.conn.lock().unwrap();
        conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table'",
            [],
            |r| r.get::<_, i64>(0),
        )?
    };
    let fts5 = db.fts5_enabled()?;
    let queued = Task::count(&db, TaskStatus::Queued).unwrap_or(0);
    Ok(format!(
        "tables={tables} | fts5={fts5} | queued_tasks={queued}"
    ))
}

pub mod dreamina_account;

pub mod video_poster;
pub mod canvas_image_preview;
mod media_trim;
pub mod video_trim;
pub mod video_audio;
pub mod video_analysis;
pub mod video_shots;
mod video_asset_revision;
pub mod video_transcript;
pub mod comfy_video;
pub(crate) mod comfy_memory;
pub mod comfy_setup;
pub(crate) mod colab_api;
pub(crate) mod colab_auth;
pub(crate) mod colab_bootstrap;
pub(crate) mod colab_bridge;
pub mod colab_runtime;
mod comfy_driver;
mod install_download;
pub(crate) mod ffmpeg_setup;
mod local_install;
mod comfy_discovery;
pub mod video_replication;

pub mod external_files;
pub mod external_drag;
pub mod folder_connections;
pub mod file_tasks;
pub mod connection_clipboard;
pub mod file_colors;
pub mod file_workspace;
