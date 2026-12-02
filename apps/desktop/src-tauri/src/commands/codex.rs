//! 反推 / 生成 / 安装登录 / 会话回看命令。
//!
//! 理解类（反推 / 命名 / 归类）经 understand provider 抽象按权益路由（codex CLI 或
//! Bowerbird Cloud）；生成经 gen provider 抽象可选 codex / 即梦 / Cloud。命令名仍叫
//! `codex_*` 是历史保留（见 PROJECT.md 约定 1），语义已泛化。
//! 流式：通过 event `codex://chunk` 推 Chunk（Delta / Done / Error / Submit 等）。

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::mpsc;
use ulid::Ulid;

use crate::cloud::EntitlementService;
use crate::codex::codex_cli::{codex_command, codex_home, resolve_codex_binary};
use crate::codex::{h3_image, resolve_gen_provider};
use crate::codex::types::{Chunk, CodexRequest, CodexResult};
use crate::codex::understand::{
    resolve_entitled_understand_provider, resolve_understand_provider_with_choice,
    UnderstandOperation,
};
use crate::core::caption;
use crate::core::library::{GenerationHistoryTurn, PromptedAsset};
use crate::core::paths::LibraryPaths;
use crate::core::settings::SettingsState;
use crate::db::Database;
use crate::error::AppError;

pub(crate) const DEFAULT_DESCRIBE_INSTRUCTION: &str = "请描述这张图片";

pub(super) async fn require_byo(
    entitlement: &EntitlementService,
    auth: &crate::cloud::AuthClient,
) -> Result<(), AppError> {
    let snapshot = entitlement.current_or_sync(auth).await;
    if snapshot.policy.can_use_byo {
        Ok(())
    } else {
        Err(AppError::Other("升级 Pro 解锁本机 Codex / 即梦 CLI".into()))
    }
}

/// codex 可用性检测结果。`ok=false` 时 `reason` 给出置灰提示文案。
#[derive(Debug, Clone, Serialize)]
pub struct CodexHealth {
    pub ok: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signed_in: Option<bool>,
}

fn codex_signed_in() -> bool {
    codex_home().is_some_and(|home| {
        std::fs::metadata(home.join("auth.json")).is_ok_and(|entry| entry.len() > 0)
    })
}
/// Recheck at the native submission boundary, including default and restored selections.
pub(super) async fn require_generation_cli(app: &AppHandle, provider: &str) -> Result<(), AppError> {
    if provider == "jimeng" {
        let health = super::jimeng::dreamina_health(Some(true)).await?;
        if !health.ok {
            let _ = app.emit("dreamina://health-changed", &health);
            return Err(AppError::Other(health.reason));
        }
    } else if matches!(provider, "codex" | "default") {
        let health = codex_health().await?;
        if !health.ok {
            let _ = app.emit("codex://health-changed", &health);
            return Err(AppError::Other(health.reason));
        }
    }
    Ok(())
}

/// 检测 codex CLI 是否就绪：① CLI 可执行；② Bowerbird 独立目录内 auth.json 非空。
/// 任一不满足返回 `ok=false` + 中文 reason。注意：免费档反推/生成走 Bowerbird Cloud，**不依赖此检测结果**——
/// 前端「环境就绪」应按权益路由判断（见 `lib/entitlement.ts` understandReady），而非直判 codexHealth。
/// 跨平台：binary 经 `resolve_codex_binary`（Windows 找 codex.cmd、补 %APPDATA%\npm）、
/// home 经 `codex_home` 固定到应用私有目录，忽略系统 CODEX_HOME。
#[tauri::command]
pub async fn codex_health() -> Result<CodexHealth, AppError> {
    let binary = resolve_codex_binary();
    let binary_ok = if let Some(binary) = binary.as_deref() {
        codex_command(binary)
            .arg("--version")
            .output()
            .await
            .map(|o| o.status.success())
            .unwrap_or(false)
    } else {
        false
    };
    let logged_in = codex_signed_in();
    if !binary_ok {
        return Ok(CodexHealth {
            ok: false,
            signed_in: Some(logged_in),
            reason: "未检测到可用的 Codex CLI，请在自有订阅设置中安装。".into(),
        });
    }
    if !logged_in {
        return Ok(CodexHealth {
            ok: false,
            signed_in: Some(false),
            reason: "Codex 自有订阅未登录，请先登录授权。".into(),
        });
    }
    Ok(CodexHealth {
        ok: true,
        signed_in: Some(true),
        reason: String::new(),
    })
}

/// File-backed credentials belong to Bowerbird; logout must also work when the CLI is missing.
#[tauri::command]
pub async fn codex_logout(app: AppHandle) -> Result<CodexHealth, AppError> {
    let setup = SETUP_CANCEL.lock().unwrap();
    if setup.as_ref().is_some_and(|sender| !sender.is_closed()) {
        return Err(AppError::Codex("请先取消正在进行的 Codex 安装或登录，再退出登录".into()));
    }
    let app_dir = crate::codex::codex_cli::app_data_dir()
        .ok_or_else(|| AppError::Codex("无法定位园丁鸟的 Codex 登录目录".into()))?;
    crate::cli_credentials::clear_codex_auth(&app_dir)
        .map_err(|error| AppError::Codex(format!("退出 Codex 登录失败：{error}")))?;
    let _ = app.emit("codex://health-changed", ());
    Ok(CodexHealth { ok: false, signed_in: Some(false), reason: "Bowerbird 的 Codex 未登录，请在设置中登录".into() })
}

/// 当前安装/登录引导的取消信号（与反推 `DESCRIBE_CANCEL` / 生成 `GENERATE_CANCEL` 独立；
/// onboarding 顺序执行，不会并发）。
static SETUP_CANCEL: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>> =
    std::sync::Mutex::new(None);

/// 一键安装 codex CLI（`codex exec` 主线零改动，仅替代用户手敲 `npm install -g`）：
/// 主体在 [`crate::codex::install`]——优先从 npm registry 直装官方独立二进制
/// （npmmirror → npmjs，sha512 校验，**无需 Node.js**；进度经 `codex://setup-progress`
/// 推前端，含 percent 进度）；直装失败且本机有 npm 时回退 `npm install -g`。
/// 可取消（`SETUP_CANCEL`）。成功 emit `codex://health-changed` 让各处自刷新。
#[tauri::command]
pub async fn codex_install(app: AppHandle) -> Result<CodexHealth, AppError> {
    let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
    SETUP_CANCEL.lock().unwrap().replace(cancel_tx);
    let result = crate::codex::install::install_codex(&app, &mut cancel_rx).await;
    SETUP_CANCEL.lock().unwrap().take();
    match result {
        Ok(()) => {
            let _ = app.emit("codex://health-changed", ());
            Ok(CodexHealth {
                ok: true,
                signed_in: None,
                reason: String::new(),
            })
        }
        // 取消以错误抛出（前端 catch「已取消」回 idle 可重试，不显示为红色失败）。
        Err(AppError::Codex(reason)) if reason == "已取消" => Err(AppError::Codex(reason)),
        Err(AppError::Codex(reason)) => Ok(CodexHealth { ok: false, signed_in: None, reason }),
        Err(e) => Ok(CodexHealth {
            ok: false,
            signed_in: None,
            reason: e.to_string(),
        }),
    }
}

/// 一键 OAuth 登录：spawn `codex login`（codex 自己开系统浏览器走 ChatGPT 授权），
/// 等其退出后复查 `~/.codex/auth.json`。可取消（300s 超时 + `kill_on_drop`）。
/// 成功 emit `codex://health-changed` 让各处自刷新。
#[tauri::command]
pub async fn codex_login(app: AppHandle) -> Result<CodexHealth, AppError> {
    let binary = resolve_codex_binary()
        .ok_or_else(|| AppError::Codex("未检测到 codex CLI，请先点「安装 codex CLI」".into()))?;
    let mut cmd = codex_command(&binary);
    cmd.arg("login");
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::Codex(format!("启动 codex login 失败: {e}")))?;

    // codex login 会自己打开浏览器；提示用户去浏览器完成授权。
    let _ = app.emit(
        "codex://setup-progress",
        serde_json::json!({ "stage": "login", "line": "请在打开的浏览器中登录 ChatGPT…" }),
    );

    // 排空 stdout/stderr（device code / 提示可能打到 stdout），供失败诊断。
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let drain = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        if let Some(mut s) = stdout {
            let _ = s.read_to_end(&mut buf).await;
        }
        if let Some(mut s) = stderr {
            let _ = s.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).to_string()
    });

    let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
    SETUP_CANCEL.lock().unwrap().replace(cancel_tx);

    let status = tokio::select! {
        r = tokio::time::timeout(Duration::from_secs(300), child.wait()) => match r {
            Ok(s) => s.map_err(|e| AppError::Codex(format!("等待 codex login 失败: {e}")))?,
            Err(_) => return Err(AppError::Codex("codex login 超时（300s），请重试".into())),
        },
        _ = &mut cancel_rx => return Err(AppError::Codex("已取消".into())),
    };
    SETUP_CANCEL.lock().unwrap().take();
    let drain_str = drain.await.unwrap_or_default();

    if !status.success() {
        let head: String = drain_str.trim().chars().take(500).collect();
        return Ok(CodexHealth {
            ok: false,
            signed_in: Some(codex_signed_in()),
            reason: format!("codex login 退出 {} | {head}", status),
        });
    }
    // 复查 auth.json（复用 codex_health 的登录态判定）。
    if !codex_signed_in() {
        return Ok(CodexHealth {
            ok: false,
            signed_in: Some(false),
            reason: "未检测到 Bowerbird 独立登录态，请在设置中重试登录"
                .into(),
        });
    }
    let _ = app.emit("codex://health-changed", ());
    Ok(CodexHealth {
        ok: true,
        signed_in: Some(true),
        reason: String::new(),
    })
}

/// 取消正在进行的安装 / 登录（`codex_install` / `codex_login`）。无任务在跑则空操作。
#[tauri::command]
pub async fn cancel_codex_setup() -> Result<(), AppError> {
    if let Some(tx) = SETUP_CANCEL.lock().unwrap().take() {
        let _ = tx.send(());
    }
    Ok(())
}

/// 为单个资产生成提示词并写回 asset_prompts（批量由前端循环）。
#[tauri::command]
pub async fn codex_generate_prompt_for_asset(
    db: State<'_, Arc<Database>>,
    cloud_client: State<'_, crate::cloud::CloudClient>,
    auth_client: State<'_, crate::cloud::AuthClient>,
    entitlement: State<'_, EntitlementService>,
    asset_id: String,
    role: String,
) -> Result<String, AppError> {
    let store_path = get_asset_store_path(&db, &asset_id).await?;

    let req = CodexRequest {
        instruction: "为这张图片生成一段适合 AI 绘画的提示词（描述主体、风格、构图、光影）".into(),
        reference_images: vec![PathBuf::from(store_path)],
        context_prompts: vec![],
        ratio: None,
        job_id: None,
        generate_num: None,
        transparent_background: None,
    };
    let p = resolve_entitled_understand_provider(
        &entitlement,
        cloud_client.inner().clone(),
        auth_client.inner().clone(),
        true,
    )
    .await?;
    let provider_name = p.name().to_string();
    let result = p.understand(UnderstandOperation::Autoname, req).await?;

    let prompt_id = Ulid::new().to_string();
    let db_for_write = db.inner().clone();
    let (pid, aid, role_for_write) = (prompt_id.clone(), asset_id.clone(), role.clone());
    let (text, pname) = (result.text, provider_name);
    tokio::task::spawn_blocking(move || {
        db_for_write.create_prompt(&pid, None, &text, Some("generated"), Some(&pname))?;
        db_for_write.link_prompt(&aid, &pid, &role_for_write)?;
        Ok::<_, AppError>(())
    })
    .await
    .map_err(|e| AppError::Other(e.to_string()))??;

    Ok(prompt_id)
}

/// Workflow descriptions have independent cancellation handles. The ordinary UI queue
/// keeps its legacy slot, so cancelling it cannot interrupt a workflow batch.
static DESCRIBE_CANCEL: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, Option<tokio::sync::oneshot::Sender<()>>>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

