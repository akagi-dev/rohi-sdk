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

//! Bounded RFC 6455 binary WebSocket client for the control protocol.
//!
//! The HTTP upgrade verifies the server's accept key. Every outgoing frame has
//! a fresh random mask. Plaintext sends the `ROHP` preamble as the first binary
//! message, then raw Protobuf messages without a length prefix. Secure links
//! exchange the existing handshake messages, then carry each authenticated
//! record (header, ciphertext and tag) in one binary message.
//!
//! Receive buffers and fragmented binary messages are bounded by the protocol's
//! response limit, including secure-record overhead. Ping, pong and close are
//! handled at the link layer; text messages and negotiated extensions are not
//! supported. Receiving is cancel safe; cancelling a send requires reconnecting.

use std::net::Ipv6Addr;
use std::time::Duration;

use rohi_control_proto::limits::{MAX_REQUEST_LEN, MAX_RESPONSE_LEN};
use rohi_control_ws::frame::plain_preamble;
use rohi_control_ws::secure::{
    Channel, ClientHandshake, NONCE_LEN, RECORD_HEADER_LEN, SERVER_HELLO_LEN, TAG_LEN,
};
use rohi_control_ws::upgrade::{accept_key, client_key};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::error::{Error, Result};
use crate::psk::WsKey;
use crate::session::{ClientTransport, Framing};

const MAX_HTTP_HEADER: usize = 4096;
const MAX_MESSAGE: usize = MAX_RESPONSE_LEN + RECORD_HEADER_LEN + TAG_LEN;
const MAX_FRAME_BUFFER: usize = MAX_MESSAGE + 10;

/// A connected WebSocket device.
pub struct WsLink {
    stream: TcpStream,
    buffer: Vec<u8>,
    fragments: Vec<u8>,
    fragmented: bool,
    closed: bool,
    pending: Vec<u8>,
    written: usize,
    channel: Option<Channel>,
}

struct Endpoint {
    authority: String,
    socket: String,
    path: String,
}

fn invalid_endpoint() -> Error {
    Error::InvalidInput("expected ws://HOST[:PORT][/PATH] or HOST:PORT".into())
}

impl Endpoint {
    fn parse(endpoint: &str) -> Result<Self> {
        if endpoint.to_ascii_lowercase().starts_with("tcp://") {
            return Err(Error::InvalidInput(
                "tcp:// is no longer supported; use ws://HOST:PORT instead".into(),
            ));
        }
        let value = endpoint.strip_prefix("ws://").unwrap_or(endpoint);
        if value.is_empty()
            || value.contains("://")
            || value
                .bytes()
                .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
            || value.contains(['#', '@', '\\'])
            || !value.is_ascii()
        {
            return Err(invalid_endpoint());
        }
        let split = value.find(['/', '?']).unwrap_or(value.len());
        let authority = &value[..split];
        let suffix = &value[split..];
        let path = if suffix.is_empty() {
            "/".to_owned()
        } else if suffix.starts_with('?') {
            format!("/{suffix}")
        } else {
            suffix.to_owned()
        };
        let (host, port) = if let Some(ipv6) = authority.strip_prefix('[') {
            let (host, rest) = ipv6.split_once(']').ok_or_else(invalid_endpoint)?;
            host.parse::<Ipv6Addr>().map_err(|_| invalid_endpoint())?;
            let port = if rest.is_empty() {
                80
            } else {
                rest.strip_prefix(':')
                    .ok_or_else(invalid_endpoint)?
                    .parse::<u16>()
                    .map_err(|_| invalid_endpoint())?
            };
            (format!("[{host}]"), port)
        } else {
            let (host, port) = match authority.split_once(':') {
                Some((host, port)) => (host, port.parse::<u16>().map_err(|_| invalid_endpoint())?),
                None => (authority, 80),
            };
            if host.is_empty()
                || !host
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
            {
                return Err(invalid_endpoint());
            }
            (host.to_owned(), port)
        };
        if port == 0 || path.len() + authority.len() > MAX_HTTP_HEADER / 2 {
            return Err(invalid_endpoint());
        }
        Ok(Self {
            authority: authority.to_owned(),
            socket: format!("{host}:{port}"),
            path,
        })
    }
}

