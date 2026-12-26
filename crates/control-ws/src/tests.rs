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

use crate::{
    Acceptor, ControlWs, PskSource, Timed, error_kind,
    frame::{self, FrameError, MessageReader},
    secure::{Channel, ClientHandshake, RECORD_HEADER_LEN, ServerHandshake, TAG_LEN},
    upgrade::{self, UpgradeError},
};
use core::time::Duration;
use embassy_futures::{
    block_on,
    select::{Either, select},
};
use embedded_io_async::{ErrorType, Read, Write};
use rohi_control::{
    ControlAccess, ControlHub, Controller, Device, DeviceInfo, OpenPolicy, Transport,
    TransportAccessMode,
};
use rohi_control_proto::{
    PROTOCOL_VERSION,
    control::{self as pb, Request_::Request as Call},
    decode, encode,
};
use std::{cell::RefCell, collections::VecDeque, rc::Rc, vec, vec::Vec};

const HTTP: &[u8] = b"GET /control HTTP/1.1\r\nHost: device\r\nUpgrade: websocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";
const PSK: [u8; 32] = [0x42; 32];

#[derive(Default)]
struct Wire {
    incoming: VecDeque<u8>,
    outgoing: Vec<u8>,
    read: usize,
    chunk: usize,
    now: Duration,
    deadline: Option<Duration>,
    slow_from: usize,
    pace: Duration,
    write_pace: Duration,
    write_after: usize,
}

#[derive(Clone)]
struct Memory(Rc<RefCell<Wire>>);

impl Memory {
    fn new(bytes: &[u8]) -> Self {
        Self(Rc::new(RefCell::new(Wire {
            incoming: bytes.iter().copied().collect(),
            chunk: 4096,
            slow_from: usize::MAX,
            ..Wire::default()
        })))
    }

    fn output(&self) -> Vec<u8> {
        self.0.borrow().outgoing.clone()
    }
}

#[derive(Debug)]
struct Io;
impl core::fmt::Display for Io {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("timeout")
    }
}
impl core::error::Error for Io {}
impl embedded_io_async::Error for Io {
    fn kind(&self) -> embedded_io_async::ErrorKind {
        embedded_io_async::ErrorKind::TimedOut
    }
}
impl ErrorType for Memory {
    type Error = Io;
}
impl Timed for Memory {
    fn set_deadline(&mut self, limit: Option<Duration>) {
        let mut wire = self.0.borrow_mut();
        wire.deadline = limit.map(|d| wire.now + d);
    }
}
impl Read for Memory {
    async fn read(&mut self, buf: &mut [u8]) -> Result<usize, Io> {
        let mut w = self.0.borrow_mut();
        let mut n = buf.len().min(w.chunk).min(w.incoming.len());
        if w.read < w.slow_from {
            n = n.min(w.slow_from - w.read);
        } else if n > 0 {
            n = 1;
            let pace = w.pace;
            w.now += pace;
        }
        if w.deadline.is_some_and(|end| w.now > end) {
            return Err(Io);
        }
        for b in &mut buf[..n] {
            *b = w.incoming.pop_front().unwrap();
        }
        w.read += n;
        Ok(n)
    }
}
impl Write for Memory {
    async fn write(&mut self, buf: &[u8]) -> Result<usize, Io> {
        let mut w = self.0.borrow_mut();
        let pace = if w.read >= w.write_after {
            w.write_pace
        } else {
            Duration::ZERO
        };
        w.now += pace;
        if w.deadline.is_some_and(|end| w.now > end) {
            return Err(Io);
        }
        let n = buf.len().min(w.chunk);
        w.outgoing.extend_from_slice(&buf[..n]);
        Ok(n)
    }
    async fn flush(&mut self) -> Result<(), Io> {
        Ok(())
    }
}

fn masked(opcode: u8, fin: bool, bytes: &[u8]) -> Vec<u8> {
    let mask = [0x11, 0x22, 0x33, 0x44];
    let mut out = vec![opcode | if fin { 0x80 } else { 0 }];
    if bytes.len() < 126 {
        out.push(0x80 | bytes.len() as u8);
    } else {
        out.push(0xfe);
        out.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
    }
    out.extend_from_slice(&mask);
    out.extend(bytes.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    out
}

fn binary(bytes: &[u8]) -> Vec<u8> {
    masked(2, true, bytes)
}

fn plain(bytes: &[u8]) -> Vec<u8> {
    [HTTP, &binary(&frame::plain_preamble()), bytes].concat()
}

fn messages(output: &[u8]) -> Vec<(u8, Vec<u8>)> {
    let mut bytes = if output.starts_with(b"HTTP") {
        let end = output.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
        &output[end..]
    } else {
        output
    };
    let mut result = Vec::new();
    while !bytes.is_empty() {
        assert_eq!(bytes[0] & 0x80, 0x80);
        assert_eq!(bytes[1] & 0x80, 0);
        let (len, head) = if bytes[1] == 126 {
            (u16::from_be_bytes([bytes[2], bytes[3]]) as usize, 4)
        } else {
            (bytes[1] as usize, 2)
        };
        result.push((bytes[0] & 0xf, bytes[head..head + len].to_vec()));
        bytes = &bytes[head + len..];
    }
    result
}

fn request(id: u32) -> Vec<u8> {
    let request = pb::Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: id,
        request: Some(Call::GetInfo(pb::GetInfoRequest {})),
    };
    let mut bytes = [0; 32];
    let n = encode(&request, &mut bytes).unwrap();
    bytes[..n].to_vec()
}

