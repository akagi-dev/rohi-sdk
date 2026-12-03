///////////////////////////////////////////////////////////////////////////////
//
//  Copyright 2025-2026 Akagi Engineering <admin@akagi.dev>
//
//  Licensed under the Apache License, Version 2.0 (the "License");
//  you may not use this file except in compliance with the License.
//  You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
//  Unless required by applicable law or agreed to in writing, software
//  distributed under the License is distributed on an "AS IS" BASIS,
//  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
//  See the License for the specific language governing permissions and
//  limitations under the License.
//
///////////////////////////////////////////////////////////////////////////////

// Native WebSocket wire tests use an independent, minimal RFC 6455 peer rather
// than the service's frame codec, so a shared framing mistake cannot pass.

use std::time::Duration;

use rohi::{ClientTransport, Error, Framing, WsKey, WsLink};
use rohi_control_proto::control as pb;
use rohi_control_proto::limits::{MAX_REQUEST_LEN, MAX_RESPONSE_LEN};
use rohi_control_proto::{PROTOCOL_VERSION, decode, encode};
use rohi_control_ws::frame::plain_preamble;
use rohi_control_ws::secure::{
    CLIENT_FINISH_LEN, CLIENT_HELLO_LEN, Channel, RECORD_HEADER_LEN, ServerHandshake, TAG_LEN,
};
use rohi_control_ws::upgrade::accept_key;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;

const WAIT: Duration = Duration::from_secs(5);
const KEY: [u8; 32] = [0x33; 32];

async fn listener() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("ws://{}/control?test=1", listener.local_addr().unwrap());
    (listener, endpoint)
}

async fn request(stream: &mut TcpStream) -> String {
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        request.push(stream.read_u8().await.unwrap());
        assert!(request.len() < 4096);
    }
    let request = String::from_utf8(request).unwrap();
    assert!(
        request.starts_with("GET /control?test=1 HTTP/1.1\r\n"),
        "{request}"
    );
    assert!(request.contains("\r\nSec-WebSocket-Version: 13\r\n"));
    assert!(request.contains("\r\nUpgrade: websocket\r\n"));
    assert!(!request.contains("\r\nOrigin:"));
    request
}

fn key(request: &str) -> &str {
    let key = request
        .lines()
        .find_map(|line| line.strip_prefix("Sec-WebSocket-Key: "))
        .unwrap();
    assert_eq!(key.len(), 24);
    assert!(key.ends_with("=="));
    key
}

fn response(request: &str) -> Vec<u8> {
    let accept = accept_key(key(request));
    format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: WebSocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
        std::str::from_utf8(&accept).unwrap()
    )
    .into_bytes()
}

async fn upgrade(stream: &mut TcpStream) -> String {
    let request = request(stream).await;
    stream.write_all(&response(&request)).await.unwrap();
    request
}

async fn read_frame(stream: &mut TcpStream) -> (u8, Vec<u8>, [u8; 4]) {
    let first = stream.read_u8().await.unwrap();
    assert_eq!(
        first & 0xf0,
        0x80,
        "client frames must be final without RSV bits"
    );
    let second = stream.read_u8().await.unwrap();
    assert_ne!(second & 0x80, 0, "client frames must be masked");
    let length = match second & 0x7f {
        126 => {
            let length = stream.read_u16().await.unwrap() as usize;
            assert!(length >= 126);
            length
        }
        127 => panic!("a bounded ROHI client never needs 64-bit frame lengths"),
        length => length as usize,
    };
    assert!(length <= MAX_REQUEST_LEN + RECORD_HEADER_LEN + TAG_LEN);
    let mut mask = [0; 4];
    stream.read_exact(&mut mask).await.unwrap();
    let mut data = vec![0; length];
    stream.read_exact(&mut data).await.unwrap();
    for (index, byte) in data.iter_mut().enumerate() {
        *byte ^= mask[index % 4];
    }
    (first & 0x0f, data, mask)
}

