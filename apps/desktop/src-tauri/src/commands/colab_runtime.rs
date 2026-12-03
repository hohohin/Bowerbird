//! Account-bound Colab lifecycle with native cohort admission.

use std::{
    fs,
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};
use tauri_plugin_shell::ShellExt;
use tokio::{
    sync::{watch, Mutex as AsyncMutex},
    time::{sleep, Instant},
};

use super::{
    colab_api::{
        self, ApiClient, Attempt, ColabError, ConnectionInfo, Gpu, OperationName, OperationResult,
        Result, RuntimeApi, Secret, Spec, Tier,
    },
    colab_auth::{cancelled, Account, Auth, GoogleOAuth, SystemVault},
    colab_bootstrap::{
        self, bridge_diagnostic_code, BootstrapError, Code as BootstrapCode, Plan, Progress, Release,
    },
    colab_bridge::{
        wait_stopped, Bridge, BridgeAccess, BridgeError, GuestScope, Jupyter, AUTH_HEADER,
    },
    comfy_setup::Mode,
};
use crate::{cloud::{AuthClient, EntitlementService}, error::{AppError, AppResult}};
use super::comfy_video;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ComputeTarget {
    #[default]
    Local,
    Colab,
}

pub(crate) const RUNTIME_RELEASED: &str = "原 Colab 实例已释放，无法继续取回。可以重新生成。";
pub(crate) const TRANSFER_TIMEOUT: Duration = Duration::from_secs(300);

pub(crate) fn bridge_client(access: &BridgeAccess) -> AppResult<reqwest::Client> {
    comfy_video::endpoint(&access.endpoint)?;
    let mut headers = reqwest::header::HeaderMap::new();
    let mut auth = access.auth.clone();
    auth.set_sensitive(true);
    headers.insert(AUTH_HEADER, auth);
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(5))
        .timeout(TRANSFER_TIMEOUT)
        .default_headers(headers)
        .build()
        .map_err(|_| AppError::Other("无法连接 Colab 桥接，请重试。".into()))
}

pub(crate) fn task_error(error: ColabError) -> AppError {
    AppError::Other(match error {
        ColabError::Disabled => "当前账号尚未开放 Google Colab 算力，请选择本机显卡。",
        ColabError::AccountChanged | ColabError::NoAccount => "请使用提交任务时的 Bowerbird 账号取回 Colab 任务。",
        ColabError::AuthenticationRequired | ColabError::Credentials => "无法核验原 Colab 实例，请用原账号恢复 Google 授权。",
        ColabError::AllocationMismatch => "原 Colab 实例的规格已变化，暂时无法取回任务。",
        _ => "Colab 环境暂不可用。请在环境设置中检查原实例后继续。",
    }.into())
}

pub(crate) enum TaskAccess {
    Ready(BridgeAccess, Activity),
    Released,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct OwnerReceipt {
    owner: String,
    runtime_id: String,
    request_id: uuid::Uuid,
    spec: Spec,
}

impl OwnerReceipt {
    fn read(path: &Path) -> std::io::Result<Self> {
        let receipt: Self = serde_json::from_slice(&fs::read(path)?)?;
        if Account::parse(&receipt.owner).is_err()
            || receipt.runtime_id != format!("bb-colab-{}", receipt.request_id.simple())
            || !colab_api::GPU_ORDER.into_iter().any(|gpu| {
                [Spec::for_gpu(gpu, false), Spec::for_gpu(gpu, true)].contains(&receipt.spec)
            })
        {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid Colab owner receipt"));
        }
        Ok(receipt)
    }
}

struct ReceiptStore(PathBuf);

impl ReceiptStore {
    fn pending(&self) -> PathBuf {
        self.0.with_extension("pending.json")
    }

    fn load(&self) -> std::io::Result<Option<(OwnerReceipt, bool)>> {
        match OwnerReceipt::read(&self.0) {
            Ok(receipt) => Ok(Some((receipt, true))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => match OwnerReceipt::read(&self.pending()) {
                Ok(receipt) => Ok(Some((receipt, false))),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(error),
            },
            Err(error) => Err(error),
        }
    }

    fn arm(&self, owner: &Account, attempt: &Attempt, spec: &Spec) -> Result<()> {
        let write = || -> std::io::Result<()> {
            let dir = self.0.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
            fs::create_dir_all(dir)?;
            let mut file = tempfile::NamedTempFile::new_in(dir)?;
            serde_json::to_writer(&mut file, &OwnerReceipt {
                owner: owner.as_str().into(),
                runtime_id: attempt.runtime_id.clone(),
                request_id: attempt.request_id,
                spec: spec.clone(),
            })?;
            file.flush()?;
            file.as_file().sync_all()?;
            file.persist_noclobber(self.pending())?;
            Ok(())
        };
        write().map_err(|_| ColabError::OwnershipUnconfirmed)
    }

    fn confirm(&self) -> Result<()> {
        if self.0.is_file() { return Ok(()); }
        fs::rename(self.pending(), &self.0).map_err(|_| ColabError::OwnershipUnconfirmed)
    }

    fn clear(&self) -> Result<()> {
        for path in [self.pending(), self.0.clone()] {
            match fs::remove_file(path) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(_) => return Err(ColabError::ReleaseUnconfirmed),
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum GpuSelection {
    Auto,
    Pinned { gpu: Gpu },
    Priority { gpus: Vec<Gpu> },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Unauthenticated,
    Idle,
    Provisioning,
    Bootstrapping,
    Ready,
    Stopping,
    Failed,
}

#[derive(Clone, Debug, Serialize)]
pub struct ColabStatus {
    enabled: bool,
    phase: Phase,
    requested_mode: Option<GpuSelection>,
    resolved_gpu: Option<Gpu>,
    fallback_from: Option<Gpu>,
    started_at: Option<DateTime<Utc>>,
    last_activity: Option<DateTime<Utc>>,
    idle_minutes: u8,
    tier: Option<&'static str>,
    eligible_gpus: Vec<Gpu>,
    bootstrap_progress: Option<Progress>,
    managed: bool,
    authorization_pending: bool,
    error: Option<ColabError>,
    diagnostic: Option<String>,
}

impl ColabStatus {
    fn new(enabled: bool) -> Self {
        Self {
            enabled,
            phase: Phase::Unauthenticated,
            requested_mode: None,
            resolved_gpu: None,
            fallback_from: None,
            started_at: None,
            last_activity: None,
            idle_minutes: 15,
            tier: None,
            eligible_gpus: Vec::new(),
            bootstrap_progress: None,
            managed: false,
            authorization_pending: false,
            error: None,
            diagnostic: None,
        }
    }

    fn set_ready(&mut self) {
        self.phase = Phase::Ready;
        self.diagnostic = None;
    }
}

struct Tracked {
    attempt: Attempt,
    spec: Spec,
    operation: Option<OperationName>,
    owned: bool,
    connection: Option<ConnectionInfo>,
}

struct ReleaseCredential<'a> {
    auth: &'a Auth,
    owner: &'a Account,
    access: Secret,
    refreshed: bool,
}

impl ReleaseCredential<'_> {
    async fn request<T, F, Fut>(&mut self, send: F) -> Result<T>
    where
        F: Fn(Secret) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        match send(self.access.clone()).await {
            Err(ColabError::Http(401)) if !self.refreshed => {
                self.refreshed = true;
                self.access = self.auth.refresh_rejected(self.owner, &self.access).await?;
                send(self.access.clone()).await
            }
            result => result,
        }
    }
}

struct Session {
    owner: Option<Account>,
    pending_owner: Option<Account>,
    tracked: Option<Tracked>,
    status: ColabStatus,
    touched: Instant,
    jobs: usize,
    cancel: Option<watch::Sender<bool>>,
    bootstrap: Option<BootstrapJob>,
    bridge: Option<Bridge>,
    capability_check: Option<Instant>,
    runtime_checked: Option<Instant>,
    restored: bool,
    exit_pending: bool,
    exit_complete: bool,
}

struct BootstrapJob {
    scope: GuestScope,
    cancel: watch::Sender<bool>,
    progress: watch::Sender<Progress>,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ComfyProbeError {
    SystemStats,
    VersionMismatch,
    ModeCheck,
}

#[derive(Clone, Copy)]
enum EnvironmentFailure {
    Bootstrap(BootstrapError),
    ConnectBridge(BridgeError),
    ProbeComfy(ComfyProbeError),
}

impl EnvironmentFailure {
    const CANCELLED: Self = Self::Bootstrap(BootstrapError::Guest(BootstrapCode::BootstrapCancelled));
    const CLEANUP_UNCONFIRMED: Self = Self::Bootstrap(BootstrapError::CleanupUnconfirmed);

    fn is_cancelled(self) -> bool {
        matches!(self, Self::Bootstrap(BootstrapError::Guest(BootstrapCode::BootstrapCancelled)))
    }

    fn diagnostic(self) -> (&'static str, String) {
        let (stage, detail) = match self {
            Self::Bootstrap(error) => (
                if error == BootstrapError::CleanupUnconfirmed { "cleanup" } else { "bootstrap" },
                error.diagnostic_code(),
            ),
            Self::ConnectBridge(error) => ("connect_bridge", bridge_diagnostic_code(error)),
            Self::ProbeComfy(error) => ("probe_comfy", match error {
                ComfyProbeError::SystemStats => "system_stats",
                ComfyProbeError::VersionMismatch => "version_mismatch",
                ComfyProbeError::ModeCheck => "mode_check",
            }.into()),
        };
        (stage, format!("{stage}:{detail}"))
    }

    fn warn(self, gpu: Gpu, mode: Mode) {
        if !self.is_cancelled() {
            let (stage, diag) = self.diagnostic();
            tracing::warn!(stage, gpu = gpu.name(), mode = ?mode, diagnostic = %diag, "Colab environment preparation failed");
        }
    }
}

impl BootstrapJob {
    async fn stop(mut self) {
        self.cancel.send_replace(true);
        if tokio::time::timeout(Duration::from_secs(26), &mut self.task)
            .await
            .is_err()
        {
            self.task.abort();
            let _ = self.task.await;
        }
    }
}

struct Retry {
    window: Duration,
    poll: Duration,
    delay: Duration,
    retries: u32,
}

impl Default for Retry {
    fn default() -> Self {
        Self {
            window: Duration::from_secs(120),
            poll: Duration::from_secs(1),
            delay: Duration::from_millis(400),
            retries: 3,
        }
    }
}

pub(crate) struct Core {
    auth: Arc<Auth>,
    api: Arc<dyn RuntimeApi>,
    action: AsyncMutex<()>,
    session: Mutex<Session>,
    retry: Retry,
    receipt: Option<ReceiptStore>,
}

#[derive(Clone, Default)]
pub struct ColabState {
    inner: Arc<Mutex<ColabStateInner>>,
}

type OAuthConfig = (String, String, Option<String>);

fn colab_oauth_config() -> Option<OAuthConfig> {
    fn configured(key: &str, build_value: Option<&str>) -> Option<String> {
        let value = match std::env::var(key) {
            Ok(value) => value,
            Err(std::env::VarError::NotPresent) => build_value?.to_owned(),
            Err(std::env::VarError::NotUnicode(_)) => return None,
        };
        let value = value.trim();
        (!value.is_empty()).then(|| value.to_owned())
    }
    Some((
        configured("BOWERBIRD_COLAB_OAUTH_CLIENT_ID", option_env!("BOWERBIRD_COLAB_OAUTH_CLIENT_ID"))?,
        configured("BOWERBIRD_COLAB_OAUTH_CLIENT_SECRET", option_env!("BOWERBIRD_COLAB_OAUTH_CLIENT_SECRET"))?,
        configured("BOWERBIRD_COLAB_QUOTA_PROJECT", option_env!("BOWERBIRD_COLAB_QUOTA_PROJECT")),
    ))
}

struct ColabStateInner {
    receipt_path: Option<PathBuf>,
    enabled_for: Option<Account>,
    lifecycle: Option<Arc<Core>>,
    inaccessible: Option<OwnerReceipt>,
    receipt_error: bool,
    oauth_config: fn() -> Option<OAuthConfig>,
}

impl Default for ColabStateInner {
    fn default() -> Self {
        Self {
            receipt_path: None,
            enabled_for: None,
            lifecycle: None,
            inaccessible: None,
            receipt_error: false,
            oauth_config: colab_oauth_config,
        }
    }
}

impl ColabStateInner {
    fn reconcile_cohort(&mut self, owner: Option<&Account>, is_eligible: bool) {
        self.enabled_for = None;
        let Some(owner) = owner.filter(|_| is_eligible && !self.receipt_error) else { return };
        let Some(config) = (self.oauth_config)() else { return };
        if self.lifecycle.is_none() && self.initialize_core(config).is_err() {
            return;
        }
        self.enabled_for = Some(owner.clone());
    }

    fn initialize_core(&mut self, config: OAuthConfig) -> Result<Arc<Core>> {
        let path = self.receipt_path.clone().ok_or(ColabError::Configuration)?;
        let store = ReceiptStore(path);
        let saved = store.load().map_err(|_| {
            self.receipt_error = true;
            ColabError::OwnershipUnconfirmed
        })?;
        if self.inaccessible.is_some() && saved.is_none() {
            return Err(ColabError::OwnershipUnconfirmed);
        }
        self.inaccessible = saved.as_ref().map(|(receipt, _)| receipt.clone());
        let core = Arc::new(ColabState::configured_core(store, saved, config)?);
        self.lifecycle = Some(core.clone());
        self.inaccessible = None;
        Ok(core)
    }
}

impl ColabState {
    pub(crate) fn restore(app: &tauri::AppHandle) -> Self {
        let mut inner = ColabStateInner::default();
        if let Ok(dir) = app.path().app_data_dir() {
            let path = dir.join("colab-runtime-owner.json");
            let store = ReceiptStore(path.clone());
            inner.receipt_path = Some(path);
            match store.load() {
                Ok(saved) => inner.inaccessible = saved.map(|(receipt, _)| receipt),
                Err(_) => inner.receipt_error = true,
            }
        } else {
            inner.receipt_error = true;
        }
        Self { inner: Arc::new(Mutex::new(inner)) }
    }

