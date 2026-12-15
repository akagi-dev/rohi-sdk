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

//! Process harness of the end-to-end tests: starts a device on free ports,
//! waits for its READY line (no sleeps), talks to it through the real `rohi`
//! client library and stops it without leaving a process behind.

#![allow(dead_code)]

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rohi::model::{Mutation, MutationOp, ServiceHealth, Value};
use rohi::{Device, WsLink};

/// A real WebSocket connection for deliberately malformed protocol fixtures.
pub struct RawWs(TcpStream);

impl RawWs {
    pub fn connect(address: SocketAddr, origin: Option<&str>) -> Option<Self> {
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        write!(
            stream,
            "GET / HTTP/1.1\r\nHost: {address}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
        ).unwrap();
        if let Some(origin) = origin {
            write!(stream, "Origin: {origin}\r\n").unwrap();
        }
        stream.write_all(b"\r\n").unwrap();
        let mut response = Vec::new();
        let mut byte = [0];
        while !response.ends_with(b"\r\n\r\n") && response.len() < 4096 {
            if stream.read_exact(&mut byte).is_err() {
                return None;
            }
            response.push(byte[0]);
        }
        let response = String::from_utf8(response).unwrap();
        if !response.starts_with("HTTP/1.1 101 ") {
            return None;
        }
        assert!(
            response
                .to_ascii_lowercase()
                .contains("sec-websocket-accept: s3pplmbitxaq9kygzzhzrbk+xoo=")
        );
        Some(Self(stream))
    }

    pub fn send(&mut self, payload: &[u8]) {
        self.header(payload.len());
        let mask = [0x12, 0x34, 0x56, 0x78];
        let masked: Vec<u8> = payload
            .iter()
            .enumerate()
            .map(|(index, byte)| byte ^ mask[index % 4])
            .collect();
        self.0.write_all(&masked).unwrap();
    }

    /// Sends only a masked binary frame header, useful for over-limit fixtures.
    pub fn header(&mut self, length: usize) {
        let mut header = vec![0x82];
        if length < 126 {
            header.push(0x80 | length as u8);
        } else if length <= u16::MAX as usize {
            header.push(0xfe);
            header.extend_from_slice(&(length as u16).to_be_bytes());
        } else {
            header.push(0xff);
            header.extend_from_slice(&(length as u64).to_be_bytes());
        }
        header.extend_from_slice(&[0x12, 0x34, 0x56, 0x78]);
        self.0.write_all(&header).unwrap();
    }

    pub fn receive(&mut self) -> Option<Vec<u8>> {
        let mut header = [0; 2];
        self.0.read_exact(&mut header).ok()?;
        assert_eq!(header[1] & 0x80, 0, "server frames are not masked");
        let length = match header[1] & 0x7f {
            126 => {
                let mut bytes = [0; 2];
                self.0.read_exact(&mut bytes).ok()?;
                u16::from_be_bytes(bytes) as usize
            }
            127 => {
                let mut bytes = [0; 8];
                self.0.read_exact(&mut bytes).ok()?;
                usize::try_from(u64::from_be_bytes(bytes)).ok()?
            }
            length => usize::from(length),
        };
        assert!(length <= 4096);
        let mut payload = vec![0; length];
        self.0.read_exact(&mut payload).ok()?;
        match header[0] & 0x0f {
            2 => Some(payload),
            8 => None,
            opcode => panic!("unexpected server opcode {opcode}"),
        }
    }
}

/// How long a device may take to become ready.
const READY_TIMEOUT: Duration = Duration::from_secs(30);

/// What to start.
#[derive(Clone, Default)]
pub struct Launch {
    pub storage: Option<PathBuf>,
    pub scenario: Option<PathBuf>,
    pub extra: Vec<String>,
    /// The `--control-mode` of the run; `None` opens the endpoint (`--control-open`).
    pub mode: Option<&'static str>,
    /// A file with the pre-shared key of the WebSocket endpoint.
    pub psk_file: Option<PathBuf>,
    /// Do not pass `--control-port`: the stored (or default) `control` port applies.
    pub stored_port: bool,
}

impl Launch {
    /// Ephemeral storage and the default scenario.
    pub fn new() -> Self {
        Self::default()
    }