struct DescribeGuard(String);
impl DescribeGuard {
    fn register(id: String) -> Result<(Self, tokio::sync::oneshot::Receiver<()>), AppError> {
        let mut handles = DESCRIBE_CANCEL.lock().unwrap();
        if handles.contains_key(&id) {
            return Err(AppError::Codex("反推任务正在执行".into()));
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        handles.insert(id.clone(), Some(tx));
        Ok((Self(id), rx))
    }
}
impl Drop for DescribeGuard {
    fn drop(&mut self) { DESCRIBE_CANCEL.lock().unwrap().remove(&self.0); }
}

#[cfg(test)]
mod describe_parallel_tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_is_scoped_and_slots_are_released() {
        let (first, mut first_rx) = DescribeGuard::register("test-describe-first".into()).unwrap();
        let (second, mut second_rx) = DescribeGuard::register("test-describe-second".into()).unwrap();
        assert!(DescribeGuard::register(first.0.clone()).is_err());
        cancel_codex_describe(Some(first.0.clone())).await.unwrap();
        assert!(first_rx.try_recv().is_ok());
        assert!(matches!(second_rx.try_recv(), Err(tokio::sync::oneshot::error::TryRecvError::Empty)));
        // A cancelled operation owns its identity until its future exits.
        assert!(DescribeGuard::register(first.0.clone()).is_err());
        drop(first);
        let (replacement, _) = DescribeGuard::register("test-describe-first".into()).unwrap();
        drop(replacement);
        drop(second);
        assert!(!DESCRIBE_CANCEL.lock().unwrap().contains_key("test-describe-second"));
    }
}

/// 「反推」：让理解 provider 描述指定资产（按权益路由 codex CLI / Bowerbird Cloud），结果落 analyses(kind=caption)。
/// payload 同时存 session_id（codex 路由才有，Cloud 无），前端「在 codex 中打开」按钮据此唤起 `codex resume`。
/// 可取消：前端调 `cancel_codex_describe` 即中断本次执行（本机 CLI 子进程被 kill）。
#[tauri::command]
pub async fn codex_describe_asset(
    app: AppHandle,
    db: State<'_, Arc<Database>>,
    cloud_client: State<'_, crate::cloud::CloudClient>,
    auth_client: State<'_, crate::cloud::AuthClient>,
    entitlement: State<'_, EntitlementService>,
    asset_id: String,
    instruction: Option<String>,
    provider: Option<String>,
    job_id: Option<String>,
) -> Result<String, AppError> {
    let (_guard, mut cancel_rx) = DescribeGuard::register(job_id.unwrap_or_else(|| "legacy".into()))?;
    let store_path = get_asset_store_path(&db, &asset_id).await?;
    let instruction = instruction
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_DESCRIBE_INSTRUCTION.to_string());

    let req = CodexRequest {
        instruction: instruction.clone(),
        reference_images: vec![PathBuf::from(store_path)],
        context_prompts: vec![],
        ratio: None,
        job_id: None,
        generate_num: None,
        transparent_background: None,
    };
    let p = resolve_understand_provider_with_choice(
        &entitlement,
        cloud_client.inner().clone(),
        auth_client.inner().clone(),
        provider.as_deref(),
    )
    .await?;
    let provider_name = p.name().to_string();

    // 可取消：select codex 执行 与 取消信号。取消时 run future 被 drop，
    // codex 子进程靠 kill_on_drop 自动 kill。
    let run_fut = p.understand(UnderstandOperation::Caption, req);
    tokio::pin!(run_fut);
    let result = tokio::select! {
        biased;
        _ = &mut cancel_rx => {
            return Err(AppError::Codex("已取消".into()));
        },
        r = &mut run_fut => r,
    };
    let result = result?;
    let analysis_parsed = caption::parse(&result.text);
    let payload = caption::build_payload(
        &result.text,
        &instruction,
        result.session_id.as_deref(),
        &provider_name,
        &analysis_parsed,
    );

    let id = Ulid::new().to_string();
    let analysis = crate::core::library::Analysis {
        id: id.clone(),
        asset_id: asset_id.clone(),
        kind: "caption".to_string(),
        payload,
        provider: Some(provider_name),
        created_at: None,
    };
    let db_for_write = db.inner().clone();
    tokio::task::spawn_blocking(move || db_for_write.insert_analysis(&analysis))
        .await
        .map_err(|e| AppError::Other(e.to_string()))??;
    // 通知前端数据变更：触发反推后台化后，触发反推的组件可能早已卸载，
    // 由 App / AssetDetail 监听此事件按需刷新（创作板的 promptedAssets、详情页 analyses）。
    let _ = app.emit(
        "analyses://changed",
        serde_json::json!({ "asset_id": asset_id, "kind": "caption" }),
    );
    // 生成图有了反推数据后按反推文本重命名（命名只看文本的统一通路，见 autoname）。
    // 只对有 generation_meta 的资产生效；采集图的名字本就来自入库时的 caption，不重跑。
    let id_for_check = asset_id.clone();
    let db_for_check = db.inner().clone();
    let is_generated = tokio::task::spawn_blocking(move || {
        db_for_check
            .has_analysis(&id_for_check, "generation_meta")
            .unwrap_or(false)
    })
    .await
    .map_err(|e| AppError::Other(e.to_string()))?;
    if is_generated {
        crate::core::autoname::spawn_rename_from_caption(
            app.clone(),
            db.inner().clone(),
            asset_id.clone(),
        );
    }
    Ok(id)
}

/// 取消正在进行的反推（`codex_describe_asset`）。无任务在跑则空操作。
#[tauri::command]
pub async fn cancel_codex_describe(job_id: Option<String>) -> Result<(), AppError> {
    if let Some(tx) = DESCRIBE_CANCEL.lock().unwrap().get_mut(job_id.as_deref().unwrap_or("legacy")).and_then(Option::take) {
        let _ = tx.send(());
    }
    Ok(())
}

struct ActiveGeneration {
    turn_key: Option<String>,
    cancel: Option<tokio::sync::oneshot::Sender<()>>,
}

static GENERATE_CANCEL: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, ActiveGeneration>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

/// One owner from preflight through settlement, even when a cancelled job is unwinding.
pub(crate) struct GenerationGuard(String);
pub(crate) type GenerationCancellation = (GenerationGuard, tokio::sync::oneshot::Receiver<()>);

