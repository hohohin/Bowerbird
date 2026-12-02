use super::*;

use axum::{
    body::{to_bytes, Body},
    extract::{ws::WebSocketUpgrade, Request},
    http::StatusCode,
    response::{IntoResponse, Response},
    Router,
};
use futures_util::{stream, SinkExt, StreamExt};
use reqwest::Method;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::{net::TcpStream, sync::Notify};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};

#[derive(Clone, Copy)]
struct LocalComfy(std::net::SocketAddr);

impl Tunnel for LocalComfy {
    fn open(&self, _: SocketAddrV4, _: Instant) -> Pending<'_, Channel> {
        Box::pin(async {
            TcpStream::connect(self.0)
                .await
                .map(|io| Box::new(io) as Channel)
                .map_err(|_| BridgeError::SshChannel)
        })
    }
}

fn later() -> DateTime<Utc> {
    Utc::now() + chrono::TimeDelta::hours(1)
}

async fn local_comfy(router: Router) -> (LocalComfy, JoinHandle<()>) {
    let listener = bind([0]).await.unwrap();
    let address = listener.local_addr().unwrap();
    (
        LocalComfy(address),
        tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        }),
    )
}

async fn local_bridge(tunnel: LocalComfy, reconnect: Box<Reconnect>) -> Bridge {
    Bridge::serve(
        Attempt::new(),
        bind([0]).await.unwrap(),
        Generation::new(later(), tunnel),
        reconnect,
    )
    .unwrap()
}

fn no_reconnect(_: Option<[u8; 32]>) -> Pending<'static, Generation> {
    Box::pin(async { panic!("refresh was not expected") })
}

pub(in crate::commands) async fn test_bridge(attempt: Attempt) -> Bridge {
    let (upstream, task) = local_comfy(Router::new()).await;
    task.abort();
    Bridge::serve(
        attempt,
        bind([0]).await.unwrap(),
        Generation::new(later(), upstream),
        Box::new(no_reconnect),
    )
    .unwrap()
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(8))
        .build()
        .unwrap()
}

fn authorized(
    http: &reqwest::Client,
    bridge: &BridgeAccess,
    method: Method,
    path: &str,
) -> reqwest::RequestBuilder {
    http.request(method, format!("{}{path}", bridge.endpoint))
        .header(AUTH_HEADER, bridge.auth.clone())
}

#[tokio::test]
async fn colab_binds_next_port_and_errors_when_all_are_occupied() {
    let taken = bind([18288]).await.unwrap();
    let next = bind(PORTS).await.unwrap();
    assert_eq!(next.local_addr().unwrap().to_string(), "127.0.0.1:18289");
    let rest = futures_util::future::join_all((18290..=18295).map(|port| bind([port]))).await;
    let _rest: Vec<_> = rest.into_iter().map(Result::unwrap).collect();
    assert!(matches!(bind(PORTS).await, Err(BridgeError::PortInUse)));
    drop(taken);
    assert_eq!(
        bind(PORTS).await.unwrap().local_addr().unwrap().port(),
        18288
    );
}

