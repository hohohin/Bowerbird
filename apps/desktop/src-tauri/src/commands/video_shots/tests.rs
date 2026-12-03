use super::*;
use crate::core::external_files::fingerprint;

#[tokio::test]
#[ignore = "requires local FFmpeg; creates synthetic video in a temporary library"]
async fn local_scene_and_frame_smoke() {
    use crate::media::tools::{self, Tool};
    let (tmp, db, path, _) = fixture();
    let ffmpeg = tools::resolve(Tool::Ffmpeg).unwrap();
    let output = tools::command(ffmpeg)
        .args([
            "-y",
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=black:s=80x64:r=25:d=1",
            "-f",
            "lavfi",
            "-i",
            "color=white:s=80x64:r=25:d=1",
            "-filter_complex",
            "concat=n=2:v=1:a=0",
        ])
        .args(crate::media::encode::test_h264_args(ffmpeg))
        .arg(&path)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let plan = get(&db, "v").unwrap();
    assert_eq!(plan.duration_ms, 2000);
    let (_, h) = matching(&db.conn.lock().unwrap(), "v", &path, &plan.source_hash).unwrap();
    let cuts = media::detect(&path, &h, 0.3, None).await.unwrap();
    assert_eq!(
        cuts,
        vec![Cut {
            at: 1000,
            kind: Kind::Scene
        }]
    );
    assert_eq!(media::detect(&path, &h, 0.3, media::background_cancellation(true)).await.unwrap(), cuts);
    let frame = media::frame(&path, tmp.path(), 1000, &h.version)
        .await
        .unwrap();
    let image = image::open(&frame).unwrap().into_rgb8();
    assert!(image.get_pixel(0, 0)[0] > 225);
    let paths = LibraryPaths::init(tmp.path().join("shots")).unwrap();
    let keep = || {
        crate::core::ingest::ingest_video_shot_frame(&paths, &db, &frame)
            .unwrap()
            .id
    };
    let id = keep();
    assert_eq!(id, keep());
    let queued: i64 = db
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT count(*) FROM local_auto_classification_pending WHERE asset_id=?1",
            [id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(queued, 0);
}

pub(in crate::commands) fn fixture() -> (tempfile::TempDir, Database, PathBuf, String) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("video.mp4");
    std::fs::write(&path, b"source-fixture").unwrap();
    let db = Database::open(&dir.path().join("library.db")).unwrap();
    db.migrate().unwrap();
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO assets(id,name,ext,store_path,created_at) VALUES ('v','video','mp4',?1,0)",
            [path.to_str().unwrap()],
        )
        .unwrap();
    let hash = fingerprint(&path).unwrap();
    let h = Header {
        current: true,
        source_hash: hash.clone(),
        version: source_version(&path).unwrap(),
        stamp: FileStamp::read(&path).unwrap(),
        registration: registration(&db, "v").unwrap(),
        duration_ms: 30_000,
        revision: 1,
        threshold: 0.35,
        hard_cuts_detected: false,
        layout: Layout {
            cuts: vec![Cut {
                at: 15000,
                kind: Kind::Scene,
            }],
            selected: vec!["0-15000".into()],
            ..Default::default()
        },
        undo: None,
    };
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO analyses(id,asset_id,kind,payload) VALUES ('plan','v','video_shots',?1)",
            [serde_json::to_string(&h).unwrap()],
        )
        .unwrap();
    (dir, db, path, hash)
}
fn texts(label: &str) -> Texts {
    [label.into(), "首帧".into(), "运镜".into()]
}

#[test]
fn peek_unanalysed_video_leaves_analyses_empty() {
    let (_dir, db, _, _) = fixture();
    db.conn.lock().unwrap().execute("DELETE FROM analyses", []).unwrap();
    assert!(peek(&db, "v").unwrap().is_none());
    let count: i64 = db.conn.lock().unwrap()
        .query_row("SELECT COUNT(*) FROM analyses", [], |row| row.get(0)).unwrap();
    assert_eq!(count, 0);
}

