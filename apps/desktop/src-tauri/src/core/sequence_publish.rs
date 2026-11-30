//! Per-attempt filesystem publication paired with the asset SQLite transaction.
use super::{AppResult, Database, LibraryPaths};
use crate::core::external_files::fingerprint;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
struct Manifest {
    id: String,
    nonce: String,
    original: PathBuf,
    thumbnail: PathBuf,
}

pub(super) struct Publication {
    entry: Manifest,
    journal: PathBuf,
    original_published: bool,
    thumbnail_published: bool,
}

fn temp_for(target: &Path, nonce: &str) -> PathBuf {
    target
        .parent()
        .expect("managed media parent")
        .join(format!(".seq-publish-{nonce}"))
        .join(target.file_name().unwrap())
}
fn remove_dir(path: &Path) -> std::io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}
fn valid_id(id: &str) -> bool {
    id.strip_prefix("sequence-ref-")
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        || id.strip_prefix("sequence-").is_some_and(|s| {
            (s.len() == 26 || s.len() == 32) && s.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}
impl Publication {
    pub(super) fn begin(paths: &LibraryPaths, id: &str, original: &Path) -> AppResult<Self> {
        if !valid_id(id) {
            return Err(crate::error::AppError::Media("序列素材标识无效".into()));
        }
        let entry = Manifest {
            id: id.into(),
            nonce: ulid::Ulid::new().to_string(),
            original: original.into(),
            thumbnail: paths.thumb_path(id),
        };
        let directory = paths.root.join(".sequence-publish");
        fs::create_dir_all(&directory)?;
        let journal = directory.join(format!("{}.json", entry.nonce));
        let mut tmp = tempfile::NamedTempFile::new_in(&directory)?;
        tmp.write_all(&serde_json::to_vec(&entry)?)?;
        tmp.as_file().sync_all()?;
        tmp.persist_noclobber(&journal).map_err(|e| e.error)?;
        let result = Self {
            entry,
            journal,
            original_published: false,
            thumbnail_published: false,
        };
        fs::create_dir_all(result.original_stage().parent().unwrap())?;
        fs::create_dir_all(result.thumb_stage().parent().unwrap())?;
        Ok(result)
    }
    pub(super) fn original_stage(&self) -> PathBuf {
        temp_for(&self.entry.original, &self.entry.nonce)
    }
    pub(super) fn thumb_stage(&self) -> PathBuf {
        temp_for(&self.entry.thumbnail, &self.entry.nonce)
    }
    fn publish_one(stage: &Path, target: &Path) -> AppResult<()> {
        if target.try_exists()? {
            return Err(
                std::io::Error::new(std::io::ErrorKind::AlreadyExists, "素材文件已存在").into(),
            );
        }
        let mut intent = fs::File::create_new(stage.with_extension("intent"))?;
        intent.write_all(fingerprint(stage)?.as_bytes())?;
        intent.sync_all()?;
        match fs::hard_link(stage, target) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(e.into()),
            // FAT/network volumes can lack hard links. A no-clobber rename on the same volume
            // also publishes a whole file; the original staged bytes remain as recovery evidence.
            Err(_) => {
                let mut copy = tempfile::NamedTempFile::new_in(stage.parent().unwrap())?;
                std::io::copy(&mut fs::File::open(stage)?, copy.as_file_mut())?;
                copy.as_file().sync_all()?;
                copy.persist_noclobber(target).map_err(|e| e.error)?;
                Ok(())
            }
        }
    }
    pub(super) fn publish(&mut self) -> AppResult<()> {
        Self::publish_one(&self.original_stage(), &self.entry.original)?;
        self.original_published = true;
        if self.thumb_stage().is_file() {
            Self::publish_one(&self.thumb_stage(), &self.entry.thumbnail)?;
            self.thumbnail_published = true;
        }
        #[cfg(test)]
        if let Some(marker) = std::env::var_os("BOWERBIRD_TEST_PAUSE_PUBLISHED") {
            fs::write(marker, b"published")?;
            loop {
                std::thread::park();
            }
        }
        Ok(())
    }
    fn clean_staging(&self) -> AppResult<()> {
        remove_dir(self.original_stage().parent().unwrap())?;
        remove_dir(self.thumb_stage().parent().unwrap())?;
        fs::remove_file(&self.journal)?;
        Ok(())
    }
    pub(super) fn finish(&mut self, committed: bool) -> AppResult<()> {
        if !committed {
            if self.original_published {
                fs::remove_file(&self.entry.original)?;
            }
            if self.thumbnail_published {
                fs::remove_file(&self.entry.thumbnail)?;
            }
        }
        self.clean_staging()
    }
    fn remove_uncommitted(stage: &Path, target: &Path) -> AppResult<()> {
        if stage.with_extension("intent").is_file()
            && stage.is_file()
            && target.is_file()
            && fs::read_to_string(stage.with_extension("intent"))? == fingerprint(target)?
        {
            fs::remove_file(target)?;
        }
        Ok(())
    }
}

pub(crate) fn recover(db: &Database, paths: &LibraryPaths) -> AppResult<()> {
    let dir = paths.root.join(".sequence-publish");
    if !dir.is_dir() {
        return Ok(());
    }
    for item in fs::read_dir(dir)? {
        let journal = item?.path();
        if journal.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let entry: Manifest = serde_json::from_slice(&fs::read(&journal)?)?;
        if !valid_id(&entry.id)
            || entry.nonce.parse::<ulid::Ulid>().is_err()
            || journal.file_stem().and_then(|s| s.to_str()) != Some(&entry.nonce)
            || entry.thumbnail != paths.thumb_path(&entry.id)
            || entry.original.file_name().and_then(|s| s.to_str())
                != Some(&format!("{}.mp4", entry.id))
        {
            continue;
        }
        let Some(parent) = entry.original.parent() else {
            continue;
        };
        if paths.managed_file_root(parent).is_none()
            && parent != paths.root.join(".sequence-references")
        {
            continue;
        }
        let pending = Publication {
            entry,
            journal,
            original_published: false,
            thumbnail_published: false,
        };
        if db.get_asset(&pending.entry.id)?.is_none() {
            Publication::remove_uncommitted(&pending.original_stage(), &pending.entry.original)?;
            Publication::remove_uncommitted(&pending.thumb_stage(), &pending.entry.thumbnail)?;
        }
        pending.clean_staging()?;
    }
    Ok(())
}
