use std::path::{Path, PathBuf};

pub(crate) struct VolumeIdentity {
    pub volume_id: String,
    pub relative_path: String,
}

pub(crate) struct MountedVolume {
    pub volume_id: String,
    pub mount_root: PathBuf,
}

fn windows_field<'a>(id: &'a str, field: &str) -> Option<&'a str> {
    id.strip_prefix("win:")?
        .split(';')
        .filter_map(|part| part.split_once('='))
        .find_map(|(key, value)| (key == field && !value.is_empty()).then_some(value))
}

fn windows_serial(id: &str) -> Option<u32> {
    let field = windows_field(id, "serial")?;
    let serial = u32::from_str_radix(field, 16).ok()?;
    (field.len() == 8 && serial != 0).then_some(serial)
}

pub(crate) fn exact_volume_match(stored: &str, current: &str) -> bool {
    windows_field(stored, "guid")
        .zip(windows_field(current, "guid"))
        .is_some_and(|(left, right)| left.eq_ignore_ascii_case(right))
        || (stored
            .strip_prefix("mac:uuid=")
            .is_some_and(|uuid| !uuid.is_empty())
            && stored == current)
}

pub(crate) fn match_volume_candidates<'a>(
    stored_volume_id: &str,
    mounted: &'a [MountedVolume],
) -> Vec<&'a MountedVolume> {
    let mut exact = mounted
        .iter()
        .filter(|volume| exact_volume_match(stored_volume_id, &volume.volume_id));
    if let Some(candidate) = exact.next() {
        return if exact.next().is_none() {
            vec![candidate]
        } else {
            Vec::new()
        };
    }
    let Some(serial) = windows_serial(stored_volume_id) else {
        return Vec::new();
    };
    let mut fallback = mounted
        .iter()
        .filter(|volume| windows_serial(&volume.volume_id) == Some(serial));
    match (fallback.next(), fallback.next()) {
        (Some(candidate), None) => vec![candidate],
        _ => Vec::new(),
    }
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn relative_path(path: &Path) -> Option<String> {
    use std::path::Component;

    path.components()
        .map(|part| match part {
            Component::Normal(name) => name.to_str(),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()
        .map(|parts| parts.join("/"))
}

#[cfg(target_os = "windows")]
mod platform {
    use super::{relative_path, MountedVolume, VolumeIdentity};
    use crate::core::folder_connections::registered_path_spelling;
    use std::{
        ffi::OsString,
        fs,
        os::windows::ffi::{OsStrExt, OsStringExt},
        path::{Path, PathBuf, Prefix},
    };
    use windows::{
        core::PCWSTR,
        Win32::Storage::FileSystem::{
            FindFirstVolumeW, FindNextVolumeW, FindVolumeClose, GetDriveTypeW,
            GetVolumeInformationW, GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
            GetVolumePathNamesForVolumeNameW,
        },
    };

    // The maximum extended-length Windows path is 32,767 UTF-16 code units.
    const PATH_CAPACITY: usize = 32_768;
    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;

    fn wide_prefix(buffer: &[u16]) -> &[u16] {
        buffer.split(|unit| *unit == 0).next().unwrap_or_default()
    }

    fn volume_id(mount_root: PCWSTR) -> Option<String> {
        if !matches!(
            unsafe { GetDriveTypeW(mount_root) },
            DRIVE_FIXED | DRIVE_REMOVABLE
        ) {
            return None;
        }
        let mut volume_name = [0; 64];
        let guid = unsafe { GetVolumeNameForVolumeMountPointW(mount_root, &mut volume_name) }
            .ok()
            .and_then(|()| {
                let name = String::from_utf16(wide_prefix(&volume_name)).ok()?;
                let name = name.to_ascii_lowercase();
                let guid = name.strip_prefix(r"\\?\volume{")?.strip_suffix("}\\")?;
                (!guid.is_empty()).then(|| guid.to_owned())
            });
        let mut serial = 0;
        if unsafe { GetVolumeInformationW(mount_root, None, Some(&mut serial), None, None, None) }
            .is_err()
        {
            serial = 0;
        }
        match (guid, serial) {
            (Some(guid), 0) => Some(format!("win:guid={guid}")),
            (Some(guid), serial) => Some(format!("win:guid={guid};serial={serial:08x}")),
            (None, 0) => None,
            (None, serial) => Some(format!("win:serial={serial:08x}")),
        }
    }

    pub(super) fn inspect_path(path: &Path) -> Option<VolumeIdentity> {
        use std::path::Component;

        let canonical = fs::canonicalize(path).ok()?;
        if matches!(canonical.components().next(), Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..)))
            || !canonical.is_dir()
        {
            return None;
        }
        let wide: Vec<_> = canonical.as_os_str().encode_wide().chain([0]).collect();
        let verbatim_prefix = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
        let plain = wide.strip_prefix(&verbatim_prefix).unwrap_or(&wide);
        let mut mount = vec![0; PATH_CAPACITY];
        unsafe { GetVolumePathNameW(PCWSTR(plain.as_ptr()), &mut mount) }.ok()?;
        let volume_id = volume_id(PCWSTR(mount.as_ptr()))?;
        let mount_root =
            fs::canonicalize(PathBuf::from(OsString::from_wide(wide_prefix(&mount)))).ok()?;
        Some(VolumeIdentity {
            volume_id,
            relative_path: relative_path(canonical.strip_prefix(mount_root).ok()?)?,
        })
    }

    fn mount_paths(name: PCWSTR) -> Option<Vec<u16>> {
        let mut needed = 0;
        let mut paths = vec![0; PATH_CAPACITY];
        if unsafe { GetVolumePathNamesForVolumeNameW(name, Some(&mut paths), &mut needed) }.is_err()
        {
            if needed as usize <= paths.len() {
                return None;
            }
            paths.resize(needed as usize, 0);
            unsafe { GetVolumePathNamesForVolumeNameW(name, Some(&mut paths), &mut needed) }
                .ok()?;
        }
        Some(paths)
    }

    pub(super) fn mounted_local_volumes() -> Vec<MountedVolume> {
        let mut volumes = Vec::new();
        let mut volume_name = [0; 64];
        let Ok(search) = (unsafe { FindFirstVolumeW(&mut volume_name) }) else {
            return volumes;
        };
        loop {
            if let Some(paths) = mount_paths(PCWSTR(volume_name.as_ptr())) {
                let mut paths: Vec<_> = paths
                    .split_inclusive(|unit| *unit == 0)
                    .take_while(|path| path.len() > 1)
                    .collect();
                // The enumeration groups mount points by volume. Prefer a drive
                // root when available so aliases don't create serial ambiguity.
                paths.sort_by_key(|path| path.len());
                if let Some(volume) = paths.into_iter().find_map(|path| {
                    let mount_root = registered_path_spelling(Path::new(&OsString::from_wide(
                        wide_prefix(path),
                    )));
                    let volume_id = volume_id(PCWSTR(path.as_ptr()))?;
                    fs::read_dir(&mount_root).ok()?;
                    Some(MountedVolume {
                        volume_id,
                        mount_root,
                    })
                }) {
                    volumes.push(volume);
                }
            }
            if unsafe { FindNextVolumeW(search, &mut volume_name) }.is_err() {
                break;
            }
        }
        let _ = unsafe { FindVolumeClose(search) };
        volumes
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{relative_path, MountedVolume, VolumeIdentity};
    use crate::core::folder_connections::registered_path_spelling;
    use std::{
        ffi::{c_char, c_int, c_void, CString, OsStr},
        fs,
        mem::{size_of, MaybeUninit},
        os::unix::{ffi::OsStrExt, fs::MetadataExt},
        path::{Path, PathBuf},
        ptr,
    };

    const MNT_LOCAL: u32 = 0x0000_1000;
    const MNT_NOWAIT: c_int = 2;
    const ATTR_VOL_UUID: u32 = 0x0004_0000;
    const ATTR_VOL_INFO: u32 = 0x8000_0000;

    // Darwin's 64-bit inode ABI (bsd/sys/mount.h and bsd/sys/attr.h).
    #[repr(C)]
    struct StatFs {
        bsize: u32,
        iosize: i32,
        blocks: u64,
        bfree: u64,
        bavail: u64,
        files: u64,
        ffree: u64,
        fsid: [i32; 2],
        owner: u32,
        kind: u32,
        flags: u32,
        subtype: u32,
        fstypename: [u8; 16],
        mntonname: [u8; 1024],
        mntfromname: [u8; 1024],
        reserved: [u32; 8],
    }

    #[repr(C)]
    struct AttrList {
        bitmap_count: u16,
        reserved: u16,
        common: u32,
        volume: u32,
        directory: u32,
        file: u32,
        fork: u32,
    }

    #[repr(C)]
    struct VolumeUuid {
        length: u32,
        uuid: [u8; 16],
    }

    extern "C" {
        #[cfg_attr(target_arch = "x86_64", link_name = "statfs$INODE64")]
        fn statfs(path: *const c_char, output: *mut StatFs) -> c_int;
        #[cfg_attr(target_arch = "x86_64", link_name = "getfsstat$INODE64")]
        fn getfsstat(output: *mut StatFs, size: c_int, flags: c_int) -> c_int;
        fn getattrlist(
            path: *const c_char,
            attributes: *mut AttrList,
            buffer: *mut c_void,
            size: usize,
            options: u64,
        ) -> c_int;
    }

    fn mount_root(stat: &StatFs) -> Option<PathBuf> {
        if stat.flags & MNT_LOCAL == 0 {
            return None;
        }
        let length = stat.mntonname.iter().position(|&byte| byte == 0)?;
        let path = Path::new(OsStr::from_bytes(&stat.mntonname[..length]));
        path.is_absolute().then(|| registered_path_spelling(path))
    }

    fn volume_id(root: &Path) -> Option<String> {
        let path = CString::new(root.as_os_str().as_bytes()).ok()?;
        let mut attributes = AttrList {
            bitmap_count: 5,
            reserved: 0,
            common: 0,
            volume: ATTR_VOL_INFO | ATTR_VOL_UUID,
            directory: 0,
            file: 0,
            fork: 0,
        };
        let mut data = VolumeUuid {
            length: 0,
            uuid: [0; 16],
        };
        if unsafe {
            getattrlist(
                path.as_ptr(),
                &mut attributes,
                (&mut data as *mut VolumeUuid).cast(),
                size_of::<VolumeUuid>(),
                0,
            )
        } != 0
            || data.length as usize != size_of::<VolumeUuid>()
            || data.uuid == [0; 16]
        {
            return None;
        }
        Some(format!("mac:uuid={:032x}", u128::from_be_bytes(data.uuid)))
    }

    pub(super) fn inspect_path(path: &Path) -> Option<VolumeIdentity> {
        let canonical = fs::canonicalize(path).ok()?;
        let metadata = fs::metadata(&canonical).ok()?;
        if !metadata.is_dir() {
            return None;
        }
        let name = CString::new(canonical.as_os_str().as_bytes()).ok()?;
        let mut stat = MaybeUninit::<StatFs>::zeroed();
        if unsafe { statfs(name.as_ptr(), stat.as_mut_ptr()) } != 0 {
            return None;
        }
        let root = fs::canonicalize(mount_root(&unsafe { stat.assume_init() })?).ok()?;
        let suffix = if let Ok(suffix) = canonical.strip_prefix(&root) {
            suffix
        } else {
            // APFS firmlinks (e.g. /Users) can expose the same directory
            // outside the spelling of the Data volume's mount point.
            let suffix = canonical.strip_prefix("/").ok()?;
            let under_mount = fs::metadata(root.join(suffix)).ok()?;
            if (metadata.dev(), metadata.ino()) != (under_mount.dev(), under_mount.ino()) {
                return None;
            }
            suffix
        };
        Some(VolumeIdentity {
            volume_id: volume_id(&root)?,
            relative_path: relative_path(suffix)?,
        })
    }

    pub(super) fn mounted_local_volumes() -> Vec<MountedVolume> {
        let count = unsafe { getfsstat(ptr::null_mut(), 0, MNT_NOWAIT) };
        if count <= 0 {
            return Vec::new();
        }
        let capacity = count as usize + 16;
        let Ok(size) = c_int::try_from(capacity * size_of::<StatFs>()) else {
            return Vec::new();
        };
        let mut stats = Vec::<MaybeUninit<StatFs>>::with_capacity(capacity);
        let count = unsafe { getfsstat(stats.as_mut_ptr().cast(), size, MNT_NOWAIT) };
        // Retry at the next poll if the list grew past the buffer.
        if count < 0 || count as usize >= capacity {
            return Vec::new();
        }
        unsafe { stats.set_len(count as usize) };
        stats
            .into_iter()
            .filter_map(|stat| {
                let mount_root = mount_root(&unsafe { stat.assume_init() })?;
                fs::read_dir(&mount_root).ok()?;
                Some(MountedVolume {
                    volume_id: volume_id(&mount_root)?,
                    mount_root,
                })
            })
            .collect()
    }
}

pub(crate) fn inspect_path(path: &Path) -> Option<VolumeIdentity> {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    return platform::inspect_path(path);
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = path;
        None
    }
}

