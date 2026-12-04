use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant, SystemTime},
};

use serde_json::Value;
use tokio::{process::Command, sync::OnceCell};

use super::tools::{self, Tool};

const STREAM_PROBE_TTL: Duration = Duration::from_secs(600);
const STREAM_PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const STREAM_PROBE_MAX_ENTRIES: usize = 4096;

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct StreamProbe {
    pub has_video: bool,
    pub has_audio: bool,
    pub video_duration_seconds: Option<f64>,
    pub format_duration_seconds: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum StreamProbeError {
    ToolsNotReady,
    Timeout,
    Failed(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct StreamProbeKey {
    path: PathBuf,
    size: u64,
    modified_nanos: String,
}

type CacheMap = HashMap<StreamProbeKey, (Instant, StreamProbe)>;
type InflightCell = OnceCell<Result<StreamProbe, StreamProbeError>>;
type InflightMap = HashMap<StreamProbeKey, Arc<InflightCell>>;

static STREAM_PROBE_CACHE: LazyLock<Mutex<CacheMap>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static STREAM_PROBE_INFLIGHT: LazyLock<Mutex<InflightMap>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct InflightGuard<'a> {
    inflight: &'a Mutex<InflightMap>,
    key: StreamProbeKey,
    cell: Arc<InflightCell>,
}

impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        let mut map = self.inflight.lock().unwrap();
        if let Some(existing) = map.get(&self.key) {
            if Arc::ptr_eq(existing, &self.cell) {
                map.remove(&self.key);
            }
        }
    }
}

fn read_probe_key(path: &Path) -> Result<StreamProbeKey, StreamProbeError> {
    let metadata = std::fs::metadata(path).map_err(|err| StreamProbeError::Failed(err.to_string()))?;
    let modified = metadata
        .modified()
        .map_err(|err| StreamProbeError::Failed(err.to_string()))?;
    let modified_nanos = modified
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or_else(
            |before| format!("-{}", before.duration().as_nanos()),
            |after| after.as_nanos().to_string(),
        );
    Ok(StreamProbeKey {
        path: path.to_path_buf(),
        size: metadata.len(),
        modified_nanos,
    })
}

fn valid_seconds(field: &Value) -> Option<f64> {
    field
        .as_str()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0 && *value < u64::MAX as f64 / 1000.0)
}

pub(crate) fn parse_stream_probe(value: &Value) -> Result<StreamProbe, StreamProbeError> {
    let streams = value["streams"]
        .as_array()
        .ok_or_else(|| StreamProbeError::Failed("无法读取媒体轨道".into()))?;
    let video = streams.iter().find(|stream| {
        stream["codec_type"] == "video" && stream["disposition"]["attached_pic"].as_u64() != Some(1)
    });
    let has_video = video.is_some();
    let has_audio = streams.iter().any(|stream| stream["codec_type"] == "audio");
    let video_duration_seconds = video.and_then(|stream| valid_seconds(&stream["duration"]));
    let format_duration_seconds = valid_seconds(&value["format"]["duration"]);
    Ok(StreamProbe {
        has_video,
        has_audio,
        video_duration_seconds,
        format_duration_seconds,
    })
}

async fn run_ffprobe_streams(binary: PathBuf, path: PathBuf) -> Result<StreamProbe, StreamProbeError> {
    let mut command = Command::from(tools::command(&binary));
    command
        .kill_on_drop(true)
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=index,codec_type,duration:stream_disposition=attached_pic:format=duration",
            "-of",
            "json",
        ])
        .arg(&path);
    let output = tokio::time::timeout(STREAM_PROBE_TIMEOUT, command.output())
        .await
        .map_err(|_| StreamProbeError::Timeout)?
        .map_err(|err| StreamProbeError::Failed(err.to_string()))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let message = if detail.is_empty() {
            format!("ffprobe exited with {}", output.status)
        } else {
            format!("{} ({detail})", output.status)
        };
        return Err(StreamProbeError::Failed(message));
    }
    let value: Value = serde_json::from_slice(&output.stdout)
        .map_err(|err| StreamProbeError::Failed(format!("json: {err}")))?;
    parse_stream_probe(&value)
}

fn cache_get(cache: &Mutex<CacheMap>, key: &StreamProbeKey) -> Option<StreamProbe> {
    let guard = cache.lock().unwrap();
    guard
        .get(key)
        .filter(|(fetched, _)| fetched.elapsed() < STREAM_PROBE_TTL)
        .map(|(_, probe)| probe.clone())
}

