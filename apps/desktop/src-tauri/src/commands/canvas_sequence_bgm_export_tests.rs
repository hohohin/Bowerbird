// Included by canvas_sequence_export::tests to exercise the production freeze, stage and publish path.
#[test]
#[ignore = "requires FFmpeg and ffprobe"]
fn canvas_sequence_real_bgm_offset_loop_duration_and_silent_video() {
    let temp = tempfile::tempdir().unwrap();
    let paths = LibraryPaths::init(temp.path().join("library")).unwrap();
    let db = Database::open(&paths.db).unwrap();
    db.migrate().unwrap();
    db.create_project("p", "BGM", "blank:p", "blank:p", "blank")
        .unwrap();
    db.ensure_project_canvas("p").unwrap();
    let ff = tools::resolve(Tool::Ffmpeg).unwrap();

    let register = |id: &str, path: &std::path::Path, ext: &str, duration: f64| {
        let stat = fs::metadata(path).unwrap();
        let stamp = stat
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let conn = db.lock_conn().unwrap();
        conn.execute("INSERT INTO assets(id,name,ext,store_path,duration,size,file_mtime) VALUES(?1,?1,?2,?3,?4,?5,?6)",
            params![id,ext,path.to_string_lossy(),duration,stat.len(),stamp]).unwrap();
        conn.execute(
            "INSERT INTO project_assets(project_id,asset_id,created_at) VALUES('p',?1,1)",
            [id],
        )
        .unwrap();
    };
    for (id, dims, color, audible) in [
        ("a", "128x72", "red", true),
        ("b", "64x96", "blue", false),
        ("c", "96x96", "green", true),
    ] {
        let path = temp.path().join(format!("{id}.mp4"));
        let mut cmd = tools::command(&ff);
        cmd.args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            &format!("color={color}:s={dims}:r=25:d=0.8"),
        ]);
        if audible {
            cmd.args([
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=0.8",
                "-c:a",
                "aac",
            ]);
        }
        assert!(cmd
            .args(["-c:v", "libx264", "-pix_fmt", "yuv420p"])
            .arg(&path)
            .status()
            .unwrap()
            .success());
        register(id, &path, "mp4", 0.8);
        db.lock_conn().unwrap().execute(
            "INSERT INTO canvas_nodes(id,project_id,kind,asset_id,role,payload_json,x,y,width,height,created_at,updated_at)
             VALUES(?1,'p','asset',?1,'reference','{\"schema_version\":1,\"snapshot\":{\"name\":\"shot\"}}',0,0,160,90,1,1)",[id]).unwrap();
    }
    for (id, duration) in [("short", 1.), ("long", 4.)] {
        let path = temp.path().join(format!("{id}.wav"));
        // First 300 ms are silent. Starting or looping at zero is audible in the assertions below.
        let tone =
            format!("aevalsrc=if(lt(t\\,0.3)\\,0\\,0.32*sin(2*PI*880*t)):s=48000:d={duration}");
        assert!(tools::command(&ff)
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                &tone,
                "-c:a",
                "pcm_s16le"
            ])
            .arg(&path)
            .status()
            .unwrap()
            .success());
        register(id, &path, "wav", duration);
    }
    let mutate = |args| {
        db.sequence_mutate(&serde_json::from_value(args).unwrap())
            .unwrap()
    };
    let first =
        mutate(json!({"projectId":"p","op":{"type":"create_sequence","nodeIds":["a","b","c"]}}));
    let seq = first.sequence_id;
    let mut revision = first.snapshot.unwrap().revision;
    let preset = Preset {
        width: 160,
        height: 90,
        fps: 25.,
        crf: 20,
        include_placeholder_fallback: false,
    };
    let mut full_level = 0.;
    for (id, looping, long_fades) in [
        ("long", false, false),
        ("short", false, false),
        ("short", true, false),
        ("short", false, true),
    ] {
        let changed = mutate(
            json!({"projectId":"p","sequenceId":seq,"expectedRevision":revision,
            "op":{"type":"set_bgm","bgm":{"assetId":id,"volume":0.5,"offsetMs":300,
            "fadeInMs":if long_fades {2000} else {180},"fadeOutMs":if long_fades {2000} else {200},"loop":looping}}}),
        );
        revision = changed.snapshot.unwrap().revision;
        let plan = prepare_plan(&db, "p", &seq, Some(preset.clone()), true).unwrap();
        assert_eq!(plan.duration_ms, 2400);
        let original_job = job_key(None).unwrap();
        assert!(store_job(&db, &original_job, &plan).unwrap());
        // Production recovery and retry read the serialized frozen source, including BGM.
        recover_exports(&db, &paths).unwrap();
        let restored = retry_plan(&db, "p", &original_job).unwrap();
        assert_eq!(
            serde_json::to_value(&restored).unwrap(),
            serde_json::to_value(&plan).unwrap()
        );
        let job = job_key(None).unwrap();
        assert!(store_job(&db, &job, &restored).unwrap());
        run(&db, &paths, &job, &restored, || {}).unwrap();
        let result = status(&db, "p", &job).unwrap();
        let output = db
            .resolve_asset_original(&result.asset_id.unwrap())
            .unwrap();
        let probe = tools::command(&tools::resolve(Tool::Ffprobe).unwrap())
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "csv=p=0",
            ])
            .arg(&output)
            .output()
            .unwrap();
        let seconds = std::str::from_utf8(&probe.stdout)
            .unwrap()
            .trim()
            .parse::<f64>()
            .unwrap();
        assert!((seconds - 2.4).abs() <= 0.04, "{id}/{looping}: {seconds}");
        let pcm = tools::command(&ff)
            .args(["-v", "error", "-i"])
            .arg(output)
            .args(["-vn", "-f", "f32le", "-ar", "8000", "-ac", "1", "pipe:1"])
            .output()
            .unwrap();
        assert!(pcm.status.success());
        let samples: Vec<f64> = pcm
            .stdout
            .chunks_exact(4)
            .map(|v| f32::from_le_bytes(v.try_into().unwrap()) as f64)
            .collect();
        // A 50 ms window contains an integer number of cycles for both tones.
        let level = |ms: usize, hz: f64| {
            let start = ms * 8;
            let (mut re, mut im) = (0., 0.);
            for (i, sample) in samples[start..start + 400].iter().enumerate() {
                let phase = std::f64::consts::TAU * hz * i as f64 / 8000.;
                re += sample * phase.cos();
                im += sample * phase.sin();
            }
            2. * re.hypot(im) / 400.
        };
        if long_fades {
            // Both two-second fades clamp to the 700 ms effective music span.
            let mid = level(325, 880.);
            assert!(
                (mid / full_level - 0.25).abs() < 0.035,
                "overlapping fades: {mid}/{full_level}"
            );
            assert!(level(760, 880.) < 0.01);
            continue;
        }
        let nominal = level(300, 880.);
        if id == "long" {
            full_level = nominal;
        }
        assert!(nominal > 0.055 && nominal < 0.23, "offset/volume {nominal}");
        assert!(level(5, 880.) < nominal * 0.45, "music fade in");
        assert!(level(280, 440.) > 0.04, "original clip audio missing");
        assert!(
            level(1000, 440.) < 0.01,
            "silent middle track has added original audio"
        );
        if id == "short" && !looping {
            assert!(level(650, 880.) < nominal * 0.4, "short music fade out");
            assert!(level(1000, 880.) < 0.01, "short music must end");
        } else {
            assert!(
                level(760, 880.) > nominal * 0.75,
                "loop restarted inside the silent source prefix"
            );
            assert!(
                level(1000, 880.) > nominal * 0.75,
                "music disappeared over silent video"
            );
            assert!(
                level(2340, 880.) < nominal * 0.45,
                "whole-sequence fade out"
            );
        }
        eprintln!("BGM {id}, loop={looping}, duration={seconds}, 880Hz level={nominal:.4}");
    }
    let frozen = prepare_plan(&db, "p", &seq, Some(preset), true).unwrap();
    let original_job = job_key(None).unwrap();
    store_job(&db, &original_job, &frozen).unwrap();
    recover_exports(&db, &paths).unwrap();
    fs::copy(temp.path().join("long.wav"), temp.path().join("short.wav")).unwrap();
    let replay = retry_plan(&db, "p", &original_job).unwrap();
    let job = job_key(None).unwrap();
    store_job(&db, &job, &replay).unwrap();
    assert!(run(&db, &paths, &job, &replay, || {}).is_err());
    assert!(status(&db, "p", &job).unwrap().asset_id.is_none());
    assert!(db.get_asset(&format!("sequence-{job}")).unwrap().is_none());
}