async fn binary(stream: &mut TcpStream) -> Vec<u8> {
    let (opcode, data, _) = read_frame(stream).await;
    assert_eq!(opcode, 2);
    data
}

fn frame(fin: bool, opcode: u8, data: &[u8]) -> Vec<u8> {
    let mut frame = vec![if fin { 0x80 | opcode } else { opcode }];
    if data.len() < 126 {
        frame.push(data.len() as u8);
    } else {
        frame.push(126);
        frame.extend_from_slice(&(data.len() as u16).to_be_bytes());
    }
    frame.extend_from_slice(data);
    frame
}

async fn send(stream: &mut TcpStream, data: &[u8]) {
    stream.write_all(&frame(true, 2, data)).await.unwrap();
}

async fn server_handshake(stream: &mut TcpStream, key: &[u8; 32]) -> Option<Channel> {
    let hello = binary(stream).await;
    assert_eq!(hello.len(), CLIENT_HELLO_LEN);
    let (handshake, response) =
        ServerHandshake::respond(key, hello.as_slice().try_into().unwrap(), &[0x44; 32]).unwrap();
    send(stream, &response).await;
    // A client with the wrong key disconnects rather than sending its proof.
    let mut first = [0; 1];
    if stream.peek(&mut first).await.unwrap() == 0 {
        return None;
    }
    let finish = binary(stream).await;
    assert_eq!(finish.len(), CLIENT_FINISH_LEN);
    handshake.finish(finish.as_slice().try_into().unwrap()).ok()
}

fn seal(channel: &mut Channel, data: &[u8]) -> Vec<u8> {
    let mut data = data.to_vec();
    let (header, tag) = channel.seal(&mut data).unwrap();
    let mut record = header.to_vec();
    record.extend_from_slice(&data);
    record.extend_from_slice(&tag);
    record
}

fn open(channel: &mut Channel, record: &[u8]) -> Vec<u8> {
    let header = record[..RECORD_HEADER_LEN].try_into().unwrap();
    let length = channel.open_header(header, MAX_REQUEST_LEN).unwrap();
    assert_eq!(record.len(), RECORD_HEADER_LEN + length + TAG_LEN);
    let mut data = record[RECORD_HEADER_LEN..RECORD_HEADER_LEN + length].to_vec();
    let tag = record[RECORD_HEADER_LEN + length..].try_into().unwrap();
    channel.open(header, &mut data, tag).unwrap();
    data
}

#[tokio::test]
async fn plaintext_is_raw_binary_messages_with_fresh_masks() {
    let (listener, endpoint) = listener().await;
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        upgrade(&mut stream).await;
        assert_eq!(binary(&mut stream).await, plain_preamble());
        let mut masks = Vec::new();
        for size in [1, 125, 126, MAX_REQUEST_LEN] {
            let (opcode, data, mask) = read_frame(&mut stream).await;
            assert_eq!(opcode, 2);
            assert_eq!(data, vec![0x42; size]);
            masks.push(mask);
            send(&mut stream, &data).await;
        }
        assert!(masks.windows(2).any(|pair| pair[0] != pair[1]));
        let (opcode, data, _) = read_frame(&mut stream).await;
        assert_eq!((opcode, data), (8, 1000u16.to_be_bytes().to_vec()));
    });
    let mut link = WsLink::connect(&endpoint, WAIT).await.unwrap();
    assert_eq!(link.framing(), Framing::Messages);
    assert_eq!(link.max_payload(), MAX_REQUEST_LEN);
    assert!(matches!(link.send(&[]).await, Err(Error::TooLarge)));
    assert!(matches!(
        link.send(&vec![0; MAX_REQUEST_LEN + 1]).await,
        Err(Error::TooLarge)
    ));
    for size in [1, 125, 126, MAX_REQUEST_LEN] {
        let data = vec![0x42; size];
        link.send(&data).await.unwrap();
        assert_eq!(link.recv().await.unwrap(), data);
    }
    link.disconnect().await.unwrap();
    timeout(WAIT, server).await.unwrap().unwrap();
}

