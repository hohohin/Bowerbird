-- Project-owned non-destructive edit state. Jobs keep their originating identity after project deletion.
CREATE TABLE canvas_video_sequences (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    aspect_ratio TEXT NOT NULL,
    fps_num INTEGER NOT NULL DEFAULT 30 CHECK (fps_num > 0),
    fps_den INTEGER NOT NULL DEFAULT 1 CHECK (fps_den > 0),
    revision INTEGER NOT NULL CHECK (revision > 0),
    state_key TEXT NOT NULL DEFAULT '',
    section_node_id TEXT REFERENCES canvas_nodes(id) ON DELETE SET NULL,
    created_by_action TEXT,
    bgm_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    bgm_config_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(bgm_config_json)),
    deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0,1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(project_id,id)
);
CREATE INDEX canvas_video_sequences_by_project ON canvas_video_sequences(project_id,deleted,updated_at DESC,id);

CREATE TABLE canvas_video_sequence_gestures (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    gesture_id TEXT NOT NULL,
    request_json TEXT NOT NULL CHECK(json_valid(request_json)),
    result_json TEXT NOT NULL CHECK(json_valid(result_json)),
    PRIMARY KEY(project_id,gesture_id)
);

CREATE TABLE canvas_video_sequence_slots (
    id TEXT PRIMARY KEY,
    sequence_id TEXT NOT NULL REFERENCES canvas_video_sequences(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal>=0),
    slot_kind TEXT NOT NULL CHECK (slot_kind IN ('clip','generation','bridge')),
    source_node_id TEXT NOT NULL,
    active_take_id TEXT,
    planned_duration_ms INTEGER NOT NULL CHECK(planned_duration_ms>=500),
    transition_json TEXT NOT NULL CHECK(json_valid(transition_json)),
    UNIQUE(sequence_id,ordinal),
    UNIQUE(sequence_id,source_node_id)
);
CREATE TABLE canvas_video_sequence_takes (
    id TEXT PRIMARY KEY,
    slot_id TEXT NOT NULL REFERENCES canvas_video_sequence_slots(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK(ordinal>=0),
    node_id TEXT NOT NULL REFERENCES canvas_nodes(id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    source_version TEXT NOT NULL,
    output_key TEXT,
    UNIQUE(slot_id,ordinal),
    UNIQUE(node_id),
    UNIQUE(slot_id,output_key)
);
CREATE TABLE canvas_video_sequence_history (
    token TEXT PRIMARY KEY,
    sequence_id TEXT NOT NULL REFERENCES canvas_video_sequences(id) ON DELETE CASCADE,
    undo_json TEXT NOT NULL CHECK(json_valid(undo_json))
);
CREATE INDEX canvas_video_history_by_sequence ON canvas_video_sequence_history(sequence_id);

CREATE TABLE canvas_video_export_jobs (
    id TEXT PRIMARY KEY,
    origin_project_id TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    sequence_id TEXT NOT NULL,
    sequence_revision INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled','interrupted')),
    progress REAL NOT NULL DEFAULT 0 CHECK(progress>=0 AND progress<=1),
    frozen_plan_json TEXT NOT NULL CHECK(json_valid(frozen_plan_json)),
    output_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    output_node_id TEXT REFERENCES canvas_nodes(id) ON DELETE SET NULL,
    error_code TEXT,
    error_message TEXT,
    diagnostic_log_path TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX canvas_video_export_by_sequence ON canvas_video_export_jobs(origin_project_id,sequence_id,created_at DESC,id);

CREATE TABLE local_chat_sequence_calls (
    conversation_id TEXT NOT NULL REFERENCES local_chat_conversations(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES local_chat_turns(id) ON DELETE CASCADE,
    call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    args_json TEXT NOT NULL CHECK(json_valid(args_json)),
    result_json TEXT NOT NULL CHECK(json_valid(result_json)),
    private_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(private_json)),
    PRIMARY KEY(conversation_id,turn_id,call_id)
);

-- Keep just the detached relation while the existing canvas undo stack owns a hidden node.
CREATE TABLE canvas_video_detached_nodes (
    node_id TEXT NOT NULL REFERENCES canvas_nodes(id) ON DELETE CASCADE,
    sequence_id TEXT NOT NULL REFERENCES canvas_video_sequences(id) ON DELETE CASCADE,
    relation_json TEXT NOT NULL CHECK(json_valid(relation_json)),
    PRIMARY KEY(node_id,sequence_id)
);
