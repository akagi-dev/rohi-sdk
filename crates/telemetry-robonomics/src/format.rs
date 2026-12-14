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
//! The packet format: sections to an encrypted, signed envelope.

use core::fmt;
use core::marker::PhantomData;

use rohi_identity::{IdentityError, KeyAgreement, PUBLIC_KEY_LEN, PublicKey, Signature, Signer};
use rohi_telemetry::{
    PacketFormat, PacketFormatId, PacketInfo, PreparedSections, RecipientAddress, SealError,
    SectionView, Selection, SignedPacket,
};
use rohi_time::{Clock, MonotonicTimestamp};

use crate::crypto::{self, MAX_CIPHERTEXT_LEN};
use crate::encoder::{self, EncodeError};
use crate::wire::core_v1::{Message, Message_, Meta};
use crate::wire::device_v1::{EncryptedInsight, EncryptedUrban, Insight, Urban};
use crate::wire::limits::LARGEST_ENCRYPTED_LEN;
use crate::wire::limits::{ED25519_SIGNATURE_LEN, NONCE_LEN, NONCE_XCHACHA_LEN};
use crate::wire::limits::{INSIGHT_MAX_PRIVATE_PLAINTEXT_LEN, MAX_PRIVATE_PLAINTEXT_LEN};
use crate::wire::{MessageEncode, encode};

/// UTC is not known.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClockError;

impl fmt::Display for ClockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("UTC time is not available")
    }
}

impl core::error::Error for ClockError {}

/// Source of Unix UTC time.
///
/// Monotonic time is never UTC and must not be returned here: a clock that is
/// not synchronized reports [`ClockError`].
pub trait UtcClock {
    /// Milliseconds since the Unix epoch, UTC.
    ///
    /// # Errors
    ///
    /// [`ClockError`] while UTC is not known.
    fn now_unix_ms(&self) -> Result<u64, ClockError>;
}

impl<C: Clock, M: embassy_sync::blocking_mutex::raw::RawMutex> UtcClock
    for rohi_time::TimeService<C, M>
{
    fn now_unix_ms(&self) -> Result<u64, ClockError> {
        self.now().map(|time| time.as_millis()).ok_or(ClockError)
    }
}

/// No entropy could be obtained.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EntropyError;

/// Source of unpredictable bytes: the nonces of the envelope and of the
/// private sections. A nonce must never repeat under the same key.
pub trait Entropy {
    /// Fills `dst` with unpredictable bytes.
    ///
    /// # Errors
    ///
    /// [`EntropyError`] when no entropy is available.
    fn fill(&mut self, dst: &mut [u8]) -> Result<(), EntropyError>;
}

/// The device identity as the format uses it: public key, signature and key
/// agreement. Blanket-implemented for every
/// [`Signer`]` + `[`KeyAgreement`]; a store-backed identity that may be
/// absent implements it by hand and returns [`IdentityError::NotProvisioned`].
pub trait DeviceKey {
    /// The public key (`SignedEnvelope.sensor_id`).
    ///
    /// # Errors
    ///
    /// [`IdentityError::NotProvisioned`] without an identity.
    fn public_key(&self) -> Result<PublicKey, IdentityError>;

    /// Ed25519 signature over `message`.
    ///
    /// # Errors
    ///
    /// [`IdentityError`].
    fn sign(&self, message: &[u8]) -> Result<Signature, IdentityError>;

    /// Key agreement with a recipient.
    ///
    /// # Errors
    ///
    /// [`IdentityError`].
    fn agree(&self, peer: &PublicKey) -> Result<rohi_identity::SharedSecret, IdentityError>;
}

impl<T: Signer<Error = IdentityError> + KeyAgreement> DeviceKey for T {
    fn public_key(&self) -> Result<PublicKey, IdentityError> {
        Ok(Signer::public_key(self))
    }

    fn sign(&self, message: &[u8]) -> Result<Signature, IdentityError> {
        Signer::sign(self, message)
    }

    fn agree(&self, peer: &PublicKey) -> Result<rohi_identity::SharedSecret, IdentityError> {
        KeyAgreement::agree(self, peer)
    }
}

struct Agreement<'a, K>(&'a K);