impl GenerationGuard {
    pub(crate) fn register(job_id: &str, turn_key: Option<&str>) -> Result<GenerationCancellation, AppError> {
        let mut jobs = GENERATE_CANCEL.lock().unwrap();
        if jobs.contains_key(job_id) {
            return Err(AppError::Other("这段生成会话已有任务在进行，请等待结束。".into()));
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        jobs.insert(job_id.into(), ActiveGeneration { turn_key: turn_key.map(String::from), cancel: Some(tx) });
        Ok((Self(job_id.into()), rx))
    }

    fn cancel(job_id: &str, turn_key: Option<&str>) -> bool {
        let mut jobs = GENERATE_CANCEL.lock().unwrap();
        if let Some(job) = jobs.get_mut(job_id) {
            if turn_key.is_none() || turn_key == job.turn_key.as_deref() {
                if let Some(tx) = job.cancel.take() { let _ = tx.send(()); }
                return true;
            }
        }
        false
    }
}

impl Drop for GenerationGuard {
    fn drop(&mut self) { GENERATE_CANCEL.lock().unwrap().remove(&self.0); }
}

/// 无论 provider、下载还是入库在哪一步失败，都必须把持久化任务推进到终态；否则下一次
/// 生成会把这条幽灵 `running` 行计入账号并发上限。
fn settle_generation_task(db: &Database, job_id: &str, result: &Result<(), AppError>) {
    let settled = match result {
        Ok(()) => crate::core::task_queue::Task::mark_done(db, job_id),
        Err(AppError::Codex(message)) if message == "已取消" => {
            crate::core::task_queue::Task::mark_cancelled(db, job_id)
        }
        Err(error) => crate::core::task_queue::Task::mark_failed(db, job_id, &error.to_string()),
    };
    if let Err(error) = settled {
        tracing::warn!("gen: failed to settle task {job_id}: {error}");
    }
}

/// 创作板「生成」：把最终 prompt + 参考图交 provider 出图（`provider` 参数选实现，
/// None/`codex` → CodexCliProvider、`jimeng` → DreaminaCliProvider、
/// `bowerbird-cloud`/`-standard`/`-lite` → BowerbirdCloudProvider 三档变体）。
/// provider 产出的源图由 `finalize_generation_assets` 入库。
///
/// - 流式：经 event `codex://chunk` 回前端（codex=Delta 逐字、即梦/Cloud=状态/伪进度）；
/// - 不写 `analyses`（生成 ≠ 分析）；来源元信息落 `generation_meta`。
/// 即梦/Cloud 画面比例档位（与前端创作板 RATIOS 同一套，creation/ratios.ts）。
const GEN_RATIO_PRESETS: [(&str, u32, u32); 7] = [
    ("1:1", 1, 1),
    ("3:4", 3, 4),
    ("4:3", 4, 3),
    ("2:3", 2, 3),
    ("3:2", 3, 2),
    ("16:9", 16, 9),
    ("9:16", 9, 16),
];

/// generation_meta 的 provider 是否 codex 系（含历史 key "codex-cli" 与前端裸 "codex"/"default"）。
fn generation_provider_is_codex(provider: Option<&str>) -> bool {
    matches!(provider, Some("codex" | "codex-cli" | "default"))
}

/// 宽高比按**对数距离**吸附到最近档位（对数尺度衡量比例差异，1:0.9 与 0.9:1 对称）。
fn nearest_ratio_key(width: u32, height: u32) -> Option<String> {
    if width == 0 || height == 0 {
        return None;
    }
    let target = (width as f64 / height as f64).ln();
    GEN_RATIO_PRESETS
        .iter()
        .map(|(key, w, h)| {
            let dist = ((*w as f64 / *h as f64).ln() - target).abs();
            (*key, dist)
        })
        .min_by(|a, b| a.1.partial_cmp(&b.1).expect("finite dist"))
        .map(|(key, _)| key.to_string())
}

/// 读首张参考图尺寸 → 吸附档位；读不出（缺文件/SVG 解码 0×0）→ None 维持「自动」。
fn snap_ratio_from_reference(path: &std::path::Path) -> Option<String> {
    let meta = crate::media::probe::probe(path).ok()?;
    nearest_ratio_key(meta.width, meta.height)
}

/// 可取消：前端调 `cancel_codex_create`，select 命中后 future 被 drop，本机 CLI 子进程靠
/// `kill_on_drop` 自动终止（Cloud/远端任务可能仍在运行，submit_id 保留可事后取回）。
///
/// 即梦/Cloud 续轮参考图合并：上一轮产出图在前（修改主体），显式挑选的参考图去重追加，
/// 截前 10（服务端参考图上限）。
fn merge_continuation_references(last: Vec<String>, picked: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    last.into_iter()
        .chain(picked)
        .filter(|p| seen.insert(p.clone()))
        .take(10)
        .collect()
}

/// 参考图顺序清单（instruction 内注入，≥2 张才生成）：把 prompt 里的 @名 与参考图顺序
/// 显式对上——库内存储文件名是 ULID，附件（codex --image / 即梦 --images / Cloud URL）
/// 与 @名之间无文本映射，多图角色分配靠模型猜会错配。名字缺项（库外临时文件）显示「未命名」。
fn reference_legend(names: &[Option<String>]) -> Option<String> {
    if names.len() < 2 {
        return None;
    }
    let items: Vec<String> = names
        .iter()
        .enumerate()
        .map(|(index, name)| {
            format!(
                "第 {} 张 = {}",
                index + 1,
                name.as_deref().unwrap_or("未命名")
            )
        })
        .collect();
    Some(format!(
        "参考图按顺序：{}（提示词中的 @名字 按此对应）",
        items.join("、")
    ))
}

use super::colab_runtime::{self, ColabState, ComputeTarget};

// The native video-replication caller retains its existing Local signature.
// Both entry points share the same generation implementation and IPC name.
macro_rules! define_create_image {
    ($target:ident; $( $arg:ident: $ty:ty, )* $body:block) => {
        pub async fn codex_create_image($($arg: $ty),*) -> Result<String, AppError> {
            codex_create_image_ipc($($arg,)* None).await
        }

        #[tauri::command(rename = "codex_create_image")]
        pub async fn codex_create_image_ipc($($arg: $ty,)* $target: Option<ComputeTarget>) -> Result<String, AppError> $body
    };
}
define_create_image! { compute_target;
    app: AppHandle,
    db: State<'_, Arc<Database>>,
    paths: State<'_, Arc<LibraryPaths>>,
    cloud_client: State<'_, crate::cloud::CloudClient>,
    auth_client: State<'_, crate::cloud::AuthClient>,
    entitlement: State<'_, EntitlementService>,
    settings: State<'_, SettingsState>,
    prompt: String,
    prompt_raw: Option<String>,
    // 借用维度源图 id（图 chip 被删、只借维度的资产）：随 generation_meta 落库，
    // 复用生成提示词时据此回绑车牌（generation_history → dimension_assets）。
    dimension_sources: Option<Vec<String>>,
    reference_images: Vec<String>,
    // 与 reference_images 同序；画板内点击素材时携带具体节点实例，避免生成投影复制引用图。
    reference_node_ids: Option<Vec<Option<String>>>,
    // 参考图列表已完整（轮级重试/编辑的精确重放）：跳过续轮自动合并上一轮产出图。
    // None/false = 正常续轮（自动合并会话最新产出作基图）。
    exact_references: Option<bool>,
    media: Option<String>,
    video_options: Option<crate::codex::types::VideoOptions>,
    // 图片生成张数（1–4）；仅即梦 / Cloud 生图引擎支持，视频与其余 provider 固定 1。
    count: Option<u32>,
    // 透明图层（background: transparent 出图）；仅即梦 / Cloud 生图引擎支持。
    transparent: Option<bool>,
    session_id: Option<String>,
    ratio: Option<String>,
    provider: Option<String>,
    project_id: Option<String>,
    dreamina_model_version: Option<String>,
    visual_profile_id: Option<String>,
    job_id: String,
    conversation_id: Option<String>,
    anchor_session_id: Option<String>,
    thread_id: Option<String>,
    creative_session_id: Option<String>,
    turn_key: Option<String>,
    parent_node_id: Option<String>,
    parent_asset_path: Option<String>,
    creative_relation: Option<crate::core::creative_session_contract::CreativeGenerationRelation>,
    // 失败重试的叠放锚点（被重试失败轮的 prompt 节点 id）：新卡原样落它的位置。
    retry_anchor_node_id: Option<String>,
    internal_agent: Option<bool>,
    diagnostic_id: Option<String>,
{
    let colab = app.state::<ColabState>();
    let compute_target = compute_target.unwrap_or_default();
    if compute_target == ComputeTarget::Colab {
        colab.require_enabled(&auth_client, &entitlement).map_err(colab_runtime::task_error)?;
        if provider.as_deref() != Some(h3_image::KEY) {
            return Err(AppError::Other("Google Colab 仅用于 H3 图片。".into()));
        }
    }
    // Record receipt before validation. These rows never enter the execution queue.
    let dreamina_model = settings.get().dreamina_model_version;
    let diagnostic_job_id = job_id.clone();
    let diagnostic_id = match diagnostic_id {
        Some(id) => id,
        None => db.begin_generation_diagnostic(&serde_json::json!({
            "jobId":job_id,"turnKey":turn_key,"prompt":prompt,"promptRaw":prompt_raw,
            "referenceImages":reference_images,"referenceNodeIds":reference_node_ids,
            "media":media,"videoOptions":video_options,"provider":provider,"ratio":ratio,
            "count":count,"transparent":transparent,"sessionId":session_id,
            "projectId":project_id,"threadId":thread_id,"exactReferences":exact_references,
            "parentNodeId":parent_node_id,"parentAssetPath":parent_asset_path
        }))?,
    };
    crate::core::generation_diagnostics::track_attempt(db.inner(), &diagnostic_id, &diagnostic_job_id, async {
    db.generation_diagnostic_phase(&diagnostic_id, &job_id, "validation", Some(&reference_images))?;
    let selected_cli = match provider.as_deref() {
        Some("dreamina-web50pro") => Some("5.0Pro"),
        Some("dreamina-web47") => Some("4.7"),
        Some("dreamina-web40") => Some("4.0"),
        Some("dreamina-web50flash" | "dreamina-web50lite") => return Err(AppError::Jimeng("当前即梦 CLI 不支持此模型，请重新选择".into())),
        _ => None,
    };
    let provider = if selected_cli.is_some() { Some("jimeng".to_owned()) } else { provider };
    let dreamina_model = crate::codex::jimeng::image_model_version(selected_cli.or(dreamina_model_version.as_deref()), &dreamina_model)?;
    let internal_agent = internal_agent.unwrap_or(false);
    let media = media.unwrap_or_else(|| "image".into());
    if !matches!(media.as_str(), "image" | "video") {
        return Err(AppError::Other("不支持的生成媒体类型".into()));
    }
    let web_model = crate::codex::jimeng_web::model(provider.as_deref());
    let is_video = media == "video";
    let cloud_video = provider.as_deref().is_some_and(|p| p.starts_with("bowerbird-cloud-video_seedance25_"));
    if is_video && ((!cloud_video && provider.as_deref() != Some("jimeng")) || video_options.is_none()) {
        return Err(AppError::Other("请选择方舟或即梦 Seedance 2.5 视频参数".into()));
    }
    if !is_video && video_options.is_some() {
        return Err(AppError::Other("图片生成不能携带视频参数".into()));
    }
    let count = count.unwrap_or(1);
    let multi_image_provider = matches!(provider.as_deref(), Some("jimeng" | "dreamina"))
        || (!is_video && crate::codex::is_cloud_generation_provider(provider.as_deref()));
    if is_video && count > 1 {
        return Err(AppError::Other("视频生成暂不支持一次多张".into()));
    }
    if count > 4 {
        return Err(AppError::Other("每次最多生成 4 张图片".into()));
    }
    if count > 1 && !multi_image_provider {
        return Err(AppError::Other("当前生成引擎不支持多张，请改用即梦或 Bowerbird Cloud".into()));
    }
    let transparent = transparent.unwrap_or(false);
    if transparent && (is_video || !multi_image_provider) {
        return Err(AppError::Other("透明图层仅即梦或 Bowerbird Cloud 生图支持".into()));
    }
    if project_id.is_none() || thread_id.is_none() {
        return Err(AppError::Other(
            "新生成任务必须归属于项目画板中的创作线程".into(),
        ));
    }
    if internal_agent {
        let thread = db.get_creative_thread(thread_id.as_deref().unwrap())?
            .ok_or_else(|| AppError::Other("Agent 所属创作线程不存在".into()))?;
        if Some(thread.project_id.as_str()) != project_id.as_deref() {
            return Err(AppError::Other("Agent 生图项目与线程不匹配".into()));
        }
    }
    // 旧 payload 字段只保留在读取模型中；项目画板上线后的新任务不再写 creative_session_id。
    let _ = creative_session_id;
    let turn_key = turn_key.unwrap_or_else(|| Ulid::new().to_string());
    let (_guard, mut cancel_rx) = GenerationGuard::register(&job_id, Some(&turn_key))?;
    // V4：同一 job 的首轮 capsule 是不可变权威。续轮即使当前 UI 改选了其他 profile，
    // 也必须继续使用启动时版本；新 job 才能选择另一个 confirmed profile。
    let persisted_profile = crate::core::task_queue::Task::by_id(db.inner(), &job_id)?
        .and_then(|task| task.gen_job())
        .and_then(|job| job.visual_profile);
    let requested_profile = match visual_profile_id.as_deref() {
        Some(profile_id) => Some(db.visual_profile_capsule(profile_id)?),
        None => None,
    };
    let visual_profile = match (persisted_profile, requested_profile) {
        (Some(persisted), Some(requested)) if persisted.hash != requested.hash => {
            return Err(AppError::Other(
                "进行中的生成会话不能切换视觉设定版本；请新建会话".into(),
            ));
        }
        (Some(persisted), _) => Some(persisted),
        (None, requested) => requested,
    };
    // 首轮 instruction：codex 需一句自然语言触发其 imagegen 技能（含 ratio 文本注入）；
    // 即梦 / Cloud 直接用用户原文——它们各有 ratio 参数通道（--ratio / req.ratio），
    // 加这层前缀话反而会被当成画面描述污染出图。
    // 续轮（有 session_id）：codex resume / 即梦 image2image / Cloud 重发，统一用用户修改意见原文。
    // prompt / reference_images 留一份给 generation_meta（req 会 move 走原值）。
    let prompt_for_meta = prompt.clone();
    let prompt_for_provider = visual_profile
        .as_ref()
        .map(|capsule| crate::core::visual_profile::inject_visual_profile_prompt(&prompt, capsule))
        .unwrap_or_else(|| prompt.clone());
    // ── 续轮参考图与 resume 判定（provider 感知）──
    // 即梦/Cloud 续轮（有 session_id）始终带上会话「最后一个有图轮」的产出图（修改主体），
    // 与显式携带的参考图合并去重（产出在前）、截前 10（服务端参考图上限）。背景：前端曾是
    // 「挑了新参考图就完全替代上一轮产出」——修改意见里 @ 素材图（创作板式组稿的习惯）就会
    // 挤掉上一轮生成图，即梦只收到素材图、丢掉被修改主体（用户实测复现）；且前端 job.turns
    // 是易失内存（重启恢复/回看重建可能缺历史轮），DB 才是会话产出权威。
    //
    // codex 续轮：会话**原生** codex（首轮 provider 是 codex，session id 即 thread id）→
    // resume 沿用 thread；但 codex 的 thread 看不到中途切去即梦/Cloud 的轮——上一产出轮非
    // codex 时，把最新产出图显式附上（--image），画面状态不断。会话非 codex 原生（即梦/
    // Cloud 会话切 codex）→ session id 是别家的 submit_id，codex resume 必失败 → **开新
    // thread**（首轮形态：instruction 触发 imagegen 的包装 + 附最新产出图交接）；簿记
    // session 不变（meta/done 仍记原会话 id，时间线/分组不裂）。
    //
    // exact_references=true（轮级重试/编辑）时跳过合并/附加：调用方已给该轮**当时实际下发**
    // 的完整参考图列表，精确重放（重试第 N 轮用当时的基图，而不是该轮自己产出的最新图）。
    let mut reference_images = {
        db.generation_diagnostic_phase(&diagnostic_id, &job_id, "reference_resolution", None)?;
        let db = db.inner().clone();
        tokio::task::spawn_blocking(move || if is_video { db.resolve_external_video_paths(&reference_images) } else { db.resolve_external_image_paths(&reference_images) })
            .await.map_err(|e| AppError::Other(e.to_string()))??
    };
    let supplied_reference_node_ids = reference_node_ids.unwrap_or_default();
    if !supplied_reference_node_ids.is_empty()
        && supplied_reference_node_ids.len() != reference_images.len()
    {
        return Err(AppError::Other(
            "参考图与画板节点定位数量不一致，请重新选择参考图".into(),
        ));
    }
    let reference_nodes_by_path = reference_images
        .iter()
        .enumerate()
        .filter_map(|(index, path)| {
            supplied_reference_node_ids
                .get(index)
                .and_then(|node_id| node_id.clone())
                .map(|node_id| (path.clone(), node_id))
        })
        .collect::<std::collections::HashMap<_, _>>();
    // provider 侧的 resume 句柄（codex = thread id；即梦/Cloud 沿用 session id 记账）。
    let mut provider_resume = session_id.clone();
    let exact = exact_references.unwrap_or(false);
    if let Some(sid) = session_id.as_deref().filter(|_| !is_video) {
        let is_codex_provider = matches!(
            provider.as_deref(),
            None | Some("codex" | "default" | "codex-cli")
        );
        let stateless_image = matches!(provider.as_deref(), Some("jimeng" | "dreamina" | h3_image::KEY)) || web_model.is_some()
            || crate::codex::is_cloud_generation_provider(provider.as_deref());
        if stateless_image || is_codex_provider {
            let db_fb = db.inner().clone();
            let sid_fb = sid.to_string();
            let (native_provider, last_provider, last_images, codex_thread) =
                tokio::task::spawn_blocking(move || {
                    let native = db_fb.session_generation_provider(&sid_fb, false);
                    let last = db_fb.session_generation_provider(&sid_fb, true);
                    let imgs = db_fb.last_generated_images_for_session(&sid_fb);
                    let thread = db_fb.session_codex_thread(&sid_fb);
                    (native, last, imgs, thread)
                })
                .await
                .map_err(|e| AppError::Other(e.to_string()))?;
            if stateless_image {
                if !exact && !last_images.is_empty() {
                    tracing::info!(
                        "gen: 续轮合并上一轮产出图 job={} session={} last={} picked={}",
                        job_id,
                        sid,
                        last_images.len(),
                        reference_images.len()
                    );
                    reference_images = merge_continuation_references(last_images, reference_images);
                }
            } else {
                // codex resume 句柄：codex 原生会话 = session id（thread id）；非 codex 原生
                // （即梦/Cloud 会话切入）= meta 里最近记录的 codex thread——连续 codex 轮共享
                // 一个 thread；都没有 → None 开新 thread（完成时 finalize 落 codex_thread 句柄，
                // 下轮 resume）。句柄解析不受 exact 影响（重试也要接上下文）。
                provider_resume = if generation_provider_is_codex(native_provider.as_deref()) {
                    Some(sid.to_string())
                } else {
                    codex_thread
                };
                // codex thread 看不到别家引擎的轮：上一产出轮非 codex 时显式附最新产出图
                // （resume 交接画面状态 / 新 thread 首轮带入当前画面）。精确重放跳过。
                if !exact
                    && !generation_provider_is_codex(last_provider.as_deref())
                    && !last_images.is_empty()
                {
                    tracing::info!(
                        "gen: codex 续轮交接最新产出图 job={} session={} last_provider={:?}",
                        job_id,
                        sid,
                        last_provider
                    );
                    reference_images = merge_continuation_references(last_images, reference_images);
                }
            }
        }
    }
    let refs_for_meta = reference_images.clone();
    // An omitted/legacy locator list keeps legacy projection semantics. An
    // explicit null slot is a composer-only reference, never an implicit node.
    let reference_node_ids_for_meta = if supplied_reference_node_ids.is_empty() {
        vec![]
    } else {
        refs_for_meta
            .iter()
            .map(|path| reference_nodes_by_path.get(path).cloned())
            .collect::<Vec<_>>()
    };
    // 「自动」比例解析（后端权威）：显式选档照传；自动（空）且有参考图时，跟随**第一张参考图**
    // （续轮 = 参考图合并后的首位 = 上一轮产出图）的宽高比吸附到最近档位、显式下发——即梦
    // omit --ratio 固定回退 16:9（竖图被横切）；解析不了（无参考图/读不出尺寸）维持自动。
    // 档位与前端创作板 RATIOS 同一套 7 档（creation/ratios.ts）。
    let ratio = if is_video {
        if video_options.as_ref().is_some_and(|o| matches!(o.kind.as_str(), "image2video" | "frames2video")) {
            None
        } else {
            Some(ratio.as_deref().map(str::trim).filter(|r| !r.is_empty()).unwrap_or("16:9").to_string())
        }
    } else if provider.as_deref() == Some(h3_image::KEY) { ratio.filter(|r| !r.is_empty()) } else { match ratio.as_deref().map(str::trim).filter(|r| !r.is_empty()) {
        Some(r) => Some(r.to_string()),
        None => reference_images
            .first()
            .and_then(|p| snap_ratio_from_reference(std::path::Path::new(p))),
    }};
    // job_id 由前端生成（crypto.randomUUID）传入：前端创建 GenJob 时即知 id，chunk 事件按 job_id
    // 路由无 race；续轮（resume 同一 session）复用同一 job_id，task_queue 行 upsert 刷新回 running。
    let is_codex = matches!(provider.as_deref(), None | Some("codex" | "default"));
    let ratio_clause = match ratio.as_deref().map(str::trim).filter(|r| !r.is_empty()) {
        Some(r) => format!("；画面比例为 {r}"),
        None => String::new(),
    };
    // 参考图顺序清单：≥2 张时注入「第 N 张 = 素材名」，把 prompt 里的 @名 与附件顺序显式
    // 对上（库内存储文件名是 ULID，@wai.png 与附件无任何文本映射，多图角色分配只能靠
    // 模型猜，错配即整图方向偏掉；单图无歧义不注入，减少文本污染）。反查失败不挡生成。
    let reference_names = if refs_for_meta.len() >= 2 || provider.as_deref() == Some(h3_image::KEY) {
        db.asset_names_by_store_paths(&refs_for_meta)
            .unwrap_or_else(|_| vec![None; refs_for_meta.len()])
    } else {
        vec![]
    };
    let reference_legend = reference_legend(&reference_names);
    // instruction：codex **新 thread**（首轮 / 非 codex 原生会话切入）需要触发 imagegen 的
    // 包装语（清单内嵌进包装句）；resume 续轮与即梦/Cloud 用用户原文 + 文末括号清单。
    let instruction = if provider.as_deref() == Some(h3_image::KEY) {
        h3_image::reference_prompt(&prompt_for_provider, &reference_names)
    } else { match (is_codex && provider_resume.is_none(), reference_legend) {
        (true, Some(legend)) => format!(
            "请使用图像生成工具，根据以下提示词和参考图生成图片（张数完全以提示词要求为准；提示词未指定张数时生成一张{ratio_clause}）。{legend}。\n\n{prompt_for_provider}"
        ),
        (true, None) => format!(
            "请使用图像生成工具，根据以下提示词和参考图生成图片（张数完全以提示词要求为准；提示词未指定张数时生成一张{ratio_clause}）。\n\n{prompt_for_provider}"
        ),
        (false, Some(legend)) => format!("{prompt_for_provider}\n\n（{legend}。）"),
        (false, None) => prompt_for_provider,
    }};
    let applied_prompt = instruction.clone();
    let req = CodexRequest {
        instruction,
        reference_images: reference_images.into_iter().map(PathBuf::from).collect(),
        context_prompts: vec![],
        ratio: ratio.clone(),
        job_id: Some(if cloud_video { crate::codex::bowerbird_cloud::video_idempotency_key(&job_id, &turn_key) } else { job_id.clone() }),
        generate_num: if count > 1 { Some(count) } else { None },
        transparent_background: transparent.then_some(true),
    };

    db.generation_diagnostic_phase(&diagnostic_id, &job_id, "preflight", Some(&refs_for_meta))?;
    if let Some(options) = &video_options {
        if cloud_video { crate::codex::bowerbird_cloud::video_preflight(&req, options)?; }
        else { crate::codex::jimeng_video::preflight(&req, options)?; }
    } else if req.reference_images.iter().any(|p| p.extension().and_then(|e| e.to_str()).is_some_and(crate::media::probe::is_video)) {
        return Err(AppError::Other("图片生成不能使用视频文件作为参考，请切换即梦视频多模态模式或选择图片".into()));
    }

    db.generation_diagnostic_phase(&diagnostic_id, &job_id, "entitlement", None)?;
    let entitlement_snapshot = entitlement.current_or_sync(&auth_client).await;
    if visual_profile.is_some() && !entitlement_snapshot.policy.can_use_visual_profiles {
        return Err(AppError::Other("当前权益不支持品牌视觉规范".into()));
    }
    let local_image = provider.as_deref() == Some(h3_image::KEY);
    if !local_image && !entitlement_snapshot
        .policy
        .allows_generation_provider(provider.as_deref())
    {
        let reason = if crate::codex::is_cloud_generation_provider(provider.as_deref()) {
            "当前账号无法使用云端生成服务，请检查账号权益。"
        } else {
            "当前账号不可使用本机生成引擎；升级 Pro 解锁 Codex / 即梦 CLI"
        };
        return Err(AppError::Other(reason.into()));
    }
    let image_owner = if local_image { Some(super::comfy_video::account(&auth_client, &entitlement).await?) } else { None };
    tokio::select! {
        biased;
        _ = &mut cancel_rx => return Err(AppError::Codex("已取消".into())),
        result = async {
            if crate::codex::is_cloud_generation_provider(provider.as_deref()) {
                if cloud_client.config().endpoint("generate-proxy").is_none() {
                    return Err(AppError::Cloud("当前版本未配置云端生成服务，请切换生成方式。".into()));
                }
                // Can also restore a signed-in account from its credential store.
                auth_client.access_token().await?;
                Ok(())
            } else if local_image || web_model.is_some() { Ok(()) } else {
                require_generation_cli(&app, provider.as_deref().unwrap_or("codex")).await
            }
        } => result?,
    }
    if !crate::codex::is_jimeng_provider(provider.as_deref()) {
        let db_for_gate = db.inner().clone();
        let gate_job_id = job_id.clone();
        let running_count = tokio::task::spawn_blocking(move || -> Result<usize, AppError> {
            Ok(crate::core::task_queue::Task::list_running(&db_for_gate)?
                .into_iter()
                .filter_map(|task| task.gen_job())
                .filter(|job| job.id != gate_job_id && !crate::codex::is_jimeng_provider(Some(&job.provider)))
                .count())
        })
        .await
        .map_err(|error| AppError::Other(error.to_string()))??;
        if !entitlement_snapshot.policy.can_start_job(running_count) {
            return Err(AppError::Other("已达当前账号档位的并行生成上限".into()));
        }
    }
    if cancel_rx.try_recv().is_ok() { return Err(AppError::Codex("已取消".into())); }

    // 素材被创作板调用（参考）计数：本次实际下发（合并续轮产出图后）的参考图命中资产
    // 各 +1（同次去重；库外/临时标注文件不命中）。失败仅告警，绝不挡生成。
    {
        let db_refs = db.inner().clone();
        let refs_for_count = refs_for_meta.clone();
        tokio::task::spawn_blocking(move || {
            if let Err(e) = db_refs.bump_asset_reference_counts(&refs_for_count) {
                tracing::warn!("素材参考计数失败（忽略）: {e}");
            }
        });
    }

    let (tx, mut rx) = mpsc::channel::<Chunk>(64);
    let app_clone = app.clone();
    let job_id_for_emit = job_id.clone();
    let turn_key_for_emit = turn_key.clone();
    tokio::spawn(async move {
        while let Some(chunk) = rx.recv().await {
            // Chunk::Submit：即梦 submit 拿到 submit_id 的瞬间 → 立即 upsert 落库（submit_id + 细粒度
            // status=querying）。app 在下载完成前被杀也能凭持久化的 submit_id 恢复续查（Task 5）。
            if let Chunk::Submit { ref submit_id } = chunk {
                if let Some(db) = app_clone.try_state::<Arc<Database>>() {
                    let db = db.inner();
                    match crate::core::task_queue::Task::by_id(db, &job_id_for_emit)
                        .ok()
                        .flatten()
                        .and_then(|t| t.gen_job().map(|job| (job, t.status)))
                    {
                        Some((mut job, task_status)) => {
                            if job.turn_key.as_ref() != Some(&turn_key_for_emit) { continue; }
                            // H3 saves endpoint, owner and prompt UUID together before POST /prompt.
                            if job.provider != h3_image::KEY { job.submit_id = Some(submit_id.clone()); }
                            job.status = if matches!(task_status.as_str(), "cancelled" | "failed" | "done") {
                                task_status
                            } else { "querying".to_string() };
                            let _ = crate::core::task_queue::Task::upsert_gen_job(db, &job);
                            if let (Some(project_id), Some(thread_id), Some(turn_key)) = (
                                job.project_id.as_deref(),
                                job.thread_id.as_deref(),
                                job.turn_key.as_deref(),
                            ) {
                                let _ = db.update_project_generation_turn_status(
                                    project_id,
                                    thread_id,
                                    &job.id,
                                    turn_key,
                                    &job.status,
                                    Some(submit_id),
                                );
                                let _ = app_clone.emit(
                                    "creative://changed",
                                    serde_json::json!({
                                        "projectId": project_id,
                                        "threadId": thread_id,
                                        "jobId": &job.id,
                                        "turnKey": turn_key,
                                        "status": &job.status,
                                    }),
                                );
                            }
                            tracing::info!(
                                "gen: submit_id 落库 job={} sid={}",
                                job_id_for_emit,
                                submit_id
                            );
                        }
                        None => tracing::warn!(
                            "gen: Submit 收到但 job {} 不在 task_queue",
                            job_id_for_emit
                        ),
                    }
                } else {
                    tracing::warn!("gen: Submit 收到但 Database state 不可用");
                }
            }
            // job_id 注入 chunk JSON 顶层（前端 c.kind/c.text 仍可用 + 新增 c.job_id 路由）。
            let mut v = serde_json::to_value(&chunk).unwrap_or(serde_json::Value::Null);
            if let serde_json::Value::Object(ref mut map) = v {
                map.insert("turn_key".into(), turn_key_for_emit.clone().into());
                map.insert(
                    "job_id".into(),
                    serde_json::Value::String(job_id_for_emit.clone()),
                );
            }
            if !internal_agent { let _ = app_clone.emit("codex://chunk", v); }
        }
    });

    // 即梦模型使用提交时的快照，等待串行名额期间切换模型不影响当前任务。
    db.generation_diagnostic_phase(&diagnostic_id, &job_id, "task_setup", None)?;
    let cloud_context = crate::codex::is_cloud_generation_provider(provider.as_deref())
        .then(|| (cloud_client.inner().clone(), auth_client.inner().clone()));
    let mut image_ticket = None;
    let p: Box<dyn crate::codex::GenProvider> = if let Some(owner) = image_owner {
        let remote = compute_target == ComputeTarget::Colab;
        let ticket = if remote {
            colab.require_enabled(&auth_client, &entitlement).map_err(colab_runtime::task_error)?;
            h3_image::Ticket::new_colab(owner, &colab)?
        } else {
            let endpoint = tokio::select! {
                _ = &mut cancel_rx => return Err(AppError::Codex("已取消".into())),
                result = super::comfy_setup::prepare_image(&app, !req.reference_images.is_empty()) => result?,
            };
            h3_image::Ticket::new(endpoint, owner)
        };
        image_ticket = Some(ticket.encode()?);
        Box::new(h3_image::Provider {
            ticket,
            auth: auth_client.inner().clone(),
            colab: colab.inner().clone(),
            colab_app: remote.then(|| app.clone()),
            submission_job: remote.then(|| (db.inner().clone(), job_id.clone())),
        })
    } else if let Some((key, model)) = web_model {
        Box::new(crate::codex::jimeng_web::Provider { app: app.clone(), key, model })
    } else { resolve_gen_provider(provider.as_deref(), cloud_context, Some(&dreamina_model))? };
    let provider_name = p.name().to_string();

    // Phase A task 2：入队 task_queue（status=running），供任务中心 / 启动恢复 / 取消引用。
    let now_ts = chrono::Utc::now().timestamp();
    {
        let job = crate::core::task_queue::GenJob {
            internal_agent,
            id: job_id.clone(),
            media: media.clone(),
            provider: provider_name.clone(),
            status: "running".to_string(),
            prompt: prompt_for_meta.clone(),
            applied_prompt: Some(applied_prompt.clone()),
            reference_node_ids: reference_node_ids_for_meta.clone(),
            references: refs_for_meta.clone(),
            session_id: session_id.clone(),
            conversation_id: conversation_id.clone(),
            thread_id: thread_id.clone(),
            creative_session_id: None,
            turn_key: Some(turn_key.clone()),
            parent_node_id: parent_node_id.clone(),
            parent_asset_path: parent_asset_path.clone(),
            creative_relation,
            project_id: project_id.clone(),
            ratio: ratio.clone(),
            visual_profile: visual_profile.clone(),
            submit_id: image_ticket.clone(),
            video_options: video_options.as_ref().map(serde_json::to_value).transpose()?,
            turns: serde_json::json!([]),
            error: None,
            queue_idx: None,
            created_at: now_ts,
            started_at: Some(now_ts),
            finished_at: None,
        };
        crate::core::task_queue::Task::upsert_gen_job(db.inner(), &job)?;
        // 版本分支锚定：conversation 的根 session 可能还没有映射（旧版生成的 job / 「回看
        // 生成对话」重建的会话）——入队时按前端传来的源会话 session 补记一笔，让根产出
        // 也能并入 conversation 组（幂等，覆盖写入）。
        if let (Some(conv), Some(anchor)) =
            (conversation_id.as_deref(), anchor_session_id.as_deref())
        {
            if let Err(e) = db.inner().record_generation_conversation(anchor, conv) {
                tracing::warn!("会话分组锚定失败 session={anchor} conv={conv}: {e}");
            }
        }
    }

    if let (Some(project_id), Some(thread_id)) = (project_id.as_deref(), thread_id.as_deref().filter(|_| !internal_agent)) {
        let conversation = conversation_id.as_deref().unwrap_or(&job_id);
        if let Err(error) = db.inner().begin_project_generation_turn(
            &crate::core::project_canvas::ProjectGenerationTurnInput {
                project_id: project_id.to_string(),
                thread_id: thread_id.to_string(),
                generation_conversation_id: conversation.to_string(),
                job_id: job_id.clone(),
                turn_key: turn_key.clone(),
                prompt: prompt_for_meta.clone(),
                applied_prompt: applied_prompt.clone(),
                provider: provider_name.clone(),
                provider_session_id: provider_resume.clone(),
                ratio: ratio.clone(),
                visual_profile: visual_profile.as_ref().map(|profile| {
                    crate::core::creative_session_contract::VisualProfileRefV1 {
                        profile_id: profile.profile_id.clone(),
                        version: profile.version,
                        hash: profile.hash.clone(),
                    }
                }),
                reference_node_ids: reference_node_ids_for_meta.clone(),
                references: refs_for_meta.clone(),
                parent_node_id: parent_node_id.clone(),
                parent_asset_path: parent_asset_path.clone(),
                relation: creative_relation,
                retry_anchor_node_id: retry_anchor_node_id.clone(),
            },
        ) {
            let _ =
                crate::core::task_queue::Task::mark_failed(db.inner(), &job_id, &error.to_string());
            return Err(error);
        }
        let _ = app.emit(
            "creative://changed",
            serde_json::json!({
                "projectId": project_id,
                "threadId": thread_id,
                "jobId": &job_id,
                "turnKey": &turn_key,
                "status": "running",
            }),
        );
    }

    // 生成开始即通知前端 job_id：同步模型下命令 await 到完成才返回 job_id，生成中前端拿不到
    // → currentGenJobId 为 null → 取消失效。started 事件让前端早 set currentGenJobId，取消可生效。
    // references = 本轮最终下发的参考图（续轮含后端合并的上一轮产出图）——前端落到该轮
    // GenTurn.refs，气泡上方画「附件」缩略图（续轮看不到合并结果曾是用户投诉点）。
    // ratio = 本轮最终比例（自动档已按第一参考图吸附）——前端更新 job.lastRatio，
    // 续轮坞比例初值与实际下发保持一致。
    if !internal_agent {
        let _ = app.emit(
            "codex://chunk",
            serde_json::json!({
                "kind": "started",
                "turn_key": &turn_key,
                "job_id": &job_id,
                "references": refs_for_meta.clone(),
                "reference_node_ids": reference_node_ids_for_meta.clone(),
                "ratio": ratio.clone(),
                "applied_prompt": &applied_prompt,
                "visual_profile": &visual_profile,
                "media": &media,
                "video_options": &video_options,
            }),
        );
    }

    let generation_result: Result<(), AppError> = async {
        // generate_image 借用 tx 推 Delta；用 block 限定借期，结束后 command 才能 reuse tx 发 Done。
        // resume 句柄用 provider_resume（非 codex 原生会话切 codex = None 开新 thread）。
        db.generation_diagnostic_phase(&diagnostic_id, &job_id, "provider", None)?;
        let outcome = {
            let gen_fut = async {
                crate::codex::progress::send(Some(&tx), crate::codex::progress::GenerationProgress::new(crate::codex::progress::GenerationStage::Submitting)).await;
                if let Some(options) = video_options.clone() {
                    p.generate_video(req, options, &tx, provider_resume).await
                } else {
                    p.generate_image(req, &tx, provider_resume).await
                }
            };
            tokio::pin!(gen_fut);
            tokio::select! {
                biased;
                _ = &mut cancel_rx => {
                    if let Some(initial) = &image_ticket {
                        let armed = if compute_target == ComputeTarget::Colab {
                            crate::core::task_queue::Task::by_id(&db, &job_id)?
                                .and_then(|task| task.gen_job()).and_then(|job| job.submit_id)
                        } else { None };
                        h3_image::cancel(armed.as_deref().unwrap_or(initial), &auth_client, &colab).await?;
                    }
                    Err(AppError::Codex("已取消".into()))
                },
                res = &mut gen_fut => res,
            }?
        };
        // 文件已返回后进入不可取消的短暂入库阶段，防后台入库完成覆盖取消终态。
        cancel_rx.close();
        crate::codex::progress::send(Some(&tx), crate::codex::progress::GenerationProgress::new(crate::codex::progress::GenerationStage::Saving)).await;

        // 簿记 session：优先请求时的会话 id（新 thread 轮也归原会话——meta/前端 sessionId/
        // 重启时间线都不裂），首轮（请求无 session）才用 provider 产出的新 id。
        let bookkeeping_session = session_id.clone().or(outcome.session_id.clone());

        // 源图收尾入库（ingest + project link + generation_meta + caption + 自动命名）—— 抽到
        // generation_worker::finalize_generation_assets，与启动恢复 worker 共用、元数据一致。
        // Provider output already exists: a diagnostic write failure must not block ingestion.
        if let Err(error) = db.generation_diagnostic_phase(&diagnostic_id, &job_id, "ingestion", None) {
            tracing::warn!(job_id=%job_id, "生成诊断阶段写入失败: {error}");
        }
        let gen_assets = crate::core::generation_worker::finalize_generation_assets(
            app.clone(),
            db.inner().clone(),
            paths.inner().clone(),
            outcome.source_images.clone(),
            outcome.temp_dir.clone(),
            prompt_for_meta.clone(),
            Some(applied_prompt.clone()),
            prompt_raw,
            dimension_sources,
            refs_for_meta.clone(),
            bookkeeping_session.clone(),
            conversation_id.clone(),
            outcome.submit_id.clone(),
            provider_name.clone(),
            project_id.clone(),
            visual_profile.clone(),
            // codex 轮记录真实 thread id（非 codex 原生会话里连续 codex 轮共享 thread 的句柄）。
            if provider_name == "codex-cli" {
                outcome.session_id.clone()
            } else {
                None
            },
            thread_id.clone(),
            Some(job_id.clone()),
            Some(turn_key.clone()),
        )
        .await?;

        if let (Some(project_id), Some(thread_id)) = (project_id.as_deref(), thread_id.as_deref().filter(|_| !internal_agent)) {
            db.inner().complete_project_generation_turn(
                project_id,
                thread_id,
                &job_id,
                &turn_key,
                bookkeeping_session.as_deref(),
                &gen_assets,
            )?;
            let _ = app.emit(
                "creative://changed",
                serde_json::json!({
                    "projectId": project_id,
                    "threadId": thread_id,
                    "jobId": &job_id,
                    "turnKey": &turn_key,
                    "status": "done",
                    "assetIds": gen_assets.iter().map(|asset| asset.id.clone()).collect::<Vec<_>>(),
                }),
            );
        }

        let asset_paths: Vec<PathBuf> = gen_assets
            .iter()
            .filter_map(|a| a.store_path.clone().map(PathBuf::from))
            .collect();
        let _ = tx
            .send(Chunk::Done(CodexResult {
                text: outcome.text,
                provider: provider_name.clone(),
                elapsed_ms: outcome.elapsed_ms,
                session_id: bookkeeping_session,
                images: asset_paths,
            }))
            .await;
        Ok(())
    }
    .await;
    if let Err(error) = &generation_result {
        super::jimeng::refresh_after_auth_error(&app, error);
    }
    settle_generation_task(db.inner(), &job_id, &generation_result);
    if let (Err(error), Some(project_id), Some(thread_id)) = (
        &generation_result,
        project_id.as_deref(),
        thread_id.as_deref().filter(|_| !internal_agent),
    ) {
        let status = if matches!(error, AppError::Codex(message) if message == "已取消") {
            "cancelled"
        } else {
            "failed"
        };
        let _ = db.inner().update_project_generation_turn_status(
            project_id, thread_id, &job_id, &turn_key, status, None,
        );
        let _ = app.emit(
            "creative://changed",
            serde_json::json!({
                "projectId": project_id,
                "threadId": thread_id,
                "jobId": &job_id,
                "turnKey": &turn_key,
                "status": status,
            }),
        );
    }
    generation_result?;

    // 生成图已入库，通知瀑布流刷新（finalize 已 emit analyses://changed + 自动命名）。
    let _ = app.emit("library://assets-changed", ());
    Ok(job_id)
    }).await
}
}

#[tauri::command]
pub fn begin_generation_diagnostic(db: State<'_, Arc<Database>>, request: serde_json::Value) -> Result<String, AppError> {
    db.begin_generation_diagnostic(&request)
}

#[tauri::command]
pub fn finish_generation_diagnostic(db: State<'_, Arc<Database>>, attempt_id: String, job_id: String, error: Option<String>) -> Result<(), AppError> {
    db.finish_generation_diagnostic(&attempt_id, &job_id, error.as_deref())
}

#[tauri::command]
pub fn generation_diagnostics(db: State<'_, Arc<Database>>, job_id: String) -> Result<serde_json::Value, AppError> {
    Ok(serde_json::json!({"schemaVersion":1,"jobId":job_id,"attempts":db.generation_diagnostics(&job_id)?,
        "task":crate::core::task_queue::Task::by_id(db.inner(), &job_id)?}))
}

/// 取消指定的图像生成任务（per-job）。无此 job 在跑则空操作。
/// 本地停止 CLI 子进程；远端即梦任务可能仍在运行（已扣积分），submit_id 保留可事后取回。
#[tauri::command]
pub async fn cancel_codex_create(
    app: AppHandle,
    db: State<'_, Arc<Database>>,
    auth_client: State<'_, crate::cloud::AuthClient>,
    job_id: String,
    turn_key: Option<String>,
) -> Result<(), AppError> {
    // The owner settles the turn only if it actually entered the execution queue.
    if GenerationGuard::cancel(&job_id, turn_key.as_deref()) { return Ok(()); }
    if let Some(job) = cancel_persisted_h3_job(&db, &auth_client, &app.state::<ColabState>(), &job_id, turn_key.as_deref()).await? {
        crate::core::generation_worker::update_creative_job_status(&app, &db, &job, "cancelled", h3_image::session(job.submit_id.as_deref().unwrap()).as_deref());
        let _ = app.emit("codex://chunk", serde_json::json!({"kind":"error", "job_id":job.id, "turn_key":job.turn_key, "message":"已取消"}));
    }
    Ok(())
}

async fn cancel_persisted_h3_job(db: &Database, auth: &crate::cloud::AuthClient, colab: &ColabState, job_id: &str, turn_key: Option<&str>) -> Result<Option<crate::core::task_queue::GenJob>, AppError> {
    use crate::core::task_queue::Task;
    let Some(job) = Task::by_id(db, job_id)?.filter(|task| task.status == "running").and_then(|task| task.gen_job()).filter(|job| {
        job.provider == h3_image::KEY
            && (turn_key.is_none() || turn_key == job.turn_key.as_deref())
    }) else { return Ok(None); };
    // Own this job while awaiting confirmation, so a new turn cannot replace it.
    let (_guard, _cancel_rx) = GenerationGuard::register(&job.id, job.turn_key.as_deref())?;
    let ticket = job.submit_id.as_deref().ok_or_else(|| AppError::Other("原 H3 图片任务缺少编号，请检查原任务状态".into()))?;
    h3_image::cancel(ticket, auth, colab).await?;
    Task::mark_cancelled(db, &job.id)?;
    Ok(Some(job))
}

/// Reconnect to the exact local prompt on its original loopback endpoint.
#[tauri::command]
pub async fn recover_h3_image(app: AppHandle, db: State<'_, Arc<Database>>, paths: State<'_, Arc<LibraryPaths>>, job_id: String) -> Result<(), AppError> {
    use crate::core::task_queue::Task;
    let job = Task::by_id(&db,&job_id)?.and_then(|task| task.gen_job()).filter(|job|job.provider == h3_image::KEY)
        .ok_or_else(|| AppError::Other("原 H3 图片任务不存在".into()))?;
    let ticket = job.submit_id.clone().ok_or_else(|| AppError::Other("原 H3 图片任务缺少编号".into()))?;
    let auth = app.state::<crate::cloud::AuthClient>();
    super::comfy_video::account(&auth, &app.state::<crate::cloud::EntitlementService>()).await?;
    h3_image::verify_owner(&ticket,&auth)?;
    let cancellation = GenerationGuard::register(&job.id,job.turn_key.as_deref())?;
    if !Task::claim_submitted_retrieval(&db,&job)? { return Ok(()); }
    let (db,paths)=(db.inner().clone(),paths.inner().clone());
    tokio::spawn(async move { crate::core::generation_worker::recover_submitted_job(app,db,paths,job,ticket,cancellation).await; });
    Ok(())
}

/// Recover the original Cloud video without a new provider submission.
#[tauri::command]
pub async fn recover_cloud_video(app: AppHandle, db: State<'_, Arc<Database>>, paths: State<'_, Arc<LibraryPaths>>, job_id: String) -> Result<(), AppError> {
    let mut job = crate::core::task_queue::Task::by_id(db.inner(),&job_id)?.and_then(|task| task.gen_job()).ok_or_else(|| AppError::Other("原视频任务不存在".into()))?;
    let cancellation = GenerationGuard::register(&job.id, job.turn_key.as_deref())?;
    if !crate::core::task_queue::Task::claim_cloud_video_retrieval(db.inner(),&job)? { return Ok(()); }
    let cloud = app.state::<crate::cloud::CloudClient>();
    let auth = app.state::<crate::cloud::AuthClient>();
    let remote = if let Some(id) = job.submit_id.clone() { Ok(Some(id)) } else {
        crate::codex::bowerbird_cloud::find_video_job(&cloud,&auth,&job.id,job.turn_key.as_deref().unwrap()).await
    };
    let remote = match remote {
        Ok(Some(id)) => id,
        _ => {
            let message = "原视频任务状态尚无法确认；不会重新生成";
            crate::core::task_queue::Task::mark_failed(db.inner(),&job.id,message)?;
            return Err(AppError::Cloud(message.into()));
        }
    };
    job.submit_id=Some(remote.clone()); job.status="querying".into();
    crate::core::task_queue::Task::upsert_gen_job(db.inner(),&job)?;
    let (db,paths)=(db.inner().clone(),paths.inner().clone());
    tokio::spawn(async move { crate::core::generation_worker::recover_submitted_job(app,db,paths,job,remote,cancellation).await; });
    Ok(())
}

/// 未完成生成 job 的摘要（前端启动重建 genJobs 用，Task 5 启动恢复）。
#[derive(Debug, Clone, Serialize)]
pub struct GenJobSummary {
    pub dreamina_model_version: Option<String>,
    pub id: String,
    pub media: String,
    pub video_options: Option<serde_json::Value>,
    pub provider: String,
    pub status: String,
    pub prompt: String,
    pub applied_prompt: Option<String>,
    pub submit_id: Option<String>,
    pub session_id: Option<String>,
    pub conversation_id: Option<String>,
    pub thread_id: Option<String>,
    pub creative_session_id: Option<String>,
    pub turn_key: Option<String>,
    pub parent_node_id: Option<String>,
    pub parent_asset_path: Option<String>,
    pub creative_relation:
        Option<crate::core::creative_session_contract::CreativeGenerationRelation>,
    pub project_id: Option<String>,
    pub ratio: Option<String>,
    pub visual_profile: Option<crate::core::visual_profile::VisualProfileCapsule>,
    pub references: Vec<String>,
    pub reference_node_ids: Vec<Option<String>>,
    pub created_at: i64,
    pub running: bool,
    pub turns: Vec<GenerationHistoryTurn>,
}

/// 列出未完成的生成 job（queued/running），供前端启动时重建 genJobs（恢复中 job 可见）。
/// done/failed 不返回（已是资产或显失败）。codex job 也返回（前端展示「app 重启中断」失败态）。
#[tauri::command]
pub async fn list_gen_jobs(paths: State<'_, Arc<LibraryPaths>>, db: State<'_, Arc<Database>>, job_id: Option<String>) -> Result<Vec<GenJobSummary>, AppError> {
    let dbw = db.inner().clone();
    let annotations_dir = paths.inner().root.join("annotations");
    tokio::task::spawn_blocking(move || running_generation_summaries(&dbw, Some(&annotations_dir), job_id.as_deref()))
        .await.map_err(|e| AppError::Other(e.to_string()))?
}

fn running_generation_summaries(db: &Database, annotations_dir: Option<&std::path::Path>, job_id: Option<&str>) -> Result<Vec<GenJobSummary>, AppError> {
    use crate::core::task_queue::Task;
    let tasks = match job_id {
        Some(id) => Task::by_id(db, id)?.into_iter().filter(|t| matches!(t.status.as_str(), "queued" | "running")).collect(),
        None => Task::list_running(db)?,
    };
    Ok(tasks
        .into_iter()
        .filter_map(|t| t.gen_job())
        .filter(|j| !j.internal_agent)
        .map(|j| {
            let turns = match db.generation_history_by_job(&j.id, annotations_dir) {
                Ok(Some(history)) => history.turns,
                Ok(None) => Vec::new(),
                Err(error) => {
                    tracing::warn!(job_id = %j.id, %error, "failed to restore generation attempt history");
                    Vec::new()
                }
            };
            let dreamina_model_version = db.recorded_dreamina_version(&j);
            let submit_id = if j.provider == h3_image::KEY { j.submit_id.as_deref().and_then(h3_image::session) } else { j.submit_id };
            GenJobSummary {
                dreamina_model_version,
                turns,
                running: matches!(
                    j.status.as_str(),
                    "running" | "querying" | "downloading" | "ingesting" | "submitting" | "queued"
                ),
                id: j.id,
                media: j.media,
                video_options: j.video_options,
                provider: j.provider,
                status: j.status,
                prompt: j.prompt,
                applied_prompt: j.applied_prompt,
                submit_id,
                session_id: j.session_id,
                conversation_id: j.conversation_id,
                thread_id: j.thread_id,
                creative_session_id: j.creative_session_id,
                turn_key: j.turn_key,
                parent_node_id: j.parent_node_id,
                parent_asset_path: j.parent_asset_path,
                creative_relation: j.creative_relation,
                project_id: j.project_id,
                ratio: j.ratio,
                visual_profile: j.visual_profile,
                references: j.references,
                reference_node_ids: j.reference_node_ids,
                created_at: j.created_at,
            }
        })
        .collect())
}

/// 会话面板历史恢复项：终态生成 job 摘要 + 从 generation_meta 重建的各轮时间线。
/// `status` 取 `task_queue.status` 列（mark_done/mark_failed 只更新列不回写 payload，
/// payload 里的细粒度 status 可能停在 running）；`ref_assets` 为首版参考图完整 asset
/// （面板缩略图 / 复用还原用）。
#[derive(Debug, Clone, Serialize)]
pub struct RecentGenSession {
    pub dreamina_model_version: Option<String>,
    pub id: String,
    pub media: String,
    pub video_options: Option<serde_json::Value>,
    pub submit_id: Option<String>,
    pub provider: String,
    pub status: String, // done | failed
    pub prompt: String,
    pub error: Option<String>,
    pub session_id: Option<String>,
    pub conversation_id: Option<String>,
    pub thread_id: Option<String>,
    pub creative_session_id: Option<String>,
    pub turn_key: Option<String>,
    pub project_id: Option<String>,
    pub ratio: Option<String>,
    pub visual_profile: Option<crate::core::visual_profile::VisualProfileCapsule>,
    pub references: Vec<String>,
    pub reference_node_ids: Vec<Option<String>>,
    pub created_at: i64,
    pub turns: Vec<GenerationHistoryTurn>,
    pub ref_assets: Vec<PromptedAsset>,
}

/// 列出最近的已完成（done/failed）生成会话，供前端启动时重建 genJobs——会话面板跨
/// 重启保留（done 会话可回看续轮，failed 会话可重试）。cancelled 不恢复（用户显式
/// 取消过）；queued/running 走 [`list_gen_jobs`] 的启动恢复链路，不在此重复。
#[tauri::command]
pub async fn recent_gen_sessions(
    paths: State<'_, Arc<LibraryPaths>>,
    db: State<'_, Arc<Database>>,
    limit: Option<i64>,
    job_id: Option<String>,
) -> Result<Vec<RecentGenSession>, AppError> {
    let annotations_dir = paths.inner().root.join("annotations");
    let db = db.inner().clone();
    tokio::task::spawn_blocking(move || -> Result<Vec<RecentGenSession>, AppError> {
        let limit = limit.unwrap_or(30).clamp(1, 100);
        // list_recent 是全 kind 查询（当前 task_queue 只有 generation kind），多取一批
        // 再按终态过滤、截 limit。
        use crate::core::task_queue::Task;
        let tasks = match &job_id {
            Some(id) => Task::by_id(&db, id)?.into_iter().collect(),
            None => Task::list_recent(&db, 200)?,
        };
        let mut out = Vec::new();
        for t in tasks {
            if out.len() >= limit as usize {
                break;
            }
            if !matches!(t.status.as_str(), "done" | "failed" | "cancelled") {
                continue;
            }
            let Some(j) = t.gen_job() else {
                continue;
            };
            if j.internal_agent || (job_id.is_none() && t.status == "cancelled" && j.media != "video") { continue; }
            // 首轮 payload 保存于 provider 返回前，session_id 可能为空；按 job_id
            // 从产物元数据找回会话，兼容已安装版本写出的历史任务。
            let history = db.generation_history_by_job(&j.id, Some(&annotations_dir)).and_then(|history| {
                if history.is_some() { return Ok(history); }
                j.session_id.as_deref().map(|sid| db.generation_history_by_session(sid, Some(&annotations_dir))).transpose()
            });
            let (session_id, turns, mut ref_assets) = match history {
                Ok(Some(h)) => (h.session_id.or_else(|| j.session_id.clone()), h.turns, h.references),
                Ok(None) => (j.session_id.clone(), Vec::new(), Vec::new()),
                Err(e) => {
                    tracing::warn!("recent_gen_sessions: history for {} failed: {e}", j.id);
                    (j.session_id.clone(), Vec::new(), Vec::new())
                }
            };
            if j.media == "video" {
                ref_assets = db.generation_reference_assets(&j.references, Some(&annotations_dir))?;
            }
            let dreamina_model_version = db.recorded_dreamina_version(&j);
            let submit_id = if j.provider == h3_image::KEY { j.submit_id.as_deref().and_then(h3_image::session) } else { j.submit_id };
            out.push(RecentGenSession {
                dreamina_model_version,
                id: j.id,
                media: j.media,
                video_options: j.video_options,
                submit_id,
                provider: j.provider,
                status: t.status,
                prompt: j.prompt,
                error: t.error,
                session_id,
                conversation_id: j.conversation_id,
                thread_id: j.thread_id,
                creative_session_id: j.creative_session_id,
                turn_key: j.turn_key,
                project_id: j.project_id,
                ratio: j.ratio,
                visual_profile: j.visual_profile,
                references: j.references,
                reference_node_ids: j.reference_node_ids,
                created_at: j.created_at,
                turns,
                ref_assets,
            });
        }
        Ok(out)
    })
    .await
    .map_err(|e| AppError::Other(e.to_string()))?
}

/// 从会话面板移除已完成会话的持久记录：删除 task_queue 终态行，重启恢复不再出现。
/// 仅终态可删（在跑行是启动恢复数据源）；行不存在（「回看生成对话」的前端临时 job）
/// 为空操作。生成图与 generation_meta 不受影响。
#[tauri::command]
pub async fn dismiss_gen_job(db: State<'_, Arc<Database>>, job_id: String) -> Result<(), AppError> {
    let db = db.inner().clone();
    tokio::task::spawn_blocking(move || {
        crate::core::task_queue::Task::delete_terminal(&db, &job_id)
    })
    .await
    .map_err(|e| AppError::Other(e.to_string()))?
}

/// 取回即梦孤儿任务（约定 23 阶段 3）：启动 `list_task` 比对发现的、本地无记录的即梦
/// 任务由用户显式点击「取回」。合成 GenJob（job id 固定 `orphan-{submit_id}`，天然幂等
/// ——重复取回 upsert 同一行）后复用启动恢复链路续查：下载 → 入库 → generation_meta
/// （含 submit_id，之后不再被当孤儿）→ 会话面板时间线自动出现。
#[tauri::command]
pub async fn jimeng_retrieve_orphan(
    app: AppHandle,
    db: State<'_, Arc<Database>>,
    paths: State<'_, Arc<LibraryPaths>>,
    auth_client: State<'_, crate::cloud::AuthClient>,
    entitlement: State<'_, EntitlementService>,
    submit_id: String,
    prompt: String,
    job_id: Option<String>,
) -> Result<(), AppError> {
    require_byo(&entitlement, &auth_client).await?;
    let db = db.inner().clone();
    let paths = paths.inner().clone();
    if let Some(job_id) = job_id {
        let task = crate::core::task_queue::Task::by_id(&db, &job_id)?
            .ok_or_else(|| AppError::Other("未找到待取回视频任务".into()))?;
        let mut job = task.gen_job().ok_or_else(|| AppError::Other("任务数据无效".into()))?;
        if job.media != "video" || job.provider != "jimeng" || job.submit_id.as_deref() != Some(&submit_id) {
            return Err(AppError::Other("待取回任务与原视频提交不匹配".into()));
        }
        if !matches!(task.status.as_str(), "failed" | "cancelled") {
            return Err(AppError::Other("该视频正在查询或已经入库，无需重复取回".into()));
        }
        job.status = "querying".into();
        job.error = None;
        let cancellation = GenerationGuard::register(&job.id, job.turn_key.as_deref())?;
        if !crate::core::task_queue::Task::claim_submitted_retrieval(&db, &job)? {
            return Err(AppError::Other("该视频已经开始取回，无需重复操作".into()));
        }
        tokio::spawn(async move {
            crate::core::generation_worker::recover_one_jimeng_job(app, db, paths, job, submit_id, cancellation).await;
        });
        return Ok(());
    }
    let now = chrono::Utc::now().timestamp();
    let job = crate::core::task_queue::GenJob {
        internal_agent: false,
        id: format!("orphan-{submit_id}"),
        media: "image".into(),
        provider: "jimeng".into(),
        status: "querying".into(),
        prompt,
        applied_prompt: None,
        reference_node_ids: vec![],
        references: vec![],
        session_id: None,
        conversation_id: None,
        thread_id: None,
        creative_session_id: None,
        turn_key: None,
        parent_node_id: None,
        parent_asset_path: None,
        creative_relation: None,
        project_id: None,
        ratio: None,
        visual_profile: None,
        submit_id: Some(submit_id.clone()),
        video_options: None,
        turns: serde_json::Value::Null,
        error: None,
        queue_idx: None,
        created_at: now,
        started_at: Some(now),
        finished_at: None,
    };
    let cancellation = GenerationGuard::register(&job.id, job.turn_key.as_deref())?;
    tokio::spawn(async move {
        crate::core::generation_worker::recover_one_jimeng_job(app, db, paths, job, submit_id, cancellation)
            .await;
    });
    Ok(())
}

/// `[spike]` OpenAI API 生图（非 codex CLI）：调 OpenAI Images API（`gpt-image-1`），
/// `b64_json` 落盘后 `ingest_generated` 进库为正式资产、进瀑布流。
///
/// **spike 性质**：不接 `CodexProvider` trait、不加 UI、不存 `generation_meta`；
/// devtools invoke 触发验证。需设 `OPENAI_API_KEY`（可选 `OPENAI_BASE_URL` / `HTTPS_PROXY`）。
/// `reference_images` 空 → `/images/generations`（纯文）；非空 → `/images/edits`（带参考图，≤16）。
/// 跑通后正式整合（settings + provider 抽象 + UI）是独立后续工作，详见 plans/spike。
#[tauri::command]
pub async fn openai_spike_generate_image(
    app: AppHandle,
    db: State<'_, Arc<Database>>,
    paths: State<'_, Arc<LibraryPaths>>,
    auth_client: State<'_, crate::cloud::AuthClient>,
    entitlement: State<'_, EntitlementService>,
    prompt: String,
    reference_images: Vec<String>,
    n: Option<u32>,
    size: Option<String>,
    quality: Option<String>,
) -> Result<Vec<String>, AppError> {
    require_byo(&entitlement, &auth_client).await?;
    let req = crate::codex::openai_api::OpenAiImageReq {
        prompt,
        reference_images: reference_images.into_iter().map(PathBuf::from).collect(),
        n: n.unwrap_or(1),
        size: size.unwrap_or_else(|| "1024x1024".to_string()),
        quality: quality.unwrap_or_else(|| "auto".to_string()),
        model: String::new(), // 空 → 默认 gpt-image-1
    };
    let srcs = crate::codex::openai_api::generate_images(req).await?;

    let dbw = db.inner().clone();
    let pw = paths.inner().clone();
    let ids: Vec<String> = tokio::task::spawn_blocking(move || -> Result<Vec<String>, AppError> {
        let mut out = Vec::new();
        for src in &srcs {
            let asset = crate::core::ingest::ingest_generated(&pw, &dbw, src, None, "openai")?;
            out.push(asset.id);
        }
        Ok(out)
    })
    .await
    .map_err(|e| AppError::Other(e.to_string()))??;

    let _ = app.emit("library://assets-changed", ());
    Ok(ids)
}

/// 「在 codex 中打开会话」：唤起系统终端跑 `codex resume <session_id>`，
/// 让用户在 codex TUI 里翻看本次反推的完整对话（含图）。macOS 用 Terminal.app。
/// 二进制用 `resolve_codex_binary` 的完整路径调起——应用内直装的托管副本不在
/// 系统 PATH 上，裸 `codex` 会找不到。
#[tauri::command]
pub async fn open_codex_session(
    auth_client: State<'_, crate::cloud::AuthClient>,
    entitlement: State<'_, EntitlementService>,
    session_id: String,
) -> Result<(), AppError> {
    require_byo(&entitlement, &auth_client).await?;
    let sid = session_id.trim();
    if sid.is_empty() {
        return Err(AppError::Codex("session_id 为空".into()));
    }
    // session_id 是 codex 输出的 UUID（我们落库的值），非用户自由输入；白名单校验
    // 防注入（下方要与终端 / osascript 命令字符串拼接）。
    if !sid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(AppError::Codex("session_id 格式无效".into()));
    }
    let binary = resolve_codex_binary()
        .ok_or_else(|| AppError::Codex("未检测到 codex CLI，请先在设置中一键安装".into()))?;

