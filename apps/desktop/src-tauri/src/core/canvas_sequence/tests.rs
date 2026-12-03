use super::*;
use serde_json::{from_value, json, Value};

fn fixture() -> Database {
    let db = Database::open_in_memory().unwrap();
    db.migrate().unwrap();
    let conn = db.lock_conn().unwrap();
    conn.execute_batch(r#"INSERT INTO projects(id,name,workspace_path,workspace_key,created_at)VALUES('p','project','p','p',1),('other','other','other','other',1);
    INSERT INTO project_canvases(project_id,created_at,updated_at) VALUES('p',1,1),('other',1,1);
    INSERT INTO assets(id,name,ext,duration,size,file_mtime) VALUES('media','clip','mp4',10,32,1);
    INSERT INTO canvas_nodes(id,project_id,kind,asset_id,role,payload_json,x,y,width,height,created_at,updated_at) VALUES
    ('a','p','asset','media','reference','{"schema_version":1,"snapshot":{"name":"clip"}}',0,0,240,135,1,1),
    ('b','p','asset','media','reference','{"schema_version":1,"snapshot":{"name":"clip"}}',350,0,240,135,1,1),
    ('c','p','asset','media','reference','{"schema_version":1,"snapshot":{"name":"clip"}}',700,0,240,135,1,1),
    ('section','p','note',NULL,NULL,'{"schema_version":1,"note_type":"section","text":"video","member_ids":["a"]}',0,0,1000,500,1,1);"#).unwrap();
    drop(conn);
    db
}
fn create(db: &Database, nodes: Value) -> MutationResult {
    db.sequence_mutate(&from_value(json!({"projectId":"p","op":{"type":"create_sequence","nodeIds":nodes,"sectionNodeId":"section"}})).unwrap()).unwrap()
}
fn edit(db: &Database, id: &str, rev: i64, op: Value) -> AppResult<MutationResult> {
    db.sequence_mutate(&from_value(
        json!({"projectId":"p","sequenceId":id,"expectedRevision":rev,"op":op}),
    )?)
}
#[test]
fn bgm_scope_validation_storage_clear_and_undo() {
    let db = fixture();
    let seq = create(&db,json!(["a","b"])).sequence_id;
    db.lock_conn().unwrap().execute_batch("INSERT INTO assets(id,name,ext,duration) VALUES ('song','song','wav',3),('foreign','f','mp3',20);
        INSERT INTO project_assets(project_id,asset_id,created_at) VALUES ('p','song',1),('other','foreign',1),('p','media',1);").unwrap();
    let config = json!({"assetId":"song","volume":0.75,"offsetMs":800,"fadeInMs":300,"fadeOutMs":500,"loop":true});
    for (field, bad) in [("assetId",json!("foreign")),("assetId",json!("media")),("volume",json!(2.1)),
        ("offsetMs",json!(-1)),("offsetMs",json!(3000)),("fadeInMs",json!(-10))] {
        let mut invalid = config.clone();
        invalid[field] = bad;
        assert!(edit(&db,&seq,1,json!({"type":"set_bgm","bgm":invalid})).is_err());
    }
    let added = edit(&db,&seq,1,json!({"type":"set_bgm","bgm":config})).unwrap();
    assert_eq!(serde_json::to_value(db.sequence_get("p",&seq).unwrap().bgm).unwrap(),config);
    let removed = edit(&db,&seq,2,json!({"type":"clear_bgm"})).unwrap();
    assert!(removed.snapshot.unwrap().bgm.is_none());
    let undo = edit(&db,&seq,3,json!(removed.inverse_op)).unwrap();
    assert_eq!(serde_json::to_value(undo.snapshot.unwrap().bgm).unwrap(),config);
    let undone = edit(&db,&seq,4,json!(added.inverse_op)).unwrap();
    assert!(undone.snapshot.unwrap().bgm.is_none());
}

#[test]
fn bgm_measures_an_unprobed_local_audio_source_without_ffmpeg() {
    let db = fixture();
    let seq = create(&db, json!(["a", "b"])).sequence_id;
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("music.wav");
    crate::media::audio::tests::write_wav(&path, 16_000, true);
    let conn = db.lock_conn().unwrap();
    conn.execute("INSERT INTO assets(id,name,ext,store_path,duration) VALUES ('song','song','wav',?1,0)", [path.to_str().unwrap()]).unwrap();
    conn.execute("INSERT INTO project_assets(project_id,asset_id,created_at) VALUES ('p','song',1)", []).unwrap();
    drop(conn);
    let result = edit(&db, &seq, 1, json!({"type":"set_bgm","bgm":{"assetId":"song","offsetMs":50}})).unwrap();
    assert_eq!(result.snapshot.unwrap().bgm.unwrap().offset_ms, 50);
    assert!(db.get_asset("song").unwrap().unwrap().duration.unwrap() > 0.05);
}

#[test]
fn sequence_edits_are_independent_atomic_and_reversible() {
    let db = fixture();
    let first = create(&db, json!(["a", "b"]));
    let second = create(&db, json!(["a"]));
    let second_id = second.sequence_id;
    let second = db.sequence_get("p", &second_id).unwrap();
    assert_ne!(second.slots[0].primary_node_id, "a");
    assert_eq!(second.slots[0].asset_id.as_deref(), Some("media"));
    let first_id = first.sequence_id;
    let trimmed = edit(
        &db,
        &first_id,
        1,
        json!({"type":"update_clip_range","nodeId":"a","inMs":1000,"outMs":9000,"speed":2}),
    )
    .unwrap();
    let original = trimmed.snapshot.unwrap();
    assert_eq!(original.slots[0].effective_ms, 4000);
    assert_eq!(original.duration_ms, 14000);
    assert_eq!(db.sequence_get("p", &second_id).unwrap().duration_ms, 10000);
    let op = json!({"type":"split_slot","slotId":original.slots[0].id,"atTimelineOffsetMs":1000});
    assert!(edit(&db, &first_id, 1, op.clone())
        .unwrap_err()
        .to_string()
        .contains("REVISION_CONFLICT"));
    let split = edit(&db, &first_id, 2, op).unwrap();
    let snap = split.snapshot.unwrap();
    assert_eq!(snap.slots[1].clip.as_ref().unwrap().in_ms, 3000);
    let right = snap.slots[1].id.clone();
    assert_eq!(snap.slots.len(), 3);
    let undo = edit(&db, &first_id, 3, json!(split.inverse_op)).unwrap();
    assert_eq!(undo.snapshot.unwrap().slots.len(), 2);
    let redo = edit(&db, &first_id, 4, json!(undo.inverse_op)).unwrap();
    assert_eq!(redo.snapshot.unwrap().slots[1].id, right);
    assert!(db.sequence_get("other", &first_id).is_err());
}
#[test]
fn replace_slot_node_preserves_voice_and_order_shrinks_dissolve_and_undoes_in_one_step() {
    let db = fixture();
    db.lock_conn().unwrap().execute_batch(r#"
        INSERT INTO assets(id,name,ext,duration) VALUES ('short','short','mp4',0.5),('still','photo','jpg',2),('voice','voice','wav',1);
        INSERT INTO project_assets(project_id,asset_id,created_at) VALUES ('p','voice',1);
        UPDATE canvas_nodes SET asset_id='short' WHERE id='c';
        INSERT INTO canvas_nodes(id,project_id,kind,asset_id,role,payload_json,x,y,width,height,created_at,updated_at)
        VALUES ('image','p','asset','still','reference','{"schema_version":1,"snapshot":{"name":"photo"}}',0,0,240,135,1,1);
    "#).unwrap();
    let snap = create(&db, json!(["a", "b"])).snapshot.unwrap();
    let slot_id = &snap.slots[0].id;
    let seq = &snap.id;
    let replace = |node_id| json!({"type":"replace_slot_node","slotId":slot_id,"nodeId":node_id});
    let added = edit(&db, seq, snap.revision,
        json!({"type":"attach_voice_clip","assetId":"voice","linkedSlotId":slot_id,"startMs":100})).unwrap();
    let with_transition = edit(&db, seq, added.revision,
        json!({"type":"set_transition","slotId":slot_id,"transition":{"type":"dissolve","durationMs":900}})).unwrap();
    for node in ["b", "image", "missing"] {
        assert!(edit(&db, seq, with_transition.revision, replace(node)).is_err());
    }
    let before = with_transition.snapshot.unwrap();
    let changed = edit(&db, seq, before.revision, replace("c")).unwrap();
    let after = changed.snapshot.unwrap();
    assert_eq!(after.slots[0].id, *slot_id);
    assert_eq!(after.slots[0].primary_node_id, "c");
    assert_eq!(after.slots[0].source_node_id, "c");
    assert_eq!(after.slots[0].takes.len(), 1);
    assert_eq!(after.slots[0].transition.overlap(), 499);
    assert_eq!(after.slots[1].id, before.slots[1].id);
    assert_eq!(after.voice_clips[0].id, before.voice_clips[0].id);
    assert_eq!(after.voice_clips[0].linked_slot_id.as_ref(), Some(slot_id));
    let undo = edit(&db, seq, changed.revision, json!(changed.inverse_op)).unwrap();
    let original = undo.snapshot.unwrap();
    assert_eq!(original.slots[0].primary_node_id, "a");
    assert_eq!(original.slots[0].transition.overlap(), 900);
    let redo = edit(&db, seq, undo.revision, json!(undo.inverse_op)).unwrap();
    let restored = redo.snapshot.unwrap();
    assert_eq!(restored.slots[0].primary_node_id, "c");
    assert_eq!(restored.slots[0].transition.overlap(), 499);
    assert_eq!(restored.voice_clips[0].linked_slot_id.as_ref(), Some(slot_id));
    let reused = edit(&db, seq, redo.revision,
        json!({"type":"insert_slot","slotKind":"clip","index":2,"primaryNodeId":"a"})).unwrap().snapshot.unwrap();
    assert_eq!(reused.slots[2].primary_node_id, "a");
}

#[test]
fn replace_slot_node_probes_unknown_duration_and_reuses_existing_takes() {
    let db = fixture();
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join("replacement.mp4");
    std::fs::write(&file, include_bytes!("../../../tests/fixtures/media/fragmented.mp4")).unwrap();
    {
        let conn = db.lock_conn().unwrap();
        conn.execute("INSERT INTO assets(id,name,ext,store_path) VALUES('replacement','replacement','mp4',?1)",
            [file.to_str().unwrap()]).unwrap();
        conn.execute("UPDATE canvas_nodes SET asset_id='replacement' WHERE id='c'", []).unwrap();
    }
    let snap = create(&db, json!(["a"])).snapshot.unwrap();
    let slot_id = &snap.slots[0].id;
    let replace = |node_id| json!({"type":"replace_slot_node","slotId":slot_id,"nodeId":node_id});
    let result = edit(&db, &snap.id, snap.revision, replace("c")).unwrap().snapshot.unwrap();
    assert!(db.get_asset("replacement").unwrap().unwrap().duration.unwrap() >= 0.4);
    assert!(result.slots[0].effective_ms >= 400);
    let attached = edit(&db, &snap.id, result.revision,
        json!({"type":"attach_alt_take","slotId":slot_id,"nodeId":"b"})).unwrap().snapshot.unwrap();
    let take_id = attached.slots[0].takes[1].id.clone();
    let switched = edit(&db, &snap.id, attached.revision, replace("b")).unwrap().snapshot.unwrap();
    assert_eq!(switched.slots[0].active_take_id.as_ref(), Some(&take_id));
    assert_eq!(switched.slots[0].source_node_id, "c");
    let same = edit(&db, &snap.id, switched.revision, replace("b")).unwrap().snapshot.unwrap();
    assert_eq!(same.slots[0].active_take_id.as_ref(), Some(&take_id));
    assert_eq!(same.slots[0].takes.len(), 2);
    db.lock_conn().unwrap().execute("UPDATE assets SET file_mtime=2 WHERE id='media'", []).unwrap();
    assert!(edit(&db, &snap.id, same.revision, replace("b")).unwrap_err().to_string().contains("原件版本已变化"));
}

#[test]
fn sequence_deletion_and_job_identity_survive_user_actions() {
    let db = fixture();
    let created = create(&db, json!(["a"]));
    let id = created.sequence_id;
    let gone = edit(&db, &id, 1, json!({"type":"delete_sequence"})).unwrap();
    assert!(gone.snapshot.is_none());
    let restored = edit(&db, &id, 2, json!(gone.inverse_op)).unwrap();
    assert_eq!(restored.revision, 3);
    let conn = db.lock_conn().unwrap();
    conn.execute("INSERT INTO canvas_video_export_jobs(id,origin_project_id,project_id,sequence_id,sequence_revision,status,frozen_plan_json,created_at,updated_at) VALUES('job','p','p',?1,3,'running','{}',1,1)",[&id]).unwrap();
    conn.execute("DELETE FROM canvas_nodes WHERE id='section'", [])
        .unwrap();
    assert!(snapshot_tx(&conn, "p", &id)
        .unwrap()
        .section_node_id
        .is_none());
    conn.execute("DELETE FROM projects WHERE id='p'", [])
        .unwrap();
    let row=conn.query_row("SELECT origin_project_id,project_id,status FROM canvas_video_export_jobs WHERE id='job'",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,String>(2)?))).unwrap();
    assert_eq!(row, ("p".into(), None, "running".into()));
}

#[test]
fn unknown_duration_is_probed_without_modifying_source() {
    use sha2::{Digest, Sha256};
    let db = fixture();
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join("fixture.mp4");
    let bytes = include_bytes!("../../../tests/fixtures/media/fragmented.mp4");
    std::fs::write(&file, bytes).unwrap();
    let mtime = std::fs::metadata(&file).unwrap().modified().unwrap();
    db.lock_conn()
        .unwrap()
        .execute(
            "UPDATE assets SET store_path=?1,duration=NULL WHERE id='media'",
            [file.to_str().unwrap()],
        )
        .unwrap();
    let bad = from_value(
        json!({"projectId":"p","op":{"type":"create_sequence","nodeIds":["a","nonexistent"]}}),
    )
    .unwrap();
    assert!(db.sequence_mutate(&bad).is_err());
    assert_eq!(
        db.lock_conn()
            .unwrap()
            .query_row("SELECT duration FROM assets WHERE id='media'", [], |r| {
                r.get::<_, Option<f64>>(0)
            })
            .unwrap(),
        None
    );
    let created = create(&db, json!(["a"]));
    let snap = created.snapshot.unwrap();
    assert!(snap.duration_ms >= 400);
    edit(
        &db,
        &snap.id,
        snap.revision,
        json!({"type":"update_clip_range","nodeId":"a","inMs":100,"outMs":snap.duration_ms-100}),
    )
    .unwrap();
    assert_eq!(std::fs::metadata(&file).unwrap().modified().unwrap(), mtime);
    assert_eq!(
        Sha256::digest(std::fs::read(&file).unwrap()),
        Sha256::digest(bytes)
    );
}
#[test]
fn hiding_and_restoring_cards_restores_sequence_and_split_history_stays_guarded() {
    let db = fixture();
    let initial = create(&db, json!(["a", "b"]));
    let id = initial.sequence_id;
    let original = initial.snapshot.unwrap();
    db.remove_canvas_node("a").unwrap();
    let hidden = db.sequence_get("p", &id).unwrap();
    assert_eq!(hidden.slots.len(), 1);
    assert!(hidden.revision > 1);
    db.restore_canvas_node("p", "a").unwrap();
    let restored = db.sequence_get("p", &id).unwrap();
    assert_eq!(restored.slots[0].id, original.slots[0].id);
    assert_eq!(restored.slots[1].id, original.slots[1].id);
    db.remove_canvas_node("section").unwrap();
    assert!(db.sequence_get("p", &id).unwrap().section_node_id.is_none());
    db.restore_canvas_node("p", "section").unwrap();
    assert_eq!(
        db.sequence_get("p", &id)
            .unwrap()
            .section_node_id
            .as_deref(),
        Some("section")
    );
}
#[test]
fn editing_commands_validate_complete_permutations_takes_and_transitions() {
    let db = fixture();
    let init = create(&db, json!(["a", "b"]));
    let s = init.snapshot.unwrap();
    let first = &s.slots[0].id;
    let second = &s.slots[1].id;
    assert!(edit(
        &db,
        &s.id,
        1,
        json!({"type":"reorder_slots","orderedSlotIds":[first,first]})
    )
    .is_err());
    assert!(edit(&db,&s.id,1,json!({"type":"set_transition","slotId":first,"transition":{"type":"dissolve","durationMs":10001}})).is_err());
    assert!(edit(&db,&s.id,1,json!({"type":"set_transition","slotId":first,"transition":{"type":"dissolve","durationMs":10000}})).is_err());
    edit(&db,&s.id,1,json!({"type":"set_transition","slotId":first,"transition":{"type":"dissolve","durationMs":200}})).unwrap();
    let attached = edit(
        &db,
        &s.id,
        2,
        json!({"type":"attach_alt_take","slotId":first,"nodeId":"c"}),
    )
    .unwrap()
    .snapshot
    .unwrap();
    let take = &attached.slots[0].takes[1];
    let switched = edit(
        &db,
        &s.id,
        3,
        json!({"type":"switch_active_take","slotId":first,"takeId":take.id}),
    )
    .unwrap()
    .snapshot
    .unwrap();
    assert_eq!(switched.slots[0].primary_node_id, "c");
    let reordered = edit(
        &db,
        &s.id,
        4,
        json!({"type":"reorder_slots","orderedSlotIds":[second,first]}),
    )
    .unwrap();
    assert_eq!(
        reordered.snapshot.as_ref().unwrap().slots[1].transition,
        Transition::Cut
    );
    let undone = edit(&db, &s.id, 5, json!(reordered.inverse_op))
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(undone.duration_ms, 19800);
    assert_eq!(undone.slots[0].id, *first);
    let removed = edit(&db, &s.id, 6, json!({"type":"remove_slot","slotId":second})).unwrap();
    assert_eq!(removed.snapshot.unwrap().slots.len(), 1);
    assert!(db.get_canvas_node("b").unwrap().is_some());
    let restored = edit(&db, &s.id, 7, json!(removed.inverse_op))
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(restored.slots[1].id, *second);
}
#[test]
fn workflow_results_have_stable_versions_and_can_return_to_an_older_take() {
    let db = fixture();
    let sample: Value = serde_json::from_str(include_str!(
        "../../../fixtures/canvas_video_sequence/mixed.json"
    ))
    .unwrap();
    let flow = json!({"schema_version":1,"nodes":[{"id":"live","kind":"comfy-video","x":0,"y":0,"prompt":"第二镜"}],"runs":[]});
    db.lock_conn()
        .unwrap()
        .execute(
            "INSERT INTO canvas_workflows(project_id,revision,document_json)VALUES('p',1,?1)",
            [flow.to_string()],
        )
        .unwrap();
    let created = db
        .sequence_mutate(
            &from_value(
                json!({"projectId":"p","op":{"type":"create_sequence","slots":sample["inputs"]}}),
            )
            .unwrap(),
        )
        .unwrap();
    assert_eq!(
        created.snapshot.as_ref().unwrap().duration_ms,
        sample["expectedInitialDurationMs"].as_i64().unwrap()
    );
    let id = created.sequence_id;
    let sync = |runs: Value| {
        let mut document = flow.clone();
        document["runs"] = runs;
        let mut conn = db.lock_conn().unwrap();
        let tx = conn.transaction().unwrap();
        tx.execute(
            "UPDATE canvas_workflows SET revision=revision+1,document_json=?1 WHERE project_id='p'",
            [document.to_string()],
        )
        .unwrap();
        sync_outputs_tx(&tx, "p", &document).unwrap();
        tx.commit().unwrap();
    };
    let run = |id: &str| json!({"id":id,"steps":{"live":{"status":"done","assetId":"media","turnKey":id}}});
    sync(json!([run("one")]));
    let frozen = db.sequence_get("p", &id).unwrap();
    sync(json!([run("one"), run("two")]));
    let latest = db.sequence_get("p", &id).unwrap();
    let slot = &latest.slots[1];
    assert_eq!(slot.takes.len(), 2);
    assert_ne!(frozen.slots[1].active_take_id, slot.active_take_id);
    let old = &slot.takes[0];
    let chosen = edit(
        &db,
        &id,
        latest.revision,
        json!({"type":"switch_active_take","slotId":slot.id,"takeId":old.id}),
    )
    .unwrap();
    sync(json!([run("one"), run("two")]));
    let replay = db.sequence_get("p", &id).unwrap();
    assert_eq!(replay.revision, chosen.revision);
    assert_eq!(replay.slots[1].active_take_id.as_ref(), Some(&old.id));
}

#[test]
fn parallel_reorders_admit_only_one_expected_revision() {
    use std::sync::{Arc, Barrier};
    let db = Arc::new(fixture());
    let result = create(&db, json!(["a", "b"]));
    let snap = result.snapshot.unwrap();
    let id = snap.id;
    let order = vec![snap.slots[1].id.clone(), snap.slots[0].id.clone()];
    let gate = Arc::new(Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|_| {
            let db = Arc::clone(&db);
            let gate = Arc::clone(&gate);
            let id = id.clone();
            let order = order.clone();
            std::thread::spawn(move || {
                gate.wait();
                edit(
                    &db,
                    &id,
                    1,
                    json!({"type":"reorder_slots","orderedSlotIds":order}),
                )
                .map(|r| r.revision)
                .map_err(|e| e.to_string())
            })
        })
        .collect();
    let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert!(results
        .iter()
        .filter_map(|r| r.as_ref().err())
        .any(|e| e.contains("REVISION_CONFLICT")));
    assert_eq!(db.sequence_get("p", &id).unwrap().revision, 2);
}
#[test]
fn upgrades_populated_0065_database_and_preserves_old_payload_and_workflow() {
    let mut conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.pragma_update(None, "foreign_keys", true).unwrap();
    let migrations = crate::db::migrations::migrations();
    migrations.to_version(&mut conn, 65).unwrap();
    conn.execute_batch(r#"INSERT INTO projects(id,name,workspace_path,workspace_key,created_at)VALUES('legacy','old','old','old',1);
        INSERT INTO project_canvases(project_id,created_at,updated_at)VALUES('legacy',1,1);
        INSERT INTO canvas_nodes(id,project_id,kind,payload_json,x,y,width,height,created_at,updated_at) VALUES('old-section','legacy','note','{"schema_version":1,"note_type":"section","text":"Old","member_ids":[]}',0,0,200,200,1,1);
        INSERT INTO assets(id,name,ext,duration)VALUES('old-media','old','mp4',2);
        INSERT INTO canvas_nodes(id,project_id,kind,role,asset_id,payload_json,x,y,width,height,created_at,updated_at) VALUES('old-card','legacy','asset','reference','old-media','{"schema_version":1,"snapshot":{"name":"old"}}',0,0,200,200,1,1);
        INSERT INTO canvas_workflows(project_id,revision,document_json)VALUES('legacy',1,'{"schema_version":1,"nodes":[],"run":null}');"#).unwrap();
    migrations.to_latest(&mut conn).unwrap();
    assert_eq!(
        conn.query_row("pragma user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        68
    );
    assert_eq!(
        conn.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| r
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        0
    );
    let (asset, payload) = storage::asset_node(&conn, "legacy", "old-card").unwrap();
    assert_eq!(asset, "old-media");
    assert!(payload.video_clip.is_none());
    let unchanged: String = conn
        .query_row(
            "SELECT document_json FROM canvas_workflows WHERE project_id='legacy'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(unchanged, r#"{"schema_version":1,"nodes":[],"run":null}"#);
}
#[test]
fn disconnect_reconnect_keep_stable_slots_coordinates_and_guard_both_histories() {
    let db = fixture();
    db.lock_conn().unwrap().execute("INSERT INTO canvas_nodes(id,project_id,kind,asset_id,role,payload_json,x,y,width,height,created_at,updated_at) SELECT 'd',project_id,kind,asset_id,role,payload_json,990,0,width,height,1,1 FROM canvas_nodes WHERE id='c'",[]).unwrap();
    let created = create(&db, json!(["a", "b", "c", "d"]));
    let seq = &created.sequence_id;
    let original = created.snapshot.unwrap().slots;
    let edge =
        json!({"type":"disconnect_slots","leftSlotId":original[1].id,"rightSlotId":original[2].id});
    assert!(edit(
        &db,
        seq,
        1,
        json!({"type":"disconnect_slots","leftSlotId":original[0].id,"rightSlotId":original[3].id})
    )
    .is_err());
    let split = edit(&db, seq, 1, edge.clone()).unwrap();
    let peer = db
        .sequence_list("p")
        .unwrap()
        .into_iter()
        .find(|s| s.id != *seq)
        .unwrap();
    assert_eq!(
        peer.slots.iter().map(|s| &s.id).collect::<Vec<_>>(),
        original[2..].iter().map(|s| &s.id).collect::<Vec<_>>()
    );
    let join = json!({"type":"join_sequences","leftSlotId":original[1].id,"rightSlotId":original[2].id,"otherSequenceId":peer.id,"otherRevision":peer.revision});
    let joined = edit(&db, seq, 2, join).unwrap();
    assert_eq!(
        joined
            .snapshot
            .unwrap()
            .slots
            .iter()
            .map(|s| &s.id)
            .collect::<Vec<_>>(),
        original.iter().map(|s| &s.id).collect::<Vec<_>>()
    );
    assert_eq!(db.sequence_list("p").unwrap().len(), 1);
    let undo_join = edit(&db, seq, 3, json!(joined.inverse_op)).unwrap();
    assert_eq!(db.sequence_list("p").unwrap().len(), 2);
    let undo_split = edit(&db, seq, undo_join.revision, json!(split.inverse_op)).unwrap();
    assert_eq!(undo_split.snapshot.as_ref().unwrap().slots.len(), 4);
    let redo_split = edit(&db, seq, undo_split.revision, json!(undo_split.inverse_op)).unwrap();
    let peer = db
        .sequence_list("p")
        .unwrap()
        .into_iter()
        .find(|s| s.id != *seq)
        .unwrap();
    edit(
        &db,
        &peer.id,
        peer.revision,
        json!({"type":"update_clip_range","nodeId":"c","inMs":300,"outMs":9000}),
    )
    .unwrap();
    assert!(
        edit(&db, seq, redo_split.revision, json!(redo_split.inverse_op))
            .unwrap_err()
            .to_string()
            .contains("REVISION_CONFLICT")
    );
    let conn = db.lock_conn().unwrap();
    assert_eq!(conn.query_row("SELECT group_concat(x) FROM (SELECT x FROM canvas_nodes WHERE kind='asset' ORDER BY id)",[],|r|r.get::<_,String>(0)).unwrap(),"0.0,350.0,700.0,990.0");
}
#[test]
fn undoing_a_card_hide_preserves_the_previous_sequence_undo() {
    let db = fixture();
    let seq = create(&db, json!(["a", "b"]));
    let id = &seq.sequence_id;
    let trim = edit(
        &db,
        id,
        1,
        json!({"type":"update_clip_range","nodeId":"a","inMs":200,"outMs":9000}),
    )
    .unwrap();
    db.remove_canvas_node("a").unwrap();
    db.restore_canvas_node("p", "a").unwrap();
    let restored = db.sequence_get("p", id).unwrap();
    let previous = edit(&db, id, restored.revision, json!(trim.inverse_op)).unwrap();
    assert_eq!(
        previous.snapshot.unwrap().slots[0]
            .clip
            .as_ref()
            .unwrap()
            .in_ms,
        0
    );
}

#[test]
fn loose_cards_keep_takes_and_reconnect_without_cloning() {
    let db = fixture();
    let seq = create(&db, json!(["a", "b"]));
    let id = &seq.sequence_id;
    let slots = seq.snapshot.unwrap().slots;
    let split = edit(
        &db,
        id,
        1,
        json!({"type":"disconnect_slots","leftSlotId":slots[0].id,"rightSlotId":slots[1].id}),
    )
    .unwrap();
    assert!(split.snapshot.is_none());
    assert!(db.sequence_list("p").unwrap().is_empty());
    let loose = db.sequence_list_with_loose("p", true).unwrap();
    assert!(loose.len() == 2 && loose.iter().all(|s| s.loose));
    let right = loose.iter().find(|s| s.id != *id).unwrap();
    let rejoined=edit(&db,id,split.revision,json!({"type":"join_sequences","otherSequenceId":right.id,"otherRevision":right.revision,"leftSlotId":slots[0].id,"rightSlotId":slots[1].id})).unwrap();
    let restored = rejoined.snapshot.unwrap();
    assert_eq!(restored.slots[0].takes, slots[0].takes);
    assert_eq!(restored.slots[1].takes, slots[1].takes);
}
#[test]
fn bridge_draft_and_derivative_are_atomic_replayable_and_explicit() {
    let db = fixture();
    let seq = create(&db, json!(["a", "b"]));
    let id = &seq.sequence_id;
    let slots = seq.snapshot.unwrap().slots;
    let draft = |id: &str, mode: &str, inputs: Value| json!({"id":id,"kind":"comfy-video","x":40,"y":50,"provider":"comfy-video","prompt":"从上一帧继续","action":"describe","skill":"image-edit","ratio":null,"trigger":false,"inputs":{},"outputs":{},"outputPorts":[],"comfyVideo":{"mode":mode,"seconds":5,"endpoint":"http://127.0.0.1:8000","ratio":"auto","resolution":0.8},"sequenceInputs":inputs});
    let ends = json!({"firstFrame":{"projectId":"p","sequenceId":id,"slotId":slots[0].id,"position":"last"},"lastFrame":{"projectId":"p","sequenceId":id,"slotId":slots[1].id,"position":"first"}});
    let request:MutateRequest=from_value(json!({"projectId":"p","sequenceId":id,"expectedRevision":1,"gestureId":"bridge-gesture","op":{"type":"create_bridge","leftSlotId":slots[0].id,"rightSlotId":slots[1].id,"card":draft("bridge","frames",ends)}})).unwrap();
    let bridge = db.sequence_mutate(&request).unwrap();
    assert_eq!(
        db.sequence_mutate(&request).unwrap().revision,
        bridge.revision
    );
    assert_eq!(bridge.snapshot.as_ref().unwrap().slots[1].state, "pending");
    let read = || {
        crate::core::local_chat_cards::workflow(&db.lock_conn().unwrap(), "p")
            .unwrap()
            .1
    };
    assert!(read()["run"].is_null());
    assert_eq!(read()["nodes"].as_array().unwrap().len(), 1);
    let undone = edit(&db, id, bridge.revision, json!(bridge.inverse_op)).unwrap();
    assert!(read()["nodes"].as_array().unwrap().is_empty());
    let target = json!({"referenceVideo":{"projectId":"p","sequenceId":id,"slotId":slots[0].id}});
    let derivative=edit(&db,id,undone.revision,json!({"type":"create_derivative","slotId":slots[0].id,"card":draft("effect","r2v",target)})).unwrap();
    assert_eq!(derivative.snapshot.unwrap().slots[0].takes.len(), 1);
    assert!(read()["run"].is_null());
    let mut flow = read();
    flow["run"] =
        json!({"id":"manual","steps":{"effect":{"status":"done","generatedAssetIds":["media"]}}});
    let mut conn = db.lock_conn().unwrap();
    let tx = conn.transaction().unwrap();
    sync_outputs_tx(&tx, "p", &flow).unwrap();
    sync_outputs_tx(&tx, "p", &flow).unwrap();
    tx.commit().unwrap();
    drop(conn);
    let result = db.sequence_get("p", id).unwrap();
    assert_eq!(result.slots[0].takes.len(), 2);
    assert_eq!(result.slots[0].active_take_id, slots[0].active_take_id);
    assert_eq!(result.slots.len(), 2);
}
#[test]
fn a_real_workflow_completion_binds_the_saved_card_output() {
    let db = fixture();
    let pending = json!({"schema_version":1,"nodes":[{"id":"video","kind":"comfy-video","outputs":{},"x":0,"y":0}],"run":null});
    db.lock_conn()
        .unwrap()
        .execute(
            "INSERT INTO canvas_workflows(project_id,revision,document_json)VALUES('p',1,?1)",
            [pending.to_string()],
        )
        .unwrap();
    let r=db.sequence_mutate(&from_value(json!({"projectId":"p","op":{"type":"create_sequence","slots":[{"slotKind":"generation","primaryNodeId":"video"}]}})).unwrap()).unwrap();
    let mut completed = pending;
    completed["run"] = json!({"id":"first","steps":{"video":{"status":"done"}}});
    completed["nodes"][0]["outputs"] = json!({"image":{"type":"image","assetIds":["media"]}});
    let mut conn = db.lock_conn().unwrap();
    let tx = conn.transaction().unwrap();
    tx.execute(
        "UPDATE canvas_workflows SET revision=2,document_json=?1 WHERE project_id='p'",
        [completed.to_string()],
    )
    .unwrap();
    sync_outputs_tx(&tx, "p", &completed).unwrap();
    tx.commit().unwrap();
    drop(conn);
    assert_eq!(
        db.sequence_get("p", &r.sequence_id).unwrap().slots[0]
            .asset_id
            .as_deref(),
        Some("media")
    );
}

#[test]
fn first_use_of_legacy_generated_video_requires_two_independent_matching_originals() {
    use std::{fs, time::UNIX_EPOCH};
    let dir = tempfile::tempdir().unwrap();
    let stored = dir.path().join("stored.mp4");
    let origin = dir.path().join("source.mp4");
    fs::write(&stored, b"original").unwrap();
    for mode in [
        "missing",
        "different",
        "hardlink",
        "frozen",
        "removed",
        "independent",
    ] {
        let db = fixture();
        if origin.exists() {
            fs::remove_file(&origin).unwrap();
        }
        match mode {
            "missing" => {}
            "different" => fs::write(&origin, b"replaced").unwrap(),
            "hardlink" => fs::hard_link(&stored, &origin).unwrap(),
            _ => fs::write(&origin, b"original").unwrap(),
        }
        // Existing frozen and undoable slots used the old (unproven) stamp.
        if mode == "frozen" || mode == "removed" {
            let prior = create(&db, json!(["a"]));
            if mode == "removed" {
                edit(
                    &db,
                    &prior.sequence_id,
                    prior.revision,
                    json!({"type":"delete_sequence"}),
                )
                .unwrap();
            }
        }
        db.lock_conn().unwrap().execute(
            "UPDATE assets SET source='comfy-h3',created_at=17,file_mtime=17,size=8,origin_path=?1,store_path=?2 WHERE id='media'",
            params![origin.to_string_lossy(),stored.to_string_lossy()]).unwrap();
        let request =
            from_value(json!({"projectId":"p","op":{"type":"create_sequence","nodeIds":["b"]}}))
                .unwrap();
        let result = db.sequence_mutate(&request);
        if mode == "independent" {
            let take = result.unwrap().snapshot.unwrap().slots[0].takes[0].clone();
            let stamp: Value = serde_json::from_str(&take.source_version).unwrap();
            let modified = fs::metadata(&stored)
                .unwrap()
                .modified()
                .unwrap()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs();
            assert_eq!(
                stamp,
                json!([
                    8,
                    modified,
                    crate::core::external_files::fingerprint(&stored).unwrap()
                ])
            );
        } else {
            assert!(
                result.unwrap_err().to_string().contains("重新选择来源"),
                "{mode}"
            );
            let total = db
                .lock_conn()
                .unwrap()
                .query_row(
                    "SELECT count(*) FROM creative_file_fingerprints WHERE asset_id='media'",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap();
            assert_eq!(total, 0, "{mode}");
        }
    }
}


#[path="voice_track_tests.rs"]
mod voice_track_tests;
