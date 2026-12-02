//! Transport core for an application-owned Colab runtime. Route and lifecycle policy live above it.

use std::{net::SocketAddrV4, sync::Arc};

use chrono::Utc;
use reqwest::{header, Client, RequestBuilder, Url};
use russh::{
    client,
    keys::{Algorithm, PrivateKey, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate},
    ChannelStream, Disconnect, Preferred,
};
use serde::Deserialize;
use tokio::time::{timeout_at, Instant};

use super::jupyter::{GuestScope, Jupyter};
use crate::commands::colab_api::ConnectionInfo;

pub(super) mod websocket;

const SSH_PATH: &str = "/colab/ssh";
const SSH_KEY_HEADER: &str = "x-colab-ssh-pubkey";
const PROXY_TOKEN_PARAMETER: &str = "colab-runtime-proxy-token";
const GUEST_HOST: &str = "127.0.0.1";
const GUEST_PORT: u32 = 8188;
const REPORT_LIMIT: usize = 12 * 1024;

/// Diagnostic codes carry only fixed variants and numeric protocol statuses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BridgeError {
    Configuration,
    InvalidConnection,
    CredentialExpired,
    InvalidHostKeyReport,
    HostEvidenceMismatch,
    HostKeyMismatch,
    ClientKeyGeneration,
    Timeout,
    Connect,
    UpgradeTransport,
    UpgradeStatus(u16),
    UpgradeProtocol,
    WebSocketStream,
    WebSocketClose,
    SshHandshake,
    SshAuthentication,
    SshChannel,
    SshChannelRejected(u32),
    SshClose,
    InvalidOriginator,
    JupyterTransport,
    JupyterStatus(u16),
    JupyterProtocol,
    JupyterExecution,
    PortInUse,
    Listen,
    Stopped,
    OwnershipChanged,
    UpstreamHttp,
    UpstreamWebSocket,
}

impl std::fmt::Display for BridgeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{self:?}")
    }
}

impl std::error::Error for BridgeError {}

pub struct SshConnector {
    http: Client,
}

impl SshConnector {
    /// Reuses reqwest's static system/environment proxy settings and certificate validation.
    pub fn new() -> Result<Self, BridgeError> {
        let http = websocket::client_builder()
            .https_only(true)
            .build()
            .map_err(|_| BridgeError::Configuration)?;
        Ok(Self { http })
    }

    pub async fn connect(
        &self,
        runtime_name: &str,
        connection: &ConnectionInfo,
        evidence: &HostKeyEvidence,
        deadline: Instant,
    ) -> Result<SshTunnel, BridgeError> {
        if evidence.runtime_name != runtime_name
            || evidence.origin != colab_origin(&connection.url)?
        {
            return Err(BridgeError::HostEvidenceMismatch);
        }
        let remaining = (connection.expires_at - Utc::now())
            .to_std()
            .ok()
            .filter(|duration| !duration.is_zero())
            .ok_or(BridgeError::CredentialExpired)?;
        let now = Instant::now();
        if now >= deadline {
            return Err(BridgeError::Timeout);
        }
        let deadline = now + remaining.min(deadline - now);
        let key = new_client_key()?;
        let request = ssh_request(&self.http, connection, key.public_key())?;
        let websocket = websocket::upgrade(request, deadline).await?;
        connect_transport(websocket, key, evidence.keys.clone(), deadline).await
    }
}

pub(super) fn colab_origin(url: &Url) -> Result<String, BridgeError> {
    let host = url.host_str().ok_or(BridgeError::InvalidConnection)?;
    let allowed = [
        "colab.dev",
        "colab.research.google.com",
        "colab.googleusercontent.com",
    ];
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !allowed.iter().any(|domain| {
            host == *domain
                || host
                    .strip_suffix(domain)
                    .is_some_and(|prefix| prefix.ends_with('.'))
        })
    {
        return Err(BridgeError::InvalidConnection);
    }
    Ok(url.origin().ascii_serialization())
}

fn ssh_request(
    http: &Client,
    connection: &ConnectionInfo,
    public_key: &PublicKey,
) -> Result<RequestBuilder, BridgeError> {
    let origin = colab_origin(&connection.url)?;
    let token = connection.token.expose();
    if token.is_empty()
        || token.len() > 16_383
        || !token.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(BridgeError::InvalidConnection);
    }
    let mut url = connection.url.clone();
    url.set_path(SSH_PATH);
    url.query_pairs_mut()
        .append_pair(PROXY_TOKEN_PARAMETER, token);
    let key_line = public_key
        .to_openssh()
        .map_err(|_| BridgeError::ClientKeyGeneration)?;
    let mut key =
        header::HeaderValue::from_str(&key_line).map_err(|_| BridgeError::ClientKeyGeneration)?;
    key.set_sensitive(true);
    Ok(http
        .get(url)
        .header(header::ORIGIN, origin)
        .header(SSH_KEY_HEADER, key))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JupyterHostReport {
    runtime: String,
    nonce: String,
    origin: String,
    keys: Vec<(String, String)>,
}

