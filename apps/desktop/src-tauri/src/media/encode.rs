//! Shared H.264 arguments for the executable selected by media tools.
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

use crate::error::{AppError, AppResult};

use super::tools;

static ENCODERS: LazyLock<Mutex<HashMap<PathBuf, H264Encoder>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum H264Encoder {
    H264Mf,
    H264VideoToolbox,
    LibOpenH264,
    LibX264,
}

impl H264Encoder {
    fn name(self) -> &'static str {
        match self {
            Self::H264Mf => "h264_mf",
            Self::H264VideoToolbox => "h264_videotoolbox",
            Self::LibOpenH264 => "libopenh264",
            Self::LibX264 => "libx264",
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum H264Profile {
    Export {
        crf: u8,
    },
    TrimFast,
    ReferenceClip,
    AnalysisProxy {
        maxrate_kbps: u32,
        bufsize_kbps: u32,
    },
    ReplicationProxy,
}

fn native_encoder(platform: &str) -> Option<H264Encoder> {
    match platform {
        "windows" => Some(H264Encoder::H264Mf),
        "macos" => Some(H264Encoder::H264VideoToolbox),
        _ => None,
    }
}

fn listed(list: &str, encoder: H264Encoder) -> bool {
    list.lines().any(|line| {
        let mut columns = line.split_whitespace();
        columns.next().is_some_and(|flags| flags.starts_with('V'))
            && columns.next() == Some(encoder.name())
    })
}

fn choose(
    list: &str,
    platform: &str,
    external: bool,
    native_works: impl FnOnce(H264Encoder) -> bool,
) -> Option<H264Encoder> {
    if let Some(native) = native_encoder(platform).filter(|&encoder| listed(list, encoder)) {
        if native_works(native) {
            return Some(native);
        }
        // A wrapper can be listed even when the operating system lacks the encoder.
        return listed(list, H264Encoder::LibOpenH264).then_some(H264Encoder::LibOpenH264);
    }
    if listed(list, H264Encoder::LibOpenH264) {
        return Some(H264Encoder::LibOpenH264);
    }
    (external && listed(list, H264Encoder::LibX264)).then_some(H264Encoder::LibX264)
}

fn probe(path: &Path) -> AppResult<H264Encoder> {
    let error = || AppError::Media("视频处理组件无法使用 H.264 编码，请重试准备组件".into());
    let output = tools::command(path)
        .args(["-hide_banner", "-encoders"])
        .output()
        .map_err(|source| tools::spawn_error(tools::Tool::Ffmpeg, path, source))?;
    if !output.status.success() {
        return Err(error());
    }
    choose(
        &String::from_utf8_lossy(&output.stdout),
        std::env::consts::OS,
        !tools::is_application_binary(path),
        |native| {
            let result = tools::command(path)
                .args(["-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=25", "-frames:v", "1"])
                .args(profile_args(native, H264Profile::ReferenceClip))
                .args(["-f", "null", "-"])
                .output();
            if let Ok(output) = &result {
                if !output.status.success() {
                    tracing::warn!(encoder = native.name(), detail = %String::from_utf8_lossy(&output.stderr), "native H.264 encoder unavailable");
                }
            }
            result.is_ok_and(|output| output.status.success())
        },
    )
    .ok_or_else(error)
}

fn profile_args(encoder: H264Encoder, profile: H264Profile) -> Vec<String> {
    let (quality, crf) = match profile {
        H264Profile::Export { crf } => ((100 - (i32::from(crf) - 10) * 2).clamp(55, 92), crf),
        H264Profile::TrimFast | H264Profile::ReferenceClip => (84, 18),
        H264Profile::AnalysisProxy { .. } => (55, 34),
        H264Profile::ReplicationProxy => (68, 25),
    };
    let mut args = ["-c:v", encoder.name(), "-pix_fmt", "yuv420p"]
        .map(str::to_owned)
        .to_vec();
    match encoder {
        H264Encoder::H264Mf => {
            args.extend([
                "-rate_control".into(),
                "quality".into(),
                "-quality".into(),
                quality.to_string(),
            ]);
        }
        H264Encoder::H264VideoToolbox => {
            args.extend(["-q:v".into(), quality.to_string()]);
        }
        H264Encoder::LibOpenH264 => {
            let bitrate = match profile {
                H264Profile::AnalysisProxy { .. } => "120k",
                H264Profile::ReplicationProxy => "1000k",
                _ => "4000k",
            };
            args.extend(["-b:v".into(), bitrate.into()]);
            if let H264Profile::AnalysisProxy { maxrate_kbps, .. } = profile {
                args.extend(["-maxrate".into(), format!("{maxrate_kbps}k")]);
            }
        }
        H264Encoder::LibX264 => {
            let preset = if matches!(profile, H264Profile::TrimFast) {
                "fast"
            } else {
                "veryfast"
            };
            args.extend([
                "-preset".into(),
                preset.into(),
                "-crf".into(),
                crf.to_string(),
            ]);
            if let H264Profile::AnalysisProxy {
                maxrate_kbps,
                bufsize_kbps,
            } = profile
            {
                args.extend([
                    "-maxrate".into(),
                    format!("{maxrate_kbps}k"),
                    "-bufsize".into(),
                    format!("{bufsize_kbps}k"),
                ]);
            }
        }
    }
    args
}

pub(crate) fn h264_args(ffmpeg: &Path, profile: H264Profile) -> AppResult<Vec<String>> {
    let path = std::fs::canonicalize(ffmpeg)
        .map_err(|source| tools::spawn_error(tools::Tool::Ffmpeg, ffmpeg, source))?;
    let mut encoders = ENCODERS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let encoder = if let Some(&encoder) = encoders.get(&path) {
        encoder
    } else {
        let encoder = probe(&path)?;
        encoders.insert(path, encoder);
        encoder
    };
    Ok(profile_args(encoder, profile))
}

#[cfg(test)]
pub(crate) fn test_h264_args(ffmpeg: &Path) -> Vec<String> {
    h264_args(ffmpeg, H264Profile::ReferenceClip).expect("FFmpeg should encode test video")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_platform_encoders_and_limits_x264_to_external_binaries() {
        use H264Encoder::*;
        let list = " V....D h264_mf desc\n V..... h264_videotoolbox desc\n V....D libopenh264 desc\n V....D libx264 desc";
        assert_eq!(choose(list, "windows", false, |_| true), Some(H264Mf));
        assert_eq!(
            choose(list, "macos", false, |_| true),
            Some(H264VideoToolbox)
        );
        assert_eq!(choose(list, "linux", false, |_| true), Some(LibOpenH264));
        assert_eq!(choose(list, "windows", true, |_| false), Some(LibOpenH264));
        let x264_only = " V....D libx264 desc\n V....D libopenh264_extra desc";
        assert_eq!(choose(x264_only, "windows", true, |_| true), Some(LibX264));
        assert_eq!(choose(x264_only, "windows", false, |_| true), None);
    }

    #[test]
    fn quality_and_rate_control_are_specific_to_each_encoder() {
        use H264Encoder::*;
        use H264Profile::*;
        let analysis = AnalysisProxy {
            maxrate_kbps: 25,
            bufsize_kbps: 50,
        };
        for (profile, quality) in [
            (Export { crf: 22 }, "76"),
            (TrimFast, "84"),
            (ReferenceClip, "84"),
            (analysis, "55"),
            (ReplicationProxy, "68"),
        ] {
            assert_eq!(
                profile_args(H264Mf, profile),
                [
                    "-c:v",
                    "h264_mf",
                    "-pix_fmt",
                    "yuv420p",
                    "-rate_control",
                    "quality",
                    "-quality",
                    quality
                ]
            );
            assert_eq!(
                profile_args(H264VideoToolbox, profile).last().unwrap(),
                quality
            );
            for encoder in [H264Mf, H264VideoToolbox, LibOpenH264] {
                assert!(!profile_args(encoder, profile)
                    .iter()
                    .any(|arg| arg == "-crf" || arg == "-preset"));
            }
        }
        assert_eq!(
            &profile_args(LibOpenH264, analysis)[4..],
            ["-b:v", "120k", "-maxrate", "25k"]
        );
        assert_eq!(
            &profile_args(LibX264, analysis)[4..],
            ["-preset", "veryfast", "-crf", "34", "-maxrate", "25k", "-bufsize", "50k"]
        );
    }
}