#[tokio::test]
async fn pipelined_upgrade_and_frames_preserve_boundaries() {
    let (listener, endpoint) = listener().await;
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let request = request(&mut stream).await;
        let mut bytes = response(&request);
        bytes.extend(frame(true, 2, b"first"));
        bytes.extend(frame(true, 2, b"second"));
        stream.write_all(&bytes).await.unwrap();
        assert_eq!(binary(&mut stream).await, plain_preamble());
    });
    let mut link = WsLink::connect(&endpoint, WAIT).await.unwrap();
    assert_eq!(link.recv().await.unwrap(), b"first");
    assert_eq!(link.recv().await.unwrap(), b"second");
    server.await.unwrap();
}

#[tokio::test]
async fn fragmented_binary_and_interleaved_control_frames_are_supported() {
    let (listener, endpoint) = listener().await;
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        upgrade(&mut stream).await;
        binary(&mut stream).await;
        for frame in [
            frame(false, 2, b"frag"),
            frame(true, 9, b"ping"),
            frame(true, 10, b"unsolicited pong"),
            frame(false, 0, b"ment"),
            frame(true, 0, b"ed"),
        ] {
            stream.write_all(&frame).await.unwrap();
        }
        let (opcode, data, _) = read_frame(&mut stream).await;
        assert_eq!((opcode, data), (10, b"ping".to_vec()));
        stream
            .write_all(&frame(true, 8, &1000u16.to_be_bytes()))
            .await
            .unwrap();
        let (opcode, data, _) = read_frame(&mut stream).await;
        assert_eq!((opcode, data), (8, 1000u16.to_be_bytes().to_vec()));
    });
    let mut link = WsLink::connect(&endpoint, WAIT).await.unwrap();
    assert_eq!(link.recv().await.unwrap(), b"fragmented");
    assert!(matches!(link.recv().await, Err(Error::Ws(_))));
    assert!(matches!(link.send(b"closed").await, Err(Error::Ws(_))));
    timeout(WAIT, server).await.unwrap().unwrap();
}

#[tokio::test]
async fn cancelled_receives_keep_partial_headers_and_fragmented_payloads() {
    let (listener, endpoint) = listener().await;
    let (ready, partial) = tokio::sync::oneshot::channel();
    let (proceed, continue_reading) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        upgrade(&mut stream).await;
        binary(&mut stream).await;
        let mut bytes = frame(false, 2, b"prefix-");
        let last = frame(true, 0, &[0x42; 126]);
        bytes.extend_from_slice(&last[..3]); // Incomplete 16-bit length.
        stream.write_all(&bytes).await.unwrap();
        ready.send(()).unwrap();
        continue_reading.await.unwrap();
        stream.write_all(&last[3..]).await.unwrap();
    });
    let mut link = WsLink::connect(&endpoint, WAIT).await.unwrap();
    partial.await.unwrap();
    assert!(
        timeout(Duration::from_millis(30), link.recv())
            .await
            .is_err()
    );
    proceed.send(()).unwrap();
    let mut expected = b"prefix-".to_vec();
    expected.extend_from_slice(&[0x42; 126]);
    assert_eq!(timeout(WAIT, link.recv()).await.unwrap().unwrap(), expected);
    server.await.unwrap();
}

