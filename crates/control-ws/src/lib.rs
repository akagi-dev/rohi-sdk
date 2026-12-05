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
#![no_std]

//! Allocation-free WebSocket transport for the ROHI control protocol.
//!
//! # Overview
//!
//! This `no_std` crate supplies a bounded RFC 6455 server over any ordered
//! [`Timed`] stream. It dispatches binary requests through [`rohi_control::ControlHub`],
//! without owning a second full request or response buffer. It does not provide
//! sockets, TLS or a browser client. Browser origins are denied unless explicitly
//! listed; an absent Origin is accepted.
//!
//! # Quick Example
//!
//! ```
//! use rohi_control_ws::{frame::plain_preamble, upgrade::accept_key};
//! assert_eq!(&plain_preamble(), b"ROHP\x01");
//! assert_eq!(&accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
//!            b"s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
//! ```
//!
//! # Core Concepts
//!
//! | Concept | Meaning |
//! |---------|---------|
//! | [`ControlWs`] | HTTP upgrade, handshake, framing and hub dispatch |
//! | [`Acceptor`] | Platform-owned listener yielding timed byte streams |
//! | [`secure`] | Existing PSK handshake and authenticated record format |
//! | [`upgrade`] | Bounded HTTP upgrade and explicit Origin policy |
//! | [`frame`] | Masked binary messages, fragmentation and control frames |
//!
//! The first binary message is either [`frame::plain_preamble`] or a complete
//! [`secure::ClientHandshake`] hello. The server hello and client finish are
//! separate binary messages. Thereafter each binary message contains exactly one
//! Protobuf request/response, or one secure record (three-byte authenticated
//! header, ciphertext, tag). There is **no** plaintext TCP length prefix.
//! The cryptographic domain strings intentionally retain `rohi-control-tcp` for
//! compatibility with the established handshake.
//!
//! # Architecture and Integration
//!
//! ```text
//! accepted stream -> HTTP upgrade -> binary messages -> hub slot -> control worker
//!                                   binary response <- hub slot <-
//! ```
//!
//! [`ControlWs::serve_stream`] supports an already accepted platform socket with
//! `ControlWs::new((), &hub)`; no dummy listener is necessary. A listener can
//! instead implement [`Acceptor`] and use [`ControlWs::run`].
//!
//! # API Navigation
//!
//! | Item | Use it to |
//! |------|-----------|
//! | [`ControlWs::with_origins`] | Permit exact browser Origin strings |
//! | [`ControlWs::with_psk`] | Authenticate a channel with a platform key source |
//! | [`Timed`] | Enforce absolute handshake and message deadlines |
//! | [`frame::MessageReader`] | Stream a message directly into caller-owned storage |
//!
//! # Guarantees and Limitations
//!
//! * HTTP headers, fragment count and message sizes are bounded. Client frames
//!   must be masked; server frames are unmasked. Text, reserved opcodes, RSV bits,
//!   malformed lengths and invalid close payloads end the connection.
//! * The HTTP upgrade and PSK handshake share one absolute deadline. Each request
//!   has one deadline from its first frame byte, including interleaved controls;
//!   each response has a separate write deadline. Idle waits are platform-owned.
//! * Access epochs are checked before dispatch; the hub also rejects queued
//!   requests revoked by a mode or PSK change. Secure keys are wiped on drop.
//! * Dropping a serving future abandons its hub reservation and drops its owned
//!   stream; already committed service operations are not rolled back.
//! * Security is provided by [`secure`], not the HTTP upgrade; there is no TLS or
//!   forward secrecy. Host tests are provided; hardware is not verified here.

#[cfg(test)]
extern crate std;

pub mod frame;
pub mod secure;
mod service;
pub mod upgrade;

pub use service::{
    Acceptor, ControlWs, HANDSHAKE_TIMEOUT, OriginPolicy, PskSource, RECORD_TIMEOUT, Timed,
    error_kind,
};

#[cfg(test)]
mod tests;