    pub fn storage(mut self, path: &Path) -> Self {
        self.storage = Some(path.to_owned());
        self
    }

    pub fn scenario(mut self, path: &Path) -> Self {
        self.scenario = Some(path.to_owned());
        self
    }

    /// Runs the WebSocket endpoint in `protected` mode instead of opening it for the run.
    pub fn protected(mut self) -> Self {
        self.mode = Some("protected");
        self
    }

    /// Starts with the stored access mode: neither `--control-open` nor `--control-mode`.
    pub fn stored_mode(mut self) -> Self {
        self.mode = Some("");
        self
    }

    /// Runs the WebSocket endpoint in `private` mode.
    pub fn private(mut self) -> Self {
        self.mode = Some("private");
        self
    }

    /// Gives the device the key of `path` (`--control-psk-file`).
    pub fn psk_file(mut self, path: &Path) -> Self {
        self.psk_file = Some(path.to_owned());
        self
    }

    /// Starts on the stored `control` port instead of a free one.
    pub fn stored_port(mut self) -> Self {
        self.stored_port = true;
        self
    }

    pub fn arg(mut self, arg: &str) -> Self {
        self.extra.push(arg.to_owned());
        self
    }
}

/// A running simulator. It is killed when dropped.
pub struct Sim {
    child: Child,
    pub control: SocketAddr,
    pub manage: SocketAddr,
    stderr: Arc<Mutex<String>>,
}

impl Sim {
    /// Starts a device on free ports and waits until it is ready.
    pub fn start(launch: &Launch) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_altruist-insight"));
        command.args(["--log-level", "debug"]);
        if !launch.stored_port {
            command.args(["--control-port", "0"]);
        }
        command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .stdin(Stdio::null());
        match &launch.storage {
            Some(path) => command.arg("--storage").arg(path),
            None => command.arg("--ephemeral"),
        };
        if let Some(scenario) = &launch.scenario {
            command.arg("--scenario").arg(scenario);
        }
        match launch.mode {
            Some("") => &mut command,
            Some(mode) => command.args(["--control-mode", mode]),
            None => command.arg("--control-open"),
        };
        if let Some(path) = &launch.psk_file {
            command.arg("--control-psk-file").arg(path);
        }
        command.args(&launch.extra);
        let mut child = command.spawn().expect("the device starts");

        let stderr = Arc::new(Mutex::new(String::new()));
        let log = stderr.clone();
        let mut err = child.stderr.take().expect("piped stderr");
        std::thread::spawn(move || {
            let mut buffer = [0u8; 4096];
            while let Ok(read) = err.read(&mut buffer) {
                if read == 0 {
                    break;
                }
                log.lock()
                    .unwrap()
                    .push_str(&String::from_utf8_lossy(&buffer[..read]));
            }
        });

