//! The native owner orchestrates a fixed Linux guest hook through authenticated Jupyter.
#![allow(dead_code)] // Native consumers are enabled in a later work order.

use std::{collections::HashSet, time::Duration};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::{
    sync::watch,
    time::{sleep, timeout, Instant},
};

use super::{
    colab_api::{ConnectionInfo, Gpu},
    colab_bridge::{wait_stopped, BridgeError, GuestScope, Jupyter},
    comfy_setup::{colab_model_artifacts, Mode, ModelArtifact},
};

pub(crate) const COMFY_VERSION: &str = "0.45.0";
const COMFY_REVISION: &str = "989d93d0d968e704c589ce0146bb18c77f6b50cc";
const ARCHIVE_SHA256: &str = "feae1b39c818b9fccaeb6a059c1f64aa04e279fc26245ba1dcc89e14687e8531";
const MIN_VRAM_MIB: u64 = 22_528;
const DISK_RESERVE_BYTES: u64 = 10_000_000_000;
const STATUS_PATH: &str = "/tmp/bb_bootstrap_status.json";
const BOOT_BUDGET: Duration = Duration::from_secs(3 * 60 * 60);
const STOP_BUDGET: Duration = Duration::from_secs(22);
const STATUS_LIMIT: usize = 4096;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Code {
    InvalidManifest,
    InvalidModelSource,
    UnexpectedGuestGpu,
    InsufficientGuestVram,
    InsufficientGuestDisk,
    UnsafeModelCachePath,
    ModelSizeMismatch,
    ModelShaMismatch,
    BootstrapProgressUnavailable,
    BootstrapIoError,
    BootstrapCancelled,
    GuestPortInUse,
    UnsupportedComfyBuild,
    ComfyStartFailed,
    ModelSourceUnavailable,
    GuestDeadline,
}