#[test]
fn peek_reads_results_and_facts_only_for_current_original() {
    let (_dir, db, path, hash) = fixture();
    let facts = serde_json::json!({"shot_size": "中景"});
    let shot = "0-15000";
    apply_result_with_facts(&db, "v", &hash, shot, "task", texts("画面"), None, Some(facts.clone())).unwrap();
    let plan = peek(&db, "v").unwrap().unwrap();
    assert_eq!(plan.results[shot], texts("画面"));
    assert_eq!(plan.facts[shot], facts);
    std::fs::write(&path, b"changed").unwrap();
    assert!(peek(&db, "v").unwrap().is_none());
    std::fs::remove_file(path).unwrap();
    assert!(peek(&db, "v").unwrap().is_none());
}

#[tokio::test]
async fn detect_cancel_interrupts_only_existing_background_windows() {
    let mut background = media::background_cancellation(true);
    let mut foreground = media::background_cancellation(false);
    let work = media::detection_window::<()>(&mut background, std::future::pending());
    tokio::pin!(work);
    tokio::select! {
        biased;
        _ = &mut work => panic!("background window returned before cancellation"),
        _ = std::future::ready(()) => {}
    }
    video_shots_detect_cancel().await;
    let result = tokio::time::timeout(std::time::Duration::from_secs(1), work).await.unwrap();
    assert!(result.unwrap_err().to_string().contains("已取消镜头检测"));
    media::detection_window(&mut foreground, async { Ok(()) }).await.unwrap();
    let mut next = media::background_cancellation(true);
    media::detection_window(&mut next, async { Ok(()) }).await.unwrap();
}

#[test]
fn hard_cut_detection_is_saved_even_without_scene_cuts() {
    let (_dir, db, path, hash) = fixture();
    let cuts = vec![Cut {
        at: 15000,
        kind: Kind::Long,
    }];
    {
        let conn = db.conn.lock().unwrap();
        let (id, h) = stored(&conn, "v").unwrap().unwrap();
        assert!(h.has_detected_hard_cuts());
        let mut old_payload = serde_json::to_value(h).unwrap();
        old_payload
            .as_object_mut()
            .unwrap()
            .remove("hardCutsDetected");
        old_payload["layout"]["cuts"] = serde_json::to_value(&cuts).unwrap();
        conn.execute(
            "UPDATE analyses SET payload=?2 WHERE id=?1",
            params![id, old_payload.to_string()],
        )
        .unwrap();
        assert!(
            !plan_in(&conn, "v", &path, &hash)
                .unwrap()
                .hard_cuts_detected
        );
    }
    let detected = update(
        &db,
        "v",
        &hash,
        1,
        Change::Cuts {
            cuts,
            threshold: Some(0.35),
            confirmed: vec![],
            suppressed_at: None,
        },
    )
    .unwrap();
    assert!(detected.hard_cuts_detected);
    let conn = db.conn.lock().unwrap();
    assert!(
        plan_in(&conn, "v", &path, &hash)
            .unwrap()
            .hard_cuts_detected
    );
}

#[test]
fn image_evidence_requires_the_same_revision_before_and_after_io() {
    let (_tmp, db, path, hash) = fixture();
    let (_, p) = checked_plan(&db, "v", &hash).unwrap();
    assert_eq!(p.interval("0-15000"), Some((0, 15000)));
    assert_eq!(p.interval("00-15000"), None);
    assert_eq!(p.interval("1-2"), None);
    std::fs::write(path, b"same-size-demo").unwrap();
    assert!(checked_plan(&db, "v", &hash).is_err());
    assert!(update(&db, "v", &hash, 1, Change::Select { selected: vec![] }).is_err());
    assert!(apply_result(&db, "v", &hash, "0-15000", "late", texts("旧原件"), None).is_err());
}

