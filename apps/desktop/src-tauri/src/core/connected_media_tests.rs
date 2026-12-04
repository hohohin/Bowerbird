use super::*;

struct Fixture {
    db: Database,
    path: PathBuf,
    paths: LibraryPaths,
    _directory: tempfile::TempDir,
}
impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(directory.path()).unwrap();
        let paths = LibraryPaths::init(root.join("library")).unwrap();
        let db = Database::open(&paths.db).unwrap();
        db.migrate().unwrap();
        let path = root.join("original.png");
        image::RgbImage::from_pixel(10, 20, image::Rgb([240, 10, 20]))
            .save(&path)
            .unwrap();
        Self {
            _directory: directory,
            path,
            paths,
            db,
        }
    }
    fn index(&self) -> Asset {
        self.db
            .index_connected_file(&self.paths, &self.path, None)
            .unwrap()
    }
    fn changed(&self) {
        image::RgbImage::from_pixel(40, 70, image::Rgb([12, 30, 240]))
            .save(&self.path)
            .unwrap();
    }
}

#[test]
fn connected_index_reads_headers_without_creating_media_caches() {
    let f = Fixture::new();
    let original = fs::read(&f.path).unwrap();
    let asset = f.index();
    assert_eq!((asset.width, asset.height), (Some(10), Some(20)));
    assert!(asset.thumb_path.is_none());
    assert!(asset.phash.is_none());
    assert!(asset.colors.is_none());
    assert!(!asset.library_hidden);
    assert_eq!(asset.store_path.as_deref(), f.path.to_str());
    assert_eq!(original, fs::read(&f.path).unwrap());
    assert!(!f.paths.root.join("external-previews").exists());
    assert_eq!(fs::read_dir(&f.paths.images).unwrap().count(), 0);
}

#[test]
fn connected_exif_preview_and_reindex_repair_legacy_geometry() {
    use crate::media::orientation::tests::{assert_oriented, write_oriented_fixture};

    let f = Fixture::new();
    write_oriented_fixture(&f.path, 8);
    let original_bytes = fs::read(&f.path).unwrap();
    let asset = f.index();
    assert_eq!((asset.width, asset.height), (Some(64), Some(96)));
    let preview_folder = f.paths.root.join("external-previews");
    fs::create_dir_all(&preview_folder).unwrap();
    let legacy_key = preview_key(&f.path, &fs::metadata(&f.path).unwrap()).unwrap();
    let legacy_thumb = preview_folder.join(format!("{legacy_key}.jpg"));
    crate::media::thumb::generate_from_image(&image::open(&f.path).unwrap(), &legacy_thumb, 480).unwrap();
    let set_legacy_geometry = || {
        f.db.conn.lock().unwrap().execute(
            "UPDATE assets SET width=96,height=64,thumb_path=?2 WHERE id=?1",
            params![asset.id, legacy_thumb.to_string_lossy()],
        ).unwrap();
    };
    set_legacy_geometry();
    let completed = f.db.ensure_connected_preview(&f.paths, &asset.id).unwrap().unwrap();
    assert_eq!((completed.width, completed.height), (Some(64), Some(96)));
    assert_ne!(completed.thumb_path.as_deref(), legacy_thumb.to_str());
    assert_oriented(&image::open(completed.thumb_path.unwrap()).unwrap(), 8);
    let oriented = crate::media::orientation::decode_oriented(&f.path).unwrap();
    assert_eq!(completed.phash, Some(crate::media::phash::compute_from_image(&oriented)));
    assert!(completed.colors.is_some());
    set_legacy_geometry();
    let reindexed = f.index();
    assert_eq!(reindexed.id, asset.id);
    assert_eq!((reindexed.width, reindexed.height), (Some(64), Some(96)));
    set_legacy_geometry();
    assert_eq!(crate::core::ingest::repair_legacy_image_orientation(&f.paths, &f.db).unwrap(), 1);
    let repaired = f.db.get_asset(&asset.id).unwrap().unwrap();
    assert_eq!((repaired.width, repaired.height), (Some(64), Some(96)));
    assert_oriented(&image::open(repaired.thumb_path.unwrap()).unwrap(), 8);
    assert_eq!(fs::read(&f.path).unwrap(), original_bytes);
}

fn padded_video(path: &Path, fixture: &str, size: u32) {
    use std::io::{Seek, Write};
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/media").join(fixture);
    fs::copy(source, path).unwrap();
    let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
    let start = file.seek(std::io::SeekFrom::End(0)).unwrap();
    file.write_all(&(size - start as u32).to_be_bytes()).unwrap();
    file.write_all(b"free").unwrap();
    drop(file);
    fs::OpenOptions::new().write(true).open(path).unwrap().set_len(size.into()).unwrap();
}

fn index_large_video_with_cache(f: &Fixture, source: &Path) -> (Asset, String) {
    padded_video(source, "fragmented.mp4", DEFERRED_FINGERPRINT_BYTES as u32 + 1024);
    let prepared = Database::prepare_connected_file(source).unwrap();
    let hash = prepared.hash.clone();
    assert!(!hash.is_empty());
    let asset = f.db.index_prepared_connected_file(&f.paths, source, None, prepared).unwrap();
    let thumb = f.paths.root.join("cached-video.jpg");
    image::RgbImage::from_pixel(16, 12, image::Rgb([240, 10, 20])).save(&thumb).unwrap();
    {
        let conn = f.db.conn.lock().unwrap();
        // The completed preview can have different metadata from the cheap header probe.
        conn.execute(
            "UPDATE assets SET thumb_path=?2,width=1920,height=1080,duration=12.5,phash='0000000000000001',colors='[\"#f00\"]' WHERE id=?1",
            params![asset.id, thumb.to_str().unwrap()],
        ).unwrap();
        conn.execute("INSERT INTO asset_colors(asset_id,bucket) VALUES(?1,'red')", [&asset.id]).unwrap();
    }
    (f.db.get_asset(&asset.id).unwrap().unwrap(), hash)
}