#[tokio::test]
async fn malformed_or_oversized_frames_fail_without_waiting_for_payloads() {
    let oversized = (MAX_RESPONSE_LEN + RECORD_HEADER_LEN + TAG_LEN + 1) as u16;
    let cases = [
        vec![0x81, 0],                           // Text.
        vec![0xc2, 0],                           // RSV1 without an extension.
        vec![0x82, 0x80],                        // Masked server frame.
        vec![0x82, 126, 0, 1],                   // Noncanonical 16-bit length.
        vec![0x82, 127, 0, 0, 0, 0, 0, 1, 0, 0], // Oversized 64-bit length.
        vec![0x82, 126, (oversized >> 8) as u8, oversized as u8],
        vec![0x09, 0],                       // Fragmented ping.
        vec![0x89, 126, 0, 126],             // Oversized ping.
        vec![0x83, 0],                       // Reserved opcode.
        vec![0x80, 0],                       // Unexpected continuation.
        vec![0x88, 1, 0],                    // Invalid close payload.
        frame(true, 8, &[0x03, 0xed]),       // Forbidden close code 1005.
        frame(true, 8, &[0x03, 0xe8, 0xff]), // Non-UTF8 close reason.
        frame(true, 2, &[]),                 // Empty control response.
        frame(true, 2, &vec![0; MAX_RESPONSE_LEN + 1]),
    ];
    for bytes in cases {
        let (listener, endpoint) = listener().await;
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            upgrade(&mut stream).await;
            binary(&mut stream).await;
            stream.write_all(&bytes).await.unwrap();
            tokio::time::sleep(WAIT).await;
        });
        let mut link = WsLink::connect(&endpoint, WAIT).await.unwrap();
        assert!(matches!(
            timeout(Duration::from_secs(1), link.recv()).await.unwrap(),
            Err(Error::Protocol(_))
        ));
        server.abort();
    }
}

#[tokio::test]
async fn fragmented_messages_cannot_exceed_the_total_response_bound() {
    let (listener, endpoint) = listener().await;
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        upgrade(&mut stream).await;
        binary(&mut stream).await;
        stream
            .write_all(&frame(false, 2, &vec![0; MAX_RESPONSE_LEN]))
            .await
            .unwrap();
        stream.write_all(&frame(true, 0, &[0; 20])).await.unwrap();
        tokio::time::sleep(WAIT).await;
    });
    let mut link = WsLink::connect(&endpoint, WAIT).await.unwrap();
    assert!(matches!(
        timeout(WAIT, link.recv()).await.unwrap(),
        Err(Error::Protocol(_))
    ));
    server.abort();
}

#[tokio::test]
async fn invalid_http_upgrades_are_refused() {
    for mode in 0..7 {
        let (listener, endpoint) = listener().await;
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = request(&mut stream).await;
            let valid = String::from_utf8(response(&request)).unwrap();
            let response = match mode {
                0 => valid.replace("101 Switching Protocols", "200 OK"),
                1 => valid.replace("Upgrade: WebSocket\r\n", ""),
                2 => valid.replace("Connection: keep-alive, Upgrade\r\n", ""),
                3 => valid.replace(
                    std::str::from_utf8(&accept_key(key(&request))).unwrap(),
                    "wrong-key",
                ),
                4 => valid.replace("\r\n\r\n", "\r\nSec-WebSocket-Accept: duplicate\r\n\r\n"),
                5 => valid.replace(
                    "\r\n\r\n",
                    "\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n",
                ),
                _ => valid.replace(
                    "\r\n\r\n",
                    "\r\nSec-WebSocket-Protocol: unrequested\r\n\r\n",
                ),
            };
            stream.write_all(response.as_bytes()).await.unwrap();
        });
        assert!(matches!(
            WsLink::connect(&endpoint, WAIT).await,
            Err(Error::Ws(_))
        ));
        server.await.unwrap();
    }
}

#[tokio::test]
async fn upgrade_headers_are_bounded_and_connections_time_out() {
    let (listener, endpoint) = listener().await;
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        request(&mut stream).await;
        stream.write_all(&vec![b'x'; 4096]).await.unwrap();
        tokio::time::sleep(WAIT).await;
    });
    assert!(matches!(
        timeout(WAIT, WsLink::connect(&endpoint, WAIT))
            .await
            .unwrap(),
        Err(Error::Ws(_))
    ));
    server.abort();

    let (listener, endpoint) = self::listener().await;
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        request(&mut stream).await;
        tokio::time::sleep(WAIT).await;
    });
    assert!(matches!(
        WsLink::connect(&endpoint, Duration::from_millis(30)).await,
        Err(Error::Ws(_))
    ));
    server.abort();
}

