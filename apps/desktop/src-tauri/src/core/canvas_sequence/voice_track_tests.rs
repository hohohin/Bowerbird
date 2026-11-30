use super::*;

fn audio(db: &Database, id: &str, duration: f64) -> tempfile::NamedTempFile {
    let file = tempfile::NamedTempFile::new().unwrap();
    let conn = db.lock_conn().unwrap();
    conn.execute("INSERT INTO assets(id,name,ext,store_path,duration,size,file_mtime) VALUES(?1,?1,'wav',?2,?3,0,1)",params![id,file.path().to_string_lossy(),duration]).unwrap();
    conn.execute(
        "INSERT INTO project_assets(project_id,asset_id,created_at) VALUES('p',?1,1)",
        [id],
    )
    .unwrap();
    file
}
fn current(db: &Database, id: &str, op: Value) -> MutationResult {
    edit(db, id, db.sequence_get("p", id).unwrap().revision, op).unwrap()
}
fn card(id: &str, kind: &str) -> Value {
    json!({"id":id,"kind":kind,"provider":"codex","action":"describe","prompt":"test","x":0,"y":0,"inputs":{},"outputs":{},"outputPorts":[],"trigger":false})
}
#[test]
fn independent_audio_trim_follow_end_and_align_keep_bindings_through_slot_rewrites() {
    let db = fixture();
    let sound = audio(&db, "speech", 3.2);
    let seq = create(&db, json!(["a", "b"])).snapshot.unwrap();
    let id = &seq.id;
    let slot = &seq.slots[0].id;
    current(
        &db,
        id,
        json!({"type":"update_clip_range","nodeId":"a","inMs":800,"outMs":9000,"speed":2}),
    );
    let v = current(
        &db,
        id,
        json!({"type":"attach_voice_clip","assetId":"speech","startMs":500,"linkedSlotId":slot}),
    )
    .snapshot
    .unwrap()
    .voice_clips
    .remove(0);
    assert_eq!(v.state, "ready");
    assert_eq!(v.out_ms, 3200);
    let reordered = current(
        &db,
        id,
        json!({"type":"reorder_slots","orderedSlotIds":[seq.slots[1].id,slot]}),
    )
    .snapshot
    .unwrap();
    assert_eq!(reordered.voice_clips[0].linked_slot_id.as_ref(), Some(slot));
    let patch = current(
        &db,
        id,
        json!({"type":"update_voice_clip","voiceClipId":v.id,"patch":{"inMs":200,"outMs":1200,"volume":0.4,"duckBgmDb":-18}}),
    );
    let aligned = current(
        &db,
        id,
        json!({"type":"align_slot_to_voice","voiceClipId":v.id}),
    );
    assert_eq!(
        aligned.snapshot.as_ref().unwrap().slots[1]
            .clip
            .as_ref()
            .unwrap()
            .out_ms,
        2800
    );
    let restored = current(&db, id, json!(aligned.inverse_op));
    assert_eq!(
        restored.snapshot.unwrap().slots[1]
            .clip
            .as_ref()
            .unwrap()
            .out_ms,
        9000
    );
    let restored = current(&db, id, json!(patch.inverse_op)).snapshot.unwrap();
    assert_eq!(
        (
            restored.voice_clips[0].in_ms,
            restored.voice_clips[0].out_ms
        ),
        (0, 3200)
    );
    let unlinked=current(&db,id,json!({"type":"update_voice_clip","voiceClipId":v.id,"patch":{"linkedSlotId":null,"outMs":null}})).snapshot.unwrap();
    assert!(unlinked.voice_clips[0].linked_slot_id.is_none());
    assert!(edit(
        &db,
        id,
        unlinked.revision,
        json!({"type":"align_slot_to_voice","voiceClipId":v.id})
    )
    .is_err());
    current(
        &db,
        id,
        json!({"type":"update_voice_clip","voiceClipId":v.id,"patch":{"linkedSlotId":slot}}),
    );
    drop(sound);
    let unavailable = edit(
        &db,
        id,
        db.sequence_get("p", id).unwrap().revision,
        json!({"type":"align_slot_to_voice","voiceClipId":v.id}),
    )
    .unwrap_err();
    assert!(unavailable.to_string().contains("音源暂不可用"));
    let missing = db.sequence_get("p", id).unwrap();
    assert_eq!(missing.voice_clips[0].state, "unavailable");
    assert!(missing.slots.iter().all(|s| s.state == "ready"));
    let removed = current(
        &db,
        id,
        json!({"type":"remove_voice_clip","voiceClipId":v.id}),
    );
    assert!(removed.snapshot.as_ref().unwrap().voice_clips.is_empty());
    assert_eq!(
        current(&db, id, json!(removed.inverse_op))
            .snapshot
            .unwrap()
            .voice_clips[0]
            .id,
        v.id
    );
}
#[test]
fn narration_generations_update_only_from_committed_matching_speech_and_survive_failure_and_card_deletion(
) {
    let db = fixture();
    let _a = audio(&db, "spoken1", 2.1);
    let _b = audio(&db, "spoken2", 3.5);
    let seq = create(&db, json!(["a", "b"])).sequence_id;
    let flow = json!({"schema_version":1,"nodes":[card("speaker","voice")],"runs":[]});
    db.workflow_save("p", 0, flow.clone()).unwrap();
    let bound = current(
        &db,
        &seq,
        json!({"type":"attach_voice_clip","voiceNodeId":"speaker","startMs":0}),
    )
    .snapshot
    .unwrap();
    assert_eq!(bound.voice_clips[0].state, "pending");
    let formal = |job: &str, asset: &str| {
        let mut flow = flow.clone();
        flow["nodes"][0]["outputs"] = json!({"image":{"type":"image","assetIds":[asset]}});
        flow["runs"] = json!([{"id":job,"startId":"speaker","threadId":"thread","order":["speaker"],"status":"done","steps":{"speaker":{"status":"done","voiceRequest":{"jobId":job,"key":job,"assetId":asset}}}}]);
        flow
    };
    let receipt = |job: &str, asset: &str| {
        db.lock_conn().unwrap().execute("INSERT INTO analyses(id,asset_id,kind,payload,created_at) VALUES(?1,?2,'voice_generation',?3,1)",
            params![format!("voice:{job}"),asset,json!({"project":"p","id":job,"request_key":job,"purpose":"speech"}).to_string()]).unwrap();
    };
    let state = || db.sequence_get("p", &seq).unwrap();
    db.workflow_save("p", 1, formal("01", "spoken1")).unwrap();
    assert_eq!(state().voice_clips[0].state, "pending");
    receipt("01", "spoken1");
    db.workflow_save("p", 2, formal("01", "spoken1")).unwrap();
    let first = state();
    assert_eq!(first.voice_clips[0].asset_id.as_deref(), Some("spoken1"));
    let mut failed = flow.clone();
    failed["nodes"][0]["prompt"] = json!("changed draft");
    db.workflow_save("p", 3, failed).unwrap();
    assert_eq!(state().revision, first.revision);
    receipt("02", "spoken2");
    let mut mismatch = formal("02", "spoken2");
    mismatch["runs"][0]["steps"]["speaker"]["voiceRequest"]["key"] = json!("foreign");
    db.workflow_save("p", 4, mismatch).unwrap();
    assert_eq!(state().revision, first.revision);
    db.workflow_save("p", 5, formal("02", "spoken2")).unwrap();
    let next = state();
    assert_eq!(next.voice_clips[0].out_ms, 3500);
    assert_eq!(next.voice_clips[0].id, first.voice_clips[0].id);
    db.workflow_save("p", 6, formal("01", "spoken1")).unwrap();
    assert_eq!(state().revision, next.revision);
    db.workflow_save("p", 7, json!({"schema_version":1,"nodes":[],"runs":[]}))
        .unwrap();
    assert_eq!(state().voice_clips[0].state, "unavailable");
    db.workflow_save("p", 8, flow).unwrap();
    assert_eq!(state().voice_clips[0].state, "ready");
}
#[test]
fn pending_h3_and_seedance_alignment_updates_the_provider_and_undoes_both_writes() {
    for (kind, pointer, seconds) in [
        ("generation", "/generation/videoOptions/duration", 5),
        ("comfy-video", "/comfyVideo/seconds", 2),
    ] {
        let db = fixture();
        let _sound = audio(&db, "speech", 2.2);
        let mut live = card("live", kind);
        if kind == "generation" {
            live["generation"] = json!({"media":"video","videoOptions":{"model_version":"seedance1.5pro","duration":9,"kind":"text2video","video_resolution":"720p"}});
        } else {
            live["comfyVideo"] = json!({"mode":"text","seconds":9,"resolution":0.8});
        }
        let flow = json!({"schema_version":1,"nodes":[live],"runs":[]});
        db.workflow_save("p", 0, flow.clone()).unwrap();
        let seq=db.sequence_mutate(&from_value(json!({"projectId":"p","op":{"type":"create_sequence","slots":[{"slotKind":"generation","primaryNodeId":"live","plannedDurationMs":9000}]}})).unwrap()).unwrap().snapshot.unwrap();
        let voice=current(&db,&seq.id,json!({"type":"attach_voice_clip","assetId":"speech","startMs":0,"linkedSlotId":seq.slots[0].id})).snapshot.unwrap().voice_clips.remove(0);
        let aligned = current(
            &db,
            &seq.id,
            json!({"type":"align_slot_to_voice","voiceClipId":voice.id}),
        );
        assert_eq!(
            aligned.snapshot.unwrap().slots[0].planned_duration_ms,
            seconds * 1000
        );
        let card = || {
            crate::core::local_chat_cards::workflow(&*db.lock_conn().unwrap(), "p")
                .unwrap()
                .1["nodes"][0]
                .clone()
        };
        assert_eq!(
            card().pointer(pointer).and_then(Value::as_i64),
            Some(seconds)
        );
        assert_eq!(
            current(&db, &seq.id, json!(aligned.inverse_op))
                .snapshot
                .unwrap()
                .slots[0]
                .planned_duration_ms,
            9000
        );
        assert_eq!(card(), live);
    }
}
#[test]
fn disconnect_splits_crossing_narration_and_join_preserves_audio_source_ranges() {
    let db = fixture();
    let _sound = audio(&db, "speech", 8.0);
    let a = create(&db, json!(["a", "b", "c"])).snapshot.unwrap();
    let id = &a.id;
    current(
        &db,
        id,
        json!({"type":"attach_voice_clip","assetId":"speech","startMs":7500}),
    );
    let cut = current(
        &db,
        id,
        json!({"type":"disconnect_slots","leftSlotId":a.slots[0].id,"rightSlotId":a.slots[1].id}),
    );
    let both = db.sequence_list_with_loose("p", true).unwrap();
    let left = both.iter().find(|s| &s.id == id).unwrap();
    let right = both.iter().find(|s| &s.id != id).unwrap();
    assert_eq!(
        (left.voice_clips[0].in_ms, left.voice_clips[0].out_ms),
        (0, 2500)
    );
    assert_eq!(
        (
            right.voice_clips[0].start_ms,
            right.voice_clips[0].in_ms,
            right.voice_clips[0].out_ms
        ),
        (0, 2500, 8000)
    );
    let joined=edit(&db,id,left.revision,json!({"type":"join_sequences","leftSlotId":a.slots[0].id,"rightSlotId":a.slots[1].id,"otherSequenceId":right.id,"otherRevision":right.revision})).unwrap();
    assert_eq!(
        joined.snapshot.as_ref().unwrap().voice_clips[1].start_ms,
        10000
    );
    edit(&db, id, joined.revision, json!(joined.inverse_op)).unwrap();
    let rev = db
        .sequence_list_with_loose("p", true)
        .unwrap()
        .into_iter()
        .find(|s| &s.id == id)
        .unwrap()
        .revision;
    let restored = edit(&db, id, rev, json!(cut.inverse_op))
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(restored.voice_clips.len(), 1);
    assert_eq!(restored.voice_clips[0].out_ms, 8000);
}