    fn configured_core(
        store: ReceiptStore,
        saved: Option<(OwnerReceipt, bool)>,
        (client_id, client_secret, quota): OAuthConfig,
    ) -> Result<Core> {
        let http = colab_api::http_client()?;
        let auth = Auth::new(Arc::new(GoogleOAuth::new(http.clone(), client_id, client_secret)?), Arc::new(SystemVault));
        let mut core = Core::new(Arc::new(auth), Arc::new(ApiClient::new(http, quota)?));
        if let Some((receipt, owned)) = saved {
            let path = if owned { store.0.clone() } else { store.pending() };
            core.restore_receipt(receipt, owned)?;
            core.session.get_mut().unwrap().status.started_at = fs::metadata(path)
                .and_then(|metadata| metadata.modified()).ok().map(DateTime::<Utc>::from);
        }
        core.receipt = Some(store);
        Ok(core)
    }

    pub(crate) fn sync_cohort(&self, cloud: &AuthClient, entitlement: &EntitlementService) {
        let mut inner = self.inner.lock().unwrap();
        let owner = current(cloud);
        let is_eligible = owner.as_ref().is_some_and(|owner| {
            entitlement.is_online_verified_test_account(owner.as_str(), Utc::now())
        });
        inner.reconcile_cohort(owner.as_ref(), is_eligible);
    }

    #[cfg(test)]
    fn reconcile_cohort(&self, owner: Option<&Account>, is_eligible: bool) {
        self.inner.lock().unwrap().reconcile_cohort(owner, is_eligible);
    }

    fn lifecycle(&self) -> Option<Arc<Core>> {
        self.inner.lock().unwrap().lifecycle.clone()
    }

    fn is_enabled(&self) -> bool {
        self.inner.lock().unwrap().enabled_for.is_some()
    }

    pub(crate) fn core(&self) -> Result<Arc<Core>> {
        let inner = self.inner.lock().unwrap();
        inner.lifecycle.clone().filter(|_| inner.enabled_for.is_some()).ok_or(ColabError::Disabled)
    }

    fn core_for(&self, owner: &Account) -> Result<Arc<Core>> {
        let inner = self.inner.lock().unwrap();
        inner.lifecycle.clone().filter(|_| inner.enabled_for.as_ref() == Some(owner)).ok_or(ColabError::Disabled)
    }

    pub(crate) fn require_enabled(&self, cloud: &AuthClient, entitlement: &EntitlementService) -> Result<()> {
        self.sync_cohort(cloud, entitlement);
        self.core()?;
        let owner = current(cloud).ok_or(ColabError::NoAccount)?;
        self.core_for(&owner)?;
        Ok(())
    }

    fn release_core(&self) -> Result<Arc<Core>> {
        let mut inner = self.inner.lock().unwrap();
        if let Some(core) = &inner.lifecycle {
            return Ok(core.clone());
        }
        if inner.receipt_error {
            return Err(ColabError::ReleaseUnconfirmed);
        }
        if inner.inaccessible.is_none() {
            return Err(ColabError::Disabled);
        }
        // An explicit recovery or release can restore a saved owner without admitting new jobs.
        let config = (inner.oauth_config)().ok_or(ColabError::ReleaseUnconfirmed)?;
        inner.initialize_core(config).map_err(|_| ColabError::ReleaseUnconfirmed)
    }

    fn status(&self, owner: Option<&Account>) -> ColabStatus {
        let inner = self.inner.lock().unwrap();
        if let Some(core) = &inner.lifecycle {
            let mut status = core.status(owner);
            status.enabled = inner.enabled_for.as_ref().is_some_and(|enabled| Some(enabled) == owner);
            return status;
        }
        let mut status = ColabStatus::new(false);
        if let Some(receipt) = &inner.inaccessible {
            status.managed = true;
            status.phase = Phase::Failed;
            status.error = Some(if owner.is_some_and(|owner| owner.as_str() == receipt.owner) {
                ColabError::ReleaseUnconfirmed
            } else {
                ColabError::AccountChanged
            });
        } else if inner.receipt_error {
            status.phase = Phase::Failed;
            status.error = Some(ColabError::OwnershipUnconfirmed);
        }
        status
    }

    pub(crate) fn new_task(&self, owner: &str) -> Result<(BridgeAccess, Activity)> {
        let owner = Account::parse(owner)?;
        self.core_for(&owner)?.task(&owner, None)
    }

    pub(crate) async fn original_task(&self, owner: &str, id: Option<&str>) -> AppResult<TaskAccess> {
        let id = id.filter(|id| colab_api::valid_runtime_id(id))
            .ok_or_else(|| AppError::Other("原 Colab 任务缺少有效的实例编号，无法取回。".into()))?;
        let owner = Account::parse(owner).map_err(task_error)?;
        match self.release_core() {
            Ok(core) => core.original_task(&owner, id).await.map_err(task_error),
            Err(ColabError::Disabled) => Ok(TaskAccess::Released),
            Err(error) => Err(task_error(error)),
        }
    }
}

impl Core {
    fn new(auth: Arc<Auth>, api: Arc<dyn RuntimeApi>) -> Self {
        Self {
            auth,
            api,
            action: AsyncMutex::new(()),
            retry: Retry::default(),
            receipt: None,
            session: Mutex::new(Session {
                owner: None,
                pending_owner: None,
                tracked: None,
                status: ColabStatus::new(true),
                touched: Instant::now(),
                jobs: 0,
                cancel: None,
                bootstrap: None,
                bridge: None,
                capability_check: None,
                runtime_checked: None,
                restored: false,
                exit_pending: false,
                exit_complete: false,
            }),
        }
    }

    fn restore_receipt(&mut self, receipt: OwnerReceipt, owned: bool) -> Result<()> {
        let session = self.session.get_mut().unwrap();
        session.owner = Some(Account::parse(&receipt.owner)?);
        session.restored = true;
        session.tracked = Some(Tracked {
            attempt: Attempt { runtime_id: receipt.runtime_id, request_id: receipt.request_id },
            spec: receipt.spec,
            operation: None,
            owned,
            connection: None,
        });
        session.status.phase = Phase::Failed;
        session.status.error = Some(ColabError::ReleaseUnconfirmed);
        Ok(())
    }

    fn status(&self, owner: Option<&Account>) -> ColabStatus {
        let session = self.session.lock().unwrap();
        let managed = session.tracked.is_some();
        if session.owner.as_ref().is_some_and(|actual| Some(actual) != owner) {
            let mut status = ColabStatus::new(true);
            status.managed = managed;
            status.phase = Phase::Failed;
            status.error = Some(ColabError::AccountChanged);
            return status;
        }
        let mut status = session.status.clone();
        status.managed = managed;
        status.authorization_pending = session.cancel.is_some()
            && !matches!(status.phase, Phase::Provisioning | Phase::Bootstrapping | Phase::Stopping);
        status.bootstrap_progress = session.bootstrap.as_ref().map(|job| *job.progress.borrow());
        status
    }

    async fn load_capabilities(&self, access: &Secret) -> Result<(Tier, Vec<Spec>)> {
        let tier = self.api.subscription(access).await?;
        let specs = self.api.specs(access).await?;
        let mut session = self.session.lock().unwrap();
        session.status.tier = Some(match tier { Tier::Free => "free", Tier::Pro => "pro", Tier::ProPlus => "pro_plus" });
        session.status.eligible_gpus = colab_api::eligible_gpus(tier, &specs);
        Ok((tier, specs))
    }

    async fn status_capabilities(&self, owner: &Account) {
        let Ok(_lock) = self.action.try_lock() else { return };
        {
            let mut session = self.session.lock().unwrap();
            if session.owner.as_ref() != Some(owner) || session.status.phase != Phase::Idle
                || session.status.tier.is_some()
                || session.capability_check.is_some_and(|at| at.elapsed() < Duration::from_secs(15))
            {
                return;
            }
            session.capability_check = Some(Instant::now());
        }
        let result = async {
            let access = self.auth.access(owner).await?;
            self.load_capabilities(&access).await
        }.await;
        self.session.lock().unwrap().status.error = result.err();
    }

    fn cancel(&self) {
        if let Some(control) = &self.session.lock().unwrap().cancel {
            control.send_replace(true);
        }
    }

    fn start_action(&self, owner: &Account) -> Result<watch::Receiver<bool>> {
        let (cancel, control) = watch::channel(false);
        let mut session = self.session.lock().unwrap();
        if session.exit_pending || session.exit_complete {
            return Err(ColabError::Cancelled);
        }
        session.pending_owner = Some(owner.clone());
        session.cancel = Some(cancel);
        Ok(control)
    }

    fn end_action(&self) {
        let mut session = self.session.lock().unwrap();
        session.pending_owner = None;
        session.cancel = None;
    }

    fn fail(&self, error: ColabError) {
        let mut session = self.session.lock().unwrap();
        session.status.phase = Phase::Failed;
        session.status.error = Some(error);
    }

    fn clear_tracked(&self) -> Result<()> {
        if let Some(receipt) = &self.receipt { receipt.clear()?; }
        let mut session = self.session.lock().unwrap();
        session.tracked = None;
        session.runtime_checked = None;
        session.restored = false;
        Ok(())
    }

    fn record_operation(&self, name: Option<OperationName>) {
        if let Some(tracked) = self.session.lock().unwrap().tracked.as_mut() {
            tracked.operation = name;
        }
    }

    async fn switch_locked(&self, owner: Option<&Account>) -> Result<()> {
        let old = self.session.lock().unwrap().owner.clone();
        if old.as_ref() == owner {
            return Ok(());
        }
        if let Some(old) = &old {
            self.release_locked(old, false).await?;
            self.auth.forget_access(old).await;
        }
        let linked = owner
            .map(|owner| self.auth.linked(owner))
            .transpose()?
            .unwrap_or(false);
        let mut session = self.session.lock().unwrap();
        let idle = session.status.idle_minutes;
        session.owner = owner.cloned();
        session.status = ColabStatus::new(true);
        session.capability_check = None;
        session.status.idle_minutes = idle;
        if linked {
            session.status.phase = Phase::Idle;
        }
        Ok(())
    }

    async fn authorize(
        &self,
        app: &tauri::AppHandle,
        cloud: &AuthClient,
        owner: &Account,
    ) -> Result<()> {
        let _lock = self.action.try_lock().map_err(|_| ColabError::Busy)?;
        self.switch_locked(Some(owner)).await?;
        // A new Google grant may represent a different Google account for the same
        // Bowerbird profile. Finish the original runtime using its original grant.
        self.release_locked(owner, false).await?;
        let control = self.start_action(owner)?;
        let result = self
            .auth
            .authorize(
                owner,
                control,
                |url| {
                    #[allow(deprecated)]
                    app.shell()
                        .open(url.to_string(), None)
                        .map_err(|_| ColabError::Transport)
                },
                |persist| {
                    cloud
                        .with_current_user(owner.as_str(), || Ok(persist()))
                        .map_err(|_| ColabError::AccountChanged)?
                },
            )
            .await;
        self.end_action();
        match result {
            Ok(()) => {
                let mut session = self.session.lock().unwrap();
                session.status = ColabStatus { phase: Phase::Idle, idle_minutes: session.status.idle_minutes, ..ColabStatus::new(true) };
                session.capability_check = None;
                Ok(())
            }
            Err(error) => {
                self.fail(error);
                Err(error)
            }
        }
    }

    async fn create(
        &self,
        owner: &Account,
        selection: GpuSelection,
        is_current: impl Fn() -> bool,
    ) -> Result<ColabStatus> {
        if let GpuSelection::Priority { gpus } = &selection {
            colab_api::validate_priority(gpus)?;
        }
        let _lock = self.action.try_lock().map_err(|_| ColabError::Busy)?;
        self.switch_locked(Some(owner)).await?;
        if self.session.lock().unwrap().tracked.is_some() {
            return Err(ColabError::Busy);
        }
        let mut control = self.start_action(owner)?;
        {
            let mut session = self.session.lock().unwrap();
            session.status.phase = Phase::Provisioning;
            session.status.requested_mode = Some(selection.clone());
            session.status.resolved_gpu = None;
            session.status.fallback_from = None;
            session.status.started_at = Some(Utc::now());
            session.status.last_activity = None;
            session.status.error = None;
            session.status.diagnostic = None;
        }
        let result = self
            .provision(owner, &selection, &mut control, &is_current)
            .await;
        let outcome = if result.is_ok() && (!is_current() || *control.borrow()) {
            Err(if *control.borrow() {
                ColabError::Cancelled
            } else {
                ColabError::AccountChanged
            })
        } else {
            result
        };
        self.end_action();
        match outcome {
            Ok(()) => Ok(self.status(Some(owner))),
            Err(error) => {
                tracing::warn!(?error, "Colab runtime creation failed");
                let error = if self.release_locked(owner, false).await.is_err() {
                    ColabError::ReleaseUnconfirmed
                } else {
                    error
                };
                self.fail(error);
                Err(error)
            }
        }
    }

    async fn provision(
        &self,
        owner: &Account,
        choice: &GpuSelection,
        control: &mut watch::Receiver<bool>,
        is_current: &impl Fn() -> bool,
    ) -> Result<()> {
        let access = self.auth.access(owner).await?;
        let (tier, specs) = self.load_capabilities(&access).await?;
        let candidates = match choice {
            GpuSelection::Auto => colab_api::candidates(tier, &specs, None),
            GpuSelection::Pinned { gpu } => colab_api::candidates(tier, &specs, Some(*gpu)),
            GpuSelection::Priority { gpus } => colab_api::candidates_for_priority(tier, &specs, gpus)?,
        };
        if candidates.is_empty() {
            return Err(colab_api::no_candidate_error(tier, &specs));
        }
        let mut fallback = None;
        for (gpu, spec) in candidates {
            if *control.borrow() {
                return Err(ColabError::Cancelled);
            }
            if !is_current() {
                return Err(ColabError::AccountChanged);
            }
            if self
                .allocate(owner, &access, gpu, &spec, control, is_current)
                .await?
            {
                let mut session = self.session.lock().unwrap();
                session.status.phase = Phase::Bootstrapping;
                session.status.resolved_gpu = Some(gpu);
                session.status.fallback_from = fallback;
                touch(&mut session);
                return Ok(());
            }
            fallback.get_or_insert(gpu);
        }
        Err(ColabError::NoRuntimes)
    }

