//! On-demand installation of the pinned shared LGPL media tools.
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::Path,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::Duration,
};

use reqwest::{redirect, Client, Url};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;
use uuid::Uuid;

use super::{
    install_download::{transfer, wait_cancel, TransferProgress},
    local_install::{free_bytes, hash},
};
use crate::{
    error::{AppError, AppResult},
    media::tools::{self, Tool, MANAGED_FFMPEG_VERSION},
};

const EVENT: &str = "media-tools://progress";
const MIN_FREE_BYTES: u64 = 350 * 1024 * 1024;
const MAX_UNPACKED_BYTES: u64 = 250 * 1024 * 1024;

struct Package<'a> {
    filename: &'a str,
    bytes: u64,
    sha256: &'a str,
    sources: [&'a str; 2],
}

const WINDOWS_X64: Package<'static> = Package {
    filename: "ffmpeg-n8.1.3-1018-g945159fc5b-win64-lgpl-shared-8.1.zip",
    bytes: 81_589_449,
    sha256: "ee25bbe9f737686b2184ff119cada3f3db3371e73d9a5839c63feaee84537d4e",
    sources: [
        "https://cdn.bowerbird.cn/tools/ffmpeg/n8.1.3-lgpl-shared/ffmpeg-n8.1.3-1018-g945159fc5b-win64-lgpl-shared-8.1.zip",
        "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-win64-lgpl-shared-8.1.zip",
    ],
};

fn package() -> AppResult<&'static Package<'static>> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Ok(&WINDOWS_X64),
        // macos-arm64 and macos-x64 will each supply their own pinned package.
        _ => Err(error("当前平台的视频处理组件下载暂未开放")),
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    phase: &'static str,
    downloaded_bytes: u64,
    total_bytes: u64,
    message: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

struct Setup {
    cancel: AtomicBool,
    result: watch::Sender<Option<Result<(), String>>>,
    progress: watch::Sender<Progress>,
}

impl Setup {
    fn new(total_bytes: u64) -> Self {
        Self {
            cancel: AtomicBool::new(false),
            result: watch::channel(None).0,
            progress: watch::channel(Progress {
                phase: "downloading",
                downloaded_bytes: 0,
                total_bytes,
                message: "正在连接下载服务器",
                error: None,
            })
            .0,
        }
    }

    fn report(&self, phase: &'static str, downloaded_bytes: u64, message: &'static str) {
        let total_bytes = self.progress.borrow().total_bytes;
        self.progress.send_replace(Progress {
            phase,
            downloaded_bytes,
            total_bytes,
            message,
            error: None,
        });
    }
}

static ACTIVE: Mutex<Option<Arc<Setup>>> = Mutex::new(None);

fn active() -> MutexGuard<'static, Option<Arc<Setup>>> {
    ACTIVE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn error(message: impl Into<String>) -> AppError {
    AppError::Other(message.into())
}

fn check_cancel(cancel: &AtomicBool) -> AppResult<()> {
    if cancel.load(Ordering::Relaxed) {
        return Err(error("已取消准备视频处理组件"));
    }
    Ok(())
}

fn allowed_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str().is_some_and(|host| {
            host == "cdn.bowerbird.cn"
                || host == "github.com"
                || host.ends_with(".githubusercontent.com")
        })
}

fn client() -> AppResult<Client> {
    Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(20))
        .redirect(redirect::Policy::custom(|attempt| {
            if attempt.previous().len() <= 6 && allowed_url(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("unexpected media tools redirect")
            }
        }))
        .build()
        .map_err(|_| error("无法启动视频处理组件下载，请检查网络后重试"))
}

async fn remove_part(part: &Path) -> AppResult<()> {
    match tokio::fs::remove_file(part).await {
        Ok(()) => Ok(()),
        Err(source) if source.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(source.into()),
    }
}