#[test]
fn hyperframes_target_roundtrips_without_changing_the_handwritten_prompt() {
    let db = fixture();
    let _file = audio(&db, "speech", 0.3);
    let mut live = card("hf", "agent");
    live["skill"] = json!("hyperframes");
    let flow = json!({"schema_version":1,"nodes":[live],"runs":[]});
    db.workflow_save("p", 0, flow.clone()).unwrap();
    let seq=db.sequence_mutate(&from_value(json!({"projectId":"p","op":{"type":"create_sequence","slots":[{"slotKind":"generation","primaryNodeId":"hf","plannedDurationMs":7000}]}})).unwrap()).unwrap().snapshot.unwrap();
    let v=current(&db,&seq.id,json!({"type":"attach_voice_clip","assetId":"speech","startMs":0,"linkedSlotId":seq.slots[0].id})).snapshot.unwrap().voice_clips.remove(0);
    let a = current(
        &db,
        &seq.id,
        json!({"type":"align_slot_to_voice","voiceClipId":v.id}),
    );
    assert_eq!(a.snapshot.unwrap().slots[0].planned_duration_ms, 500);
    let read = || {
        crate::core::local_chat_cards::workflow(&*db.lock_conn().unwrap(), "p")
            .unwrap()
            .1["nodes"][0]
            .clone()
    };
    assert_eq!(read()["targetDurationMs"], 500);
    assert_eq!(read()["prompt"], live["prompt"]);
    assert_eq!(
        current(&db, &seq.id, json!(a.inverse_op))
            .snapshot
            .unwrap()
            .slots[0]
            .planned_duration_ms,
        7000
    );
    assert_eq!(read(), live);
}

