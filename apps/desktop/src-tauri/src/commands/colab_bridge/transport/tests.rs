use std::{
    net::Ipv4Addr,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use russh::{server, Channel, ChannelOpenFailure};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};

use super::*;
use crate::commands::colab_api::Secret;
use crate::commands::colab_bridge::tests::tls_fixture;

const RUNTIME: &str = "runtimes/qa-fixture-id";
const TOKEN: &str = "synthetic+$&fixture";
const NONCE: &str = "fixture-nonce";
const QUERY: &[u8] = b"GET /object_info HTTP/1.1\r\nHost: 127.0.0.1:8188\r\n\r\n";
const RESPONSE: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";

fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(4)
}

fn connection(url: &str) -> ConnectionInfo {
    ConnectionInfo {
        url: Url::parse(url).unwrap(),
        token: Secret::new(TOKEN.into()).unwrap(),
        expires_at: Utc::now() + chrono::TimeDelta::minutes(5),
    }
}

fn report(key: &PublicKey, name: &str, connection: &ConnectionInfo) -> Vec<u8> {
    let line = key.to_openssh().unwrap();
    let (algorithm, blob) = line.split_once(' ').unwrap();
    serde_json::to_vec(&serde_json::json!({
        "runtime": name, "nonce": NONCE, "origin": colab_origin(&connection.url).unwrap(),
        "keys": [[algorithm, blob]]
    }))
    .unwrap()
}

#[test]
fn ssh_request_targets_colab_origin_and_keeps_credentials_separate() {
    let connection = connection("https://session.colab.dev/notebook/mount");
    let key = new_client_key().unwrap();
    let request = ssh_request(&Client::new(), &connection, key.public_key())
        .unwrap()
        .build()
        .unwrap();
    assert_eq!(request.url().path(), SSH_PATH);
    assert_eq!(
        request.url().query_pairs().collect::<Vec<_>>(),
        [(PROXY_TOKEN_PARAMETER.into(), TOKEN.into())]
    );
    assert_eq!(
        request.headers()[header::ORIGIN],
        "https://session.colab.dev"
    );
    assert_eq!(
        request.headers()[SSH_KEY_HEADER].to_str().unwrap(),
        key.public_key().to_openssh().unwrap()
    );
    assert!(request.headers()[SSH_KEY_HEADER].is_sensitive());
    assert!(!request.headers().contains_key(header::AUTHORIZATION));
    assert!(!request
        .headers()
        .contains_key("x-colab-runtime-proxy-token"));
    assert!(!request.headers().contains_key("x-goog-user-project"));
}

#[test]
fn malformed_host_reports_and_untrusted_origins_fail_closed() {
    let key = new_client_key().unwrap();
    let good = connection("https://colab.dev/mount");
    assert!(HostKeyEvidence::from_jupyter_report(
        RUNTIME,
        &good,
        &report(key.public_key(), RUNTIME, &good),
        NONCE
    )
    .is_ok());
    for value in [
        "https://notcolab.dev",
        "https://colab.dev.attacker.invalid",
        "https://colab.dev:444",
        "https://user@colab.dev",
        "https://colab.dev?parameter=value",
        "https://colab.dev/#fragment",
        "http://colab.dev",
    ] {
        assert_eq!(
            colab_origin(&connection(value).url),
            Err(BridgeError::InvalidConnection)
        );
    }
    for value in [
        br#"{"keys":[]}"#.as_slice(),
        br#"{"keys":[["ssh-ed25519","!!!!"]]}"#,
        br#"{"keys":[["ssh-dss","AAAA"]]}"#,
        br#"{"keys":[["ssh-ed25519","AAAA extra"]]}"#,
        &[b'a'; REPORT_LIMIT + 1],
    ] {
        assert!(matches!(
            HostKeyEvidence::from_jupyter_report(RUNTIME, &good, value, NONCE),
            Err(BridgeError::InvalidHostKeyReport)
        ));
    }
    assert!(!strong_host_algorithm(&Algorithm::Rsa { hash: None }));
    assert!(strong_host_algorithm(&Algorithm::Rsa {
        hash: Some(russh::keys::HashAlg::Sha256)
    }));
}