async fn download(
    http: &Client,
    package: &Package<'_>,
    part: &Path,
    cancel: &AtomicBool,
    mut progress: impl FnMut(TransferProgress),
) -> AppResult<()> {
    if tokio::fs::metadata(part)
        .await
        .is_ok_and(|file| file.len() > package.bytes)
    {
        remove_part(part).await?;
    }
    for (index, url) in package.sources.iter().enumerate() {
        check_cancel(cancel)?;
        let offset = tokio::fs::metadata(part).await.map_or(0, |file| file.len());
        progress(TransferProgress::Downloading(offset));
        match transfer(
            http,
            part,
            package.bytes,
            cancel,
            || std::future::ready(Ok((*url).to_owned())),
            &mut progress,
        )
        .await
        {
            Ok(()) => return check_cancel(cancel),
            Err(source @ AppError::Other(_)) => {
                check_cancel(cancel)?;
                // Transport reports protocol errors separately from recoverable connection failures.
                let message = source.to_string();
                if message.starts_with("下载服务返回 HTTP")
                    || message.starts_with("下载服务器返回了错误的断点范围")
                    || message.starts_with("下载文件超过已知大小")
                {
                    remove_part(part).await?;
                }
                if index + 1 == package.sources.len() {
                    tracing::warn!(%source, "media tools download exhausted");
                    return Err(error("视频处理组件下载失败，请检查网络后重试。"));
                }
                tracing::info!(%source, "switching media tools download source");
            }
            Err(source) => return Err(source),
        }
    }
    unreachable!("a package always has a primary and backup source")
}

async fn verify_archive(package: &Package<'_>, part: &Path, cancel: &AtomicBool) -> AppResult<()> {
    let actual = hash(part, cancel, |_| {}).await?;
    if actual != package.sha256 {
        remove_part(part).await?;
        return Err(error("视频处理组件校验失败，请重新下载。"));
    }
    Ok(())
}

