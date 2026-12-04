use super::{invalid, AppResult, AuthClient, CloudClient, Record, SEGMENT_MS};
use crate::media::{
    encode::{h264_args, H264Profile},
    ffmpeg_progress::{
        acquire_large_media_io, run_ffmpeg_with_progress, FfmpegRunError, FFMPEG_MAX_WALL_TIMEOUT,
        FFMPEG_STALL_TIMEOUT,
    },
    tools::{self, Tool},
};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command};
use uuid::Uuid;

const MAX_BYTES: u64 = 32_000_000;
const KEYFRAME_PROBE_MIN_BYTES: u64 = 128 * 1024 * 1024;
const LONG_PROXY_THRESHOLD_MS: u64 = 45 * 60 * 1000;
const MEDIA_NAME: &str = "visual-input.mp4";
static PROXY_ENCODERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub(super) available: bool,
    pub(super) credits_per_hour: Option<i64>,
    pub(super) pricing_version: Option<i64>,
    pub(super) billing_mode: Option<String>,
    max_segment_duration_ms: u64,
}

impl Capabilities {
    pub(super) fn closed() -> Self {
        Self {
            available: false,
            credits_per_hour: None,
            pricing_version: None,
            billing_mode: None,
            max_segment_duration_ms: SEGMENT_MS,
        }
    }
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Manifest {
    mime: String,
    bytes: u64,
    sha256: String,
    duration_ms: u64,
    start_ms: u64,
    end_ms: u64,
    source_duration_ms: u64,
}

#[derive(Deserialize)]
pub(super) struct JobError {
    pub(super) code: Option<String>,
    pub(super) message: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct JobCharge {
    pub(super) refunded: Option<bool>,
}

#[derive(Deserialize)]
pub(crate) struct Job {
    pub(crate) job_id: String,
    pub(crate) status: String,
    pub(super) text: Option<String>,
    pub(super) actual_milli: Option<i64>,
    #[serde(default)]
    pub(super) error: Option<JobError>,
    #[serde(default)]
    pub(super) charge: Option<JobCharge>,
    upload_url: Option<String>,
}

impl Job {
    pub(super) fn refunded(&self) -> bool {
        self.charge.as_ref().and_then(|c| c.refunded) == Some(true)
    }

    pub(super) fn error_message(&self, fallback: &str) -> String {
        self.error.as_ref()
            .and_then(|error| error.message.as_deref())
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .unwrap_or(fallback)
            .to_owned()
    }

    pub(super) fn has_upload_url(&self) -> bool {
        self.upload_url.is_some()
    }
}

pub(super) enum Preparation {
    Accepted(Job),
    Rejected {
        error: crate::error::AppError,
        price_changed: bool,
    },
}

pub(crate) struct Service<'a> {
    pub(crate) cloud: &'a CloudClient,
    pub(crate) auth: &'a AuthClient,
    pub(crate) owner: &'a str,
}

impl Service<'_> {
    pub(super) fn endpoint(&self) -> AppResult<String> {
        self.cloud
            .config()
            .endpoint("understand-proxy")
            .ok_or_else(|| invalid("当前构建未配置 Bowerbird Cloud"))
    }

    pub(crate) async fn request(&self, body: Value) -> AppResult<(StatusCode, Value)> {
        let endpoint = self.endpoint()?;
        let response = self
            .auth
            .send_authorized_for_user(
                self.cloud.http().post(endpoint).json(&body),
                "读取云端画面分析任务失败",
                self.owner,
            )
            .await?;
        let status = response.status();
        let value = response
            .json()
            .await
            .map_err(|_| invalid("云端返回异常，请按原任务恢复"))?;
        Ok((status, value))
    }

    pub(super) async fn capabilities(&self) -> AppResult<Capabilities> {
        let (status, value) = self
            .request(json!({"action":"library-visual-capabilities"}))
            .await?;
        if !status.is_success() {
            return Err(response_error(&value));
        }
        if value["available"].as_bool() != Some(true)
            || value["max_segment_duration_ms"].as_u64() != Some(SEGMENT_MS)
        {
            return Ok(Capabilities::closed());
        }
        let credits = value["credits_per_hour"]
            .as_i64()
            .filter(|value| *value > 0);
        let version = value["pricing_version"].as_i64().filter(|value| *value > 0);
        match (credits, version) {
            (Some(credits), Some(version)) => Ok(Capabilities {
                available: true,
                credits_per_hour: Some(credits),
                pricing_version: Some(version),
                billing_mode: value["billing_mode"].as_str().map(str::to_owned),
                max_segment_duration_ms: SEGMENT_MS,
            }),
            _ => Ok(Capabilities::closed()),
        }
    }

