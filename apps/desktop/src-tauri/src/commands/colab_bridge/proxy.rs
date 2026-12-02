use std::{
    net::{SocketAddr, SocketAddrV4},
    sync::Arc,
    time::Duration,
};

use axum::{
    body::Body,
    extract::{
        ws::{Message as LocalMessage, WebSocket, WebSocketUpgrade},
        ConnectInfo, FromRequestParts, State,
    },
    http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode, Uri},
    response::{IntoResponse, Response},
    Router,
};
use futures_util::{stream, SinkExt, StreamExt};
use http_body_util::BodyExt;
use hyper_util::rt::TokioIo;
use tokio::{
    task::JoinHandle,
    time::{timeout_at, Instant},
};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

use super::{redacted_io, wait_stopped, BridgeError, Channel, Generation, Shared, AUTH_HEADER};

const UPSTREAM: &str = "127.0.0.1:8188";
const OPEN_BUDGET: Duration = Duration::from_secs(15);
const HTTP_BUDGET: Duration = Duration::from_secs(300);
const WS_LIMIT: usize = 8 * 1024 * 1024;

pub(super) fn router(shared: Arc<Shared>) -> Router {
    Router::new().fallback(dispatch).with_state(shared)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Route {
    Read,
    Write,
    View,
    WebSocket,
}

impl Route {
    fn parse(method: &Method, uri: &Uri) -> Result<(Self, Uri), StatusCode> {
        use StatusCode as Status;
        if uri.scheme().is_some() || uri.authority().is_some() {
            return Err(Status::NOT_FOUND);
        }
        let path = uri.path();
        let (expected, route) = match path {
            "/object_info" | "/system_stats" | "/queue" | "/history" => (Method::GET, Self::Read),
            "/view" => (Method::GET, Self::View),
            "/ws" => (Method::GET, Self::WebSocket),
            "/upload/image" | "/prompt" | "/free" => (Method::POST, Self::Write),
            _ => {
                if let Some(id) = path
                    .strip_prefix("/history/")
                    .or_else(|| path.strip_prefix("/object_info/"))
                {
                    if segment(id) {
                        (Method::GET, Self::Read)
                    } else {
                        return Err(Status::NOT_FOUND);
                    }
                } else if path
                    .strip_prefix("/api/jobs/")
                    .and_then(|tail| tail.strip_suffix("/cancel"))
                    .is_some_and(segment)
                {
                    (Method::POST, Self::Write)
                } else {
                    return Err(Status::NOT_FOUND);
                }
            }
        };
        if *method != expected {
            return Err(Status::METHOD_NOT_ALLOWED);
        }
        if method == Method::GET && uri.query().is_some_and(|query| query.len() > 8192) {
            return Err(Status::BAD_REQUEST);
        }
        let mut target = path.to_owned();
        match (route, uri.query()) {
            (Self::View, Some(query)) => {
                let checked = view_query(query).ok_or(Status::BAD_REQUEST)?;
                target.push('?');
                target.push_str(&checked);
            }
            (Self::View, None) => return Err(Status::BAD_REQUEST),
            (Self::WebSocket, Some(query)) => {
                let id = query
                    .strip_prefix("clientId=")
                    .filter(|id| id.len() <= 128 && segment(id))
                    .ok_or(Status::BAD_REQUEST)?;
                target.push_str("?clientId=");
                target.push_str(id);
            }
            (_, Some(_)) => return Err(Status::BAD_REQUEST),
            _ => (),
        }
        Ok((route, target.parse().map_err(|_| Status::BAD_REQUEST)?))
    }

    fn retryable(self) -> bool {
        matches!(self, Self::Read | Self::View)
    }
}

fn segment(value: &str) -> bool {
    !matches!(value, "" | "." | "..")
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~'))
}

fn file_segment(value: &str) -> bool {
    !matches!(value, "" | "." | "..")
        && value.trim() == value
        && !value.ends_with('.')
        && !value
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '%'))
}

fn view_query(raw: &str) -> Option<String> {
    // Decode once, validate storage-relative names, then build a fresh query.
    let mut fields = [false; 3];
    let mut original = reqwest::Url::parse("http://127.0.0.1/").ok()?;
    original.set_query(Some(raw));
    let mut checked = reqwest::Url::parse("http://127.0.0.1/").ok()?;
    for (key, value) in original.query_pairs() {
        let index = match key.as_ref() {
            "filename" if file_segment(&value) => 0,
            "subfolder" if value.is_empty() || value.split('/').all(file_segment) => 1,
            "type" if matches!(value.as_ref(), "input" | "output" | "temp") => 2,
            _ => return None,
        };
        if std::mem::replace(&mut fields[index], true) || value.contains('\u{fffd}') {
            return None;
        }
        checked.query_pairs_mut().append_pair(&key, &value);
    }
    fields[0].then(|| checked.query().unwrap_or_default().to_owned())
}

#[derive(Clone)]
struct RequestHead {
    method: Method,
    uri: Uri,
    headers: HeaderMap,
}

