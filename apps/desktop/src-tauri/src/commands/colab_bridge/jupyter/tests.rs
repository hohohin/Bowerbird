use super::*;

use crate::commands::colab_api::Secret;
use crate::commands::colab_bridge::transport::HostKeyEvidence;
use axum::{
    body::to_bytes,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Request,
    },
    http::StatusCode,
    response::IntoResponse,
    Router,
};
use std::sync::{Arc, Mutex};

const STDIN_FIXTURE: &str = "synthetic-private-source";

#[derive(Default)]
struct Fixture {
    files: std::collections::HashMap<String, String>,
    kernel: Option<Uuid>,
    calls: Vec<(Method, String)>,
    wrong_report: bool,
    stdin_request: Option<Value>,
    idle_before_reply: Option<Duration>,
}

async fn send_execute_reply(ws: &mut WebSocket, parent: &Value, status: &str) {
    ws.send(Message::Text(
        json!({
            "header":{"msg_type":"execute_reply"}, "parent_header":parent,
            "channel":"shell", "content":{"status":status}
        })
        .to_string(),
    ))
    .await
    .unwrap();
}

async fn wire(mut ws: WebSocket, state: Arc<Mutex<Fixture>>, scope: GuestScope, key: String) {
    let Message::Text(request) = ws.recv().await.unwrap().unwrap() else {
        panic!("expected Jupyter JSON")
    };
    let request: Value = serde_json::from_str(&request).unwrap();
    assert_eq!(request["header"]["version"], "5.3");
    assert_eq!(request["header"]["msg_type"], "execute_request");
    assert_eq!(request["content"]["store_history"], false);
    let idle_before_reply = state.lock().unwrap().idle_before_reply;
    if let Some(delay) = idle_before_reply {
        let (_, frame) = tokio::join!(tokio::time::sleep(delay), ws.recv());
        assert!(
            matches!(frame, Some(Ok(Message::Ping(payload))) if payload.is_empty()),
            "expected a client keepalive Ping during the idle period"
        );
        send_execute_reply(&mut ws, &request["header"], "ok").await;
        // Keep the socket open until the client consumes the reply and disconnects.
        while let Some(Ok(_)) = ws.recv().await {}
        return;
    }
    if request["content"]["allow_stdin"] == true {
        assert!(!request.to_string().contains(STDIN_FIXTURE));
        let mut input_request = {
            let state = state.lock().unwrap();
            assert!(state.files[&scope.path(".bootstrap.py")] == "fixed_fixture");
            state.stdin_request.clone().unwrap()
        };
        input_request["parent_header"] = request["header"].clone();

        let ping = b"jupyter-stdin".to_vec();
        ws.send(Message::Ping(ping.clone())).await.unwrap();
        assert!(matches!(ws.recv().await, Some(Ok(Message::Pong(payload))) if payload == ping));
        ws.send(Message::Text(input_request.to_string()))
            .await
            .unwrap();
        let Some(Ok(Message::Text(reply))) = ws.recv().await else {
            // Rejected requests close the connection without a reply.
            return;
        };
        let reply: Value = serde_json::from_str(&reply).unwrap();
        assert!(reply["parent_header"]["msg_id"] == input_request["header"]["msg_id"]);
        assert!(reply["header"]["msg_type"] == "input_reply");
        assert!(reply["channel"] == "stdin");
        assert!(reply["content"]["value"] == STDIN_FIXTURE);
        send_execute_reply(&mut ws, &request["header"], "ok").await;
        return;
    }
    assert_eq!(request["content"]["allow_stdin"], false);
    assert!(request["content"]["code"]
        .as_str()
        .unwrap()
        .contains(&format!("/{}", scope.path(".host.py"))));

    let (kind, blob) = key.split_once(' ').unwrap();
    {
        let mut state = state.lock().unwrap();
        let script = &state.files[&scope.path(".host.py")];
        assert!(script.contains("O_NOFOLLOW") && script.contains("O_NONBLOCK"));
        assert!(script.contains("ssh_host_ed25519_key.pub"));
        assert!(!script.contains("proxy-token-fixture"));
        let mut report = scope.binding();
        report["origin"] = "https://fixture.colab.dev".into();
        if state.wrong_report {
            report["nonce"] = "old_nonce".into();
        }
        report["keys"] = json!([[kind, blob]]);
        state
            .files
            .insert(scope.path(".host.json"), report.to_string());
    }
    // An execute reply owned by another request must be ignored.
    for (parent, status) in [
        (json!({"msg_id":"unrelated"}), "error"),
        (request["header"].clone(), "ok"),
    ] {
        send_execute_reply(&mut ws, &parent, status).await;
    }
}