fn access() -> ControlAccess {
    let access = ControlAccess::new(|out| {
        out.fill(2);
        true
    });
    access.set_mode(Transport::Ws, TransportAccessMode::Open);
    access
}

fn drive<T>(hub: &ControlHub<'_, 2>, future: impl core::future::Future<Output = T>) -> T {
    let controller = Controller::new(
        Device::new(
            DeviceInfo {
                firmware: "demo",
                board: "demo",
                build: "demo/1.0",
            },
            || 0,
            (),
            (),
            (),
        ),
        OpenPolicy,
    );
    match block_on(select(hub.serve(&controller), future)) {
        Either::First(never) => never,
        Either::Second(value) => value,
    }
}

fn serve(memory: &Memory, access: &ControlAccess) {
    let hub = ControlHub::<2>::with_access(access);
    drive(&hub, ControlWs::new((), &hub).serve_stream(memory.clone()));
}

fn reply_ids(memory: &Memory) -> Vec<u32> {
    messages(&memory.output())
        .into_iter()
        .filter(|(op, _)| *op == 2)
        .map(|(_, p)| decode::<pb::Response>(&p).unwrap().request_id)
        .collect()
}

#[test]
fn http_known_answer_and_no_read_ahead() {
    assert_eq!(
        &upgrade::client_key(b"the sample nonce"),
        b"dGhlIHNhbXBsZSBub25jZQ=="
    );
    let mut stream = Memory::new(&[HTTP, &[0x82]].concat());
    block_on(upgrade::server_upgrade(&mut stream, &[])).unwrap();
    assert_eq!(stream.0.borrow().read, HTTP.len());
    assert!(
        stream
            .output()
            .windows(28)
            .any(|s| s == b"s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
    );
}

#[test]
fn browser_origin_requires_exact_opt_in() {
    let header = core::str::from_utf8(HTTP)
        .unwrap()
        .replace("\r\n\r\n", "\r\nOrigin: https://dashboard.example\r\n\r\n");
    for (origins, expected) in [
        (&[][..], Err(UpgradeError::Origin)),
        (
            &["https://dashboard.example/"][..],
            Err(UpgradeError::Origin),
        ),
        (
            &["https://DASHBOARD.example"][..],
            Err(UpgradeError::Origin),
        ),
        (&["https://dashboard.example"][..], Ok(())),
    ] {
        let mut stream = Memory::new(header.as_bytes());
        assert_eq!(
            block_on(upgrade::server_upgrade(&mut stream, origins)),
            expected
        );
    }
    let memory = Memory::new(
        &[
            header.as_bytes(),
            &binary(&frame::plain_preamble()),
            &binary(&request(1)),
        ]
        .concat(),
    );
    let access = access();
    let hub = ControlHub::<2>::with_access(&access);
    drive(
        &hub,
        ControlWs::new((), &hub)
            .with_origins(&["https://dashboard.example"])
            .serve_stream(memory.clone()),
    );
    assert_eq!(reply_ids(&memory), [1]);
}

#[test]
fn invalid_upgrades_never_send_101() {
    let header = core::str::from_utf8(HTTP).unwrap();
    for invalid in [
        header.replace("GET ", "POST "),
        header.replace("HTTP/1.1", "HTTP/1.0"),
        header.replace("Host: device\r\n", ""),
        header.replace("Upgrade: websocket", "Upgrade: h2c"),
        header.replace("keep-alive, Upgrade", "keep-alive"),
        header.replace("Version: 13", "Version: 12"),
        header.replace("dGhlIHNhbXBsZSBub25jZQ==", "AAAAAAAAAAAAAAAAAAAAAA=A"),
        header.replace("\r\n\r\n", "\r\nOrigin: null\r\nOrigin: null\r\n\r\n"),
        header.replace("\r\n\r\n", "\r\nContent-Length: 1\r\n\r\n"),
        header.replace("\r\n\r\n", "\r\nTransfer-Encoding: chunked\r\n\r\n"),
        header.replace("Host: device", "Host : device"),
        header.replace("Host: device", "Host: device\r\n Host: folded"),
        header.replace("Host: device", "Host: device\r\nHost: another"),
        header.replace("Host: device", "Host: de\u{7f}vice"),
    ] {
        let mut memory = Memory::new(invalid.as_bytes());
        assert!(
            block_on(upgrade::server_upgrade(&mut memory, &[])).is_err(),
            "{invalid:?}"
        );
        assert!(memory.output().is_empty());
    }
}

#[test]
fn oversized_and_truncated_http_are_rejected() {
    let mut memory = Memory::new(&vec![b'a'; upgrade::MAX_HTTP_HEADER + 1]);
    assert_eq!(
        block_on(upgrade::server_upgrade(&mut memory, &[])),
        Err(UpgradeError::TooLarge)
    );
    assert_eq!(memory.0.borrow().read, upgrade::MAX_HTTP_HEADER);
    let mut memory = Memory::new(&HTTP[..HTTP.len() - 1]);
    assert_eq!(
        block_on(upgrade::server_upgrade(&mut memory, &[])),
        Err(UpgradeError::Io)
    );
}

#[test]
fn realistic_browser_headers_and_the_exact_http_bound_are_accepted() {
    let browser = core::str::from_utf8(HTTP).unwrap().replace(
        "\r\n\r\n",
        "\r\nOrigin: https://dashboard.example\r\n\
         User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 \
         (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36\r\n\
         Accept-Encoding: gzip, deflate, br, zstd\r\n\
         Accept-Language: en-US,en;q=0.9\r\n\
         Cache-Control: no-cache\r\nPragma: no-cache\r\n\
         Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n\r\n",
    );
    assert!(browser.len() < upgrade::MAX_HTTP_HEADER);
    let mut memory = Memory::new(browser.as_bytes());
    block_on(upgrade::server_upgrade(
        &mut memory,
        &["https://dashboard.example"],
    ))
    .unwrap();

    let mut exact = HTTP[..HTTP.len() - 2].to_vec();
    exact.extend_from_slice(b"X-Padding: ");
    exact.resize(upgrade::MAX_HTTP_HEADER - 4, b'a');
    exact.extend_from_slice(b"\r\n\r\n");
    let mut memory = Memory::new(&exact);
    block_on(upgrade::server_upgrade(&mut memory, &[])).unwrap();
    assert_eq!(memory.0.borrow().read, upgrade::MAX_HTTP_HEADER);
    exact.insert(exact.len() - 4, b'a');
    let mut memory = Memory::new(&exact);
    assert_eq!(
        block_on(upgrade::server_upgrade(&mut memory, &[])),
        Err(UpgradeError::TooLarge),
    );
}

#[test]
fn plaintext_requests_and_partial_io_stay_ordered() {
    let memory = Memory::new(&plain(
        &[
            binary(&request(1)),
            binary(&request(2)),
            binary(&request(3)),
        ]
        .concat(),
    ));
    memory.0.borrow_mut().chunk = 1;
    serve(&memory, &access());
    assert_eq!(reply_ids(&memory), [1, 2, 3]);
}

#[test]
fn malformed_protobuf_does_not_desynchronize_messages() {
    let memory = Memory::new(&plain(&[binary(&[0xff; 5]), binary(&request(4))].concat()));
    serve(&memory, &access());
    let replies = messages(&memory.output());
    assert_eq!(replies.len(), 2);
    let error = decode::<pb::Response>(&replies[0].1).unwrap();
    assert!(matches!(
        error.response,
        Some(pb::Response_::Response::Error(_))
    ));
    assert_eq!(reply_ids(&memory)[1], 4);
}

#[test]
fn private_mode_refuses_explicit_plaintext() {
    let memory = Memory::new(&plain(&binary(&request(1))));
    let access = access();
    access.set_mode(Transport::Ws, TransportAccessMode::Private);
    serve(&memory, &access);
    assert!(messages(&memory.output()).is_empty());
}

#[test]
fn no_implicit_plaintext_or_legacy_tcp_prefix_is_accepted() {
    for bytes in [
        [HTTP, &binary(&request(1))].concat(),
        plain(&binary(&[&[4, 0, 0, 0][..], &request(1)].concat())),
    ] {
        let memory = Memory::new(&bytes);
        serve(&memory, &access());
        assert!(reply_ids(&memory).iter().all(|id| *id != 1));
    }
}

#[test]
fn fragmentation_interleaves_ping_and_pong_without_copying_whole_message() {
    let data = request(42);
    let frames = [
        masked(2, false, &data[..2]),
        masked(9, true, b"ping"),
        masked(10, true, b"unsolicited"),
        masked(0, false, &data[2..3]),
        masked(0, true, &data[3..]),
    ]
    .concat();
    let memory = Memory::new(&plain(&frames));
    serve(&memory, &access());
    let out = messages(&memory.output());
    assert_eq!(out[0], (10, b"ping".to_vec()));
    assert_eq!(reply_ids(&memory), [42]);
}

#[test]
fn close_is_echoed_and_no_later_request_is_processed() {
    let close = [1000u16.to_be_bytes().as_slice(), b"bye"].concat();
    let memory = Memory::new(&plain(
        &[masked(8, true, &close), binary(&request(1))].concat(),
    ));
    serve(&memory, &access());
    assert_eq!(messages(&memory.output()), [(8, close)]);
}

#[test]
fn malformed_frames_fail_closed() {
    let mut nonminimal = vec![0x82, 0xfe, 0, 1, 0, 0, 0, 0, 0];
    let mut unmasked = binary(&request(1));
    unmasked[1] &= 0x7f;
    let mut rsv = binary(&request(1));
    rsv[0] |= 0x40;
    let mut bad_u64 = vec![0x82, 0xff];
    bad_u64.extend_from_slice(&u64::MAX.to_be_bytes());
    let invalid = [
        masked(1, true, b"text"),
        masked(3, true, b"reserved"),
        masked(0, true, b"orphan"),
        masked(9, false, b"fragmented ping"),
        masked(9, true, &[0; 126]),
        masked(8, true, &[0]),
        masked(8, true, &1005u16.to_be_bytes()),
        masked(8, true, &[3, 232, 0xff]),
        unmasked,
        rsv,
        core::mem::take(&mut nonminimal),
        bad_u64,
        [masked(2, false, &[1]), masked(2, true, &[2])].concat(),
    ];
    for bytes in invalid {
        let memory = Memory::new(&plain(&[bytes, binary(&request(8))].concat()));
        serve(&memory, &access());
        let frames = messages(&memory.output());
        assert_eq!(frames, [(8, 1002u16.to_be_bytes().to_vec())]);
    }
}

#[test]
fn oversize_frame_and_fragment_aggregate_are_rejected() {
    use rohi_control_proto::limits::MAX_REQUEST_LEN;
    for frames in [
        binary(&vec![0; MAX_REQUEST_LEN + 1]),
        [
            masked(2, false, &vec![0; MAX_REQUEST_LEN]),
            masked(0, true, &[1]),
        ]
        .concat(),
        {
            let mut out = masked(2, false, &[]);
            for _ in 0..frame::MAX_FRAGMENTS {
                out.extend(masked(0, false, &[]));
            }
            out
        },
        {
            let mut out = vec![0x82, 0xff];
            out.extend_from_slice(&65536u64.to_be_bytes());
            out
        },
    ] {
        let memory = Memory::new(&plain(&frames));
        serve(&memory, &access());
        assert_eq!(
            messages(&memory.output()),
            [(8, 1009u16.to_be_bytes().to_vec())]
        );
    }
}

#[test]
fn empty_request_and_truncated_payload_end_connection() {
    let empty = Memory::new(&plain(&binary(&[])));
    serve(&empty, &access());
    assert_eq!(
        messages(&empty.output()),
        [(8, 1002u16.to_be_bytes().to_vec())]
    );
    let frame = binary(&request(1));
    let truncated = Memory::new(&plain(&frame[..frame.len() - 1]));
    serve(&truncated, &access());
    assert!(messages(&truncated.output()).is_empty());
}

#[test]
fn maximum_payload_and_fragment_count_are_inclusive() {
    let data = vec![1; rohi_control_proto::limits::MAX_REQUEST_LEN];
    let mut frames = masked(2, false, &data);
    for _ in 1..frame::MAX_FRAGMENTS - 1 {
        frames.extend(masked(0, false, &[]));
    }
    frames.extend(masked(0, true, &[]));
    let mut memory = Memory::new(&frames);
    memory.0.borrow_mut().chunk = 512;
    let output = block_on(async {
        let mut reader = MessageReader::begin(&mut memory, data.len(), None)
            .await
            .unwrap()
            .unwrap();
        let mut out = vec![0; data.len()];
        reader.read_exact(&mut memory, &mut out).await.unwrap();
        reader.finish(&mut memory).await.unwrap();
        out
    });
    assert_eq!(output, data);
}

#[test]
fn large_binary_response_survives_partial_writes() {
    let payload = vec![0x5a; 2048];
    let mut memory = Memory::new(&[]);
    memory.0.borrow_mut().chunk = 512;
    block_on(frame::write_binary(&mut memory, &[&payload])).unwrap();
    assert_eq!(messages(&memory.output()), [(2, payload)]);
}

struct Key;
impl PskSource for Key {
    fn psk(&self) -> Option<[u8; 32]> {
        Some(PSK)
    }
}

fn secure_script() -> (Vec<u8>, Channel) {
    let (client, hello) = ClientHandshake::start(&PSK, &[1; 32]);
    let (_, reply) = ServerHandshake::respond(&PSK, &hello, &[2; 32]).unwrap();
    let (channel, finish) = client.on_server_hello(&reply).unwrap();
    ([HTTP, &binary(&hello), &binary(&finish)].concat(), channel)
}

fn sealed(channel: &mut Channel, payload: &[u8]) -> Vec<u8> {
    let mut payload = payload.to_vec();
    let (head, tag) = channel.seal(&mut payload).unwrap();
    [&head[..], &payload, &tag].concat()
}

fn open(channel: &mut Channel, bytes: &[u8]) -> Vec<u8> {
    let head = bytes[..RECORD_HEADER_LEN].try_into().unwrap();
    let n = channel.open_header(head, 4096).unwrap();
    assert_eq!(bytes.len(), RECORD_HEADER_LEN + n + TAG_LEN);
    let mut payload = bytes[RECORD_HEADER_LEN..RECORD_HEADER_LEN + n].to_vec();
    channel
        .open(
            head,
            &mut payload,
            bytes[RECORD_HEADER_LEN + n..].try_into().unwrap(),
        )
        .unwrap();
    payload
}

#[test]
fn authenticated_private_requests_have_one_encrypted_message_each() {
    let (mut script, mut client) = secure_script();
    script.extend(binary(&sealed(&mut client, &request(11))));
    let second = sealed(&mut client, &request(12));
    // Secure headers, ciphertext and tags may cross any fragment boundary.
    script.extend(masked(2, false, &second[..1]));
    script.extend(masked(0, false, &second[1..7]));
    script.extend(masked(0, true, &second[7..]));
    let memory = Memory::new(&script);
    memory.0.borrow_mut().chunk = 1;
    let access = access();
    access.set_mode(Transport::Ws, TransportAccessMode::Private);
    access.set_ws_psk(true);
    let hub = ControlHub::<2>::with_access(&access);
    drive(
        &hub,
        ControlWs::with_psk((), &hub, Key).serve_stream(memory.clone()),
    );
    let replies = messages(&memory.output());
    assert_eq!(replies.len(), 3); // ServerHello, encrypted response, encrypted response.
    assert_eq!(
        decode::<pb::Response>(&open(&mut client, &replies[1].1))
            .unwrap()
            .request_id,
        11
    );
    assert_eq!(
        decode::<pb::Response>(&open(&mut client, &replies[2].1))
            .unwrap()
            .request_id,
        12
    );
}

#[test]
fn tampered_and_replayed_secure_records_never_fall_back_to_plaintext() {
    for replay in [false, true] {
        let (mut script, mut client) = secure_script();
        let mut record = sealed(&mut client, &request(1));
        if replay {
            script.extend(binary(&record));
        } else {
            *record.last_mut().unwrap() ^= 1;
        }
        script.extend(binary(&record));
        script.extend(binary(&request(2))); // Never interpreted as plaintext.
        let memory = Memory::new(&script);
        let access = access();
        access.set_ws_psk(true);
        let hub = ControlHub::<2>::with_access(&access);
        drive(
            &hub,
            ControlWs::with_psk((), &hub, Key).serve_stream(memory.clone()),
        );
        assert_eq!(messages(&memory.output()).len(), if replay { 2 } else { 1 });
        assert_eq!(access.stats(Transport::Ws).last_error, error_kind::AUTH);
    }
}

#[test]
fn failed_finish_missing_key_and_missing_entropy_are_refused() {
    let (script, _) = secure_script();
    let mut bad = script.clone();
    *bad.last_mut().unwrap() ^= 1;
    let memory = Memory::new(&bad);
    let access = access();
    let hub = ControlHub::<2>::with_access(&access);
    drive(
        &hub,
        ControlWs::with_psk((), &hub, Key).serve_stream(memory.clone()),
    );
    assert_eq!(messages(&memory.output()).len(), 1);
    assert_eq!(access.stats(Transport::Ws).last_error, error_kind::AUTH);

    let memory = Memory::new(&script);
    serve(&memory, &access);
    assert!(messages(&memory.output()).is_empty());
    assert_eq!(access.stats(Transport::Ws).last_error, error_kind::NO_PSK);
    let access = ControlAccess::new(|_| false);
    let hub = ControlHub::<2>::with_access(&access);
    let memory = Memory::new(&script);
    drive(
        &hub,
        ControlWs::with_psk((), &hub, Key).serve_stream(memory.clone()),
    );
    assert!(messages(&memory.output()).is_empty());
    assert_eq!(access.stats(Transport::Ws).last_error, error_kind::NO_PSK);
}

struct Rotate<'a> {
    stream: Memory,
    access: &'a ControlAccess,
    at: usize,
    done: bool,
}
impl ErrorType for Rotate<'_> {
    type Error = Io;
}
impl Timed for Rotate<'_> {
    fn set_deadline(&mut self, limit: Option<Duration>) {
        self.stream.set_deadline(limit);
    }
}
impl Read for Rotate<'_> {
    async fn read(&mut self, bytes: &mut [u8]) -> Result<usize, Io> {
        let n = self.stream.read(bytes).await?;
        if !self.done && self.stream.0.borrow().read >= self.at {
            self.access.set_ws_psk(false);
            self.done = true;
        }
        Ok(n)
    }
}
impl Write for Rotate<'_> {
    async fn write(&mut self, bytes: &[u8]) -> Result<usize, Io> {
        self.stream.write(bytes).await
    }
    async fn flush(&mut self) -> Result<(), Io> {
        self.stream.flush().await
    }
}

