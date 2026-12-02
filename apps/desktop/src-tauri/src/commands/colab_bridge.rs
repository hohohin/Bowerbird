//! Native, account-bound Colab ComfyUI transport. No IPC exposes the loopback credential.
#![allow(dead_code)] // Native consumers are enabled in a later work order.

mod jupyter;
mod proxy;
mod transport;

pub(crate) use jupyter::{GuestScope, Jupyter};
pub(crate) use transport::BridgeError;

use std::{
    future::Future,
    io::ErrorKind,
    net::{Ipv4Addr, SocketAddrV4},
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use chrono::{DateTime, Utc};
use reqwest::header::{HeaderName, HeaderValue};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpListener,
    sync::{watch, Mutex as AsyncMutex},
    task::{AbortHandle, JoinHandle},
    time::{sleep, timeout, Instant},
};

use super::colab_api::{Attempt, ConnectionInfo};
use transport::{HostKeyEvidence, SshConnector, SshTunnel};

pub(crate) const AUTH_HEADER: HeaderName = HeaderName::from_static("x-bowerbird-colab-bridge");
const PORTS: std::ops::RangeInclusive<u16> = 18288..=18295;
const REFRESH_LEAD: Duration = Duration::from_secs(300);
const REFRESH_COOLDOWN: Duration = Duration::from_secs(10);
const DRAIN: Duration = Duration::from_secs(8);

#[derive(Clone)]
pub(crate) struct BridgeAccess {
    pub(crate) endpoint: String,
    pub(crate) auth: HeaderValue,
    pub(crate) attempt: Attempt,
}

pub(super) trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

type Channel = Box<dyn Io>;
type Pending<'a, T> = Pin<Box<dyn Future<Output = Result<T, BridgeError>> + Send + 'a>>;

trait Tunnel: Send + Sync {
    fn open(&self, peer: SocketAddrV4, until: Instant) -> Pending<'_, Channel>;
}

impl Tunnel for SshTunnel {
    fn open(&self, peer: SocketAddrV4, until: Instant) -> Pending<'_, Channel> {
        Box::pin(async move { Ok(Box::new(self.open_comfy(peer, until).await?) as Channel) })
    }
}

struct Generation {
    expires: DateTime<Utc>,
    credential: Option<[u8; 32]>,
    tunnel: Box<dyn Tunnel>,
    stop: watch::Sender<bool>,
}

impl Generation {
    fn new(expires: DateTime<Utc>, tunnel: impl Tunnel + 'static) -> Self {
        Self {
            expires,
            credential: None,
            tunnel: Box::new(tunnel),
            stop: watch::channel(false).0,
        }
    }

    fn from_connection(connection: &ConnectionInfo, tunnel: SshTunnel) -> Self {
        let mut generation = Self::new(connection.expires_at, tunnel);
        generation.credential = Some(credential_id(connection));
        generation
    }

    fn retire(self: Arc<Self>, mut stopped: watch::Receiver<bool>) {
        tokio::spawn(async move {
            tokio::select! {
                _ = sleep(DRAIN) => (),
                _ = wait_stopped(&mut stopped) => (),
            }
            self.stop.send_replace(true);
        });
    }
}

type Reconnect = dyn Fn(Option<[u8; 32]>) -> Pending<'static, Generation> + Send + Sync;

fn credential_id(connection: &ConnectionInfo) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(connection.url.as_str().as_bytes());
    hash.update([0]);
    hash.update(connection.token.expose().as_bytes());
    hash.update(connection.expires_at.timestamp_millis().to_be_bytes());
    hash.finalize().into()
}

struct Active {
    generation: Arc<Generation>,
    last_refresh: Option<Instant>,
}

struct Shared {
    auth: HeaderValue,
    host: HeaderValue,
    active: Mutex<Active>,
    refresh: AsyncMutex<()>,
    reconnect: Box<Reconnect>,
    stop: watch::Sender<bool>,
}

impl Shared {
    fn current(&self) -> Arc<Generation> {
        self.active.lock().unwrap().generation.clone()
    }

    async fn renew(&self, observed: &Arc<Generation>) -> Result<Arc<Generation>, BridgeError> {
        let mut stopped = self.stop.subscribe();
        tokio::select! {
            biased;
            _ = wait_stopped(&mut stopped) => Err(BridgeError::Stopped),
            result = self.renew_locked(observed) => result,
        }
    }

    async fn renew_locked(
        &self,
        observed: &Arc<Generation>,
    ) -> Result<Arc<Generation>, BridgeError> {
        let _flight = self.refresh.lock().await;
        {
            let mut active = self.active.lock().unwrap();
            if !Arc::ptr_eq(observed, &active.generation) {
                return Ok(active.generation.clone());
            }
            if active
                .last_refresh
                .is_some_and(|last| last.elapsed() < REFRESH_COOLDOWN)
            {
                return Err(BridgeError::CredentialExpired);
            }
            active.last_refresh = Some(Instant::now());
        }
        let next = Arc::new((self.reconnect)(observed.credential).await?);
        if next.expires <= Utc::now() {
            return Err(BridgeError::CredentialExpired);
        }
        let mut active = self.active.lock().unwrap();
        if *self.stop.borrow() {
            return Err(BridgeError::Stopped);
        }
        let old = std::mem::replace(&mut active.generation, next.clone());
        old.retire(self.stop.subscribe());
        Ok(next)
    }

