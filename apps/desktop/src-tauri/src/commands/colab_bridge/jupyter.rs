use std::time::Duration;

use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use reqwest::{header, Client, Method, StatusCode, Url};
use serde_json::{json, Value};
use tokio::time::{timeout_at, Instant};
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

use super::{
    redacted_io,
    transport::{colab_origin, websocket},
    BridgeError,
};
use crate::commands::colab_api::{Attempt, ConnectionInfo};

const TOKEN: &str = "x-colab-runtime-proxy-token";
const API_LIMIT: usize = 64 * 1024;
const REQUEST_BUDGET: Duration = Duration::from_secs(12);
const WS_KEEPALIVE: Duration = Duration::from_secs(30);

pub(crate) struct Jupyter {
    http: Client,
    base: Url,
    token: header::HeaderValue,
    origin: String,
    #[cfg(test)]
    keepalive: Duration,
}

#[derive(Clone)]
pub(crate) struct GuestScope {
    pub(crate) attempt: Attempt,
    pub(crate) nonce: Uuid,
}

impl GuestScope {
    pub(crate) fn new(attempt: Attempt) -> Self {
        Self {
            attempt,
            nonce: Uuid::new_v4(),
        }
    }

    fn stem(&self) -> String {
        format!("bb-colab-{}", self.nonce.simple())
    }

    pub(crate) fn binding(&self) -> Value {
        json!({"runtime": self.attempt.name(), "nonce": self.nonce.simple().to_string()})
    }

    fn path(&self, suffix: &str) -> String {
        format!("content/{}{suffix}", self.stem())
    }
}

impl Jupyter {
    pub(crate) fn new(connection: &ConnectionInfo) -> Result<Self, BridgeError> {
        let origin = colab_origin(&connection.url)?;
        let http = websocket::client_builder()
            .https_only(true)
            .build()
            .map_err(|_| BridgeError::Configuration)?;
        Self::with_http(connection, origin, http)
    }

    fn with_http(
        connection: &ConnectionInfo,
        origin: String,
        http: Client,
    ) -> Result<Self, BridgeError> {
        let mut base = connection.url.clone();
        let path = format!("{}/", base.path().trim_end_matches('/'));
        base.set_path(&path);
        let mut token = header::HeaderValue::from_str(connection.token.expose())
            .map_err(|_| BridgeError::InvalidConnection)?;
        token.set_sensitive(true);
        Ok(Self {
            http,
            base,
            token,
            origin,
            #[cfg(test)]
            keepalive: WS_KEEPALIVE,
        })
    }