fn video_scan_cache(db: &Database, id: &str) -> (Option<String>, String, Option<String>, bool) {
    db.conn.lock().unwrap().query_row(
        "SELECT a.connected_scan_key,e.fingerprint,f.sha256,
                EXISTS(SELECT 1 FROM asset_colors WHERE asset_id=a.id AND bucket='red')
         FROM assets a JOIN external_assets e ON e.asset_id=a.id
         LEFT JOIN creative_file_fingerprints f ON f.asset_id=a.id WHERE a.id=?1",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    ).unwrap()
}

#[test]
fn deferred_rescan_after_video_move_preserves_preview_and_fingerprints() {
    let f = Fixture::new();
    let source = f.path.with_extension("mp4");
    let (cached, hash) = index_large_video_with_cache(&f, &source);
    let (old_key, ..) = video_scan_cache(&f.db, &cached.id);
    let moved = source.with_file_name("moved.mp4");
    fs::rename(&source, &moved).unwrap();
    // Mirror the path update and key reset performed by record_asset_move.
    f.db.conn.lock().unwrap().execute(
        "UPDATE assets SET store_path=?2,origin_path=?2,connected_scan_key=NULL WHERE id=?1",
        params![cached.id, moved.to_str().unwrap()],
    ).unwrap();

    let metadata = fs::metadata(&moved).unwrap();
    assert_eq!(cached.size, Some(metadata.len() as i64));
    assert_eq!(cached.file_mtime, indexed_mtime(&metadata));
    let prepared = Database::prepare_connected_path(moved.clone(), metadata, false).unwrap();
    assert!(prepared.hash.is_empty());
    let version = prepared.version.clone();
    assert_ne!(old_key.as_deref(), Some(version.as_str()));
    let rescanned = f.db.index_prepared_connected_file(&f.paths, &moved, Some(&cached.id), prepared).unwrap();
    assert_eq!(rescanned.id, cached.id);
    assert_eq!(rescanned.thumb_path, cached.thumb_path);
    assert_eq!((rescanned.width, rescanned.height, rescanned.duration), (cached.width, cached.height, cached.duration));
    assert_eq!((rescanned.phash, rescanned.colors), (cached.phash, cached.colors));
    assert_eq!(video_scan_cache(&f.db, &cached.id), (Some(version), hash.clone(), Some(hash), true));

    let preview = preview_with_index(&f.paths, Some(&f.db), &moved).unwrap();
    assert_eq!(fs::read(preview).unwrap(), fs::read(cached.thumb_path.unwrap()).unwrap());
}

#[test]
fn deferred_video_rescan_without_scan_key_invalidates_cache_for_size_or_mtime_change() {
    for change_size in [true, false] {
        let f = Fixture::new();
        let source = f.path.with_extension("mp4");
        let (cached, _) = index_large_video_with_cache(&f, &source);
        f.db.conn.lock().unwrap().execute(
            "UPDATE assets SET connected_scan_key=NULL WHERE id=?1", [&cached.id],
        ).unwrap();

        let file = fs::File::options().write(true).open(&source).unwrap();
        let original = file.metadata().unwrap();
        let mtime = original.modified().unwrap();
        if change_size {
            file.set_len(original.len() + 1).unwrap();
            file.set_modified(mtime).unwrap();
        } else {
            file.set_modified(mtime + std::time::Duration::from_secs(2)).unwrap();
        }
        drop(file);
        let metadata = fs::metadata(&source).unwrap();
        assert_eq!(cached.size != Some(metadata.len() as i64), change_size);
        assert_eq!(cached.file_mtime != indexed_mtime(&metadata), !change_size);
        let prepared = Database::prepare_connected_path(source.clone(), metadata, false).unwrap();
        assert!(prepared.hash.is_empty());
        let version = prepared.version.clone();
        let rescanned = f.db.index_prepared_connected_file(&f.paths, &source, Some(&cached.id), prepared).unwrap();
        assert_eq!(rescanned.id, cached.id);
        assert!(rescanned.thumb_path.is_none());
        assert!(rescanned.phash.is_none());
        assert!(rescanned.colors.is_none());
        assert_eq!(video_scan_cache(&f.db, &cached.id), (Some(version), String::new(), None, false));
    }
}

#[test]
fn large_connection_lists_duration_and_completes_preview_before_fingerprint() {
    let f = Fixture::new();
    let folder = f.path.parent().unwrap().join("videos");
    fs::create_dir(&folder).unwrap();
    let source = folder.join("large.mp4");
    let length = DEFERRED_FINGERPRINT_BYTES as u32 + 1024;
    padded_video(&source, "fragmented.mp4", length);
    let root = f.db.connect_directory(&folder, None).unwrap();
    let read = || {
        let ids = f.db.connection_entry_ids(Some(&root), None, None, 0, 100).unwrap();
        f.db.resolve_connection_entries(&ids).unwrap().pop().unwrap()
    };
    f.db.scan_connection(&f.paths, &root).unwrap();
    let first = read();
    assert!((first.asset.duration.unwrap_or_default() - 0.4).abs() < 0.025);
    assert_eq!(f.db.pending_connected_fingerprints("").unwrap(), [first.asset_id.clone()]);
    let folder = f.paths.root.join("external-previews");
    fs::create_dir_all(&folder).unwrap();
    let preview = folder.join(format!("{}.jpg", preview_key(&source, &fs::metadata(&source).unwrap()).unwrap()));
    image::RgbImage::new(16, 12).save(&preview).unwrap();
    let result = f.db.complete_connected_preview_versioned(&f.paths, &source, preview.to_str().unwrap()).unwrap().unwrap();
    assert_eq!(first.version.as_deref(), Some(result.1.as_str()));
    assert_eq!(f.db.pending_connected_fingerprints("").unwrap(), [first.asset_id.clone()]);
    let checked = f.db.preview_original_selection(&[first.asset_id.clone()]).unwrap();
    assert_eq!(checked.len(), 1);
    assert!(f.db.pending_connected_fingerprints("").unwrap().is_empty());
    assert_eq!(f.db.current_preview_changes(vec![result]).unwrap().len(), 1);

    let last_write = fs::metadata(&source).unwrap().modified().unwrap();
    padded_video(&source, "fragmented-audio.mp4", length);
    fs::OpenOptions::new().write(true).open(&source).unwrap()
        .set_times(fs::FileTimes::new().set_modified(last_write)).unwrap();
    assert!(!f.db.connected_source_matches(&first.asset_id, &source).unwrap());
    assert!(f.db.complete_connected_preview_versioned(&f.paths, &source, preview.to_str().unwrap()).is_err()
        || cached_preview(&f.paths, &source).unwrap().is_none());
    f.db.scan_connection(&f.paths, &root).unwrap();
    let replaced = read();
    assert_eq!(replaced.asset_id, first.asset_id);
    assert_ne!(replaced.version, first.version);
    assert!((replaced.asset.duration.unwrap_or_default() - 1.28).abs() < 0.025);
    assert!(replaced.asset.thumb_path.is_none());
    assert_eq!(f.db.pending_connected_fingerprints("").unwrap(), [first.asset_id.clone()]);
    let confirmed = f.db.preview_asset_originals(&[first.asset_id]).unwrap().pop().unwrap();
    assert_eq!(confirmed.fingerprint, fingerprint(&source).unwrap());
    f.db.trash_asset_original_with(&confirmed, |path| { fs::remove_file(path)?; Ok(()) }).unwrap();
    assert!(!source.exists());
}

#[test]
fn scan_restores_large_originals_only_when_the_full_fingerprint_matches() {
    for from_trash in [true, false] {
        let f = Fixture::new();
        let folder = f.path.parent().unwrap().join("videos");
        fs::create_dir(&folder).unwrap();
        let source = folder.join("large.mp4");
        let saved = f.path.with_file_name("saved.mp4");
        let length = DEFERRED_FINGERPRINT_BYTES as u32 + 1024;
        padded_video(&source, "fragmented.mp4", length);
        let root = f.db.connect_directory(&folder, None).unwrap();
        let entries = || f.db.connection_entry_ids(Some(&root), None, None, 0, 100).unwrap();
        f.db.scan_connection(&f.paths, &root).unwrap();
        let first = f.db.resolve_connection_entries(&entries()).unwrap().pop().unwrap();
        let asset_id = first.asset_id;
        f.db.complete_connected_fingerprint(&asset_id).unwrap();
        let original = f.db.preview_asset_originals(std::slice::from_ref(&asset_id)).unwrap().pop().unwrap();
        if from_trash {
            f.db.trash_asset_original_with(&original, |path| { fs::rename(path, &saved)?; Ok(()) }).unwrap();
        } else {
            fs::rename(&source, &saved).unwrap();
            let missing = f.db.preview_asset_originals(std::slice::from_ref(&asset_id)).unwrap().pop().unwrap();
            assert!(missing.missing);
            assert_eq!(f.db.cleanup_missing_original(&missing).unwrap(), 1);
            let [_, _, ordinary] = connection_path_spellings(&source, &source);
            f.db.conn.lock().unwrap().execute("UPDATE assets SET store_path=?2 WHERE id=?1", params![asset_id, ordinary]).unwrap();
        }
        assert!(entries().is_empty());

        padded_video(&source, "fragmented-audio.mp4", length);
        let error = f.db.scan_connection(&f.paths, &root).unwrap_err();
        assert!(error.to_string().contains("原件校验不符"), "{error}");
        assert!(entries().is_empty());
        let conn = f.db.conn.lock().unwrap();
        let marked: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM trashed_asset_originals WHERE asset_id=?1 UNION ALL SELECT 1 FROM removed_missing_asset_originals WHERE asset_id=?1)", [&asset_id], |row| row.get(0)).unwrap();
        assert!(marked);
        drop(conn);

        fs::remove_file(&source).unwrap();
        fs::rename(&saved, &source).unwrap();
        f.db.scan_connection(&f.paths, &root).unwrap();
        let restored = f.db.resolve_connection_entries(&entries()).unwrap().pop().unwrap();
        assert_eq!(restored.asset_id, asset_id);
        assert!(restored.available);
        assert!(!restored.asset.library_hidden);
        assert!((restored.asset.duration.unwrap() - 0.4).abs() < 0.025);
        let current = f.db.preview_asset_originals(&[asset_id]).unwrap().pop().unwrap();
        assert_eq!(current.fingerprint, original.fingerprint);
        assert!(!current.missing);
    }
}