    pub(super) async fn lookup(&self, key: &str, id: Option<&str>) -> AppResult<Option<Job>> {
        let (status, value) = self
            .request(json!({"action":"get-by-key","idempotency_key":key}))
            .await?;
        if status == StatusCode::NOT_FOUND
            && id.is_none()
            && value.pointer("/error/code").and_then(Value::as_str) == Some("invalid_request")
        {
            return Ok(None);
        }
        parse_response(status, value, id).map(Some)
    }

    pub(super) async fn prepare(
        &self,
        record: &Record,
        key: &str,
        video: &Manifest,
    ) -> AppResult<Preparation> {
        let (status, value) = self.request(json!({
            "action":"library-visual-prepare", "idempotency_key":key, "parent_key":record.parent_key,
            "expected_credits":record.credits, "pricing_version":record.pricing_version, "video":video,
        })).await?;
        let code = value
            .pointer("/error/code")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let price_changed = status == StatusCode::CONFLICT
            && code == "invalid_request"
            && value.pointer("/error/message").and_then(Value::as_str)
                == Some("画面分析报价已变化");
        if price_changed
            || matches!(
                (status.as_u16(), code),
                (400, "invalid_request")
                    | (401, "unauthorized")
                    | (402, "insufficient_credits")
                    | (403, "forbidden")
                    | (503, "not_configured")
            )
        {
            return Ok(Preparation::Rejected {
                error: response_error(&value),
                price_changed,
            });
        }
        parse_response(status, value, None).map(Preparation::Accepted)
    }

    pub(crate) async fn upload(
        &self,
        job: &Job,
        manifest: &Manifest,
        proxy: &Path,
    ) -> AppResult<()> {
        if self.auth.snapshot().user_id.as_deref() != Some(self.owner) {
            return Err(invalid("账号已切换，请登录原账号后继续画面分析"));
        }
        let url = job
            .upload_url
            .as_deref()
            .ok_or_else(|| invalid("原任务未提供代理上传地址"))?;
        let parsed = reqwest::Url::parse(url).map_err(|_| invalid("原任务的上传地址无效"))?;
        if parsed.path()
            != format!(
                "/storage/v1/object/upload/sign/generation-temp/understand/{}/inputs/{MEDIA_NAME}",
                job.job_id
            )
        {
            return Err(invalid("原任务的上传地址不匹配"));
        }
        let url = self
            .cloud
            .config()
            .generation_transfer_url(url, true)
            .ok_or_else(|| invalid("原任务的上传地址无效"))?;
        let bytes = read_proxy(proxy).await?;
        if bytes.len() as u64 != manifest.bytes
            || format!("{:x}", Sha256::digest(&bytes)) != manifest.sha256
        {
            return Err(invalid("本机画面代理已变化，请检查原任务后恢复"));
        }
        if self.auth.snapshot().user_id.as_deref() != Some(self.owner) {
            return Err(invalid("账号已切换，请登录原账号后继续画面分析"));
        }
        let response = self
            .cloud
            .http()
            .put(url)
            .header("content-type", "video/mp4")
            .body(bytes)
            .send()
            .await
            .map_err(|_| invalid("画面代理上传未确认，请按原任务恢复"))?;
        if !response.status().is_success() {
            return Err(invalid("画面代理上传未确认，请按原任务恢复"));
        }
        Ok(())
    }

    pub(super) async fn commit(&self, id: &str) -> AppResult<Job> {
        let (status, value) = self
            .request(json!({"action":"library-visual-commit","job_id":id}))
            .await?;
        parse_response(status, value, Some(id))
    }