    fn request(
        &self,
        method: Method,
        relative: &str,
    ) -> Result<reqwest::RequestBuilder, BridgeError> {
        if relative.starts_with('/') {
            return Err(BridgeError::InvalidConnection);
        }
        let url = self
            .base
            .join(relative)
            .map_err(|_| BridgeError::InvalidConnection)?;
        if url.origin() != self.base.origin() || !url.path().starts_with(self.base.path()) {
            return Err(BridgeError::InvalidConnection);
        }
        Ok(self
            .http
            .request(method, url)
            .header(TOKEN, self.token.clone())
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::ORIGIN, &self.origin))
    }

    async fn send(
        request: reqwest::RequestBuilder,
        expected: &[StatusCode],
        limit: usize,
    ) -> Result<Option<Vec<u8>>, BridgeError> {
        let until = Instant::now() + REQUEST_BUDGET;
        timeout_at(
            until,
            redacted_io(async {
                let mut reply = request
                    .send()
                    .await
                    .map_err(|_| BridgeError::JupyterTransport)?;
                let status = reply.status();
                if !expected.contains(&status) {
                    return Err(BridgeError::JupyterStatus(status.as_u16()));
                }
                if status == StatusCode::NOT_FOUND || limit == 0 {
                    return Ok(None);
                }
                let mut bytes = Vec::new();
                while let Some(chunk) = reply
                    .chunk()
                    .await
                    .map_err(|_| BridgeError::JupyterTransport)?
                {
                    if chunk.len() > limit - bytes.len() {
                        return Err(BridgeError::JupyterProtocol);
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(Some(bytes))
            }),
        )
        .await
        .map_err(|_| BridgeError::Timeout)?
    }

    pub(crate) async fn read(
        &self,
        scope: &GuestScope,
        suffix: &'static str,
        limit: usize,
    ) -> Result<Option<Vec<u8>>, BridgeError> {
        Self::send(
            self.request(Method::GET, &format!("files/{}", scope.path(suffix)))?,
            &[StatusCode::OK, StatusCode::NOT_FOUND],
            limit,
        )
        .await
    }

    pub(crate) async fn write(
        &self,
        scope: &GuestScope,
        suffix: &'static str,
        content: &str,
    ) -> Result<(), BridgeError> {
        Self::send(
            self.request(Method::PUT, &format!("api/contents/{}", scope.path(suffix)))?
                .json(&json!({"type": "file", "format": "text", "content": content})),
            &[StatusCode::OK, StatusCode::CREATED],
            0,
        )
        .await?;
        Ok(())
    }

    pub(super) async fn delete_file(&self, scope: &GuestScope, suffix: &'static str) {
        if let Ok(request) = self.request(
            Method::DELETE,
            &format!("api/contents/{}", scope.path(suffix)),
        ) {
            let _ = Self::send(request, &[StatusCode::NO_CONTENT, StatusCode::NOT_FOUND], 0).await;
        }
    }

    pub(crate) async fn execute(
        &self,
        scope: &GuestScope,
        suffix: &'static str,
        source: &str,
        mut input: Option<String>,
        deadline: Instant,
    ) -> Result<(), BridgeError> {
        Self::send(
            self.request(Method::GET, "api/status")?,
            &[StatusCode::OK],
            0,
        )
        .await?;
        self.write(scope, suffix, source).await?;
        let result = async {
            if self.read(scope, suffix, API_LIMIT).await?.as_deref() != Some(source.as_bytes()) {
                return Err(BridgeError::JupyterProtocol);
            }
            let kernel = Self::send(
                self.request(Method::POST, "api/kernels")?
                    .json(&json!({"name": "python3"})),
                &[StatusCode::CREATED],
                API_LIMIT,
            )
            .await?
            .ok_or(BridgeError::JupyterProtocol)?;
            let kernel: Value =
                serde_json::from_slice(&kernel).map_err(|_| BridgeError::JupyterProtocol)?;
            let kernel: Uuid = kernel["id"]
                .as_str()
                .and_then(|id| id.parse().ok())
                .ok_or(BridgeError::JupyterProtocol)?;
            let result = self
                .execute_kernel(scope, suffix, kernel, &mut input, deadline)
                .await;
            let request = self.request(Method::DELETE, &format!("api/kernels/{kernel}"))?;
            let _ = Self::send(request, &[StatusCode::NO_CONTENT, StatusCode::NOT_FOUND], 0).await;
            result
        }
        .await;
        self.delete_file(scope, suffix).await;
        result
    }

    async fn execute_kernel(
        &self,
        scope: &GuestScope,
        suffix: &'static str,
        kernel: Uuid,
        input: &mut Option<String>,
        deadline: Instant,
    ) -> Result<(), BridgeError> {
        let session = Uuid::new_v4().simple().to_string();
        let message = Uuid::new_v4().simple().to_string();
        let request = self.request(
            Method::GET,
            &format!("api/kernels/{kernel}/channels?session_id={session}"),
        )?;
        let mut stream =
            websocket::upgrade(request, deadline.min(Instant::now() + REQUEST_BUDGET)).await?;
        let path = format!("/{}", scope.path(suffix));
        // Only a fixed filename suffix and a generated UUID reach this Python expression.
        let code = format!("exec(compile(open('{path}', 'rb').read(), '{path}', 'exec'), {{'__file__': '{path}', '__name__': '__main__'}})");
        let execute = json!({
            "header": header(&session, &message, "execute_request"),
            "parent_header": {}, "metadata": {}, "channel": "shell", "buffers": [],
            "content": {"code": code, "silent": input.is_none(), "store_history": false,
                "user_expressions": {}, "allow_stdin": input.is_some(), "stop_on_error": true}
        });
        // Keep transport traces suppressed while allowing the fixed handshake log.
        let dispatcher = tracing::dispatcher::get_default(Clone::clone);
        #[cfg(not(test))]
        let keepalive_interval = WS_KEEPALIVE;
        #[cfg(test)]
        let keepalive_interval = self.keepalive;
        timeout_at(deadline, redacted_io(async {
            stream.send(Message::Text(execute.to_string())).await.map_err(|_| BridgeError::JupyterTransport)?;
            let mut keepalive = tokio::time::interval_at(Instant::now() + keepalive_interval, keepalive_interval);
            keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                let frame = tokio::select! {
                    biased;
                    _ = keepalive.tick() => {
                        stream.send(Message::Ping(Vec::new())).await.map_err(|_| BridgeError::JupyterTransport)?;
                        continue;
                    }
                    frame = stream.next() => frame,
                };
                let Some(frame) = frame else { break };
                let frame = frame.map_err(|_| BridgeError::JupyterTransport)?;
                if let Message::Ping(payload) = frame {
                    stream.send(Message::Pong(payload)).await.map_err(|_| BridgeError::JupyterTransport)?;
                    continue;
                }
                let Message::Text(text) = frame else { continue };
                let value: Value = serde_json::from_str(&text).map_err(|_| BridgeError::JupyterProtocol)?;
                if value["parent_header"]["msg_id"] != message {
                    continue;
                }
                match (value["channel"].as_str(), value["header"]["msg_type"].as_str()) {
                    (Some("shell"), Some("execute_reply")) => {
                        return if value["content"]["status"] == "ok" && input.is_none() {
                            Ok(())
                        } else {
                            Err(BridgeError::JupyterExecution)
                        };
                    }
                    (Some("stdin"), Some("input_request")) => {
                        if !(value["content"]["password"] == true
                            && value["content"]["prompt"] == "bb-model-sources"
                            && value["header"]["msg_id"].as_str().is_some_and(valid_msg_id))
                        {
                            return Err(BridgeError::JupyterProtocol);
                        }
                        let secret = input.take().ok_or(BridgeError::JupyterProtocol)?;
                        let reply = json!({
                            "header": header(&session, &Uuid::new_v4().simple().to_string(), "input_reply"),
                            "parent_header": value["header"], "metadata": {}, "channel": "stdin", "buffers": [],
                            "content": {"value": secret}
                        });
                        stream.send(Message::Text(reply.to_string())).await.map_err(|_| BridgeError::JupyterTransport)?;
                        tracing::dispatcher::with_default(&dispatcher, || {
                            tracing::debug!("Colab Jupyter stdin input_reply sent");
                        });
                    }
                    _ => (),
                }
            }
            Err(BridgeError::JupyterTransport)
        })).await.map_err(|_| BridgeError::Timeout)?
    }
}

fn valid_msg_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn header(session: &str, message: &str, kind: &str) -> Value {
    json!({"msg_id": message, "session": session, "username": "bowerbird",
        "version": "5.3", "date": Utc::now().to_rfc3339(), "msg_type": kind})
}

#[cfg(test)]
mod tests;
