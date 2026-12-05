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
    frame::{self, FrameError, MessageReader},
    secure::{
        CLIENT_FINISH_LEN, CLIENT_HELLO_LEN, Channel, NONCE_LEN, PSK_LEN, RECORD_HEADER_LEN,
        ServerHandshake, TAG_LEN,
    },
    upgrade::{self, UpgradeError},
};
use core::{fmt::Debug, time::Duration};
use embedded_io_async::{Read, Write};
use rohi_control::{Connection, ControlHub, Transport};
use rohi_control_proto::limits::MAX_REQUEST_LEN;
use zeroize::Zeroizing;

/// Endpoint error categories.
pub mod error_kind {
    /// Invalid HTTP or WebSocket framing.
    pub const FRAME: u8 = 1;
    /// I/O, truncation or absolute deadline expiry.
    pub const IO: u8 = 2;
    /// No hub session or request slot.
    pub const BUSY: u8 = 3;
    /// A handshake or secure record did not authenticate.
    pub const AUTH: u8 = 4;
    /// A secure connection has no PSK or random source.
    pub const NO_PSK: u8 = 5;
}

/// Absolute limit shared by HTTP upgrade, preamble and secure handshake.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Absolute limit for one request (all fragments and controls), or one response write.
pub const RECORD_TIMEOUT: Duration = Duration::from_secs(10);

/// An ordered stream with an absolute read/write deadline.
///
/// Implementors must not extend a deadline when individual bytes arrive.
pub trait Timed: Read + Write {
    /// Replaces the deadline with a limit relative to this call.
    ///
    /// Pending I/O must fail with `embedded_io_async::ErrorKind::TimedOut` once
    /// this limit expires. `None` removes this deadline; the platform may still
    /// enforce an idle timeout.
    fn set_deadline(&mut self, limit: Option<Duration>);
}

/// A cancel-safe source of accepted client streams.
///
/// Dropping `accept` must not lose a connection that was not returned.
#[allow(async_fn_in_trait)]
pub trait Acceptor {
    /// Ordered stream; dropping it closes the connection.
    type Stream: Timed;
    /// Fatal listener failure; implementations handle transient failures internally.
    type Error: Debug;
    /// Waits for the next stream.
    ///
    /// # Errors
    ///
    /// Returns a fatal platform listener error.
    async fn accept(&mut self) -> Result<Self::Stream, Self::Error>;
}

/// Supplies the current platform-owned pre-shared key for each handshake.
pub trait PskSource {
    /// Returns a copied key, or `None` when none is provisioned.
    ///
    /// The serving loop wipes this copy after use, including cancellation.
    fn psk(&self) -> Option<[u8; PSK_LEN]>;
}

impl PskSource for () {
    fn psk(&self) -> Option<[u8; PSK_LEN]> {
        None
    }
}

/// Explicit browser Origin policy; this does not authenticate native clients.
#[derive(Clone, Copy, Debug, Default)]
pub enum OriginPolicy<'o> {
    /// Rejects every request containing an Origin header.
    #[default]
    DenyBrowser,
    /// Accepts only exact (case-sensitive) listed Origin values.
    AllowList(&'o [&'o str]),
}

impl<'o> OriginPolicy<'o> {
    fn origins(self) -> &'o [&'o str] {
        match self {
            Self::DenyBrowser => &[],
            Self::AllowList(origins) => origins,
        }
    }
}

/// WebSocket frontend owning its listener and borrowing a control hub.
///
/// Requests are unmasked and decrypted directly in the hub request slot;
/// responses are encrypted and written directly from the hub response slot.
/// One client and one request are served at a time by [`Self::run`].
pub struct ControlWs<'h, 'a, A, K, const SLOTS: usize> {
    acceptor: A,
    hub: &'h ControlHub<'a, SLOTS>,
    key: K,
    origins: OriginPolicy<'h>,
    handshake_timeout: Duration,
    record_timeout: Duration,
}

impl<'h, 'a, A, const SLOTS: usize> ControlWs<'h, 'a, A, (), SLOTS> {
    /// Creates a plaintext-capable endpoint with no PSK and denied browser origins.
    ///
    /// `acceptor` can be `()` when only [`Self::serve_stream`] is used.
    pub const fn new(acceptor: A, hub: &'h ControlHub<'a, SLOTS>) -> Self {
        Self::with_psk(acceptor, hub, ())
    }
}

impl<'h, 'a, A, K: PskSource, const SLOTS: usize> ControlWs<'h, 'a, A, K, SLOTS> {
    /// Creates an endpoint using the current key from `key` for each connection.
    ///
    /// Browser origins are denied by default; `acceptor` can be `()` for accepted sockets.
    pub const fn with_psk(acceptor: A, hub: &'h ControlHub<'a, SLOTS>, key: K) -> Self {
        Self {
            acceptor,
            hub,
            key,
            origins: OriginPolicy::DenyBrowser,
            handshake_timeout: HANDSHAKE_TIMEOUT,
            record_timeout: RECORD_TIMEOUT,
        }
    }