    pub(super) async fn wait_with_progress<F: FnMut(&str)>(
        &self,
        mut job: Job,
        mut on_status: F,
    ) -> AppResult<Job> {
        let start = tokio::time::Instant::now();
        on_status(&job.status);
        while matches!(
            job.status.as_str(),
            "queued" | "leased" | "running" | "processing" | "uploading" | "cancel_requested"
        ) {
            if start.elapsed() >= Duration::from_secs(1800) {
                return Err(invalid("原分析仍在处理，请稍后恢复"));
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
            let (status, value) = self
                .request(json!({"action":"library-visual-get","job_id":job.job_id}))
                .await?;
            job = parse_response(status, value, Some(&job.job_id))?;
            on_status(&job.status);
        }
        Ok(job)
    }
}

fn response_error(value: &Value) -> crate::error::AppError {
    invalid(
        value
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("云端分析未确认，请按原任务恢复"),
    )
}

pub(crate) fn parse_response(status: StatusCode, value: Value, id: Option<&str>) -> AppResult<Job> {
    if !status.is_success() {
        return Err(response_error(&value));
    }
    let job: Job = serde_json::from_value(value).map_err(|_| invalid("云端分析任务返回无效"))?;
    if !Uuid::parse_str(&job.job_id).is_ok_and(|uuid| uuid.to_string() == job.job_id)
        || id.is_some_and(|previous| previous != job.job_id)
    {
        return Err(invalid("云端分析任务身份不匹配"));
    }
    Ok(job)
}

fn media_command(tool: Tool) -> AppResult<Command> {
    let mut command = Command::new(tools::resolve(tool)?);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command.kill_on_drop(true);
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_job_reads_error_and_refund_with_optional_fields() {
        let base = json!({"job_id": Uuid::new_v4().to_string(), "status": "failed"});
        let mut response = base.clone();
        response["error"] = json!({"code":"incomplete", "message":"  豆包未返回完整画面描述  "});
        response["charge"] = json!({"refunded":true});
        let job = parse_response(StatusCode::OK, response.clone(), None).unwrap();
        assert_eq!(job.error_message("备用提示"), "豆包未返回完整画面描述");
        assert!(job.refunded());
        assert_eq!(job.error.unwrap().code.as_deref(), Some("incomplete"));

        response["error"] = json!({"message":"  "});
        response["charge"] = json!({"refunded":false});
        for response in [response, base] {
            let job = parse_response(StatusCode::OK, response, None).unwrap();
            assert_eq!(job.error_message("备用提示"), "备用提示");
            assert!(!job.refunded());
        }
    }

    #[test]
    fn video_analysis_duration_uses_valid_stream_or_container() {
        for (duration, expected) in [("0.000000", 2500), ("N/A", 2500), ("NaN", 2500), ("1.2", 1200)] {
            let info = json!({"streams":[{"codec_type":"video","duration":duration}], "format":{"duration":"2.5"}});
            assert_eq!(parse_duration(&info, true).unwrap(), expected);
        }
    }

    #[tokio::test]
    async fn video_analysis_quote_duration_without_ffprobe() {
        // Resolve caches successes process-wide. Isolate the missing tool from other media tests.
        if std::env::var_os("VIDEO_QUOTE_MISSING_TOOL_TEST").is_none() {
            let temp = tempfile::tempdir().unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "commands::video_analysis::jobs::transport::tests::video_analysis_quote_duration_without_ffprobe"])
                .env("VIDEO_QUOTE_MISSING_TOOL_TEST", "1")
                .env("BOWERBIRD_FFPROBE_BINARY", temp.path().join("missing-ffprobe"))
                .status().unwrap();
            assert!(status.success());
            return;
        }
        let input = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/media/fragmented.mp4");
        assert!(duration(&input, true).await.is_err());
        assert!(quote_duration(&input).await.unwrap() > 0);
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("missing.mp4");
        assert!(quote_duration(&missing).await.unwrap_err().to_string().contains(tools::TOOLS_NOT_READY));
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn video_analysis_proxy_strips_audio_and_handles_short_tail() {
        let Ok(ffmpeg) = tools::resolve(Tool::Ffmpeg) else { return };
        if tools::resolve(Tool::Ffprobe).is_err() {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source.mp4");
        let output = temp.path().join("proxy").join(MEDIA_NAME);
        let status = media_command(Tool::Ffmpeg)
            .unwrap()
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x180:rate=25",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=800",
                "-t",
                "1.24",
            ])
            .args(crate::media::encode::test_h264_args(ffmpeg))
            .arg(&source)
            .status()
            .await
            .unwrap();
        assert!(status.success());
        assert!(duration(&source, false).await.is_err());
        let ms = duration(&source, true).await.unwrap();
        let manifest = prepare_proxy(&source, &output, ms - 1, ms, ms)
            .await
            .unwrap();
        assert_eq!(manifest.start_ms, ms - 1);
        assert_eq!(manifest.source_duration_ms, ms);
        assert_eq!(
            manifest.duration_ms,
            duration(&output, false).await.unwrap()
        );
        assert_eq!(manifest.bytes, std::fs::metadata(&output).unwrap().len());
        let short_shot = prepare_shot_proxy(&source, &output, 360, 520, ms)
            .await
            .unwrap();
        assert_eq!((short_shot.start_ms, short_shot.end_ms), (360, 520));
        assert_eq!(
            short_shot.duration_ms,
            duration(&output, false).await.unwrap()
        );
    }

    #[tokio::test]
    async fn video_analysis_proxy_skip_frame_noref_preserves_duration() {
        let Ok(ffmpeg) = tools::resolve(Tool::Ffmpeg) else { return };
        if tools::resolve(Tool::Ffprobe).is_err() {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("bframes.mp4");
        let output = temp.path().join("proxy").join(MEDIA_NAME);
        let status = media_command(Tool::Ffmpeg)
            .unwrap()
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x180:rate=25",
                "-t",
                "6.0",
            ])
            .args(crate::media::encode::test_h264_args(ffmpeg))
            .arg(&source)
            .status()
            .await
            .unwrap();
        assert!(status.success());
        let ms = duration(&source, true).await.unwrap();
        let manifest = prepare_proxy(&source, &output, 0, ms, ms).await.unwrap();
        let out_ms = duration(&output, false).await.unwrap();
        assert!(out_ms.abs_diff(ms) <= 1000, "expected ~{ms}ms, got {out_ms}ms");
        assert_eq!(manifest.duration_ms, out_ms);
    }

    #[test]
    fn dense_long_gop_parser_distinguishes_dense_gop_from_all_intra_and_sparse_gop() {
        let mut dense_1s = String::new();
        for i in 0..125 {
            let flags = if i % 25 == 0 { "K__" } else { "___" };
            dense_1s.push_str(&format!("{:.3},{flags}\n", f64::from(i) / 25.0));
        }
        assert!(is_dense_long_gop(&dense_1s));

        let mut all_intra = String::new();
        for i in 0..120 {
            all_intra.push_str(&format!("{:.3},K__\n", f64::from(i) / 30.0));
        }
        assert!(!is_dense_long_gop(&all_intra));

        let mut sparse_5s = String::new();
        for i in 0..150 {
            let flags = if i == 0 || i == 125 { "K__" } else { "___" };
            sparse_5s.push_str(&format!("{:.3},{flags}\n", f64::from(i) / 25.0));
        }
        assert!(!is_dense_long_gop(&sparse_5s));

        assert!(!is_dense_long_gop("0.000,K__\n1.000,K__\n"));
    }

    #[tokio::test]
    async fn video_analysis_proxy_nokey_preserves_duration_on_dense_gop() {
        let Ok(ffmpeg) = tools::resolve(Tool::Ffmpeg) else { return };
        if tools::resolve(Tool::Ffprobe).is_err() {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("dense_gop.mp4");
        let output = temp.path().join("proxy").join(MEDIA_NAME);
        let status = media_command(Tool::Ffmpeg)
            .unwrap()
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x180:rate=25",
                "-t",
                "6.0",
                "-g",
                "25",
            ])
            .args(crate::media::encode::test_h264_args(ffmpeg))
            .arg(&source)
            .status()
            .await
            .unwrap();
        assert!(status.success());
        let ms = duration(&source, true).await.unwrap();
        tokio::fs::create_dir_all(output.parent().unwrap()).await.unwrap();
        encode_proxy(&source, &output, 0, ms, false, 2, 480, true, &mut |_, _| {}, &mut |_| {})
            .await
            .unwrap();
        let out_ms = duration(&output, false).await.unwrap();
        assert!(out_ms.abs_diff(ms) <= 1500, "expected ~{ms}ms with nokey, got {out_ms}ms");
    }
}