    // `false` is reserved for an attributable NO_RUNTIMES with a 404 readback.
    async fn allocate(
        &self,
        owner: &Account,
        access: &Secret,
        gpu: Gpu,
        spec: &Spec,
        control: &mut watch::Receiver<bool>,
        is_current: &impl Fn() -> bool,
    ) -> Result<bool> {
        let mut attempt = Attempt::new();
        let deadline = Instant::now() + self.retry.window;
        let mut operation = None;
        let mut sent = false;
        let mut uncertain = false;
        let mut failures = 0;
        loop {
            if *control.borrow() || !is_current() || Instant::now() >= deadline {
                return Err(if *control.borrow() {
                    ColabError::Cancelled
                } else if !is_current() {
                    ColabError::AccountChanged
                } else {
                    ColabError::Timeout
                });
            }
            let response = if let Some(name) = &operation {
                self.api.operation(access, name).await
            } else {
                if !sent {
                    if self.api.runtime(access, &attempt).await?.is_some() {
                        return Err(ColabError::OwnershipUnconfirmed);
                    }
                    if *control.borrow() {
                        return Err(ColabError::Cancelled);
                    }
                    if !is_current() {
                        return Err(ColabError::AccountChanged);
                    }
                    if let Some(receipt) = &self.receipt { receipt.arm(owner, &attempt, spec)?; }
                    self.session.lock().unwrap().tracked = Some(Tracked {
                        attempt: attempt.clone(),
                        spec: spec.clone(),
                        operation: None,
                        owned: false,
                        connection: None,
                    });
                    sent = true;
                }
                self.api.create(access, &attempt, spec).await
            };
            let error = match response {
                Ok(reply) => {
                    operation = reply.name;
                    self.record_operation(operation.clone());
                    match reply.result {
                        OperationResult::Pending => {
                            uncertain = true;
                            self.pause(self.retry.poll, deadline, control).await?;
                            continue;
                        }
                        OperationResult::Allocated(runtime) => {
                            if runtime.name != attempt.name() {
                                return Err(ColabError::OwnershipUnconfirmed);
                            }
                            let mut session = self.session.lock().unwrap();
                            let tracked = session
                                .tracked
                                .as_mut()
                                .ok_or(ColabError::OwnershipUnconfirmed)?;
                            tracked.owned = true;
                            if let Some(receipt) = &self.receipt { receipt.confirm()?; }
                            tracked.connection = runtime.connection;
                            if runtime.spec.as_ref() != Some(spec)
                                || !spec.matches_gpu(gpu)
                                || tracked
                                    .connection
                                    .as_ref()
                                    .is_none_or(|info| info.expires_at <= Utc::now())
                            {
                                return Err(ColabError::AllocationMismatch);
                            }
                            return Ok(true);
                        }
                        OperationResult::Failed(status) => {
                            if status.code == 9 && status.no_runtimes {
                                if self.api.runtime(access, &attempt).await?.is_none() {
                                    self.clear_tracked()?;
                                    return Ok(false);
                                }
                                return Err(ColabError::OwnershipUnconfirmed);
                            }
                            if status.code == 8 {
                                // A completed rejection can be replayed from the
                                // idempotency cache. Confirm absence before trying a
                                // new ID on the same specification.
                                if self.api.runtime(access, &attempt).await?.is_some() {
                                    return Err(ColabError::OwnershipUnconfirmed);
                                }
                                self.clear_tracked()?;
                                if failures >= self.retry.retries {
                                    return Err(ColabError::ResourceExhausted);
                                }
                                attempt = Attempt::new();
                                operation = None;
                                sent = false;
                                uncertain = false;
                                ColabError::ResourceExhausted
                            } else if matches!(status.code, 4 | 14) {
                                // These retries remain bound to the original create request.
                                operation = None;
                                self.record_operation(None);
                                uncertain = true;
                                ColabError::Timeout
                            } else {
                                if status.code != 6
                                    && self.api.runtime(access, &attempt).await?.is_none()
                                {
                                    self.clear_tracked()?;
                                }
                                return Err(if status.code == 6 {
                                    ColabError::OwnershipUnconfirmed
                                } else {
                                    ColabError::Rpc(status.code)
                                });
                            }
                        }
                    }
                }
                Err(error) => error,
            };
            if matches!(
                error,
                ColabError::Timeout | ColabError::Transport | ColabError::Http(408 | 500..=599)
            ) {
                uncertain = true;
                let _readback = self.api.runtime(access, &attempt).await?;
            } else if !matches!(error, ColabError::ResourceExhausted | ColabError::Http(429)) {
                if !uncertain
                    && matches!(error, ColabError::Http(400 | 401 | 403 | 404 | 412 | 422))
                    && self.api.runtime(access, &attempt).await?.is_none()
                {
                    self.clear_tracked()?;
                }
                return Err(error);
            }
            if failures >= self.retry.retries {
                if !uncertain && self.api.runtime(access, &attempt).await?.is_none() {
                    self.clear_tracked()?;
                }
                return Err(if matches!(error, ColabError::Http(429)) {
                    ColabError::ResourceExhausted
                } else {
                    error
                });
            }
            let delay = self.retry.delay * 2u32.pow(failures);
            failures += 1;
            self.pause(delay, deadline, control).await?;
        }
    }

    async fn pause(
        &self,
        delay: Duration,
        deadline: Instant,
        control: &mut watch::Receiver<bool>,
    ) -> Result<()> {
        tokio::select! {
            biased;
            _ = cancelled(control) => Err(ColabError::Cancelled),
            _ = sleep(delay.min(deadline.saturating_duration_since(Instant::now()))) => Ok(()),
        }
    }

    async fn release_locked(&self, owner: &Account, only_if_idle: bool) -> Result<()> {
        let (attempt, spec, owned, operation, bootstrap, bridge) = {
            let mut session = self.session.lock().unwrap();
            if session.owner.as_ref() != Some(owner) {
                return Err(ColabError::AccountChanged);
            }
            if only_if_idle
                && (session.jobs != 0
                    || session.touched.elapsed()
                        < Duration::from_secs(u64::from(session.status.idle_minutes) * 60))
            {
                return Ok(());
            }
            let Some(tracked) = session.tracked.as_ref() else {
                return Ok(());
            };
            if let Some(bridge) = &session.bridge {
                bridge.stop_accepting();
            }
            if let Some(bootstrap) = &session.bootstrap {
                bootstrap.cancel.send_replace(true);
            }
            let item = (
                tracked.attempt.clone(),
                tracked.spec.clone(),
                tracked.owned,
                tracked.operation.clone(),
                session.bootstrap.take(),
                session.bridge.take(),
            );
            session.status.bootstrap_progress = None;
            session.status.phase = Phase::Stopping;
            item
        };
        stop_environment(bridge, bootstrap).await;
        let result = self.release_tracked(owner, &attempt, &spec, owned, operation).await;
        self.finish_release(result.and_then(|()| self.clear_tracked()))
    }

    fn finish_release(&self, result: Result<()>) -> Result<()> {
        let mut session = self.session.lock().unwrap();
        if result.is_ok() {
            session.jobs = 0;
            session.status.phase = Phase::Idle;
            session.status.resolved_gpu = None;
            session.status.fallback_from = None;
            session.status.started_at = None;
            session.status.last_activity = None;
            session.status.error = None;
            session.status.diagnostic = None;
        } else {
            session.status.phase = Phase::Failed;
            session.status.error = Some(ColabError::ReleaseUnconfirmed);
        }
        result.map_err(|_| ColabError::ReleaseUnconfirmed)
    }

    async fn release_tracked(
        &self,
        owner: &Account,
        attempt: &Attempt,
        spec: &Spec,
        owned: bool,
        operation: Option<OperationName>,
    ) -> Result<()> {
        let mut credential = ReleaseCredential {
            auth: &self.auth,
            owner,
            access: self.auth.access(owner).await?,
            refreshed: false,
        };
        let get_runtime = |access| async move { self.api.runtime(&access, attempt).await };
        if !owned {
            if let Some(name) = &operation {
                let mut confirmed = false;
                for index in 0..3 {
                    if index > 0 {
                        sleep(self.retry.poll).await;
                    }
                    match credential
                        .request(|access| async move { self.api.operation(&access, name).await })
                        .await?
                        .result
                    {
                        OperationResult::Allocated(runtime) if runtime.name == attempt.name() => {
                            confirmed = true;
                            break;
                        }
                        OperationResult::Failed(status) if !matches!(status.code, 4 | 6 | 14) => {
                            return if credential.request(get_runtime).await?.is_none() {
                                Ok(())
                            } else {
                                Err(ColabError::OwnershipUnconfirmed)
                            };
                        }
                        OperationResult::Pending => (),
                        _ => return Err(ColabError::OwnershipUnconfirmed),
                    }
                }
                if !confirmed {
                    return Err(ColabError::OwnershipUnconfirmed);
                }
            } else {
                // Tracked entries are armed only after a fresh private-ID
                // preflight returned 404, immediately before their own POST.
                // A subsequent 404 alone gives no terminal evidence.
                let runtime = credential.request(get_runtime).await?;
                if !runtime.is_some_and(|runtime| {
                    runtime.name == attempt.name() && runtime.spec.as_ref() == Some(spec)
                }) {
                    return Err(ColabError::OwnershipUnconfirmed);
                }
            }
            if let Some(receipt) = &self.receipt { receipt.confirm()?; }
            if let Some(tracked) = self.session.lock().unwrap().tracked.as_mut() {
                tracked.owned = true;
            }
        }
        let _ = credential
            .request(|access| async move { self.api.delete(&access, attempt).await })
            .await;
        for index in 0..3 {
            if index > 0 {
                sleep(self.retry.poll).await;
            }
            if credential.request(get_runtime).await?.is_none() {
                return Ok(());
            }
        }
        Err(ColabError::ReleaseUnconfirmed)
    }

    async fn release_for_current(
        &self,
        owner: &Account,
        unlink: bool,
        is_current: impl Fn() -> bool,
    ) -> Result<ColabStatus> {
        {
            let session = self.session.lock().unwrap();
            if session
                .owner
                .as_ref()
                .is_some_and(|original| original != owner)
            {
                return Err(ColabError::AccountChanged);
            }
            if session.pending_owner.as_ref() == Some(owner) {
                if let Some(cancel) = &session.cancel {
                    cancel.send_replace(true);
                }
            }
        }
        let _lock = self.action.lock().await;
        if !is_current() {
            return Err(ColabError::AccountChanged);
        }
        self.switch_locked(Some(owner)).await?;
        self.release_locked(owner, false).await?;
        if unlink {
            self.auth.unlink(owner).await?;
            let mut session = self.session.lock().unwrap();
            session.status = ColabStatus { idle_minutes: session.status.idle_minutes, ..ColabStatus::new(true) };
            session.capability_check = None;
        }
        Ok(self.status(Some(owner)))
    }

    async fn tick(&self, current: Option<&Account>) -> Result<()> {
        {
            let session = self.session.lock().unwrap();
            if session
                .pending_owner
                .as_ref()
                .is_some_and(|owner| Some(owner) != current)
            {
                if let Some(cancel) = &session.cancel {
                    cancel.send_replace(true);
                }
            }
        }
        let Ok(_lock) = self.action.try_lock() else {
            return Ok(());
        };
        {
            let mut session = self.session.lock().unwrap();
            // Auth restoration and task restoration run independently at startup.
            // Wait for a known current account before reconciling a saved owner.
            if session.exit_pending || session.restored && current.is_none() { return Ok(()); }
            if current.is_some() { session.restored = false; }
        }
        self.switch_locked(current).await?;
        if let Some(owner) = current {
            self.release_locked(owner, true).await?;
        }
        Ok(())
    }

    fn set_idle(&self, owner: &Account, minutes: u8) -> Result<()> {
        if !matches!(minutes, 15 | 30 | 60) {
            return Err(ColabError::Configuration);
        }
        let mut session = self.session.lock().unwrap();
        if session.owner.as_ref() != Some(owner) {
            return Err(ColabError::AccountChanged);
        }
        session.status.idle_minutes = minutes;
        Ok(())
    }

    #[allow(dead_code)]
    pub(crate) async fn refresh_connection(&self, owner: &Account) -> Result<ConnectionInfo> {
        self.refresh_for_attempt(owner, None).await
    }

    async fn refresh_for_attempt(
        &self,
        owner: &Account,
        bound: Option<&Attempt>,
    ) -> Result<ConnectionInfo> {
        let _lock = self.action.lock().await;
        let (attempt, expected) = {
            let session = self.session.lock().unwrap();
            if session.owner.as_ref() != Some(owner) {
                return Err(ColabError::AccountChanged);
            }
            session
                .tracked
                .as_ref()
                .filter(|tracked| {
                    tracked.owned && bound.is_none_or(|attempt| *attempt == tracked.attempt)
                })
                .map(|tracked| (tracked.attempt.clone(), tracked.spec.clone()))
                .ok_or(ColabError::OwnershipUnconfirmed)?
        };
        let runtime = self.read_runtime(owner, &attempt).await?
            .filter(|runtime| runtime.name == attempt.name())
            .ok_or(ColabError::OwnershipUnconfirmed)?;
        if runtime.spec.as_ref() != Some(&expected) {
            return Err(ColabError::AllocationMismatch);
        }
        let connection = runtime
            .connection
            .filter(|connection| connection.expires_at > Utc::now())
            .ok_or(ColabError::InvalidResponse)?;
        self.session
            .lock()
            .unwrap()
            .tracked
            .as_mut()
            .ok_or(ColabError::OwnershipUnconfirmed)?
            .connection = Some(connection.clone());
        Ok(connection)
    }

    async fn read_runtime(&self, owner: &Account, attempt: &Attempt) -> Result<Option<colab_api::Runtime>> {
        let mut credential = ReleaseCredential {
            auth: &self.auth,
            owner,
            access: self.auth.access(owner).await?,
            refreshed: false,
        };
        credential.request(|access| async move { self.api.runtime(&access, attempt).await }).await
    }

    async fn connect_bridge(self: &Arc<Self>, owner: &Account, scope: GuestScope, connection: ConnectionInfo)
        -> std::result::Result<Bridge, BridgeError>
    {
        let weak = Arc::downgrade(self);
        let owner = owner.clone();
        let attempt = scope.attempt.clone();
        Bridge::connect(scope, connection, move || {
            let (weak, owner, attempt) = (weak.clone(), owner.clone(), attempt.clone());
            async move {
                let core = weak.upgrade().ok_or(BridgeError::Stopped)?;
                core.refresh_for_attempt(&owner, Some(&attempt)).await.map_err(|error| match error {
                    ColabError::Http(status) => BridgeError::UpgradeStatus(status),
                    ColabError::AccountChanged | ColabError::OwnershipUnconfirmed => BridgeError::OwnershipChanged,
                    _ => BridgeError::Connect,
                })
            }
        }).await
    }