    /// Replaces the absolute handshake and request/response deadlines.
    #[must_use]
    pub const fn with_timeouts(mut self, handshake: Duration, record: Duration) -> Self {
        self.handshake_timeout = handshake;
        self.record_timeout = record;
        self
    }

    /// Allows exactly these browser Origin values; an empty list denies all.
    #[must_use]
    pub const fn with_origins(self, origins: &'h [&'h str]) -> Self {
        self.with_origin_policy(OriginPolicy::AllowList(origins))
    }

    /// Replaces the explicit browser Origin policy.
    #[must_use]
    pub const fn with_origin_policy(mut self, policy: OriginPolicy<'h>) -> Self {
        self.origins = policy;
        self
    }

    /// Returns the wrapped listener.
    pub fn acceptor(&self) -> &A {
        &self.acceptor
    }

    /// Serves an already accepted stream, with no listener trait required.
    ///
    /// Malformed input, I/O failure, authentication failure or hub exhaustion
    /// closes this stream only and records an endpoint error. Dropping this
    /// future drops the owned stream and abandons its pending hub reservation.
    pub async fn serve_stream<S: Timed>(&self, stream: S) {
        let Ok(connection) = self.hub.connect(Transport::Ws) else {
            self.error(error_kind::BUSY);
            return;
        };
        let session = connection.id().get();
        log::info!(target: "control.ws", "Client connected (session={})", session);
        self.serve(stream, &connection).await;
        connection.close().await;
        log::info!(target: "control.ws", "Client disconnected (session={})", session);
    }

    fn error(&self, kind: u8) {
        self.hub.transport_error(Transport::Ws, kind);
    }

    async fn failed<S: Timed>(&self, stream: &mut S, error: FrameError) {
        match error {
            FrameError::Closed => {}
            FrameError::Io => self.error(error_kind::IO),
            FrameError::Protocol | FrameError::TooLarge => {
                self.error(error_kind::FRAME);
                // A fresh bounded write deadline prevents a malformed client
                // from keeping the connection while we report the close.
                stream.set_deadline(Some(self.record_timeout));
                let code = if error == FrameError::TooLarge {
                    1009
                } else {
                    1002
                };
                let _ = frame::write_close(stream, code).await;
            }
        }
    }

    async fn serve<S: Timed>(&self, mut stream: S, connection: &Connection<'h, 'a, SLOTS>) {
        let Some(access) = self.hub.access() else {
            return;
        };
        stream.set_deadline(Some(self.handshake_timeout));
        if let Err(error) = upgrade::server_upgrade(&mut stream, self.origins.origins()).await {
            self.error(if error == UpgradeError::Io {
                error_kind::IO
            } else {
                error_kind::FRAME
            });
            return;
        }
        let mut hello = [0; CLIENT_HELLO_LEN];
        let len = match read_message(&mut stream, &mut hello, None).await {
            Ok(Some(len)) => len,
            Ok(None) => return,
            Err(error) => {
                self.failed(&mut stream, error).await;
                return;
            }
        };
        if hello[..len] == frame::plain_preamble() {
            if !access.mode(Transport::Ws).serves_plaintext() {
                log::warn!(target: "control.ws", "Plaintext client refused (mode=private)");
                return;
            }
            self.requests(&mut stream, connection, None).await;
            return;
        }
        if len != CLIENT_HELLO_LEN {
            self.failed(&mut stream, FrameError::Protocol).await;
            return;
        }
        let epoch = access.ws_psk_epoch();
        let Some(psk) = self.key.psk().map(Zeroizing::new) else {
            log::warn!(target: "control.ws", "No pre-shared key is provisioned, client refused");
            self.error(error_kind::NO_PSK);
            return;
        };
        let mut nonce = [0; NONCE_LEN];
        if !access.fill_random(&mut nonce) {
            self.error(error_kind::NO_PSK);
            return;
        }
        let Ok((handshake, reply)) = ServerHandshake::respond(&psk, &hello, &nonce) else {
            self.error(error_kind::AUTH);
            return;
        };
        if let Err(error) = frame::write_binary(&mut stream, &[&reply]).await {
            self.failed(&mut stream, error).await;
            return;
        }
        let mut finish = [0; CLIENT_FINISH_LEN];
        match read_message(&mut stream, &mut finish, None).await {
            Ok(Some(CLIENT_FINISH_LEN)) => {}
            Ok(_) => {
                self.error(error_kind::AUTH);
                return;
            }
            Err(error) => {
                self.failed(&mut stream, error).await;
                return;
            }
        }
        let Ok(channel) = handshake.finish(&finish) else {
            self.error(error_kind::AUTH);
            return;
        };
        drop(psk);
        if access.ws_psk_epoch() != epoch {
            return;
        }
        connection.set_link(true, true);
        connection.set_epoch(epoch);
        log::debug!(target: "control.ws", "Client authenticated");
        self.requests(&mut stream, connection, Some((channel, epoch)))
            .await;
    }

    async fn requests<S: Timed>(
        &self,
        stream: &mut S,
        connection: &Connection<'h, 'a, SLOTS>,
        mut secure: Option<(Channel, u32)>,
    ) {
        loop {
            if !self.valid_epoch(&secure) {
                return;
            }
            stream.set_deadline(None);
            let overhead = if secure.is_some() {
                RECORD_HEADER_LEN + TAG_LEN
            } else {
                0
            };
            let mut reader = match MessageReader::begin(
                stream,
                MAX_REQUEST_LEN + overhead,
                Some(self.record_timeout),
            )
            .await
            {
                Ok(Some(reader)) => reader,
                Ok(None) => return,
                Err(error) => {
                    self.failed(stream, error).await;
                    return;
                }
            };
            let Ok(mut reservation) = connection.request() else {
                self.error(error_kind::BUSY);
                stream.set_deadline(Some(self.record_timeout));
                let _ = frame::write_close(stream, 1013).await;
                return;
            };
            let len = if let Some((channel, _)) = &mut secure {
                let mut header = [0; RECORD_HEADER_LEN];
                if let Err(error) = reader.read_exact(stream, &mut header).await {
                    self.failed(stream, error).await;
                    return;
                }
                let Ok(len) = channel.open_header(header, MAX_REQUEST_LEN) else {
                    self.error(error_kind::FRAME);
                    return;
                };
                let mut tag = [0; TAG_LEN];
                let read = async {
                    reader
                        .read_exact(stream, &mut reservation.buffer()[..len])
                        .await?;
                    reader.read_exact(stream, &mut tag).await?;
                    reader.finish(stream).await
                }
                .await;
                if let Err(error) = read {
                    self.failed(stream, error).await;
                    return;
                }
                if let Err(_error) = channel.open(header, &mut reservation.buffer()[..len], &tag) {
                    self.error(error_kind::AUTH);
                    return;
                }
                len
            } else {
                let mut len = 0;
                loop {
                    let buffer = reservation.buffer();
                    if len == MAX_REQUEST_LEN {
                        if let Err(error) = reader.finish(stream).await {
                            self.failed(stream, error).await;
                            return;
                        }
                        break;
                    }
                    match reader.read(stream, &mut buffer[len..MAX_REQUEST_LEN]).await {
                        Ok(0) => break,
                        Ok(n) => len += n,
                        Err(error) => {
                            self.failed(stream, error).await;
                            return;
                        }
                    }
                }
                len
            };
            if len == 0 {
                self.failed(stream, FrameError::Protocol).await;
                return;
            }
            if !self.valid_epoch(&secure) {
                return;
            }
            let mut response = reservation.submit(len).await;
            // An authorized key-generation request returns the replacement key
            // over its old authenticated channel. Revoke on the next request,
            // not before delivering that already-authorized response.
            if response.bytes().is_empty() {
                return;
            }
            stream.set_deadline(Some(self.record_timeout));
            let result = if let Some((channel, _)) = &mut secure {
                let Ok((header, tag)) = channel.seal(response.bytes_mut()) else {
                    return;
                };
                frame::write_binary(stream, &[&header, response.bytes(), &tag]).await
            } else {
                frame::write_binary(stream, &[response.bytes()]).await
            };
            if let Err(error) = result {
                self.failed(stream, error).await;
                return;
            }
        }
    }

    fn valid_epoch(&self, channel: &Option<(Channel, u32)>) -> bool {
        channel.as_ref().is_none_or(|(_, epoch)| {
            self.hub
                .access()
                .is_some_and(|access| access.ws_psk_epoch() == *epoch)
        })
    }
}