#[test]
#[ignore = "50-video local input throughput benchmark; run explicitly"]
fn benchmark_scan_fifty_large_videos() {
    let f = Fixture::new();
    let folder = f.path.parent().unwrap().join("benchmark");
    fs::create_dir(&folder).unwrap();
    let media: Vec<_> = (0..50).map(|i| {
        let path = folder.join(format!("video-{i:02}.mp4"));
        let mib = match i { 0 => 2048, 1 => 1024, _ => 100 + (i % 4) * 50 };
        padded_video(&path, "fragmented.mp4", mib * 1024 * 1024);
        path
    }).collect();
    let started = std::time::Instant::now();
    let root = f.db.connect_directory(&folder, None).unwrap();
    f.db.scan_connection(&f.paths, &root).unwrap();
    let ids = f.db.connection_entry_ids(Some(&root), None, None, 0, 100).unwrap();
    let entries = f.db.resolve_connection_entries(&ids).unwrap();
    let scan = started.elapsed();
    assert_eq!(entries.len(), 50);
    assert!(entries.iter().all(|entry| entry.asset.duration.is_some_and(|seconds| (seconds - 0.4).abs() < 0.025)));
    let started = std::time::Instant::now();
    for path in &media { fingerprint(path).unwrap(); }
    println!("50 videos: scan+list={scan:?}; former first-pass SHA-256 alone={:?}", started.elapsed());
}