#[test]
fn key_rotation_during_handshake_and_record_revokes_connection() {
    let (mut script, mut client) = secure_script();
    let handshake_len = script.len();
    script.extend(binary(&sealed(&mut client, &request(1))));
    for at in [HTTP.len() + 1, handshake_len, script.len()] {
        let memory = Memory::new(&script);
        let access = access();
        access.set_ws_psk(true);
        let hub = ControlHub::<2>::with_access(&access);
        let stream = Rotate {
            stream: memory.clone(),
            access: &access,
            at,
            done: false,
        };
        drive(
            &hub,
            ControlWs::with_psk((), &hub, Key).serve_stream(stream),
        );
        // Rotation before the epoch/key snapshot is legitimate; after it is not.
        let expected = if at < HTTP.len() + binary(&[0; 37]).len() {
            2
        } else {
            1
        };
        assert_eq!(messages(&memory.output()).len(), expected);
    }
}

fn poll_pending<F: core::future::Future>(mut future: core::pin::Pin<&mut F>) {
    block_on(core::future::poll_fn(|cx| {
        assert!(future.as_mut().poll(cx).is_pending());
        core::task::Poll::Ready(())
    }));
}

#[test]
fn a_queued_request_is_revoked_before_the_worker_dispatches_it() {
    let (mut script, mut client) = secure_script();
    script.extend(binary(&sealed(&mut client, &request(1))));
    let memory = Memory::new(&script);
    let access = access();
    access.set_ws_psk(true);
    let hub = ControlHub::<2>::with_access(&access);
    let control = ControlWs::with_psk((), &hub, Key);
    let mut serving = core::pin::pin!(control.serve_stream(memory.clone()));
    // Queue the complete authenticated request without polling the worker.
    poll_pending(serving.as_mut());
    access.set_ws_psk(false);
    drive(&hub, serving);
    assert_eq!(messages(&memory.output()).len(), 1);
}