impl<A: Acceptor, K: PskSource, const SLOTS: usize> ControlWs<'_, '_, A, K, SLOTS> {
    /// Accepts and serves clients until the listener fails.
    ///
    /// Dropping the future closes its current owned stream; an operation already
    /// committed by the control worker is not rolled back.
    pub async fn run(&mut self) -> A::Error {
        loop {
            if let Err(error) = self.serve_next().await {
                return error;
            }
        }
    }

    /// Accepts one client and serves it until it disconnects or is refused.
    ///
    /// # Errors
    ///
    /// Returns the fatal error from [`Acceptor::accept`].
    pub async fn serve_next(&mut self) -> Result<(), A::Error> {
        let stream = self.acceptor.accept().await?;
        self.serve_stream(stream).await;
        Ok(())
    }
}

async fn read_message<S: Timed>(
    stream: &mut S,
    out: &mut [u8],
    deadline: Option<Duration>,
) -> Result<Option<usize>, FrameError> {
    let Some(mut reader) = MessageReader::begin(stream, out.len(), deadline).await? else {
        return Ok(None);
    };
    let mut len = 0;
    while len < out.len() {
        let n = reader.read(stream, &mut out[len..]).await?;
        if n == 0 {
            return Ok(Some(len));
        }
        len += n;
    }
    reader.finish(stream).await?;
    Ok(Some(len))
}