pub(super) async fn quote_duration(path: &Path) -> AppResult<u64> {
    let primary = match duration(path, true).await {
        Ok(ms) => return Ok(ms),
        Err(error) => error,
    };
    tracing::warn!(%primary, "ffprobe could not read video quote duration");
    let path = path.to_owned();
    let fallback = tokio::task::spawn_blocking(move || crate::media::probe::probe(&path)).await;
    if let Ok(Ok(meta)) = &fallback {
        if meta.width > 0 && meta.height > 0 && meta.duration.is_finite() && meta.duration > 0.0 {
            return Ok((meta.duration * 1000.0).ceil() as u64);
        }
    }
    tracing::warn!(?fallback, "video metadata fallback could not determine quote duration");
    Err(match primary {
        crate::error::AppError::Other(message) if !message.starts_with("json:") => invalid(&message),
        _ => invalid("无法读取视频信息，请检查原件格式和完整性后重试"),
    })
}

pub(super) async fn duration(path: &Path, source: bool) -> AppResult<u64> {
    use crate::media::probe::{probe_streams, StreamProbeError};
    let probe = probe_streams(path).await.map_err(|error| match error {
        StreamProbeError::ToolsNotReady => invalid(tools::TOOLS_NOT_READY),
        StreamProbeError::Timeout => invalid("读取视频时长超时"),
        StreamProbeError::Failed(detail) => {
            tracing::warn!(%detail, "ffprobe duration check failed");
            invalid("无法读取视频时长")
        }
    })?;
    duration_from_probe(&probe, source)
}