#[cfg(feature = "cli")]
pub(crate) fn validate_endpoint(endpoint: &str) -> Result<()> {
    Endpoint::parse(endpoint).map(|_| ())
}

fn link_error(error: impl std::fmt::Display) -> Error {
    Error::Ws(error.to_string())
}

fn protocol(message: &str) -> Error {
    Error::Protocol(message.to_owned())
}

fn token(value: &str, wanted: &str) -> bool {
    value
        .split(',')
        .any(|value| value.trim().eq_ignore_ascii_case(wanted))
}

fn verify_upgrade(bytes: &[u8], key: &str) -> Result<()> {
    let response =
        std::str::from_utf8(bytes).map_err(|_| link_error("invalid HTTP upgrade response"))?;
    let mut lines = response.split("\r\n");
    let status = lines.next().unwrap_or_default();
    if status.split_whitespace().take(2).collect::<Vec<_>>() != ["HTTP/1.1", "101"] {
        return Err(link_error(
            "the endpoint refused the WebSocket HTTP upgrade",
        ));
    }
    let mut upgrade = false;
    let mut connection = false;
    let mut accept = None;
    for line in lines.filter(|line| !line.is_empty()) {
        let (name, value) = line
            .split_once(':')
            .ok_or_else(|| link_error("malformed HTTP upgrade header"))?;
        if name.is_empty()
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || value.bytes().any(|b| b.is_ascii_control() && b != b'\t')
        {
            return Err(link_error("malformed HTTP upgrade header"));
        }
        match name.to_ascii_lowercase().as_str() {
            "upgrade" => upgrade |= token(value, "websocket"),
            "connection" => connection |= token(value, "upgrade"),
            "sec-websocket-accept" if accept.is_none() => accept = Some(value.trim()),
            "sec-websocket-accept" => return Err(link_error("duplicate WebSocket accept key")),
            "sec-websocket-extensions" | "sec-websocket-protocol" => {
                return Err(link_error("unsolicited WebSocket extension or subprotocol"));
            }
            _ => {}
        }
    }
    if !upgrade || !connection || accept.map(str::as_bytes) != Some(accept_key(key).as_slice()) {
        return Err(link_error("invalid WebSocket upgrade or accept key"));
    }
    Ok(())
}