    #[cfg(target_os = "macos")]
    {
        let mut command = crate::codex::codex_cli::codex_command(&binary);
        command.args(["resume", sid]);
        super::macos_terminal::open(&command)
            .await
            .map_err(|e| AppError::Codex(format!("启动 Terminal 失败: {e}")))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        #[cfg(target_os = "windows")]
        {
            // 与即梦登录一致，直接创建新终端；raw_arg 保留路径和 cmd shim 的引号。
            let mut command = tokio::process::Command::new("cmd.exe");
            let launcher = crate::cli_credentials::launcher();
            let lower = binary.to_ascii_lowercase();
            let cli = if lower.ends_with(".cmd") || lower.ends_with(".bat") {
                format!("cmd.exe /D /S /C \"{binary}\"")
            } else {
                format!("\"{binary}\"")
            };
            command.raw_arg(format!("/D /S /K \"\"{}\" --plain {cli} resume {sid}\"", launcher.display()));
            command.creation_flags(0x00000010); // CREATE_NEW_CONSOLE
            crate::cli_credentials::codex_environment(&mut command);
            command
                .spawn()
                .map_err(|e| AppError::Codex(format!("启动命令提示符失败: {e}")))?;
            Ok(())
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (&sid, &binary);
            Err(AppError::Codex("当前系统暂不支持打开 codex 会话".into()))
        }
    }
}