fn cache_insert(cache: &Mutex<CacheMap>, key: StreamProbeKey, probe: StreamProbe) {
    let mut guard = cache.lock().unwrap();
    guard.retain(|_, (fetched, _)| fetched.elapsed() < STREAM_PROBE_TTL);
    if !guard.contains_key(&key) && guard.len() >= STREAM_PROBE_MAX_ENTRIES {
        if let Some(oldest_key) = guard
            .iter()
            .min_by_key(|(_, (fetched, _))| *fetched)
            .map(|(k, _)| k.clone())
        {
            guard.remove(&oldest_key);
        }
    }
    guard.insert(key, (Instant::now(), probe));
}

async fn probe_streams_with_runner<F, Fut>(
    path: &Path,
    cache: &Mutex<CacheMap>,
    inflight: &Mutex<InflightMap>,
    resolve_tool: impl FnOnce() -> Result<PathBuf, StreamProbeError>,
    runner: F,
) -> Result<StreamProbe, StreamProbeError>
where
    F: FnOnce(PathBuf, PathBuf) -> Fut,
    Fut: Future<Output = Result<StreamProbe, StreamProbeError>>,
{
    // Resolve ffprobe before reading path metadata so a missing tool still reports ToolsNotReady.
    let binary = resolve_tool()?;
    let key = read_probe_key(path)?;
    if let Some(cached) = cache_get(cache, &key) {
        return Ok(cached);
    }

    let cell = {
        let mut map = inflight.lock().unwrap();
        if let Some(cached) = cache_get(cache, &key) {
            return Ok(cached);
        }
        map.entry(key.clone())
            .or_insert_with(|| Arc::new(OnceCell::new()))
            .clone()
    };

    let path_owned = path.to_path_buf();
    let cell_for_guard = cell.clone();
    let result = cell
        .get_or_init(|| async move {
            let _guard = InflightGuard {
                inflight,
                key: key.clone(),
                cell: cell_for_guard,
            };
            let outcome = runner(binary, path_owned).await;
            if let Ok(probe) = &outcome {
                cache_insert(cache, key, probe.clone());
            }
            outcome
        })
        .await;

    result.clone()
}

