//! Bowerbird 桌面应用入口。

mod agent_generation_wait;
mod cli_credentials;
mod cloud;
mod codex;
mod collect;
mod commands;
mod core;
mod db;
mod error;
mod external_drag;
mod installation;
mod media;
mod prompt;
mod quick_transfer;
#[cfg(windows)]
mod windows_shell;

pub use core::canvas_frequent_assets::CanvasFrequentAssetsPreferences;
pub use media::thumb::video_thumbnail_worker;
pub use media::probe::video_probe_worker;
pub use agent_generation_wait::agent_generation_wait_worker;

#[cfg(debug_assertions)]
#[path = "../tests/support/pinterest_native_fixture.rs"]
mod pinterest_native_fixture;
#[cfg(debug_assertions)]
pub use pinterest_native_fixture::run_pinterest_search_fixture;

use std::sync::Arc;
use std::{path::Path, path::PathBuf};

use tauri::{Emitter, Manager};

/// Installer-only, before Tauri, session restoration or background workers.
pub fn reset_install_auth() -> i32 {
    let result = (|| -> error::AppResult<()> {
        let app_dir = codex::codex_cli::app_data_dir()
            .ok_or_else(|| error::AppError::Other("应用数据目录不可用".into()))?;
        std::fs::create_dir_all(&app_dir)?;
        std::fs::write(app_dir.join(installation::PENDING), b"1")?;
        installation::reset_pending(&app_dir)
    })();
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("Bowerbird login reset: {error}");
            1
        }
    }
}

fn checked_backfill_database_path(path: &Path) -> Result<PathBuf, String> {
    let path = std::fs::canonicalize(path)
        .map_err(|error| format!("无法定位数据库 {}: {error}", path.display()))?;
    if !path.is_file() {
        return Err(format!("数据库路径不是文件: {}", path.display()));
    }
    Ok(path)
}

/// PB5 开发工具：以 SQLite 只读模式预检原始历史，不执行 schema migration。
pub fn project_canvas_backfill_preview_file(path: &Path) -> Result<String, String> {
    let path = checked_backfill_database_path(path)?;
    let db = db::Database::open_read_only(&path).map_err(|error| error.to_string())?;
    let preview = db
        .preview_project_canvas_backfill()
        .map_err(|error| error.to_string())?;
    serde_json::to_string_pretty(&preview).map_err(|error| error.to_string())
}

/// PB5 开发工具：从运行中的正式库创建 SQLite 一致性快照；源连接严格只读。
pub fn project_canvas_backfill_backup_copy(
    source: &Path,
    destination: &Path,
) -> Result<String, String> {
    use std::time::Duration;

    let source = checked_backfill_database_path(source)?;
    if destination.exists() {
        return Err(format!("拒绝覆盖已有副本: {}", destination.display()));
    }
    let parent = destination
        .parent()
        .ok_or_else(|| "副本路径缺少父目录".to_string())?;
    let parent = std::fs::canonicalize(parent)
        .map_err(|error| format!("无法定位副本目录 {}: {error}", parent.display()))?;
    let is_drill_copy = parent.ancestors().any(|ancestor| {
        ancestor
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("project-canvas-backfill-copy-"))
    });
    if !is_drill_copy {
        return Err("拒绝备份：目标必须位于 project-canvas-backfill-copy-* 演练目录".to_string());
    }
    let destination = parent.join(
        destination
            .file_name()
            .ok_or_else(|| "副本路径缺少文件名".to_string())?,
    );
    let source_db = db::Database::open_read_only(&source).map_err(|error| error.to_string())?;
    let source_conn = source_db.conn.lock().unwrap();
    let mut destination_conn = rusqlite::Connection::open(&destination)
        .map_err(|error| format!("无法创建副本 {}: {error}", destination.display()))?;
    {
        let backup = rusqlite::backup::Backup::new(&source_conn, &mut destination_conn)
            .map_err(|error| format!("无法初始化 SQLite 在线备份: {error}"))?;
        backup
            .run_to_completion(64, Duration::from_millis(25), None)
            .map_err(|error| format!("SQLite 在线备份失败: {error}"))?;
    }
    let integrity: String = destination_conn
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(|error| format!("副本完整性检查失败: {error}"))?;
    if integrity != "ok" {
        return Err(format!("副本完整性检查未通过: {integrity}"));
    }
    Ok(destination.display().to_string())
}

/// PB5 开发工具：只允许在命名明确的演练目录中迁移数据库副本。
pub fn project_canvas_backfill_run_copy(path: &Path) -> Result<String, String> {
    let path = checked_backfill_database_path(path)?;
    let is_drill_copy = path.ancestors().any(|ancestor| {
        ancestor
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("project-canvas-backfill-copy-"))
    });
    if !is_drill_copy {
        return Err(
            "拒绝迁移：run-copy 只接受 project-canvas-backfill-copy-* 演练目录中的数据库副本"
                .to_string(),
        );
    }
    let db = db::Database::open(&path).map_err(|error| error.to_string())?;
    db.migrate().map_err(|error| error.to_string())?;
    let report = db
        .run_project_canvas_backfill()
        .map_err(|error| error.to_string())?;
    serde_json::to_string_pretty(&report).map_err(|error| error.to_string())
}