/// 取资产的 store_path（spawn_blocking 读 DB），不存在或无 store_path 报错。
async fn get_asset_store_path(
    db: &State<'_, Arc<Database>>,
    asset_id: &str,
) -> Result<String, AppError> {
    let db_for_get = db.inner().clone();
    let aid_for_get = asset_id.to_string();
    let asset = tokio::task::spawn_blocking(move || db_for_get.get_asset(&aid_for_get))
        .await
        .map_err(|e| AppError::Other(e.to_string()))??
        .ok_or_else(|| AppError::NotFound(asset_id.to_string()))?;
    let path = asset.store_path.ok_or_else(|| AppError::Media(format!("asset {asset_id} has no store_path")))?;
    let db = db.inner().clone();
    tokio::task::spawn_blocking(move || db.resolve_external_image_paths(&[path]).map(|paths| paths[0].clone()))
        .await.map_err(|e| AppError::Other(e.to_string()))?
}

#[cfg(test)]
mod generation_task_tests {
    use chrono::Utc;

    use super::{
        generation_provider_is_codex, merge_continuation_references, nearest_ratio_key,
        reference_legend, settle_generation_task, GenerationGuard,
    };
    use crate::core::task_queue::{GenJob, Task};
    use crate::db::Database;
    use crate::error::AppError;

