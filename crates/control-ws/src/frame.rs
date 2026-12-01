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

//! Streaming, bounded RFC 6455 server framing.
//!
//! [`MessageReader`] unmasks directly into caller-provided slices. It accepts
//! binary messages and continuations only, handles ping/pong/close between
//! fragments, and limits both aggregate bytes and frame count. A reader must be
//! consumed to its message end before another is started.

use crate::Timed;
use core::time::Duration;
use embedded_io_async::{Read, Write};

/// Maximum frames, including interleaved controls, consumed by one message.
pub const MAX_FRAGMENTS: usize = 32;
/// The explicit plaintext channel preamble.
pub const fn plain_preamble() -> [u8; 5] {
    *b"ROHP\x01"
}

/// A stream or WebSocket protocol failure.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FrameError {
    /// I/O failed, including truncation or an enforced deadline.
    Io,
    /// A frame violates RFC 6455 or the binary-only protocol.
    Protocol,
    /// The byte or fragment bound was exceeded.
    TooLarge,
    /// The peer sent a valid close frame.
    Closed,
}

/// Writes one unmasked server binary frame from disjoint payload slices.
///
/// The slices are sent consecutively without copying them into another message
/// buffer. The caller must enforce its write deadline.
///
/// # Errors
///
/// Returns [`FrameError::TooLarge`] if the combined length exceeds `u16::MAX`,
/// or [`FrameError::Io`] if a write fails.
pub async fn write_binary<S: Write>(stream: &mut S, parts: &[&[u8]]) -> Result<(), FrameError> {
    let len = parts
        .iter()
        .try_fold(0usize, |n, p| n.checked_add(p.len()))
        .filter(|&n| n <= u16::MAX as usize)
        .ok_or(FrameError::TooLarge)?;
    write_header(stream, 2, len).await?;
    for part in parts {
        stream.write_all(part).await.map_err(|_| FrameError::Io)?;
    }
    stream.flush().await.map_err(|_| FrameError::Io)
}

async fn write_header<S: Write>(stream: &mut S, opcode: u8, len: usize) -> Result<(), FrameError> {
    let mut header = [0x80 | opcode, len as u8, 0, 0];
    let count = if len < 126 {
        2
    } else {
        header[1] = 126;
        header[2..].copy_from_slice(&(len as u16).to_be_bytes());
        4
    };
    stream
        .write_all(&header[..count])
        .await
        .map_err(|_| FrameError::Io)
}

/// Sends an unmasked close frame with the supplied status code.
///
/// # Errors
///
/// Returns [`FrameError::Io`] when writing or flushing fails.
pub async fn write_close<S: Write>(stream: &mut S, code: u16) -> Result<(), FrameError> {
    write_header(stream, 8, 2).await?;
    stream
        .write_all(&code.to_be_bytes())
        .await
        .map_err(|_| FrameError::Io)?;
    stream.flush().await.map_err(|_| FrameError::Io)
}

struct Header {
    fin: bool,
    opcode: u8,
    len: usize,
    mask: [u8; 4],
}

/// An in-progress binary message with no full-message buffer.
///
/// Construct with [`MessageReader::begin`], then use [`Self::read`] or
/// [`Self::read_exact`] into direct hub storage. [`Self::finish`] checks that no
/// bytes remain (including continuation fragments). Dropping this reader
/// requires closing the underlying stream: partially read frames cannot be
/// resynchronized.
pub struct MessageReader {
    remaining: usize,
    offset: usize,
    mask: [u8; 4],
    fin: bool,
    started: bool,
    frames: usize,
    total: usize,
    max: usize,
}

impl MessageReader {
    /// Starts a binary message, processing preceding controls.
    ///
    /// `deadline` is installed once, after the very first frame byte; `None`
    /// preserves an existing handshake deadline. A stream's idle limit applies
    /// before that first byte.
    ///
    /// # Errors
    ///
    /// Returns [`FrameError`] on malformed/oversized frames or I/O. `Ok(None)`
    /// means clean EOF before any frame or a valid peer close.
    pub async fn begin<S: Timed>(
        stream: &mut S,
        max: usize,
        deadline: Option<Duration>,
    ) -> Result<Option<Self>, FrameError> {
        let mut reader = Self {
            remaining: 0,
            offset: 0,
            mask: [0; 4],
            fin: false,
            started: false,
            frames: 0,
            total: 0,
            max,
        };
        let mut first = [0; 1];
        if stream.read(&mut first).await.map_err(|_| FrameError::Io)? == 0 {
            return Ok(None);
        }
        if let Some(deadline) = deadline {
            stream.set_deadline(Some(deadline));
        }
        match reader.next(stream, Some(first[0])).await {
            Ok(()) => Ok(Some(reader)),
            Err(FrameError::Closed) => Ok(None),
            Err(e) => Err(e),
        }
    }