fn forward_auth_callback(app: &tauri::AppHandle, value: &str) {
    let wechat = value.starts_with("bowerbird://wechat/callback");
    let email = value.starts_with("bowerbird://auth/callback");
    if !wechat && !email {
        return;
    }
    // A browser callback reaches the existing instance in the background. Restore
    // its window before exchanging the code so login progress/errors are visible.
    if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.show() {
            tracing::warn!(%error, "failed to show auth callback window");
        }
        if let Err(error) = window.unminimize() {
            tracing::warn!(%error, "failed to restore auth callback window");
        }
        if let Err(error) = window.set_focus() {
            tracing::warn!(%error, "failed to focus auth callback window");
        }
    }
    let handle = app.clone();
    let callback = value.to_string();
    tauri::async_runtime::spawn(async move {
        let result = match handle.try_state::<cloud::AuthClient>() {
            Some(auth) => {
                if wechat {
                    auth.handle_wechat_callback(&callback).await
                } else {
                    auth.handle_callback(&callback).await
                }
            }
            .map_err(|error| error.to_string()),
            None => Err("账号服务尚未初始化".to_string()),
        };
        match result {
            Ok(snapshot) => {
                let _ = handle.emit("cloud://auth-changed", snapshot);
            }
            Err(error) => {
                let _ = handle.emit("cloud://auth-error", error);
            }
        }
    });
}

