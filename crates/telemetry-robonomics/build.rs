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

use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;

use micropb_gen::{Config, Generator};

/// Vendored upstream schema at the revision in `UPSTREAM_REV`, and the SDK-owned schema of the encrypted section (`proto-sdk`).
const PROTO_ROOT: &str = "proto";
const SDK_PROTO_ROOT: &str = "proto-sdk";
const PROTOS: &[&str] = &[
    "proto/core/v1/message.proto",
    "proto/crypto/v1/envelope.proto",
    "proto-sdk/crypto/v1/encrypted.proto",
    "proto/device/v1/insight.proto",
    "proto/device/v1/urban.proto",
    "proto/sensor/v1/measurement.proto",
    "proto/sensor/v1/sensor.proto",
];

/// Compile-time bounds of the telemetry frame. Written to `limits.rs` and
/// applied to the generated types, so the schema and the Rust constants cannot
/// drift.
const LIMITS: &[(&str, usize, &str)] = &[
    (
        "ED25519_KEY_LEN",
        32,
        "Size of an Ed25519 public key (`SignedEnvelope.sensor_id`), in bytes.",
    ),
    (
        "ED25519_SIGNATURE_LEN",
        64,
        "Size of an Ed25519 signature, in bytes.",
    ),
    (
        "NONCE_LEN",
        16,
        "Size of the nonce produced by this SDK, in bytes.",
    ),
    (
        "MAX_NONCE_LEN",
        32,
        "Maximum nonce size accepted when decoding an envelope, in bytes.",
    ),
    (
        "MAX_SENSORS_PER_MESSAGE",
        8,
        "Maximum number of sensor entries in one section: one for each of the 8 measurements the encoder supports.",
    ),
    (
        "MAX_PRIVATE_SECTIONS",
        1,
        "Maximum number of private (encrypted) sections in one telemetry message: one recipient per profile.",
    ),
    (
        "MAX_PRIVATE_PLAINTEXT_LEN",
        115,
        "Maximum size of an encoded `device.v1.EncryptedUrban` before encryption, in bytes: one sensor entry for each supported measurement at the largest size its schema allows.",
    ),
    (
        "NONCE_XCHACHA_LEN",
        24,
        "Size of the XChaCha20-Poly1305 nonce of a private section, in bytes.",
    ),
    (
        "MAX_ENCRYPTED_LEN",
        207,
        "Maximum size of an encoded `crypto.v1.Encrypted` (one private section) as this SDK writes it, in bytes.",
    ),
    (
        "MAX_MESSAGE_LEN",
        341,
        "Maximum size of an encoded `core.v1.Message`, in bytes: the full public section and one private section.",
    ),
    (
        "MAX_ENVELOPE_LEN",
        462,
        "Maximum size of an encoded `crypto.v1.SignedEnvelope` this SDK produces, in bytes.",
    ),
    (
        "INSIGHT_MAX_PRIVATE_PLAINTEXT_LEN",
        103,
        "Maximum size of an encoded `device.v1.EncryptedInsight` before encryption, in bytes: one sensor entry for each measurement the Insight encoder supports at the largest size its schema allows.",
    ),
    (
        "INSIGHT_MAX_ENCRYPTED_LEN",
        194,
        "Maximum size of an encoded `crypto.v1.Encrypted` (one private section of an Insight message), in bytes.",
    ),
    (
        "INSIGHT_MAX_MESSAGE_LEN",
        316,
        "Maximum size of an encoded `core.v1.Message` with an `Insight` payload, in bytes.",
    ),
    (
        "INSIGHT_MAX_ENVELOPE_LEN",
        437,
        "Maximum size of an encoded `crypto.v1.SignedEnvelope` with an `Insight` payload, in bytes.",
    ),
];

/// The larger of the Urban and the Insight bound, for what is shared by both payloads.
const LARGEST: &[(&str, &str, &str, &str)] = &[
    (
        "LARGEST_PRIVATE_PLAINTEXT_LEN",
        "MAX_PRIVATE_PLAINTEXT_LEN",
        "INSIGHT_MAX_PRIVATE_PLAINTEXT_LEN",
        "Largest private plaintext of any payload, in bytes.",
    ),
    (
        "LARGEST_ENCRYPTED_LEN",
        "MAX_ENCRYPTED_LEN",
        "INSIGHT_MAX_ENCRYPTED_LEN",
        "Largest encoded private section of any payload, in bytes.",
    ),
    (
        "LARGEST_MESSAGE_LEN",
        "MAX_MESSAGE_LEN",
        "INSIGHT_MAX_MESSAGE_LEN",
        "Largest encoded message of any payload, in bytes.",
    ),
    (
        "LARGEST_ENVELOPE_LEN",
        "MAX_ENVELOPE_LEN",
        "INSIGHT_MAX_ENVELOPE_LEN",
        "Largest signed envelope of any payload, in bytes.",
    ),
];