    async fn header<S: Read>(stream: &mut S, first: Option<u8>) -> Result<Header, FrameError> {
        let mut bytes = [0; 2];
        if let Some(first) = first {
            bytes[0] = first;
            stream
                .read_exact(&mut bytes[1..])
                .await
                .map_err(|_| FrameError::Io)?;
        } else {
            stream
                .read_exact(&mut bytes)
                .await
                .map_err(|_| FrameError::Io)?;
        }
        let fin = bytes[0] & 0x80 != 0;
        let opcode = bytes[0] & 0xf;
        if bytes[0] & 0x70 != 0 || bytes[1] & 0x80 == 0 {
            return Err(FrameError::Protocol);
        }
        let small = bytes[1] & 0x7f;
        let len = match small {
            126 => {
                let mut extended = [0; 2];
                stream
                    .read_exact(&mut extended)
                    .await
                    .map_err(|_| FrameError::Io)?;
                let len = u16::from_be_bytes(extended) as usize;
                if len < 126 {
                    return Err(FrameError::Protocol);
                }
                len
            }
            127 => {
                let mut extended = [0; 8];
                stream
                    .read_exact(&mut extended)
                    .await
                    .map_err(|_| FrameError::Io)?;
                let len = u64::from_be_bytes(extended);
                if len & (1 << 63) != 0 || len < 65536 {
                    return Err(FrameError::Protocol);
                }
                return Err(FrameError::TooLarge);
            }
            n => n as usize,
        };
        if opcode >= 8 && (!fin || len > 125) {
            return Err(FrameError::Protocol);
        }
        let mut mask = [0; 4];
        stream
            .read_exact(&mut mask)
            .await
            .map_err(|_| FrameError::Io)?;
        Ok(Header {
            fin,
            opcode,
            len,
            mask,
        })
    }

    async fn next<S: Read + Write>(
        &mut self,
        stream: &mut S,
        mut first: Option<u8>,
    ) -> Result<(), FrameError> {
        loop {
            self.frames += 1;
            if self.frames > MAX_FRAGMENTS {
                return Err(FrameError::TooLarge);
            }
            let h = Self::header(stream, first.take()).await?;
            match h.opcode {
                0 | 2 => {
                    if (h.opcode == 0) != self.started {
                        return Err(FrameError::Protocol);
                    }
                    self.total = self
                        .total
                        .checked_add(h.len)
                        .filter(|&n| n <= self.max)
                        .ok_or(FrameError::TooLarge)?;
                    self.remaining = h.len;
                    self.offset = 0;
                    self.mask = h.mask;
                    self.fin = h.fin;
                    self.started = true;
                    return Ok(());
                }
                8..=10 => {
                    let mut data = [0; 125];
                    stream
                        .read_exact(&mut data[..h.len])
                        .await
                        .map_err(|_| FrameError::Io)?;
                    for (i, b) in data[..h.len].iter_mut().enumerate() {
                        *b ^= h.mask[i % 4];
                    }
                    if h.opcode == 8 {
                        if h.len == 1 {
                            return Err(FrameError::Protocol);
                        }
                        if h.len >= 2 {
                            let code = u16::from_be_bytes([data[0], data[1]]);
                            if !(matches!(code, 1000..=1003 | 1007..=1014 | 3000..=4999))
                                || core::str::from_utf8(&data[2..h.len]).is_err()
                            {
                                return Err(FrameError::Protocol);
                            }
                        }
                        write_header(stream, 8, h.len).await?;
                        stream
                            .write_all(&data[..h.len])
                            .await
                            .map_err(|_| FrameError::Io)?;
                        stream.flush().await.map_err(|_| FrameError::Io)?;
                        return Err(FrameError::Closed);
                    }
                    if h.opcode == 9 {
                        write_header(stream, 10, h.len).await?;
                        stream
                            .write_all(&data[..h.len])
                            .await
                            .map_err(|_| FrameError::Io)?;
                        stream.flush().await.map_err(|_| FrameError::Io)?;
                    }
                }
                _ => return Err(FrameError::Protocol),
            }
        }
    }

    /// Reads unmasked bytes, crossing continuation frames as necessary.
    ///
    /// Returns zero at the end of the message or for an empty output slice.
    ///
    /// # Errors
    ///
    /// Returns [`FrameError`] for I/O, invalid frames, peer close or exceeded bounds.
    pub async fn read<S: Read + Write>(
        &mut self,
        stream: &mut S,
        out: &mut [u8],
    ) -> Result<usize, FrameError> {
        if out.is_empty() {
            return Ok(0);
        }
        while self.remaining == 0 {
            if self.fin {
                return Ok(0);
            }
            self.next(stream, None).await?;
        }
        let take = self.remaining.min(out.len());
        let n = stream
            .read(&mut out[..take])
            .await
            .map_err(|_| FrameError::Io)?;
        if n == 0 {
            return Err(FrameError::Io);
        }
        for (i, byte) in out[..n].iter_mut().enumerate() {
            *byte ^= self.mask[(self.offset + i) % 4];
        }
        self.remaining -= n;
        self.offset += n;
        Ok(n)
    }

    /// Fills a slice from this message without crossing its end.
    ///
    /// # Errors
    ///
    /// Returns [`FrameError::Protocol`] if the message is too short, or any error
    /// from [`Self::read`].
    pub async fn read_exact<S: Read + Write>(
        &mut self,
        stream: &mut S,
        mut out: &mut [u8],
    ) -> Result<(), FrameError> {
        while !out.is_empty() {
            let n = self.read(stream, out).await?;
            if n == 0 {
                return Err(FrameError::Protocol);
            }
            out = &mut out[n..];
        }
        Ok(())
    }

    /// Requires that this message has no unread payload, allowing empty final continuations.
    ///
    /// # Errors
    ///
    /// Returns [`FrameError::Protocol`] if extra payload remains, or any error
    /// from [`Self::read`].
    pub async fn finish<S: Read + Write>(&mut self, stream: &mut S) -> Result<(), FrameError> {
        let mut byte = [0; 1];
        if self.read(stream, &mut byte).await? == 0 {
            Ok(())
        } else {
            Err(FrameError::Protocol)
        }
    }
}
