use std::{
    future::Future,
    path::Path,
    process::ExitStatus,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader},
    process::Child,
    sync::{Semaphore, SemaphorePermit},
    time::Instant,
};

pub(crate) const LARGE_MEDIA_IO_BYTES: u64 = 256 * 1024 * 1024;
pub(crate) const FFMPEG_STALL_TIMEOUT: Duration = Duration::from_secs(180);
pub(crate) const FFMPEG_MAX_WALL_TIMEOUT: Duration = Duration::from_secs(4 * 3600);
const STDERR_TAIL_BYTES: usize = 4096;

static LARGE_MEDIA_IO: Semaphore = Semaphore::const_new(1);

/// Serialize FFmpeg reads of very large (>= 256 MiB) source files so HDDs and
/// network mounts stream sequentially instead of thrashing across concurrent encodes.
pub(crate) async fn acquire_large_media_io(path: &Path) -> Option<SemaphorePermit<'static>> {
    let large = tokio::fs::metadata(path)
        .await
        .ok()
        .is_some_and(|meta| meta.len() >= LARGE_MEDIA_IO_BYTES);
    if large {
        LARGE_MEDIA_IO.acquire().await.ok()
    } else {
        None
    }
}

#[derive(Debug)]
pub(crate) struct FfmpegRunOutcome {
    pub status: ExitStatus,
    pub stderr_tail: String,
    pub last_percent: Option<u8>,
}

#[derive(Debug)]
pub(crate) enum FfmpegRunError {
    Stalled {
        elapsed_secs: u64,
        last_out_time_us: u64,
        stderr_tail: String,
    },
    MaxWallTimeout {
        elapsed_secs: u64,
        last_out_time_us: u64,
        stderr_tail: String,
    },
    Io(std::io::Error),
}

#[derive(Debug)]
struct WatchdogTrip {
    max_wall: bool,
    elapsed_secs: u64,
    last_out_time_us: u64,
    stderr_tail: String,
}

fn push_stderr_tail(tail: &Mutex<Vec<u8>>, chunk: &[u8]) {
    let mut guard = tail.lock().unwrap_or_else(|e| e.into_inner());
    guard.extend_from_slice(chunk);
    if guard.len() > STDERR_TAIL_BYTES * 2 {
        let excess = guard.len() - STDERR_TAIL_BYTES;
        guard.drain(..excess);
    }
}

fn take_stderr_tail(tail: &Mutex<Vec<u8>>) -> String {
    let guard = tail.lock().unwrap_or_else(|e| e.into_inner());
    let start = guard.len().saturating_sub(STDERR_TAIL_BYTES);
    String::from_utf8_lossy(&guard[start..]).trim().to_owned()
}

async fn run_streams_with_watchdog<R1, R2, W, F>(
    stdout: R1,
    stderr: R2,
    wait_fut: W,
    expected_seconds: f64,
    stall_timeout: Duration,
    max_wall_timeout: Duration,
    mut on_progress: F,
) -> Result<Result<FfmpegRunOutcome, std::io::Error>, WatchdogTrip>
where
    R1: AsyncRead + Unpin,
    R2: AsyncRead + Unpin,
    W: Future<Output = std::io::Result<ExitStatus>>,
    F: FnMut(u8),
{
    let started = Instant::now();
    let last_progress_ms = AtomicU64::new(0);
    let last_out_time_us = AtomicU64::new(0);
    let stderr_buf = Arc::new(Mutex::new(Vec::new()));
    let expected_seconds = expected_seconds.max(0.1);

    let read_progress = async {
        let mut lines = BufReader::new(stdout).lines();
        let mut has_us = false;
        let mut prev_out_time_us = 0u64;
        let mut prev_frame = 0u64;
        let mut prev_total_size = 0u64;
        let mut last_percent = None;

        while let Some(line) = lines.next_line().await? {
            let mut progressed = false;
            let time = if let Some(us) = line.strip_prefix("out_time_us=") {
                has_us = true;
                Some(us)
            } else {
                line.strip_prefix("out_time_ms=").filter(|_| !has_us)
            };
            if let Some(us) = time.and_then(|value| value.trim().parse::<u64>().ok()) {
                if us > prev_out_time_us {
                    prev_out_time_us = us;
                    last_out_time_us.store(us, Ordering::Relaxed);
                    progressed = true;
                }
                let percent = (us as f64 / 1_000_000.0 / expected_seconds * 100.0).min(99.0) as u8;
                if last_percent != Some(percent) {
                    on_progress(percent);
                    last_percent = Some(percent);
                }
            } else if let Some(frame) = line
                .strip_prefix("frame=")
                .and_then(|value| value.trim().parse::<u64>().ok())
            {
                if frame > prev_frame {
                    prev_frame = frame;
                    progressed = true;
                }
            } else if let Some(size) = line
                .strip_prefix("total_size=")
                .and_then(|value| value.trim().parse::<u64>().ok())
            {
                if size > prev_total_size {
                    prev_total_size = size;
                    progressed = true;
                }
            }
            if progressed {
                last_progress_ms.store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
            }
        }
        Ok::<Option<u8>, std::io::Error>(last_percent)
    };

    let stderr_target = stderr_buf.clone();
    let read_stderr = async move {
        let mut reader = stderr;
        let mut chunk = [0u8; 4096];
        loop {
            let count = reader.read(&mut chunk).await?;
            if count == 0 {
                break;
            }
            push_stderr_tail(&stderr_target, &chunk[..count]);
        }
        Ok::<(), std::io::Error>(())
    };

    let tick_dur = (stall_timeout / 4).clamp(Duration::from_millis(20), Duration::from_secs(5));
    let watchdog = async {
        let mut ticker = tokio::time::interval(tick_dur);
        let stall_ms = stall_timeout.as_millis() as u64;
        loop {
            ticker.tick().await;
            let elapsed = started.elapsed();
            if elapsed >= max_wall_timeout {
                return (true, elapsed.as_secs());
            }
            let elapsed_ms = elapsed.as_millis() as u64;
            let silent_ms = elapsed_ms.saturating_sub(last_progress_ms.load(Ordering::Relaxed));
            if silent_ms >= stall_ms {
                return (false, elapsed.as_secs());
            }
        }
    };

    tokio::select! {
        joined = async { tokio::try_join!(wait_fut, read_progress, read_stderr) } => {
            Ok(joined.map(|(status, last_percent, ())| FfmpegRunOutcome {
                status,
                stderr_tail: take_stderr_tail(&stderr_buf),
                last_percent,
            }))
        }
        (max_wall, elapsed_secs) = watchdog => {
            Err(WatchdogTrip {
                max_wall,
                elapsed_secs,
                last_out_time_us: last_out_time_us.load(Ordering::Relaxed),
                stderr_tail: take_stderr_tail(&stderr_buf),
            })
        }
    }
}