    fn task(self: &Arc<Self>, owner: &Account, id: Option<&str>) -> Result<(BridgeAccess, Activity)> {
        let mut session = self.session.lock().unwrap();
        if session.owner.as_ref() != Some(owner) { return Err(ColabError::AccountChanged); }
        if session.status.phase != Phase::Ready || session.exit_pending || session.exit_complete {
            return Err(ColabError::Busy);
        }
        let tracked = session.tracked.as_ref().filter(|tracked| {
            tracked.owned && id.is_none_or(|id| id == tracked.attempt.runtime_id)
        }).ok_or(ColabError::OwnershipUnconfirmed)?;
        let attempt = tracked.attempt.clone();
        let access = session.bridge.as_ref().map(Bridge::access)
            .filter(|access| access.attempt == attempt)
            .ok_or(ColabError::OwnershipUnconfirmed)?;
        session.jobs += 1;
        touch(&mut session);
        Ok((access, Activity { core: self.clone(), attempt }))
    }

    async fn original_task(self: &Arc<Self>, owner: &Account, id: &str) -> Result<TaskAccess> {
        let _lock = self.action.lock().await;
        let (attempt, spec, owned, ready, checked) = {
            let session = self.session.lock().unwrap();
            let Some(tracked) = session.tracked.as_ref().filter(|tracked| tracked.attempt.runtime_id == id) else {
                // There is one private runtime at a time. Its receipt is cleared only
                // after verified absence or a definitive rejection before submission.
                return Ok(TaskAccess::Released);
            };
            if session.owner.as_ref() != Some(owner) { return Err(ColabError::AccountChanged); }
            if session.exit_pending || session.exit_complete || matches!(session.status.phase, Phase::Bootstrapping | Phase::Stopping) {
                return Err(ColabError::Busy);
            }
            (tracked.attempt.clone(), tracked.spec.clone(), tracked.owned,
                session.bridge.is_some() && session.status.phase == Phase::Ready,
                session.runtime_checked.is_some_and(|at| at.elapsed() < Duration::from_secs(20)))
        };
        if ready && checked {
            let (access, activity) = self.task(owner, Some(id))?;
            return Ok(TaskAccess::Ready(access, activity));
        }
        let Some(runtime) = self.read_runtime(owner, &attempt).await? else {
            if !owned { return Err(ColabError::OwnershipUnconfirmed); }
            let (bridge, bootstrap) = {
                let mut session = self.session.lock().unwrap();
                session.status.phase = Phase::Stopping;
                (session.bridge.take(), session.bootstrap.take())
            };
            stop_environment(bridge, bootstrap).await;
            self.finish_release(self.clear_tracked())?;
            return Ok(TaskAccess::Released);
        };
        if runtime.name != attempt.name() || runtime.spec.as_ref() != Some(&spec) {
            return Err(ColabError::AllocationMismatch);
        }
        if !owned {
            if let Some(receipt) = &self.receipt { receipt.confirm()?; }
            self.session.lock().unwrap().tracked.as_mut().unwrap().owned = true;
        }
        if !ready {
            let connection = runtime.connection.filter(|info| info.expires_at > Utc::now())
                .ok_or(ColabError::InvalidResponse)?;
            // Reattach to the original guest. Never bootstrap a replacement here.
            let bridge = self.connect_bridge(owner, GuestScope::new(attempt), connection)
                .await.map_err(|_| ColabError::Transport)?;
            let mut session = self.session.lock().unwrap();
            if session.exit_pending { return Err(ColabError::Cancelled); }
            session.bridge = Some(bridge);
            session.status.set_ready();
            session.status.error = None;
            session.status.resolved_gpu = colab_api::GPU_ORDER.into_iter().find(|gpu| spec.matches_gpu(*gpu));
        }
        self.session.lock().unwrap().runtime_checked = Some(Instant::now());
        let (access, activity) = self.task(owner, Some(id))?;
        Ok(TaskAccess::Ready(access, activity))
    }

    async fn prepare_restart(&self, budget: Duration) -> Result<()> {
        {
            let mut session = self.session.lock().unwrap();
            if session.tracked.is_none() && session.status.phase != Phase::Provisioning {
                return Ok(());
            }
            session.exit_pending = true;
        }
        self.cancel();
        let release = tokio::time::timeout(budget, async {
            let _lock = self.action.lock().await;
            let owner = self.session.lock().unwrap().owner.clone();
            if let Some(owner) = owner { self.release_locked(&owner, false).await } else { Ok(()) }
        }).await;
        let mut session = self.session.lock().unwrap();
        session.exit_pending = false;
        if release.is_err() && session.tracked.is_some() {
            session.status.phase = Phase::Failed;
            session.status.error = Some(ColabError::ReleaseUnconfirmed);
        }
        release.map_err(|_| ColabError::ReleaseUnconfirmed)?
    }

    #[allow(dead_code)]
    pub(crate) async fn start_environment(
        self: &Arc<Self>,
        owner: &Account,
        mode: Mode,
        sources: colab_bootstrap::ModelSources,
    ) -> Result<Attempt> {
        let _lock = self.action.lock().await;
        let (attempt, _, connection) = self.connection_snapshot(owner)?;
        let plan = Plan::new(mode, sources).map_err(|_| ColabError::Configuration)?;
        let mut session = self.session.lock().unwrap();
        if session.status.phase != Phase::Bootstrapping || session.bootstrap.is_some() {
            return Err(ColabError::Busy);
        }
        if session.exit_pending || session.exit_complete {
            return Err(ColabError::Cancelled);
        }
        let gpu = session
            .status
            .resolved_gpu
            .ok_or(ColabError::AllocationMismatch)?;
        let scope = GuestScope::new(attempt.clone());
        let (cancel, stopped) = watch::channel(false);
        let (progress, _) = watch::channel(plan.initial());
        session.jobs += 1;
        touch(&mut session);
        let activity = Activity {
            core: self.clone(),
            attempt: attempt.clone(),
        };
        let (job_scope, job_progress, job_owner) = (scope.clone(), progress.clone(), owner.clone());
        let task = tokio::spawn(async move {
            let core = &activity.core;
            let result = core
                .prepare_environment(
                    &job_owner,
                    &job_scope,
                    &connection,
                    gpu,
                    mode,
                    &plan,
                    &job_progress,
                    stopped,
                )
                .await;
            if let Err(error) = result {
                core.finish_environment_failure(&job_scope, &job_progress, error);
            }
        });
        session.bootstrap = Some(BootstrapJob {
            scope,
            cancel,
            progress,
            task,
        });
        Ok(attempt)
    }

    #[allow(clippy::too_many_arguments)]
    async fn prepare_environment(
        self: &Arc<Self>,
        owner: &Account,
        scope: &GuestScope,
        connection: &ConnectionInfo,
        gpu: Gpu,
        mode: Mode,
        plan: &Plan,
        progress: &watch::Sender<Progress>,
        mut stopped: watch::Receiver<bool>,
    ) -> std::result::Result<(), EnvironmentFailure> {
        let outcome = async {
            colab_bootstrap::run(scope, connection, gpu, plan, progress, stopped.clone())
                .await
                .map_err(EnvironmentFailure::Bootstrap)?;
            let open = async {
                let bridge = self.connect_bridge(owner, scope.clone(), connection.clone())
                    .await
                    .map_err(EnvironmentFailure::ConnectBridge)?;
                probe_comfy(&bridge.access(), mode)
                    .await
                    .map_err(EnvironmentFailure::ProbeComfy)?;
                Ok::<_, EnvironmentFailure>(bridge)
            };
            let bridge = tokio::select! {
                biased;
                _ = wait_stopped(&mut stopped) => return Err(EnvironmentFailure::CANCELLED),
                result = open => result?,
            };
            let mut session = self.session.lock().unwrap();
            if session.owner.as_ref() != Some(owner) || session.status.phase != Phase::Bootstrapping
                || session.exit_pending || *stopped.borrow()
                || !session.bootstrap.as_ref().is_some_and(|job| job.scope.nonce == scope.nonce)
            {
                return Err(EnvironmentFailure::CANCELLED);
            }
            session.bridge = Some(bridge);
            session.runtime_checked = Some(Instant::now());
            session.status.set_ready();
            touch(&mut session);
            Ok(())
        }.await;
        let Err(failure) = outcome else { return Ok(()); };
        failure.warn(gpu, mode);

        // A guest may already have spawned ComfyUI when native readiness fails.
        if progress.borrow().phase == colab_bootstrap::Phase::Ready {
            let cleanup = async {
                let guest = Jupyter::new(connection)?;
                tokio::time::timeout(
                    Duration::from_secs(20),
                    colab_bootstrap::stop_guest(&guest, scope)
                )
                .await
                .map_err(|_| BridgeError::Timeout)?
            }.await;
            if cleanup.is_err() {
                let failure = EnvironmentFailure::CLEANUP_UNCONFIRMED;
                failure.warn(gpu, mode);
                return Err(failure);
            }
        }
        Err(failure)
    }

    fn finish_environment_failure(
        &self,
        scope: &GuestScope,
        progress: &watch::Sender<Progress>,
        failure: EnvironmentFailure,
    ) {
        let code = match failure {
            EnvironmentFailure::Bootstrap(BootstrapError::Guest(code)) => code,
            _ => BootstrapCode::BootstrapIoError,
        };
        let was_cancelled = failure.is_cancelled();
        progress.send_modify(|value| {
            value.phase = if was_cancelled {
                colab_bootstrap::Phase::Cancelled
            } else {
                colab_bootstrap::Phase::Failed
            };
            value.completed_bytes = value.verified_bytes;
            value.code = Some(code);
        });
        let mut session = self.session.lock().unwrap();
        if session.status.phase == Phase::Bootstrapping
            && session
                .bootstrap
                .as_ref()
                .is_some_and(|job| job.scope.nonce == scope.nonce)
            && !was_cancelled
        {
            session.status.phase = Phase::Failed;
            session.status.error = Some(match code {
                BootstrapCode::UnexpectedGuestGpu | BootstrapCode::InsufficientGuestVram => {
                    ColabError::AllocationMismatch
                }
                _ => ColabError::InvalidResponse,
            });
            session.status.diagnostic = Some(failure.diagnostic().1);
        }
    }

    #[allow(dead_code)]
    pub(crate) fn ready_bridge(&self, owner: &Account, attempt: &Attempt) -> Result<BridgeAccess> {
        let session = self.session.lock().unwrap();
        if session.owner.as_ref() != Some(owner) {
            return Err(ColabError::AccountChanged);
        }
        if session.status.phase != Phase::Ready || session.exit_pending {
            return Err(ColabError::Busy);
        }
        session
            .bridge
            .as_ref()
            .map(Bridge::access)
            .filter(|access| &access.attempt == attempt)
            .ok_or(ColabError::OwnershipUnconfirmed)
    }

    #[allow(dead_code)]
    pub(crate) fn bootstrap_progress(
        &self,
        owner: &Account,
        attempt: &Attempt,
    ) -> Result<Progress> {
        let session = self.session.lock().unwrap();
        if session.owner.as_ref() != Some(owner) {
            return Err(ColabError::AccountChanged);
        }
        let job = session
            .bootstrap
            .as_ref()
            .filter(|job| &job.scope.attempt == attempt)
            .ok_or(ColabError::OwnershipUnconfirmed)?;
        let progress = *job.progress.borrow();
        Ok(progress)
    }

    #[allow(dead_code)]
    pub(crate) async fn cancel_environment(
        &self,
        owner: &Account,
        attempt: &Attempt,
        release: bool,
    ) -> Result<Progress> {
        let _lock = self.action.lock().await;
        let (progress, job) = {
            let mut session = self.session.lock().unwrap();
            if session.owner.as_ref() != Some(owner) {
                return Err(ColabError::AccountChanged);
            }
            let job = session
                .bootstrap
                .as_ref()
                .filter(|job| &job.scope.attempt == attempt)
                .ok_or(ColabError::OwnershipUnconfirmed)?;
            if session.status.phase == Phase::Ready || (!release && job.task.is_finished()) {
                return Err(ColabError::Busy);
            }
            let progress = job.progress.clone();
            let job = if release {
                None
            } else {
                session.bootstrap.take()
            };
            (progress, job)
        };
        if release {
            let result = self.release_locked(owner, false).await;
            progress.send_modify(|value| {
                value.phase = colab_bootstrap::Phase::Cancelled;
                value.completed_bytes = value.verified_bytes;
                value.code = Some(BootstrapCode::BootstrapCancelled);
                value.release = Some(if result.is_ok() {
                    Release::Confirmed
                } else {
                    Release::Unconfirmed
                });
            });
        } else if let Some(job) = job {
            job.stop().await;
            if progress.borrow().phase != colab_bootstrap::Phase::Cancelled {
                self.fail(ColabError::InvalidResponse);
                return Err(ColabError::InvalidResponse);
            }
        }
        let progress = *progress.borrow();
        Ok(progress)
    }

    #[allow(dead_code)]
    pub(crate) fn connection_snapshot(
        &self,
        owner: &Account,
    ) -> Result<(Attempt, Spec, ConnectionInfo)> {
        let session = self.session.lock().unwrap();
        if session.owner.as_ref() != Some(owner) {
            return Err(ColabError::AccountChanged);
        }
        let tracked = session
            .tracked
            .as_ref()
            .filter(|tracked| tracked.owned)
            .ok_or(ColabError::OwnershipUnconfirmed)?;
        if !matches!(session.status.phase, Phase::Bootstrapping | Phase::Ready) {
            return Err(ColabError::Busy);
        }
        let connection = tracked
            .connection
            .clone()
            .ok_or(ColabError::InvalidResponse)?;
        Ok((tracked.attempt.clone(), tracked.spec.clone(), connection))
    }

    #[allow(dead_code)]
    pub(crate) fn unresolved_attempt(&self, owner: &Account) -> Result<(Attempt, Spec)> {
        let session = self.session.lock().unwrap();
        if session.owner.as_ref() != Some(owner) {
            return Err(ColabError::AccountChanged);
        }
        session
            .tracked
            .as_ref()
            .filter(|tracked| !tracked.owned)
            .map(|tracked| (tracked.attempt.clone(), tracked.spec.clone()))
            .ok_or(ColabError::OwnershipUnconfirmed)
    }