#[test]
fn stale_source_guard_rejects_trim_and_stale_plan_updates() {
    let (_tmp, db, _path, hash) = fixture();
    let p = update(
        &db,
        "v",
        &hash,
        1,
        Change::Select {
            selected: vec!["15000-30000".into()],
        },
    )
    .unwrap();
    assert_eq!(p.revision, 2);
    assert!(update(&db, "v", &hash, 1, Change::Select { selected: vec![] }).is_err());
    db.conn.lock().unwrap().execute("UPDATE analyses SET payload=json_set(payload,'$.current',json('false')) WHERE id='plan'",[]).unwrap();
    assert!(current_plan(&db, "v", &hash).is_err());
    assert!(apply_result(&db, "v", &hash, "0-15000", "late", texts("旧原件"), None).is_err());
}

#[test]
fn normalizes_only_supported_facts_and_enforces_field_limits() {
    use serde_json::json;

    assert_eq!(
        normalize_facts(&json!({
            "shot_size": " 中景 ", "camera_motion": "  环绕 ",
            "subjects": [" 茶杯 ", null, " ", "雪人"],
            "actions": ["倒茶"], "scene": " 节日橱窗 ", "lighting": " 冷光 ",
            "mood": ["温馨"], "colors": ["红色"], "season_holiday": [" 圣诞 "],
            "on_screen_text": [" 节日快乐 "], "product_visible": false, "people_count": 50,
            "quality_issues": [" 水印 ", "未知", "过暗", 1, "水印"],
            "usability": 5, "unknown": "ignored"
        })),
        Some(json!({
            "shot_size": "中景", "camera_motion": "环绕",
            "subjects": ["茶杯", "雪人"], "actions": ["倒茶"], "scene": "节日橱窗",
            "lighting": "冷光", "mood": ["温馨"], "colors": ["红色"], "season_holiday": ["圣诞"],
            "on_screen_text": ["节日快乐"], "product_visible": false, "people_count": 20,
            "quality_issues": ["水印", "过暗"], "usability": 5
        }))
    );
    assert_eq!(
        normalize_facts(&json!({"people_count": 0, "usability": 1.0})),
        Some(json!({"people_count": 0, "usability": 1}))
    );
    assert_eq!(
        normalize_facts(&json!({"shot_size": "\u{feff}中景", "scene": "\u{0085}"})),
        Some(json!({"shot_size": "中景", "scene": "\u{0085}"}))
    );
    for invalid in [
        json!(null),
        json!(["特写"]),
        json!({"other": true, "shot_size": "不明", "camera_motion": ["固定"], "scene": "  ",
               "subjects": [null, 1, " "], "colors": "红色", "on_screen_text": [],
               "product_visible": "true", "people_count": -1, "usability": 6,
               "quality_issues": ["噪点"]}),
        json!({"people_count": 1.5, "usability": 2.5}),
        json!({"people_count": "2", "usability": 0}),
    ] {
        assert_eq!(normalize_facts(&invalid), None);
    }
    let long = format!("  {}  ", "镜🎥".repeat(24));
    for (key, max_chars) in [("scene", 40), ("lighting", 20)] {
        let actual = normalize_facts(&json!({(key): long})).unwrap();
        assert_eq!(actual[key], "镜🎥".repeat(max_chars / 2));
    }
    for (key, max_items, max_chars) in [
        ("subjects", 6, 20),
        ("actions", 6, 20),
        ("mood", 4, 12),
        ("colors", 4, 12),
        ("season_holiday", 4, 12),
        ("on_screen_text", 6, 40),
    ] {
        let mut items = vec![json!(null), json!(" "), json!(true)];
        items.extend((0..8).map(|i| json!(format!("{i} {long}"))));
        let actual = normalize_facts(&json!({(key): items})).unwrap();
        let expected: Vec<_> = (0..max_items)
            .map(|i| format!("{i}   {}", "镜🎥".repeat((max_chars - 4) / 2)))
            .collect();
        assert_eq!(actual[key], json!(expected));
    }
}

