use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use reqwest::{header, Client, ClientBuilder, RequestBuilder, StatusCode, Upgraded, Version};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream},
    task::JoinHandle,
    time::{timeout, timeout_at, Instant},
};
use tokio_tungstenite::{
    tungstenite::{
        handshake::{client::generate_key, derive_accept_key},
        protocol::{Role, WebSocketConfig},
        Message,
    },
    WebSocketStream,
};

use super::{super::redacted_io, BridgeError};

const BYTE_BUFFER: usize = 64 * 1024;
const WRITE_CHUNK: usize = 8 * 1024;
const CLOSE_BUDGET: Duration = Duration::from_secs(1);
const WS_ACCEPT: &str = "sec-websocket-accept";
const WS_EXTENSIONS: &str = "sec-websocket-extensions";
const WS_PROTOCOL: &str = "sec-websocket-protocol";

pub(in crate::commands::colab_bridge) fn client_builder() -> ClientBuilder {
    Client::builder()
        .http1_only()
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
}

fn token_present(headers: &header::HeaderMap, name: header::HeaderName, expected: &str) -> bool {
    headers.get_all(name).iter().any(|value| {
        value.to_str().ok().is_some_and(|value| {
            value
                .split(',')
                .any(|token| token.trim().eq_ignore_ascii_case(expected))
        })
    })
}

fn verify_response(
    status: StatusCode,
    version: Version,
    headers: &header::HeaderMap,
    key: &str,
) -> Result<(), BridgeError> {
    if status != StatusCode::SWITCHING_PROTOCOLS {
        return Err(BridgeError::UpgradeStatus(status.as_u16()));
    }
    let mut upgrades = headers.get_all(header::UPGRADE).iter();
    let mut accepts = headers.get_all(WS_ACCEPT).iter();
    let expected = derive_accept_key(key.as_bytes());
    if version != Version::HTTP_11
        || !upgrades
            .next()
            .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"))
        || upgrades.next().is_some()
        || !token_present(headers, header::CONNECTION, "upgrade")
        || accepts.next().map(header::HeaderValue::as_bytes) != Some(expected.as_bytes())
        || accepts.next().is_some()
        || headers.contains_key(WS_EXTENSIONS)
        || headers.contains_key(WS_PROTOCOL)
    {
        return Err(BridgeError::UpgradeProtocol);
    }
    Ok(())
}

fn http_error(error: reqwest::Error) -> BridgeError {
    if error.is_timeout() {
        BridgeError::Timeout
    } else if error.is_connect() {
        BridgeError::Connect
    } else {
        BridgeError::UpgradeTransport
    }
}

pub(in crate::commands::colab_bridge) async fn upgrade(
    request: RequestBuilder,
    deadline: Instant,
) -> Result<WebSocketStream<Upgraded>, BridgeError> {
    if Instant::now() >= deadline {
        return Err(BridgeError::Timeout);
    }
    let key = generate_key();
    let request = request
        .version(Version::HTTP_11)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "Upgrade")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", &key);
    let response = timeout_at(deadline, redacted_io(request.send()))
        .await
        .map_err(|_| BridgeError::Timeout)?
        .map_err(http_error)?;
    verify_response(
        response.status(),
        response.version(),
        response.headers(),
        &key,
    )?;
    let stream = timeout_at(deadline, response.upgrade())
        .await
        .map_err(|_| BridgeError::Timeout)?
        .map_err(http_error)?;
    Ok(WebSocketStream::from_raw_socket(stream, Role::Client, Some(config())).await)
}

pub(super) fn config() -> WebSocketConfig {
    let mut config = WebSocketConfig::default();
    config.write_buffer_size = 0;
    config.max_write_buffer_size = BYTE_BUFFER;
    config.max_frame_size = Some(BYTE_BUFFER);
    config.max_message_size = Some(BYTE_BUFFER);
    config
}

/// Single owner for both byte directions. Dropping it cancels in-progress I/O.
pub(super) struct BytePump(JoinHandle<Result<(), BridgeError>>);

impl BytePump {
    pub(super) fn start<S>(stream: WebSocketStream<S>) -> (DuplexStream, Self)
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (for_ssh, wire) = tokio::io::duplex(BYTE_BUFFER);
        let (mut ssh_out, mut ssh_in) = tokio::io::split(wire);
        let (mut ws_out, mut ws_in) = stream.split();
        let task = tokio::spawn(redacted_io(async move {
            // Each direction owns at most a single in-flight chunk. WebSocket control frames stay here.
            let to_ssh = async {
                while let Some(frame) = ws_in.next().await {
                    let frame = frame.map_err(|_| BridgeError::WebSocketStream)?;
                    let bytes = match &frame {
                        Message::Binary(bytes) => bytes.as_slice(),
                        Message::Text(text) => text.as_bytes(),
                        Message::Close(_) => break,
                        _ => continue, // tungstenite handles Ping/Pong and frame reassembly.
                    };
                    ssh_in
                        .write_all(bytes)
                        .await
                        .map_err(|_| BridgeError::WebSocketStream)?;
                }
                Ok(())
            };
            let from_ssh = async {
                let mut buffer = [0; WRITE_CHUNK];
                loop {
                    let read = ssh_out
                        .read(&mut buffer)
                        .await
                        .map_err(|_| BridgeError::WebSocketStream)?;
                    if read == 0 {
                        break;
                    }
                    ws_out
                        .send(Message::Binary(buffer[..read].to_vec()))
                        .await
                        .map_err(|_| BridgeError::WebSocketStream)?;
                }
                Ok(())
            };
            let result =
                tokio::select! { incoming = to_ssh => incoming, outgoing = from_ssh => outgoing };
            drop(ssh_in);
            drop(ssh_out);
            result?;
            timeout(CLOSE_BUDGET, ws_out.close())
                .await
                .map_err(|_| BridgeError::WebSocketClose)?
                .map_err(|_| BridgeError::WebSocketClose)
        }));
        (for_ssh, Self(task))
    }

    pub(super) async fn finish(&mut self, deadline: Instant) -> Result<(), BridgeError> {
        timeout_at(deadline, &mut self.0)
            .await
            .map_err(|_| BridgeError::Timeout)?
            .map_err(|_| BridgeError::WebSocketClose)?
    }
}

impl Drop for BytePump {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[cfg(test)]
mod tests;