pub(crate) async fn probe_streams(path: &Path) -> Result<StreamProbe, StreamProbeError> {
    probe_streams_with_runner(
        path,
        &STREAM_PROBE_CACHE,
        &STREAM_PROBE_INFLIGHT,
        || {
            tools::resolve(Tool::Ffprobe)
                .map(Path::to_path_buf)
                .map_err(|err| {
                    tracing::warn!(%err, "ffprobe unavailable");
                    StreamProbeError::ToolsNotReady
                })
        },
        run_ffprobe_streams,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn parse_stream_probe_handles_video_audio_attached_pic_and_durations() {
        let both = parse_stream_probe(&json!({
            "streams": [
                {"index": 0, "codec_type": "video", "duration": "12.345", "disposition": {"attached_pic": 0}},
                {"index": 1, "codec_type": "audio", "duration": "12.300"}
            ],
            "format": {"duration": "12.400"}
        }))
        .unwrap();
        assert_eq!(
            both,
            StreamProbe {
                has_video: true,
                has_audio: true,
                video_duration_seconds: Some(12.345),
                format_duration_seconds: Some(12.4),
            }
        );

        let video_only = parse_stream_probe(&json!({
            "streams": [
                {"index": 0, "codec_type": "video", "duration": "N/A", "disposition": {}},
                {"index": 1, "codec_type": "video", "duration": "5.0", "disposition": {"attached_pic": 1}}
            ],
            "format": {"duration": "8.5"}
        }))
        .unwrap();
        assert_eq!(
            video_only,
            StreamProbe {
                has_video: true,
                has_audio: false,
                video_duration_seconds: None,
                format_duration_seconds: Some(8.5),
            }
        );

        let attached_pic_only_with_audio = parse_stream_probe(&json!({
            "streams": [
                {"index": 0, "codec_type": "video", "duration": "3.0", "disposition": {"attached_pic": 1}},
                {"index": 1, "codec_type": "audio", "duration": "4.0"}
            ],
            "format": {"duration": "0.000000"}
        }))
        .unwrap();
        assert_eq!(
            attached_pic_only_with_audio,
            StreamProbe {
                has_video: false,
                has_audio: true,
                video_duration_seconds: None,
                format_duration_seconds: None,
            }
        );

        for bad in ["0", "0.000000", "NaN", "inf", "N/A"] {
            let parsed = parse_stream_probe(&json!({
                "streams": [{"index": 0, "codec_type": "video", "duration": bad}],
                "format": {"duration": "2.5"}
            }))
            .unwrap();
            assert_eq!(parsed.video_duration_seconds, None, "{bad}");
            assert_eq!(parsed.format_duration_seconds, Some(2.5));
        }

        assert!(matches!(
            parse_stream_probe(&json!({"format": {"duration": "2.5"}})),
            Err(StreamProbeError::Failed(_))
        ));
    }

    #[tokio::test]
    async fn probe_streams_coalesces_inflight_caches_and_invalidates_on_change() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sample.mp4");
        std::fs::write(&file, b"hello").unwrap();

        let cache = Mutex::new(HashMap::new());
        let inflight = Mutex::new(HashMap::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = tokio::sync::watch::channel(false);

        let probe_ok = StreamProbe {
            has_video: true,
            has_audio: true,
            video_duration_seconds: Some(4.0),
            format_duration_seconds: Some(4.0),
        };
        let mut rx1 = rx.clone();
        let mut rx2 = rx.clone();
        let mut rx3 = rx.clone();
        let calls1 = calls.clone();
        let calls2 = calls.clone();
        let calls3 = calls.clone();
        let notify_entered = Arc::new(tokio::sync::Notify::new());
        let n1 = notify_entered.clone();
        let n2 = notify_entered.clone();
        let n3 = notify_entered.clone();

        let (r1, r2, r3) = tokio::join!(
            probe_streams_with_runner(
                &file,
                &cache,
                &inflight,
                || Ok(PathBuf::from("ffprobe")),
                |_, _| {
                    let probe = probe_ok.clone();
                    async move {
                        calls1.fetch_add(1, Ordering::SeqCst);
                        n1.notify_one();
                        while !*rx1.borrow() {
                            if rx1.changed().await.is_err() {
                                break;
                            }
                        }
                        Ok(probe)
                    }
                }
            ),
            probe_streams_with_runner(
                &file,
                &cache,
                &inflight,
                || Ok(PathBuf::from("ffprobe")),
                |_, _| {
                    let probe = probe_ok.clone();
                    async move {
                        calls2.fetch_add(1, Ordering::SeqCst);
                        n2.notify_one();
                        while !*rx2.borrow() {
                            if rx2.changed().await.is_err() {
                                break;
                            }
                        }
                        Ok(probe)
                    }
                }
            ),
            async {
                notify_entered.notified().await;
                let res = tokio::join!(
                    probe_streams_with_runner(
                        &file,
                        &cache,
                        &inflight,
                        || Ok(PathBuf::from("ffprobe")),
                        |_, _| {
                            let probe = probe_ok.clone();
                            async move {
                                calls3.fetch_add(1, Ordering::SeqCst);
                                n3.notify_one();
                                while !*rx3.borrow() {
                                    if rx3.changed().await.is_err() {
                                        break;
                                    }
                                }
                                Ok(probe)
                            }
                        }
                    ),
                    async {
                        let _ = tx.send(true);
                    }
                );
                res.0
            }
        );

        assert_eq!(r1.as_ref().unwrap(), &probe_ok);
        assert_eq!(r2.as_ref().unwrap(), &probe_ok);
        assert_eq!(r3.as_ref().unwrap(), &probe_ok);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(inflight.lock().unwrap().is_empty());

        // Subsequent call hits cache without invoking runner.
        let probe_for_closure = probe_ok.clone();
        let cached_res = probe_streams_with_runner(
            &file,
            &cache,
            &inflight,
            || Ok(PathBuf::from("ffprobe")),
            |_, _| {
                let calls = calls.clone();
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(probe_for_closure)
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(cached_res, probe_ok);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Changing file size invalidates cache.
        std::fs::write(&file, b"hello world!").unwrap();
        let probe_v2 = StreamProbe {
            has_video: true,
            has_audio: false,
            video_duration_seconds: Some(9.0),
            format_duration_seconds: Some(9.0),
        };
        let updated = probe_streams_with_runner(
            &file,
            &cache,
            &inflight,
            || Ok(PathBuf::from("ffprobe")),
            |_, _| {
                let calls = calls.clone();
                let probe_v2 = probe_v2.clone();
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(probe_v2)
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(updated, probe_v2);
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Errors are not cached.
        let err_file = dir.path().join("err.mp4");
        std::fs::write(&err_file, b"err").unwrap();
        let err = probe_streams_with_runner(
            &err_file,
            &cache,
            &inflight,
            || Ok(PathBuf::from("ffprobe")),
            |_, _| {
                let calls = calls.clone();
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Err(StreamProbeError::Timeout)
                }
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err, StreamProbeError::Timeout);
        let recovered = probe_streams_with_runner(
            &err_file,
            &cache,
            &inflight,
            || Ok(PathBuf::from("ffprobe")),
            |_, _| {
                let calls = calls.clone();
                let probe_ok = probe_ok.clone();
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(probe_ok)
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(recovered, probe_ok);
        assert_eq!(calls.load(Ordering::SeqCst), 4);
    }
}