#[tokio::test]
async fn rejects_foreign_or_expired_evidence_before_network_access() {
    let mut good = connection("https://qa.colab.dev/mount");
    good.expires_at = Utc::now() - chrono::TimeDelta::seconds(5);
    let key = new_client_key().unwrap();
    let make_evidence = |name, connection| {
        HostKeyEvidence::from_jupyter_report(
            name,
            connection,
            &report(key.public_key(), name, connection),
            NONCE,
        )
        .unwrap()
    };
    let trap = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let local_proxy =
        reqwest::Proxy::all(format!("http://{}", trap.local_addr().unwrap())).unwrap();
    let http = websocket::client_builder()
        .proxy(local_proxy)
        .https_only(true)
        .build()
        .unwrap();
    let connector = SshConnector { http };
    assert!(matches!(
        connector
            .connect(
                RUNTIME,
                &good,
                &make_evidence("runtimes/another", &good),
                deadline()
            )
            .await,
        Err(BridgeError::HostEvidenceMismatch)
    ));
    let foreign_origin = connection("https://another.colab.dev/mount");
    assert!(matches!(
        connector
            .connect(
                RUNTIME,
                &good,
                &make_evidence(RUNTIME, &foreign_origin),
                deadline()
            )
            .await,
        Err(BridgeError::HostEvidenceMismatch)
    ));
    assert!(matches!(
        connector
            .connect(RUNTIME, &good, &make_evidence(RUNTIME, &good), deadline())
            .await,
        Err(BridgeError::CredentialExpired)
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(75), trap.accept())
            .await
            .is_err()
    );
}

struct FakeSsh {
    expected_client: PublicKey,
    authenticated: Arc<AtomicUsize>,
    channels: Arc<AtomicUsize>,
    refuse_channel: bool,
}

impl server::Handler for FakeSsh {
    type Error = russh::Error;

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> Result<server::Auth, Self::Error> {
        self.authenticated.fetch_add(1, Ordering::SeqCst);
        if user == "root" && key.public_key.key_data() == self.expected_client.key_data() {
            Ok(server::Auth::Accept)
        } else {
            Ok(server::Auth::reject())
        }
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<server::Msg>,
        target: &str,
        port: u32,
        origin: &str,
        origin_port: u32,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(
            (target, port, origin, origin_port),
            (GUEST_HOST, GUEST_PORT, "127.0.0.1", 32_100)
        );
        self.channels.fetch_add(1, Ordering::SeqCst);
        if self.refuse_channel {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        }
        reply.accept().await;
        tokio::spawn(async move {
            let mut stream = channel.into_stream();
            let mut request = vec![0; QUERY.len()];
            stream.read_exact(&mut request).await.unwrap();
            assert_eq!(&request, QUERY);
            // Verify the client's channel EOF is independent of the server response.
            assert_eq!(stream.read(&mut [0; 1]).await.unwrap(), 0);
            stream.write_all(RESPONSE).await.unwrap();
            stream.shutdown().await.unwrap();
        });
        Ok(())
    }
}

fn fake_ssh(
    host_key: PrivateKey,
    expected_client: PublicKey,
    refuse_channel: bool,
) -> (
    Arc<server::Config>,
    FakeSsh,
    Arc<AtomicUsize>,
    Arc<AtomicUsize>,
) {
    let authenticated = Arc::new(AtomicUsize::new(0));
    let channels = Arc::new(AtomicUsize::new(0));
    let config = Arc::new(server::Config {
        keys: vec![host_key],
        auth_rejection_time: Duration::ZERO,
        auth_rejection_time_initial: Some(Duration::ZERO),
        ..Default::default()
    });
    let handler = FakeSsh {
        expected_client,
        authenticated: authenticated.clone(),
        channels: channels.clone(),
        refuse_channel,
    };
    (config, handler, authenticated, channels)
}

async fn serve_ssh<S>(ws: WebSocketStream<S>, config: Arc<server::Config>, handler: FakeSsh)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (io, mut pump) = websocket::BytePump::start(ws);
    if let Ok(Ok(session)) = timeout_at(deadline(), server::run_stream(config, io, handler)).await {
        let _ = timeout_at(deadline(), session).await;
    }
    let _ = pump.finish(deadline()).await;
}