impl<K: DeviceKey> KeyAgreement for Agreement<'_, K> {
    fn agree(&self, peer: &PublicKey) -> Result<rohi_identity::SharedSecret, IdentityError> {
        self.0.agree(peer)
    }
}

/// The Robonomics Connectivity Protocol as a [`PacketFormat`].
///
/// One call to [`seal`](PacketFormat::seal) serializes the public section,
/// encrypts every private section for its recipient, signs the whole
/// `core.v1.Message` with the device identity and writes the
/// `crypto.v1.SignedEnvelope` to the caller's buffer. Any failure fails the
/// whole packet: there is no unencrypted fallback and no partial packet.
///
/// The message timestamp is the UTC time of the capture boundary, computed
/// from the UTC clock and the monotonic clock; without UTC the packet is
/// refused. The device is identified by the envelope's `sensor_id`.
pub struct RobonomicsFormat<'a, K, E, U, C, P = UrbanPayload> {
    key: &'a K,
    entropy: E,
    utc: &'a U,
    monotonic: C,
    payload: PhantomData<P>,
}

impl<'a, K: DeviceKey, E: Entropy, U: UtcClock, C: Clock> RobonomicsFormat<'a, K, E, U, C> {
    /// A format of the Altruist Urban payload (`device.v1.Urban`), signing with `key`, drawing
    /// nonces from `entropy` and dating packets with `utc` and `monotonic`.
    pub const fn new(key: &'a K, entropy: E, utc: &'a U, monotonic: C) -> Self {
        Self {
            key,
            entropy,
            utc,
            monotonic,
            payload: PhantomData,
        }
    }
}

impl<'a, K: DeviceKey, E: Entropy, U: UtcClock, C: Clock>
    RobonomicsFormat<'a, K, E, U, C, InsightPayload>
{
    /// A format of the Altruist Insight payload (`device.v1.Insight`), signing with `key`, drawing
    /// nonces from `entropy` and dating packets with `utc` and `monotonic`.
    pub const fn insight(key: &'a K, entropy: E, utc: &'a U, monotonic: C) -> Self {
        Self {
            key,
            entropy,
            utc,
            monotonic,
            payload: PhantomData,
        }
    }
}

impl<K: DeviceKey, E: Entropy, U: UtcClock, C: Clock, P: Payload>
    RobonomicsFormat<'_, K, E, U, C, P>
{
    fn timestamp(&self, captured_at: MonotonicTimestamp) -> Result<u64, SealError> {
        let now = self
            .utc
            .now_unix_ms()
            .map_err(|_| SealError::TimeUnavailable)?;
        // The capture happened this long ago.
        let age = self.monotonic.now().saturating_millis_since(captured_at);
        now.checked_sub(age).ok_or(SealError::TimeUnavailable)
    }
}

fn map_identity(error: IdentityError) -> SealError {
    match error {
        IdentityError::NotProvisioned => SealError::IdentityUnavailable,
        _ => SealError::Signing,
    }
}

impl<K: DeviceKey, E: Entropy, U: UtcClock, C: Clock, P: Payload> PacketFormat
    for RobonomicsFormat<'_, K, E, U, C, P>
{
    const ID: PacketFormatId = PacketFormatId::Robonomics;

    fn supported(&self) -> Selection {
        P::supported()
    }

    fn accepts_recipient(&self, recipient: &RecipientAddress) -> bool {
        recipient_key(recipient).is_some()
    }

    async fn seal<'o, const N: usize, const SRC: usize>(
        &mut self,
        sections: &PreparedSections<'_, N, SRC>,
        out: &'o mut [u8],
    ) -> Result<SignedPacket<'o>, SealError> {
        let timestamp = self.timestamp(sections.captured_at)?;
        let sender = self.key.public_key().map_err(map_identity)?;

        let public = P::encode_section(&sections.public)?;
        let mut private = None;
        if let Some(section) = &sections.private {
            let sensors = P::encode_section(&section.view)?;
            if !P::is_empty(&sensors) {
                private = Some(self.encrypt_section(&sender, &section.recipient, sensors)?);
            }
        }
        if P::is_empty(&public) && private.is_none() {
            return Err(SealError::NothingToPackage);
        }

        let mut message = Message::default();
        message.set_metadata(Meta { timestamp });
        message.payload = Some(P::message(public, private.as_deref())?);

        let mut nonce = [0u8; NONCE_LEN];
        self.entropy
            .fill(&mut nonce)
            .map_err(|_| SealError::EntropyUnavailable)?;

        let len = write_envelope(self.key, &message, sender.as_bytes(), &nonce, out)?;
        let info = PacketInfo {
            profile: sections.profile,
            format: Self::ID,
            length: len,
            captured_at: sections.captured_at,
        };
        Ok(SignedPacket::new(info, &out[..len]))
    }
}