fn limit(name: &str) -> u32 {
    LIMITS
        .iter()
        .find(|(n, _, _)| *n == name)
        .map(|(_, value, _)| *value as u32)
        .expect("unknown limit")
}

fn largest(name: &str) -> u32 {
    LARGEST
        .iter()
        .find(|(n, _, _, _)| *n == name)
        .map(|(_, urban, insight, _)| limit(urban).max(limit(insight)))
        .expect("unknown limit")
}

fn main() {
    println!("cargo:rerun-if-changed={PROTO_ROOT}");
    println!("cargo:rerun-if-changed={SDK_PROTO_ROOT}");
    println!("cargo:rerun-if-changed=UPSTREAM_REV");
    println!("cargo:rerun-if-changed=build.rs");
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));

    let mut limits = String::new();
    for (name, value, doc) in LIMITS {
        writeln!(limits, "/// {doc}\npub const {name}: usize = {value};").unwrap();
    }
    // What both payloads need: the bounds of the generated types and of the working buffers.
    for (name, urban, insight, doc) in LARGEST {
        let value = limit(urban).max(limit(insight));
        writeln!(limits, "/// {doc}\npub const {name}: usize = {value};").unwrap();
    }
    fs::write(out_dir.join("limits.rs"), limits).expect("write limits.rs");

    let mut generator = Generator::with_warning_callback(|_| {});
    generator.use_container_heapless();
    generator.add_protoc_arg(format!("-I{PROTO_ROOT}"));
    generator.add_protoc_arg(format!("-I{SDK_PROTO_ROOT}"));

    let sensors = limit("MAX_SENSORS_PER_MESSAGE");
    let repeated = [
        (".device.v1.Urban.public", sensors),
        (".device.v1.Insight.public", sensors),
        (".device.v1.EncryptedUrban.sensors", sensors),
        (".device.v1.EncryptedInsight.sensors", sensors),
    ];
    for (path, size) in repeated {
        generator.configure(path, Config::new().max_len(size));
    }

    let bytes = [
        (".crypto.v1.SignedEnvelope.sensor_id", "ED25519_KEY_LEN"),
        (".crypto.v1.SignedEnvelope.nonce", "MAX_NONCE_LEN"),
        (".crypto.v1.SignedEnvelope.message", "LARGEST_MESSAGE_LEN"),
        (
            ".crypto.v1.SignedEnvelope.signature",
            "ED25519_SIGNATURE_LEN",
        ),
    ];
    for (path, name) in bytes {
        let size = if name.starts_with("LARGEST") {
            largest(name)
        } else {
            limit(name)
        };
        generator.configure(path, Config::new().max_bytes(size));
    }

    // Private sections are produced for `Urban` and `Insight`: each is one encoded
    // `crypto.v1.Encrypted`. Batches are not used by this SDK; they are not generated and
    // decoding skips them.
    for (path, name) in [
        (".device.v1.Urban.private", "MAX_ENCRYPTED_LEN"),
        (".device.v1.Insight.private", "INSIGHT_MAX_ENCRYPTED_LEN"),
    ] {
        generator.configure(
            path,
            Config::new()
                .max_len(limit("MAX_PRIVATE_SECTIONS"))
                .max_bytes(limit(name)),
        );
    }
    for (path, size) in [
        (".crypto.v1.Encrypted.algorithm", 9),
        (".crypto.v1.Encrypted.from", limit("ED25519_KEY_LEN")),
        (".crypto.v1.Encrypted.nonce", limit("NONCE_XCHACHA_LEN")),
        (
            ".crypto.v1.Encrypted.ciphertext",
            largest("LARGEST_PRIVATE_PLAINTEXT_LEN") + 16,
        ),
    ] {
        let config = Config::new().max_bytes(size);
        generator.configure(path, config);
    }
    generator.configure(".crypto.v1.SignedEnvelopeBatch", Config::new().skip(true));

    generator
        .compile_protos(PROTOS, out_dir.join("connectivity.rs"))
        .expect("compile connectivity protocol");
}