impl Code {
    fn diagnostic_code(self) -> &'static str {
        match self {
            Self::InvalidManifest => "invalid_manifest",
            Self::InvalidModelSource => "invalid_model_source",
            Self::UnexpectedGuestGpu => "unexpected_guest_gpu",
            Self::InsufficientGuestVram => "insufficient_guest_vram",
            Self::InsufficientGuestDisk => "insufficient_guest_disk",
            Self::UnsafeModelCachePath => "unsafe_model_cache_path",
            Self::ModelSizeMismatch => "model_size_mismatch",
            Self::ModelShaMismatch => "model_sha_mismatch",
            Self::BootstrapProgressUnavailable => "bootstrap_progress_unavailable",
            Self::BootstrapIoError => "bootstrap_io_error",
            Self::BootstrapCancelled => "bootstrap_cancelled",
            Self::GuestPortInUse => "guest_port_in_use",
            Self::UnsupportedComfyBuild => "unsupported_comfy_build",
            Self::ComfyStartFailed => "comfy_start_failed",
            Self::ModelSourceUnavailable => "model_source_unavailable",
            Self::GuestDeadline => "guest_deadline",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum BootstrapError {
    Guest(Code),
    Jupyter(BridgeError),
    InvalidReport,
    CleanupUnconfirmed,
}

impl BootstrapError {
    pub(crate) fn diagnostic_code(self) -> String {
        match self {
            Self::Guest(code) => code.diagnostic_code().into(),
            Self::Jupyter(error) => bridge_diagnostic_code(error),
            Self::InvalidReport => "invalid_report".into(),
            Self::CleanupUnconfirmed => "cleanup_unconfirmed".into(),
        }
    }
}

pub(crate) fn bridge_diagnostic_code(error: BridgeError) -> String {
    match error {
        BridgeError::JupyterTransport => "jupyter_transport",
        BridgeError::JupyterStatus(status) => return format!("jupyter_status_{status}"),
        BridgeError::JupyterProtocol => "jupyter_protocol",
        BridgeError::JupyterExecution => "jupyter_execution",
        BridgeError::SshHandshake => "ssh_handshake",
        BridgeError::SshAuthentication => "ssh_auth",
        BridgeError::SshChannel => "ssh_channel",
        BridgeError::SshChannelRejected(reason) => return format!("ssh_channel_rejected_{reason}"),
        BridgeError::SshClose => "ssh_close",
        BridgeError::HostKeyMismatch => "host_key_mismatch",
        BridgeError::HostEvidenceMismatch => "host_evidence_mismatch",
        BridgeError::InvalidHostKeyReport => "invalid_host_key_report",
        BridgeError::UpgradeStatus(status) => return format!("upgrade_status_{status}"),
        BridgeError::UpgradeTransport => "upgrade_transport",
        BridgeError::UpgradeProtocol => "upgrade_protocol",
        BridgeError::WebSocketStream => "websocket_stream",
        BridgeError::WebSocketClose => "websocket_close",
        BridgeError::CredentialExpired => "credential_expired",
        BridgeError::InvalidConnection => "invalid_connection",
        BridgeError::ClientKeyGeneration => "client_key_generation",
        BridgeError::InvalidOriginator => "invalid_originator",
        BridgeError::PortInUse => "port_in_use",
        BridgeError::Listen => "listen",
        BridgeError::Stopped => "stopped",
        BridgeError::OwnershipChanged => "ownership_changed",
        BridgeError::UpstreamHttp => "upstream_http",
        BridgeError::UpstreamWebSocket => "upstream_websocket",
        BridgeError::Timeout => "timeout",
        BridgeError::Connect => "connect",
        BridgeError::Configuration => "configuration",
    }
    .into()
}

impl From<BridgeError> for BootstrapError {
    fn from(error: BridgeError) -> Self {
        Self::Jupyter(error)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Phase {
    Checking,
    Downloading,
    Verifying,
    Installing,
    Starting,
    Ready,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Release {
    Confirmed,
    Unconfirmed,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Progress {
    pub(crate) phase: Phase,
    pub(crate) mode: Mode,
    pub(crate) completed_bytes: u64,
    pub(crate) verified_bytes: u64,
    pub(crate) total_bytes: u64,
    pub(crate) code: Option<Code>,
    pub(crate) release: Option<Release>,
}

impl Progress {
    fn checked(self, plan: &Plan) -> Result<Self, BootstrapError> {
        let terminal_error = matches!(self.phase, Phase::Failed | Phase::Cancelled);
        if self.mode != plan.mode
            || self.total_bytes != plan.total
            || self.verified_bytes > self.completed_bytes
            || self.completed_bytes > self.total_bytes
            || self.release.is_some()
            || terminal_error != self.code.is_some()
            || (self.phase == Phase::Cancelled) != (self.code == Some(Code::BootstrapCancelled))
            || (self.phase == Phase::Ready && self.total_bytes != self.verified_bytes)
        {
            return Err(BootstrapError::InvalidReport);
        }
        Ok(self)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Report<T> {
    runtime: String,
    nonce: String,
    value: T,
}

fn parse_report<T: serde::de::DeserializeOwned>(
    data: &[u8],
    scope: &GuestScope,
) -> Result<T, BootstrapError> {
    let report: Report<T> =
        serde_json::from_slice(data).map_err(|_| BootstrapError::InvalidReport)?;
    if report.runtime != scope.attempt.name() || report.nonce != scope.nonce.simple().to_string() {
        return Err(BootstrapError::InvalidReport);
    }
    Ok(report.value)
}

pub(crate) struct ModelSources(Vec<(ModelArtifact, Url)>);

impl ModelSources {
    #[cfg(test)]
    pub(crate) fn entries(&self) -> &[(ModelArtifact, Url)] {
        &self.0
    }

    /// The native caller supplies URLs from an authorized distribution policy.
    /// A source is tied to a complete artifact, including its hash and size.
    pub(crate) fn approved(entries: Vec<(ModelArtifact, Url)>) -> Result<Self, BootstrapError> {
        if entries.iter().any(|(_, url)| {
            url.scheme() != "https"
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
                || url.as_str().len() > 4096
        }) {
            return Err(BootstrapError::Guest(Code::InvalidModelSource));
        }
        Ok(Self(entries))
    }
}

pub(crate) struct Plan {
    mode: Mode,
    artifacts: Vec<ModelArtifact>,
    total: u64,
    sources: ModelSources,
}

impl Plan {
    pub(crate) fn new(mode: Mode, sources: ModelSources) -> Result<Self, BootstrapError> {
        let invalid = BootstrapError::Guest(Code::InvalidManifest);
        let artifacts = colab_model_artifacts(mode).ok_or(invalid)?;
        let mut seen = HashSet::new();
        let total = artifacts
            .iter()
            .try_fold(0u64, |total, artifact| {
                let mut parts = artifact.relative_path.split('/');
                if parts.next() != Some("models") {
                    return None;
                }
                let (kind, filename) = (parts.next()?, parts.next()?);
                if parts.next().is_some()
                    || ![kind, filename].into_iter().all(safe_part)
                    || !filename.ends_with(".safetensors")
                    || !seen.insert(filename.to_ascii_lowercase())
                    || artifact.size == 0
                    || artifact.sha256.len() != 64
                    || !artifact
                        .sha256
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                {
                    return None;
                }
                total.checked_add(artifact.size)
            })
            .ok_or(invalid)?;
        let mut source_paths = HashSet::new();
        if sources.0.iter().any(|(artifact, _)| {
            !artifacts.contains(artifact) || !source_paths.insert(artifact.relative_path)
        }) {
            return Err(BootstrapError::Guest(Code::InvalidModelSource));
        }
        Ok(Self {
            mode,
            artifacts,
            total,
            sources,
        })
    }

    pub(crate) fn initial(&self) -> Progress {
        Progress {
            phase: Phase::Checking,
            mode: self.mode,
            completed_bytes: 0,
            verified_bytes: 0,
            total_bytes: self.total,
            code: None,
            release: None,
        }
    }

    fn source_input(&self) -> Option<String> {
        (!self.sources.0.is_empty()).then(|| {
            let urls: std::collections::BTreeMap<_, _> = self
                .sources
                .0
                .iter()
                .map(|(artifact, url)| (artifact.relative_path, url.as_str()))
                .collect();
            json!(urls).to_string()
        })
    }
}

fn safe_part(value: &str) -> bool {
    !matches!(value, "" | "." | "..")
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

pub(crate) fn min_vram_mib(gpu: Gpu) -> u64 {
    match gpu {
        Gpu::T4 => 14_848,
        Gpu::G4 | Gpu::A100 | Gpu::L4 => MIN_VRAM_MIB,
    }
}

fn validate_gpu(gpu: Gpu, report: &str) -> Result<u64, BootstrapError> {
    let invalid = BootstrapError::Guest(Code::UnexpectedGuestGpu);
    let line = report.trim_end_matches(['\r', '\n']);
    let (name, memory) = line.split_once(',').ok_or(invalid)?;
    let name = name.trim().to_ascii_uppercase();
    let name = name.strip_prefix("NVIDIA ").unwrap_or(&name);
    let valid = match gpu {
        Gpu::G4 => name == "RTX PRO 6000 BLACKWELL SERVER EDITION",
        Gpu::L4 => name == "L4",
        Gpu::T4 => matches!(name, "TESLA T4" | "T4"),
        Gpu::A100 => matches!(
            name,
            "A100"
                | "A100 80GB PCIE"
                | "A100 40GB PCIE"
                | "A100-PCIE-40GB"
                | "A100-PCIE-80GB"
                | "A100-SXM4-40GB"
                | "A100-SXM4-80GB"
                | "A100-SXM-40GB"
                | "A100-SXM-80GB"
        ),
    };
    let memory = memory.trim();
    if !valid
        || line.contains(['\r', '\n'])
        || memory.is_empty()
        || !memory.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(invalid);
    }
    let vram = memory.parse::<u64>().map_err(|_| invalid)?;
    if vram < min_vram_mib(gpu) {
        return Err(BootstrapError::Guest(Code::InsufficientGuestVram));
    }
    Ok(vram)
}

fn guest_script(binding: serde_json::Value, hook: &str) -> String {
    // JSON encodes data separately from the fixed program. No URLs or credentials enter it.
    format!(
        "import json\nconfig = json.loads({:?})\n{hook}",
        binding.to_string()
    )
}

pub(crate) async fn run(
    scope: &GuestScope,
    connection: &ConnectionInfo,
    gpu: Gpu,
    plan: &Plan,
    progress: &watch::Sender<Progress>,
    mut stop: watch::Receiver<bool>,
) -> Result<u64, BootstrapError> {
    let guest = Jupyter::new(connection)?;
    let binding = scope.binding();
    let probe = guest_script(binding.clone(), include_str!("colab_bootstrap/probe.py"));
    let gpu_check = async {
        guest
            .execute(
                scope,
                ".gpu.py",
                &probe,
                None,
                Instant::now() + Duration::from_secs(40),
            )
            .await?;
        let bytes = guest
            .read(scope, ".gpu.json", STATUS_LIMIT)
            .await?
            .ok_or(BootstrapError::InvalidReport)?;
        let report: String = parse_report(&bytes, scope)?;
        validate_gpu(gpu, &report)
    };
    let memory = tokio::select! {
        biased;
        _ = wait_stopped(&mut stop) => return Err(BootstrapError::Guest(Code::BootstrapCancelled)),
        result = gpu_check => result.inspect_err(|err| {
            tracing::warn!(stage = "gpu_check", gpu = gpu.name(), diagnostic = %err.diagnostic_code(), "Colab bootstrap step failed");
        })?,
    };

    let input = plan.source_input();
    let config = json!({
        "binding": binding, "mode": plan.mode, "items": plan.artifacts, "total": plan.total,
        "version": COMFY_VERSION, "revision": COMFY_REVISION, "archive_sha256": ARCHIVE_SHA256,
        "reserve": DISK_RESERVE_BYTES, "status_path": STATUS_PATH,
        "source_input": input.is_some(), "budget": BOOT_BUDGET.as_secs(),
        "launch_args": ["--listen", "127.0.0.1", "--port", "8188", "--disable-auto-launch"],
    });
    let source = guest_script(config, include_str!("colab_bootstrap/guest.py"));
    let deadline = Instant::now() + BOOT_BUDGET;
    let run = guest.execute(scope, ".bootstrap.py", &source, input, deadline);
    tokio::pin!(run);
    let monitor = async {
        loop {
            sleep(Duration::from_secs(2)).await;
            match collect_status(&guest, scope, plan, progress).await {
                Err(error @ BootstrapError::InvalidReport) => return error,
                // A status poll can fail while the independently running kernel
                // is making progress. Its matched reply and final report decide readiness.
                _ => (),
            }
        }
    };
    let interrupted = tokio::select! {
        biased;
        _ = wait_stopped(&mut stop) => BootstrapError::Guest(Code::BootstrapCancelled),
        error = monitor => error,
        result = &mut run => {
            let outcome = match collect_status(&guest, scope, plan, progress).await {
                Ok(Some(Progress { code: Some(code), .. })) => Err(BootstrapError::Guest(code)),
                Ok(Some(Progress { phase: Phase::Ready, .. })) => result.map(|_| memory).map_err(Into::into),
                Ok(_) => Err(result.err().map(BootstrapError::from).unwrap_or(BootstrapError::InvalidReport)),
                Err(error) => Err(error),
            };
            return outcome.inspect_err(|err| warn_guest_failure(gpu, *err));
        }
    };
    warn_guest_failure(gpu, interrupted);
    let cleanup = timeout(STOP_BUDGET, async {
        guest.write(scope, ".cancel", "1").await?;
        let _ = (&mut run).await;
        // The kernel reaps the managed child on cancellation. Check the PID
        // record too, in case the child became ready just as cancellation arrived.
        stop_guest(&guest, scope).await
    })
    .await;
    if matches!(cleanup, Ok(Ok(()))) {
        Err(interrupted)
    } else {
        let error = BootstrapError::CleanupUnconfirmed;
        warn_guest_failure(gpu, error);
        Err(error)
    }
}

fn warn_guest_failure(gpu: Gpu, err: BootstrapError) {
    if err != BootstrapError::Guest(Code::BootstrapCancelled) {
        tracing::warn!(stage = "guest", gpu = gpu.name(), diagnostic = %err.diagnostic_code(), "Colab bootstrap step failed");
    }
}

async fn collect_status(
    guest: &Jupyter,
    scope: &GuestScope,
    plan: &Plan,
    progress: &watch::Sender<Progress>,
) -> Result<Option<Progress>, BootstrapError> {
    let Some(bytes) = guest.read(scope, ".status.json", STATUS_LIMIT).await? else {
        return Ok(None);
    };
    let status = parse_report::<Progress>(&bytes, scope)?.checked(plan)?;
    progress.send_replace(status);
    Ok(Some(status))
}

pub(crate) async fn stop_guest(guest: &Jupyter, scope: &GuestScope) -> Result<(), BridgeError> {
    let source = guest_script(scope.binding(), include_str!("colab_bootstrap/stop.py"));
    guest
        .execute(
            scope,
            ".stop.py",
            &source,
            None,
            Instant::now() + Duration::from_secs(15),
        )
        .await
}

#[cfg(test)]
mod tests;