impl WsLink {
    async fn open(endpoint: &str, wait: Duration) -> Result<Self> {
        let endpoint = Endpoint::parse(endpoint)?;
        timeout(wait, async {
            let mut stream = TcpStream::connect(&endpoint.socket).await.map_err(link_error)?;
            stream.set_nodelay(true).map_err(link_error)?;
            let mut nonce = [0; 16];
            crate::psk::random(&mut nonce)?;
            let encoded = client_key(&nonce);
            let key = std::str::from_utf8(&encoded).map_err(link_error)?;
            let request = format!(
                "GET {} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n",
                endpoint.path, endpoint.authority
            );
            stream.write_all(request.as_bytes()).await.map_err(link_error)?;
            let mut buffer = Vec::new();
            loop {
                if let Some(end) = buffer.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                    let end = end + 4;
                    if end > MAX_HTTP_HEADER {
                        return Err(link_error("HTTP upgrade response exceeds the header limit"));
                    }
                    verify_upgrade(&buffer[..end], key)?;
                    buffer.drain(..end);
                    return Ok(Self {
                        stream,
                        buffer,
                        fragments: Vec::new(),
                        fragmented: false,
                        closed: false,
                        pending: Vec::new(),
                        written: 0,
                        channel: None,
                    });
                }
                if buffer.len() >= MAX_HTTP_HEADER {
                    return Err(link_error("HTTP upgrade response exceeds the header limit"));
                }
                let mut chunk = [0; 512];
                let read = stream.read(&mut chunk).await.map_err(link_error)?;
                if read == 0 {
                    return Err(link_error("connection closed during the HTTP upgrade"));
                }
                buffer.extend_from_slice(&chunk[..read]);
            }
        })
        .await
        .map_err(|_| link_error("connection or WebSocket upgrade timed out"))?
    }

    /// Connects to `ws://HOST[:PORT][/PATH]` (or `HOST:PORT`) in plaintext.
    ///
    /// Sends the plaintext preamble as the first binary message. Access to
    /// requests is still decided by the device's access mode.
    ///
    /// # Errors
    ///
    /// [`Error::InvalidInput`] for an invalid endpoint or unavailable entropy,
    /// [`Error::Ws`] if connecting or upgrading fails or times out.
    pub async fn connect(endpoint: &str, wait: Duration) -> Result<Self> {
        let mut link = Self::open(endpoint, wait).await?;
        timeout(wait, link.write_frame(2, &plain_preamble()))
            .await
            .map_err(|_| link_error("plaintext preamble timed out"))??;
        Ok(link)
    }

    /// Connects and authenticates using the existing pre-shared-key handshake.
    ///
    /// Handshake messages and sealed records each occupy one binary WebSocket
    /// message. A device that does not prove knowledge of `key` is refused.
    ///
    /// # Errors
    ///
    /// [`Error::InvalidInput`] for invalid endpoints or unavailable entropy,
    /// [`Error::Ws`] for connection, upgrade or handshake I/O errors/timeouts,
    /// [`Error::Protocol`] for invalid WebSocket messages, and
    /// [`Error::Unauthorized`] for an invalid server proof.
    pub async fn connect_secure(endpoint: &str, wait: Duration, key: &WsKey) -> Result<Self> {
        let mut link = Self::open(endpoint, wait).await?;
        let mut nonce = [0; NONCE_LEN];
        crate::psk::random(&mut nonce)?;
        let (handshake, hello) = ClientHandshake::start(key.as_bytes(), &nonce);
        timeout(wait, async {
            link.write_frame(2, &hello).await?;
            let server_hello = link.read_message().await?;
            let server_hello: &[u8; SERVER_HELLO_LEN] = server_hello
                .as_slice()
                .try_into()
                .map_err(|_| protocol("invalid server handshake message length"))?;
            let (channel, finish) = handshake.on_server_hello(server_hello).map_err(|_| {
                Error::Unauthorized("the device did not prove that it knows the key".into())
            })?;
            link.write_frame(2, &finish).await?;
            link.channel = Some(channel);
            Ok::<_, Error>(())
        })
        .await
        .map_err(|_| link_error("the secure handshake timed out"))??;
        Ok(link)
    }

    /// Sends a normal WebSocket close and closes the socket.
    ///
    /// # Errors
    ///
    /// [`Error::Ws`] for socket I/O errors, or [`Error::InvalidInput`] if
    /// entropy for the close frame's mask is unavailable.
    pub async fn disconnect(mut self) -> Result<()> {
        if !self.closed {
            self.write_frame(8, &1000u16.to_be_bytes()).await?;
        }
        self.stream.shutdown().await.map_err(link_error)
    }

    async fn write_frame(&mut self, opcode: u8, data: &[u8]) -> Result<()> {
        self.flush_frame().await?;
        self.queue_frame(opcode, data)?;
        self.flush_frame().await
    }

    fn queue_frame(&mut self, opcode: u8, data: &[u8]) -> Result<()> {
        if self.closed {
            return Err(link_error("connection closed"));
        }
        let mut mask = [0; 4];
        crate::psk::random(&mut mask)?;
        let mut frame = Vec::with_capacity(data.len() + 14);
        frame.push(0x80 | opcode);
        if data.len() < 126 {
            frame.push(0x80 | data.len() as u8);
        } else if data.len() <= u16::MAX as usize {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(data.len() as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(data.len() as u64).to_be_bytes());
        }
        frame.extend_from_slice(&mask);
        frame.extend(data.iter().enumerate().map(|(i, byte)| byte ^ mask[i % 4]));
        self.pending = frame;
        self.written = 0;
        Ok(())
    }

    // Keep progress in the link, so cancelling a receive while answering a ping
    // cannot leave half a control frame on the wire.
    async fn flush_frame(&mut self) -> Result<()> {
        while self.written < self.pending.len() {
            let written = self
                .stream
                .write(&self.pending[self.written..])
                .await
                .map_err(link_error)?;
            if written == 0 {
                return Err(link_error("connection closed while sending a frame"));
            }
            self.written += written;
        }
        self.pending.clear();
        self.written = 0;
        Ok(())
    }

    fn take_frame(&mut self) -> Result<Option<(bool, u8, Vec<u8>)>> {
        if self.buffer.len() < 2 {
            return Ok(None);
        }
        let first = self.buffer[0];
        let second = self.buffer[1];
        let fin = first & 0x80 != 0;
        let opcode = first & 0x0f;
        if first & 0x70 != 0 || second & 0x80 != 0 {
            return Err(protocol("reserved bits or masked server WebSocket frame"));
        }
        let (header, length) = match second & 0x7f {
            126 => {
                let Some(bytes) = self.buffer.get(2..4) else {
                    return Ok(None);
                };
                let length = u16::from_be_bytes([bytes[0], bytes[1]]) as usize;
                if length < 126 {
                    return Err(protocol("noncanonical WebSocket frame length"));
                }
                (4, length)
            }
            127 => {
                let Some(bytes) = self.buffer.get(2..10) else {
                    return Ok(None);
                };
                let mut encoded = [0; 8];
                encoded.copy_from_slice(bytes);
                let length = u64::from_be_bytes(encoded);
                if length < 65536 || length > MAX_MESSAGE as u64 {
                    return Err(protocol("invalid or oversized WebSocket frame length"));
                }
                (10, length as usize)
            }
            length => (2, length as usize),
        };
        if !matches!(opcode, 0 | 2 | 8 | 9 | 10)
            || (opcode >= 8 && (!fin || length > 125))
            || length > MAX_MESSAGE
            || (opcode < 8 && self.fragments.len() + length > MAX_MESSAGE)
        {
            return Err(protocol("unsupported or oversized WebSocket frame"));
        }
        if self.buffer.len() < header + length {
            return Ok(None);
        }
        let payload = self.buffer[header..header + length].to_vec();
        self.buffer.drain(..header + length);
        Ok(Some((fin, opcode, payload)))
    }

    async fn read_message(&mut self) -> Result<Vec<u8>> {
        loop {
            self.flush_frame().await?;
            if self.closed {
                return Err(link_error("connection closed"));
            }
            if let Some((fin, opcode, payload)) = self.take_frame()? {
                match opcode {
                    2 if !self.fragmented && fin => return Ok(payload),
                    2 if !self.fragmented => {
                        self.fragments = payload;
                        self.fragmented = true;
                    }
                    0 if self.fragmented => {
                        self.fragments.extend_from_slice(&payload);
                        if fin {
                            self.fragmented = false;
                            return Ok(std::mem::take(&mut self.fragments));
                        }
                    }
                    8 => {
                        if payload.len() == 1 {
                            return Err(protocol("invalid WebSocket close payload"));
                        }
                        if payload.len() >= 2 {
                            let code = u16::from_be_bytes([payload[0], payload[1]]);
                            if !(matches!(code, 1000..=1003 | 1007..=1014 | 3000..=4999))
                                || std::str::from_utf8(&payload[2..]).is_err()
                            {
                                return Err(protocol("invalid WebSocket close status or reason"));
                            }
                        }
                        self.queue_frame(8, &payload)?;
                        self.closed = true;
                    }
                    9 => self.write_frame(10, &payload).await?,
                    10 => {}
                    _ => return Err(protocol("invalid WebSocket continuation sequence")),
                }
                continue;
            }
            let mut chunk = [0; 512];
            let remaining = MAX_FRAME_BUFFER
                .checked_sub(self.buffer.len())
                .filter(|&remaining| remaining > 0)
                .ok_or_else(|| protocol("WebSocket receive buffer limit exceeded"))?;
            let limit = chunk.len().min(remaining);
            let read = self
                .stream
                .read(&mut chunk[..limit])
                .await
                .map_err(link_error)?;
            if read == 0 {
                self.closed = true;
                return Err(link_error("connection closed"));
            }
            self.buffer.extend_from_slice(&chunk[..read]);
        }
    }
}