#[tokio::test]
async fn colab_proxy_validates_loopback_identity_routes_and_strips_credentials() {
    let upstream = Router::new().fallback(|r: Request| async move {
        let expected = r.uri().path().to_owned();
        for name in [
            AUTH_HEADER.as_str(),
            "authorization",
            "cookie",
            "proxy-authorization",
            "x-remove-me",
            "forwarded",
            "x-colab-runtime-proxy-token",
            "origin",
        ] {
            assert!(!r.headers().contains_key(name));
        }
        assert_eq!(r.headers()["host"], "127.0.0.1:8188");
        ([("set-cookie", "should-not-leave")], expected)
    });
    let (upstream, task) = local_comfy(upstream).await;
    let bridge = local_bridge(upstream, Box::new(no_reconnect)).await;
    let access = bridge.access();
    let http = client();
    assert_eq!(
        http.get(format!("{}/queue", access.endpoint))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    for (key, value) in [("host", "localhost"), ("origin", "http://127.0.0.1")] {
        assert_eq!(
            authorized(&http, &access, Method::GET, "/queue")
                .header(key, value)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    for (method, path, expected) in [
        (Method::CONNECT, "/queue", 404),
        (Method::GET, "/", 404),
        (Method::POST, "/object_info", 405),
        (Method::GET, "/interrupt", 404),
        (Method::GET, "/history/%2fother", 404),
        (Method::GET, "/view?filename=../private&type=output", 400),
        (
            Method::GET,
            "/view?filename=a&subfolder=a%2F..%2Fprivate",
            400,
        ),
        (Method::GET, "/view?filename=a&filename=b", 400),
        (
            Method::GET,
            "/view?filename=a&next=https%3A%2F%2Fexample.test",
            400,
        ),
    ] {
        let result = authorized(&http, &access, method, path)
            .send()
            .await
            .unwrap();
        assert_eq!(result.status().as_u16(), expected, "{path}");
    }
    for (method, path) in [
        (Method::GET, "/object_info"),
        (Method::GET, "/object_info/KSampler"),
        (Method::GET, "/system_stats"),
        (Method::GET, "/queue"),
        (Method::GET, "/history"),
        (Method::GET, "/history/prompt-1"),
        (Method::POST, "/api/jobs/prompt-1/cancel"),
        (Method::POST, "/free"),
    ] {
        let response = authorized(&http, &access, method, path)
            .header("connection", "x-remove-me")
            .header("x-remove-me", "do-not-forward")
            .header("authorization", "synthetic")
            .header("cookie", "synthetic")
            .header("proxy-authorization", "synthetic")
            .header("x-colab-runtime-proxy-token", "synthetic")
            .header("forwarded", "synthetic")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{path}");
        assert!(!response.headers().contains_key("set-cookie"));
        assert_eq!(response.text().await.unwrap(), path);
    }
    bridge.stop().await;
    assert!(http
        .get(format!("{}/queue", access.endpoint))
        .send()
        .await
        .is_err());
    task.abort();
}

#[tokio::test]
async fn colab_streams_multipart_audio_and_cancels_view_when_local_reader_drops() {
    let first = Arc::new(Notify::new());
    let seen = first.clone();
    let cancelled = Arc::new(Notify::new());
    let view = cancelled.clone();
    const HEAD: &[u8] = b"--unit\r\nContent-Disposition: form-data; name=\"image\"; filename=\"ref.wav\"\r\nContent-Type: audio/wav\r\n\r\n";
    const TAIL: &[u8] = b"RIFFfakeaudio\r\n--unit--\r\n";
    struct NotifyOnDrop(Arc<Notify>);
    impl Drop for NotifyOnDrop {
        fn drop(&mut self) {
            self.0.notify_one();
        }
    }
    let (upstream, task) = local_comfy(Router::new().fallback(move |r: Request| {
        let (seen, view) = (seen.clone(), view.clone());
        async move {
            if r.uri().path() == "/upload/image" {
                assert_eq!(
                    r.headers()["content-type"],
                    "multipart/form-data; boundary=unit"
                );
                let mut stream = r.into_body().into_data_stream();
                let first = stream.next().await.unwrap().unwrap();
                assert_eq!(&first[..], HEAD);
                seen.notify_one();
                let mut all = first.to_vec();
                while let Some(bytes) = stream.next().await {
                    all.extend_from_slice(&bytes.unwrap());
                }
                assert_eq!(all, [HEAD, TAIL].concat());
                return StatusCode::OK.into_response();
            }
            assert_eq!(
                r.uri().query(),
                Some("filename=frame+1.png&subfolder=own%2Foutputs&type=output")
            );
            let guard = NotifyOnDrop(view);
            let first = stream::once(async {
                Ok::<_, std::io::Error>(bytes::Bytes::from_static(b"frame"))
            });
            let rest = stream::once(async move {
                let _guard = guard;
                std::future::pending().await
            });
            Response::new(Body::from_stream(first.chain(rest)))
        }
    }))
    .await;
    let bridge = local_bridge(upstream, Box::new(no_reconnect)).await;
    let access = bridge.access();
    let http = client();
    let chunks = stream::once(async { Ok::<_, std::io::Error>(bytes::Bytes::from_static(HEAD)) })
        .chain(stream::once(async move {
            first.notified().await;
            Ok(bytes::Bytes::from_static(TAIL))
        }));
    let response = authorized(&http, &access, Method::POST, "/upload/image")
        .header("content-type", "multipart/form-data; boundary=unit")
        .body(reqwest::Body::wrap_stream(chunks))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let mut response = authorized(
        &http,
        &access,
        Method::GET,
        "/view?filename=frame+1.png&subfolder=own%2Foutputs&type=output",
    )
    .send()
    .await
    .unwrap();
    assert_eq!(response.chunk().await.unwrap().unwrap(), "frame");
    drop(response);
    tokio::time::timeout(Duration::from_secs(5), cancelled.notified())
        .await
        .unwrap();
    bridge.stop().await;
    task.abort();
}

#[tokio::test]
async fn colab_comfy_ws_preserves_frames_and_reconnects_to_the_same_history() {
    use axum::extract::ws::Message as Ws;
    let router = Router::new()
        .route(
            "/ws",
            axum::routing::get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(|mut peer| async move {
                    while let Some(Ok(message)) = peer.recv().await {
                        match message {
                            Ws::Text(_) | Ws::Binary(_) => peer.send(message).await.unwrap(),
                            Ws::Close(_) => break,
                            _ => (),
                        }
                    }
                })
            }),
        )
        .route(
            "/history/prompt-1",
            axum::routing::get(|| async { "already-submitted" }),
        );
    let (upstream, task) = local_comfy(router).await;
    let bridge = local_bridge(upstream, Box::new(no_reconnect)).await;
    let access = bridge.access();
    for _ in 0..2 {
        let endpoint = access.endpoint.replacen("http:", "ws:", 1);
        let mut request = format!("{endpoint}/ws?clientId=same-client")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert(AUTH_HEADER, access.auth.clone());
        let (mut ws, _) = connect_async(request).await.unwrap();
        for frame in [
            Message::Text("prompt-1".into()),
            Message::Binary(vec![5, 2, 4]),
        ] {
            ws.send(frame.clone()).await.unwrap();
            assert_eq!(ws.next().await.unwrap().unwrap(), frame);
        }
        ws.close(None).await.unwrap();
        let history = authorized(&client(), &access, Method::GET, "/history/prompt-1")
            .send()
            .await
            .unwrap();
        assert_eq!(history.text().await.unwrap(), "already-submitted");
    }
    bridge.stop().await;
    task.abort();
}

#[tokio::test]
async fn colab_refresh_is_single_flight_and_retries_reads_but_never_prompt() {
    let arrived = Arc::new(Notify::new());
    let switched = Arc::new(Notify::new());
    let queued = arrived.clone();
    let gate = switched.clone();
    let counts = Arc::new(AtomicUsize::new(0));
    let posts = counts.clone();
    let old_reads = Arc::new(AtomicUsize::new(0));
    let waiting_reads = old_reads.clone();
    let (old, old_task) = local_comfy(Router::new().fallback(move |request: Request| {
        let (queued, gate, posts) = (queued.clone(), gate.clone(), posts.clone());
        let waiting_reads = waiting_reads.clone();
        async move {
            match request.uri().path() {
                "/system_stats" => return "old".into_response(),
                "/history/original" => {
                    let wait = gate.notified();
                    waiting_reads.fetch_add(1, Ordering::SeqCst);
                    wait.await;
                }
                "/prompt" => {
                    let bytes = to_bytes(request.into_body(), 4 * 1024).await.unwrap();
                    assert_eq!(bytes, r#"{"prompt_id":"original"}"#);
                    posts.fetch_add(1, Ordering::SeqCst);
                    let wait = gate.notified();
                    queued.notify_one();
                    wait.await;
                }
                _ => panic!("unexpected request"),
            };
            StatusCode::UNAUTHORIZED.into_response()
        }
    }))
    .await;
    let (new, new_task) = local_comfy(Router::new().fallback(|r: Request| async move {
        match r.uri().path() {
            "/history/original" => "found",
            "/system_stats" => "new",
            _ => panic!("unexpected request"),
        }
    }))
    .await;
    let refreshes = Arc::new(AtomicUsize::new(0));
    let refreshed = refreshes.clone();
    let allow_refresh = Arc::new(Notify::new());
    let start_refresh = allow_refresh.clone();
    let (expiry, test_lead) = (chrono::TimeDelta::minutes(4), Duration::from_secs(4));
    let bridge = Bridge::serve(
        Attempt::new(),
        bind([0]).await.unwrap(),
        Generation::new(Utc::now() + expiry, old),
        Box::new(move |_| {
            let (allow, count) = (start_refresh.clone(), refreshed.clone());
            Box::pin(async move {
                count.fetch_add(1, Ordering::SeqCst);
                allow.notified().await;
                Ok(Generation::new(later(), new))
            })
        }),
    )
    .unwrap();
    let access = bridge.access();
    let client = client();
    let prompt = tokio::spawn(
        authorized(&client, &access, Method::POST, "/prompt")
            .body(r#"{"prompt_id":"original"}"#)
            .send(),
    );
    arrived.notified().await;
    // Open in-flight reads on the old generation before its lease is replaced.
    let reads: Vec<_> = (0..3)
        .map(|_| {
            tokio::spawn(authorized(&client, &access, Method::GET, "/history/original").send())
        })
        .collect();
    tokio::time::timeout(test_lead, async {
        while refreshes.load(Ordering::SeqCst) != 1 || old_reads.load(Ordering::SeqCst) != 3 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    allow_refresh.notify_one();
    tokio::time::timeout(test_lead, async {
        loop {
            let body = authorized(&client, &access, Method::GET, "/system_stats")
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap();
            if body == "new" {
                break;
            }
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    switched.notify_waiters();
    assert_eq!(prompt.await.unwrap().unwrap().status(), 401);
    for read in reads {
        assert_eq!(read.await.unwrap().unwrap().text().await.unwrap(), "found");
    }
    assert_eq!(refreshes.load(Ordering::SeqCst), 1);
    assert_eq!(counts.load(Ordering::SeqCst), 1);
    bridge.stop().await;
    old_task.abort();
    new_task.abort();
}

#[tokio::test]
async fn colab_expired_generation_shares_one_renewal_across_parallel_gets() {
    let (remote, task) = local_comfy(Router::new().fallback(|| async { "original-runtime" })).await;
    let calls = Arc::new(AtomicUsize::new(0));
    let amount = calls.clone();
    let bridge = Bridge::serve(
        Attempt::new(),
        bind([0]).await.unwrap(),
        Generation::new(Utc::now() - chrono::TimeDelta::seconds(1), remote),
        Box::new(move |_| {
            let amount = amount.clone();
            Box::pin(async move {
                amount.fetch_add(1, Ordering::SeqCst);
                sleep(Duration::from_millis(100)).await;
                Ok(Generation::new(later(), remote))
            })
        }),
    )
    .unwrap();
    let (access, http) = (bridge.access(), client());
    let reads = (0..8).map(|_| authorized(&http, &access, Method::GET, "/history/original").send());
    for response in futures_util::future::join_all(reads).await {
        assert_eq!(response.unwrap().text().await.unwrap(), "original-runtime");
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    bridge.stop().await;
    task.abort();
}

pub(super) fn tls_fixture() -> (reqwest::Certificate, tokio_rustls::TlsAcceptor) {
    use tokio_rustls::rustls::{crypto::ring, pki_types::PrivatePkcs8KeyDer, ServerConfig};
    let rcgen::CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(["fixture.colab.dev".to_string()]).unwrap();
    let config = ServerConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.der().clone()],
            PrivatePkcs8KeyDer::from(signing_key.serialize_der()).into(),
        )
        .unwrap();
    (
        reqwest::Certificate::from_der(cert.der()).unwrap(),
        tokio_rustls::TlsAcceptor::from(Arc::new(config)),
    )
}