// macOS delivers custom URL schemes as Opened events, not process arguments.
#[cfg(target_os = "macos")]
fn forward_opened_urls(event: tauri::RunEvent, mut forward: impl FnMut(&str)) {
    if let tauri::RunEvent::Opened { urls } = event {
        for url in urls {
            forward(url.as_str());
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod mac_auth_callback_tests {
    #[test]
    fn opened_event_forwards_wechat_and_email_callbacks_without_losing_parameters() {
        let urls = [
            "bowerbird://wechat/callback?code=test%2Bcode&state=dt_test",
            "bowerbird://auth/callback?code=test&state=test",
        ];
        let mut forwarded = Vec::new();
        super::forward_opened_urls(
            tauri::RunEvent::Opened {
                urls: urls.iter().map(|url| url.parse().unwrap()).collect(),
            },
            |url| forwarded.push(url.to_owned()),
        );
        assert_eq!(forwarded, urls);
    }

    #[test]
    fn other_app_events_do_not_trigger_login() {
        super::forward_opened_urls(tauri::RunEvent::Ready, |_| {
            panic!("non-URL event must not trigger login")
        });
    }
}

fn show_library_startup_error(app: &tauri::App, message: String) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    tracing::error!("{message}");
    if let Some(window) = app.get_webview_window("main") { let _ = window.hide(); }
    let handle = app.handle().clone();
    app.dialog().message(message).title("无法打开素材索引库")
        .kind(MessageDialogKind::Error).show(move |_| handle.exit(1));
}

pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                tracing_subscriber::EnvFilter::new("info,bowerbird_desktop_lib=debug,bowerbird_desktop_lib::collect::ws_server=info")
            }),
        )
        .try_init();

    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            for value in argv {
                forward_auth_callback(app, &value);
            }
        }));
    }

    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            // Windows/Linux 开发态不会像安装包那样自动注册自定义协议。
            // 仅在这些环境运行时注册 tauri.conf.json 中已有的 bowerbird scheme。
            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                app.deep_link().register_all()?;
            }

            let app_dir = app.path().app_data_dir()?;
            // Before loading credentials/rights or starting any background workers.
            installation::reset_pending(&app_dir)?;
            cli_credentials::initialize()?;

            // 设置：从 <app_data>/settings.json 加载（文件不存在则用默认值）。
            let settings_path = app_dir.join("settings.json");
            let settings_state = match core::settings::SettingsState::init(settings_path) {
                Ok(settings) => settings,
                Err(error) => {
                    show_library_startup_error(app, format!("设置文件无法读取，请先恢复原设置后再启动。\n{error}"));
                    return Ok(());
                }
            };
            let settings_snapshot = settings_state.get();
            // P9-T5：官方公开连接配置在构建时内置，不能由用户 settings.json 覆盖。
            // Mock/真实 adapter 只由 Edge Function 的 BOWERBIRD_CLOUD_MOCK Secret 决定。
            let cloud_client = cloud::CloudClient::new(cloud::config::CloudConfig::official())?;
            let auth_client = cloud::AuthClient::new(cloud_client.clone());
            let entitlement_service = cloud::EntitlementService::new(
                cloud_client.clone(),
                app_dir.join("entitlement.json"),
            );

            // 素材库根：默认应用数据目录；迁移后走自定义根。
            let configured_library_root = settings_snapshot
                .library_root
                .as_deref()
                .map(std::path::PathBuf::from);
            #[cfg(debug_assertions)]
            let debug_library_root_override = std::env::var_os("BOWERBIRD_LIBRARY_ROOT_OVERRIDE")
                .map(std::path::PathBuf::from);
            #[cfg(not(debug_assertions))]
            let debug_library_root_override: Option<std::path::PathBuf> = None;
            let (mut library_paths, opened_db, migration_notice) = if let Some(root) = &debug_library_root_override {
                tracing::warn!("debug library override active: {}", root.display());
                if !root.is_dir() { return Err("指定的隔离索引根目录不可用".into()); }
                let paths = core::paths::LibraryPaths::init(root.clone())?;
                let db = db::Database::open(&paths.db)?;
                db.migrate()?;
                (paths, db, None)
            } else {
                match core::migrate::open_authority(&app_dir, &settings_state) {
                    Ok(result) => result,
                    Err(error) => {
                        show_library_startup_error(app, format!("无法打开素材索引库，请检查原磁盘和目录后重新启动。\n{error}"));
                        return Ok(());
                    }
                }
            };
            if let Some(message) = migration_notice {
                use tauri_plugin_dialog::DialogExt;
                app.dialog().message(message).title("索引迁移未完成").show(|_| {});
            }
            let file_config_root = debug_library_root_override.as_ref().unwrap_or(&app_dir);
            let default_files_root = if cfg!(debug_assertions) {
                file_config_root.join("BowerbirdLibrary")
            } else {
                core::file_workspace::default_root(&std::env::current_exe()?)?
            };
            let files = Arc::new(core::file_workspace::FileWorkspace::open(
                file_config_root.join("file-workspace.json"), default_files_root)?);
            library_paths.files = Some(files.clone());
            let paths = Arc::new(library_paths);
            // convertFileSrc 走 asset 协议，其 scope 默认只放行应用数据目录；
            // 自定义库根（迁移到非系统盘）必须显式加入，否则缩略图/原图全部被拒（见踩坑）。
            app.asset_protocol_scope()
                .allow_directory(&paths.root, true)?;
            // CS7 副本演练：DB 位于隔离目录，但历史资产仍保存正式库根下的绝对媒体路径。
            // 仅 debug override 激活时额外放行原配置根供 WebView 读取图片；数据库继续只打开副本。
            if debug_library_root_override.is_some() {
                if let Some(configured_root) = &configured_library_root {
                    if configured_root != &paths.root {
                        app.asset_protocol_scope()
                            .allow_directory(configured_root, true)?;
                    }
                }
            }
            let db = Arc::new(opened_db);
            db.recover_local_chats()?;
            db.initialize_classification_presets()?;
            db.recover_project_deletions(&paths)?;
            commands::canvas_sequence_export::recover_exports(&db, &paths)?;
            // Execute explicitly requested file-root migration before any background writer.
            core::file_workspace_move::resume(&files, &db)?;
            app.asset_protocol_scope().allow_directory(files.proposed_root(), true)?;
            for path in files.snapshot().projects.values() { app.asset_protocol_scope().allow_directory(path, true)?; }
            app.manage(files);
            app.manage(Arc::new(commands::canvas_image_preview::PreviewCache::default()));
            for path in db.external_paths()? {
                app.asset_protocol_scope().allow_file(path)?;
            }

            // 兼容旧版路径记录，保留可能曾被离线写入的源库。
            if configured_library_root.is_some() && debug_library_root_override.is_none() {
                // 旧版迁移直接在 JSON 文本里替换未转义的 Windows 路径，无法命中 payload
                // 中的 `C:\\...`。在清理旧媒体前补偿改写一次；操作幂等，后续启动为 0 行。
                let repaired =
                    core::migrate::repair_migrated_library_paths(&db, &app_dir, &paths.root)?;
                if repaired > 0 {
                    tracing::info!("repaired {repaired} migrated library path records");
                }
            }

            tracing::info!(
                "library at {} ; fts5_enabled={}",
                paths.root.display(),
                db.fts5_enabled()?
            );

            // collect WS server（接收浏览器扩展采集消息，开发计划 §5.2）。
            // extension_status 共享给 extension_status command + 后台心跳超时 tick。
            let extension_status = collect::ws_server::ExtensionStatus::open(&file_config_root.join("extension-pair.txt"))?;
            let active_project = core::projects::ActiveProjectContext::new();
            let paths_ws = paths.clone();
            let db_ws = db.clone();
            let app_handle = app.handle().clone();
            let status_ws = extension_status.clone();
            let active_project_ws = active_project.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = collect::ws_server::start(
                    paths_ws,
                    db_ws,
                    app_handle,
                    status_ws,
                    active_project_ws,
                )
                .await
                {
                    tracing::error!("collect ws server stopped: {e}");
                }
            });

            let recovery_db = db.clone();
            let recovery_paths = paths.clone();
            let orphan_scan_db = db.clone();

            let semantic = Arc::new(core::semantic_search::runtime::SemanticSearch::new(file_config_root));
            app.manage(settings_state);
            semantic.clone().watch(app.handle().clone(), db.clone());
            app.manage(semantic);

            app.manage(Arc::new(core::local_classification::LocalClassifier::new(
                file_config_root.to_path_buf()
                    .join("local-classification")
                    .join(core::local_classification::runtime::PACK_ID),
            )));
            core::local_classification::watch(app.handle().clone(), db.clone(), paths.clone());
            core::creative_files::watch(db.clone(), file_config_root.join("creative-records"));
            commands::folder_connections::watch(app.handle().clone(), db.clone(), paths.clone());
            app.manage(core::local_classification::explorer::ExplorerAnalysis::default());
            app.manage(commands::source_browser_capture::CaptureAdmissions::new()?);
            app.manage(commands::source_browser::SourceDragHandler(commands::source_browser_capture::handle_drag_notice));
            app.manage(commands::pinterest_search::PinterestSearchState::default());
            app.manage(commands::source_browser::SourcePinterestHooks {
                loaded: commands::pinterest_search::on_page_finished,
                notice: commands::pinterest_search::on_notice,
            });

            app.manage(extension_status);
            app.manage(quick_transfer::QuickTransfer::default());
            app.manage(commands::file_tasks::FileTasks::default());
            app.manage(active_project);
            let screenshot_paths = paths.clone();
            let screenshot_db = db.clone();
            let screenshot_app = app.handle().clone();
            app.manage(commands::screenshot::ScreenshotLibrarySaver(Box::new(move |png| {
                let name = format!("截图-{}.png", chrono::Local::now().format("%Y%m%d-%H%M%S"));
                core::ingest::ingest_from_bytes(&screenshot_paths, &screenshot_db, png, "", Some(&name), Some("image/png"), "screenshot")
                    .map_err(|error| error.to_string())?;
                let _ = screenshot_app.emit("library://assets-changed", ());
                Ok(())
            })));
            commands::screenshot::initialize(app.handle());
            commands::voice::start_maintenance(paths.clone());
            app.manage(cloud_client);
            app.manage(auth_client);
            app.manage(commands::colab_runtime::ColabState::restore(app.handle()));
            app.manage(entitlement_service);
            commands::colab_runtime::start_watch(app.handle());
            let orientation_app = app.handle().clone();
            let orientation_paths = paths.clone();
            let orientation_db = db.clone();
            tauri::async_runtime::spawn_blocking(move || {
                match core::ingest::repair_legacy_image_orientation(&orientation_paths, &orientation_db) {
                    Ok(count) if count > 0 => {
                        let _ = orientation_app.emit("library://assets-changed", ());
                    }
                    Ok(_) => {}
                    Err(error) => tracing::warn!("legacy image orientation repair failed: {error}"),
                }
            });
            app.manage(paths);
            app.manage(db);

            // 权益状态注册后再恢复任务，确保降级账号不能续跑历史 BYO job。
            core::generation_worker::spawn_recovery(
                app.handle().clone(),
                recovery_db,
                recovery_paths,
            );

            // 即梦远端孤儿扫描（约定 23 阶段 3）：内部延迟 15s，不与启动恢复抢 IO。
            core::generation_worker::spawn_orphan_scan(app.handle().clone(), orphan_scan_db);

            // Agent Z（dev-only）回传：轮询 .agent-z/inbox，模型经 MCP 工具送回的文本
            // 转发 agent-z://output → 前端追加进创作板。函数内部仅 Windows + debug 生效。
            #[cfg(all(windows, debug_assertions))]
            commands::agent_z::spawn_inbox_watcher(app.handle().clone());

            // 阶段 B：首启自动注入已废弃，改用 preset 模块（ingest 识别）+ 新手引导 tour
            // （用户主动「导入文件夹」选预设图目录建项目）。samples.rs 保留供 release_preset_pack 复用。
            // core::samples::seed_if_first_launch(app.handle().clone(), samples_db, samples_paths);

            for value in std::env::args() {
                forward_auth_callback(app.handle(), &value);
            }
            codex::update::start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::ffmpeg_setup::media_tools_status,
            commands::ffmpeg_setup::media_tools_ensure,
            commands::ffmpeg_setup::media_tools_cancel,
            commands::quick_transfer::quick_transfer_addresses,
            commands::quick_transfer::quick_transfer_default_destination,
            commands::quick_transfer::quick_transfer_preview_destination,
            commands::quick_transfer::quick_transfer_set_default_folder,
            commands::quick_transfer::quick_transfer_status,
            commands::quick_transfer::quick_transfer_start,
            commands::quick_transfer::quick_transfer_stop,
            commands::quick_transfer::quick_transfer_retry,
            commands::quick_transfer::quick_transfer_send_start,
            commands::quick_transfer::quick_transfer_send_stop,
            commands::external_files::external_files_browse,
            commands::external_drag::start_external_drag,
            commands::external_drag::cancel_pending_external_drag,
            commands::external_files::external_files_media,
            commands::audio::audio_waveform,
            commands::voice::voice_snapshot,
            commands::voice::voice_job,
            commands::voice::voice_diagnostic,
            commands::voice::voice_configure,
            commands::voice::voice_save,
            commands::voice::voice_start,
            commands::voice::voice_cancel,
            commands::voice::voice_recover,
            commands::voice::voice_manage,
            commands::voice::voice_export,
            commands::voice_setup::voice_environment,
            commands::text_documents::read_text_document,
            commands::text_documents::read_spreadsheet_document,
            commands::text_documents::save_docx_document,
            commands::text_documents::create_text_document,
            commands::text_documents::save_text_document,
            commands::document_attachments::save_document_attachment,
            commands::document_attachments::resolve_document_attachment,
            commands::external_files::external_files_preview,
            commands::file_colors::file_colors,
            commands::external_files::external_files_index,
            commands::external_files::local_file_rename,
            commands::external_files::local_file_delete,
            commands::external_files::external_files_references,
            commands::external_files::external_files_update,
            commands::external_files::external_files_copy,
            commands::screenshot::screenshot_start,
            commands::screenshot::screenshot_record_shortcut,
            commands::screenshot::screenshot_cancel,
            commands::screenshot::screenshot_image,
            commands::screenshot::screenshot_session,
            commands::screenshot::screenshot_show,
            commands::screenshot::screenshot_output,
            commands::screenshot::screenshot_canvas_result,
            commands::screenshot::screenshot_paste,
            commands::screenshot::screenshot_set_shortcuts,
            commands::screenshot::screenshot_shortcut_status,
            commands::screenshot::screenshot_history_list,
            commands::screenshot::screenshot_history_image,
            commands::screenshot::screenshot_history_output,
            commands::screenshot::screenshot_history_delete,
            commands::screenshot::screenshot_history_clear,
            commands::ping,
            commands::db_health,
            commands::project_canvas::project_canvas_materialize,
            commands::projects::prepare_library_generation_project,
            commands::project_canvas::project_canvas_ensure,
            commands::project_canvas::project_canvas_get,
            commands::project_canvas::project_canvas_has_asset,
            commands::project_canvas::project_canvas_visible_nodes,
            commands::project_canvas::project_canvas_rename,
            commands::project_canvas::project_canvas_title_from_first_prompt,
            commands::project_canvas::project_canvas_update_draft,
            commands::project_canvas::project_canvas_touch,
            commands::project_canvas::project_thread_create,
            commands::project_canvas::project_thread_archive,
            commands::project_canvas::project_thread_restore,
            commands::project_canvas::project_canvas_node_create,
            commands::project_canvas::project_canvas_node_update,
            commands::project_canvas::project_canvas_nodes_batch_update,
            commands::project_canvas::project_canvas_nodes_batch_create,
            commands::project_canvas::project_canvas_note_update,
            commands::canvas_workflow::shot_delivery::video_shots_deliver,
            commands::canvas_workflow::shot_delivery::video_shots_delivery_get,
            commands::canvas_workflow::canvas_workflow_get,
            commands::canvas_workflow::canvas_workflow_save,
            commands::canvas_workflow::canvas_workflow_authorize,
            commands::workflow_templates::workflow_templates_list,
            commands::workflow_templates::workflow_template_save,
            commands::workflow_templates::workflow_template_delete,
            commands::workflow_templates::workflow_template_export,
            commands::workflow_templates::workflow_encapsulate,
            commands::project_canvas::project_canvas_node_remove,
            commands::project_canvas::project_canvas_node_restore,
            commands::project_canvas::project_canvas_group_create,
            commands::project_canvas::project_canvas_group_set_items,
            commands::project_canvas::project_canvas_group_update,
            commands::project_canvas::project_canvas_group_delete,
            commands::canvas_sequence::canvas_sequence_list,
            commands::canvas_sequence::canvas_sequence_get,
            commands::canvas_sequence::canvas_sequence_mutate,
            commands::canvas_sequence_export::canvas_sequence_preview_plan,
            commands::canvas_sequence_export::canvas_sequence_export_start,
            commands::canvas_sequence_export::canvas_sequence_export_status,
            commands::canvas_sequence_export::canvas_sequence_export_cancel,
            commands::canvas_sequence_export::canvas_sequence_export_retry,
            commands::canvas_sequence_media::canvas_sequence_boundary_frame,
            commands::canvas_sequence_media::canvas_sequence_prepare_reference,
            commands::project_canvas::project_canvas_edge_create,
            commands::project_canvas::project_canvas_edge_delete,
            commands::project_canvas::project_canvas_view_upsert,
            commands::project_canvas::project_canvas_view_flush,
            commands::project_canvas::project_canvas_for_asset,
            commands::project_canvas::project_canvas_for_node,
            commands::agent::local_agent_health,
            commands::agent::local_agent_start,
            commands::agent::local_agent_compile_prompt,
            commands::agent::local_agent_resume,
            commands::agent::local_agent_latest,
            commands::agent::local_agent_find_asset_id,
            commands::agent_z::agent_z_health,
            commands::agent_z::agent_z_send,
            commands::agent_ds::agent_ds_chat,
            commands::agent_ds::agent_ds_workflow_start,
            commands::agent_ds::agent_ds_workflow_cancel,
            commands::agent_ds::agent_ds_workflow_result,
            commands::agent_ds::agent_ds_workflow_progress,
            commands::agent_ds::agent_ds_workflow_ingest_images,
            commands::agent_ds::agent_ds_workflow_generation_request,
            commands::agent_ds::agent_ds_workflow_generation_job,
            commands::agent_ds::agent_ds_workflow_generation_response,
            commands::agent_ds::agent_ds_workflow_feedback,
            commands::cloud::cloud_auth_snapshot,
            commands::colab_runtime::colab_status,
            commands::colab_runtime::colab_start_authorization,
            commands::colab_runtime::colab_cancel,
            commands::colab_runtime::colab_create_runtime,
            commands::colab_runtime::colab_release_runtime,
            commands::colab_runtime::colab_unlink,
            commands::colab_runtime::colab_set_idle_minutes,
            commands::colab_runtime::colab_prepare_restart,
            commands::cloud::cloud_start_email_login,
            commands::cloud::cloud_start_wechat_login,
            commands::cloud::cloud_restore_session,
            commands::cloud::cloud_logout,
            commands::cloud::cloud_entitlement,
            commands::cloud::cloud_sync_entitlement,
            commands::cloud::cloud_redeem_code,
            commands::cloud::cloud_checkout_capability,
            commands::cloud::cloud_create_checkout,
            commands::cloud::cloud_checkout_status,
            commands::cloud::cloud_start_pro_trial,
            commands::cloud_agent::cloud_agent_start,
            commands::cloud_agent::cloud_agent_latest,
            commands::cloud_agent::cloud_agent_list,
            commands::cloud_agent::cloud_agent_get,
            commands::cloud_agent::cloud_agent_open_h3_chat,
            commands::cloud_agent::cloud_agent_decide_approval,
            commands::cloud_agent::cloud_agent_answer_clarification,
            commands::cloud_agent::cloud_agent_cancel,
            commands::cloud_agent::cloud_agent_feedback,
            commands::cloud_agent::cloud_agent_preview_final,
            commands::cloud_agent::cloud_agent_preview_artifact,
            commands::cloud_agent::cloud_agent_ingest_final,
            commands::cloud_agent::cloud_agent_ingest_artifacts,
            commands::cloud_agent::cloud_agent_execute_local_task,
            commands::projects::create_project,
            commands::projects::create_blank_project,
            commands::preset::release_preset_pack,
            commands::preset::create_onboarding_project,
            commands::projects::list_projects,
            commands::projects::project_covers,
            commands::projects::refresh_project,
            commands::projects::set_active_project,
            commands::projects::add_assets_to_project,
            commands::projects::move_assets_to_project,
            commands::projects::remove_assets_from_project,
            commands::projects::project_delete_impact,
            commands::projects::project_exclusive_scan,
            commands::projects::cancel_project_exclusive_scan,
            commands::projects::delete_project,
            commands::visual_profile::visual_profile_preview,
            commands::visual_profile::visual_profile_extract,
            commands::visual_profile::visual_profile_confirm,
            commands::visual_profile::visual_profile_list,
            commands::visual_profile::visual_profile_get,
            commands::visual_profile::visual_profile_export,
            commands::visual_profile::visual_profile_import,
            commands::visual_profile::visual_profile_delete,
            commands::visual_profile::visual_profile_cloud_extract,
            commands::visual_profile::visual_profile_input_preview,
            commands::visual_profile::visual_profile_extract_inputs,
            commands::visual_profile::visual_profile_update_draft,
            commands::visual_profile::visual_profile_generate_validation,
            commands::visual_profile::visual_profile_confirm_validation,
            commands::visual_profile::visual_profile_discard_validation,
            commands::library::import_files,
            commands::media_import::video_import_begin,
            commands::media_import::video_import_append,
            commands::media_import::video_import_finish,
            commands::media_import::video_import_cancel,
            commands::asset_archive::export_assets_zip,
            commands::asset_archive::export_assets_to_directory,
            commands::library::import_folder,
            commands::library::import_image_bytes,
            commands::library::save_annotated_image,
            commands::drafts::draft_workspace_asset_ids,
            commands::drafts::draft_workspace_load,
            commands::drafts::draft_workspace_save,
            commands::drafts::draft_workspace_canvas_upsert,
            commands::layers::layer_workspace_asset_ids,
            commands::layers::layer_workspace_load,
            commands::layers::layer_workspace_save,
            commands::layers::layer_export,
            commands::layers::layer_cloud_request,
            commands::layer_text::layer_text_request,
            commands::layer_text::layer_fonts,
            commands::layer_export::layer_export_psd,
            commands::layer_export::layer_export_font_names,
            commands::layer_export::layer_export_ai,
            commands::library::save_annotation_temp,
            commands::library::read_image_data_url,
            commands::library::list_assets,
            commands::library::list_library_view,
            commands::library::canvas_frequent_assets,
            commands::library::canvas_frequent_assets_refresh,
            commands::library::canvas_frequent_assets_set_threshold,
            commands::library::canvas_frequent_assets_pin,
            commands::library::canvas_frequent_assets_remove,
            commands::material_catalog::material_catalog,
            commands::material_catalog::catalog_overview,
            commands::folder_connections::folder_connections,
            commands::file_tasks::start_file_task,
            commands::file_tasks::list_file_tasks,
            commands::file_tasks::cancel_file_task,
            commands::file_tasks::retry_file_task,
            commands::file_tasks::dismiss_file_task,
            commands::folder_connections::connect_folder,
            commands::folder_connections::refresh_folder_connections,
            commands::folder_connections::connection_entries,
            commands::folder_connections::connection_entry_ids,
            commands::folder_connections::resolve_connection_entries,
            commands::folder_connections::create_material_references,
            commands::folder_connections::create_connected_collection,
            commands::folder_connections::rename_connected_collection,
            commands::folder_connections::move_connected_collection,
            commands::folder_connections::disconnect_folder,
            commands::folder_connections::relocate_folder,
            commands::folder_connections::trash_connected_collection,
            commands::folder_connections::rename_connection_entry,
            commands::folder_connections::move_connection_entries,
            commands::folder_connections::trash_connection_entries,
            commands::folder_connections::preview_asset_originals,
            commands::folder_connections::trash_asset_original,
            commands::folder_connections::remove_connection_references,
            commands::connection_clipboard::clipboard_file_paths,
            commands::material_catalog::catalog_page,
            commands::material_catalog::catalog_project_counts,
            commands::material_catalog::catalog_graph_page,
            commands::material_catalog::catalog_ids,
            commands::material_catalog::catalog_prepare_colors,
            commands::material_catalog::material_catalog_assets,
            commands::material_catalog::save_collection_node,
            commands::material_catalog::delete_collection_node,
            commands::material_catalog::set_collection_members,
            commands::library::get_assets_by_ids,
            commands::video_poster::video_poster,
            commands::canvas_image_preview::canvas_image_preview,
            commands::video_trim::trim_video,
            commands::audio_trim::trim_audio,
            commands::video_audio::extract_video_audio,
            commands::video_transcript::video_transcript_get,
            commands::video_analysis::video_analysis_get,
            commands::video_shots::video_shots_get,
            commands::video_shots::video_shots_detect,
            commands::video_shots::video_shots_detect_cancel,
            commands::video_shots::video_shots_peek,
            commands::video_shots::video_shots_update,
            commands::video_shots::video_shots_frame,
            commands::video_shots::video_shots_frame_asset,
            commands::video_shots::jobs::video_shots_quote,
            commands::video_shots::jobs::video_shots_start,
            commands::video_shots::jobs::video_shots_progress,
            commands::video_shots::jobs::video_shots_stop,
            commands::video_shots::jobs::video_shots_resume,
            commands::video_shots::jobs::video_shots_discard,
            commands::video_analysis::jobs::video_analysis_capabilities,
            commands::video_analysis::jobs::video_analysis_pause,
            commands::video_analysis::jobs::video_analysis_progress,
            commands::video_analysis::jobs::video_analysis_quote,
            commands::video_analysis::jobs::video_analysis_start,
            commands::video_transcript::video_transcript_refresh_timing,
            commands::video_transcript::video_transcript_capabilities,
            commands::video_transcript::video_transcript_quote,
            commands::video_transcript::video_transcript_start,
            commands::comfy_video::comfy_video,
            commands::comfy_video::comfy_video_check,
            commands::comfy_setup::comfy_video_environment,
            commands::comfy_setup::comfy_video_log_tail,
            commands::video_replication::video_replication,
            commands::video_replication::collection::video_collection,
            commands::library::count_assets,
            commands::library::list_folders,
            commands::library::create_folder,
            commands::library::create_smart_folder,
            commands::library::create_collection,
            commands::library::list_collections,
            commands::library::list_asset_collections,
            commands::library::add_asset_to_collection,
            commands::library::remove_asset_from_collection,
            commands::library::list_assets_by_collection,
            commands::library::create_preset,
            commands::library::list_presets,
            commands::library::update_preset,
            commands::library::delete_preset,
            commands::library::rename_folder,
            commands::library::delete_folder,
            commands::library::delete_asset,
            commands::library::delete_asset_with_mode,
            commands::library::set_canvas_asset_library_visibility,
            commands::library::reveal_asset_folder,
            commands::library::move_assets_to_folder,
            commands::library::search_assets,
            commands::library::list_assets_smart,
            commands::library::list_analyses_by_asset,
            commands::library::delete_analysis,
            commands::library::update_caption_sections,
            commands::library::list_prompted_assets,
            commands::library::get_prompted_asset,
            commands::library::list_captioned_asset_ids,
            commands::library::rename_asset,
            commands::library::list_generation_group,
            commands::library::list_generation_groups,
            commands::library::dissolve_generation_group,
            commands::library::previous_gallery_generation,
            commands::library::merge_generation_galleries,
            commands::library::undo_generation_gallery_merge,
            commands::library::generation_history,
            commands::library::list_tags,
            commands::library::list_asset_tags,
            commands::library::set_asset_tags,
            commands::library::reclassify_all,
            commands::local_classification::local_classification_status,
            commands::local_classification::video_text_tags_status,
            commands::local_classification::video_text_tags_start,
            commands::semantic_search::semantic_status,
            commands::semantic_search::semantic_model_control,
            commands::semantic_search::semantic_index_control,
            commands::semantic_search::semantic_search_start,
            commands::semantic_search::semantic_search_page,
            commands::semantic_search::semantic_search_ids,
            commands::semantic_search::semantic_search_cancel,
            commands::local_classification::local_classification_source,
            commands::local_classification::folder_classification_view,
            commands::local_classification::global_classification_view,
            commands::local_classification::global_classification_start,
            commands::local_classification::project_classification_labels,
            commands::local_classification::project_classification_start,
            commands::local_classification::folder_classification_images,
            commands::local_classification::folder_classification_start,
            commands::local_classification::folder_classification_edit,
            commands::local_classification::local_classification_vector_install,
            commands::local_classification::local_classification_vector_uninstall,
            commands::local_classification::local_classification_start,
            commands::local_classification::local_classification_stop,
            commands::local_classification::local_classification_enable,
            commands::local_classification::local_classification_labels,
            commands::local_classification::local_classification_save_label,
            commands::local_classification::local_classification_delete_labels,
            commands::local_classification::local_classification_example,
            commands::library::palette_overview,
            commands::library::list_assets_by_color,
            commands::library::recompute_colors,
            commands::library::reveal_path_in_explorer,
            commands::library::open_path_with_system,
            commands::prompt::create_prompt,
            commands::prompt::update_prompt,
            commands::prompt::delete_prompt,
            commands::prompt::link_prompt,
            commands::prompt::unlink_prompt,
            commands::prompt::list_prompts_by_asset,
            commands::prompt::assemble_pack,
            commands::codex::codex_health,
            commands::local_chat::local_chat_list,
            commands::local_chat::local_chat_get,
            commands::local_chat::local_chat_revision,
            commands::local_chat::local_chat_get_by_request,
            commands::local_chat::local_chat_quote,
            commands::local_chat::local_chat_quote_paid,
            commands::local_chat::local_chat_paid_receipt,
            commands::local_chat::local_chat_models,
            commands::local_chat::local_chat_dsh_status,
            commands::local_chat::local_chat_dsh_account,
            commands::local_chat::local_chat_dsh_setup,
            commands::local_chat::local_chat_recover,
            commands::local_chat::local_chat_questions,
            commands::local_chat::local_chat_answer_question,
            commands::local_chat::local_chat_send,
            commands::local_chat::local_chat_new_on_card,
            commands::local_chat::local_chat_stop,
            commands::local_chat_cards::local_chat_claim_card_run,
            commands::local_chat_cards::local_chat_cards_undo,
            commands::codex::codex_generate_prompt_for_asset,
            commands::codex::codex_describe_asset,
            commands::codex::cancel_codex_describe,
            commands::codex::codex_create_image_ipc,
            commands::codex::begin_generation_diagnostic,
            commands::codex::finish_generation_diagnostic,
            commands::codex::generation_diagnostics,
            commands::codex::cancel_codex_create,
            commands::codex::list_gen_jobs,
            commands::codex::jimeng_retrieve_orphan,
            commands::codex::recover_cloud_video,
            commands::codex::recover_h3_image,
            commands::codex::recent_gen_sessions,
            commands::codex::dismiss_gen_job,
            commands::codex::open_codex_session,
            commands::codex::openai_spike_generate_image,
            commands::codex::codex_install,
            commands::codex::codex_login,
            commands::codex::codex_logout,
            commands::codex::cancel_codex_setup,
            commands::collect::extension_status,
            commands::collect::pair_extension,
            commands::collect::extension_folder_path,
            commands::settings::get_settings,
            commands::settings::update_settings,
            commands::settings::set_h3_auto_optimize,
            commands::comfy_setup::comfy_video_log_tail,
            commands::file_workspace::file_workspace_status,
            commands::file_workspace::file_workspace_move_preview,
            commands::file_workspace::file_workspace_move_schedule,
            commands::file_workspace::file_workspace_move_cancel,
            commands::file_workspace::file_workspace_history_preview,
            commands::file_workspace::file_workspace_history_schedule,
            commands::file_workspace::file_workspace_restore_preview,
            commands::file_workspace::file_workspace_save_records,
            commands::file_workspace::file_workspace_restore,
            commands::file_workspace::file_workspace_all,
            commands::file_workspace::file_workspace_prepare,
            commands::file_workspace::file_workspace_place,
            commands::settings::library_root,
            commands::settings::migrate_library_root,
            commands::settings::restart_app,
            commands::source_browser::open_source_browser,
            commands::agent_ds::video_studio::agent_video_studio_open,
            commands::agent_ds::video_studio::agent_video_studio_resize,
            commands::agent_ds::video_studio::agent_video_studio_close,
            commands::pinterest_search::start_pinterest_image_search,
            commands::pinterest_search::cancel_pinterest_image_search,
            commands::source_browser::resize_source_browser,
            commands::source_browser::navigate_source_browser,
            commands::source_browser::source_browser_back,
            commands::source_browser::source_browser_forward,
            commands::source_browser::reload_source_browser,
            commands::source_browser::hide_source_browser,
            commands::source_browser_capture::capture_source_browser_image,
            commands::source_browser_capture::authorize_source_browser_capture,
            commands::source_browser_jobs::cancel_source_browser_capture,
            commands::source_browser_capture::claim_source_browser_analysis,
            commands::source_browser_capture::release_source_browser_analysis,
            commands::source_browser_capture::finish_source_browser_analysis,
            commands::dreamina_account::dreamina_credit_balance,
            commands::dreamina_account::dreamina_task_credit,
            commands::dreamina_account::dreamina_task_diagnostics,
            commands::dreamina_account::dreamina_video_models,
            commands::jimeng::dreamina_health,
            commands::jimeng::dreamina_login,
            commands::jimeng::dreamina_check_login,
            commands::jimeng::open_dreamina_login,
            commands::jimeng::dreamina_install,
            commands::jimeng::cancel_dreamina_setup,
            commands::jimeng::dreamina_logout,
            commands::jimeng::dreamina_login_headless,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = &_event {
                commands::colab_runtime::intercept_exit(_app, api, *code);
            }
            if matches!(&_event, tauri::RunEvent::Exit) {
                commands::ffmpeg_setup::shutdown();
                commands::voice::shutdown();
                commands::voice_setup::shutdown();
                commands::comfy_setup::shutdown();
                tauri::async_runtime::block_on(async {
                    commands::local_chat::stop_dsh_host().await;
                    commands::agent_ds::video_studio::shutdown().await;
                });
            }
            #[cfg(target_os = "macos")]
            forward_opened_urls(_event, |value| forward_auth_callback(_app, value));
        });
}