async fn start_mock_jupyter(
    state: &Arc<Mutex<Fixture>>,
    scope: &GuestScope,
) -> (Jupyter, ConnectionInfo, tokio::task::JoinHandle<()>) {
    let key =
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
    let public = key.public_key().to_openssh().unwrap();
    let router = {
        let (mirror, scope) = (state.clone(), scope.clone());
        Router::new()
            .route(
                "/mount/deep/api/kernels/:id/channels",
                axum::routing::get(
                    move |ws: WebSocketUpgrade,
                          req: axum::extract::OriginalUri,
                          headers: header::HeaderMap| {
                        let (state, scope, public) =
                            (mirror.clone(), scope.clone(), public.clone());
                        async move {
                            let kernel = state.lock().unwrap().kernel.unwrap();
                            assert_eq!(
                                req.0.path(),
                                format!("/mount/deep/api/kernels/{kernel}/channels")
                            );
                            assert!(req.0.query().unwrap().starts_with("session_id="));
                            assert!(headers[TOKEN] == "proxy-token-fixture");
                            assert!(headers[header::ORIGIN] == "https://fixture.colab.dev");
                            ws.on_upgrade(move |ws| wire(ws, state, scope, public))
                        }
                    },
                ),
            )
            .fallback({
                let state = state.clone();
                move |request: Request| {
                    let state = state.clone();
                    async move {
                        let path = request
                            .uri()
                            .path()
                            .strip_prefix("/mount/deep/")
                            .unwrap()
                            .to_owned();
                        assert!(request.headers()[TOKEN] == "proxy-token-fixture");
                        assert!(request.uri().query().is_none());
                        let method = request.method().clone();
                        let body = to_bytes(request.into_body(), API_LIMIT).await.unwrap();
                        let mut state = state.lock().unwrap();
                        state.calls.push((method.clone(), path.clone()));
                        match (
                            method,
                            path.split('/').take(2).collect::<Vec<_>>().as_slice(),
                        ) {
                            (Method::GET, ["api", "status"]) => StatusCode::OK.into_response(),
                            (Method::POST, ["api", "kernels"]) => {
                                let id = Uuid::new_v4();
                                state.kernel = Some(id);
                                (
                                    StatusCode::CREATED,
                                    json!({"id":id.to_string()}).to_string(),
                                )
                                    .into_response()
                            }
                            (Method::DELETE, ["api", "kernels"]) => {
                                assert_eq!(
                                    path,
                                    format!("api/kernels/{}", state.kernel.take().unwrap())
                                );
                                StatusCode::NO_CONTENT.into_response()
                            }
                            (Method::PUT, ["api", "contents"]) => {
                                let body: Value = serde_json::from_slice(&body).unwrap();
                                state.files.insert(
                                    path["api/contents/".len()..].to_owned(),
                                    body["content"].as_str().unwrap().to_owned(),
                                );
                                StatusCode::CREATED.into_response()
                            }
                            (Method::DELETE, ["api", "contents"]) => {
                                state.files.remove(&path["api/contents/".len()..]);
                                StatusCode::NO_CONTENT.into_response()
                            }
                            (Method::GET, ["files", ..]) => {
                                match state.files.get(&path["files/".len()..]) {
                                    Some(content) => content.clone().into_response(),
                                    None => StatusCode::NOT_FOUND.into_response(),
                                }
                            }
                            _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
                        }
                    }
                }
            })
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let connection = ConnectionInfo {
        url: Url::parse("https://fixture.colab.dev/mount/deep").unwrap(),
        token: Secret::new("proxy-token-fixture".into()).unwrap(),
        expires_at: Utc::now() + chrono::TimeDelta::minutes(10),
    };
    let mut jupyter = Jupyter::with_http(
        &connection,
        colab_origin(&connection.url).unwrap(),
        websocket::client_builder().no_proxy().build().unwrap(),
    )
    .unwrap();
    jupyter.base = Url::parse(&format!("http://{address}/mount/deep/")).unwrap();
    (jupyter, connection, task)
}

#[tokio::test]
async fn colab_collects_host_evidence_from_mock_jupyter_and_rejects_wrong_nonce() {
    let state = Arc::new(Mutex::new(Fixture::default()));
    let scope = GuestScope::new(Attempt::new());
    let (jupyter, connection, task) = start_mock_jupyter(&state, &scope).await;
    assert!(jupyter.request(Method::GET, "/api/status").is_err());
    let first = HostKeyEvidence::collect_from(&jupyter, &scope, &connection)
        .await
        .unwrap();
    let second = HostKeyEvidence::collect_from(&jupyter, &scope, &connection)
        .await
        .unwrap();
    assert!(first.same_keys(&second));
    state.lock().unwrap().wrong_report = true;
    assert!(matches!(
        HostKeyEvidence::collect_from(&jupyter, &scope, &connection).await,
        Err(BridgeError::HostEvidenceMismatch)
    ));
    assert!(state.lock().unwrap().kernel.is_none());
    task.abort();
}

#[tokio::test]
async fn colab_replies_to_valid_stdin_requests_and_rejects_invalid_ones() {
    let state = Arc::new(Mutex::new(Fixture::default()));
    let scope = GuestScope::new(Attempt::new());
    let (jupyter, _, task) = start_mock_jupyter(&state, &scope).await;
    let uuid = Uuid::new_v4();
    let prompt = "bb-model-sources";
    let cases = [
        ("ipykernel ID", format!("{uuid}_42_1"), true, prompt, true),
        ("standard UUID", uuid.to_string(), true, prompt, true),
        ("128-byte ID", "a-_.".repeat(32), true, prompt, true),
        ("empty ID", String::new(), true, prompt, false),
        ("whitespace ID", " \t".into(), true, prompt, false),
        ("129-byte ID", "a".repeat(129), true, prompt, false),
        (
            "invalid ID character",
            "invalid/id".into(),
            true,
            prompt,
            false,
        ),
        (
            "non-password request",
            uuid.to_string(),
            false,
            prompt,
            false,
        ),
        ("unexpected prompt", uuid.to_string(), true, "other", false),
    ];

    for (case, msg_id, password, prompt, valid) in cases {
        state.lock().unwrap().stdin_request = Some(json!({
            "header":{"msg_type":"input_request", "msg_id":msg_id},
            "channel":"stdin", "content":{"prompt":prompt, "password":password}
        }));
        let result = jupyter
            .execute(
                &scope,
                ".bootstrap.py",
                "fixed_fixture",
                Some(STDIN_FIXTURE.into()),
                Instant::now() + Duration::from_secs(4),
            )
            .await;
        if valid {
            assert!(result.is_ok(), "{case} should complete: {result:?}");
        } else {
            assert!(
                matches!(result, Err(BridgeError::JupyterProtocol)),
                "{case} should fail immediately with JupyterProtocol: {result:?}"
            );
        }
        assert!(state.lock().unwrap().kernel.is_none());
    }
    task.abort();
}

#[tokio::test]
async fn colab_sends_keepalive_ping_while_waiting_for_execute_reply() {
    let state = Arc::new(Mutex::new(Fixture {
        idle_before_reply: Some(Duration::from_millis(120)),
        ..Fixture::default()
    }));
    let scope = GuestScope::new(Attempt::new());
    let (mut jupyter, _, task) = start_mock_jupyter(&state, &scope).await;
    jupyter.keepalive = Duration::from_millis(25);

    jupyter
        .execute(
            &scope,
            ".bootstrap.py",
            "fixed_fixture",
            None,
            Instant::now() + Duration::from_secs(4),
        )
        .await
        .unwrap();

    assert!(state.lock().unwrap().kernel.is_none());
    task.abort();
}