    #[tokio::test]
    async fn cancelling_preflight_keeps_the_slot_until_unwind_and_ignores_stale_turns() {
        use tokio::sync::oneshot::error::TryRecvError;
        let job = "preflight-cancel-test";
        let (first, mut rx) = GenerationGuard::register(job, Some("first")).unwrap();
        assert!(!GenerationGuard::cancel(job, Some("older")));
        assert_eq!(rx.try_recv(), Err(TryRecvError::Empty));
        assert!(GenerationGuard::cancel(job, Some("first")));
        assert!(rx.await.is_ok());
        assert!(GenerationGuard::register(job, Some("retry")).is_err());
        drop(first);

        let (_retry, mut retry_rx) = GenerationGuard::register(job, Some("retry")).unwrap();
        GenerationGuard::cancel(job, Some("first"));
        assert_eq!(retry_rx.try_recv(), Err(TryRecvError::Empty));
        // Historical IPC without a turn key still targets the currently active job.
        GenerationGuard::cancel(job, None);
        assert!(retry_rx.await.is_ok());
    }

    #[tokio::test]
    async fn h3_cancel_without_memory_handle_checks_owner_turn_and_remote_confirmation() {
        use std::sync::{Arc, atomic::{AtomicBool, AtomicUsize, Ordering}};
        use axum::{routing::post, Json, Router};
        use crate::{cloud::{AuthClient, CloudClient, config::CloudConfig}, codex::h3_image};

        let db = Database::open_in_memory().unwrap(); db.migrate().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ticket = h3_image::Ticket::new(format!("http://{}", listener.local_addr().unwrap()), "test-user".into()).encode().unwrap();
        let id = h3_image::session(&ticket).unwrap();
        let accepted = Arc::new(AtomicBool::new(false)); let count = Arc::new(AtomicUsize::new(0));
        let (ok, calls) = (accepted.clone(), count.clone());
        let server = Router::new().route("/queue", axum::routing::get(|| async {
            Json(serde_json::json!({"queue_running":[[0,"another-job"]],"queue_pending":[]}))
        })).route(&format!("/api/jobs/{id}/cancel"), post(move || {
            let (ok, calls) = (ok.clone(), calls.clone());
            async move { calls.fetch_add(1, Ordering::SeqCst); Json(serde_json::json!({"cancelled":ok.load(Ordering::SeqCst)})) }
        }));
        let server = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        let auth = AuthClient::with_test_session(CloudClient::new(CloudConfig::default()).unwrap());
        let mut job = running_job(&format!("orphan-h3-{id}")); job.provider = h3_image::KEY.into();
        job.turn_key = Some("current".into()); job.submit_id = Some(ticket);
        Task::upsert_gen_job(&db, &job).unwrap();

        assert!(super::cancel_persisted_h3_job(&db, &auth, &super::ColabState::default(), &job.id, Some("older")).await.unwrap().is_none());
        auth.set_test_user("other");
        assert!(super::cancel_persisted_h3_job(&db, &auth, &super::ColabState::default(), &job.id, Some("current")).await.is_err());
        assert_eq!(count.load(Ordering::SeqCst), 0);
        auth.set_test_user("test-user");
        assert!(super::cancel_persisted_h3_job(&db, &auth, &super::ColabState::default(), &job.id, Some("current")).await.is_err());
        assert_eq!(Task::by_id(&db, &job.id).unwrap().unwrap().status, "running");
        accepted.store(true, Ordering::SeqCst);
        assert!(super::cancel_persisted_h3_job(&db, &auth, &super::ColabState::default(), &job.id, Some("current")).await.unwrap().is_some());
        assert_eq!(Task::by_id(&db, &job.id).unwrap().unwrap().status, "cancelled");
        assert!(super::cancel_persisted_h3_job(&db, &auth, &super::ColabState::default(), &job.id, None).await.unwrap().is_none());
        let cloud = running_job("cloud-cancel-keeps-existing-behavior"); Task::upsert_gen_job(&db, &cloud).unwrap();
        assert!(super::cancel_persisted_h3_job(&db, &auth, &super::ColabState::default(), &cloud.id, None).await.unwrap().is_none());
        assert_eq!(count.load(Ordering::SeqCst), 2);
        server.abort();
    }