/// Evidence from the authenticated, fixed Jupyter hook, bound to its runtime and HTTPS origin.
pub struct HostKeyEvidence {
    runtime_name: String,
    origin: String,
    keys: Vec<PublicKey>,
}

impl HostKeyEvidence {
    pub(super) async fn collect(
        scope: &GuestScope,
        connection: &ConnectionInfo,
    ) -> Result<Self, BridgeError> {
        let jupyter = Jupyter::new(connection)?;
        Self::collect_from(&jupyter, scope, connection).await
    }

    pub(super) async fn collect_from(
        jupyter: &Jupyter,
        scope: &GuestScope,
        connection: &ConnectionInfo,
    ) -> Result<Self, BridgeError> {
        let mut binding = scope.binding();
        binding["origin"] = colab_origin(&connection.url)?.into();
        let source = format!("binding = {binding}\n{}", include_str!("host_keys.py"));
        jupyter
            .execute(
                scope,
                ".host.py",
                &source,
                None,
                Instant::now() + std::time::Duration::from_secs(30),
            )
            .await?;
        let report = jupyter
            .read(scope, ".host.json", REPORT_LIMIT)
            .await?
            .ok_or(BridgeError::InvalidHostKeyReport)?;
        jupyter.delete_file(scope, ".host.json").await;
        Self::from_jupyter_report(
            &scope.attempt.name(),
            connection,
            &report,
            &scope.nonce.simple().to_string(),
        )
    }

    pub(super) fn same_keys(&self, previous: &Self) -> bool {
        self.runtime_name == previous.runtime_name
            && self.keys.len() == previous.keys.len()
            && self.keys.iter().all(|key| previous.keys.contains(key))
    }

    fn from_jupyter_report(
        runtime_name: &str,
        connection: &ConnectionInfo,
        report: &[u8],
        nonce: &str,
    ) -> Result<Self, BridgeError> {
        let id = runtime_name
            .strip_prefix("runtimes/")
            .ok_or(BridgeError::InvalidHostKeyReport)?;
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            || report.len() > REPORT_LIMIT
        {
            return Err(BridgeError::InvalidHostKeyReport);
        }
        let origin = colab_origin(&connection.url)?;
        let report: JupyterHostReport =
            serde_json::from_slice(report).map_err(|_| BridgeError::InvalidHostKeyReport)?;
        if report.runtime != runtime_name || report.origin != origin || report.nonce != nonce {
            return Err(BridgeError::HostEvidenceMismatch);
        }
        if !(1..=3).contains(&report.keys.len()) {
            return Err(BridgeError::InvalidHostKeyReport);
        }
        let mut keys = Vec::new();
        let mut algorithms = std::collections::HashSet::new();
        for (algorithm, blob) in report.keys {
            let family = if algorithm.starts_with("ecdsa-") {
                "ecdsa"
            } else {
                &algorithm
            };
            if !algorithms.insert(family.to_owned()) {
                return Err(BridgeError::InvalidHostKeyReport);
            }
            keys.push(parse_host_key(&algorithm, &blob)?);
        }
        Ok(Self {
            runtime_name: runtime_name.into(),
            origin,
            keys,
        })
    }
}

fn parse_host_key(algorithm: &str, blob: &str) -> Result<PublicKey, BridgeError> {
    if !matches!(
        algorithm,
        "ssh-ed25519"
            | "ecdsa-sha2-nistp256"
            | "ecdsa-sha2-nistp384"
            | "ecdsa-sha2-nistp521"
            | "ssh-rsa"
    ) || blob.is_empty()
        || blob.len() > 3_072
        || !blob
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
    {
        return Err(BridgeError::InvalidHostKeyReport);
    }
    let line = format!("{algorithm} {blob}");
    let key = PublicKey::from_openssh(&line).map_err(|_| BridgeError::InvalidHostKeyReport)?;
    if key
        .to_openssh()
        .map_err(|_| BridgeError::InvalidHostKeyReport)?
        != line
    {
        return Err(BridgeError::InvalidHostKeyReport);
    }
    Ok(key)
}

fn new_client_key() -> Result<PrivateKey, BridgeError> {
    PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519)
        .map_err(|_| BridgeError::ClientKeyGeneration)
}

