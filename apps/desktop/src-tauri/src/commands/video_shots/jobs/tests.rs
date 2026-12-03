use super::*;

#[test]
fn incomplete_commit_keeps_upload_error_but_an_advanced_job_can_resume() {
    let reply = |status| json!({"job_id": "original", "status": status});
    let upload_error = || Err(err("原任务的上传地址无效"));
    for response in [
        Ok((StatusCode::ACCEPTED, reply("uploading"))),
        Ok((StatusCode::BAD_GATEWAY, reply("queued"))),
        Ok((
            StatusCode::ACCEPTED,
            json!({"job_id": "other", "status": "queued"}),
        )),
        Err(err("提交断线")),
    ] {
        let error = committed_proxy(upload_error(), response, "original").unwrap_err();
        assert!(error.to_string().contains("原任务的上传地址无效"));
    }
    for status in ["queued", "running", "leased", "processing", "succeeded"] {
        let value = reply(status);
        assert_eq!(
            committed_proxy(
                upload_error(),
                Ok((StatusCode::ACCEPTED, value.clone())),
                "original"
            )
            .unwrap(),
            value
        );
    }
    let value = reply("uploading");
    assert_eq!(
        committed_proxy(
            Ok(()),
            Ok((StatusCode::ACCEPTED, value.clone())),
            "original"
        )
        .unwrap(),
        value
    );
}

#[test]
fn polling_distinguishes_upload_retry_unknown_outcome_and_failure() {
    let mut queue_status = "running".to_owned();
    for status in ["queued", "running", "leased", "processing"] {
        let value = json!({"status": status});
        assert!(poll_pending(&value, &mut queue_status, true).is_ok());
        assert!(poll_pending(&value, &mut queue_status, false)
            .unwrap_err()
            .to_string()
            .contains("超时"));
    }
    for (value, message, expected_status) in [
        (json!({"status": "uploading"}), "重试上传", "running"),
        (
            json!({"status": "outcome_unknown"}),
            "镜头结果待核对",
            "running",
        ),
        (json!({"status": "unknown"}), "无法识别", "running"),
        (json!({"status": "failed"}), "此镜头任务失败", "failed"),
        (
            json!({"status": "failed", "error": {"message": "镜头任务内容已过期"}}),
            "镜头任务内容已过期",
            "failed",
        ),
        (
            json!({"status": "failed", "charge": {"refunded": true}}),
            "原预留已退回",
            "failed",
        ),
    ] {
        queue_status = "running".into();
        assert!(poll_pending(&value, &mut queue_status, true)
            .unwrap_err()
            .to_string()
            .contains(message));
        assert_eq!(queue_status, expected_status);
    }
}

fn queue(hash: &str) -> Queue {
    let shot = "0-15000";
    Queue {
        id: "one".into(),
        quote: Quote {
            source_hash: hash.into(),
            plan_revision: 1,
            owner: "test-user".into(),
            shot_ids: vec![shot.into()],
            rerun: false,
            pricing_version: 1,
            total_milli: 54,
            expires_at: 99,
        },
        items: vec![Item {
            id: shot.into(),
            start: 0,
            end: 15000,
            expected: None,
            milli: 54,
            key: "library-shot:abc".into(),
            cache: false,
            manifest: None,
            job: None,
        }],
        cursor: 0,
        status: "running".into(),
        error: None,
    }
}

#[test]
fn durable_original_attempt_stop_and_receipt_survive_reopen() {
    let (dir, db, _, hash) = crate::commands::video_shots::tests::fixture();
    let path = dir.path().join("library.db");
    let asset = "v";
    let shot = "0-15000";
    let mut q = queue(&hash);
    q.quote.plan_revision += 1;
    assert!(store::create(&db, asset, &q).is_err());
    q.quote.plan_revision -= 1;
    store::create(&db, asset, &q).unwrap();
    assert!(store::create(&db, asset, &q).is_err());
    store::stop(&db, asset, &hash).unwrap();
    let result = ["camera".into(), "frame".into(), "action".into()];
    let key = &q.items[0].key;
    store::remember(&db, asset, &hash, shot, key, &result, None).unwrap();
    assert_eq!(
        store::cached(&db, asset, &hash, shot).unwrap(),
        Some((key.clone(), result.clone(), None))
    );
    let facts = json!({"season_holiday": ["圣诞"]});
    for _ in 0..2 {
        store::remember(&db, asset, &hash, shot, key, &result, Some(&facts)).unwrap();
    }
    drop(db);
    let db = Database::open(&path).unwrap();
    let (mut recovered, stop) = store::load(&db, asset, &hash).unwrap().unwrap();
    assert!(stop);
    assert_eq!(recovered.items[0].key, q.items[0].key);
    assert_eq!(
        store::cached(&db, asset, &hash, shot).unwrap(),
        Some((key.clone(), result.clone(), Some(facts)))
    );
    db.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE video_shot_receipts SET facts='malformed' WHERE task_key=?1",
            [key],
        )
        .unwrap();
    assert_eq!(
        store::cached(&db, asset, &hash, shot).unwrap(),
        Some((key.clone(), result, None))
    );
    assert!(store::cached(&db, asset, "replacement", shot)
        .unwrap()
        .is_none());
    recovered.status = "stopped".into();
    store::save(&db, asset, &recovered).unwrap();
    store::create(&db, asset, &q).unwrap();
}