impl ClientTransport for WsLink {
    fn max_payload(&self) -> usize {
        MAX_REQUEST_LEN
    }

    fn framing(&self) -> Framing {
        Framing::Messages
    }

    async fn send(&mut self, message: &[u8]) -> Result<()> {
        if message.is_empty() || message.len() > MAX_REQUEST_LEN {
            return Err(Error::TooLarge);
        }
        let mut record = message.to_vec();
        if let Some(channel) = self.channel.as_mut() {
            let (header, tag) = channel
                .seal(&mut record)
                .map_err(|e| protocol(&format!("cannot seal the request: {e:?}")))?;
            let mut sealed = Vec::with_capacity(RECORD_HEADER_LEN + record.len() + TAG_LEN);
            sealed.extend_from_slice(&header);
            sealed.extend_from_slice(&record);
            sealed.extend_from_slice(&tag);
            record = sealed;
        }
        self.write_frame(2, &record).await
    }

    async fn recv(&mut self) -> Result<Vec<u8>> {
        let result = async {
            let record = self.read_message().await?;
            let Some(channel) = self.channel.as_mut() else {
                if record.is_empty() || record.len() > MAX_RESPONSE_LEN {
                    return Err(protocol("empty or oversized response message"));
                }
                return Ok(record);
            };
            let header: [u8; RECORD_HEADER_LEN] = record
                .get(..RECORD_HEADER_LEN)
                .and_then(|bytes| bytes.try_into().ok())
                .ok_or_else(|| protocol("truncated secure record header"))?;
            let length = channel
                .open_header(header, MAX_RESPONSE_LEN)
                .map_err(|e| protocol(&format!("invalid secure response header: {e:?}")))?;
            if record.len() != RECORD_HEADER_LEN + length + TAG_LEN {
                return Err(protocol(
                    "secure record must occupy exactly one WebSocket message",
                ));
            }
            let mut data = record[RECORD_HEADER_LEN..RECORD_HEADER_LEN + length].to_vec();
            let mut tag = [0; TAG_LEN];
            tag.copy_from_slice(&record[RECORD_HEADER_LEN + length..]);
            channel
                .open(header, &mut data, &tag)
                .map_err(|e| protocol(&format!("response did not authenticate: {e:?}")))?;
            Ok(data)
        }
        .await;
        if result.is_err() {
            self.closed = true;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn receive_buffer_never_reads_beyond_the_frame_limit() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut peer, _) = listener.accept().await.unwrap();
        let mut buffer = vec![0x82, 126];
        buffer.extend_from_slice(&(MAX_MESSAGE as u16).to_be_bytes());
        buffer.extend_from_slice(&vec![0x42; MAX_MESSAGE - 1]);
        let mut link = WsLink {
            stream: client,
            buffer,
            fragments: Vec::new(),
            fragmented: false,
            closed: false,
            pending: Vec::new(),
            written: 0,
            channel: None,
        };
        let mut bytes = vec![0x42];
        bytes.extend_from_slice(&[0x82, 1, 0x43].repeat(170));
        peer.write_all(&bytes).await.unwrap();
        let mut peek = [0; 512];
        timeout(Duration::from_secs(5), async {
            while link.stream.peek(&mut peek).await.unwrap() < bytes.len() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        assert_eq!(link.read_message().await.unwrap(), vec![0x42; MAX_MESSAGE]);
        assert!(link.buffer.len() <= MAX_FRAME_BUFFER - (MAX_MESSAGE + 4));
        assert_eq!(link.read_message().await.unwrap(), [0x43]);
    }
}