#[test]
fn an_authorized_rotation_reply_is_delivered_before_the_old_channel_ends() {
    let (mut script, mut client) = secure_script();
    script.extend(binary(&sealed(&mut client, &request(1))));
    script.extend(binary(&sealed(&mut client, &request(2))));
    let memory = Memory::new(&script);
    let access = access();
    access.set_ws_psk(true);
    let hub = ControlHub::<2>::with_access(&access);
    let control = ControlWs::with_psk((), &hub, Key);
    let mut serving = core::pin::pin!(control.serve_stream(memory.clone()));
    poll_pending(serving.as_mut());
    // Let the worker authorize and finish the first request before changing
    // the epoch, as the PSK-generation action does before returning its key.
    let controller = Controller::new(
        Device::new(
            DeviceInfo {
                firmware: "demo",
                board: "demo",
                build: "demo/1.0",
            },
            || 0,
            (),
            (),
            (),
        ),
        OpenPolicy,
    );
    let mut worker = core::pin::pin!(hub.serve(&controller));
    poll_pending(worker.as_mut());
    access.set_ws_psk(true);
    drive(&hub, serving);
    let replies = messages(&memory.output());
    assert_eq!(replies.len(), 2);
    assert_eq!(
        decode::<pb::Response>(&open(&mut client, &replies[1].1))
            .unwrap()
            .request_id,
        1
    );
}

