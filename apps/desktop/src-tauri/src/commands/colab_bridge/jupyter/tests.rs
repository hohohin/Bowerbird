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

#[derive(Default)]
struct Fixture {
    files: std::collections::HashMap<String, String>,
    kernel: Option<Uuid>,
    calls: Vec<(Method, String)>,
    wrong_report: bool,
}

async fn wire(mut ws: WebSocket, state: Arc<Mutex<Fixture>>, scope: GuestScope, key: String) {
    let Message::Text(request) = ws.recv().await.unwrap().unwrap() else {
        panic!("expected Jupyter JSON")
    };
    let request: Value = serde_json::from_str(&request).unwrap();
    assert_eq!(request["header"]["version"], "5.3");
    assert_eq!(request["header"]["msg_type"], "execute_request");
    assert_eq!(request["content"]["store_history"], false);
    if request["content"]["allow_stdin"] == true {
        let request_id = Uuid::new_v4().to_string();
        assert!(!request.to_string().contains("synthetic-private-source"));
        assert_eq!(
            state.lock().unwrap().files[&scope.path(".bootstrap.py")],
            "fixed_fixture"
        );
        ws.send(Message::Text(
            json!({
                "header":{"msg_type":"input_request", "msg_id":request_id},
                "parent_header":request["header"], "channel":"stdin",
                "content":{"prompt":"bb-model-sources", "password":true}
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let Message::Text(reply) = ws.recv().await.unwrap().unwrap() else {
            panic!("expected private input")
        };
        let reply: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(reply["parent_header"]["msg_id"], request_id);
        assert_eq!(reply["header"]["msg_type"], "input_reply");
        assert_eq!(reply["content"]["value"], "synthetic-private-source");
        ws.send(Message::Text(
            json!({
                "header":{"msg_type":"execute_reply"}, "parent_header":request["header"],
                "channel":"shell", "content":{"status":"ok"}
            })
            .to_string(),
        ))
        .await
        .unwrap();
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
}

#[tokio::test]
async fn colab_collects_host_evidence_from_mock_jupyter_and_rejects_wrong_nonce() {
    let state = Arc::new(Mutex::new(Fixture::default()));
    let scope = GuestScope::new(Attempt::new());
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
                            assert_eq!(headers[TOKEN], "proxy-token-fixture");
                            assert_eq!(headers[header::ORIGIN], "https://fixture.colab.dev");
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
                        assert_eq!(request.headers()[TOKEN], "proxy-token-fixture");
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
    jupyter
        .execute(
            &scope,
            ".bootstrap.py",
            "fixed_fixture",
            Some("synthetic-private-source".into()),
            Instant::now() + Duration::from_secs(4),
        )
        .await
        .unwrap();
    assert!(state.lock().unwrap().kernel.is_none());
    task.abort();
}