async fn dispatch(
    State(shared): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request<Body>,
) -> Response {
    let mut stopped = shared.stop.subscribe();
    if *stopped.borrow() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let headers = request.headers();
    if !only_header(headers, header::HOST, &shared.host) || headers.contains_key(header::ORIGIN) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(auth) = headers.get(&AUTH_HEADER) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if headers.get_all(&AUTH_HEADER).iter().count() != 1
        || !constant_time_eq(auth.as_bytes(), shared.auth.as_bytes())
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let SocketAddr::V4(peer) = peer else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let (route, target) = match Route::parse(request.method(), request.uri()) {
        Ok(value) => value,
        Err(status) => return status.into_response(),
    };
    let response = tokio::select! {
        biased;
        _ = wait_stopped(&mut stopped) => Err(BridgeError::Stopped),
        response = forward(shared, peer, request, route, target) => response,
    };
    response.unwrap_or_else(|error| {
        match error {
            BridgeError::Stopped | BridgeError::CredentialExpired => {
                StatusCode::SERVICE_UNAVAILABLE
            }
            BridgeError::Timeout => StatusCode::GATEWAY_TIMEOUT,
            _ => StatusCode::BAD_GATEWAY,
        }
        .into_response()
    })
}

fn only_header(headers: &HeaderMap, name: header::HeaderName, expected: &HeaderValue) -> bool {
    let mut values = headers.get_all(name).iter();
    values.next() == Some(expected) && values.next().is_none()
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    #[allow(deprecated)] // Ring's audited comparison for equal-length random credentials.
    ring::constant_time::verify_slices_are_equal(left, right).is_ok()
}

async fn forward(
    shared: Arc<Shared>,
    peer: SocketAddrV4,
    request: Request<Body>,
    route: Route,
    uri: Uri,
) -> Result<Response, BridgeError> {
    let mut generation = shared.current();
    let already_expired = generation.expires <= chrono::Utc::now();
    if already_expired {
        if route.retryable() {
            generation = shared.renew(&generation).await?;
        } else {
            return Err(BridgeError::CredentialExpired);
        }
    }
    let (mut parts, body) = request.into_parts();
    if route == Route::WebSocket {
        let ws = match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
            Ok(ws) => ws,
            Err(rejection) => return Ok(rejection.into_response()),
        };
        return forward_ws(shared, generation, peer, uri, ws).await;
    }
    if route == Route::Write
        && uri.path() == "/upload/image"
        && !parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|mime| {
                mime.starts_with("multipart/form-data;") && mime.contains("boundary=")
            })
    {
        return Ok(StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response());
    }

    strip_headers(&mut parts.headers);
    if route.retryable() {
        parts.headers.remove(header::CONTENT_LENGTH);
        parts.headers.remove(header::EXPECT);
    }
    parts
        .headers
        .insert(header::HOST, HeaderValue::from_static(UPSTREAM));
    let head = RequestHead {
        method: parts.method,
        uri,
        headers: parts.headers,
    };
    let outgoing = if route.retryable() {
        Body::empty()
    } else {
        body
    };
    let end = Instant::now() + HTTP_BUDGET;
    let result = send_http(&generation, peer, head.clone(), outgoing, end, &shared).await;
    // A guest HTTP 401/404 alone is an application response. Retry only when the
    // old lease has expired or the same owned runtime already has a new tunnel.
    let rejected = result
        .as_ref()
        .is_ok_and(|response| matches!(response.status().as_u16(), 401 | 404))
        || matches!(
            result,
            Err(BridgeError::SshChannel
                | BridgeError::UpstreamHttp
                | BridgeError::CredentialExpired)
        );
    if route.retryable() && !already_expired && rejected {
        let active = shared.current();
        let changed = !Arc::ptr_eq(&generation, &active);
        if changed || generation.expires <= chrono::Utc::now() {
            drop(result);
            let next = if changed {
                active
            } else {
                shared.renew(&generation).await?
            };
            return send_http(&next, peer, head, Body::empty(), end, &shared).await;
        }
    }
    result
}

fn strip_headers(headers: &mut HeaderMap) {
    let nominated: Vec<_> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|value| header::HeaderName::from_bytes(value.trim().as_bytes()).ok())
        .collect();
    for name in nominated {
        headers.remove(name);
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-connection",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "authorization",
        "cookie",
        "set-cookie",
        "location",
        "origin",
        "forwarded",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "x-colab-runtime-proxy-token",
        "x-colab-ssh-pubkey",
        AUTH_HEADER.as_str(),
    ] {
        headers.remove(name);
    }
}

struct HttpDriver(JoinHandle<()>);