#[test]
fn disk_reopen_replays_legacy_undo_and_retry_does_not_duplicate_narration() {
    let db = fixture();
    let _file = audio(&db, "speech", 2.5);
    let seq = create(&db, json!(["a", "b"])).snapshot.unwrap();
    let before = current(
        &db,
        &seq.id,
        json!({"type":"reorder_slots","orderedSlotIds":[seq.slots[1].id,seq.slots[0].id]}),
    );
    // Simulate the archived document shape from 0066; these records genuinely lack voiceClips.
    db.lock_conn().unwrap().execute("UPDATE canvas_video_sequence_history SET undo_json=json_remove(undo_json,'$.current.voiceClips','$.target.voiceClips') WHERE sequence_id=?1",[&seq.id]).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("canvas.sqlite");
    db.lock_conn()
        .unwrap()
        .execute("VACUUM INTO ?1", [path.to_string_lossy()])
        .unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    let restored = current(&db, &seq.id, json!(before.inverse_op))
        .snapshot
        .unwrap();
    assert_eq!(restored.slots[0].id, seq.slots[0].id);
    let attach:MutateRequest=from_value(json!({"projectId":"p","sequenceId":seq.id,"expectedRevision":restored.revision,"gestureId":"gesture","op":{
        "type":"attach_voice_clip","assetId":"speech","linkedSlotId":seq.slots[0].id,"startMs":72}})).unwrap();
    let accepted = db.sequence_mutate(&attach).unwrap().snapshot.unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    let retry = db.sequence_mutate(&attach).unwrap().snapshot.unwrap();
    assert_eq!(accepted.revision, retry.revision);
    assert_eq!(accepted.voice_clips[0].id, retry.voice_clips[0].id);
    let disk = db.sequence_get("p", &seq.id).unwrap();
    assert_eq!(disk.voice_clips.len(), 1);
    assert_eq!(
        disk.voice_clips[0].linked_slot_id.as_ref(),
        Some(&seq.slots[0].id)
    );
    assert_eq!(disk.voice_clips[0].start_ms, 72);
    db.lock_conn()
        .unwrap()
        .execute_batch(
            "INSERT INTO assets(id,name,ext,duration) VALUES('foreign','foreign','wav',2);
        INSERT INTO project_assets(project_id,asset_id,created_at) VALUES('other','foreign',1);",
        )
        .unwrap();
    for op in [
        json!({"type":"attach_voice_clip","assetId":"foreign","startMs":0}),
        json!({"type":"attach_voice_clip","assetId":"speech","voiceNodeId":"wrong","startMs":0}),
        json!({"type":"attach_voice_clip","assetId":"speech","linkedSlotId":"other-slot","startMs":0}),
    ] {
        assert!(edit(&db, &seq.id, disk.revision, op).is_err());
    }
    assert_eq!(
        db.sequence_get("p", &seq.id).unwrap().revision,
        disk.revision
    );
}
