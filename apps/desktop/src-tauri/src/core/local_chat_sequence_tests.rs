use super::*;
use crate::core::local_chat::ChatSendInput;
use std::fs;

#[test]
fn local_chat_sequence_search_assembly_edit_replay_and_undo() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_memory().unwrap();
    db.migrate().unwrap();
    db.conn.lock().unwrap().execute("INSERT INTO projects(id,name,workspace_path,workspace_key,created_at) VALUES('p','项目','blank:p','blank:p',1)",[]).unwrap();
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO project_canvases(project_id,created_at,updated_at) VALUES('p',1,1)",
            [],
        )
        .unwrap();
    for i in 0..11 {
        let asset = format!("fixture-{i:02}");
        let path = dir.path().join(format!("{asset}.mp4"));
        fs::write(&path, format!("local fixture {i}")).unwrap();
        db.conn.lock().unwrap().execute("INSERT INTO assets(id,name,ext,store_path,duration,width,height) VALUES(?1,'片段','mp4',?2,8,1280,720)",
            params![asset,path.to_str().unwrap()]).unwrap();
        if i < 10 {
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO project_assets(project_id,asset_id,created_at) VALUES('p',?1,1)",
                    [&asset],
                )
                .unwrap();
        }
        let (_, hash, stamp) =
            video_asset_revision::snapshot_source(&db, &asset, SourceUsage::VideoAnalysis).unwrap();
        let registration = video_asset_revision::registration(&db, &asset).unwrap();
        let version = video_analysis::jobs::source_version(&path).unwrap();
        let header = json!({"current":true,"sourceHash":hash,"version":version,"stamp":stamp,"registration":registration,
            "durationMs":8000,"revision":1,"threshold":0.35,"layout":{"cuts":[{"at":5000,"kind":"manual"}],"selected":["0-5000"],"suppressed":[]}});
        {
            let conn = db.conn.lock().unwrap();
            let plan = format!("s-{asset}");
            conn.execute("INSERT INTO analyses(id,asset_id,kind,payload,created_at) VALUES(?1,?2,'video_shots',?3,1)",
                params![plan,asset,header.to_string()]).unwrap();
            conn.execute("INSERT INTO video_shot_results(plan_id,interval_id,texts,visible) VALUES(?1,'0-5000',?2,1),(?1,'5000-8000',?3,0)",
                params![plan,json!(["绿茶镜头","茶席","窗边"]).to_string(),json!(["保密描述","",""]).to_string()]).unwrap();
            if i == 0 {
                let facts = json!({
                    "shot_size": "中景", "camera_motion": "推", "subjects": ["茶杯","礼盒"],
                    "season_holiday": ["冬季","圣诞"], "usability": 4, "quality_issues": ["水印","过暗"],
                    "scene": "橱窗", "actions": ["整理"], "lighting": "NEON", "mood": ["温馨"],
                    "colors": ["绯红"], "on_screen_text": ["窗花"], "product_visible": false, "people_count": 2
                });
                let long_texts = json!(["绿茶镜头", "茶席", "窗边".repeat(120)]);
                conn.execute(
                    "UPDATE video_shot_results SET facts=?2,texts=?3 WHERE plan_id=?1 AND visible=1",
                    params![plan, facts.to_string(), long_texts.to_string()],
                ).unwrap();
                conn.execute(
                    "UPDATE video_shot_results SET facts=?2 WHERE plan_id=?1 AND visible=0",
                    params![plan, json!({"scene":"隐蔽场景"}).to_string()],
                )
                .unwrap();
            }
        }
        let mut record = json!(registration);
        record.as_object_mut().unwrap().extend(
            json!({"sourceHash":hash,"stamp":stamp,"current":true,"status":"completed",
            "text":"热茶","utterances":[{"startMs":1000,"endMs":4000,"text":"来杯热茶"}]})
            .as_object()
            .unwrap()
            .clone(),
        );
        db.conn.lock().unwrap().execute("INSERT INTO analyses(id,asset_id,kind,payload,created_at) VALUES(?1,?2,'video_transcript',?3,1)",
            params![format!("t-{asset}"),asset,record.to_string()]).unwrap();
    }
    let input:ChatSendInput=serde_json::from_value(json!({"projectId":"p","text":"用热茶素材做一条序列","referenceAssetIds":[],"requestId":"one",
        "sequenceGrant":{"library":{"scope":"project"},"allowWrite":true}})).unwrap();
    let chat = db.begin_local_chat(&input).unwrap();
    let id = &chat.conversation.summary.id;
    let turn = &chat.turn_id;
    let shots = dispatch(
        &db,
        id,
        turn,
        "shots",
        "search_library_video_segments",
        &json!({"queries":["绿茶镜头"]}),
        false,
    )
    .unwrap();
    assert_eq!(shots["hits"].as_array().unwrap().len(), 10);
    assert_eq!(shots["hits"][2]["segments"][0]["source"], "shot");
    assert_eq!(shots["hits"][2]["segments"][0]["outMs"], 5000);
    assert_eq!(
        shots["hits"][2]["segments"][0]["summary"],
        "绿茶镜头 茶席 窗边"
    );
    for keyword in ["圣诞", "neon", "窗花", "product_visible", "people_count"] {
        let facts = dispatch(
            &db,
            id,
            turn,
            keyword,
            "search_library_video_segments",
            &json!({"queries":[keyword,"不存在的词"]}),
            false,
        )
        .unwrap();
        assert_eq!(facts["hits"].as_array().unwrap().len(), 1);
        let segment = &facts["hits"][0]["segments"][0];
        assert_eq!(segment["source"], "shot");
        assert_eq!(segment["outMs"], 5000);
        let summary = segment["summary"].as_str().unwrap();
        assert!(summary
            .starts_with("中景·推·茶杯/礼盒·冬季/圣诞·可用4·问题:水印/过暗 | 绿茶镜头 茶席 窗边"));
        assert_eq!(summary.chars().count(), 200);
    }
    assert_eq!(
        dispatch(
            &db,
            id,
            turn,
            "hidden",
            "search_library_video_segments",
            &json!({"queries":["保密描述","隐蔽场景"]}),
            false
        )
        .unwrap()["hits"],
        json!([])
    );
    let query = json!({"queries":["热茶"]});
    let reply = dispatch(
        &db,
        id,
        turn,
        "search",
        "search_library_video_segments",
        &query,
        false,
    )
    .unwrap();
    assert_eq!(reply["hits"].as_array().unwrap().len(), 10);
    assert_eq!(
        dispatch(
            &db,
            id,
            turn,
            "search",
            "search_library_video_segments",
            &query,
            true
        )
        .unwrap(),
        reply
    );
    assert!(!reply.to_string().contains("fixture-"));
    assert!(dispatch(
        &db,
        id,
        turn,
        "new-read",
        "search_library_video_segments",
        &query,
        true
    )
    .is_err());
    let candidate = &reply["hits"][2]["segments"][0]["candidate"];
    let clip =
        json!({"kind":"clip","candidate":candidate,"inMs":900,"outMs":3900,"beatLabel":"热茶"});
    let args = json!({"title":"茶席","clips":[clip,clip,clip,{"kind":"generation","beatLabel":"收尾","prompt":"一杯茶","plannedDurationMs":5000,"referencePrevSlot":true}]});
    let created = dispatch(
        &db,
        id,
        turn,
        "new",
        "assemble_video_sequence",
        &args,
        false,
    )
    .unwrap();
    assert_eq!(created["slots"].as_array().unwrap().len(), 4);
    assert_eq!(
        dispatch(&db, id, turn, "new", "assemble_video_sequence", &args, true).unwrap(),
        created
    );
    assert!(dispatch(
        &db,
        id,
        turn,
        "new",
        "get_canvas_sequence",
        &json!({}),
        false
    )
    .is_err());
    let third = &created["slots"][2]["slotId"];
    let bound:String=db.conn.lock().unwrap().query_row("SELECT json_extract(n.value,'$.sequenceReference.slotId') FROM canvas_workflows w,json_each(w.document_json,'$.nodes') n WHERE json_type(n.value,'$.sequenceReference')='object'",[],|row|row.get(0)).unwrap();
    assert_eq!(Some(bound.as_str()), third.as_str());
    assert!(dispatch(&db,id,turn,"forged","assemble_video_sequence",&json!({"title":"越权","clips":[{"kind":"clip","candidate":"forged","inMs":900,"outMs":3900,"beatLabel":"A"}]}),false).is_err());
    let edit = json!({"sequenceId":created["sequenceId"],"expectedRevision":created["revision"],"slotId":third,"action":"trim","inMs":1200,"outMs":3200});
    let edited = dispatch(&db, id, turn, "edit", "edit_canvas_sequence", &edit, false).unwrap();
    assert_eq!(edited["slots"][2]["inMs"], 1200);
    assert_eq!(edited["slots"][0], created["slots"][0]);
    assert!(dispatch(&db, id, turn, "stale", "edit_canvas_sequence", &edit, false).is_err());
    let actions = db.get_local_chat(id).unwrap().unwrap().actions;
    let action = actions.iter().find(|x| x.call_id == "edit").unwrap();
    db.undo_local_chat_cards(id, &action.id).unwrap();
    let view = dispatch(
        &db,
        id,
        turn,
        "get",
        "get_canvas_sequence",
        &json!({"sequenceId":created["sequenceId"]}),
        false,
    )
    .unwrap();
    assert_eq!(view["slots"][2], created["slots"][2]);
    let mut piece = clip.clone();
    let take = json!({"candidate":candidate,"inMs":900,"outMs":3900});
    piece["altTakes"] = json!([take, take, take]);
    let bulk = dispatch(
        &db,
        id,
        turn,
        "bulk",
        "assemble_video_sequence",
        &json!({"title":"30 段带备选","clips":vec![piece;30]}),
        false,
    )
    .unwrap();
    assert_eq!(bulk["slots"].as_array().unwrap().len(), 30);
    assert!(bulk["slots"]
        .as_array()
        .unwrap()
        .iter()
        .all(|slot| slot["takes"].as_array().unwrap().len() == 3));
    let state = db.get_local_chat(id).unwrap().unwrap();
    let batch = state.actions.iter().find(|x| x.call_id == "bulk").unwrap();
    assert_eq!(batch.cards.len(), 121);
    db.undo_local_chat_cards(id, &batch.id).unwrap();
    assert!(dispatch(
        &db,
        id,
        turn,
        "gone",
        "get_canvas_sequence",
        &json!({"sequenceId":bulk["sequenceId"]}),
        false
    )
    .is_err());
    assert_eq!(
        dispatch(
            &db,
            id,
            turn,
            "selected",
            "get_canvas_sequence",
            &json!({}),
            false
        )
        .unwrap()["sequenceId"],
        created["sequenceId"]
    );
    {
        use crate::core::local_chat::video_segment_search::SequenceScope;
        let conn = db.conn.lock().unwrap();
        conn.execute_batch("INSERT INTO connected_roots(id,path) VALUES('root','folder');
          INSERT INTO connected_folders(id,root_id,parent_id,path,name) VALUES('parent','root',NULL,'folder','根'),('child','root','parent','folder/child','子');
          INSERT INTO connected_entries(id,folder_id,asset_id,path,name,is_reference) VALUES('entry','child','fixture-10','folder/child/file','file',0);").unwrap();
        let folder = SequenceScope::Folder {
            folder_id: "parent".into(),
        };
        assert!(folder.includes(&conn, "p", "fixture-10").unwrap());
        assert!(!folder.includes(&conn, "p", "fixture-01").unwrap());
        assert!(SequenceScope::All
            .includes(&conn, "p", "fixture-10")
            .unwrap());
        assert!(!SequenceScope::Project
            .includes(&conn, "p", "fixture-10")
            .unwrap());
        conn.execute(
            "UPDATE connected_folders SET available=0 WHERE id='child'",
            [],
        )
        .unwrap();
        assert!(!folder.includes(&conn, "p", "fixture-10").unwrap());
    }
    let modified = dir.path().join("fixture-02.mp4");
    fs::write(modified, b"replacement cut changed").unwrap();
    assert!(dispatch(
        &db,
        id,
        turn,
        "again",
        "assemble_video_sequence",
        &args,
        false
    )
    .is_err());
    let forbidden = json!({"queries":["热茶"],"scope":"all"});
    assert!(dispatch(
        &db,
        id,
        turn,
        "escape",
        "search_library_video_segments",
        &forbidden,
        false
    )
    .is_err());
}