#[tokio::test]
async fn reqwest_websocket_real_ssh_and_fixed_direct_tcpip_round_trip() {
    let host = new_client_key().unwrap();
    let trusted_key = host.public_key().clone();
    let key = new_client_key().unwrap();
    let (config, handler, auth_count, channels) = fake_ssh(host, key.public_key().clone(), false);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let (root, tls) = tls_fixture();
    let task = tokio::spawn(async move {
        let (connection, _) = listener.accept().await.unwrap();
        let connection = tls.accept(connection).await.unwrap();
        let ws = tokio_tungstenite::accept_hdr_async(
            connection,
            |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                assert_eq!(request.uri().path(), SSH_PATH);
                assert!(request
                    .uri()
                    .query()
                    .unwrap()
                    .starts_with(PROXY_TOKEN_PARAMETER));
                assert!(request.headers().contains_key(SSH_KEY_HEADER));
                Ok(response)
            },
        )
        .await
        .unwrap();
        serve_ssh(ws, config, handler).await;
    });
    let client = websocket::client_builder()
        .no_proxy()
        .https_only(true)
        .add_root_certificate(root)
        .resolve("fixture.colab.dev", address)
        .build()
        .unwrap();
    let target = connection("https://fixture.colab.dev/mount/subpath");
    let request = ssh_request(&client, &target, key.public_key()).unwrap();
    let ws = websocket::upgrade(request, deadline()).await.unwrap();
    let tunnel = connect_transport(ws, key, vec![trusted_key], deadline())
        .await
        .unwrap();
    assert!(matches!(
        tunnel
            .open_comfy(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 32_100), deadline())
            .await,
        Err(BridgeError::InvalidOriginator)
    ));
    let mut channel = tunnel
        .open_comfy(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 32_100), deadline())
        .await
        .unwrap();
    channel.write_all(QUERY).await.unwrap();
    channel.shutdown().await.unwrap();
    let mut response = Vec::new();
    timeout_at(deadline(), channel.read_to_end(&mut response))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response, RESPONSE);
    drop(channel);
    assert_eq!(auth_count.load(Ordering::SeqCst), 1);
    assert_eq!(channels.load(Ordering::SeqCst), 1);
    tunnel.close(deadline()).await.unwrap();
    timeout_at(deadline(), task).await.unwrap().unwrap();
}

#[tokio::test]
async fn a_different_ssh_host_key_is_rejected_before_authentication() {
    let host = new_client_key().unwrap();
    let different_host = new_client_key().unwrap();
    let key = new_client_key().unwrap();
    let (config, handler, auth_count, channels) = fake_ssh(host, key.public_key().clone(), false);
    let (client, server) = tokio::io::duplex(64 * 1024);
    let client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
    let server = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
    let task = tokio::spawn(serve_ssh(server, config, handler));
    assert!(matches!(
        connect_transport(
            client,
            key,
            vec![different_host.public_key().clone()],
            deadline()
        )
        .await,
        Err(BridgeError::HostKeyMismatch)
    ));
    timeout_at(deadline(), task).await.unwrap().unwrap();
    assert_eq!(auth_count.load(Ordering::SeqCst), 0);
    assert_eq!(channels.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn preserves_the_numeric_direct_tcpip_refusal() {
    let host = new_client_key().unwrap();
    let trusted_key = host.public_key().clone();
    let key = new_client_key().unwrap();
    let (config, handler, _, channels) = fake_ssh(host, key.public_key().clone(), true);
    let (client, server) = tokio::io::duplex(64 * 1024);
    let client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
    let server = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
    let task = tokio::spawn(serve_ssh(server, config, handler));
    let tunnel = connect_transport(client, key, vec![trusted_key], deadline())
        .await
        .unwrap();
    assert!(matches!(
        tunnel
            .open_comfy(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 32_100), deadline())
            .await,
        Err(BridgeError::SshChannelRejected(2))
    ));
    assert_eq!(channels.load(Ordering::SeqCst), 1);
    tunnel.close(deadline()).await.unwrap();
    timeout_at(deadline(), task).await.unwrap().unwrap();
}
