use super::{invalid, AppResult, AuthClient, CloudClient, Record, SEGMENT_MS};
use crate::media::{encode::{h264_args, H264Profile}, tools::{self, Tool}};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command};
use uuid::Uuid;

const MAX_BYTES: u64 = 32_000_000;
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

    pub(super) async fn wait(&self, mut job: Job) -> AppResult<Job> {
        let start = tokio::time::Instant::now();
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
    let output = tokio::time::timeout(
        Duration::from_secs(30),
        media_command(Tool::Ffprobe).inspect_err(|error| tracing::warn!(%error, "ffprobe unavailable"))
            .map_err(|_| invalid(tools::TOOLS_NOT_READY))?
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,duration:stream_disposition=attached_pic:format=duration",
                "-of",
                "json",
            ])
            .arg(path)
            .output(),
    )
    .await
    .map_err(|_| invalid("读取视频时长超时"))??;
    if !output.status.success() {
        tracing::warn!(status = %output.status, detail = %String::from_utf8_lossy(&output.stderr).trim(), "ffprobe duration check failed");
        return Err(invalid("无法读取视频时长"));
    }
    parse_duration(&serde_json::from_slice(&output.stdout)?, source)
}

fn parse_duration(value: &Value, source: bool) -> AppResult<u64> {
    let streams = value["streams"]
        .as_array()
        .ok_or_else(|| invalid("无法读取视频轨道"))?;
    let video = streams
        .iter()
        .find(|stream| {
            stream["codec_type"] == "video"
                && stream["disposition"]["attached_pic"].as_u64() != Some(1)
        })
        .ok_or_else(|| invalid("原件没有可分析的视频轨道"))?;
    if !source && streams.iter().any(|stream| stream["codec_type"] == "audio") {
        return Err(invalid("画面代理含有音轨"));
    }
    let seconds = |field: &Value| field.as_str()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0 && *value < u64::MAX as f64 / 1000.0);
    let seconds = (if source { seconds(&video["duration"]) } else { None })
        .or_else(|| seconds(&value["format"]["duration"]))
        .ok_or_else(|| invalid("无法确认视频时长"))?;
    Ok((seconds * 1000.0).ceil() as u64)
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
    prepare_proxy_at_rate(path, output, start_ms, end_ms, source_duration_ms, 2).await
}

pub(crate) async fn prepare_shot_proxy(
    path: &Path,
    output: &Path,
    start_ms: u64,
    end_ms: u64,
    source_duration_ms: u64,
) -> AppResult<Manifest> {
    prepare_proxy_at_rate(path, output, start_ms, end_ms, source_duration_ms, 1).await
}

async fn prepare_proxy_at_rate(
    path: &Path,
    output: &Path,
    start_ms: u64,
    end_ms: u64,
    source_duration_ms: u64,
    fps: u8,
) -> AppResult<Manifest> {
    let parent = output.parent().ok_or_else(|| invalid("画面代理路径无效"))?;
    tokio::fs::create_dir_all(parent).await?;
    let requested_ms = end_ms - start_ms;
    let manifest = async {
        encode_proxy(path, output, start_ms, end_ms, false, fps).await?;
        let duration_ms = match duration(output, false).await {
            Ok(duration_ms) => duration_ms,
            // The requested tail can end between decoded frames. Reuse the last
            // sampled frame immediately before it while retaining exact billing bounds.
            Err(_) if requested_ms < 500 && fps == 2 => {
                encode_proxy(path, output, start_ms, end_ms, true, fps).await?;
                duration(output, false).await?
            }
            Err(error) => return Err(error),
        };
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

async fn encode_proxy(
    path: &Path,
    output: &Path,
    start_ms: u64,
    end_ms: u64,
    last_frame: bool,
    fps: u8,
) -> AppResult<()> {
    let _permit = PROXY_ENCODERS.acquire().await.map_err(|_| invalid("画面代理编码队列不可用"))?;
    let input_start_ms = if last_frame {
        start_ms.saturating_sub(1000)
    } else {
        start_ms
    };
    let start = format!("{:.3}", input_start_ms as f64 / 1000.0);
    let length = format!("{:.3}", (end_ms - input_start_ms) as f64 / 1000.0);
    const SCALE: &str = "scale=480:480:force_original_aspect_ratio=decrease:force_divisible_by=2";
    let ffmpeg = tools::resolve(Tool::Ffmpeg)?;
    let mut command = Command::from(tools::command(ffmpeg));
    command.kill_on_drop(true).args(["-v", "error", "-nostdin", "-y", "-ss", &start]);
    let short_shot = fps == 1 && end_ms - start_ms < 1000;
    if last_frame || short_shot {
        command.args(["-t", &length]);
    }
    command.arg("-i").arg(path);
    let filter = if last_frame {
        command.args(["-frames:v", "1"]);
        format!("fps=4:round=up,{SCALE},reverse,fps=2:round=up")
    } else if short_shot {
        command.args(["-frames:v", "1", "-r", "1"]);
        SCALE.to_owned()
    } else {
        command.args(["-t", &length]);
        format!("fps={fps}:round=up,{SCALE}")
    };
    let status = tokio::time::timeout(
        Duration::from_secs(1800),
        command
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
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status(),
    )
    .await
    .map_err(|_| invalid("生成画面代理超时"))??;
    if !status.success() {
        return Err(invalid("无法生成画面代理"));
    }
    Ok(())
}