    #[allow(dead_code)]
    pub(crate) async fn mark_ready(
        &self,
        owner: &Account,
        observed_gpu: Option<Gpu>,
        vram_mib: u64,
    ) -> Result<()> {
        let _lock = self.action.lock().await;
        {
            let mut session = self.session.lock().unwrap();
            if session.owner.as_ref() != Some(owner) {
                return Err(ColabError::AccountChanged);
            }
            if session.status.phase != Phase::Bootstrapping {
                return Err(ColabError::Busy);
            }
            if observed_gpu.is_some_and(|gpu| {
                session.status.resolved_gpu == Some(gpu) && vram_mib >= colab_bootstrap::min_vram_mib(gpu)
            }) {
                session.status.set_ready();
                touch(&mut session);
                return Ok(());
            }
        }
        self.release_locked(owner, false).await?;
        self.fail(ColabError::AllocationMismatch);
        Err(ColabError::AllocationMismatch)
    }

    #[allow(dead_code)]
    pub(crate) fn begin_job(self: &Arc<Self>, owner: &Account) -> Result<Activity> {
        let mut session = self.session.lock().unwrap();
        if session.owner.as_ref() != Some(owner) {
            return Err(ColabError::AccountChanged);
        }
        if session.exit_pending || session.exit_complete {
            return Err(ColabError::Cancelled);
        }
        if !matches!(session.status.phase, Phase::Bootstrapping | Phase::Ready) {
            return Err(ColabError::Busy);
        }
        let attempt = session
            .tracked
            .as_ref()
            .ok_or(ColabError::OwnershipUnconfirmed)?
            .attempt
            .clone();
        session.jobs += 1;
        touch(&mut session);
        Ok(Activity {
            core: Arc::clone(self),
            attempt,
        })
    }
}

async fn stop_environment(bridge: Option<Bridge>, bootstrap: Option<BootstrapJob>) {
    tokio::join!(
        async { if let Some(bridge) = bridge { bridge.stop().await; } },
        async { if let Some(bootstrap) = bootstrap { bootstrap.stop().await; } },
    );
}

async fn probe_comfy(access: &BridgeAccess, mode: Mode) -> std::result::Result<(), ComfyProbeError> {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(AUTH_HEADER, access.auth.clone());
    let http = reqwest::Client::builder()
        .no_proxy()
        .default_headers(headers)
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()
        .map_err(|_| ComfyProbeError::SystemStats)?;
    let response = http
        .get(format!("{}/system_stats", access.endpoint))
        .send()
        .await
        .map_err(|_| ComfyProbeError::SystemStats)?;
    if !response.status().is_success() {
        return Err(ComfyProbeError::SystemStats);
    }
    let stats = colab_api::body(response)
        .await
        .map_err(|_| ComfyProbeError::SystemStats)?;
    if stats["system"]["comfyui_version"] != colab_bootstrap::COMFY_VERSION {
        return Err(ComfyProbeError::VersionMismatch);
    }
    mode.check(&http, &access.endpoint)
        .await
        .map_err(|_| ComfyProbeError::ModeCheck)
}

fn touch(session: &mut Session) {
    session.touched = Instant::now();
    session.status.last_activity = Some(Utc::now());
}

pub(crate) struct Activity {
    core: Arc<Core>,
    attempt: Attempt,
}

impl Drop for Activity {
    fn drop(&mut self) {
        let mut session = self.core.session.lock().unwrap();
        if session
            .tracked
            .as_ref()
            .is_some_and(|tracked| tracked.attempt == self.attempt)
        {
            session.jobs = session.jobs.saturating_sub(1);
            touch(&mut session);
        }
    }
}

fn current(cloud: &AuthClient) -> Option<Account> {
    let snapshot = cloud.snapshot();
    if !snapshot.logged_in { return None; }
    snapshot.user_id.as_deref().and_then(|value| Account::parse(value).ok())
}

pub(crate) fn start_watch(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<ColabState>();
        let cloud = app.state::<AuthClient>();
        let entitlement = app.state::<EntitlementService>();
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            state.sync_cohort(&cloud, &entitlement);
            if let Some(core) = state.lifecycle() {
                let _ = core.tick(current(&cloud).as_ref()).await;
            }
        }
    });
}

pub(crate) fn intercept_exit(
    app: &tauri::AppHandle,
    api: &tauri::ExitRequestApi,
    code: Option<i32>,
) {
    if code == Some(tauri::RESTART_EXIT_CODE) { return; }
    let Some(state) = app.try_state::<ColabState>() else {
        return;
    };
    if !state.is_enabled() { return; }
    state.sync_cohort(&app.state::<AuthClient>(), &app.state::<EntitlementService>());
    let Ok(core) = state.core() else {
        return;
    };
    {
        let mut session = core.session.lock().unwrap();
        if session.exit_complete || (session.tracked.is_none() && session.cancel.is_none()) {
            return;
        }
        api.prevent_exit();
        if session.exit_pending {
            return;
        }
        session.exit_pending = true;
    }
    core.cancel();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _lock = core.action.lock().await;
        let owner = core.session.lock().unwrap().owner.clone();
        let result = if let Some(owner) = owner {
            core.release_locked(&owner, false).await
        } else {
            Ok(())
        };
        {
            let mut session = core.session.lock().unwrap();
            session.exit_pending = false;
            session.exit_complete = result.is_ok();
        }
        if result.is_ok() {
            app.exit(code.unwrap_or(0));
        } else {
            let _ = app.emit(
                "colab://exit-release-unconfirmed",
                ColabError::ReleaseUnconfirmed,
            );
        }
    });
}

#[tauri::command]
pub async fn colab_status(
    state: State<'_, ColabState>,
    cloud: State<'_, AuthClient>,
    entitlement: State<'_, EntitlementService>,
) -> Result<ColabStatus> {
    state.sync_cohort(&cloud, &entitlement);
    let owner = current(&cloud);
    if let Some(owner) = owner.as_ref() {
        if let Ok(core) = state.core_for(owner) { core.status_capabilities(owner).await; }
    }
    Ok(state.status(owner.as_ref()))
}