#[test]
fn upgrade_and_handshake_share_an_absolute_deadline() {
    let (script, _) = secure_script();
    let memory = Memory::new(&script);
    {
        let mut w = memory.0.borrow_mut();
        w.slow_from = 0;
        w.pace = Duration::from_secs(1);
    }

    let access = access();
    let hub = ControlHub::<2>::with_access(&access);
    drive(
        &hub,
        ControlWs::with_psk((), &hub, Key).serve_stream(memory.clone()),
    );
    assert!(memory.output().is_empty());
    assert_eq!(access.stats(Transport::Ws).last_error, error_kind::IO);

    // HTTP consumes six seconds; finish bytes get only four seconds, not ten.
    let memory = Memory::new(&script);
    {
        let mut w = memory.0.borrow_mut();
        w.slow_from = 0;
        w.pace = Duration::from_millis(40);
    }
    drive(
        &hub,
        ControlWs::with_psk((), &hub, Key).serve_stream(memory.clone()),
    );
    assert_eq!(access.stats(Transport::Ws).last_error, error_kind::IO);
    assert!(messages(&memory.output()).len() <= 1);
}

#[test]
fn each_record_gets_a_fresh_deadline_but_slow_secure_records_do_not_extend_it() {
    let (mut script, mut client) = secure_script();
    let start = script.len();
    script.extend(binary(&sealed(&mut client, &request(1))));
    let memory = Memory::new(&script);
    {
        let mut wire = memory.0.borrow_mut();
        wire.slow_from = start;
        wire.pace = Duration::from_secs(1);
    }
    let access = access();
    access.set_ws_psk(true);
    let hub = ControlHub::<2>::with_access(&access);
    drive(
        &hub,
        ControlWs::with_psk((), &hub, Key).serve_stream(memory.clone()),
    );
    assert_eq!(messages(&memory.output()).len(), 1);
    assert_eq!(access.stats(Transport::Ws).last_error, error_kind::IO);

    // Total wall time exceeds one message limit, but each message stays below it.
    let script = plain(
        &[
            binary(&request(1)),
            binary(&request(2)),
            binary(&request(3)),
        ]
        .concat(),
    );
    let memory = Memory::new(&script);
    {
        let mut wire = memory.0.borrow_mut();
        wire.slow_from = HTTP.len() + binary(&frame::plain_preamble()).len();
        wire.pace = Duration::from_millis(600);
    }
    serve(&memory, &access);
    assert!(memory.0.borrow().now > Duration::from_secs(10));
    assert_eq!(reply_ids(&memory), [1, 2, 3]);
}