pub(crate) fn mounted_local_volumes() -> Vec<MountedVolume> {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    return platform::mounted_local_volumes();
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn volumes(ids: &[&str]) -> Vec<MountedVolume> {
        ids.iter()
            .enumerate()
            .map(|(index, id)| MountedVolume {
                volume_id: (*id).into(),
                mount_root: PathBuf::from(index.to_string()),
            })
            .collect()
    }

    #[test]
    fn guid_wins_over_serial_and_can_match_after_serial_changes() {
        let mounted = volumes(&[
            "win:guid=other;serial=12345678",
            "win:guid=volume;serial=87654321",
        ]);
        let matched = match_volume_candidates("win:guid=volume;serial=12345678", &mounted);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].volume_id, mounted[1].volume_id);
    }

    #[test]
    fn serial_fallback_requires_one_volume_and_a_nonzero_serial() {
        let mounted = volumes(&[
            "win:guid=new;serial=12345678",
            "win:serial=12345678",
            "win:serial=00000000",
        ]);
        let stored = "win:guid=old;serial=12345678";
        assert_eq!(match_volume_candidates(stored, &mounted[..1]).len(), 1);
        assert_eq!(
            match_volume_candidates("win:serial=12345678", &mounted[..1]).len(),
            1
        );
        assert!(match_volume_candidates(stored, &mounted).is_empty());
        assert!(match_volume_candidates("win:serial=00000000", &mounted).is_empty());
    }

    #[test]
    fn ambiguous_guid_does_not_fall_back_and_mac_requires_exact_uuid() {
        let mounted = volumes(&["win:guid=volume", "win:guid=volume;serial=12345678"]);
        assert!(match_volume_candidates("win:guid=volume;serial=12345678", &mounted).is_empty());
        let mounted = volumes(&["mac:uuid=1234", "mac:uuid=abcd"]);
        assert_eq!(match_volume_candidates("mac:uuid=abcd", &mounted).len(), 1);
        assert!(match_volume_candidates("mac:uuid=abc", &mounted).is_empty());
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    #[test]
    fn local_directory_resolves_to_an_enumerated_volume() {
        let dir = tempfile::tempdir().unwrap();
        let identity = inspect_path(dir.path()).unwrap();
        let mounted = mounted_local_volumes();
        let matched = match_volume_candidates(&identity.volume_id, &mounted);
        assert_eq!(matched.len(), 1);
        assert!(matched[0].mount_root.join(identity.relative_path).is_dir());
    }
}
