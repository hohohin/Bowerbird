CREATE TABLE canvas_video_sequence_voice_clips (
    sequence_id TEXT NOT NULL REFERENCES canvas_video_sequences(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    voice_node_id TEXT,
    asset_id TEXT,
    resolved_job_id TEXT,
    card_missing INTEGER NOT NULL DEFAULT 0,
    linked_slot_id TEXT,
    start_ms INTEGER NOT NULL CHECK(start_ms >= 0),
    in_ms INTEGER NOT NULL CHECK(in_ms >= 0),
    out_ms INTEGER CHECK(out_ms > in_ms),
    volume REAL NOT NULL CHECK(volume BETWEEN 0 AND 2),
    muted INTEGER NOT NULL CHECK(muted IN (0,1)),
    duck_bgm_db REAL NOT NULL CHECK(duck_bgm_db BETWEEN -60 AND 0),
    PRIMARY KEY(sequence_id,id),
    UNIQUE(sequence_id,ordinal),
    CHECK(voice_node_id IS NOT NULL OR asset_id IS NOT NULL)
);
-- Workflow cards live in JSON. Slot IDs survive the transactional rewrite of the slot rows.
CREATE INDEX canvas_voice_clip_node ON canvas_video_sequence_voice_clips(voice_node_id,sequence_id)
    WHERE voice_node_id IS NOT NULL;
