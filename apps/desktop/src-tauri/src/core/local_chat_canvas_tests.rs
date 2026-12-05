use super::*;
use crate::commands::canvas_workflow::validate;
use crate::core::local_chat::ChatSendInput;

fn setup_canvas_fixture() -> (Database, String, String, String) {
    let db = Database::open_in_memory().unwrap();
    db.migrate().unwrap();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO projects(id,name,workspace_path,workspace_key,created_at)
             VALUES('p','测试项目','blank:p','blank:p',1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO project_canvases(project_id,created_at,updated_at) VALUES('p',1,1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO creative_threads(id,project_id,title,origin,created_at,updated_at)
             VALUES('th-active','p','主线程','direct',1,1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO creative_threads(id,project_id,title,origin,archived_at,created_at,updated_at)
             VALUES('th-archived','p','归档线程','direct',10,1,1)",
            [],
        )
        .unwrap();
        for (id, name, ext, path) in [
            ("a-old-subj", "旧主角.png", "png", "/secret/path/old_subj.png"),
            ("a-new-subj", "新主角.png", "png", "/secret/path/new_subj.png"),
            ("a-style", "赛博风格.jpg", "jpg", "/secret/path/style.jpg"),
            ("a-attach", "附件角色.png", "png", "/secret/path/attach.png"),
            ("a-video", "参考视频.mp4", "mp4", "/secret/path/video.mp4"),
        ] {
            conn.execute(
                "INSERT INTO assets(id,name,ext,store_path,origin_path,thumb_path,width,height,duration,created_at)
                 VALUES(?1,?2,?3,?4,?4,?4,1024,1024,5.0,1)",
                params![id, name, ext, path],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO tags(id,name) VALUES('t1','主角'),('t2','IP形象')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO asset_tags(asset_id,tag_id) VALUES('a-old-subj','t1'),('a-old-subj','t2')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO analyses(id,asset_id,kind,payload,created_at)
             VALUES('an1','a-old-subj','caption','{\"text\":\"穿红色夹克的卡通狐狸\"}',1),
                   ('an2','a-old-subj','generation_meta','{\"prompt\":\"cartoon red fox in jacket\"}',2),
                   ('an3','a-old-subj','annotation','{\"text\":\"注意耳朵轮廓\"}',3)",
            [],
        )
        .unwrap();

        // Visible asset cards on canvas.
        for (nid, aid, x, y) in [
            ("card-old-subj", "a-old-subj", 100.0, 100.0),
            ("card-new-subj", "a-new-subj", 100.0, 700.0),
            ("card-style", "a-style", 100.0, 350.0),
            ("card-video", "a-video", 100.0, 520.0),
            ("card-unrelated", "a-video", 100.0, 920.0),
        ] {
            conn.execute(
                "INSERT INTO canvas_nodes(id,project_id,thread_id,kind,asset_id,role,payload_json,x,y,width,height,created_at,updated_at)
                 VALUES(?1,'p','th-active','asset',?2,'reference','{\"schema_version\":1,\"snapshot\":{\"name\":\"asset\"}}',?3,?4,200,200,1,1)",
                params![nid, aid, x, y],
            )
            .unwrap();
        }
        // Hidden asset card & archived thread card (must be filtered out).
        conn.execute(
            "INSERT INTO canvas_nodes(id,project_id,thread_id,kind,asset_id,role,payload_json,x,y,width,height,hidden_at,created_at,updated_at)
             VALUES('card-hidden','p','th-active','asset','a-old-subj','reference','{\"schema_version\":1,\"snapshot\":{\"name\":\"hidden\"}}',10,10,100,100,99,1,1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO canvas_nodes(id,project_id,thread_id,kind,asset_id,role,payload_json,x,y,width,height,created_at,updated_at)
             VALUES('card-archived','p','th-archived','asset','a-old-subj','reference','{\"schema_version\":1,\"snapshot\":{\"name\":\"archived\"}}',20,20,100,100,1,1)",
            [],
        )
        .unwrap();

        // Content card, Document card, and Section card.
        let content_payload = json!({
            "schema_version": 1,
            "note_type": "text",
            "text": "",
            "title": "分镜脚本",
            "cells": [[{"id":"c-0-0","text":"旧主角在雨夜霓虹街头奔跑","bold":false,"italic":false,"align":"left"}]],
            "column_widths": [1],
            "row_heights": [1]
        });
        conn.execute(
            "INSERT INTO canvas_nodes(id,project_id,thread_id,kind,payload_json,x,y,width,height,created_at,updated_at)
             VALUES('note-script','p','th-active','note',?1,420.0,100.0,320.0,180.0,1,1)",
            [content_payload.to_string()],
        )
        .unwrap();
        let output_payload = json!({
            "schema_version": 1,
            "note_type": "text",
            "text": "",
            "title": "生成记录",
            "cells": [[{"id":"out-0-0","text":"待写入","bold":false,"italic":false,"align":"left"}]],
            "column_widths": [1],
            "row_heights": [1]
        });
        conn.execute(
            "INSERT INTO canvas_nodes(id,project_id,thread_id,kind,payload_json,x,y,width,height,created_at,updated_at)
             VALUES('note-output','p','th-active','note',?1,1560.0,420.0,320.0,180.0,1,1)",
            [output_payload.to_string()],
        )
        .unwrap();
        let doc_payload = json!({
            "schema_version": 1,
            "note_type": "document",
            "text": "# 设定文档\n主角是一只狐狸。",
            "title": "世界观设定"
        });
        conn.execute(
            "INSERT INTO canvas_nodes(id,project_id,thread_id,kind,payload_json,x,y,width,height,created_at,updated_at)
             VALUES('note-doc','p','th-active','note',?1,420.0,420.0,320.0,220.0,1,1)",
            [doc_payload.to_string()],
        )
        .unwrap();
        let section_payload = json!({
            "schema_version": 1,
            "note_type": "section",
            "text": "主工作流",
            "title": "主工作流",
            "cells": [],
            "member_ids": ["card-old-subj", "note-script", "wf-gen1", "wf-gen2", "wf-h3"]
        });
        conn.execute(
            "INSERT INTO canvas_nodes(id,project_id,thread_id,kind,payload_json,x,y,width,height,created_at,updated_at)
             VALUES('sec-main','p','th-active','note',?1,60.0,40.0,1600.0,500.0,1,1)",
            [section_payload.to_string()],
        )
        .unwrap();
    }

    let started = db
        .begin_local_chat(&ChatSendInput {
            dsh_skill: None,
            codex_options: None,
            provider: None,
            project_id: "p".into(),
            conversation_id: None,
            agent_node_id: None,
            manual_card_run: false,
            request_id: "req-1".into(),
            text: "请帮我把旧主角替换成新主角".into(),
            reference_asset_ids: vec!["a-attach".into()],
            placement: None,
            card_defaults: None,
            sequence_grant: None,
            sequence_grant_account: None,
        })
        .unwrap();

    let (rev, mut doc) = workflow(&db.conn.lock().unwrap(), "p").unwrap();
    let agent_id = started.conversation.summary.node_id.clone();

    let extra_nodes = vec![
        json!({
            "id": "wf-trigger",
            "kind": "trigger",
            "x": 380.0,
            "y": 40.0,
            "action": "describe",
            "prompt": "",
            "provider": "codex",
            "trigger": false,
            "triggerMode": "manual",
            "triggerCount": 1,
            "triggerSchedule": { "id": "sch-1", "at": 9999999999999u64, "status": "armed" },
            "inputs": {},
            "outputs": {},
            "outputPorts": []
        }),
        json!({
            "id": "wf-gen1",
            "kind": "generation",
            "x": 800.0,
            "y": 100.0,
            "action": "describe",
            "skill": "image-edit",
            "prompt": "根据 @[ref-subj] 的角色形象和 @[ref-style] 的画风，结合 @[ref-script] 生成分镜首帧",
            "ratio": "16:9",
            "provider": "codex",
            "generation": { "media": "image", "ratio": "16:9" },
            "inputs": {
                "signal": [{ "nodeId": "wf-trigger", "portId": "signal" }],
                "image": [
                    { "assetId": "a-old-subj", "assetNodeId": "card-old-subj", "slot": 1, "autoConnect": "ac-1" },
                    { "assetId": "a-style", "assetNodeId": "card-style", "slot": 2 }
                ],
                "text": [
                    { "canvasNodeId": "note-script", "cellId": "c-0-0", "slot": 1 }
                ]
            },
            "promptReferences": [
                {
                    "id": "ref-subj",
                    "type": "image",
                    "slot": 1,
                    "assetId": "a-old-subj",
                    "label": "旧主角",
                    "input": { "assetId": "a-old-subj", "assetNodeId": "card-old-subj", "slot": 1, "autoConnect": "ac-1" }
                },
                {
                    "id": "ref-style",
                    "type": "image",
                    "slot": 2,
                    "assetId": "a-style",
                    "label": "画风",
                    "input": { "assetId": "a-style", "assetNodeId": "card-style", "slot": 2 }
                },
                {
                    "id": "ref-script",
                    "type": "text",
                    "slot": 1,
                    "label": "分镜脚本",
                    "input": { "canvasNodeId": "note-script", "cellId": "c-0-0", "slot": 1 }
                }
            ],
            "outputs": { "image": { "type": "image", "assetIds": ["a-old-subj"] } },
            "outputPorts": [{ "id": "image", "label": "图片", "type": "image" }],
            "sessionNodeIds": ["old-sess-1"],
            "activeSessionNodeId": "old-sess-1",
            "trigger": false
        }),
        json!({
            "id": "wf-gen2",
            "kind": "generation",
            "x": 1180.0,
            "y": 100.0,
            "action": "describe",
            "skill": "image-edit",
            "prompt": "延续 @[ref-prev] 的画面中旧主角动作继续特写",
            "ratio": "16:9",
            "provider": "jimeng",
            "generation": { "media": "image", "ratio": "16:9" },
            "inputs": {
                "image": [
                    { "nodeId": "wf-gen1", "portId": "image", "slot": 1 }
                ]
            },
            "promptReferences": [
                {
                    "id": "ref-prev",
                    "type": "image",
                    "slot": 1,
                    "label": "上游生图",
                    "input": { "nodeId": "wf-gen1", "portId": "image", "slot": 1 }
                }
            ],
            "outputs": {},
            "outputPorts": [],
            "trigger": false
        }),
        json!({
            "id": "wf-h3",
            "kind": "comfy-video",
            "x": 1560.0,
            "y": 100.0,
            "action": "describe",
            "prompt": "旧主角缓缓回头微笑",
            "provider": "comfy-video",
            "comfyVideo": { "mode": "frames", "endpoint": "http://127.0.0.1:8000", "seconds": 8, "ratio": "16:9", "resolution": 0.8 },
            "h3Prompt": { "optimized": "stale" },
            "inputs": {
                "first-frame": [{ "nodeId": "wf-gen2", "portId": "image" }]
            },
            "outputs": {},
            "outputPorts": [],
            "trigger": false
        }),
        json!({
            "id": "wf-text-bridge",
            "kind": "text",
            "x": 1560.0,
            "y": 420.0,
            "action": "describe",
            "prompt": "",
            "provider": "codex",
            "textTarget": { "nodeId": "note-output", "cellId": "out-0-0" },
            "inputs": {
                "text": [{ "nodeId": "wf-gen2", "portId": "text" }]
            },
            "outputs": {},
            "outputPorts": [],
            "trigger": false
        }),
        json!({
            "id": "wf-unrelated",
            "kind": "generation",
            "x": 200.0,
            "y": 920.0,
            "action": "describe",
            "prompt": "画布上的另一个无关工作流",
            "provider": "jimeng",
            "inputs": {},
            "outputs": {},
            "outputPorts": [],
            "trigger": false
        }),
    ];
    doc["nodes"].as_array_mut().unwrap().extend(extra_nodes);
    if let Some(agent_node) = doc["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["id"] == agent_id)
    {
        agent_node["recipeCardIds"] = json!(["note-script", "note-output", "wf-gen1", "wf-gen2", "wf-h3"]);
        agent_node["inputs"] = json!({
            "image": [{ "assetId": "a-new-subj", "assetNodeId": "card-new-subj" }]
        });
    }
    doc["cardNames"] = json!({
        "wf-trigger": "手动启动",
        "wf-gen1": "角色首帧生图",
        "wf-gen2": "特写二段生图",
        "wf-h3": "角色动效视频",
        "wf-unrelated": "无关工作流",
        "note-script": "分镜脚本",
        "sec-main": "主工作流"
    });
    save_workflow(&db.conn.lock().unwrap(), "p", rev, &doc).unwrap();

    (
        db,
        started.conversation.summary.id,
        started.turn_id,
        agent_id,
    )
}

#[test]
fn read_canvas_cards_is_scoped_to_imported_recipe_upstream_and_agent_inputs_without_paths() {
    let (db, chat, turn, _) = setup_canvas_fixture();
    let conn = db.conn.lock().unwrap();

    // Omitting cardIds reads recipe cards + direct upstream references + Agent inputs.
    let (scoped, imgs) = read_cards(&conn, &chat, &turn, &json!({ "includeImages": true }), true).unwrap();
    assert_eq!(scoped["success"], true);
    assert_eq!(scoped["importedCount"], 5);
    assert!(!scoped.to_string().contains("/secret/path/"), "must never leak local paths");

    let cards = scoped["cards"].as_array().unwrap();
    let by_id: HashMap<&str, &Value> = cards
        .iter()
        .filter_map(|c| c["cardId"].as_str().map(|id| (id, c)))
        .collect();

    for recipe_id in ["note-script", "note-output", "wf-gen1", "wf-gen2", "wf-h3"] {
        assert_eq!(by_id[recipe_id]["scopeRole"], "recipe", "{recipe_id}");
        assert_eq!(by_id[recipe_id]["clonable"], true, "{recipe_id}");
    }
    // Directly connected upstream references are auto-included as read-only context.
    for upstream_id in ["card-old-subj", "card-style", "wf-trigger"] {
        assert_eq!(by_id[upstream_id]["scopeRole"], "upstreamReference", "{upstream_id}");
        assert_eq!(by_id[upstream_id]["clonable"], false, "{upstream_id}");
    }
    // Direct Agent input card is included as non-clonable replacement target.
    assert_eq!(by_id["card-new-subj"]["scopeRole"], "agentInput");
    assert_eq!(by_id["card-new-subj"]["clonable"], false);

    // Unrelated, hidden, archived, and companion text bridge nodes are strictly excluded.
    for excluded in ["wf-unrelated", "note-doc", "card-unrelated", "card-hidden", "card-archived", "wf-text-bridge", "sec-main"] {
        assert!(!by_id.contains_key(excluded), "{excluded} must not be visible");
    }

    // Image previews include upstream & Agent-wired image cards (capped at MAX_READ_IMAGES).
    let img_ids: HashSet<&str> = imgs.iter().map(|(cid, _)| cid.as_str()).collect();
    assert!(img_ids.contains("card-old-subj"));
    assert!(img_ids.contains("card-style"));
    assert!(img_ids.contains("card-new-subj"));

    // Detailed fields on read cards remain intact.
    assert!(by_id["wf-gen1"]["readablePrompt"]
        .as_str()
        .unwrap()
        .contains("@[ref-subj | 旧主角 -> card-old-subj (旧主角.png)]"));
    assert!(by_id["wf-h3"]["settings"]["comfyVideo"].get("endpoint").is_none());
    assert_eq!(by_id["note-output"]["connections"][0]["fromCardId"], "wf-gen2");
    assert_eq!(by_id["card-old-subj"]["tags"], json!(["IP形象", "主角"]));
    assert_eq!(by_id["card-old-subj"]["caption"], "穿红色夹克的卡通狐狸");
    assert_eq!(by_id["card-old-subj"]["generationPrompt"], "cartoon red fox in jacket");
    assert_eq!(by_id["card-old-subj"]["annotation"], "注意耳朵轮廓");
    assert_eq!(by_id["card-old-subj"]["visualPreviewAttached"], true);

    // Explicit cardIds within scope works, including DSH text-only mode.
    let (read_dsh, dsh_imgs) = read_cards(
        &conn,
        &chat,
        &turn,
        &json!({"cardIds": ["card-old-subj"], "includeImages": true}),
        false,
    )
    .unwrap();
    assert!(dsh_imgs.is_empty());
    assert_eq!(read_dsh["cards"][0]["visualPreviewAttached"], false);

    // Requesting unrelated, hidden, or nonexistent cards is rejected by scope enforcement.
    for blocked in ["wf-unrelated", "note-doc", "card-unrelated", "card-hidden", "missing-id"] {
        assert!(
            read_cards(&conn, &chat, &turn, &json!({"cardIds": [blocked]}), true).is_err(),
            "{blocked} should be rejected"
        );
    }

    // Agent card without imported recipe cards reports importedCount = 0.
    let (rev2, mut doc2) = workflow(&conn, "p").unwrap();
    for n in doc2["nodes"].as_array_mut().unwrap() {
        if n["kind"] == "agent" {
            if let Some(obj) = n.as_object_mut() {
                obj.remove("recipeCardIds");
                obj["inputs"] = json!({});
            }
        }
    }
    save_workflow(&conn, "p", rev2, &doc2).unwrap();
    let (empty_read, empty_imgs) = read_cards(&conn, &chat, &turn, &json!({}), true).unwrap();
    assert_eq!(empty_read["importedCount"], 0);
    assert_eq!(empty_read["cards"], json!([]));
    assert!(empty_imgs.is_empty());
}

#[test]
fn clone_canvas_cards_adapts_workflow_preserves_originals_validates_replays_and_undoes() {
    let (db, chat, turn, _) = setup_canvas_fixture();
    let before_doc = workflow(&db.conn.lock().unwrap(), "p").unwrap().1;

    // Cloning upstream-only or unrelated cards, or replacing with out-of-scope targets, must be rejected.
    for bad in [
        json!({ "sourceCardIds": ["card-old-subj"] }),
        json!({ "sourceCardIds": ["wf-trigger"] }),
        json!({ "sourceCardIds": ["wf-unrelated"] }),
        json!({
            "sourceCardIds": ["wf-gen1"],
            "replaceInputs": [{ "fromCardId": "card-old-subj", "toCardId": "card-unrelated" }]
        }),
        json!({
            "sourceCardIds": ["wf-gen1"],
            "overrides": [{ "sourceCardId": "wf-gen1", "prompt": "使用 @[missing-ref] 生成" }]
        }),
    ] {
        assert!(clone_cards_for_account(&db, &chat, &turn, "call-bad", &bad, "u1").is_err(), "bad args {bad} must fail");
    }
    assert_eq!(workflow(&db.conn.lock().unwrap(), "p").unwrap().1, before_doc);

    // Clone the entire workflow, replacing old subject with new subject, rewriting prompts & script.
    let args = json!({
        "sourceCardIds": ["note-script", "note-output", "wf-gen1", "wf-gen2", "wf-h3"],
        "replaceInputs": [
            { "fromCardId": "card-old-subj", "toCardId": "card-new-subj" }
        ],
        "overrides": [
            {
                "sourceCardId": "note-script",
                "title": "新分镜脚本",
                "text": "新主角在雨夜霓虹街头奔跑"
            },
            {
                "sourceCardId": "wf-gen1",
                "title": "新主角首帧生图",
                "prompt": "根据 @[ref-subj] 的新角色形象和 @[ref-style] 的画风，结合 @[ref-script] 生成分镜首帧"
            },
            {
                "sourceCardId": "wf-gen2",
                "prompt": "延续 @[ref-prev] 的画面中新主角动作继续特写"
            },
            {
                "sourceCardId": "wf-h3",
                "prompt": "新主角缓缓回头微笑"
            }
        ],
        "sectionTitle": "新主角工作流",
        "runCard": "wf-h3"
    });

    let action = clone_cards_for_account(&db, &chat, &turn, "call-1", &args, "u1").unwrap();
    assert!(action.fresh);
    assert_eq!(action.run_status.as_deref(), Some("requested"));
    assert_eq!(action.cards.len(), 6); // 5 source cards + 1 section

    // Idempotent replay on same call_id & args, conflict on changed args.
    let replayed = clone_cards_for_account(&db, &chat, &turn, "call-1", &args, "u1").unwrap();
    assert!(!replayed.fresh);
    assert_eq!(replayed.id, action.id);
    assert!(clone_cards_for_account(&db, &chat, &turn, "call-1", &json!({"sourceCardIds":["wf-gen1"]}), "u1").is_err());

    let after_doc = workflow(&db.conn.lock().unwrap(), "p").unwrap().1;
    validate(&after_doc).expect("cloned workflow document must pass strict validation");

    let nodes = after_doc["nodes"].as_array().unwrap();
    // Original nodes are completely untouched.
    for orig in before_doc["nodes"].as_array().unwrap() {
        assert!(nodes.contains(orig), "original node {} was altered", orig["id"]);
    }

    let cloned_script_id = &action.cards.iter().find(|c| c.alias == "note-script").unwrap().id;
    let cloned_output_id = &action.cards.iter().find(|c| c.alias == "note-output").unwrap().id;
    let cloned_gen1_id = &action.cards.iter().find(|c| c.alias == "wf-gen1").unwrap().id;
    let cloned_gen2_id = &action.cards.iter().find(|c| c.alias == "wf-gen2").unwrap().id;
    let cloned_h3_id = &action.cards.iter().find(|c| c.alias == "wf-h3").unwrap().id;

    let c_gen1 = nodes.iter().find(|n| n["id"] == *cloned_gen1_id).unwrap();
    let c_gen2 = nodes.iter().find(|n| n["id"] == *cloned_gen2_id).unwrap();
    let c_h3 = nodes.iter().find(|n| n["id"] == *cloned_h3_id).unwrap();

    // Transient state & external signal wires must be stripped.
    assert!(c_gen1["inputs"].get("signal").is_none());
    assert_eq!(c_gen1["outputs"], json!({}));
    assert_eq!(c_gen1["sessionNodeIds"], json!([]));
    assert!(c_h3.get("h3Prompt").is_none());

    // Subject input was replaced, style input preserved, script input remapped to cloned script!
    let gen1_images = c_gen1["inputs"]["image"].as_array().unwrap();
    assert_eq!(gen1_images[0]["assetId"], "a-new-subj");
    assert_eq!(gen1_images[0]["assetNodeId"], "card-new-subj");
    assert_eq!(gen1_images[1]["assetId"], "a-style");
    assert_eq!(gen1_images[1]["assetNodeId"], "card-style");
    assert_eq!(c_gen1["inputs"]["text"][0]["canvasNodeId"], *cloned_script_id);

    // Internal promptReferences remapped with fresh clone-ref-* IDs and updated prompt tokens!
    let gen1_refs = c_gen1["promptReferences"].as_array().unwrap();
    assert_eq!(gen1_refs.len(), 3);
    for r in gen1_refs {
        let new_rid = r["id"].as_str().unwrap();
        assert!(new_rid.starts_with("clone-ref-"));
        assert!(c_gen1["prompt"].as_str().unwrap().contains(&format!("@[{new_rid}]")));
    }
    assert_eq!(gen1_refs[0]["assetId"], "a-new-subj");
    assert_eq!(gen1_refs[2]["input"]["canvasNodeId"], *cloned_script_id);

    // Downstream internal wires remapped: gen1' -> gen2' -> h3'.
    assert_eq!(c_gen2["inputs"]["image"][0]["nodeId"], *cloned_gen1_id);
    assert_eq!(c_h3["inputs"]["first-frame"][0]["nodeId"], *cloned_gen2_id);

    // Relative geometry preserved (dx, dy identical across cloned nodes).
    let orig_gen1 = before_doc["nodes"].as_array().unwrap().iter().find(|n| n["id"] == "wf-gen1").unwrap();
    let orig_gen2 = before_doc["nodes"].as_array().unwrap().iter().find(|n| n["id"] == "wf-gen2").unwrap();
    assert!(
        ((c_gen2["x"].as_f64().unwrap() - c_gen1["x"].as_f64().unwrap())
            - (orig_gen2["x"].as_f64().unwrap() - orig_gen1["x"].as_f64().unwrap()))
        .abs()
            < 1e-6
    );

    // Companion text bridge was auto-cloned and remapped to cloned_output_id + cloned_gen2_id.
    let cloned_bridge = nodes
        .iter()
        .find(|n| n["kind"] == "text" && n["textTarget"]["nodeId"] == *cloned_output_id)
        .expect("companion text writer should be cloned");
    assert_eq!(cloned_bridge["inputs"]["text"][0]["nodeId"], *cloned_gen2_id);

    // One-click undo removes all cloned nodes, notes, section, and cardNames while leaving originals intact.
    db.undo_local_chat_cards(&chat, &action.id).unwrap();
    assert_eq!(workflow(&db.conn.lock().unwrap(), "p").unwrap().1, before_doc);
}

#[test]
fn clone_canvas_cards_supports_attachment_alias_replacement_and_add_inputs() {
    let (db, chat, turn, _) = setup_canvas_fixture();
    let args = json!({
        "sourceCardIds": ["wf-gen1", "wf-h3"],
        "replaceInputs": [
            { "fromCardId": "card-old-subj", "toAttachmentAlias": "image1" }
        ],
        "overrides": [
            {
                "sourceCardId": "wf-h3",
                "addInputs": [
                    { "port": "last-frame", "attachmentAlias": "image1" }
                ]
            }
        ]
    });
    let action = clone_cards_for_account(&db, &chat, &turn, "call-attach", &args, "u1").unwrap();
    let doc = workflow(&db.conn.lock().unwrap(), "p").unwrap().1;
    validate(&doc).unwrap();
    let nodes = doc["nodes"].as_array().unwrap();
    let c_gen1 = nodes.iter().find(|n| n["id"] == action.cards[0].id).unwrap();
    let c_h3 = nodes.iter().find(|n| n["id"] == action.cards[1].id).unwrap();
    assert_eq!(c_gen1["inputs"]["image"][0]["assetId"], "a-attach");
    assert!(c_gen1["inputs"]["image"][0].get("assetNodeId").is_none());
    assert_eq!(c_h3["inputs"]["last-frame"][0]["assetId"], "a-attach");
}