// `crypto.v1.SignedEnvelope` field tags (wire type 2, length delimited).
const SENSOR_ID_TAG: u8 = 0x0a;
const NONCE_TAG: u8 = 0x12;
const MESSAGE_TAG: u8 = 0x1a;
const SIGNATURE_TAG: u8 = 0x22;

fn varint_len(mut value: usize) -> usize {
    let mut len = 1;
    while value >= 0x80 {
        value >>= 7;
        len += 1;
    }
    len
}

fn put_varint(out: &mut [u8], mut at: usize, mut value: usize) -> usize {
    while value >= 0x80 {
        out[at] = (value & 0x7f) as u8 | 0x80;
        value >>= 7;
        at += 1;
    }
    out[at] = value as u8;
    at + 1
}

fn put_field(out: &mut [u8], at: usize, tag: u8, bytes: &[u8]) -> usize {
    out[at] = tag;
    let at = put_varint(out, at + 1, bytes.len());
    out[at..at + bytes.len()].copy_from_slice(bytes);
    at + bytes.len()
}

/// Writes the signed envelope of `message` to `out` and returns its length.
///
/// The envelope is one buffer, laid out once. The message is encoded straight to the place
/// it has in the envelope; `sensor_id || nonce` is staged right in front of it, which is
/// the exact preimage the Ed25519 signature covers (`sensor_id || nonce || message`), so
/// no copy of the message and no separate preimage buffer exist. The signature is computed
/// over those bytes, then the envelope fields are written in front of the message (over
/// the staged bytes) and the signature after it. The bytes are those of the micropb
/// encoding of `SignedEnvelope` (fields 1 to 4 in order), checked by the tests.
fn write_envelope<K: DeviceKey>(
    key: &K,
    message: &Message,
    sensor_id: &[u8; PUBLIC_KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    out: &mut [u8],
) -> Result<usize, SealError> {
    let message_len = message.compute_size();
    // tag, length and bytes of sensor_id and of the nonce, then the tag and the length of the message.
    let front = 2 + PUBLIC_KEY_LEN + 2 + NONCE_LEN + 1 + varint_len(message_len);
    let total = front + message_len + 2 + ED25519_SIGNATURE_LEN;
    if out.len() < total {
        return Err(SealError::BufferTooSmall);
    }
    // The envelope field header is longer than the preimage prefix, so the prefix fits in front.
    let staged = front - PUBLIC_KEY_LEN - NONCE_LEN;
    crate::wire::encode(message, &mut out[front..front + message_len])
        .map_err(|_| SealError::BufferTooSmall)?;
    out[staged..staged + PUBLIC_KEY_LEN].copy_from_slice(sensor_id);
    out[staged + PUBLIC_KEY_LEN..front].copy_from_slice(nonce);
    let signature = key
        .sign(&out[staged..front + message_len])
        .map_err(map_identity)?;

    let at = put_field(out, 0, SENSOR_ID_TAG, sensor_id);
    let at = put_field(out, at, NONCE_TAG, nonce);
    out[at] = MESSAGE_TAG;
    let at = put_varint(out, at + 1, message_len);
    debug_assert_eq!(at, front);
    let at = put_field(
        out,
        front + message_len,
        SIGNATURE_TAG,
        signature.as_bytes(),
    );
    debug_assert_eq!(at, total);
    Ok(total)
}

fn map_encode(error: EncodeError) -> SealError {
    match error {
        EncodeError::Unsupported(id) => SealError::Unsupported(id),
        EncodeError::TooLarge => SealError::TooLarge,
    }
}

/// The key of `recipient` if it can be used for key agreement: a valid curve
/// point of full order.
fn recipient_key(recipient: &RecipientAddress) -> Option<PublicKey> {
    let point = curve25519_dalek::edwards::CompressedEdwardsY(recipient.0).decompress()?;
    (!point.is_small_order() && point.is_torsion_free()).then(|| PublicKey::from_bytes(recipient.0))
}

impl<K: DeviceKey, E: Entropy, U: UtcClock, C: Clock, P: Payload>
    RobonomicsFormat<'_, K, E, U, C, P>
{
    /// One private section: `EncryptedUrban` or `EncryptedInsight` -> `crypto.v1.Encrypted`, encoded.
    ///
    /// One buffer holds the plaintext, which is encrypted where it is, and the encoded
    /// `Encrypted` is written from its parts, with no `Encrypted` value in between.
    fn encrypt_section(
        &mut self,
        sender: &PublicKey,
        recipient: &RecipientAddress,
        sensors: P::Sensors,
    ) -> Result<heapless::Vec<u8, LARGEST_ENCRYPTED_LEN>, SealError> {
        let recipient = recipient_key(recipient).ok_or(SealError::Encryption)?;
        let mut buffer = [0u8; MAX_CIPHERTEXT_LEN];
        let plaintext_len = P::plaintext(sensors, &mut buffer[..P::MAX_PLAINTEXT_LEN])?;

        let mut nonce = [0u8; NONCE_XCHACHA_LEN];
        if self.entropy.fill(&mut nonce).is_err() {
            zeroize::Zeroize::zeroize(&mut buffer);
            return Err(SealError::EntropyUnavailable);
        }
        let ciphertext_len = crypto::encrypt_in_place(
            &Agreement(self.key),
            &recipient,
            &nonce,
            plaintext_len,
            &mut buffer,
        );
        let ciphertext_len = match ciphertext_len {
            Ok(len) => len,
            Err(error) => {
                zeroize::Zeroize::zeroize(&mut buffer);
                return Err(match error {
                    crypto::CryptoError::TooLarge => SealError::TooLarge,
                    _ => SealError::Encryption,
                });
            }
        };

        // `crypto.v1.Encrypted`: version (1), algorithm (2), from (3), nonce (4), ciphertext (5).
        let mut bytes = [0u8; LARGEST_ENCRYPTED_LEN];
        let mut at = 0;
        bytes[at] = 0x08;
        bytes[at + 1] = crypto::VERSION as u8;
        at += 2;
        at = put_field(&mut bytes, at, 0x12, crypto::ALGORITHM.as_bytes());
        at = put_field(&mut bytes, at, 0x1a, sender.as_bytes());
        at = put_field(&mut bytes, at, 0x22, &nonce);
        at = put_field(&mut bytes, at, 0x2a, &buffer[..ciphertext_len]);
        heapless::Vec::from_slice(&bytes[..at]).map_err(|_| SealError::TooLarge)
    }
}

/// What the format can encode, without a device identity: the capabilities
/// the `telemetry` service validates profiles against.
#[derive(Debug, Clone, Copy, Default)]
pub struct RobonomicsCapabilities;

impl rohi_telemetry::FormatCapabilities for RobonomicsCapabilities {
    fn supported(&self) -> Selection {
        UrbanPayload::supported()
    }

    fn accepts_recipient(&self, recipient: &RecipientAddress) -> bool {
        recipient_key(recipient).is_some()
    }
}

/// What the Insight payload can encode, without a device identity: the capabilities
/// the `telemetry` service validates profiles against.
#[derive(Debug, Clone, Copy, Default)]
pub struct InsightCapabilities;

impl rohi_telemetry::FormatCapabilities for InsightCapabilities {
    fn supported(&self) -> Selection {
        InsightPayload::supported()
    }

    fn accepts_recipient(&self, recipient: &RecipientAddress) -> bool {
        recipient_key(recipient).is_some()
    }
}

mod private {
    pub trait Sealed {}
}

/// The device payload of the `core.v1.Message` a [`RobonomicsFormat`] writes: which sensors it
/// can say and how they are laid out. Implemented by [`UrbanPayload`] and [`InsightPayload`];
/// not implementable outside this crate.
pub trait Payload: private::Sealed {
    /// The sensor entries of one section.
    type Sensors;

    /// The largest private plaintext of this payload, in bytes.
    const MAX_PLAINTEXT_LEN: usize;

    /// The measurements this payload can encode correctly.
    fn supported() -> Selection;

    /// Encodes the observations of one section.
    ///
    /// # Errors
    ///
    /// [`SealError::Unsupported`] or [`SealError::TooLarge`].
    fn encode_section<const N: usize, const SRC: usize>(
        view: &SectionView<'_, N, SRC>,
    ) -> Result<Self::Sensors, SealError>;

    /// Whether a section has no sensor entry.
    fn is_empty(sensors: &Self::Sensors) -> bool;

    /// Encodes the plaintext of a private section to `out` and returns its length.
    fn plaintext(sensors: Self::Sensors, out: &mut [u8]) -> Result<usize, SealError>;

    /// The payload of the message: the public sensors and the encoded private section, if any.
    fn message(
        public: Self::Sensors,
        private: Option<&[u8]>,
    ) -> Result<Message_::Payload, SealError>;
}

/// The Altruist Urban payload, `device.v1.Urban`.
#[derive(Debug, Clone, Copy, Default)]
pub struct UrbanPayload;

/// The Altruist Insight payload, `device.v1.Insight`.
#[derive(Debug, Clone, Copy, Default)]
pub struct InsightPayload;

impl private::Sealed for UrbanPayload {}
impl private::Sealed for InsightPayload {}

impl Payload for UrbanPayload {
    type Sensors = encoder::Sensors;
    const MAX_PLAINTEXT_LEN: usize = MAX_PRIVATE_PLAINTEXT_LEN;

    fn supported() -> Selection {
        encoder::supported()
    }

    fn encode_section<const N: usize, const SRC: usize>(
        view: &SectionView<'_, N, SRC>,
    ) -> Result<Self::Sensors, SealError> {
        encoder::encode_section(view).map_err(map_encode)
    }

    fn is_empty(sensors: &Self::Sensors) -> bool {
        sensors.is_empty()
    }

    fn plaintext(sensors: Self::Sensors, out: &mut [u8]) -> Result<usize, SealError> {
        encode(&EncryptedUrban { sensors }, out).map_err(|_| SealError::TooLarge)
    }

    fn message(
        public: Self::Sensors,
        private: Option<&[u8]>,
    ) -> Result<Message_::Payload, SealError> {
        let mut urban = Urban {
            public,
            ..Urban::default()
        };
        if let Some(bytes) = private {
            urban
                .private
                .push(heapless::Vec::from_slice(bytes).map_err(|_| SealError::TooLarge)?)
                .map_err(|_| SealError::TooLarge)?;
        }
        Ok(Message_::Payload::Urban(urban))
    }
}

impl Payload for InsightPayload {
    type Sensors = encoder::insight::Sensors;
    const MAX_PLAINTEXT_LEN: usize = INSIGHT_MAX_PRIVATE_PLAINTEXT_LEN;

    fn supported() -> Selection {
        encoder::insight::supported()
    }

    fn encode_section<const N: usize, const SRC: usize>(
        view: &SectionView<'_, N, SRC>,
    ) -> Result<Self::Sensors, SealError> {
        encoder::insight::encode_section(view).map_err(map_encode)
    }

    fn is_empty(sensors: &Self::Sensors) -> bool {
        sensors.is_empty()
    }

    fn plaintext(sensors: Self::Sensors, out: &mut [u8]) -> Result<usize, SealError> {
        encode(&EncryptedInsight { sensors }, out).map_err(|_| SealError::TooLarge)
    }

    fn message(
        public: Self::Sensors,
        private: Option<&[u8]>,
    ) -> Result<Message_::Payload, SealError> {
        let mut insight = Insight {
            public,
            ..Insight::default()
        };
        if let Some(bytes) = private {
            insight
                .private
                .push(heapless::Vec::from_slice(bytes).map_err(|_| SealError::TooLarge)?)
                .map_err(|_| SealError::TooLarge)?;
        }
        Ok(Message_::Payload::Insight(insight))
    }
}