#[tokio::test]
async fn known_remote_job_missing_on_lookup_or_poll_fails_the_queue() {
    use axum::{routing::post, Json, Router};

    let (dir, db, _, hash) = crate::commands::video_shots::tests::fixture();
    let job_id = "00000000-0000-4000-8000-000000000001";
    let mut q = queue(&hash);
    q.items[0].job = Some(job_id.into());
    store::create(&db, "v", &q).unwrap();
    for missing_action in ["get-by-key", "library-shot-get"] {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let router = Router::new().route(
            "/functions/v1/understand-proxy",
            post(move |Json(body): Json<Value>| {
                let action = body["action"].as_str().unwrap();
                recorded.lock().unwrap().push(action.to_owned());
                let reply = if action == missing_action {
                    (
                        StatusCode::NOT_FOUND,
                        json!({"error":{"code":"invalid_request"}}),
                    )
                } else if action == "get-by-key" {
                    (StatusCode::OK, json!({"job_id":job_id, "status":"queued"}))
                } else {
                    (StatusCode::BAD_REQUEST, json!({}))
                };
                async move { (reply.0, Json(reply.1)) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cloud = CloudClient::new(crate::cloud::config::CloudConfig {
            supabase_url: Some(format!("http://{}", listener.local_addr().unwrap())),
            supabase_publishable_key: Some("test".into()),
            ..Default::default()
        })
        .unwrap();
        let auth = AuthClient::with_test_session(cloud.clone());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let svc = Service {
            cloud: &cloud,
            auth: &auth,
            owner: "test-user",
        };
        q.status = "running".into();
        let failure = remote(&db, &svc, "v", &mut q, &dir.path().join("0.mp4"))
            .await
            .unwrap_err();
        server.abort();
        assert_eq!(failure.to_string(), "原镜头任务已过期或不存在，请重新分析");
        assert_eq!(q.status, "failed");
        let expected = if missing_action == "get-by-key" {
            vec!["get-by-key"]
        } else {
            vec!["get-by-key", "library-shot-get"]
        };
        assert_eq!(*calls.lock().unwrap(), expected);
    }
}

#[tokio::test]
async fn discard_preserves_receipts_removes_scratch_and_releases_interrupted_queue() {
    let (dir, db, _, hash) = crate::commands::video_shots::tests::fixture();
    let paths = LibraryPaths::init(dir.path().into()).unwrap();
    let auth = AuthClient::with_test_session(CloudClient::new(Default::default()).unwrap());
    let texts = ["camera".into(), "frame".into(), "action".into()];
    store::remember(&db, "v", &hash, "15000-30000", "earlier", &texts, None).unwrap();
    let mut q = queue(&hash);
    store::create(&db, "v", &q).unwrap();
    for status in ["interrupted", "running"] {
        q.status = status.into();
        store::save(&db, "v", &q).unwrap();
        let scratch = paths.root.join("video-shots").join(&q.id);
        std::fs::create_dir_all(&scratch).unwrap();
        std::fs::write(scratch.join("0.mp4"), b"proxy").unwrap();
        assert_eq!(
            progress(&db, &paths, "v", &hash).unwrap().status,
            "interrupted"
        );
        let view = discard_queue(&db, &paths, &auth, "v", &hash).await.unwrap();
        assert_eq!(view.status, "failed");
        assert!(view.remaining.is_empty());
        assert_eq!(
            view.error.as_deref(),
            Some("已放弃上次中断的镜头任务，已完成镜头已保留。")
        );
        assert!(!scratch.exists());
        assert_eq!(
            store::cached(&db, "v", &hash, "15000-30000").unwrap(),
            Some(("earlier".into(), texts.clone(), None))
        );
        q.id = Uuid::new_v4().to_string();
        q.status = "running".into();
        store::create(&db, "v", &q).unwrap();
    }
}

#[tokio::test]
async fn discard_rejects_active_foreign_and_terminal_queues() {
    let (dir, db, _, hash) = crate::commands::video_shots::tests::fixture();
    let paths = LibraryPaths::init(dir.path().into()).unwrap();
    let auth = AuthClient::with_test_session(CloudClient::new(Default::default()).unwrap());
    let mut q = queue(&hash);
    store::create(&db, "v", &q).unwrap();
    let discard = || discard_queue(&db, &paths, &auth, "v", &hash);
    let guard = activity(&paths, "v", &hash).unwrap();
    assert!(discard().await.is_err());
    drop(guard);
    auth.set_test_user("other");
    assert!(discard().await.is_err());
    assert_eq!(
        store::load(&db, "v", &hash).unwrap().unwrap().0.status,
        "running"
    );
    auth.set_test_user("test-user");
    for status in ["completed", "stopped", "failed"] {
        q.status = status.into();
        store::save(&db, "v", &q).unwrap();
        assert!(discard().await.is_err());
        let (saved, _) = store::load(&db, "v", &hash).unwrap().unwrap();
        assert_eq!(saved.status, status);
        assert!(saved.error.is_none());
    }
}