fn duration_from_probe(probe: &crate::media::probe::StreamProbe, source: bool) -> AppResult<u64> {
    if !probe.has_video {
        return Err(invalid("原件没有可分析的视频轨道"));
    }
    if !source && probe.has_audio {
        return Err(invalid("画面代理含有音轨"));
    }
    let seconds = if source {
        probe.video_duration_seconds
    } else {
        None
    }
    .or(probe.format_duration_seconds)
    .ok_or_else(|| invalid("无法确认视频时长"))?;
    Ok((seconds * 1000.0).ceil() as u64)
}

#[cfg(test)]
fn parse_duration(value: &Value, source: bool) -> AppResult<u64> {
    let probe = crate::media::probe::streams::parse_stream_probe(value)
        .map_err(|_| invalid("无法读取视频轨道"))?;
    duration_from_probe(&probe, source)
}

async fn read_proxy(path: &Path) -> AppResult<Vec<u8>> {
    let mut bytes = Vec::new();
    tokio::fs::File::open(path)
        .await?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_BYTES {
        return Err(invalid("画面代理大小超过上限"));
    }
    Ok(bytes)
}

pub(super) async fn prepare_proxy(
    path: &Path,
    output: &Path,
    start_ms: u64,
    end_ms: u64,
    source_duration_ms: u64,
) -> AppResult<Manifest> {
    prepare_proxy_with_progress(path, output, start_ms, end_ms, source_duration_ms, |_, _| {}, |_| {})
        .await
}

pub(super) async fn prepare_proxy_with_progress<FStage, FProgress>(
    path: &Path,
    output: &Path,
    start_ms: u64,
    end_ms: u64,
    source_duration_ms: u64,
    mut on_stage: FStage,
    mut on_progress: FProgress,
) -> AppResult<Manifest>
where
    FStage: FnMut(&'static str, &str),
    FProgress: FnMut(u8),
{
    prepare_proxy_at_rate(
        path,
        output,
        start_ms,
        end_ms,
        source_duration_ms,
        2,
        &mut on_stage,
        &mut on_progress,
    )
    .await
}

pub(crate) async fn prepare_shot_proxy(
    path: &Path,
    output: &Path,
    start_ms: u64,
    end_ms: u64,
    source_duration_ms: u64,
) -> AppResult<Manifest> {
    prepare_proxy_at_rate(
        path,
        output,
        start_ms,
        end_ms,
        source_duration_ms,
        1,
        &mut |_, _| {},
        &mut |_| {},
    )
    .await
}

fn is_dense_long_gop(csv: &str) -> bool {
    let mut total = 0usize;
    let mut keyframes = Vec::new();
    for line in csv.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split(',');
        let Some(pts) = parts.next().and_then(|s| s.trim().parse::<f64>().ok()) else {
            continue;
        };
        if !pts.is_finite() {
            continue;
        }
        total += 1;
        let flags = parts.next().unwrap_or_default().trim();
        if flags.contains('K') {
            keyframes.push(pts);
        }
    }
    keyframes.sort_by(f64::total_cmp);
    total >= 30
        && keyframes.len() >= 4
        && keyframes.len() * 4 < total
        && keyframes.windows(2).all(|w| (w[1] - w[0]) <= 1.25)
}