fn strong_host_algorithm(algorithm: &Algorithm) -> bool {
    matches!(
        algorithm,
        Algorithm::Ed25519 | Algorithm::Ecdsa { .. } | Algorithm::Rsa { hash: Some(_) }
    )
}

struct VerifyHost {
    allowed: Vec<PublicKey>,
    pinned: Option<PublicKey>,
}

impl client::Handler for VerifyHost {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        presented: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, hash_alg } = presented else {
            return Ok(false);
        };
        if matches!(key.algorithm(), Algorithm::Rsa { .. }) && hash_alg.is_none() {
            return Ok(false);
        }
        if let Some(pinned) = &self.pinned {
            return Ok(pinned.key_data() == key.key_data());
        }
        if self
            .allowed
            .iter()
            .any(|expected| expected.key_data() == key.key_data())
        {
            self.pinned = Some(key.clone());
            return Ok(true);
        }
        Ok(false)
    }

    async fn disconnected(
        &mut self,
        reason: client::DisconnectReason<Self::Error>,
    ) -> Result<(), Self::Error> {
        match reason {
            // Preserve a real SSH failure before russh would collapse it to `Disconnect`.
            client::DisconnectReason::Error(error)
                if !matches!(error, russh::Error::Disconnect) =>
            {
                Err(error)
            }
            _ => Ok(()),
        }
    }
}

async fn connect_transport<S>(
    stream: tokio_tungstenite::WebSocketStream<S>,
    client_key: PrivateKey,
    host_keys: Vec<PublicKey>,
    deadline: Instant,
) -> Result<SshTunnel, BridgeError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (stream, pump) = websocket::BytePump::start(stream);
    let mut preferred = Preferred::DEFAULT;
    preferred.key.to_mut().retain(strong_host_algorithm);
    let config = Arc::new(client::Config {
        preferred,
        ..Default::default()
    });
    let mut session = timeout_at(
        deadline,
        client::connect_stream(
            config,
            stream,
            VerifyHost {
                allowed: host_keys,
                pinned: None,
            },
        ),
    )
    .await
    .map_err(|_| BridgeError::Timeout)?
    .map_err(|error| match error {
        russh::Error::UnknownKey => BridgeError::HostKeyMismatch,
        _ => BridgeError::SshHandshake,
    })?;
    let key = PrivateKeyWithHashAlg::new(Arc::new(client_key), None);
    let auth = timeout_at(deadline, session.authenticate_publickey("root", key))
        .await
        .map_err(|_| BridgeError::Timeout)?
        .map_err(|_| BridgeError::SshAuthentication)?;
    if !auth.success() {
        return Err(BridgeError::SshAuthentication);
    }
    Ok(SshTunnel { session, pump })
}

pub struct SshTunnel {
    session: client::Handle<VerifyHost>,
    pump: websocket::BytePump,
}

impl SshTunnel {
    /// Only the fixed ComfyUI destination can be reached. Origin is the accepted local peer.
    pub async fn open_comfy(
        &self,
        peer: SocketAddrV4,
        deadline: Instant,
    ) -> Result<ChannelStream<client::Msg>, BridgeError> {
        if !peer.ip().is_loopback() || peer.port() == 0 {
            return Err(BridgeError::InvalidOriginator);
        }
        let channel = self.session.channel_open_direct_tcpip(
            GUEST_HOST,
            GUEST_PORT,
            peer.ip().to_string(),
            u32::from(peer.port()),
        );
        timeout_at(deadline, channel)
            .await
            .map_err(|_| BridgeError::Timeout)?
            .map(|channel| channel.into_stream())
            .map_err(|error| match error {
                russh::Error::ChannelOpenFailure(reason) => {
                    BridgeError::SshChannelRejected(reason.code())
                }
                _ => BridgeError::SshChannel,
            })
    }

    /// Call after canceling or draining requests on this generation.
    pub async fn close(mut self, deadline: Instant) -> Result<(), BridgeError> {
        timeout_at(
            deadline,
            self.session.disconnect(Disconnect::ByApplication, "", ""),
        )
        .await
        .map_err(|_| BridgeError::Timeout)?
        .map_err(|_| BridgeError::SshClose)?;
        match timeout_at(deadline, &mut self.session)
            .await
            .map_err(|_| BridgeError::Timeout)?
        {
            // russh reports local DISCONNECT as this sentinel after its writer shuts down.
            Ok(()) | Err(russh::Error::Disconnect) => self.pump.finish(deadline).await,
            Err(_) => Err(BridgeError::SshClose),
        }
    }
}

#[cfg(test)]
mod tests;