#[test]
fn prepared_fingerprint_keeps_identity_and_rejects_a_later_file_version() {
    let f = Fixture::new();
    let prepared = Database::prepare_connected_file(&f.path).unwrap();
    let hash = prepared.hash.clone();
    let asset = f.db.index_prepared_connected_file(&f.paths, &f.path, None, prepared).unwrap();
    let stored: String = f.db.conn.lock().unwrap().query_row(
        "SELECT fingerprint FROM external_assets WHERE asset_id=?1", [&asset.id], |row| row.get(0)).unwrap();
    assert_eq!(stored, hash);
    let prepared = Database::prepare_connected_file(&f.path).unwrap();
    f.changed();
    assert!(f.db.index_prepared_connected_file(&f.paths, &f.path, None, prepared).is_err());
    let unchanged = f.db.get_asset(&asset.id).unwrap().unwrap();
    assert_eq!((unchanged.width, unchanged.height), (Some(10), Some(20)));
    assert_eq!(f.index().id, asset.id);
}

#[test]
fn prepared_fingerprint_rejects_same_size_change_within_one_second() {
    let f = Fixture::new();
    let source = f.path.with_extension("bmp");
    let first_time = std::time::UNIX_EPOCH + std::time::Duration::new(1_700_000_000, 100_000_000);
    image::RgbImage::from_pixel(20, 30, image::Rgb([250, 0, 0])).save(&source).unwrap();
    fs::File::options().write(true).open(&source).unwrap().set_modified(first_time).unwrap();
    let prepared = Database::prepare_connected_file(&source).unwrap();
    let size = fs::metadata(&source).unwrap().len();
    image::RgbImage::from_pixel(20, 30, image::Rgb([0, 0, 250])).save(&source).unwrap();
    fs::File::options().write(true).open(&source).unwrap().set_modified(first_time + std::time::Duration::from_millis(100)).unwrap();
    assert_eq!(size, fs::metadata(&source).unwrap().len());
    assert!(f.db.index_prepared_connected_file(&f.paths, &source, None, prepared).is_err());
    assert_eq!(f.db.count_assets(None).unwrap(), 0);
}

#[test]
fn path_lookup_indexes_preserve_registration_order_and_known_matching_identity() {
    let f = Fixture::new();
    let first = f.index();
    let ordinary = connection_path_spellings(&f.path, &f.path)[2].clone();
    {
        let conn = f.db.conn.lock().unwrap();
        conn.execute("UPDATE assets SET store_path=?2 WHERE id=?1", params![first.id,ordinary]).unwrap();
        conn.execute("INSERT INTO assets(id,name,ext,store_path,source) VALUES('duplicate','duplicate','png',?1,'external')", [f.path.to_str().unwrap()]).unwrap();
        conn.execute("INSERT INTO external_assets(asset_id,fingerprint) VALUES('duplicate',?1)", [fingerprint(&f.path).unwrap()]).unwrap();
        conn.execute("INSERT INTO assets(id,name,ext,store_path) VALUES('unrelated','unrelated','png','/unrelated')", []).unwrap();
    }
    assert_eq!(f.db.index_connected_file(&f.paths, &f.path, None).unwrap().id, first.id);
    assert_eq!(f.db.index_connected_file(&f.paths, &f.path, Some("duplicate")).unwrap().id, "duplicate");
    assert_eq!(f.db.index_connected_file(&f.paths, &f.path, Some("unrelated")).unwrap().id, first.id);
    assert_eq!(f.db.get_asset("unrelated").unwrap().unwrap().store_path.as_deref(), Some("/unrelated"));
    let preview = preview_with_index(&f.paths, Some(&f.db), &f.path).unwrap();
    assert_eq!(f.db.complete_connected_preview(&f.paths, &f.path, &preview).unwrap().unwrap().id, first.id);
    assert!(f.db.get_asset("duplicate").unwrap().unwrap().thumb_path.is_none());
}