async fn has_dense_long_gop_keyframes(path: &Path, start_ms: u64) -> bool {
    let is_large = tokio::fs::metadata(path)
        .await
        .ok()
        .is_some_and(|meta| meta.len() >= KEYFRAME_PROBE_MIN_BYTES);
    if !is_large {
        return false;
    }
    let Ok(ffprobe) = tools::resolve(Tool::Ffprobe) else {
        return false;
    };
    let interval = format!("{:.3}%+5", start_ms as f64 / 1000.0);
    let mut command = Command::from(tools::command(ffprobe));
    command
        .kill_on_drop(true)
        .args([
            "-v",
            "error",
            "-read_intervals",
            &interval,
            "-select_streams",
            "v:0",
            "-show_entries",
            "packet=pts_time,flags",
            "-of",
            "csv=p=0",
        ])
        .arg(path);
    let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(5), command.output()).await else {
        return false;
    };
    output.status.success() && is_dense_long_gop(&String::from_utf8_lossy(&output.stdout))
}

async fn prepare_proxy_at_rate<FStage, FProgress>(
    path: &Path,
    output: &Path,
    start_ms: u64,
    end_ms: u64,
    source_duration_ms: u64,
    fps: u8,
    on_stage: &mut FStage,
    on_progress: &mut FProgress,
) -> AppResult<Manifest>
where
    FStage: FnMut(&'static str, &str),
    FProgress: FnMut(u8),
{
    let parent = output.parent().ok_or_else(|| invalid("画面代理路径无效"))?;
    tokio::fs::create_dir_all(parent).await?;
    let requested_ms = end_ms - start_ms;
    let short_shot = fps == 1 && requested_ms < 1000;
    let dense_long_gop = if !short_shot && requested_ms >= 15_000 {
        has_dense_long_gop_keyframes(path, start_ms).await
    } else {
        false
    };
    let (mut scale_max, mut effective_fps) = if fps == 2 && requested_ms >= LONG_PROXY_THRESHOLD_MS {
        (360u16, 1u8)
    } else {
        (480u16, fps)
    };
    let mut use_nokey = dense_long_gop;

    let manifest = async {
        encode_proxy(
            path,
            output,
            start_ms,
            end_ms,
            false,
            effective_fps,
            scale_max,
            use_nokey,
            on_stage,
            on_progress,
        )
        .await?;
        let mut duration_ms = match duration(output, false).await {
            Ok(duration_ms) => duration_ms,
            // The requested tail can end between decoded frames. Reuse the last
            // sampled frame immediately before it while retaining exact billing bounds.
            Err(_) if requested_ms < 500 && fps == 2 => {
                encode_proxy(
                    path,
                    output,
                    start_ms,
                    end_ms,
                    true,
                    effective_fps,
                    scale_max,
                    false,
                    on_stage,
                    on_progress,
                )
                .await?;
                duration(output, false).await?
            }
            Err(error) => return Err(error),
        };
        if use_nokey && duration_ms.abs_diff(requested_ms) > 2000 {
            tracing::warn!(requested_ms, duration_ms, "nokey proxy duration mismatch; retrying with noref");
            use_nokey = false;
            encode_proxy(
                path,
                output,
                start_ms,
                end_ms,
                false,
                effective_fps,
                scale_max,
                false,
                on_stage,
                on_progress,
            )
            .await?;
            duration_ms = duration(output, false).await?;
        }
        let file_len = tokio::fs::metadata(output).await.map(|m| m.len()).unwrap_or(0);
        if (file_len >= MAX_BYTES - 512 * 1024 && duration_ms + 2000 < requested_ms)
            || file_len > MAX_BYTES
        {
            scale_max = if effective_fps > 1 { 320 } else { 256 };
            effective_fps = 1;
            tracing::warn!(file_len, requested_ms, duration_ms, scale_max, "proxy hit size limit; retrying with compact preset");
            encode_proxy(
                path,
                output,
                start_ms,
                end_ms,
                false,
                effective_fps,
                scale_max,
                use_nokey,
                on_stage,
                on_progress,
            )
            .await?;
            duration_ms = duration(output, false).await?;
        }
        let bytes = read_proxy(output).await?;
        if duration_ms.abs_diff(requested_ms) > 2000 || duration_ms > SEGMENT_MS {
            return Err(invalid("画面代理时长不匹配，未提交云端"));
        }
        Ok(Manifest {
            mime: "video/mp4".into(),
            bytes: bytes.len() as u64,
            sha256: format!("{:x}", Sha256::digest(&bytes)),
            duration_ms,
            start_ms,
            end_ms,
            source_duration_ms,
        })
    }
    .await;
    if manifest.is_err() {
        let _ = tokio::fs::remove_file(output).await;
        let _ = tokio::fs::remove_dir(parent).await;
    }
    manifest
}

#[allow(clippy::too_many_arguments)]
async fn encode_proxy<FStage, FProgress>(
    path: &Path,
    output: &Path,
    start_ms: u64,
    end_ms: u64,
    last_frame: bool,
    fps: u8,
    scale_max: u16,
    use_nokey: bool,
    on_stage: &mut FStage,
    on_progress: &mut FProgress,
) -> AppResult<()>
where
    FStage: FnMut(&'static str, &str),
    FProgress: FnMut(u8),
{
    on_stage("queued_encode", "排队等待压缩画面…");
    let _large_io = acquire_large_media_io(path).await;
    let _permit = PROXY_ENCODERS.acquire().await.map_err(|_| invalid("画面代理编码队列不可用"))?;
    on_stage("encoding", "正在压缩画面代理…");
    on_progress(0);
    let input_start_ms = if last_frame {
        start_ms.saturating_sub(1000)
    } else {
        start_ms
    };
    let start = format!("{:.3}", input_start_ms as f64 / 1000.0);
    let length = format!("{:.3}", (end_ms - input_start_ms) as f64 / 1000.0);
    let scale = format!(
        "scale={scale_max}:{scale_max}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear"
    );
    let ffmpeg = tools::resolve(Tool::Ffmpeg)?;
    let mut command = Command::from(tools::command(ffmpeg));
    command
        .kill_on_drop(true)
        .args(["-v", "error", "-nostdin", "-y", "-progress", "pipe:1", "-nostats"]);
    let short_shot = fps == 1 && end_ms - start_ms < 1000;
    if !last_frame && !short_shot && end_ms.saturating_sub(input_start_ms) >= 5_000 {
        command.args([
            "-skip_frame",
            if use_nokey { "nokey" } else { "noref" },
            "-skip_loop_filter",
            "all",
        ]);
    }
    command.args(["-ss", &start]);
    if last_frame || short_shot {
        command.args(["-t", &length]);
    }
    command.arg("-i").arg(path);
    let filter = if last_frame {
        command.args(["-frames:v", "1"]);
        format!("fps=4:round=up,{scale},reverse,fps=2:round=up")
    } else if short_shot {
        command.args(["-frames:v", "1", "-r", "1"]);
        scale
    } else {
        command.args(["-t", &length]);
        format!("fps={fps}:round=up,{scale}")
    };
    let child = command
        .args([
            "-map",
            "0:V:0",
            "-an",
            "-sn",
            "-dn",
            "-map_metadata",
            "-1",
            "-map_chapters",
            "-1",
            "-vf",
            &filter,
        ])
        .args(h264_args(ffmpeg, H264Profile::AnalysisProxy { maxrate_kbps: 25, bufsize_kbps: 50 })?)
        .args([
            "-movflags",
            "+faststart",
            "-fs",
            "32000000",
        ])
        .arg(output)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let expected_seconds = (end_ms.saturating_sub(input_start_ms) as f64 / 1000.0).max(0.1);
    let outcome = match run_ffmpeg_with_progress(
        child,
        expected_seconds,
        FFMPEG_STALL_TIMEOUT,
        FFMPEG_MAX_WALL_TIMEOUT,
        |pct| on_progress(pct),
    )
    .await
    {
        Ok(outcome) => outcome,
        Err(FfmpegRunError::Stalled {
            elapsed_secs,
            last_out_time_us,
            stderr_tail,
        }) => {
            tracing::warn!(elapsed_secs, last_out_time_us, %stderr_tail, "visual proxy ffmpeg stalled");
            return Err(invalid("生成画面代理超时（编码长时间无进展）"));
        }
        Err(FfmpegRunError::MaxWallTimeout {
            elapsed_secs,
            last_out_time_us,
            stderr_tail,
        }) => {
            tracing::warn!(elapsed_secs, last_out_time_us, %stderr_tail, "visual proxy ffmpeg hit max wall timeout");
            return Err(invalid("生成画面代理超时"));
        }
        Err(FfmpegRunError::Io(error)) => return Err(error.into()),
    };
    if !outcome.status.success() {
        tracing::warn!(status = %outcome.status, stderr = %outcome.stderr_tail, "visual proxy ffmpeg failed");
        return Err(invalid("无法生成画面代理"));
    }
    Ok(())
}