#[test]
fn protects_edits_paid_results_and_undo_inside_one_transaction() {
    use serde_json::json;

    let (_tmp, db, _path, hash) = fixture();
    let shot = "0-15000";
    let facts = json!({"season_holiday": ["圣诞"], "shot_size": "中景"});
    apply_result_with_facts(
        &db,
        "v",
        &hash,
        shot,
        "task1",
        texts("初始"),
        None,
        Some(json!({"season_holiday": [" 圣诞 "], "shot_size": "中景", "extra": true})),
    )
    .unwrap();
    assert_eq!(current_plan(&db, "v", &hash).unwrap().1.facts[shot], facts);
    let p = update(
        &db,
        "v",
        &hash,
        2,
        Change::Edit {
            id: shot.into(),
            texts: texts("手改"),
        },
    )
    .unwrap();
    assert_eq!(p.facts[shot], facts);
    apply_result_with_facts(
        &db,
        "v",
        &hash,
        shot,
        "task1",
        texts("旧回执"),
        None,
        Some(json!({"shot_size": "近景"})),
    )
    .unwrap();
    let plan = current_plan(&db, "v", &hash).unwrap().1;
    assert_eq!(plan.results[shot], texts("手改"));
    assert_eq!(plan.facts[shot], facts);
    let merge = |confirmed| Change::Cuts {
        cuts: vec![],
        threshold: None,
        suppressed_at: Some(15000),
        confirmed,
    };
    assert!(update(&db, "v", &hash, p.revision, merge(vec![])).is_err());
    let p = update(&db, "v", &hash, p.revision, merge(vec![shot.into()])).unwrap();
    assert!(p.results.is_empty());
    assert!(p.facts.is_empty());
    assert!(p.can_undo);
    let after = "0-30000";
    apply_result(&db, "v", &hash, after, "task2", texts("新分镜"), None).unwrap();
    assert!(update(
        &db,
        "v",
        &hash,
        p.revision + 1,
        Change::Undo { confirmed: vec![] }
    )
    .is_err());
    let undo = update(
        &db,
        "v",
        &hash,
        p.revision + 1,
        Change::Undo {
            confirmed: vec![after.into()],
        },
    )
    .unwrap();
    assert_eq!(undo.results[shot], texts("手改"));
    assert_eq!(undo.facts[shot], facts);
    assert_eq!(undo.selected, vec![shot.to_string()]);
    assert!(!undo.can_undo);
    assert!(apply_result(
        &db,
        "v",
        &hash,
        shot,
        "rerun",
        texts("新结果"),
        Some(&texts("初始"))
    )
    .is_err());
    let rerun_facts = json!({"camera_motion": "推"});
    apply_result_with_facts(
        &db,
        "v",
        &hash,
        shot,
        "rerun",
        texts("新结果"),
        Some(&texts("手改")),
        Some(rerun_facts.clone()),
    )
    .unwrap();
    apply_result(&db, "v", &hash, shot, "task1", texts("旧回执"), None).unwrap();
    let plan = current_plan(&db, "v", &hash).unwrap().1;
    assert_eq!(plan.results[shot], texts("新结果"));
    assert_eq!(plan.facts[shot], rerun_facts);
}

#[test]
fn distinguishes_long_unbroken_shots_from_scene_cuts() {
    let duration = 7_260_010;
    let cuts = model::with_long_segments(
        vec![Cut {
            at: 2020,
            kind: Kind::Scene,
        }],
        duration,
    );
    assert_eq!(
        cuts[0],
        Cut {
            at: 2020,
            kind: Kind::Scene
        }
    );
    assert!(cuts[1..].iter().all(|c| c.kind == Kind::Long));
    assert!(intervals(&cuts, duration).all(|(s, e)| e > s && e - s <= 15000));
    assert!(model::validate(&cuts, duration).is_ok());
}