    fn running_job(id: &str) -> GenJob {
        let now = Utc::now().timestamp();
        GenJob {
            internal_agent: false,
            id: id.into(),
            media: "image".into(),
            provider: "bowerbird-cloud".into(),
            status: "running".into(),
            prompt: "test".into(),
            applied_prompt: None,
            reference_node_ids: vec![],
            references: vec![],
            session_id: None,
            conversation_id: None,
            thread_id: None,
            creative_session_id: None,
            turn_key: None,
            parent_node_id: None,
            parent_asset_path: None,
            creative_relation: None,
            project_id: None,
            ratio: None,
            visual_profile: None,
            submit_id: None,
            video_options: None,
            turns: serde_json::json!([]),
            error: None,
            queue_idx: None,
            created_at: now,
            started_at: Some(now),
            finished_at: None,
        }
    }

    #[test]
    fn running_retry_summary_preserves_failed_history_without_reexecuting() {
        let path = std::env::temp_dir().join(format!("bowerbird-running-retry-{}.db", ulid::Ulid::new()));
        let db = Database::open(&path).unwrap();
        db.migrate().unwrap();
        let mut job = running_job("same-job");
        job.provider = "jimeng".into();
        job.turn_key = Some("failed-first".into());
        Task::upsert_gen_job(&db, &job).unwrap();
        Task::mark_failed(&db, &job.id, "first failure").unwrap();
        let first = db.begin_generation_diagnostic(&serde_json::json!({"jobId":job.id,"turnKey":"failed-first","prompt":"test"})).unwrap();
        db.finish_generation_diagnostic(&first, &job.id, Some("first failure")).unwrap();
        job.turn_key = Some("running-retry".into());
        Task::upsert_gen_job(&db, &job).unwrap();
        db.begin_generation_diagnostic(&serde_json::json!({"jobId":job.id,"turnKey":"running-retry","prompt":"test","provider":"jimeng","dreaminaModelVersion":"4.7"})).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        let summaries = super::running_generation_summaries(&db, None, None).unwrap();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].id, "same-job");
        assert!(summaries[0].session_id.is_none());
        assert_eq!(summaries[0].dreamina_model_version.as_deref(), Some("4.7"));
        assert_eq!(summaries[0].turn_key.as_deref(), Some("running-retry"));
        assert_eq!(summaries[0].turns.len(), 1);
        assert_eq!(summaries[0].turns[0].error.as_deref(), Some("first failure"));
        assert_eq!(super::running_generation_summaries(&db, None, Some("same-job")).unwrap()[0].id, "same-job");
        assert!(super::running_generation_summaries(&db, None, Some("another-job")).unwrap().is_empty());
        assert_eq!(Task::list_running(&db).unwrap().len(), 1);
        assert_eq!(db.generation_diagnostics(&job.id).unwrap().len(), 2);
        drop(db);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    #[test]
    fn failed_generation_releases_persistent_parallel_slot() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        let job = running_job("cloud-timeout");
        Task::enqueue_gen_job(&db, &job).unwrap();

        let result = Err(AppError::Cloud("等待云端响应超时".into()));
        settle_generation_task(&db, &job.id, &result);

        let task = Task::by_id(&db, &job.id).unwrap().unwrap();
        assert_eq!(task.status, "failed");
        assert!(task.error.unwrap().contains("等待云端响应超时"));
        assert!(Task::list_running(&db).unwrap().is_empty());
    }

    #[test]
    fn merge_continuation_references_puts_last_output_first_dedup_cap() {
        // 续轮合并契约：上一轮产出在前（修改主体）、显式挑选去重追加、截前 10、挑的图含
        // 上一轮产出（用户点了生成图）不重复。
        let last = vec!["out1.png".into(), "out2.png".into()];
        let picked = vec!["material.png".into(), "out1.png".into()];
        assert_eq!(
            merge_continuation_references(last, picked),
            vec![
                "out1.png".to_string(),
                "out2.png".to_string(),
                "material.png".to_string()
            ]
        ); // 超 10 张截断（上一轮产出保位，挑的图被截掉尾部）。
        let many: Vec<String> = (0..12).map(|i| format!("p{i}.png")).collect();
        assert_eq!(
            merge_continuation_references(vec!["out.png".into()], many.clone()).len(),
            10
        );
        assert_eq!(
            merge_continuation_references(vec!["out.png".into()], many)[0],
            "out.png"
        );
        assert!(merge_continuation_references(vec![], vec![]).is_empty());
    }

    #[test]
    fn reference_legend_maps_names_in_order_and_skips_single() {
        // 清单契约：≥2 张才生成（单图无歧义）；名字按参考图顺序对号，缺名（库外临时文件）
        // 显示「未命名」。
        assert!(reference_legend(&[]).is_none());
        assert!(reference_legend(&[Some("wai.png".into())]).is_none());
        assert_eq!(
            reference_legend(&[
                Some("wai.png".into()),
                None,
                Some("黑骨螺_05.jpg".into())
            ])
            .as_deref(),
            Some("参考图按顺序：第 1 张 = wai.png、第 2 张 = 未命名、第 3 张 = 黑骨螺_05.jpg（提示词中的 @名字 按此对应）")
        );
    }

    #[test]
    fn nearest_ratio_key_snaps_to_closest_preset() {
        // 「自动」比例吸附契约（与前端 autoRatioFromReferences 同一套 7 档）：精确档位直落、
        // 偏离档位按对数距离取最近、零尺寸返回 None（维持自动）。
        assert_eq!(nearest_ratio_key(1000, 1000).as_deref(), Some("1:1"));
        assert_eq!(nearest_ratio_key(864, 1152).as_deref(), Some("3:4"));
        assert_eq!(nearest_ratio_key(1152, 864).as_deref(), Some("4:3"));
        assert_eq!(nearest_ratio_key(1920, 1080).as_deref(), Some("16:9"));
        assert_eq!(nearest_ratio_key(1080, 1920).as_deref(), Some("9:16"));
        assert_eq!(nearest_ratio_key(1000, 1500).as_deref(), Some("2:3"));
        // 偏离档位的实际产出尺寸（如 2k 竖图 896×1600 ≈ 9:16）吸附到最近档。
        assert_eq!(nearest_ratio_key(896, 1600).as_deref(), Some("9:16"));
        // 0.69:1 介于 2:3(0.67) 与 3:4(0.75) 之间，对数距离更近 2:3。
        assert_eq!(nearest_ratio_key(690, 1000).as_deref(), Some("2:3"));
        assert!(nearest_ratio_key(0, 100).is_none());
        assert!(nearest_ratio_key(100, 0).is_none());
    }

    #[test]
    fn generation_provider_is_codex_matches_codex_family_keys() {
        // 原生引擎判定：codex 家族 key（provider.name()=codex-cli / 前端裸 codex、default）
        // 为真；即梦（含 dreamina 别名）与 Cloud 档位 key、None（无 meta）为假。
        assert!(generation_provider_is_codex(Some("codex")));
        assert!(generation_provider_is_codex(Some("codex-cli")));
        assert!(generation_provider_is_codex(Some("default")));
        assert!(!generation_provider_is_codex(Some("jimeng")));
        assert!(!generation_provider_is_codex(Some("dreamina")));
        assert!(!generation_provider_is_codex(Some("bowerbird-cloud")));
        assert!(!generation_provider_is_codex(Some(
            "bowerbird-cloud-image_hd"
        )));
        assert!(!generation_provider_is_codex(None));
    }

    #[test]
    fn successful_and_cancelled_generations_reach_terminal_states() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        let done = running_job("done");
        let cancelled = running_job("cancelled");
        Task::enqueue_gen_job(&db, &done).unwrap();
        Task::enqueue_gen_job(&db, &cancelled).unwrap();

        settle_generation_task(&db, &done.id, &Ok(()));
        settle_generation_task(&db, &cancelled.id, &Err(AppError::Codex("已取消".into())));

        assert_eq!(Task::by_id(&db, &done.id).unwrap().unwrap().status, "done");
        assert_eq!(
            Task::by_id(&db, &cancelled.id).unwrap().unwrap().status,
            "cancelled"
        );
        assert!(Task::list_running(&db).unwrap().is_empty());
    }
}