impl Drop for HttpDriver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn send_http(
    generation: &Arc<Generation>,
    peer: SocketAddrV4,
    head: RequestHead,
    body: Body,
    end: Instant,
    shared: &Shared,
) -> Result<Response, BridgeError> {
    let until = end.min(Instant::now() + OPEN_BUDGET);
    let mut retired = generation.stop.subscribe();
    let mut stopped = shared.stop.subscribe();
    let (response, driver) = tokio::select! {
        biased;
        _ = wait_stopped(&mut retired) => return Err(BridgeError::CredentialExpired),
        _ = wait_stopped(&mut stopped) => return Err(BridgeError::Stopped),
        result = timeout_at(end, async {
            let channel = generation.tunnel.open(peer, until).await?;
            let (mut sender, connection) = timeout_at(until, hyper::client::conn::http1::handshake(TokioIo::new(channel)))
                .await.map_err(|_| BridgeError::Timeout)?
                .map_err(|_| BridgeError::UpstreamHttp)?;
            let driver = HttpDriver(tokio::spawn(redacted_io(async move { let _ = connection.await; })));
            let mut request = Request::new(body);
            *request.method_mut() = head.method;
            *request.uri_mut() = head.uri;
            *request.headers_mut() = head.headers;
            let response = sender.send_request(request).await.map_err(|_| BridgeError::UpstreamHttp)?;
            Ok::<_, BridgeError>((response, driver))
        }) => result.map_err(|_| BridgeError::Timeout)??,
    };
    let (mut parts, body) = response.into_parts();
    strip_headers(&mut parts.headers);
    let body = Body::from_stream(stream::unfold(
        Some((body, driver, stopped, retired)),
        move |state| async move {
            let (mut body, driver, mut stopped, mut retired) = state?;
            loop {
                let frame = tokio::select! {
                    biased;
                    _ = wait_stopped(&mut stopped) => return Some((Err(BridgeError::Stopped), None)),
                    _ = wait_stopped(&mut retired) => return Some((Err(BridgeError::CredentialExpired), None)),
                    result = timeout_at(end, body.frame()) => match result {
                        Ok(frame) => frame?,
                        Err(_) => return Some((Err(BridgeError::Timeout), None)),
                    },
                };
                match frame {
                    Ok(frame) => {
                        if let Ok(bytes) = frame.into_data() {
                            return Some((Ok(bytes), Some((body, driver, stopped, retired))));
                        }
                    }
                    Err(_) => return Some((Err(BridgeError::UpstreamHttp), None)),
                }
            }
        },
    ));
    Ok(Response::from_parts(parts, body))
}

async fn forward_ws(
    shared: Arc<Shared>,
    generation: Arc<Generation>,
    peer: SocketAddrV4,
    uri: Uri,
    upgrade: WebSocketUpgrade,
) -> Result<Response, BridgeError> {
    let mut retired = generation.stop.subscribe();
    let mut stopped = shared.stop.subscribe();
    let until = Instant::now() + OPEN_BUDGET;
    let upstream = tokio::select! {
        biased;
        _ = wait_stopped(&mut retired) => return Err(BridgeError::CredentialExpired),
        _ = wait_stopped(&mut stopped) => return Err(BridgeError::Stopped),
        result = timeout_at(until, redacted_io(async {
            let channel = generation.tunnel.open(peer, until).await?;
            let mut config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
            config.max_frame_size = Some(WS_LIMIT);
            config.max_message_size = Some(WS_LIMIT);
            config.max_write_buffer_size = WS_LIMIT + 256 * 1024;
            let (stream, _) = tokio_tungstenite::client_async_with_config(
                format!("ws://{UPSTREAM}{uri}"), channel, Some(config),
            ).await.map_err(|_| BridgeError::UpstreamWebSocket)?;
            Ok::<_, BridgeError>(stream)
        })) => result.map_err(|_| BridgeError::Timeout)??,
    };
    Ok(upgrade
        .max_frame_size(WS_LIMIT)
        .max_message_size(WS_LIMIT)
        .max_write_buffer_size(WS_LIMIT + 256 * 1024)
        .on_upgrade(move |local| async move {
            tokio::select! {
                _ = wait_stopped(&mut stopped) => (),
                _ = wait_stopped(&mut retired) => (),
                _ = redacted_io(pump_messages(local, upstream)) => (),
            }
        }))
}

async fn pump_messages(local: WebSocket, upstream: WebSocketStream<Channel>) {
    let (mut local_out, mut local_in) = local.split();
    let (mut upstream_out, mut upstream_in) = upstream.split();
    let to_guest = async {
        while let Some(Ok(frame)) = local_in.next().await {
            let output = match frame {
                LocalMessage::Text(text) => Message::Text(text),
                LocalMessage::Binary(bytes) => Message::Binary(bytes),
                LocalMessage::Close(_) => break,
                _ => continue,
            };
            if upstream_out.send(output).await.is_err() {
                break;
            }
        }
    };
    let to_local = async {
        while let Some(Ok(frame)) = upstream_in.next().await {
            let output = match frame {
                Message::Text(text) => LocalMessage::Text(text),
                Message::Binary(bytes) => LocalMessage::Binary(bytes),
                Message::Close(_) => break,
                _ => continue,
            };
            if local_out.send(output).await.is_err() {
                break;
            }
        }
    };
    tokio::select! { _ = to_local => (), _ = to_guest => () }
}