/// Monitor an FFmpeg child spawned with `-progress pipe:1`, killing it if it stalls
/// without making encoding/extraction progress or exceeds the overall wall-clock ceiling.
pub(crate) async fn run_ffmpeg_with_progress<F: FnMut(u8)>(
    mut child: Child,
    expected_seconds: f64,
    stall_timeout: Duration,
    max_wall_timeout: Duration,
    on_progress: F,
) -> Result<FfmpegRunOutcome, FfmpegRunError> {
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");

    let run = run_streams_with_watchdog(
        stdout,
        stderr,
        child.wait(),
        expected_seconds,
        stall_timeout,
        max_wall_timeout,
        on_progress,
    )
    .await;

    match run {
        Ok(Ok(outcome)) => Ok(outcome),
        Ok(Err(err)) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(FfmpegRunError::Io(err))
        }
        Err(trip) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            if trip.max_wall {
                Err(FfmpegRunError::MaxWallTimeout {
                    elapsed_secs: trip.elapsed_secs,
                    last_out_time_us: trip.last_out_time_us,
                    stderr_tail: trip.stderr_tail,
                })
            } else {
                Err(FfmpegRunError::Stalled {
                    elapsed_secs: trip.elapsed_secs,
                    last_out_time_us: trip.last_out_time_us,
                    stderr_tail: trip.stderr_tail,
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[cfg(windows)]
    fn success_status() -> ExitStatus {
        use std::os::windows::process::ExitStatusExt;
        ExitStatus::from_raw(0)
    }

    #[cfg(unix)]
    fn success_status() -> ExitStatus {
        use std::os::unix::process::ExitStatusExt;
        ExitStatus::from_raw(0)
    }

    #[tokio::test]
    async fn advancing_progress_survives_past_stall_timeout() {
        let (mut tx, rx) = tokio::io::duplex(1024);
        let (err_tx, err_rx) = tokio::io::duplex(64);
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();

        let writer = tokio::spawn(async move {
            let _keep_err = err_tx;
            for step in 1..=6u64 {
                tokio::time::sleep(Duration::from_millis(35)).await;
                let line = format!("out_time_us={}\n", step * 1_000_000);
                tx.write_all(line.as_bytes()).await.unwrap();
            }
            drop(tx);
            drop(_keep_err);
            let _ = done_tx.send(());
        });

        let mut percents = vec![];
        let result = run_streams_with_watchdog(
            rx,
            err_rx,
            async move {
                let _ = done_rx.await;
                Ok(success_status())
            },
            10.0,
            Duration::from_millis(160),
            Duration::from_secs(5),
            &mut |pct| percents.push(pct),
        )
        .await;

        writer.await.unwrap();
        let outcome = result.expect("not tripped").expect("wait ok");
        assert!(outcome.status.success());
        assert_eq!(percents, vec![10, 20, 30, 40, 50, 60]);
        assert_eq!(outcome.last_percent, Some(60));
    }

    #[tokio::test]
    async fn stalled_stream_trips_watchdog_promptly() {
        let (_tx, rx) = tokio::io::duplex(64);
        let (mut err_tx, err_rx) = tokio::io::duplex(256);
        err_tx.write_all(b"decoding frame error").await.unwrap();

        let result = run_streams_with_watchdog(
            rx,
            err_rx,
            futures_util::future::pending::<std::io::Result<ExitStatus>>(),
            10.0,
            Duration::from_millis(80),
            Duration::from_secs(5),
            &mut |_| {},
        )
        .await;

        assert!(matches!(
            result,
            Err(WatchdogTrip {
                max_wall: false,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn small_file_bypasses_large_media_io_gate() {
        let temp = tempfile::tempdir().unwrap();
        let small = temp.path().join("small.mp4");
        std::fs::write(&small, b"tiny video").unwrap();
        assert!(acquire_large_media_io(&small).await.is_none());
    }
}
