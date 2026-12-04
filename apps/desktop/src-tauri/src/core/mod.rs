//! 核心运行时：库路径 / 导入流水线 / 资源库 CRUD / 任务队列。

pub mod audio;
pub mod text_documents;
pub mod document_state;
pub mod autoname;
pub mod caption;
pub mod creative_session_contract;
pub mod generation_worker;
pub mod ingest;
pub mod library;
pub mod library_view;
pub mod material_catalog;
pub mod catalog_browser;
pub mod semantic_search;
pub(crate) mod generation_gallery;
pub mod canvas_library;
pub mod canvas_frequent_assets;
pub mod local_classification;
pub mod migrate;
pub mod onboarding_pack;
pub mod paths;
pub mod preset;
pub mod canvas_sequence;
pub mod sequence_render_plan;
pub mod project_canvas;
pub mod project_canvas_backfill;
pub mod projects;
pub mod samples;
pub mod settings;
pub mod task_queue;
pub mod visual_profile;

pub mod project_deletion;

pub mod external_files;
pub mod external_drag;
pub mod folder_connections;
pub(crate) mod volume_identity;
pub mod local_file_operations;
pub mod file_workspace;
pub mod file_workspace_move;
pub mod creative_files;
pub mod creative_restore;
pub mod generation_diagnostics;
pub mod local_chat;
pub mod local_chat_cards;
pub mod quick_transfer;
pub mod file_intake;
pub mod missing_originals;

pub(crate) mod public_network;