#[tokio::test]
async fn endpoints_are_validated_before_connecting() {
    for endpoint in [
        "tcp://localhost:9000",
        "wss://localhost",
        "ws://",
        "ws://host:0",
        "ws://host:65536",
        "ws://user@host/",
        "ws://host/#fragment",
        "ws://host/\r\nInjected: true",
        "ws://host\\path",
        "ws://[not-ipv6]:9000",
    ] {
        assert!(
            matches!(
                WsLink::connect(endpoint, WAIT).await,
                Err(Error::InvalidInput(_))
            ),
            "{endpoint}"
        );
    }
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = free.local_addr().unwrap();
    drop(free);
    assert!(matches!(
        WsLink::connect(&address.to_string(), WAIT).await,
        Err(Error::Ws(_))
    ));
}

#[tokio::test]
async fn secure_handshake_and_records_are_each_one_binary_message() {
    let (listener, endpoint) = listener().await;
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        upgrade(&mut stream).await;
        let mut channel = server_handshake(&mut stream, &KEY).await.unwrap();
        for size in [1, 125, 126, MAX_REQUEST_LEN] {
            let record = binary(&mut stream).await;
            let data = open(&mut channel, &record);
            assert_eq!(data, vec![0x52; size]);
            send(&mut stream, &seal(&mut channel, &data)).await;
        }
    });
    let key = WsKey::from_bytes(KEY).unwrap();
    let mut link = WsLink::connect_secure(&endpoint, WAIT, &key).await.unwrap();
    for size in [1, 125, 126, MAX_REQUEST_LEN] {
        let data = vec![0x52; size];
        link.send(&data).await.unwrap();
        assert_eq!(link.recv().await.unwrap(), data);
    }
    server.await.unwrap();
}

#[tokio::test]
async fn maximum_secure_record_and_coalesced_frames_preserve_boundaries() {
    let (listener, endpoint) = listener().await;
    let (ready, partial) = tokio::sync::oneshot::channel();
    let (proceed, continue_reading) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        upgrade(&mut stream).await;
        let mut channel = server_handshake(&mut stream, &KEY).await.unwrap();
        let first = frame(true, 2, &seal(&mut channel, &vec![0x52; MAX_RESPONSE_LEN]));
        stream.write_all(&first[..first.len() - 1]).await.unwrap();
        ready.send(()).unwrap();
        continue_reading.await.unwrap();
        let mut rest = first[first.len() - 1..].to_vec();
        rest.extend(frame(true, 9, b"ping"));
        rest.extend(frame(true, 2, &seal(&mut channel, b"next")));
        stream.write_all(&rest).await.unwrap();
        let (opcode, data, _) = read_frame(&mut stream).await;
        assert_eq!((opcode, data), (10, b"ping".to_vec()));
    });
    let key = WsKey::from_bytes(KEY).unwrap();
    let mut link = WsLink::connect_secure(&endpoint, WAIT, &key).await.unwrap();
    partial.await.unwrap();
    assert!(
        timeout(Duration::from_millis(30), link.recv())
            .await
            .is_err()
    );
    proceed.send(()).unwrap();
    assert_eq!(
        timeout(WAIT, link.recv()).await.unwrap().unwrap(),
        vec![0x52; MAX_RESPONSE_LEN]
    );
    assert_eq!(timeout(WAIT, link.recv()).await.unwrap().unwrap(), b"next");
    timeout(WAIT, server).await.unwrap().unwrap();
}

#[tokio::test]
async fn wrong_keys_never_authenticate() {
    let (listener, endpoint) = listener().await;
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        upgrade(&mut stream).await;
        assert!(server_handshake(&mut stream, &[0x55; 32]).await.is_none());
    });
    let key = WsKey::from_bytes(KEY).unwrap();
    assert!(matches!(
        WsLink::connect_secure(&endpoint, WAIT, &key).await,
        Err(Error::Unauthorized(_))
    ));
    timeout(WAIT, server).await.unwrap().unwrap();
}