#[test]
fn render_returns_usable_thumbnail_before_metadata_and_reopen_completes_cached_work() {
    let f = Fixture::new();
    let asset = f.index();
    let preview = preview_with_index(&f.paths, Some(&f.db), &f.path).unwrap();
    assert!(image::open(&preview).is_ok());
    assert!(f.db.get_asset(&asset.id).unwrap().unwrap().thumb_path.is_none());
    assert!(f.db.connected_preview_pending(&f.path, &preview).unwrap());
    let rendered_at = fs::metadata(&preview).unwrap().modified().unwrap();
    // A new connection sees the persisted pending state after an interrupted session.
    let reopened = Database::open(&f.paths.db).unwrap();
    assert_eq!(cached_preview(&f.paths, &f.path).unwrap(), Some(preview.clone()));
    let (completed, version) = reopened.complete_connected_preview_versioned(&f.paths, &f.path, &preview).unwrap().unwrap();
    assert_eq!(version, fingerprint(&f.path).unwrap());
    assert_eq!(completed.id, asset.id);
    assert_eq!(completed.phash, crate::media::phash::compute(&f.path).unwrap());
    assert_eq!(completed.colors, Some(serde_json::to_string(&crate::media::color::extract(&f.path, 5).unwrap()).unwrap()));
    assert!(!reopened.connected_preview_pending(&f.path, &preview).unwrap());
    assert!(reopened.complete_connected_preview(&f.paths, &f.path, &preview).unwrap().is_none());
    assert_eq!(fs::metadata(&preview).unwrap().modified().unwrap(), rendered_at);
}

#[test]
fn failed_metadata_stays_pending_and_warm_thumbnail_can_retry() {
    let f = Fixture::new();
    let asset = f.index();
    let preview = preview_with_index(&f.paths, Some(&f.db), &f.path).unwrap();
    f.db.conn.lock().unwrap().execute("UPDATE external_assets SET fingerprint='other-version' WHERE asset_id=?1", [&asset.id]).unwrap();
    assert!(f.db.complete_connected_preview(&f.paths, &f.path, &preview).is_err());
    assert!(f.db.connected_preview_pending(&f.path, &preview).unwrap());
    assert_eq!(cached_preview(&f.paths, &f.path).unwrap(), Some(preview.clone()));
    f.db.conn.lock().unwrap().execute("UPDATE external_assets SET fingerprint=?2 WHERE asset_id=?1", params![asset.id, fingerprint(&f.path).unwrap()]).unwrap();
    assert!(f.db.complete_connected_preview(&f.paths, &f.path, &preview).unwrap().is_some());
    assert!(!f.db.connected_preview_pending(&f.path, &preview).unwrap());
}

