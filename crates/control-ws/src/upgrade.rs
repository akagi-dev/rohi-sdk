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

//! Bounded RFC 6455 HTTP upgrade and exact Origin allowlisting.
//!
//! The server reads no bytes beyond the HTTP terminator. Requests with an Origin
//! require an exact match in the supplied allowlist; requests without one are
//! accepted. This is browser cross-origin protection, not authentication.

use base64::{Engine, engine::general_purpose::STANDARD};
use embedded_io_async::{Read, Write};
use sha1::{Digest, Sha1};

/// Maximum complete HTTP request header size, including its terminating CRLFs.
pub const MAX_HTTP_HEADER: usize = 896;

/// Why an HTTP upgrade failed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UpgradeError {
    /// The connection ended or its stream failed.
    Io,
    /// The header exceeds [`MAX_HTTP_HEADER`].
    TooLarge,
    /// The HTTP request is malformed or lacks required WebSocket headers.
    Invalid,
    /// A browser Origin was not explicitly allowed.
    Origin,
}

/// Encodes a client's random nonce as its `Sec-WebSocket-Key` header value.
pub fn client_key(nonce: &[u8; 16]) -> [u8; 24] {
    let mut result = [0; 24];
    let _ = STANDARD.encode_slice(nonce, &mut result);
    result
}

/// Computes the RFC 6455 `Sec-WebSocket-Accept` value for a client key.
///
/// This computes a value even for an invalid key; [`server_upgrade`] validates
/// the client's canonical base64-encoded 16-byte nonce before accepting it.
pub fn accept_key(key: &str) -> [u8; 28] {
    let mut hash = Sha1::new();
    hash.update(key.as_bytes());
    hash.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    let mut result = [0; 28];
    let _ = STANDARD.encode_slice(hash.finalize(), &mut result);
    result
}

fn token(value: &str, wanted: &str) -> bool {
    value
        .split(',')
        .any(|part| part.trim().eq_ignore_ascii_case(wanted))
}

fn name_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b)
}

fn validate<'a>(header: &'a [u8], origins: &[&str]) -> Result<&'a str, UpgradeError> {
    let text = core::str::from_utf8(header).map_err(|_| UpgradeError::Invalid)?;
    let mut lines = text.split("\r\n");
    let mut request = lines.next().ok_or(UpgradeError::Invalid)?.split(' ');
    if request.next() != Some("GET") {
        return Err(UpgradeError::Invalid);
    }
    let path = request.next().ok_or(UpgradeError::Invalid)?;
    if !path.starts_with('/')
        || path.bytes().any(|b| b <= 0x20 || b >= 0x7f)
        || request.next() != Some("HTTP/1.1")
        || request.next().is_some()
    {
        return Err(UpgradeError::Invalid);
    }
    let (mut host, mut connection, mut upgrade, mut version, mut key, mut origin, mut length) =
        (None, None, None, None, None, None, None);
    for line in lines {
        if line.is_empty() {
            break;
        }
        let (name, value) = line.split_once(':').ok_or(UpgradeError::Invalid)?;
        if name.is_empty()
            || !name.bytes().all(name_byte)
            || value.bytes().any(|b| (b < 0x20 && b != b'\t') || b == 0x7f)
        {
            return Err(UpgradeError::Invalid);
        }
        let value = value.trim_matches([' ', '\t']);
        let field = if name.eq_ignore_ascii_case("host") {
            &mut host
        } else if name.eq_ignore_ascii_case("connection") {
            &mut connection
        } else if name.eq_ignore_ascii_case("upgrade") {
            &mut upgrade
        } else if name.eq_ignore_ascii_case("sec-websocket-version") {
            &mut version
        } else if name.eq_ignore_ascii_case("sec-websocket-key") {
            &mut key
        } else if name.eq_ignore_ascii_case("origin") {
            &mut origin
        } else if name.eq_ignore_ascii_case("content-length") {
            &mut length
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            return Err(UpgradeError::Invalid);
        } else {
            continue;
        };
        if field.replace(value).is_some() {
            return Err(UpgradeError::Invalid);
        }
    }
    if host.is_none_or(str::is_empty)
        || !connection.is_some_and(|s| token(s, "upgrade"))
        || !upgrade.is_some_and(|s| s.eq_ignore_ascii_case("websocket"))
        || version != Some("13")
        || length.is_some_and(|s| s != "0")
    {
        return Err(UpgradeError::Invalid);
    }
    if origin.is_some_and(|s| !origins.contains(&s)) {
        return Err(UpgradeError::Origin);
    }
    let key = key.ok_or(UpgradeError::Invalid)?;
    let mut decoded = [0; 16];
    if key.len() != 24 || STANDARD.decode_slice(key, &mut decoded) != Ok(16) {
        return Err(UpgradeError::Invalid);
    }
    Ok(key)
}

/// Upgrades a server stream, allowing only exact listed browser origins.
///
/// The caller owns the absolute deadline across this operation and any following
/// authentication. There is no allocation or read-ahead into the first frame.
///
/// # Errors
///
/// Returns [`UpgradeError`] for I/O, oversized/malformed requests or a refused
/// Origin. On error the caller must drop the stream; it cannot be reused.
pub async fn server_upgrade<S: Read + Write>(
    stream: &mut S,
    origins: &[&str],
) -> Result<(), UpgradeError> {
    let mut header = [0; MAX_HTTP_HEADER];
    let mut used = 0;
    loop {
        if used == header.len() {
            return Err(UpgradeError::TooLarge);
        }
        stream
            .read_exact(&mut header[used..used + 1])
            .await
            .map_err(|_| UpgradeError::Io)?;
        used += 1;
        if used >= 4 && &header[used - 4..used] == b"\r\n\r\n" {
            break;
        }
    }
    let accepted = accept_key(validate(&header[..used], origins)?);
    stream.write_all(
        b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "
    ).await.map_err(|_| UpgradeError::Io)?;
    stream
        .write_all(&accepted)
        .await
        .map_err(|_| UpgradeError::Io)?;
    stream
        .write_all(b"\r\n\r\n")
        .await
        .map_err(|_| UpgradeError::Io)?;
    stream.flush().await.map_err(|_| UpgradeError::Io)
}