#[tokio::test]
async fn tampering_truncation_trailing_bytes_and_replay_are_not_data() {
    for mode in 0..4 {
        let (listener, endpoint) = listener().await;
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            upgrade(&mut stream).await;
            let mut channel = server_handshake(&mut stream, &KEY).await.unwrap();
            let mut sealed = seal(&mut channel, b"response");
            match mode {
                0 => sealed[RECORD_HEADER_LEN] ^= 1,
                1 => {
                    sealed.pop();
                }
                2 => sealed.push(0),
                _ => send(&mut stream, &sealed).await,
            }
            send(&mut stream, &sealed).await;
        });
        let key = WsKey::from_bytes(KEY).unwrap();
        let mut link = WsLink::connect_secure(&endpoint, WAIT, &key).await.unwrap();
        if mode == 3 {
            assert_eq!(link.recv().await.unwrap(), b"response");
        }
        assert!(matches!(link.recv().await, Err(Error::Protocol(_))));
        server.await.unwrap();
    }
}

async fn info_reply(stream: &mut TcpStream, channel: Option<&mut Channel>) {
    let request = binary(stream).await;
    let (request, channel) = match channel {
        Some(channel) => (open(channel, &request), Some(channel)),
        None => (request, None),
    };
    let request: pb::Request = decode(&request).unwrap();
    assert!(matches!(
        request.request,
        Some(pb::Request_::Request::GetInfo(_))
    ));
    let response = pb::Response {
        protocol_version: PROTOCOL_VERSION,
        request_id: request.request_id,
        response: Some(pb::Response_::Response::GetInfo(pb::GetInfoResponse {
            firmware: "ws-test-device".try_into().unwrap(),
            board: "host".try_into().unwrap(),
            build: "host/test".try_into().unwrap(),
        })),
    };
    let mut buffer = [0; MAX_RESPONSE_LEN];
    let length = encode(&response, &mut buffer).unwrap();
    match channel {
        Some(channel) => send(stream, &seal(channel, &buffer[..length])).await,
        None => send(stream, &buffer[..length]).await,
    }
}

#[tokio::test]
async fn actual_cli_info_uses_plaintext_and_secure_websocket_targets() {
    for secure in [false, true] {
        let (listener, endpoint) = listener().await;
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            upgrade(&mut stream).await;
            if secure {
                let mut channel = server_handshake(&mut stream, &KEY).await.unwrap();
                info_reply(&mut stream, Some(&mut channel)).await;
            } else {
                assert_eq!(binary(&mut stream).await, plain_preamble());
                info_reply(&mut stream, None).await;
            }
        });
        let key_path = std::path::PathBuf::from("target")
            .join(format!("rohi-ws-key-{}.key", std::process::id()));
        if secure {
            std::fs::create_dir_all(key_path.parent().unwrap()).unwrap();
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt as _;
                options.mode(0o600);
            }
            use std::io::Write as _;
            let mut file = options.open(&key_path).unwrap();
            file.write_all("33".repeat(32).as_bytes()).unwrap();
        }
        let child_key_path = key_path.clone();
        let output = tokio::task::spawn_blocking(move || {
            let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_rohi"));
            command.args(["--device", &endpoint, "--output", "json"]);
            if secure {
                command.arg("--psk-file").arg(child_key_path);
            }
            command.arg("info").output().unwrap()
        })
        .await
        .unwrap();
        if secure {
            std::fs::remove_file(key_path).unwrap();
        }
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert!(stdout.contains("ws-test-device"), "{stdout}");
        timeout(WAIT, server).await.unwrap().unwrap();
    }
}

#[test]
fn actual_cli_rejects_legacy_tcp_targets_with_migration_guidance() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_rohi"))
        .args(["--device", "tcp://localhost:9000", "info"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains("use ws://HOST:PORT"), "{stderr}");
}