#[test]
fn fragments_and_pings_cannot_extend_message_deadline() {
    let mut frames = masked(2, false, &[]);
    for _ in 0..12 {
        frames.extend(masked(9, true, b"p"));
    }
    frames.extend(masked(0, true, &request(1)));
    let script = plain(&frames);
    let memory = Memory::new(&script);
    {
        let mut w = memory.0.borrow_mut();
        w.slow_from = HTTP.len() + binary(&frame::plain_preamble()).len();
        w.pace = Duration::from_secs(1);
    }
    let access = access();
    serve(&memory, &access);
    assert!(reply_ids(&memory).is_empty());
    assert_eq!(access.stats(Transport::Ws).last_error, error_kind::IO);
}

#[test]
fn response_write_is_bounded() {
    let memory = Memory::new(&plain(&binary(&request(1))));
    memory.0.borrow_mut().write_pace = Duration::from_secs(4);
    let state = access();
    serve(&memory, &state);
    // Even the HTTP response cannot be dribbled out indefinitely.
    assert_eq!(state.stats(Transport::Ws).last_error, error_kind::IO);

    let script = plain(&binary(&request(1)));
    let memory = Memory::new(&script);
    {
        let mut wire = memory.0.borrow_mut();
        wire.write_pace = Duration::from_secs(6);
        wire.write_after = script.len();
    }
    let access = access();
    serve(&memory, &access);
    assert_eq!(access.stats(Transport::Ws).last_error, error_kind::IO);
    let output = memory.output();
    let http_end = output.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
    // The response header went out at six seconds, but its payload write
    // failed at twelve; no freshly extended per-write timeout is permitted.
    assert_eq!(output.len(), http_end + 2);
}