#[tauri::command]
pub async fn colab_start_authorization(
    app: tauri::AppHandle,
    state: State<'_, ColabState>,
    cloud: State<'_, AuthClient>,
    entitlement: State<'_, EntitlementService>,
) -> Result<()> {
    state.sync_cohort(&cloud, &entitlement);
    state.core()?;
    let owner = current(&cloud).ok_or(ColabError::NoAccount)?;
    let core = state.core_for(&owner)?;
    core.authorize(&app, &cloud, &owner).await?;
    state.sync_cohort(&cloud, &entitlement);
    if state.core_for(&owner).is_ok() {
        core.status_capabilities(&owner).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn colab_cancel(
    state: State<'_, ColabState>,
    cloud: State<'_, AuthClient>,
    entitlement: State<'_, EntitlementService>,
) -> Result<()> {
    state.sync_cohort(&cloud, &entitlement);
    state.core()?;
    let owner = current(&cloud).ok_or(ColabError::NoAccount)?;
    let core = state.core_for(&owner)?;
    let bootstrap = {
        let session = core.session.lock().unwrap();
        if session.pending_owner.as_ref() == Some(&owner) {
            if let Some(cancel) = &session.cancel { cancel.send_replace(true); }
            return Ok(());
        }
        if session.owner.as_ref() != Some(&owner) { return Err(ColabError::AccountChanged); }
        if session.status.phase != Phase::Bootstrapping { return Err(ColabError::Busy); }
        session.bootstrap.as_ref().map(|job| job.scope.attempt.clone())
    };
    if let Some(attempt) = bootstrap {
        core.cancel_environment(&owner, &attempt, true).await?;
    } else {
        core.release_for_current(&owner, false, || current(&cloud).as_ref() == Some(&owner)).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn colab_create_runtime(
    state: State<'_, ColabState>,
    cloud: State<'_, AuthClient>,
    entitlement: State<'_, EntitlementService>,
    selection: GpuSelection,
    mode: Option<Mode>,
) -> Result<ColabStatus> {
    state.sync_cohort(&cloud, &entitlement);
    state.core()?;
    let owner = current(&cloud).ok_or(ColabError::NoAccount)?;
    let core = state.core_for(&owner)?;
    let mode = mode.unwrap_or_default();
    let sources = super::comfy_setup::colab_model_sources(mode)?;
    let is_current = || {
        state.sync_cohort(&cloud, &entitlement);
        current(&cloud).as_ref() == Some(&owner) && state.core_for(&owner).is_ok()
    };
    core.create(&owner, selection, is_current).await?;
    if !is_current() {
        let _lock = core.action.lock().await;
        core.release_locked(&owner, false).await?;
        return Err(ColabError::AccountChanged);
    }
    if let Err(error) = core.start_environment(&owner, mode, sources).await {
        // A concurrent cancellation may already be cleaning up the allocation.
        let _lock = core.action.lock().await;
        core.release_locked(&owner, false).await?;
        return Err(error);
    }
    Ok(state.status(Some(&owner)))
}

#[tauri::command]
pub async fn colab_release_runtime(
    state: State<'_, ColabState>,
    cloud: State<'_, AuthClient>,
    entitlement: State<'_, EntitlementService>,
) -> Result<ColabStatus> {
    state.sync_cohort(&cloud, &entitlement);
    let owner = current(&cloud).ok_or(ColabError::NoAccount)?;
    if state.status(Some(&owner)).error == Some(ColabError::AccountChanged) {
        return Err(ColabError::AccountChanged);
    }
    let core = state.release_core()?;
    if state.core_for(&owner).is_err() && !core.status(Some(&owner)).managed {
        return Ok(state.status(Some(&owner)));
    }
    core.release_for_current(&owner, false, || current(&cloud).as_ref() == Some(&owner)).await?;
    Ok(state.status(Some(&owner)))
}

#[tauri::command]
pub async fn colab_unlink(
    state: State<'_, ColabState>,
    cloud: State<'_, AuthClient>,
    entitlement: State<'_, EntitlementService>,
) -> Result<ColabStatus> {
    state.sync_cohort(&cloud, &entitlement);
    state.core()?;
    let owner = current(&cloud).ok_or(ColabError::NoAccount)?;
    let core = state.core_for(&owner)?;
    core.release_for_current(&owner, true, || current(&cloud).as_ref() == Some(&owner))
        .await
}

#[tauri::command]
pub async fn colab_set_idle_minutes(
    state: State<'_, ColabState>,
    cloud: State<'_, AuthClient>,
    entitlement: State<'_, EntitlementService>,
    minutes: u8,
) -> Result<()> {
    state.sync_cohort(&cloud, &entitlement);
    let owner = current(&cloud).ok_or(ColabError::NoAccount)?;
    state.core_for(&owner)?.set_idle(&owner, minutes)
}

pub(crate) async fn prepare_for_restart(app: &tauri::AppHandle) {
    if let Err(error) = prepare_restart(app).await {
        tracing::warn!(?error, "Colab release before restart could not be confirmed");
    }
}

async fn prepare_restart(app: &tauri::AppHandle) -> Result<()> {
    if let Some(core) = app.try_state::<ColabState>().and_then(|state| state.core().ok()) {
        core.prepare_restart(Duration::from_secs(15)).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn colab_prepare_restart(app: tauri::AppHandle) -> Result<()> {
    prepare_restart(&app).await
}

#[cfg(test)]
mod tests {
    use super::super::{
        colab_api::{Operation, RpcStatus, Runtime},
        colab_auth::{
            tests::{account, secret, LocalTokens, Vault},
            CredentialVault,
        },
    };
    use super::*;
    use async_trait::async_trait;
    use std::collections::{HashMap, VecDeque};
    use std::sync::atomic::{AtomicBool, Ordering};

    #[derive(Clone, Copy)]
    enum Reply {
        Allocated,
        WrongGpu,
        NoRuntimes,
        Rpc(u8),
        Http(u16),
        Transport,
    }

    #[derive(Clone, Debug, Eq, PartialEq)]
    enum Call {
        Get(Attempt),
        Create(Attempt, Spec),
        Delete(Attempt, bool),
        Poll,
    }

    #[derive(Clone, Copy, Eq, PartialEq)]
    enum Request {
        Operation,
        Runtime,
        Delete,
    }

    struct MockApi {
        tier: Tier,
        specs: Vec<Spec>,
        replies: Mutex<VecDeque<Reply>>,
        runtimes: Mutex<HashMap<String, Runtime>>,
        calls: Mutex<Vec<Call>>,
        refuse_delete: AtomicBool,
        poll_reply: Mutex<Option<Operation>>,
        rejected_access: Mutex<Vec<(Request, Option<Secret>)>>,
        tokens: Arc<LocalTokens>,
    }

    impl MockApi {
        fn check_access(&self, request: Request, access: &Secret) -> Result<()> {
            if self
                .rejected_access
                .lock()
                .unwrap()
                .iter()
                .any(|(kind, rejected)| {
                    *kind == request
                        && rejected
                            .as_ref()
                            .is_none_or(|token| token.expose() == access.expose())
                })
            {
                return Err(ColabError::Http(401));
            }
            Ok(())
        }
    }

    #[async_trait]
    impl RuntimeApi for MockApi {
        async fn subscription(&self, _: &Secret) -> Result<Tier> {
            Ok(self.tier)
        }
        async fn specs(&self, _: &Secret) -> Result<Vec<Spec>> {
            Ok(self.specs.clone())
        }
        async fn create(&self, _: &Secret, attempt: &Attempt, spec: &Spec) -> Result<Operation> {
            self.calls
                .lock()
                .unwrap()
                .push(Call::Create(attempt.clone(), spec.clone()));
            let reply = self
                .replies
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected create");
            let name = Some(OperationName::parse("operations/fixture").unwrap());
            let result = match reply {
                Reply::Allocated | Reply::WrongGpu => {
                    let spec = if matches!(reply, Reply::WrongGpu) {
                        serde_json::from_value(serde_json::json!({
                            "variant": "VARIANT_GPU", "accelerator": "T4", "shape": "SHAPE_STANDARD"
                        }))
                        .unwrap()
                    } else {
                        spec.clone()
                    };
                    let runtime = Runtime {
                        name: attempt.name(),
                        spec: Some(spec),
                        connection: Some(ConnectionInfo {
                            url: reqwest::Url::parse("https://fixture.colab.dev/runner").unwrap(),
                            token: secret("sensitive-fixture-proxy"),
                            expires_at: Utc::now() + chrono::Duration::hours(1),
                        }),
                    };
                    self.runtimes
                        .lock()
                        .unwrap()
                        .insert(attempt.name(), runtime.clone());
                    OperationResult::Allocated(runtime)
                }
                Reply::NoRuntimes => OperationResult::Failed(RpcStatus {
                    code: 9,
                    no_runtimes: true,
                }),
                Reply::Rpc(code) => OperationResult::Failed(RpcStatus {
                    code,
                    no_runtimes: false,
                }),
                Reply::Http(status) => return Err(ColabError::Http(status)),
                Reply::Transport => return Err(ColabError::Transport),
            };
            Ok(Operation { name, result })
        }
        async fn operation(&self, access: &Secret, _: &OperationName) -> Result<Operation> {
            self.calls.lock().unwrap().push(Call::Poll);
            self.check_access(Request::Operation, access)?;
            self.poll_reply
                .lock()
                .unwrap()
                .take()
                .ok_or(ColabError::Http(404))
        }
        async fn runtime(&self, access: &Secret, attempt: &Attempt) -> Result<Option<Runtime>> {
            self.calls.lock().unwrap().push(Call::Get(attempt.clone()));
            self.check_access(Request::Runtime, access)?;
            Ok(self.runtimes.lock().unwrap().get(&attempt.name()).cloned())
        }
        async fn delete(&self, access: &Secret, attempt: &Attempt) -> Result<()> {
            self.calls.lock().unwrap().push(Call::Delete(
                attempt.clone(),
                access.expose().starts_with("access-old-"),
            ));
            self.check_access(Request::Delete, access)?;
            if self.refuse_delete.load(Ordering::Relaxed) {
                return Err(ColabError::Http(503));
            }
            self.runtimes.lock().unwrap().remove(&attempt.name());
            Ok(())
        }
    }

    fn fixture(
        tier: Tier,
        replies: impl IntoIterator<Item = Reply>,
    ) -> (Arc<Core>, Arc<MockApi>, Account, Account) {
        fixture_with_specs(
            tier,
            colab_api::GPU_ORDER.into_iter().map(|gpu| Spec::for_gpu(gpu, false)).collect(),
            replies,
        )
    }

    fn fixture_with_specs(
        tier: Tier,
        specs: Vec<Spec>,
        replies: impl IntoIterator<Item = Reply>,
    ) -> (Arc<Core>, Arc<MockApi>, Account, Account) {
        let api = Arc::new(MockApi {
            tier,
            specs,
            replies: Mutex::new(replies.into_iter().collect()),
            runtimes: Mutex::default(),
            calls: Mutex::default(),
            refuse_delete: AtomicBool::new(false),
            poll_reply: Mutex::default(),
            rejected_access: Mutex::default(),
            tokens: Arc::new(LocalTokens::default()),
        });
        let vault = Arc::new(Vault::default());
        let old = account();
        let new = account();
        vault.write(&old, &secret("old")).unwrap();
        vault.write(&new, &secret("new")).unwrap();
        let mut core = Core::new(Arc::new(Auth::new(api.tokens.clone(), vault)), api.clone());
        core.retry = Retry {
            window: Duration::from_secs(3),
            poll: Duration::ZERO,
            delay: Duration::ZERO,
            retries: 2,
        };
        (Arc::new(core), api, old, new)
    }

    fn fixture_oauth_config() -> Option<OAuthConfig> {
        Some(("fixture.apps.googleusercontent.com".into(), "fixture-secret".into(), None))
    }

    #[test]
    fn colab_cohort_stays_closed_until_online_admission_and_config() {
        use crate::cloud::{config::CloudConfig, CloudClient};
        let dir = tempfile::tempdir().unwrap();
        let cache_path = dir.path().join("entitlement.json");
        let cloud = CloudClient::new(CloudConfig::default()).unwrap();
        let auth = AuthClient::with_test_session(cloud.clone());
        let owner = account();
        auth.set_test_user(owner.as_str());
        let now = Utc::now();
        let mut cache = EntitlementService::new(cloud.clone(), cache_path.clone()).current(now);
        cache.user_id = owner.as_str().to_owned();
        cache.is_test_account = true;
        cache.refresh_after = now + chrono::Duration::hours(1);
        fs::write(&cache_path, serde_json::to_vec(&cache).unwrap()).unwrap();
        let entitlement = EntitlementService::new(cloud, cache_path);
        assert!(entitlement.current(now).is_test_account);

        let state = ColabState::default();
        let shared = state.clone();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.receipt_path = Some(dir.path().join("colab-runtime-owner.json"));
            inner.oauth_config = fixture_oauth_config;
        }
        state.reconcile_cohort(None, false);
        state.reconcile_cohort(Some(&owner), false);
        assert!(!shared.status(Some(&owner)).enabled);
        assert!(shared.lifecycle().is_none());
        state.sync_cohort(&auth, &entitlement);
        assert!(!shared.status(Some(&owner)).enabled);
        assert!(shared.lifecycle().is_none());

        state.inner.lock().unwrap().oauth_config = || None;
        state.reconcile_cohort(Some(&owner), true);
        assert!(!shared.status(Some(&owner)).enabled);
        assert!(shared.lifecycle().is_none());

        state.inner.lock().unwrap().oauth_config = fixture_oauth_config;
        state.reconcile_cohort(Some(&owner), true);
        assert!(shared.status(Some(&owner)).enabled);
        let core = shared.core_for(&owner).unwrap();
        state.reconcile_cohort(Some(&owner), false);
        assert!(!shared.status(Some(&owner)).enabled);
        assert!(Arc::ptr_eq(&core, &shared.release_core().unwrap()));
        state.reconcile_cohort(Some(&owner), true);
        assert!(Arc::ptr_eq(&core, &shared.core_for(&owner).unwrap()));
    }

    #[tokio::test]
    async fn colab_t4_owner_receipt_survives_restart_and_closed_state_releases_only_original() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("colab-runtime-owner.json");
        let (mut core, api, owner, other) = fixture(Tier::Pro, [Reply::Allocated]);
        Arc::get_mut(&mut core).unwrap().receipt = Some(ReceiptStore(path.clone()));
        core.create(&owner, GpuSelection::Priority { gpus: vec![Gpu::T4] }, || true).await.unwrap();
        let value: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let fields = value.as_object().unwrap().keys().map(String::as_str).collect::<Vec<_>>();
        assert_eq!(fields, ["owner", "request_id", "runtime_id", "spec"]);
        assert_eq!(value["owner"], owner.as_str());
        assert_eq!(value["spec"]["accelerator"], "T4");
        let id = value["runtime_id"].as_str().unwrap().to_owned();

        let mut restored = Core::new(core.auth.clone(), api.clone());
        let store = ReceiptStore(path.clone());
        let (receipt, owned) = store.load().unwrap().unwrap();
        assert!(owned);
        assert_eq!(receipt.spec, Spec::for_gpu(Gpu::T4, false));
        restored.restore_receipt(receipt, owned).unwrap();
        restored.receipt = Some(store);
        let state = ColabState::default();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.lifecycle = Some(Arc::new(restored));
            inner.oauth_config = fixture_oauth_config;
        }
        let calls = api.calls.lock().unwrap().len();
        state.reconcile_cohort(Some(&owner), true);
        assert!(state.status(Some(&owner)).enabled);
        let original = state.core_for(&owner).unwrap();
        state.clone().reconcile_cohort(Some(&other), false);
        assert!(!state.status(Some(&other)).enabled);
        assert!(state.status(Some(&other)).managed);
        assert_eq!(state.new_task(other.as_str()).err(), Some(ColabError::Disabled));
        assert!(!state.status(Some(&owner)).enabled);
        assert!(state.status(Some(&owner)).managed);
        assert_eq!(state.new_task(owner.as_str()).err(), Some(ColabError::Disabled));
        let cleanup = state.release_core().unwrap();
        assert!(Arc::ptr_eq(&original, &cleanup));
        assert_eq!(cleanup.release_for_current(&other, false, || true).await.err(), Some(ColabError::AccountChanged));
        assert_eq!(api.calls.lock().unwrap().len(), calls);
        cleanup.release_for_current(&owner, false, || true).await.unwrap();
        assert!(!path.exists());
        assert!(!state.status(Some(&owner)).managed);
        assert!(matches!(state.original_task(owner.as_str(), Some(&id)).await.unwrap(), TaskAccess::Released));
        assert_eq!(create_ids(&api).len(), 1);
    }

    #[tokio::test]
    async fn colab_restart_releases_with_original_account_and_retains_unconfirmed_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("colab-runtime-owner.json");
        let (mut core, api, owner, _) = fixture(Tier::Pro, [Reply::Allocated]);
        Arc::get_mut(&mut core).unwrap().receipt = Some(ReceiptStore(path.clone()));
        core.prepare_restart(Duration::ZERO).await.unwrap();
        core.create(&owner, GpuSelection::Auto, || true).await.unwrap();
        api.refuse_delete.store(true, Ordering::Relaxed);
        assert_eq!(core.prepare_restart(Duration::from_secs(2)).await, Err(ColabError::ReleaseUnconfirmed));
        assert!(path.is_file());
        api.refuse_delete.store(false, Ordering::Relaxed);
        core.prepare_restart(Duration::from_secs(2)).await.unwrap();
        assert!(!path.exists());
        let calls = api.calls.lock().unwrap();
        assert!(calls.iter().filter(|call| matches!(call, Call::Delete(_, true))).count() >= 2);
        assert!(matches!(calls.last(), Some(Call::Get(_))));
    }

    #[tokio::test]
    async fn colab_recovery_confirms_absence_of_the_frozen_instance() {
        let (core, api, owner, _) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&owner, GpuSelection::Auto, || true).await.unwrap();
        let id = create_ids(&api).pop().unwrap();
        core.session.lock().unwrap().status.phase = Phase::Ready;
        assert!(matches!(core.original_task(&owner, &Attempt::new().runtime_id).await.unwrap(), TaskAccess::Released));
        assert!(core.status(Some(&owner)).managed);
        api.runtimes.lock().unwrap().remove(&id.name());
        assert!(matches!(core.original_task(&owner, &id.runtime_id).await.unwrap(), TaskAccess::Released));
        assert!(!core.status(Some(&owner)).managed);
        assert!(matches!(api.calls.lock().unwrap().last(), Some(Call::Get(attempt)) if attempt == &id));
    }

    #[tokio::test]
    async fn colab_http_client_validates_loopback_and_sends_bridge_auth_without_following_redirects() {
        use axum::{http::{HeaderMap, StatusCode}, response::Redirect, routing::get, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let access = BridgeAccess {
            endpoint: base.clone(), auth: "fixture-bridge-auth".parse().unwrap(), attempt: Attempt::new(),
        };
        assert_eq!(TRANSFER_TIMEOUT, Duration::from_secs(300));
        assert!(bridge_client(&BridgeAccess { endpoint: "http://192.0.2.1".into(), ..access.clone() }).is_err());
        let router = Router::new().route("/view", get(|headers: HeaderMap| async move {
            assert_eq!(headers[AUTH_HEADER], "fixture-bridge-auth");
            Redirect::temporary("/do-not-follow")
        }));
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        assert_eq!(bridge_client(&access).unwrap().get(format!("{base}/view")).send().await.unwrap().status(), StatusCode::TEMPORARY_REDIRECT);
        server.abort();
    }

    fn create_ids(api: &MockApi) -> Vec<Attempt> {
        api.calls
            .lock()
            .unwrap()
            .iter()
            .filter_map(|call| {
                if let Call::Create(id, _) = call {
                    Some(id.clone())
                } else {
                    None
                }
            })
            .collect()
    }

    #[test]
    fn colab_default_native_state_has_no_network_client_to_invoke() {
        assert_eq!(
            ColabState::default().core().err(),
            Some(ColabError::Disabled)
        );
        let json = serde_json::to_string(&ColabStatus::new(false)).unwrap();
        assert!(json.contains("\"enabled\":false"));
        assert!(!json.contains("token"));
    }

    fn attach_mock_bootstrap(
        core: &Core,
        attempt: &Attempt,
        scope: GuestScope,
        drained: Arc<tokio::sync::Notify>,
        cancel_seen: Arc<tokio::sync::Notify>,
    ) {
        let plan = Plan::new(
            Mode::Frames,
            colab_bootstrap::ModelSources::approved(Vec::new()).unwrap(),
        )
        .unwrap();
        let (progress, _) = watch::channel(plan.initial());
        let worker_progress = progress.clone();
        let (cancel, mut stopped) = watch::channel(false);
        let task = tokio::spawn(async move {
            wait_stopped(&mut stopped).await;
            cancel_seen.notify_one();
            drained.notified().await;
            worker_progress.send_modify(|value| {
                value.phase = colab_bootstrap::Phase::Cancelled;
                value.code = Some(BootstrapCode::BootstrapCancelled);
            });
        });
        let mut session = core.session.lock().unwrap();
        assert_eq!(&session.tracked.as_ref().unwrap().attempt, attempt);
        session.bootstrap = Some(BootstrapJob {
            scope,
            cancel,
            progress,
            task,
        });
    }

    #[tokio::test]
    async fn colab_environment_failure_keeps_the_diagnostic_and_error_contract() {
        let (core, _, owner, other) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&owner, GpuSelection::Pinned { gpu: Gpu::L4 }, || true)
            .await
            .unwrap();
        let (attempt, _, _) = core.connection_snapshot(&owner).unwrap();
        let scope = GuestScope::new(attempt.clone());
        let drained = Arc::new(tokio::sync::Notify::new());
        drained.notify_one();
        attach_mock_bootstrap(
            &core, &attempt, scope.clone(), drained, Arc::new(tokio::sync::Notify::new()),
        );
        let progress = core.session.lock().unwrap().bootstrap.as_ref().unwrap().progress.clone();
        core.finish_environment_failure(&scope, &progress, EnvironmentFailure::CANCELLED);
        let status = core.status(Some(&owner));
        assert_eq!(status.phase, Phase::Bootstrapping);
        assert_eq!(status.error, None);
        assert_eq!(status.diagnostic, None);
        assert_eq!(progress.borrow().phase, colab_bootstrap::Phase::Cancelled);

        for (failure, diagnostic, error) in [
            (
                EnvironmentFailure::Bootstrap(BootstrapError::Guest(BootstrapCode::InsufficientGuestDisk)),
                "bootstrap:insufficient_guest_disk",
                ColabError::InvalidResponse,
            ),
            (
                EnvironmentFailure::Bootstrap(BootstrapError::Guest(BootstrapCode::ComfyStartFailed)),
                "bootstrap:comfy_start_failed",
                ColabError::InvalidResponse,
            ),
            (
                EnvironmentFailure::Bootstrap(BootstrapError::Guest(BootstrapCode::InsufficientGuestVram)),
                "bootstrap:insufficient_guest_vram",
                ColabError::AllocationMismatch,
            ),
            (
                EnvironmentFailure::ConnectBridge(BridgeError::SshHandshake),
                "connect_bridge:ssh_handshake",
                ColabError::InvalidResponse,
            ),
            (
                EnvironmentFailure::ConnectBridge(BridgeError::UpgradeStatus(403)),
                "connect_bridge:upgrade_status_403",
                ColabError::InvalidResponse,
            ),
            (
                EnvironmentFailure::CLEANUP_UNCONFIRMED,
                "cleanup:cleanup_unconfirmed",
                ColabError::InvalidResponse,
            ),
        ] {
            core.session.lock().unwrap().status.phase = Phase::Bootstrapping;
            core.finish_environment_failure(&scope, &progress, failure);
            let status = core.status(Some(&owner));
            assert_eq!(status.phase, Phase::Failed);
            assert!(status.managed);
            assert_eq!(status.resolved_gpu, Some(Gpu::L4));
            assert_eq!(status.error, Some(error));
            assert_eq!(status.diagnostic.as_deref(), Some(diagnostic));
            assert_eq!(core.status(Some(&other)).diagnostic, None);
        }

        core.release_for_current(&owner, false, || true).await.unwrap();
        let status = core.status(Some(&owner));
        assert_eq!(status.phase, Phase::Idle);
        assert!(!status.managed);
        assert_eq!(status.diagnostic, None);
    }

    #[tokio::test]
    async fn colab_create_and_ready_clear_existing_diagnostic() {
        let (core, _, owner, _) = fixture(Tier::Pro, [Reply::Allocated]);
        core.switch_locked(Some(&owner)).await.unwrap();
        let set_diagnostic = || {
            core.session.lock().unwrap().status.diagnostic = Some("bootstrap:comfy_start_failed".into());
        };
        set_diagnostic();
        let status = core.create(&owner, GpuSelection::Pinned { gpu: Gpu::L4 }, || true).await.unwrap();
        assert_eq!(status.phase, Phase::Bootstrapping);
        assert_eq!(status.diagnostic, None);

        set_diagnostic();
        core.mark_ready(&owner, Some(Gpu::L4), colab_bootstrap::min_vram_mib(Gpu::L4)).await.unwrap();
        let status = core.status(Some(&owner));
        assert_eq!(status.phase, Phase::Ready);
        assert_eq!(status.diagnostic, None);
    }

    #[tokio::test]
    async fn colab_probe_failures_serialize_only_safe_diagnostics() {
        use axum::{http::{HeaderMap, StatusCode}, routing::get, Router};

        const UPSTREAM_BODY: &str = "fixture-private-upstream-body";
        const BRIDGE_AUTH: &str = "fixture-private-bridge-auth";
        let (core, _, owner, _) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&owner, GpuSelection::Auto, || true).await.unwrap();
        let (attempt, _, connection) = core.connection_snapshot(&owner).unwrap();
        let scope = GuestScope::new(attempt.clone());
        let drained = Arc::new(tokio::sync::Notify::new());
        drained.notify_one();
        attach_mock_bootstrap(
            &core, &attempt, scope.clone(), drained, Arc::new(tokio::sync::Notify::new()),
        );
        let progress = core.session.lock().unwrap().bootstrap.as_ref().unwrap().progress.clone();
        for (http_status, version, diagnostic) in [
            (StatusCode::BAD_GATEWAY, None, "probe_comfy:system_stats"),
            (StatusCode::OK, None, "probe_comfy:system_stats"),
            (StatusCode::OK, Some("0.0.1"), "probe_comfy:version_mismatch"),
            (StatusCode::OK, Some(colab_bootstrap::COMFY_VERSION), "probe_comfy:mode_check"),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let access = BridgeAccess {
                endpoint: format!("http://{}", listener.local_addr().unwrap()),
                auth: BRIDGE_AUTH.parse().unwrap(),
                attempt: attempt.clone(),
            };
            let router = Router::new()
                .route("/system_stats", get(move |headers: HeaderMap| async move {
                    assert_eq!(headers[AUTH_HEADER], BRIDGE_AUTH);
                    let body = version.map_or_else(|| UPSTREAM_BODY.to_owned(), |version| {
                        serde_json::json!({ "system": { "comfyui_version": version }, "detail": UPSTREAM_BODY }).to_string()
                    });
                    (http_status, body)
                }))
                .route("/object_info", get(|| async { (StatusCode::BAD_GATEWAY, UPSTREAM_BODY) }));
            let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

            let failure = probe_comfy(&access, Mode::Frames).await.unwrap_err();
            server.abort();
            core.session.lock().unwrap().status.phase = Phase::Bootstrapping;
            core.finish_environment_failure(&scope, &progress, EnvironmentFailure::ProbeComfy(failure));
            let status = core.status(Some(&owner));
            assert_eq!(status.phase, Phase::Failed);
            assert_eq!(status.error, Some(ColabError::InvalidResponse));
            let json = serde_json::to_value(status).unwrap();
            assert_eq!(json["diagnostic"], diagnostic);
            let serialized = json.to_string();
            for private in [connection.url.as_str(), connection.token.expose(), &access.endpoint, BRIDGE_AUTH, UPSTREAM_BODY] {
                assert!(!serialized.contains(private));
            }
        }
        core.release_for_current(&owner, false, || true).await.unwrap();
    }

    #[tokio::test]
    async fn colab_stopping_closes_bridge_and_drains_bootstrap_before_original_delete() {
        let (core, api, owner, foreign) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&owner, GpuSelection::Auto, || true)
            .await
            .unwrap();
        let (attempt, _, _) = core.connection_snapshot(&owner).unwrap();
        let drained = Arc::new(tokio::sync::Notify::new());
        let cancelled = Arc::new(tokio::sync::Notify::new());
        attach_mock_bootstrap(
            &core,
            &attempt,
            GuestScope::new(attempt.clone()),
            drained.clone(),
            cancelled.clone(),
        );
        let bridge = super::super::colab_bridge::test_bridge(attempt.clone()).await;
        let access = bridge.access();
        {
            let mut session = core.session.lock().unwrap();
            session.bridge = Some(bridge);
            session.status.phase = Phase::Ready;
        }
        assert!(core.ready_bridge(&owner, &attempt).is_ok());
        assert!(matches!(
            core.ready_bridge(&foreign, &attempt),
            Err(ColabError::AccountChanged)
        ));
        assert!(matches!(
            core.ready_bridge(&owner, &Attempt::new()),
            Err(ColabError::OwnershipUnconfirmed)
        ));
        let releasing = core.clone();
        let releasing_owner = owner.clone();
        let task = tokio::spawn(async move {
            releasing
                .release_for_current(&releasing_owner, false, || true)
                .await
        });
        tokio::time::timeout(Duration::from_secs(4), cancelled.notified())
            .await
            .unwrap();
        assert_eq!(core.status(Some(&owner)).phase, Phase::Stopping);
        let socket = access.endpoint.strip_prefix("http://").unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            while tokio::net::TcpStream::connect(socket).await.is_ok() {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert!(!api
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| matches!(call, Call::Delete(..))));
        drained.notify_one();
        assert_eq!(task.await.unwrap().unwrap().phase, Phase::Idle);
        let calls = api.calls.lock().unwrap();
        assert!(
            matches!(&calls[calls.len()-2..], [Call::Delete(id, _), Call::Get(readback)] if id == &attempt && readback == &attempt)
        );
    }

    #[tokio::test]
    async fn colab_bootstrap_cancel_retains_runtime_or_reports_confirmed_owner_release() {
        let (core, api, owner, _) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&owner, GpuSelection::Auto, || true)
            .await
            .unwrap();
        let (attempt, _, _) = core.connection_snapshot(&owner).unwrap();
        for release in [false, true] {
            let drained = Arc::new(tokio::sync::Notify::new());
            drained.notify_one();
            attach_mock_bootstrap(
                &core,
                &attempt,
                GuestScope::new(attempt.clone()),
                drained,
                Arc::new(tokio::sync::Notify::new()),
            );
            let status = core
                .cancel_environment(&owner, &attempt, release)
                .await
                .unwrap();
            assert_eq!(status.phase, colab_bootstrap::Phase::Cancelled);
            assert_eq!(status.release, release.then_some(Release::Confirmed));
            assert_eq!(
                api.runtimes.lock().unwrap().contains_key(&attempt.name()),
                !release
            );
        }
    }

    #[tokio::test]
    async fn colab_free_only_starts_explicit_t4_when_eligible() {
        let selection = GpuSelection::Priority { gpus: vec![Gpu::T4] };
        let (core, api, owner, _) = fixture_with_specs(Tier::Free, vec![Spec::for_gpu(Gpu::L4, false)], []);
        assert!(matches!(
            core.create(&owner, selection.clone(), || true).await,
            Err(ColabError::FreeTier)
        ));
        assert!(core.status(Some(&owner)).eligible_gpus.is_empty());
        assert!(create_ids(&api).is_empty());

        let (core, api, owner, _) = fixture(Tier::Free, [Reply::Allocated]);
        assert_eq!(core.create(&owner, GpuSelection::Auto, || true).await.unwrap_err(), ColabError::NoEligibleGpu);
        assert_eq!(core.status(Some(&owner)).eligible_gpus, [Gpu::T4]);
        assert!(create_ids(&api).is_empty());
        let view = core.create(&owner, selection, || true).await.unwrap();
        assert_eq!(view.resolved_gpu, Some(Gpu::T4));
        core.mark_ready(&owner, Some(Gpu::T4), 14_848).await.unwrap();
        assert_eq!(core.status(Some(&owner)).phase, Phase::Ready);
    }

    #[tokio::test]
    async fn colab_auto_exhausts_high_vram_cards_without_trying_eligible_t4() {
        let (core, api, owner, _) = fixture(Tier::ProPlus, [Reply::NoRuntimes; 3]);
        assert!(matches!(
            core.create(&owner, GpuSelection::Auto, || true).await,
            Err(ColabError::NoRuntimes)
        ));
        assert_eq!(core.status(Some(&owner)).eligible_gpus, colab_api::GPU_ORDER);
        assert_eq!(created_gpus(&api), colab_api::HIGH_VRAM_ORDER);
    }

    fn created_gpus(api: &MockApi) -> Vec<Gpu> {
        api
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter_map(|call| {
                if let Call::Create(_, spec) = call {
                    colab_api::GPU_ORDER
                        .into_iter()
                        .find(|gpu| spec.matches_gpu(*gpu))
                } else {
                    None
                }
            })
            .collect()
    }

    #[tokio::test]
    async fn colab_priority_attempts_only_selected_gpus_in_order() {
        let gpus = vec![Gpu::L4, Gpu::T4, Gpu::A100];
        let selection = GpuSelection::Priority { gpus: gpus.clone() };
        let (core, api, owner, _) = fixture(Tier::ProPlus, [Reply::NoRuntimes, Reply::Allocated]);
        let view = core.create(&owner, selection.clone(), || true).await.unwrap();
        assert_eq!(view.requested_mode, Some(selection.clone()));
        assert_eq!(view.resolved_gpu, Some(Gpu::T4));
        assert_eq!(view.fallback_from, Some(Gpu::L4));
        assert_eq!(created_gpus(&api), [Gpu::L4, Gpu::T4]);

        let (core, api, owner, _) = fixture(Tier::ProPlus, [Reply::NoRuntimes; 3]);
        assert_eq!(core.create(&owner, selection.clone(), || true).await.unwrap_err(), ColabError::NoRuntimes);
        assert_eq!(created_gpus(&api), gpus);

        let (core, api, owner, _) = fixture(Tier::ProPlus, [Reply::Rpc(9)]);
        assert_eq!(core.create(&owner, selection, || true).await.unwrap_err(), ColabError::Rpc(9));
        assert_eq!(created_gpus(&api), [Gpu::L4]);
    }

    #[tokio::test]
    async fn colab_rejects_empty_or_duplicate_priority_before_provisioning() {
        let (core, api, owner, _) = fixture(Tier::ProPlus, []);
        for gpus in [vec![], vec![Gpu::T4, Gpu::T4]] {
            assert_eq!(
                core.create(&owner, GpuSelection::Priority { gpus }, || true).await.unwrap_err(),
                ColabError::Configuration
            );
            assert!(core.status(Some(&owner)).requested_mode.is_none());
        }
        assert!(api.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn colab_gpu_selection_preserves_existing_wire_formats() {
        for (selection, value) in [
            (GpuSelection::Auto, serde_json::json!({"mode": "auto"})),
            (GpuSelection::Pinned { gpu: Gpu::A100 }, serde_json::json!({"mode": "pinned", "gpu": "A100"})),
            (GpuSelection::Priority { gpus: vec![Gpu::L4, Gpu::T4] }, serde_json::json!({"mode": "priority", "gpus": ["L4", "T4"]})),
        ] {
            assert_eq!(serde_json::to_value(&selection).unwrap(), value);
            assert_eq!(serde_json::from_value::<GpuSelection>(value).unwrap(), selection);
        }
    }

    #[tokio::test]
    async fn colab_auto_falls_back_after_verified_absence_and_keeps_secret_native() {
        let (core, api, owner, _) = fixture(Tier::Pro, [Reply::NoRuntimes, Reply::Allocated]);
        let view = core
            .create(&owner, GpuSelection::Auto, || true)
            .await
            .unwrap();
        assert_eq!(view.resolved_gpu, Some(Gpu::L4));
        assert_eq!(view.fallback_from, Some(Gpu::A100));
        assert_eq!(view.phase, Phase::Bootstrapping);
        assert!(!serde_json::to_string(&view)
            .unwrap()
            .contains("sensitive-fixture-proxy"));
        let calls = api.calls.lock().unwrap();
        let [Call::Get(first), Call::Create(first_create, _), Call::Get(readback), Call::Get(second), Call::Create(second_create, _)] =
            calls.as_slice()
        else {
            panic!("unexpected call order");
        };
        assert_eq!(first, first_create);
        assert_eq!(first, readback);
        assert_ne!(first, second);
        assert_eq!(second, second_create);
    }

    #[tokio::test]
    async fn colab_pinned_and_generic_errors_never_degrade_wrong_gpu_is_released() {
        for (reply, expected) in [
            (Reply::NoRuntimes, ColabError::NoRuntimes),
            (Reply::Rpc(9), ColabError::Rpc(9)),
            (Reply::Http(403), ColabError::Http(403)),
            (Reply::WrongGpu, ColabError::AllocationMismatch),
        ] {
            let (core, api, owner, _) = fixture(Tier::Pro, [reply]);
            let mode = if matches!(reply, Reply::NoRuntimes) {
                GpuSelection::Pinned { gpu: Gpu::A100 }
            } else {
                GpuSelection::Auto
            };
            assert_eq!(
                core.create(&owner, mode, || true).await.unwrap_err(),
                expected
            );
            assert_eq!(create_ids(&api).len(), 1);
            assert!(api.runtimes.lock().unwrap().is_empty());
            if matches!(reply, Reply::WrongGpu) {
                let calls = api.calls.lock().unwrap();
                assert!(
                    matches!(&calls[calls.len()-2..], [Call::Delete(id, true), Call::Get(check)] if id == check)
                );
            }
        }
    }

    #[tokio::test]
    async fn colab_same_id_retry_and_bounded_resource_rejection() {
        let (core, api, owner, _) = fixture(
            Tier::Pro,
            [Reply::Rpc(4), Reply::Transport, Reply::Allocated],
        );
        core.create(&owner, GpuSelection::Pinned { gpu: Gpu::A100 }, || true)
            .await
            .unwrap();
        let attempts = create_ids(&api);
        assert_eq!(
            attempts,
            [
                attempts[0].clone(),
                attempts[0].clone(),
                attempts[0].clone()
            ]
        );
        let (core, api, owner, _) = fixture(Tier::Pro, [Reply::Rpc(8); 3]);
        assert_eq!(
            core.create(&owner, GpuSelection::Auto, || true)
                .await
                .unwrap_err(),
            ColabError::ResourceExhausted
        );
        let attempts = create_ids(&api);
        assert_eq!(attempts.len(), 3);
        assert!(attempts.windows(2).all(|ids| ids[0] != ids[1]));
        assert!(api.calls.lock().unwrap().iter().all(|call| match call {
            Call::Create(_, spec) => spec.matches_gpu(Gpu::A100),
            _ => true,
        }));
    }

    #[tokio::test]
    async fn colab_unknown_replay_cannot_reuse_old_lro_to_assume_absence() {
        let (core, api, owner, _) = fixture(
            Tier::Pro,
            [Reply::Rpc(4), Reply::Transport, Reply::Transport],
        );
        assert_eq!(
            core.create(&owner, GpuSelection::Auto, || true)
                .await
                .unwrap_err(),
            ColabError::ReleaseUnconfirmed
        );
        let (attempt, spec) = core.unresolved_attempt(&owner).unwrap();
        assert!(spec.matches_gpu(Gpu::A100));
        assert!(create_ids(&api).iter().all(|id| *id == attempt));
        assert!(!api
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| matches!(call, Call::Poll | Call::Delete(..))));
    }

    #[tokio::test]
    async fn colab_release_refreshes_rejected_access_at_each_request() {
        for request in [Request::Operation, Request::Runtime, Request::Delete] {
            let (core, api, owner, _) = fixture(Tier::Pro, [Reply::Allocated]);
            core.create(&owner, GpuSelection::Auto, || true)
                .await
                .unwrap();
            let attempt = create_ids(&api).pop().unwrap();
            if request == Request::Operation {
                let runtime = api.runtimes.lock().unwrap()[&attempt.name()].clone();
                let mut session = core.session.lock().unwrap();
                let tracked = session.tracked.as_mut().unwrap();
                tracked.owned = false;
                tracked.connection = None;
                *api.poll_reply.lock().unwrap() = Some(Operation {
                    name: tracked.operation.clone(),
                    result: OperationResult::Allocated(runtime),
                });
            }
            let stale = core.auth.access(&owner).await.unwrap();
            api.rejected_access
                .lock()
                .unwrap()
                .push((request, Some(stale)));
            assert_eq!(api.tokens.refresh_count(), 1);
            api.calls.lock().unwrap().clear();

            let status = core
                .release_for_current(&owner, false, || true)
                .await
                .unwrap();

            assert_eq!(api.tokens.refresh_count(), 2);
            assert_eq!(status.phase, Phase::Idle);
            assert!(core.session.lock().unwrap().tracked.is_none());
            assert!(!api.runtimes.lock().unwrap().contains_key(&attempt.name()));
            let delete = Call::Delete(attempt.clone(), true);
            let get = Call::Get(attempt);
            let expected = match request {
                Request::Operation => vec![Call::Poll, Call::Poll, delete, get],
                Request::Runtime => vec![delete, get.clone(), get],
                Request::Delete => vec![delete.clone(), delete, get],
            };
            assert_eq!(*api.calls.lock().unwrap(), expected);
        }
    }

    #[tokio::test]
    async fn colab_release_shares_one_refresh_across_delete_and_readback() {
        let (core, api, owner, _) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&owner, GpuSelection::Auto, || true)
            .await
            .unwrap();
        let attempt = create_ids(&api).pop().unwrap();
        let stale = core.auth.access(&owner).await.unwrap();
        api.rejected_access
            .lock()
            .unwrap()
            .extend([(Request::Delete, Some(stale)), (Request::Runtime, None)]);
        api.calls.lock().unwrap().clear();

        assert_eq!(
            core.release_for_current(&owner, false, || true)
                .await
                .unwrap_err(),
            ColabError::ReleaseUnconfirmed
        );
        assert_eq!(
            *api.calls.lock().unwrap(),
            [
                Call::Delete(attempt.clone(), true),
                Call::Delete(attempt.clone(), true),
                Call::Get(attempt),
            ]
        );
        assert_eq!(api.tokens.refresh_count(), 2);
        assert!(api.runtimes.lock().unwrap().is_empty());
        assert!(core.session.lock().unwrap().tracked.as_ref().unwrap().owned);
    }

    #[tokio::test]
    async fn colab_release_recovers_unknown_create_with_matching_runtime() {
        let (core, api, owner, _) = fixture(Tier::Pro, [Reply::Transport; 3]);
        assert_eq!(
            core.create(&owner, GpuSelection::Auto, || true)
                .await
                .unwrap_err(),
            ColabError::ReleaseUnconfirmed
        );
        let (attempt, spec) = core.unresolved_attempt(&owner).unwrap();
        api.runtimes.lock().unwrap().insert(
            attempt.name(),
            Runtime {
                name: attempt.name(),
                spec: Some(spec),
                connection: None,
            },
        );
        api.calls.lock().unwrap().clear();

        let status = core
            .release_for_current(&owner, false, || true)
            .await
            .unwrap();

        assert_eq!(status.phase, Phase::Idle);
        assert!(core.session.lock().unwrap().tracked.is_none());
        assert!(api.runtimes.lock().unwrap().is_empty());
        assert_eq!(
            *api.calls.lock().unwrap(),
            [
                Call::Get(attempt.clone()),
                Call::Delete(attempt.clone(), true),
                Call::Get(attempt),
            ]
        );
    }

    #[tokio::test]
    async fn colab_release_refuses_unknown_create_for_absent_or_mismatched_runtime() {
        let (core, api, owner, _) = fixture(Tier::Pro, [Reply::Transport; 3]);
        assert_eq!(
            core.create(&owner, GpuSelection::Auto, || true)
                .await
                .unwrap_err(),
            ColabError::ReleaseUnconfirmed
        );
        let (attempt, spec) = core.unresolved_attempt(&owner).unwrap();
        let runtimes = [
            None,
            Some(Runtime {
                name: attempt.name(),
                spec: Some(Spec::for_gpu(Gpu::L4, false)),
                connection: None,
            }),
            Some(Runtime {
                name: Attempt::new().name(),
                spec: Some(spec.clone()),
                connection: None,
            }),
        ];
        for runtime in runtimes {
            if let Some(runtime) = runtime {
                api.runtimes.lock().unwrap().insert(attempt.name(), runtime);
            }
            api.calls.lock().unwrap().clear();
            assert_eq!(
                core.release_tracked(&owner, &attempt, &spec, false, None)
                    .await
                    .unwrap_err(),
                ColabError::OwnershipUnconfirmed
            );
            assert_eq!(
                core.unresolved_attempt(&owner).unwrap(),
                (attempt.clone(), spec.clone())
            );
            assert_eq!(
                core.connection_snapshot(&owner).unwrap_err(),
                ColabError::OwnershipUnconfirmed
            );
            assert_eq!(*api.calls.lock().unwrap(), [Call::Get(attempt.clone())]);
        }
    }

    #[tokio::test]
    async fn colab_refresh_connection_retries_401_and_updates_owned_snapshot() {
        let (core, api, owner, other) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&owner, GpuSelection::Auto, || true)
            .await
            .unwrap();
        let (attempt, spec, original) = core.connection_snapshot(&owner).unwrap();
        let connection = ConnectionInfo {
            url: original.url.clone(),
            token: secret("fixture-renewed-proxy"),
            expires_at: original.expires_at + chrono::Duration::hours(1),
        };
        api.runtimes
            .lock()
            .unwrap()
            .get_mut(&attempt.name())
            .unwrap()
            .connection = Some(connection.clone());
        let stale = core.auth.access(&owner).await.unwrap();
        api.rejected_access
            .lock()
            .unwrap()
            .push((Request::Runtime, Some(stale)));
        api.calls.lock().unwrap().clear();
        assert_eq!(
            core.connection_snapshot(&other).unwrap_err(),
            ColabError::AccountChanged
        );
        assert_eq!(
            core.refresh_connection(&other).await.unwrap_err(),
            ColabError::AccountChanged
        );
        assert!(api.calls.lock().unwrap().is_empty());

        let refreshed = core.refresh_connection(&owner).await.unwrap();
        let (current_attempt, current_spec, cached) = core.connection_snapshot(&owner).unwrap();

        assert_eq!((current_attempt, current_spec), (attempt.clone(), spec));
        assert_eq!(api.tokens.refresh_count(), 2);
        assert_eq!(
            *api.calls.lock().unwrap(),
            [Call::Get(attempt.clone()), Call::Get(attempt)]
        );
        for info in [refreshed, cached] {
            assert_eq!(info.url, connection.url);
            assert_eq!(info.expires_at, connection.expires_at);
            assert!(info.token.expose() == connection.token.expose());
        }
    }

    #[tokio::test]
    async fn colab_refresh_connection_returns_second_401_without_another_refresh() {
        let (core, api, owner, _) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&owner, GpuSelection::Auto, || true)
            .await
            .unwrap();
        let (attempt, _, _) = core.connection_snapshot(&owner).unwrap();
        api.rejected_access
            .lock()
            .unwrap()
            .push((Request::Runtime, None));
        api.calls.lock().unwrap().clear();

        assert_eq!(
            core.refresh_connection(&owner).await.unwrap_err(),
            ColabError::Http(401)
        );
        assert_eq!(api.tokens.refresh_count(), 2);
        assert_eq!(
            *api.calls.lock().unwrap(),
            [Call::Get(attempt.clone()), Call::Get(attempt)]
        );
    }

    #[tokio::test]
    async fn colab_idle_guard_covers_bootstrap_and_cleanup_reads_original_id() {
        let (core, api, owner, _) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&owner, GpuSelection::Auto, || true)
            .await
            .unwrap();
        let active = core.begin_job(&owner).unwrap();
        core.session.lock().unwrap().touched = Instant::now() - Duration::from_secs(901);
        core.tick(Some(&owner)).await.unwrap();
        assert_eq!(core.status(Some(&owner)).phase, Phase::Bootstrapping);
        assert!(!api
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| matches!(call, Call::Delete(..))));
        drop(active);
        core.mark_ready(&owner, Some(Gpu::A100), 22 * 1024)
            .await
            .unwrap();
        core.session.lock().unwrap().touched = Instant::now() - Duration::from_secs(901);
        core.tick(Some(&owner)).await.unwrap();
        assert_eq!(core.status(Some(&owner)).phase, Phase::Idle);
        let calls = api.calls.lock().unwrap();
        assert!(
            matches!(&calls[calls.len()-2..], [Call::Delete(id, true), Call::Get(check)] if id == check)
        );
    }

    #[tokio::test]
    async fn colab_failed_switch_preserves_owner_and_retries_release_with_old_credentials() {
        let (core, api, old, new) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&old, GpuSelection::Auto, || true)
            .await
            .unwrap();
        api.refuse_delete.store(true, Ordering::Relaxed);
        assert_eq!(
            core.tick(Some(&new)).await,
            Err(ColabError::ReleaseUnconfirmed)
        );
        assert_eq!(core.session.lock().unwrap().owner.as_ref(), Some(&old));
        assert!(core.session.lock().unwrap().tracked.is_some());
        assert_eq!(
            core.release_for_current(&new, false, || true)
                .await
                .unwrap_err(),
            ColabError::AccountChanged
        );
        api.refuse_delete.store(false, Ordering::Relaxed);
        core.tick(Some(&new)).await.unwrap();
        assert_eq!(core.session.lock().unwrap().owner.as_ref(), Some(&new));
        assert!(api
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter_map(|call| match call {
                Call::Delete(_, old) => Some(old),
                _ => None,
            })
            .all(|old| *old));
    }

    #[tokio::test]
    async fn colab_exit_gate_blocks_new_actions_and_activity() {
        let (core, _, owner, _) = fixture(Tier::Pro, [Reply::Allocated]);
        core.create(&owner, GpuSelection::Auto, || true)
            .await
            .unwrap();
        core.session.lock().unwrap().exit_pending = true;
        assert!(matches!(core.begin_job(&owner), Err(ColabError::Cancelled)));
        assert!(matches!(
            core.start_action(&owner),
            Err(ColabError::Cancelled)
        ));
    }
}