fn safe_dll_name(file: &str) -> bool {
    let Some(stem) = file.strip_suffix(".dll") else {
        return false;
    };
    let device = stem
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    !device.is_empty()
        && !matches!(device.as_str(), "con" | "prn" | "aux" | "nul")
        && !["com", "lpt"].iter().any(|prefix| {
            device
                .strip_prefix(*prefix)
                .is_some_and(|suffix| matches!(suffix.as_bytes(), [b'0'..=b'9']))
        })
        && stem
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

fn extract(part: &Path, staging: &Path, wrapper: &str, cancel: &AtomicBool) -> AppResult<()> {
    let archive_error =
        |source: zip::result::ZipError| error(format!("无法读取视频处理组件压缩包（{source}）"));
    let mut zip = zip::ZipArchive::new(File::open(part)?).map_err(archive_error)?;
    let bin = staging.join("bin");
    fs::create_dir(&bin)?;
    let mut unpacked = 0_u64;
    let mut buffer = vec![0; 1024 * 1024];
    for index in 0..zip.len() {
        check_cancel(cancel)?;
        let mut entry = zip.by_index(index).map_err(archive_error)?;
        let name = entry.name().trim_end_matches('/');
        if entry.enclosed_name().is_none()
            || name.contains(['\\', ':'])
            || name.split('/').any(|part| matches!(part, "" | "." | ".."))
            || entry.is_symlink()
        {
            return Err(error("视频处理组件压缩包包含不安全路径"));
        }
        if entry.is_dir() {
            continue;
        }
        let parts = name
            .strip_prefix(wrapper)
            .and_then(|tail| tail.strip_prefix('/'))
            .unwrap_or(name);
        let path = if let Some(file) = parts.strip_prefix("bin/") {
            match file {
                "ffmpeg.exe" | "ffprobe.exe" => bin.join(file),
                dll if safe_dll_name(dll) => bin.join(dll),
                _ => continue,
            }
        } else {
            match parts {
                "LICENSE.txt" | "COPYING" | "COPYING.LGPLv2.1" | "COPYING.LGPLv3"
                | "COPYING.GPLv3" => staging.join(parts),
                _ => continue,
            }
        };
        let mut file = File::options().write(true).create_new(true).open(path)?;
        loop {
            check_cancel(cancel)?;
            let count = entry.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            unpacked += count as u64;
            if unpacked > MAX_UNPACKED_BYTES {
                return Err(error("视频处理组件解压大小异常"));
            }
            file.write_all(&buffer[..count])?;
        }
    }
    if !staging.join("LICENSE.txt").is_file()
        || !bin.join("ffmpeg.exe").is_file()
        || !bin.join("ffprobe.exe").is_file()
    {
        return Err(error("视频处理组件压缩包缺少运行文件或许可文本"));
    }
    Ok(())
}

async fn verify_with_retry<F: std::future::Future<Output = AppResult<()>>>(
    cancel: &AtomicBool,
    timeout: Duration,
    mut verify: impl FnMut() -> F,
) -> AppResult<()> {
    let mut retried = false;
    loop {
        check_cancel(cancel)?;
        let result = tokio::select! {
            biased;
            _ = wait_cancel(cancel) => return check_cancel(cancel),
            result = tokio::time::timeout(timeout, verify()) => result,
        };
        check_cancel(cancel)?;
        match result {
            Ok(result) => return result,
            Err(_) if retried => return Err(error("视频处理组件启动自检超时")),
            Err(_) => retried = true,
        }
    }
}

async fn verify_binary(path: &Path, tool: Tool) -> AppResult<()> {
    let mut command = tokio::process::Command::from(tools::command(path));
    command
        .arg("-version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // Creating the process itself can block during a Windows security scan.
    let child = tokio::task::spawn_blocking(move || command.spawn())
        .await
        .map_err(|_| error("视频处理组件启动自检中断"))?
        .map_err(|source| tools::spawn_error(tool, path, source))?;
    let output = child.wait_with_output().await?;
    if !output.status.success()
        || !output
            .stdout
            .starts_with(format!("{} version ", tool.name()).as_bytes())
    {
        return Err(error(format!(
            "视频处理组件启动自检失败（{}）",
            tool.name()
        )));
    }
    Ok(())
}

async fn verify_binaries(staging: &Path, cancel: &AtomicBool) -> AppResult<()> {
    for tool in [Tool::Ffmpeg, Tool::Ffprobe] {
        let path = staging.join("bin").join(format!("{}.exe", tool.name()));
        verify_with_retry(cancel, Duration::from_secs(60), || {
            verify_binary(&path, tool)
        })
        .await?;
    }
    check_cancel(cancel)
}

async fn rename_package(from: &Path, to: &Path, cancel: Option<&AtomicBool>) -> AppResult<()> {
    // Windows file scanners can hold the extracted executables and DLLs for several seconds.
    // Allow up to 9.05 seconds of backoff for access, sharing and lock violations.
    let mut retry_delays = [50, 100, 200, 400, 800, 1000, 1200, 1500, 1800, 2000].into_iter();
    loop {
        if let Some(cancel) = cancel {
            check_cancel(cancel)?;
        }
        let source = match tokio::fs::rename(from, to).await {
            Ok(()) => return Ok(()),
            Err(source) => source,
        };
        if !cfg!(windows) || !matches!(source.raw_os_error(), Some(5 | 32 | 33)) {
            return Err(source.into());
        }
        let Some(delay) = retry_delays.next() else {
            return Err(source.into());
        };
        let backoff = tokio::time::sleep(Duration::from_millis(delay));
        if let Some(cancel) = cancel {
            tokio::select! {
                _ = wait_cancel(cancel) => return check_cancel(cancel),
                _ = backoff => {}
            }
        } else {
            backoff.await;
        }
    }
}

fn publish_error(operation: &str, failure: AppError) -> AppError {
    let AppError::Io(source) = failure else {
        return failure;
    };
    tracing::warn!(operation, os_error = ?source.raw_os_error(), "media tools directory rename failed");
    error(format!("{operation}失败（{source}）"))
}

async fn publish(staging: tempfile::TempDir, root: &Path, cancel: &AtomicBool) -> AppResult<()> {
    let previous = root.with_file_name(format!(
        "{MANAGED_FFMPEG_VERSION}.previous-{}",
        Uuid::new_v4()
    ));
    let had_previous = match rename_package(root, &previous, Some(cancel)).await {
        Ok(()) => true,
        Err(AppError::Io(source)) if source.kind() == io::ErrorKind::NotFound => false,
        Err(source) => return Err(publish_error("备份旧视频处理组件目录", source)),
    };
    if let Err(source) = rename_package(staging.path(), root, Some(cancel)).await {
        let failed = publish_error("切换新视频处理组件目录", source);
        if had_previous {
            // Restore the old installation even when the user cancelled the switch.
            if let Err(source) = rename_package(&previous, root, None).await {
                let restore_failed = publish_error("恢复旧视频处理组件目录", source);
                return Err(error(format!("{failed}，{restore_failed}")));
            }
        }
        return Err(failed);
    }
    let _ = staging.keep();
    if had_previous {
        if let Err(source) = tokio::fs::remove_dir_all(previous).await {
            tracing::warn!(os_error = ?source.raw_os_error(), "could not remove previous media tools");
        }
    }
    Ok(())
}

async fn install(package: &'static Package<'static>, setup: &Arc<Setup>) -> AppResult<()> {
    let root = tools::managed_ffmpeg_root()?;
    let parent = root
        .parent()
        .ok_or_else(|| error("无法定位视频处理组件目录"))?;
    if free_bytes(parent)? < MIN_FREE_BYTES {
        return Err(error("磁盘空间不足，请释放至少 350 MiB 空间后重试。"));
    }
    fs::create_dir_all(parent)?;
    let part = parent.join(format!("{}.part", package.filename));
    let http = client()?;
    download(
        &http,
        package,
        &part,
        &setup.cancel,
        |progress| match progress {
            TransferProgress::Downloading(bytes) => {
                setup.report("downloading", bytes, "正在下载视频处理组件")
            }
            TransferProgress::Reconnecting(bytes) => {
                setup.report("downloading", bytes, "下载连接中断，正在重连")
            }
        },
    )
    .await?;
    setup.report("verifying", package.bytes, "正在校验下载文件");
    verify_archive(package, &part, &setup.cancel).await?;
    setup.report("extracting", package.bytes, "正在解压视频处理组件");
    let parent = parent.to_owned();
    let stage_setup = setup.clone();
    let stage_part = part.clone();
    let staging = tokio::task::spawn_blocking(move || {
        let staging = tempfile::Builder::new()
            .prefix(&format!("{MANAGED_FFMPEG_VERSION}.staging-{}", Uuid::new_v4()))
            .rand_bytes(0)
            .tempdir_in(parent)?;
        let wrapper = package.filename.trim_end_matches(".zip");
        extract(&stage_part, staging.path(), wrapper, &stage_setup.cancel)?;
        fs::write(staging.path().join("NOTICE-LGPL.txt"), format!(
            "FFmpeg {MANAGED_FFMPEG_VERSION}\nGNU Lesser General Public License v3. See LICENSE.txt.\n\
             FFmpeg runs as a separate executable using shared libraries.\n\
             Upstream build: {}\nFFmpeg source: https://github.com/FFmpeg/FFmpeg/tree/945159fc5b\n\
             Build recipes: https://github.com/FFmpeg-Builds/FFmpeg-Builds\n\
             Referenced GPL v3 license text: https://www.gnu.org/licenses/gpl-3.0.txt\n",
            package.sources[1]
        ))?;
        Ok::<_, AppError>(staging)
    }).await.map_err(|_| error("视频处理组件解压中断，请重试。"))??;
    setup.report(
        "checking",
        package.bytes,
        "正在首次检查组件能否运行（系统安全扫描可能需要十几秒）",
    );
    verify_binaries(staging.path(), &setup.cancel).await?;
    // ACTIVE still owns the installation; leave its mutex free for cancellation during backoff.
    publish(staging, &root, &setup.cancel).await?;
    if let Err(source) = remove_part(&part).await {
        tracing::warn!(%source, "could not remove media tools archive");
    }
    if !tokio::task::spawn_blocking(tools::is_available)
        .await
        .unwrap_or(false)
    {
        return Err(error(
            "视频处理组件已下载，但无法启动。请检查组件配置后重试。",
        ));
    }
    Ok(())
}

async fn run_setup(app: AppHandle, setup: Arc<Setup>) {
    let mut updates = setup.progress.subscribe();
    let emit = |progress: Progress| {
        let _ = app.emit(EVENT, progress);
    };
    let worker = tauri::async_runtime::spawn({
        let setup = setup.clone();
        async move {
            check_cancel(&setup.cancel)?;
            if media_tools_status().await?.ready {
                return Ok(());
            }
            install(package()?, &setup).await
        }
    });
    tokio::pin!(worker);
    let mut ticker = tokio::time::interval(Duration::from_millis(150));
    let result = loop {
        tokio::select! {
            _ = ticker.tick() => emit(updates.borrow_and_update().clone()),
            finished = &mut worker => break finished
                .map_err(|_| error("视频处理组件准备异常，请重试。"))
                .and_then(|result| result),
        }
    };
    let current = updates.borrow().clone();
    let mut slot = active();
    let terminal = match &result {
        Ok(()) => Progress {
            phase: "ready",
            message: "视频处理组件已就绪",
            ..current
        },
        Err(_) if setup.cancel.load(Ordering::Relaxed) => Progress {
            phase: "cancelled",
            message: "已取消准备视频处理组件",
            ..current
        },
        Err(source) => Progress {
            phase: "error",
            message: "视频处理组件准备失败",
            error: Some(source.to_string()),
            ..current
        },
    };
    emit(terminal);
    setup
        .result
        .send_replace(Some(result.map_err(|source| source.to_string())));
    *slot = None;
}

#[derive(Serialize)]
pub(crate) struct Status {
    ready: bool,
}

#[tauri::command]
pub(crate) async fn media_tools_status() -> AppResult<Status> {
    let ready = tokio::task::spawn_blocking(tools::is_available)
        .await
        .map_err(|_| error("无法检查视频处理组件状态"))?;
    Ok(Status { ready })
}

#[tauri::command]
pub(crate) async fn media_tools_ensure(app: AppHandle) -> AppResult<Status> {
    let mut result = {
        let mut slot = active();
        let setup = slot.get_or_insert_with(|| {
            let setup = Arc::new(Setup::new(package().map_or(0, |package| package.bytes)));
            tauri::async_runtime::spawn(run_setup(app, setup.clone()));
            setup
        });
        setup.result.subscribe()
    };
    let result = result
        .wait_for(Option::is_some)
        .await
        .map_err(|_| error("视频处理组件准备已中断"))?;
    result
        .as_ref()
        .expect("setup has finished")
        .as_ref()
        .map_err(|message| error(message.clone()))?;
    Ok(Status { ready: true })
}

#[tauri::command]
pub(crate) fn media_tools_cancel() {
    if let Some(setup) = active().as_ref() {
        setup.cancel.store(true, Ordering::Relaxed);
    }
}

pub(crate) fn shutdown() {
    media_tools_cancel();
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Body,
        http::{header, HeaderMap, StatusCode},
        response::Response,
        routing::get,
        Router,
    };
    use futures_util::stream;
    use sha2::{Digest, Sha256};

    async fn serve(router: Router) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (base, server)
    }

    fn fixture_client() -> Client {
        Client::builder().no_proxy().build().unwrap()
    }

    #[tokio::test]
    async fn first_self_check_timeout_retries_and_succeeds() {
        let mut attempts = 0;
        verify_with_retry(&AtomicBool::new(false), Duration::from_millis(10), || {
            attempts += 1;
            let first = attempts == 1;
            async move {
                if first {
                    std::future::pending::<()>().await;
                }
                Ok(())
            }
        })
        .await
        .unwrap();
        assert_eq!(attempts, 2);
    }

    #[tokio::test]
    async fn second_self_check_timeout_returns_timeout_error() {
        let mut attempts = 0;
        let result = verify_with_retry(&AtomicBool::new(false), Duration::from_millis(10), || {
            attempts += 1;
            std::future::pending()
        })
        .await;
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("视频处理组件启动自检超时"));
        assert_eq!(attempts, 2);
    }

    #[tokio::test]
    async fn cancel_interrupts_pending_self_check_without_retry() {
        let cancel = AtomicBool::new(false);
        let mut attempts = 0;
        let check = verify_with_retry(&cancel, Duration::from_secs(60), || {
            attempts += 1;
            async {
                cancel.store(true, Ordering::Relaxed);
                std::future::pending().await
            }
        });
        let result = tokio::time::timeout(Duration::from_secs(2), check)
            .await
            .unwrap();
        assert!(result.unwrap_err().to_string().contains("已取消"));
        assert_eq!(attempts, 1);
    }

    #[tokio::test]
    async fn primary_404_clears_partial_and_downloads_from_backup() {
        let (base, server) = serve(
            Router::new()
                .route("/primary", get(|| async { StatusCode::NOT_FOUND }))
                .route(
                    "/backup",
                    get(|headers: HeaderMap| async move {
                        assert!(!headers.contains_key(header::RANGE));
                        "fixture"
                    }),
                ),
        )
        .await;
        let primary = format!("{base}/primary");
        let backup = format!("{base}/backup");
        let digest = format!("{:x}", Sha256::digest(b"fixture"));
        let package = Package {
            filename: "test.zip",
            bytes: 7,
            sha256: &digest,
            sources: [&primary, &backup],
        };
        let temp = tempfile::tempdir().unwrap();
        let part = temp.path().join("test.part");
        fs::write(&part, b"bad").unwrap();
        let cancel = AtomicBool::new(false);
        download(&fixture_client(), &package, &part, &cancel, |_| {})
            .await
            .unwrap();
        verify_archive(&package, &part, &cancel).await.unwrap();
        assert_eq!(fs::read(part).unwrap(), b"fixture");
        server.abort();
    }

    #[tokio::test]
    async fn sha_mismatch_removes_download_before_it_can_be_extracted() {
        let (base, server) = serve(Router::new().route("/", get(|| async { "wrong" }))).await;
        let package = Package {
            filename: "test.zip",
            bytes: 5,
            sha256: WINDOWS_X64.sha256,
            sources: [&base, &base],
        };
        let temp = tempfile::tempdir().unwrap();
        let part = temp.path().join("test.part");
        let cancel = AtomicBool::new(false);
        download(&fixture_client(), &package, &part, &cancel, |_| {})
            .await
            .unwrap();
        assert!(verify_archive(&package, &part, &cancel)
            .await
            .unwrap_err()
            .to_string()
            .contains("校验失败"));
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
        server.abort();
    }

    #[test]
    fn zip_slip_is_rejected_even_for_entries_that_would_be_skipped() {
        for bad_path in [
            "../outside.txt",
            "bundle/bin/../file",
            "/absolute.txt",
            "C:/absolute.txt",
            "bundle\\..\\outside.txt",
        ] {
            let temp = tempfile::tempdir().unwrap();
            let part = temp.path().join("test.zip");
            let staging = temp.path().join("stage");
            fs::create_dir(&staging).unwrap();
            let mut writer = zip::ZipWriter::new(File::create(&part).unwrap());
            writer
                .start_file(bad_path, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"bad file").unwrap();
            writer.finish().unwrap();
            let result = extract(&part, &staging, "bundle", &AtomicBool::new(false));
            assert!(
                result.unwrap_err().to_string().contains("不安全路径"),
                "{bad_path}"
            );
            assert!(!temp.path().join("outside.txt").exists());
        }
    }

    #[tokio::test]
    async fn cancel_interrupts_body_and_preserves_partial_without_contacting_backup() {
        let contacted_backup = Arc::new(AtomicBool::new(false));
        let (base, server) = serve(
            Router::new()
                .route(
                    "/primary",
                    get(|| async {
                        let body = stream::once(async {
                            Ok::<_, io::Error>(axum::body::Bytes::from_static(b"abc"))
                        })
                        .chain(stream::pending());
                        Response::new(Body::from_stream(body))
                    }),
                )
                .route(
                    "/backup",
                    get({
                        let contacted_backup = contacted_backup.clone();
                        move || async move {
                            contacted_backup.store(true, Ordering::Relaxed);
                            StatusCode::NOT_FOUND
                        }
                    }),
                ),
        )
        .await;
        let primary = format!("{base}/primary");
        let backup = format!("{base}/backup");
        let package = Package {
            filename: "test.zip",
            bytes: 7,
            sha256: "",
            sources: [&primary, &backup],
        };
        let temp = tempfile::tempdir().unwrap();
        let part = temp.path().join("test.part");
        let cancel = AtomicBool::new(false);
        let http = fixture_client();
        use futures_util::StreamExt;
        let operation = async {
            tokio::join!(download(&http, &package, &part, &cancel, |_| {}), async {
                while !part.exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                cancel.store(true, Ordering::Relaxed);
            },)
            .0
        };
        let result = tokio::time::timeout(Duration::from_secs(3), operation)
            .await
            .unwrap();
        assert!(result.unwrap_err().to_string().contains("已取消"));
        assert_eq!(fs::read(&part).unwrap(), b"abc");
        assert!(!contacted_backup.load(Ordering::Relaxed));
        server.abort();
    }

    #[test]
    fn redirects_require_https_and_exact_allowed_host_boundaries() {
        for value in [
            "https://cdn.bowerbird.cn/",
            "https://github.com/",
            "https://release-assets.githubusercontent.com/",
            "https://objects.githubusercontent.com/",
        ] {
            assert!(allowed_url(&Url::parse(value).unwrap()), "{value}");
        }
        for value in [
            "http://github.com/",
            "https://github.com.example.net/",
            "https://othergithubusercontent.com/",
            "https://github.com@example.net/",
        ] {
            assert!(!allowed_url(&Url::parse(value).unwrap()), "{value}");
        }
    }

    #[cfg(windows)]
    fn lock_against_rename(path: &Path) -> File {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };

        File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
            .open(path)
            .unwrap()
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn publish_waits_for_a_locked_dll_past_one_second() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("installed");
        let staging = tempfile::tempdir_in(temp.path()).unwrap();
        let dll = staging.path().join("test.dll");
        fs::write(&dll, b"new").unwrap();
        let locked = lock_against_rename(&dll);
        let error = fs::rename(staging.path(), &root).unwrap_err();
        assert!(matches!(error.raw_os_error(), Some(5 | 32 | 33)));
        eprintln!("locked DLL rename returned Windows error {error}");

        let cancel = AtomicBool::new(false);
        let (result, ()) = tokio::join!(publish(staging, &root, &cancel), async move {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            drop(locked);
        });
        result.unwrap();
        assert_eq!(fs::read(root.join("test.dll")).unwrap(), b"new");
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn cancel_during_directory_switch_restores_the_old_installation() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("installed");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("old"), b"old").unwrap();
        let staging = tempfile::tempdir_in(temp.path()).unwrap();
        let locked = lock_against_rename(staging.path());
        let cancel = AtomicBool::new(false);

        let result = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(publish(staging, &root, &cancel), async {
                while root.exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                cancel.store(true, Ordering::Relaxed);
            })
            .0
        })
        .await
        .unwrap();
        drop(locked);
        assert!(result.unwrap_err().to_string().contains("已取消"));
        assert_eq!(fs::read(root.join("old")).unwrap(), b"old");
    }

    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    #[tokio::test]
    #[ignore = "uses the hosted LGPL archive or BOWERBIRD_TEST_FFMPEG_ARCHIVE"]
    async fn pinned_archive_installs_real_binaries() {
        const CHILD: &str = "BOWERBIRD_TEST_ISOLATED_FFMPEG_INSTALL";
        if std::env::var_os(CHILD).is_none() {
            let temp = tempfile::tempdir().unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "commands::ffmpeg_setup::tests::pinned_archive_installs_real_binaries",
                    "--ignored",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .env("APPDATA", temp.path())
                .env_remove("BOWERBIRD_FFMPEG_BINARY")
                .env_remove("BOWERBIRD_FFPROBE_BINARY")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        let root = tools::managed_ffmpeg_root().unwrap();
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("old"), b"old").unwrap();
        if let Some(fixture) = std::env::var_os("BOWERBIRD_TEST_FFMPEG_ARCHIVE") {
            let part = root
                .parent()
                .unwrap()
                .join(format!("{}.part", WINDOWS_X64.filename));
            fs::copy(fixture, &part).unwrap();
        }
        let setup = Arc::new(Setup::new(WINDOWS_X64.bytes));
        install(&WINDOWS_X64, &setup)
            .await
            .unwrap_or_else(|source| {
                panic!(
                    "media tools install failed at {}: {source}",
                    setup.progress.borrow().phase
                )
            });
        assert!(root.join("LICENSE.txt").is_file());
        assert!(root.join("NOTICE-LGPL.txt").is_file());
        assert!(!root.join("bin/ffplay.exe").exists());
        assert!(!root.join("old").exists());
        assert_eq!(fs::read_dir(root.parent().unwrap()).unwrap().count(), 1);
        for tool in [Tool::Ffmpeg, Tool::Ffprobe] {
            let expected =
                fs::canonicalize(root.join("bin").join(format!("{}.exe", tool.name()))).unwrap();
            assert_eq!(tools::resolve(tool).unwrap(), expected);
        }
    }
}