#[test]
fn accepted_stream_and_acceptor_paths_both_work() {
    struct One(Option<Memory>);
    impl Acceptor for One {
        type Stream = Memory;
        type Error = ();
        async fn accept(&mut self) -> Result<Memory, ()> {
            self.0.take().ok_or(())
        }
    }
    let memory = Memory::new(&plain(&binary(&request(9))));
    let access = access();
    let hub = ControlHub::<2>::with_access(&access);
    let mut control = ControlWs::new(One(Some(memory.clone())), &hub);
    drive(&hub, control.run());
    assert_eq!(reply_ids(&memory), [9]);
}

#[test]
fn hub_exhaustion_and_no_access_fail_closed() {
    let access = access();
    let hub = ControlHub::<2>::with_access(&access);
    let one = hub.connect(Transport::Ws).unwrap();
    let two = hub.connect(Transport::Ble).unwrap();
    let _hold_one = one.request().unwrap();
    let _hold_two = two.request().unwrap();
    let memory = Memory::new(&plain(&binary(&request(1))));
    block_on(ControlWs::new((), &hub).serve_stream(memory.clone()));
    assert!(reply_ids(&memory).is_empty());
    assert_eq!(access.stats(Transport::Ws).last_error, error_kind::BUSY);

    let hub = ControlHub::<2>::new();
    let memory = Memory::new(HTTP);
    drive(&hub, ControlWs::new((), &hub).serve_stream(memory.clone()));
    assert!(memory.output().is_empty());
}

