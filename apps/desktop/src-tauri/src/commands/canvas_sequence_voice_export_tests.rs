#[test]
#[ignore = "requires FFmpeg and ffprobe"]
fn canvas_sequence_real_narration_mix_duck_recovery_and_frozen_retry() {
    let temp = tempfile::tempdir().unwrap();
    let paths = LibraryPaths::init(temp.path().join("library")).unwrap();
    let db = Database::open(&paths.db).unwrap();
    db.migrate().unwrap();
    db.create_project("p", "旁白", "blank:p", "blank:p", "blank")
        .unwrap();
    db.ensure_project_canvas("p").unwrap();
    let ff = tools::resolve(Tool::Ffmpeg).unwrap();
    for (id, frequency) in [
        ("shot", 220),
        ("bed", 880),
        ("voice-a", 440),
        ("voice-b", 660),
        ("lost", 1100),
    ] {
        let is_video = id == "shot";
        let duration = if is_video { 2.4 } else { 3. };
        let ext = if is_video { "mp4" } else { "wav" };
        let filename = temp.path().join(format!("{id}.{ext}"));
        let mut cmd = tools::command(&ff);
        cmd.args(["-v", "error"]);
        if is_video {
            cmd.args([
                "-f",
                "lavfi",
                "-i",
                "color=blue:s=160x90:r=25:d=2.4",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=220:duration=2.4",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
            ]);
        } else {
            cmd.args([
                "-f",
                "lavfi",
                "-i",
                &format!("sine=frequency={frequency}:duration=3"),
                "-c:a",
                "pcm_s16le",
            ]);
        }
        assert!(cmd.arg(&filename).status().unwrap().success());
        let meta = fs::metadata(&filename).unwrap();
        let mtime = meta
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let conn = db.lock_conn().unwrap();
        conn.execute("INSERT INTO assets(id,name,ext,store_path,duration,size,file_mtime) VALUES(?1,?1,?2,?3,?4,?5,?6)",
            params![id,ext,filename.to_string_lossy(),duration,meta.len() as i64,mtime]).unwrap();
        conn.execute(
            "INSERT INTO project_assets(project_id,asset_id,created_at) VALUES('p',?1,1)",
            [id],
        )
        .unwrap();
        if is_video {
            conn.execute(r#"INSERT INTO canvas_nodes(id,project_id,kind,asset_id,role,payload_json,x,y,width,height,created_at,updated_at)
                VALUES('shot','p','asset','shot','reference','{"schema_version":1,"snapshot":{"name":"shot"}}',0,0,160,90,1,1)"#, []).unwrap();
        }
    }
    let mutate = |args| {
        db.sequence_mutate(&serde_json::from_value(args).unwrap())
            .unwrap()
    };
    let seq = mutate(json!({"projectId":"p","op":{"type":"create_sequence","nodeIds":["shot"]}}))
        .sequence_id;
    let edit = |op| {
        let revision = db.sequence_get("p", &seq).unwrap().revision;
        mutate(json!({"projectId":"p","sequenceId":seq,"expectedRevision":revision,"op":op}))
            .snapshot
            .unwrap()
    };
    edit(
        json!({"type":"set_bgm","bgm":{"assetId":"bed","volume":0.5,"offsetMs":0,"fadeInMs":0,"fadeOutMs":0,"loop":false}}),
    );
    for (asset, start, in_ms, out_ms, duck, muted) in [
        ("voice-a", 600, 200, 1100, -10, false),
        ("voice-b", 950, 0, 400, -20, false),
        ("lost", 0, 0, 2400, -30, false),
        ("voice-b", 0, 0, 2400, -30, true),
    ] {
        let snapshot = edit(json!({"type":"attach_voice_clip","assetId":asset,"startMs":start}));
        let clip = snapshot.voice_clips.last().unwrap();
        edit(json!({"type":"update_voice_clip","voiceClipId":clip.id,
            "patch":{"inMs":in_ms,"outMs":out_ms,"volume":0.5,"duckBgmDb":duck,"muted":muted}}));
    }
    fs::remove_file(temp.path().join("lost.wav")).unwrap();
    let preset = Preset {
        width: 160,
        height: 90,
        fps: 25.,
        crf: 20,
        include_placeholder_fallback: false,
    };
    let plan = prepare_plan(&db, "p", &seq, Some(preset.clone()), true).unwrap();
    assert_eq!(plan.voice_clips.len(), 2);
    assert_eq!(plan.duration_ms, 2400);
    assert!(plan
        .voice_clips
        .iter()
        .all(|v| v.sha256.as_ref().unwrap().len() == 64));
    let job = job_key(None).unwrap();
    store_job(&db, &job, &plan).unwrap();
    recover_exports(&db, &paths).unwrap();
    let frozen = retry_plan(&db, "p", &job).unwrap();
    assert_eq!(
        serde_json::to_value(&plan).unwrap(),
        serde_json::to_value(&frozen).unwrap()
    );

    let check_mix = |plan: &MediaPlan| {
        let id = job_key(None).unwrap();
        store_job(&db, &id, plan).unwrap();
        run(&db, &paths, &id, plan, || {}).unwrap();
        let asset = status(&db, "p", &id).unwrap().asset_id.unwrap();
        let output = db.resolve_asset_original(&asset).unwrap();
        let pcm = tools::command(&ff)
            .args(["-v", "error", "-i"])
            .arg(output)
            .args(["-vn", "-f", "f32le", "-ar", "8000", "-ac", "1", "pipe:1"])
            .output()
            .unwrap();
        assert!(pcm.status.success());
        let samples: Vec<_> = pcm
            .stdout
            .chunks_exact(4)
            .map(|b| f32::from_le_bytes(b.try_into().unwrap()) as f64)
            .collect();
        assert!((samples.len() as f64 / 8000. - 2.4).abs() < 0.04);
        let level = |center: usize, hz: f64| {
            let start = (center - 25) * 8;
            let (mut re, mut im) = (0., 0.);
            for (i, sample) in samples[start..start + 400].iter().enumerate() {
                let phase = std::f64::consts::TAU * hz * i as f64 / 8000.;
                re += sample * phase.cos();
                im += sample * phase.sin();
            }
            2. * re.hypot(im) / 400.
        };
        assert!(
            level(275, 220.) > 0.08 && level(850, 220.) > 0.08,
            "original audio"
        );
        assert!(
            level(850, 440.) > 0.035 && level(1175, 660.) > 0.035,
            "voice audio missing"
        );
        assert!(
            level(275, 440.) < 0.005 && level(1800, 440.) < 0.005,
            "voice timing"
        );
        if plan.bgm.is_some() {
            let dry = level(275, 880.);
            let db_at = |ms| 20. * (level(ms, 880.) / dry).log10();
            let (duck, overlap, restored) = (db_at(850), db_at(1175), db_at(1800));
            assert!(
                dry > 0.04
                    && (duck + 10.).abs() < 1.3
                    && (overlap + 20.).abs() < 1.3
                    && restored.abs() < 0.8,
                "output levels {dry} {duck} {overlap} {restored}"
            );
            let half_release = level(1575, 880.) / dry;
            assert!(
                (half_release - 0.6581).abs() < 0.05,
                "150ms release {half_release}"
            );
            assert!(
                (level(675, 880.) / dry - 0.6581).abs() < 0.05,
                "150ms attack"
            );
            eprintln!("MP4 880 Hz levels {:.5}/{:.5}/{:.5}/{:.5}, duck {:.2} dB, overlap {:.2} dB, release {:.4}",
                dry,level(850,880.),level(1175,880.),level(1800,880.),duck,overlap,half_release);
        } else {
            assert!(level(850, 880.) < 0.005, "music retained after clear");
        }
    };
    check_mix(&frozen);
    edit(json!({"type":"clear_bgm"}));
    check_mix(&prepare_plan(&db, "p", &seq, Some(preset), true).unwrap());
    // A retry reads the original persisted version after an edit and rejects replaced bytes.
    fs::copy(
        temp.path().join("voice-b.wav"),
        temp.path().join("voice-a.wav"),
    )
    .unwrap();
    let restored = retry_plan(&db, "p", &job).unwrap();
    let id = job_key(None).unwrap();
    store_job(&db, &id, &restored).unwrap();
    let error = run(&db, &paths, &id, &restored, || {})
        .unwrap_err()
        .to_string();
    assert!(error.contains("旁白原件已修改"), "{error}");
    assert!(status(&db, "p", &id).unwrap().asset_id.is_none());
    assert!(db.get_asset(&format!("sequence-{id}")).unwrap().is_none());
}