#[test]
fn video_metadata_sidecar_is_retained_until_the_preview_commit_succeeds() {
    let f = Fixture::new();
    let source = f.path.with_extension("mkv");
    fs::write(&source, b"metadata is supplied by the test sidecar").unwrap();
    let asset = f.db.index_connected_file(&f.paths, &source, None).unwrap();
    let folder = f.paths.root.join("external-previews");
    fs::create_dir_all(&folder).unwrap();
    let key = preview_key(&source, &fs::metadata(&source).unwrap()).unwrap();
    let preview = folder.join(format!("{key}.jpg"));
    image::RgbImage::new(16, 12).save(&preview).unwrap();
    let sidecar = preview.with_extension("json");
    fs::write(&sidecar, br#"{"ext":"mkv","width":320,"height":240,"size":40,"duration":1.2}"#).unwrap();
    let preview = preview.to_str().unwrap();
    f.db.conn.lock().unwrap().execute_batch(
        "CREATE TABLE preview_commit_check(asset_id TEXT REFERENCES assets(id) DEFERRABLE INITIALLY DEFERRED);
         CREATE TRIGGER reject_preview_commit AFTER UPDATE OF thumb_path ON assets BEGIN
             INSERT INTO preview_commit_check VALUES ('missing-asset');
         END;",
    ).unwrap();
    assert!(f.db.complete_connected_preview(&f.paths, &source, preview).is_err());
    assert!(sidecar.is_file());
    assert!(f.db.get_asset(&asset.id).unwrap().unwrap().thumb_path.is_none());

    f.db.conn.lock().unwrap().execute_batch("DROP TRIGGER reject_preview_commit;").unwrap();
    let completed = f.db.complete_connected_preview(&f.paths, &source, preview).unwrap().unwrap();
    assert_eq!((completed.width, completed.height, completed.duration), (Some(320), Some(240), Some(1.2)));
    assert_eq!(completed.thumb_path.as_deref(), Some(preview));
    assert!(!sidecar.exists());
    assert!(Path::new(preview).is_file());
    assert!(f.db.complete_connected_preview(&f.paths, &source, preview).unwrap().is_none());
}

#[test]
fn an_existing_thumbnail_with_missing_analysis_is_completed_on_a_warm_visit() {
    let f = Fixture::new();
    let asset = f.index();
    let completed = f.db.ensure_connected_preview(&f.paths, &asset.id).unwrap().unwrap();
    let preview = completed.thumb_path.unwrap();
    f.db.conn.lock().unwrap().execute("UPDATE assets SET phash=NULL,colors=NULL WHERE id=?1", [&asset.id]).unwrap();
    assert!(f.db.connected_preview_pending(&f.path, &preview).unwrap());
    let refreshed = f.db.complete_connected_preview(&f.paths, &f.path, &preview).unwrap().unwrap();
    assert!(refreshed.colors.is_some() && refreshed.phash.is_some());
}

#[test]
fn uppercase_psd_and_svg_accept_cached_previews_without_raster_analysis() {
    // A valid flat 1x1 RGB PSD with raw planar pixels and no optional sections.
    let mut psd = b"8BPS".to_vec();
    psd.extend_from_slice(&1u16.to_be_bytes());
    psd.extend_from_slice(&[0; 6]);
    psd.extend_from_slice(&3u16.to_be_bytes());
    psd.extend_from_slice(&1u32.to_be_bytes());
    psd.extend_from_slice(&1u32.to_be_bytes());
    psd.extend_from_slice(&8u16.to_be_bytes());
    psd.extend_from_slice(&3u16.to_be_bytes());
    psd.extend_from_slice(&[0; 12]);
    psd.extend_from_slice(&0u16.to_be_bytes());
    psd.extend_from_slice(&[255, 0, 0]);
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="red"/></svg>"#;
    for (extension, bytes) in [("PSD", psd.as_slice()), ("SVG", svg.as_slice())] {
        let f = Fixture::new();
        let source = f.path.with_extension(extension);
        fs::write(&source, bytes).unwrap();
        assert!(image::open(&source).is_err(), "this must exercise the decoder-failure fallback");
        let asset = f.db.index_connected_file(&f.paths, &source, None).unwrap();
        let folder = f.paths.root.join("external-previews");
        fs::create_dir_all(&folder).unwrap();
        let preview = folder.join(format!("{}.jpg", preview_key(&source, &fs::metadata(&source).unwrap()).unwrap()));
        // Model a thumbnail supplied by the existing Windows Shell cache.
        image::RgbImage::from_pixel(1, 1, image::Rgb([255, 0, 0])).save(&preview).unwrap();
        let preview = preview.to_str().unwrap();
        assert!(f.db.connected_preview_pending(&source, preview).unwrap());
        let (completed, version) = f.db.complete_connected_preview_versioned(&f.paths, &source, preview).unwrap().unwrap();
        assert_eq!(completed.id, asset.id);
        assert_eq!(completed.thumb_path.as_deref(), Some(preview));
        assert_eq!(version, fingerprint(&source).unwrap());
        assert!(completed.phash.is_none() && completed.colors.is_none());
        assert!(!f.db.connected_preview_pending(&source, preview).unwrap());
        assert!(f.db.complete_connected_preview(&f.paths, &source, preview).unwrap().is_none());
    }
}

#[test]
fn delayed_preview_events_drop_reindexed_replaced_or_removed_assets() {
    let f = Fixture::new();
    let asset = f.index();
    let preview = preview_with_index(&f.paths, Some(&f.db), &f.path).unwrap();
    let completed = f.db.complete_connected_preview_versioned(&f.paths, &f.path, &preview).unwrap().unwrap();
    assert_eq!(f.db.current_preview_changes(vec![completed.clone()]).unwrap().len(), 1);
    f.db.conn.lock().unwrap().execute("UPDATE external_assets SET fingerprint='new-same-second-version' WHERE asset_id=?1", [&asset.id]).unwrap();
    assert!(f.db.current_preview_changes(vec![completed.clone()]).unwrap().is_empty());
    f.db.conn.lock().unwrap().execute("UPDATE external_assets SET fingerprint=?2 WHERE asset_id=?1", params![asset.id,completed.1]).unwrap();
    f.db.conn.lock().unwrap().execute("UPDATE assets SET thumb_path=NULL WHERE id=?1", [&asset.id]).unwrap();
    assert!(f.db.current_preview_changes(vec![completed.clone()]).unwrap().is_empty());
    f.db.conn.lock().unwrap().execute("DELETE FROM assets WHERE id=?1", [&asset.id]).unwrap();
    assert!(f.db.current_preview_changes(vec![completed]).unwrap().is_empty());
}

#[test]
#[ignore = "isolated image benchmark; run explicitly with --ignored --nocapture"]
fn benchmark_connected_preview_stages() {
    let f = Fixture::new();
    image::RgbImage::from_fn(2048, 1536, |x, y| image::Rgb([(x % 251) as u8, (y % 241) as u8, ((x + y) % 239) as u8])).save(&f.path).unwrap();
    let start = std::time::Instant::now();
    let asset = f.index();
    let index_ms = start.elapsed().as_millis();
    let start = std::time::Instant::now();
    let preview = preview_with_index(&f.paths, Some(&f.db), &f.path).unwrap();
    let render_ms = start.elapsed().as_millis();
    assert!(f.db.get_asset(&asset.id).unwrap().unwrap().thumb_path.is_none());
    let start = std::time::Instant::now();
    f.db.complete_connected_preview(&f.paths, &f.path, &preview).unwrap().unwrap();
    let completion_ms = start.elapsed().as_millis();
    let start = std::time::Instant::now();
    for _ in 0..100 { assert_eq!(cached_preview(&f.paths, &f.path).unwrap().as_deref(), Some(preview.as_str())); }
    let warm_100_ms = start.elapsed().as_millis();
    println!("preview_benchmark {}", serde_json::json!({"width":2048,"height":1536,"index_ms":index_ms,"render_ms":render_ms,"completion_ms":completion_ms,"warm_cache_100_ms":warm_100_ms}));
}

#[test]
fn connected_preview_is_demand_generated_and_unchanged_index_keeps_it() {
    let f = Fixture::new();
    let initial = f.index();
    let completed =
        f.db.ensure_connected_preview(&f.paths, &initial.id)
            .unwrap()
            .unwrap();
    assert!(Path::new(completed.thumb_path.as_deref().unwrap()).is_file());
    assert!(completed.colors.is_some());
    assert!(completed.phash.is_some());
    let before = fs::metadata(completed.thumb_path.as_ref().unwrap())
        .unwrap()
        .modified()
        .unwrap();
    let again = f.index();
    assert_eq!(again.id, initial.id);
    assert_eq!(again.thumb_path, completed.thumb_path);
    assert_eq!(again.colors, completed.colors);
    assert_eq!(again.phash, completed.phash);
    let cached =
        f.db.ensure_connected_preview(&f.paths, &initial.id)
            .unwrap()
            .unwrap();
    assert_eq!(cached.thumb_path, completed.thumb_path);
    assert_eq!(
        fs::metadata(cached.thumb_path.unwrap())
            .unwrap()
            .modified()
            .unwrap(),
        before
    );
}

#[test]
fn changed_original_keeps_identity_user_records_and_rejects_old_preview() {
    let f = Fixture::new();
    let initial = f.index();
    let completed =
        f.db.ensure_connected_preview(&f.paths, &initial.id)
            .unwrap()
            .unwrap();
    {
        let conn = f.db.conn.lock().unwrap();
        conn.execute("INSERT INTO analyses(id,asset_id,kind,payload) VALUES('my-notes',?1,'caption','user text')", [&initial.id]).unwrap();
        conn.execute("INSERT INTO tags(id,name) VALUES('my-tag','手动')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO asset_tags(asset_id,tag_id,origin) VALUES(?1,'my-tag','manual')",
            [&initial.id],
        )
        .unwrap();
    }
    f.changed();
    let changed = f.index();
    assert_eq!(changed.id, initial.id);
    assert_eq!((changed.width, changed.height), (Some(40), Some(70)));
    assert!(changed.thumb_path.is_none());
    assert!(changed.colors.is_none());
    assert!(changed.phash.is_none());
    {
        let conn = f.db.conn.lock().unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT payload FROM analyses WHERE asset_id=?1",
                [&initial.id],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "user text"
        );
        assert_eq!(
            conn.query_row(
                "SELECT origin FROM asset_tags WHERE asset_id=?1",
                [&initial.id],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "manual"
        );
    }
    assert!(f
        .db
        .complete_connected_preview(&f.paths, &f.path, completed.thumb_path.as_deref().unwrap())
        .is_err());
    let refreshed =
        f.db.ensure_connected_preview(&f.paths, &changed.id)
            .unwrap()
            .unwrap();
    assert_ne!(refreshed.thumb_path, completed.thumb_path);
    assert_ne!(refreshed.colors, completed.colors);
}

#[test]
fn changed_original_requeues_classification_only_when_enabled() {
    let f = Fixture::new();
    let initial = f.index();
    f.db.set_local_enabled(true).unwrap();
    assert_eq!(
        f.db.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM local_auto_classification_pending",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    f.index();
    assert_eq!(
        f.db.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM local_auto_classification_pending",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    f.changed();
    f.index();
    assert_eq!(
        f.db.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT asset_id FROM local_auto_classification_pending",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
        initial.id
    );
    f.db.set_local_enabled(false).unwrap();
    image::RgbImage::from_pixel(80, 90, image::Rgb([20, 240, 20]))
        .save(&f.path)
        .unwrap();
    f.index();
    assert_eq!(
        f.db.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM local_auto_classification_pending",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}

#[test]
fn heic_connection_defers_conversion_until_preview_is_requested() {
    use crate::core::catalog_browser::CatalogFilter;
    for ext in ["heic", "HEIF", "HEIC"] {
        let f = Fixture::new();
        let dir = f.path.parent().unwrap().join("phone");
        fs::create_dir(&dir).unwrap();
        let source = dir.join(format!("photo.{ext}"));
        let bytes = include_bytes!("../../tests/fixtures/heic/rgb-strips-96.heic");
        fs::write(&source, bytes).unwrap();
        let folder = f.db.connect_directory(&dir, None).unwrap();
        f.db.scan_connection(&f.paths, &folder).unwrap();
        let ids = f.db.connection_entry_ids(Some(&folder), None, Some("images"), 0, 10).unwrap();
        assert_eq!(ids.len(), 1);
        let asset = f.db.read_connection_entries(&ids).unwrap().pop().unwrap().asset;
        assert_eq!(asset.ext, Some(ext.to_ascii_lowercase()));
        assert!(asset.thumb_path.is_none());
        // Also exercise old databases retaining the supplied spelling.
        f.db.conn.lock().unwrap().execute("UPDATE assets SET ext=?1 WHERE id=?2", rusqlite::params![ext,asset.id]).unwrap();
        for media in ["all", "images"] {
            let filter = CatalogFilter { kind:"all".into(), media:media.into(), ..Default::default() };
            assert_eq!(f.db.catalog_ids(&filter, 0, 10).unwrap(), vec![asset.id.clone()]);
            assert_eq!(f.db.catalog_overview(&filter,None).unwrap().total, 1);
            assert_eq!(f.db.connection_folders(None,Some(media)).unwrap()[0].count, 1);
        }
        let preview = f.db.ensure_connected_preview(&f.paths,&asset.id).unwrap().unwrap();
        assert_eq!((preview.width, preview.height), (Some(96), Some(32)));
        assert!(image::open(preview.thumb_path.unwrap()).is_ok());
        assert_eq!(preview.store_path, asset.store_path);
        assert_eq!(preview.id, asset.id);
        assert!(preview.ext.unwrap().eq_ignore_ascii_case(ext));
        assert_eq!(fs::read(source).unwrap(),bytes);
    }
}

#[test]
fn lazy_heic_reference_can_be_used_before_thumbnail_request() {
    let f = Fixture::new();
    let source = f.path.with_extension("heic");
    fs::write(
        &source,
        include_bytes!("../../tests/fixtures/heic/rgb-strips-96.heic"),
    )
    .unwrap();
    let asset = f.db.index_connected_file(&f.paths, &source, None).unwrap();
    assert!(asset.thumb_path.is_none());
    let resolved =
        f.db.resolve_external_image_paths(&[source.to_string_lossy().into_owned()])
            .unwrap();
    assert_ne!(Path::new(&resolved[0]), source);
    assert_eq!(image::image_dimensions(&resolved[0]).unwrap(), (96, 32));
    assert!(f
        .db
        .get_asset(&asset.id)
        .unwrap()
        .unwrap()
        .thumb_path
        .is_none());
}

#[test]
fn video_connection_does_not_start_a_decoder_or_create_a_poster() {
    let f = Fixture::new();
    let source = f.path.with_extension("mp4");
    fs::write(&source, b"not decoded during indexing").unwrap();
    let asset = f.db.index_connected_file(&f.paths, &source, None).unwrap();
    assert_eq!(asset.ext.as_deref(), Some("mp4"));
    assert_eq!(asset.width, Some(0));
    assert!(asset.thumb_path.is_none());
    assert!(!f.paths.root.join("external-previews").exists());
}

#[test]
fn svg_connection_keeps_direct_browser_preview_without_raster_work() {
    let f = Fixture::new();
    let source = f.path.with_extension("svg");
    fs::write(&source, br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"><rect width="10" height="20" fill="red"/></svg>"#).unwrap();
    let asset = f.db.index_connected_file(&f.paths, &source, None).unwrap();
    assert_eq!(asset.thumb_path.as_deref(), source.to_str());
    assert!(!f.paths.root.join("external-previews").exists());
}

#[test]
fn managed_original_can_refresh_in_place_without_becoming_external() {
    let f = Fixture::new();
    let managed = crate::core::ingest::ingest_new_file(&f.paths, &f.db, &f.path).unwrap();
    let source = Path::new(managed.store_path.as_deref().unwrap());
    assert_eq!(
        f.db.index_connected_file(&f.paths, source, None)
            .unwrap()
            .id,
        managed.id
    );
    image::RgbImage::from_pixel(100, 200, image::Rgb([20, 240, 30]))
        .save(source)
        .unwrap();
    let changed = f.db.index_connected_file(&f.paths, source, None).unwrap();
    assert_eq!(changed.id, managed.id);
    assert_eq!((changed.width, changed.height), (Some(100), Some(200)));
    assert!(changed.thumb_path.is_none());
    assert!(!f.db.is_external_asset(&managed.id).unwrap());
}

#[cfg(target_os = "windows")]
#[test]
fn legacy_ordinary_managed_path_matches_canonical_scan_and_completes_preview() {
    let f = Fixture::new();
    let managed = crate::core::ingest::ingest_new_file(&f.paths, &f.db, &f.path).unwrap();
    let canonical = fs::canonicalize(managed.store_path.as_deref().unwrap()).unwrap();
    let ordinary = connection_path_spellings(&canonical, &canonical)[2].clone();
    assert_ne!(ordinary, canonical.to_string_lossy());
    f.db.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE assets SET store_path=?2,origin_path=?2 WHERE id=?1",
            params![managed.id, ordinary],
        )
        .unwrap();
    // The scanner supplies canonical paths even when the original row predates them.
    let indexed =
        f.db.index_connected_file(&f.paths, &canonical, None)
            .unwrap();
    assert_eq!(indexed.id, managed.id);
    assert_eq!(indexed.store_path.as_deref(), Some(ordinary.as_str()));
    image::RgbImage::from_pixel(130, 170, image::Rgb([220, 40, 20]))
        .save(&canonical)
        .unwrap();
    let changed =
        f.db.index_connected_file(&f.paths, &canonical, None)
            .unwrap();
    assert_eq!(changed.id, managed.id);
    assert!(changed.thumb_path.is_none());
    let preview = preview_with_index(&f.paths, Some(&f.db), &canonical).unwrap();
    assert!(f
        .db
        .connected_preview_pending(&canonical, &preview)
        .unwrap());
    assert!(f
        .db
        .connected_preview_pending(Path::new(&ordinary), &preview)
        .unwrap());
    let complete =
        f.db.ensure_connected_preview(&f.paths, &managed.id)
            .unwrap()
            .unwrap();
    assert_eq!(complete.thumb_path.as_deref(), Some(preview.as_str()));
    assert_eq!((complete.width, complete.height), (Some(130), Some(170)));
    assert_eq!(complete.store_path.as_deref(), Some(ordinary.as_str()));
    assert_eq!(complete.origin_path.as_deref(), Some(ordinary.as_str()));
    assert!(!f
        .db
        .connected_preview_pending(&canonical, &preview)
        .unwrap());
    assert_eq!(f.db.count_assets(None).unwrap(), 1);
    assert!(!f.db.is_external_asset(&managed.id).unwrap());
}

#[cfg(target_os = "windows")]
#[test]
fn ordinary_unc_spelling_is_preserved_for_matching() {
    let canonical = Path::new(r"\\?\UNC\server\share\photo.png");
    assert_eq!(
        connection_path_spellings(canonical, canonical)[2],
        r"\\server\share\photo.png"
    );
}
