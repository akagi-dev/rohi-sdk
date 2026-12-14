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

#![cfg_attr(not(feature = "std"), no_std)]
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::unreachable,
        clippy::todo,
        clippy::unimplemented,
        reason = "firmware must not panic: handle the error, see AGENTS.md"
    )
)]

//! Altruist Insight firmware: the Insight Wall composition, its ESP32-C6 platform and a host `std` platform.
//!
//! # Overview
//!
//! The crate composes the headless **Insight Wall** service set from portable ROHI services: sensors (BME680 and
//! SCD41), wireless (Wi-Fi/IP/BLE), NTP time, location, device identity, connectivity and Robonomics telemetry,
//! persistent logging, system and control (BLE and WebSocket). There is no display, UI or display service. The
//! composition is the only one of this crate and is selected by the `insight-wall` feature (on by default).
//! Wi-Fi, NTP and the uplink run independently of sensing: the sensors start and acquire without a network,
//! an identity or synchronized time, and an uplink that comes back needs no restart of the sensor pipeline.
//!
//! # Quick Example
//!
//! ```
//! assert_eq!(altruist_insight::BLE_CONFIG.name_prefix, "ALTRUIST-INSIGHT");
//! assert!(altruist_insight::BLE_CONFIG.name.is_none());
//! ```
//!
//! # Platforms
//!
//! A platform provides the backends and the Embassy tasks around the portable application (a task cannot be
//! generic):
//!
//! ```text
//!                      altruist-insight (this crate, portable)
//!        config owner · bindings · control device · store · Wi-Fi manager
//!        connectivity · telemetry · NTP time · identity · location · reboot · logging
//!                              |
//!            +-----------------+------------------+
//!            |                                    |
//!   `esp` module (feature esp32c6)        `host` module (feature std)
//!   flash, radio, BLE, WebSocket,         file flash, simulated Wi-Fi, host IP, WebSocket and
//!   I2C sensors (BME680, SCD41)           BlueZ BLE control, simulated BME680 and SCD41
//! ```
//!
//! `std` and `esp32c6` exclude each other: build the host with `--no-default-features --features insight-wall,std`.
//! Without a platform feature only the portable part is built.
//!
//! # Core Concepts
//!
//! ```text
//! SCD41 / BME680 -> sensor runners -> EVENTS (bounded) -> store task -> MeasurementStore
//! ```
//!
//! Sensor tasks never touch the `MeasurementStore`; the store task is its only owner. Other tasks read
//! measurements on demand through [`tasks::store::handle`], a bounded snapshot request to that owner.
//! [`config`] owns the persistent sections and [`bindings`] publish them to their consumers.
//! [`control`] composes the services; [`config::SENSOR_INVENTORY`] declares the expected sensors before any
//! events. [`sensor`] identifies the SCD41 and BME680 models; lifecycle, availability, measurements and errors
//! belong to the `sensors` service.
//!
//! # Guarantees and Limitations
//!
//! Configuration failures do not prevent sensing or BLE startup. The sensor runner bounds I2C transactions and
//! retries failures. BLE control is open, without pairing or encryption, in the current phase: it exposes Wi-Fi
//! credentials and identity secrets to passive listeners during provisioning and lets nearby clients mutate
//! settings. WebSocket control has its own handshake and encryption (see `docs/build/control-protocol.md`).
//! NTP uses default servers and is unauthenticated. Hardware operation and resource high-water marks are not
//! verified.

#[cfg(not(feature = "insight-wall"))]
compile_error!(
    "altruist-insight has one composition, the Insight Wall: enable the `insight-wall` feature (it is on by default)"
);

pub mod bindings;
pub mod build;
pub mod config;
pub mod connectivity;
pub mod control;
pub mod identity;
pub mod location;
pub mod logging;
pub mod net;
pub mod reboot;
pub mod sensor;
pub mod tasks;
pub mod telemetry;
pub mod time;

#[cfg(feature = "esp")]
pub mod esp;

#[cfg(feature = "std")]
pub mod host;

pub use control::BLE_CONFIG;
pub use tasks::RawMutex;