    async fn refresh_loop(self: Arc<Self>) {
        let mut stopped = self.stop.subscribe();
        loop {
            let (current, cooldown) = {
                let active = self.active.lock().unwrap();
                let cooldown = active
                    .last_refresh
                    .map(|last| REFRESH_COOLDOWN.saturating_sub(last.elapsed()));
                (active.generation.clone(), cooldown.unwrap_or_default())
            };
            let ttl = (current.expires - Utc::now()).to_std().unwrap_or_default();
            let delay = ttl
                .saturating_sub(REFRESH_LEAD)
                .max(cooldown)
                .min(Duration::from_secs(30));
            tokio::select! {
                _ = wait_stopped(&mut stopped) => break,
                _ = sleep(delay) => (),
            }
            let current = self.current();
            let ttl = (current.expires - Utc::now()).to_std().unwrap_or_default();
            if ttl <= REFRESH_LEAD {
                let _ = self.renew(&current).await;
            }
        }
    }
}

pub(crate) struct Bridge {
    access: BridgeAccess,
    stop: watch::Sender<bool>,
    server: JoinHandle<()>,
    refresh: AbortHandle,
}

impl Bridge {
    pub(crate) async fn connect<F, Fut>(
        scope: GuestScope,
        connection: ConnectionInfo,
        refresh: F,
    ) -> Result<Self, BridgeError>
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<ConnectionInfo, BridgeError>> + Send + 'static,
    {
        let listener = bind(PORTS).await?;
        let std::net::SocketAddr::V4(local) =
            listener.local_addr().map_err(|_| BridgeError::Listen)?
        else {
            return Err(BridgeError::Listen);
        };
        let connector = Arc::new(SshConnector::new()?);
        let initial = Arc::new(HostKeyEvidence::collect(&scope, &connection).await?);
        let tunnel = connector
            .connect(
                &scope.attempt.name(),
                &connection,
                &initial,
                Instant::now() + Duration::from_secs(15),
            )
            .await?;
        let generation = Generation::from_connection(&connection, tunnel);
        let attempt = scope.attempt.clone();
        let reconnect = move |previous| {
            let next = refresh();
            let (scope, initial, connector) = (scope.clone(), initial.clone(), connector.clone());
            Box::pin(async move {
                let next = next.await?;
                if previous == Some(credential_id(&next)) {
                    return Err(BridgeError::CredentialExpired);
                }
                let evidence = HostKeyEvidence::collect(&scope, &next).await?;
                if !evidence.same_keys(&initial) {
                    return Err(BridgeError::HostKeyMismatch);
                }
                let tunnel = connector
                    .connect(
                        &scope.attempt.name(),
                        &next,
                        &evidence,
                        Instant::now() + Duration::from_secs(15),
                    )
                    .await?;
                drop(
                    tunnel
                        .open_comfy(local, Instant::now() + Duration::from_secs(5))
                        .await?,
                );
                Ok(Generation::from_connection(&next, tunnel))
            }) as Pending<'static, Generation>
        };
        Self::serve(attempt, listener, generation, Box::new(reconnect))
    }

    fn serve(
        attempt: Attempt,
        listener: TcpListener,
        generation: Generation,
        reconnect: Box<Reconnect>,
    ) -> Result<Self, BridgeError> {
        let address = listener.local_addr().map_err(|_| BridgeError::Listen)?;
        let mut bytes = [0u8; 32];
        ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut bytes)
            .map_err(|_| BridgeError::Configuration)?;
        use base64::Engine;
        let mut auth =
            HeaderValue::from_str(&base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
                .map_err(|_| BridgeError::Configuration)?;
        auth.set_sensitive(true);
        let stop = watch::channel(false).0;
        let mut stopped = stop.subscribe();
        let shared = Arc::new(Shared {
            auth: auth.clone(),
            host: HeaderValue::from_str(&address.to_string())
                .map_err(|_| BridgeError::Configuration)?,
            active: Mutex::new(Active {
                generation: Arc::new(generation),
                last_refresh: None,
            }),
            refresh: AsyncMutex::new(()),
            reconnect,
            stop: stop.clone(),
        });
        let router = proxy::router(shared.clone());
        let server = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .with_graceful_shutdown(async move { wait_stopped(&mut stopped).await })
            .await;
        });
        let refresh = tokio::spawn(shared.refresh_loop()).abort_handle();
        Ok(Self {
            access: BridgeAccess {
                endpoint: format!("http://{address}"),
                auth,
                attempt,
            },
            stop,
            server,
            refresh,
        })
    }

    pub(crate) fn access(&self) -> BridgeAccess {
        self.access.clone()
    }

    pub(crate) fn stop_accepting(&self) {
        self.stop.send_replace(true);
        self.refresh.abort();
    }

    pub(crate) async fn stop(mut self) {
        self.stop_accepting();
        if timeout(DRAIN, &mut self.server).await.is_err() {
            self.server.abort();
            let _ = (&mut self.server).await;
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.stop_accepting();
        self.server.abort();
    }
}

async fn bind(ports: impl IntoIterator<Item = u16>) -> Result<TcpListener, BridgeError> {
    for port in ports {
        match TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)).await {
            Ok(listener) => return Ok(listener),
            Err(error) if error.kind() == ErrorKind::AddrInUse => (),
            Err(_) => return Err(BridgeError::Listen),
        }
    }
    Err(BridgeError::PortInUse)
}

fn redacted_io<F: Future>(future: F) -> impl Future<Output = F::Output> {
    use tracing::instrument::WithSubscriber;
    // Reqwest and tungstenite can emit raw transport values under verbose log filters.
    future.with_subscriber(tracing::subscriber::NoSubscriber::default())
}

pub(crate) async fn wait_stopped(receiver: &mut watch::Receiver<bool>) {
    let _ = receiver.wait_for(|stopped| *stopped).await;
}

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(super) use tests::test_bridge;
