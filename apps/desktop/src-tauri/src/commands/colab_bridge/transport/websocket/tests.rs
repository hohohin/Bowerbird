use std::net::Ipv4Addr;

use tokio::net::{TcpListener, TcpStream};

use super::*;

fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(4)
}

#[test]
fn validates_the_complete_http11_upgrade_response() {
    let key = generate_key();
    let mut headers = header::HeaderMap::new();
    headers.insert(header::UPGRADE, "WebSocket".parse().unwrap());
    headers.insert(header::CONNECTION, "keep-alive, UpGRade".parse().unwrap());
    headers.insert(
        WS_ACCEPT,
        derive_accept_key(key.as_bytes()).parse().unwrap(),
    );
    let verify = |headers: &header::HeaderMap| {
        verify_response(
            StatusCode::SWITCHING_PROTOCOLS,
            Version::HTTP_11,
            headers,
            &key,
        )
    };
    assert_eq!(verify(&headers), Ok(()));
    assert_eq!(
        verify_response(StatusCode::OK, Version::HTTP_11, &headers, &key),
        Err(BridgeError::UpgradeStatus(200))
    );
    assert_eq!(
        verify_response(
            StatusCode::SWITCHING_PROTOCOLS,
            Version::HTTP_2,
            &headers,
            &key
        ),
        Err(BridgeError::UpgradeProtocol)
    );
    for (name, value) in [
        ("connection", "NoUpgrade"),
        ("upgrade", "not-websocket"),
        ("upgrade", "websocket, h2c"),
        (WS_ACCEPT, "wrong"),
        (WS_EXTENSIONS, "permessage-deflate"),
        (WS_PROTOCOL, "unrequested"),
    ] {
        let mut wrong = headers.clone();
        wrong.insert(name, value.parse().unwrap());
        assert_eq!(verify(&wrong), Err(BridgeError::UpgradeProtocol));
    }
    headers.append(
        WS_ACCEPT,
        derive_accept_key(key.as_bytes()).parse().unwrap(),
    );
    assert_eq!(verify(&headers), Err(BridgeError::UpgradeProtocol));
}

async fn request_headers(stream: &mut TcpStream) -> Vec<u8> {
    let mut headers = Vec::new();
    while headers.len() < 8_192 && !headers.ends_with(b"\r\n\r\n") {
        let value = stream.read_u8().await.unwrap();
        headers.push(value);
    }
    assert!(headers.ends_with(b"\r\n\r\n"));
    headers
}

#[tokio::test]
async fn a_redirect_is_reported_without_forwarding_the_query() {
    let origin = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let trap = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let address = origin.local_addr().unwrap();
    let other = trap.local_addr().unwrap();
    let serve = tokio::spawn(async move {
        let (mut stream, _) = origin.accept().await.unwrap();
        assert!(request_headers(&mut stream)
            .await
            .starts_with(b"GET /colab/ssh?fixture=synthetic HTTP/1.1\r\n"));
        let response = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://{other}/trap\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(response.as_bytes()).await.unwrap();
    });
    let client = client_builder().no_proxy().build().unwrap();
    assert!(matches!(
        upgrade(
            client.get(format!("http://{address}/colab/ssh?fixture=synthetic")),
            deadline()
        )
        .await,
        Err(BridgeError::UpgradeStatus(302))
    ));
    timeout_at(deadline(), serve).await.unwrap().unwrap();
    assert!(timeout(Duration::from_millis(75), trap.accept())
        .await
        .is_err());
}

#[tokio::test]
async fn https_path_honors_connect_proxy_without_sending_the_query_to_it() {
    let proxy = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let target = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let proxy_addr = proxy.local_addr().unwrap();
    let target_addr = target.local_addr().unwrap();
    let serve = tokio::spawn(async move {
        let (mut stream, _) = proxy.accept().await.unwrap();
        let request = request_headers(&mut stream).await;
        assert!(request.starts_with(format!("CONNECT {target_addr} HTTP/1.1\r\n").as_bytes()));
        assert!(!String::from_utf8_lossy(&request).contains("secret-fixture"));
        stream.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
    });
    let proxy = reqwest::Proxy::https(format!("http://{proxy_addr}")).unwrap();
    let client = client_builder()
        .proxy(proxy)
        .https_only(true)
        .build()
        .unwrap();
    assert!(matches!(
        upgrade(
            client.get(format!(
                "https://{target_addr}/colab/ssh?fixture=secret-fixture"
            )),
            deadline()
        )
        .await,
        Err(BridgeError::Connect)
    ));
    timeout_at(deadline(), serve).await.unwrap().unwrap();
    assert!(timeout(Duration::from_millis(75), target.accept())
        .await
        .is_err());
}

#[tokio::test]
async fn byte_pump_preserves_order_and_keeps_control_frames_out_of_ssh() {
    let (client, peer) = tokio::io::duplex(BYTE_BUFFER);
    let client = WebSocketStream::from_raw_socket(client, Role::Client, Some(config())).await;
    let mut peer = WebSocketStream::from_raw_socket(peer, Role::Server, Some(config())).await;
    let (mut ssh, mut pump) = BytePump::start(client);
    peer.send(Message::Text("SSH-2.0-".into())).await.unwrap();
    peer.send(Message::Ping(vec![42])).await.unwrap();
    peer.send(Message::Binary(b"fixture\r\n".to_vec()))
        .await
        .unwrap();
    let mut received = [0; 17];
    timeout_at(deadline(), ssh.read_exact(&mut received))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&received, b"SSH-2.0-fixture\r\n");
    assert_eq!(
        timeout_at(deadline(), peer.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
        Message::Pong(vec![42])
    );
    ssh.write_all(b"signed ssh bytes").await.unwrap();
    assert_eq!(
        timeout_at(deadline(), peer.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
        Message::Binary(b"signed ssh bytes".to_vec())
    );
    peer.send(Message::Close(None)).await.unwrap();
    assert_eq!(
        timeout_at(deadline(), ssh.read(&mut [0]))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    pump.finish(deadline()).await.unwrap();
}

#[tokio::test]
async fn dropping_a_pump_releases_the_local_reader_and_remote_socket() {
    let (client, peer) = tokio::io::duplex(BYTE_BUFFER);
    let (mut ssh, pump) = BytePump::start(
        WebSocketStream::from_raw_socket(client, Role::Client, Some(config())).await,
    );
    drop(pump);
    let mut peer = peer;
    assert_eq!(
        timeout_at(deadline(), ssh.read(&mut [0]))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    assert_eq!(
        timeout_at(deadline(), peer.read(&mut [0]))
            .await
            .unwrap()
            .unwrap(),
        0
    );
}