        let (lines, ready) = mpsc::channel();
        let out = child.stdout.take().expect("piped stdout");
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if lines.send(line).is_err() {
                    break;
                }
            }
        });

        let mut sim = Self {
            child,
            control: ([127, 0, 0, 1], 0).into(),
            manage: ([127, 0, 0, 1], 0).into(),
            stderr,
        };
        let deadline = Instant::now() + READY_TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            match ready.recv_timeout(remaining) {
                Ok(line) if line.starts_with("READY ") => {
                    for word in line.split_whitespace().skip(1) {
                        match word.split_once('=') {
                            Some(("control", address)) => sim.control = address.parse().unwrap(),
                            Some(("manage", address)) => sim.manage = address.parse().unwrap(),
                            _ => {}
                        }
                    }
                    return sim;
                }
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => panic!(
                    "the device was not ready in {READY_TIMEOUT:?}\n{}",
                    sim.log()
                ),
                Err(RecvTimeoutError::Disconnected) => {
                    let status = sim.child.wait().ok();
                    panic!(
                        "the device ended before it was ready ({status:?})\n{}",
                        sim.log()
                    );
                }
            }
        }
    }

    /// What the device logged so far.
    pub fn log(&self) -> String {
        self.stderr.lock().unwrap().clone()
    }

    /// Sends one management command and returns its reply, which ends with
    /// `ok` or is an `error:` line.
    pub fn manage(&self, line: &str) -> String {
        let mut stream = TcpStream::connect(self.manage).expect("management connects");
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        writeln!(stream, "{line}").unwrap();
        let mut reply = String::new();
        let mut reader = BufReader::new(stream);
        loop {
            let mut next = String::new();
            let read = reader.read_line(&mut next).expect("management answers");
            assert!(
                read > 0,
                "management closed before it answered `{line}`: {reply}"
            );
            reply.push_str(&next);
            if next == "ok\n" || next.starts_with("error:") {
                return reply;
            }
        }
    }

    /// A management command that must succeed.
    pub fn manage_ok(&self, line: &str) -> String {
        let reply = self.manage(line);
        assert!(reply.ends_with("ok\n"), "`{line}` failed: {reply}");
        reply
    }

    /// A control connection that authenticates with `key`, as a client of a protected or private endpoint must to change anything.
    pub async fn secure_device(&self, key: &rohi::WsKey) -> Device<WsLink> {
        let link = WsLink::connect_secure(&self.control.to_string(), Duration::from_secs(10), key)
            .await
            .unwrap_or_else(|e| panic!("cannot connect: {e}\n{}", self.log()));
        let mut device = Device::new(link);
        device.set_timeout(Duration::from_secs(10));
        device
    }

    /// A control connection through the `rohi` client library.
    pub async fn device(&self) -> Device<WsLink> {
        let link = WsLink::connect(&self.control.to_string(), Duration::from_secs(10))
            .await
            .unwrap_or_else(|e| panic!("cannot connect: {e}\n{}", self.log()));
        let mut device = Device::new(link);
        device.set_timeout(Duration::from_secs(10));
        device
    }

    /// Waits for the process to end on its own.
    pub fn wait_exit(&mut self, within: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + within;
        while Instant::now() < deadline {
            if let Some(status) = self.child.try_wait().unwrap() {
                return Some(status);
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        None
    }

    /// Stops the device cleanly and returns its exit status.
    pub fn stop(mut self) -> ExitStatus {
        let _ = self.manage("shutdown");
        match self.wait_exit(Duration::from_secs(10)) {
            Some(status) => status,
            None => panic!("the device did not stop\n{}", self.log()),
        }
    }
}

impl Drop for Sim {
    fn drop(&mut self) {
        if std::thread::panicking() {
            eprintln!("--- device log ---\n{}", self.log());
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Polls `check` until it returns a value; the only waiting the tests do.
pub async fn eventually<T>(
    what: &str,
    within: Duration,
    mut check: impl AsyncFnMut() -> Option<T>,
) -> T {
    let deadline = Instant::now() + within;
    loop {
        if let Some(value) = check().await {
            return value;
        }
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The status fields of `service` by name.
pub async fn fields(device: &mut Device<WsLink>, service: &str) -> HashMap<String, Value> {
    let schema = device.service_schema(service).await.unwrap();
    let status = device.service_status(service).await.unwrap();
    status
        .fields
        .into_iter()
        .filter_map(|field| {
            let name = schema.fields.iter().find(|f| f.id == field.field_id)?;
            Some((name.name.clone(), field.value))
        })
        .collect()
}

/// Health and issue names of `service`.
pub async fn summary(device: &mut Device<WsLink>, service: &str) -> (ServiceHealth, Vec<String>) {
    let status = device.service_status(service).await.unwrap();
    (
        status.summary.health,
        status.issues.into_iter().map(|issue| issue.code).collect(),
    )
}

pub fn text(value: &str) -> Value {
    Value::String(value.to_owned())
}

pub fn set(field_id: u32, value: Value) -> Mutation {
    Mutation {
        field_id,
        op: MutationOp::Set(value),
    }
}

/// The effective text of a field of a config section.
pub async fn config_text(
    device: &mut Device<WsLink>,
    section: &str,
    field_id: u32,
) -> Option<String> {
    let values = device.config_get(section).await.unwrap();
    values
        .entries
        .into_iter()
        .find(|entry| entry.field_id == field_id)
        .and_then(|entry| match entry.state {
            rohi::model::EntryState::Value(Value::String(text)) => Some(text),
            _ => None,
        })
}

/// Field ids of the `wireless` section.
pub mod wireless {
    pub const WIFI_SSID: u32 = 1;
    pub const WIFI_PASSWORD: u32 = 2;
    pub const WIFI_BACKOFF_INITIAL: u32 = 5;
    pub const WIFI_BACKOFF_MAX: u32 = 6;
}

pub fn f32_of(value: Option<&Value>) -> Option<f32> {
    match value {
        Some(Value::F32(value)) => Some(*value),
        _ => None,
    }
}

/// The whole first file of a stream, read in chunks.
pub async fn read_stream_file(
    device: &mut Device<WsLink>,
    stream: &rohi::model::Stream,
    file: u32,
) -> Vec<u8> {
    let mut data = Vec::new();
    loop {
        let chunk = device
            .read_stream(stream, file, data.len() as u64)
            .await
            .unwrap();
        data.extend_from_slice(&chunk.data);
        if chunk.eof {
            return data;
        }
        assert!(!chunk.data.is_empty(), "an empty chunk before the end");
    }
}

/// What the tail of the device returned: the session and reset flag of the
/// boot, the text of the records (empty when the device had nothing new) and
/// the cursor to continue with.
pub struct Tail {
    pub session: u32,
    pub reset: bool,
    /// Lines the device had overwritten before they could be read.
    pub gap: u64,
    pub cursor: u64,
    pub newest: u64,
    pub text: String,
}

impl Tail {
    /// Tail sequence of the last line, 0 when there is none.
    pub fn last_sequence(&self) -> u64 {
        self.text
            .lines()
            .filter_map(|line| line.split(' ').next()?.parse::<u64>().ok())
            .next_back()
            .unwrap_or(0)
    }
}

/// One `logging.tail` page, as the device answered it.
pub async fn tail_page(device: &mut Device<WsLink>, session: u32, after: u64) -> Tail {
    let page = device.tail_logs("logging", session, after).await.unwrap();
    assert!(page.data.len() <= 512, "a page is at most 512 bytes");
    Tail {
        session: page.session,
        reset: page.reset,
        gap: page.gap,
        cursor: page.cursor,
        newest: page.newest_sequence,
        text: String::from_utf8(page.data).unwrap(),
    }
}

/// The pages after `after`, followed with their cursor until an empty page, as
/// one text. `session` and `reset` are those of the first page.
pub async fn tail(device: &mut Device<WsLink>, session: u32, after: u64) -> Tail {
    let mut all = tail_page(device, session, after).await;
    let mut pages = 0;
    while !all.text.is_empty() {
        let next = tail_page(device, all.session, all.cursor).await;
        if next.text.is_empty() {
            break;
        }
        all.text.push_str(&next.text);
        all.cursor = next.cursor;
        all.newest = next.newest;
        pages += 1;
        assert!(pages < 200, "the tail does not end");
    }
    all
}

/// The latest records the device keeps in RAM, as text.
pub async fn tail_text(device: &mut Device<WsLink>) -> String {
    tail(device, 0, 0).await.text
}

/// Every record of the archive in flash, decoded from `logging.download`.
pub async fn archive_text(device: &mut Device<WsLink>) -> String {
    use rohi_sdk::logging::Compression;
    use rohi_sdk::logging::segment::SegmentDecoder;
    use rohi_sdk::logging::segment::text::write_line;

    let stream = match device
        .invoke_outcome("logging", "download", &[])
        .await
        .unwrap()
    {
        rohi::model::ActionOutcome::Stream(stream) => stream,
        other => panic!("download returned {other:?}"),
    };
    let mut text = String::new();
    for file in &stream.files {
        #[cfg(feature = "lz4")]
        let codec = if file.name.ends_with(".lz4") {
            Compression::Lz4
        } else {
            Compression::None
        };
        #[cfg(not(feature = "lz4"))]
        let codec = Compression::None;
        let data = read_stream_file(device, &stream, file.id).await;
        let mut decoder = SegmentDecoder::new(codec);
        decoder
            .push(&data, &mut |record| {
                let _ = write_line(&mut text, &record);
            })
            .unwrap();
    }
    device.close_stream(&stream).await.unwrap();
    text
}