#[test]
fn frame_reader_cannot_cross_message_boundaries() {
    let mut memory = Memory::new(&[binary(b"one"), binary(b"two")].concat());
    block_on(async {
        let mut reader = MessageReader::begin(&mut memory, 3, None)
            .await
            .unwrap()
            .unwrap();
        let mut bytes = [0; 4];
        assert_eq!(
            reader.read_exact(&mut memory, &mut bytes).await,
            Err(FrameError::Protocol)
        );
        let mut next = MessageReader::begin(&mut memory, 3, None)
            .await
            .unwrap()
            .unwrap();
        next.read_exact(&mut memory, &mut bytes[..3]).await.unwrap();
        next.finish(&mut memory).await.unwrap();
        assert_eq!(&bytes[..3], b"two");
    });
}

#[test]
fn access_policy_distinguishes_plaintext_and_authenticated_mutations() {
    let mutation = pb::Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: 7,
        request: Some(Call::ResetConfigSection(
            pb::ResetConfigSectionRequest::default(),
        )),
    };
    let mut buffer = [0; 64];
    let len = encode(&mutation, &mut buffer).unwrap();
    for mode in [
        TransportAccessMode::Open,
        TransportAccessMode::Protected,
        TransportAccessMode::Private,
    ] {
        for authenticated in [false, true] {
            let access = access();
            access.set_ws_psk(true);
            access.set_mode(Transport::Ws, mode);
            let hub = ControlHub::<2>::with_access(&access);
            let controller = Controller::new(
                Device::new(
                    DeviceInfo {
                        firmware: "demo",
                        board: "demo",
                        build: "demo/1.0",
                    },
                    || 0,
                    (),
                    (),
                    (),
                ),
                rohi_control::AccessPolicy::new(&access),
            );
            let (mut script, mut client) = secure_script();
            let wire = if authenticated {
                script.extend(binary(&sealed(&mut client, &buffer[..len])));
                script
            } else {
                plain(&[binary(&buffer[..len]), binary(&request(8))].concat())
            };
            let memory = Memory::new(&wire);
            let control = ControlWs::with_psk((), &hub, Key);
            match block_on(select(
                hub.serve(&controller),
                control.serve_stream(memory.clone()),
            )) {
                Either::First(never) => never,
                Either::Second(()) => {}
            }
            let replies = messages(&memory.output());
            if !authenticated && mode == TransportAccessMode::Private {
                assert!(replies.is_empty());
                continue;
            }
            let bytes = if authenticated {
                open(&mut client, &replies[1].1)
            } else {
                replies[0].1.clone()
            };
            let response = decode::<pb::Response>(&bytes).unwrap();
            let Some(pb::Response_::Response::Error(error)) = response.response else {
                panic!()
            };
            let expected = if !authenticated && mode == TransportAccessMode::Protected {
                pb::ErrorCode::PermissionDenied
            } else {
                // The mutation reached the registry rather than being denied.
                pb::ErrorCode::NotFound
            };
            assert_eq!(error.code, expected);
            if !authenticated {
                assert_eq!(reply_ids(&memory)[1], 8);
            }
            assert_eq!(access.stats(Transport::Ws).errors, 0);
        }
    }
}

#[test]
fn cancelling_queued_serving_releases_its_session_and_request_slot() {
    let access = access();
    let hub = ControlHub::<2>::with_access(&access);
    let control = ControlWs::new((), &hub);
    for _ in 0..4 {
        let memory = Memory::new(&plain(&binary(&request(1))));
        {
            let mut serving = core::pin::pin!(control.serve_stream(memory.clone()));
            poll_pending(serving.as_mut());
            assert_eq!(access.stats(Transport::Ws).sessions, 1);
        }
        drive(&hub, async {
            for _ in 0..4 {
                embassy_futures::yield_now().await;
            }
        });
        assert_eq!(access.stats(Transport::Ws).sessions, 0);
        assert!(messages(&memory.output()).is_empty());
    }
    let memory = Memory::new(&plain(&binary(&request(99))));
    drive(&hub, control.serve_stream(memory.clone()));
    assert_eq!(reply_ids(&memory), [99]);
}

#[test]
fn short_and_long_secure_records_never_dispatch_partial_payloads() {
    let (base, mut client) = secure_script();
    let record = sealed(&mut client, &request(1));
    for modified in [
        record[..record.len() - 1].to_vec(),
        [&record[..], &[0]].concat(),
        {
            let mut huge = record.clone();
            huge[1..3].copy_from_slice(&u16::MAX.to_be_bytes());
            huge
        },
    ] {
        let memory = Memory::new(&[&base[..], &binary(&modified)].concat());
        let access = access();
        let hub = ControlHub::<2>::with_access(&access);
        drive(
            &hub,
            ControlWs::with_psk((), &hub, Key).serve_stream(memory.clone()),
        );
        assert_eq!(
            messages(&memory.output())
                .iter()
                .filter(|(op, _)| *op == 2)
                .count(),
            1
        );
    }
}
