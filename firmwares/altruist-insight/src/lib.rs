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
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::unreachable,
        clippy::todo,
        clippy::unimplemented
    )
)]

//! Headless Altruist Insight firmware and its portable service composition.
//!
//! # Overview
//!
//! This independent `no_std` application uses the Insight HAL and SCD4x and BME680 drivers.
//! The `esp32c6` feature enables the `altruist-insight-firmware` binary.
//! Wi-Fi and NTP run independently of sensing. Identity provisioning is optional;
//! connectivity and telemetry uplinks are not integrated.
//!
//! # Quick Example
//!
//! ```
//! assert_eq!(altruist_insight::BLE_CONFIG.name_prefix, "ALTRUIST-INSIGHT");
//! assert!(altruist_insight::BLE_CONFIG.name.is_none());
//! ```
//!
//! # Core Concepts
//!
//! [`config::Configuration`] owns persistent logging and wireless overrides and identity.
//! [`runtime`] owns the sensor event queue and snapshot requests.
//! [`control`] composes the sensors, wireless, time, identity, logging and system services;
//! [`config::SENSOR_INVENTORY`] declares the expected sensors before any events.
//! [`sensor`] identifies the SCD41 and BME680 models; common lifecycle,
//! availability, measurements and errors belong to the `sensors` service.
//!
//! # Architecture and Integration
//!
//! ```text
//! SCD41 / BME680 -> sensor runners -> event queue -> measurement owner -> sensors status
//! BLE -> ControlHub -> Controller -> config / status / actions
//! Wi-Fi -> IP -> NTP -> time status
//! serial logger -> RAM log and tail -> logging diagnostics
//! ```
//!
//! # API Navigation
//!
//! | Item | Purpose |
//! |------|---------|
//! | [`BLE_CONFIG`] | ROHI BLE GATT layout and advertised name prefix |
//! | [`config`] | Persistent configuration adapter |
//! | [`control`] | Portable service composition |
//! | [`logging`] | Bounded RAM logging |
//! | [`runtime`] | Single-owner measurement runtime |
//! | [`time`] | Background NTP synchronization |
//!
//! # Guarantees and Limitations
//!
//! Configuration failures do not prevent sensing or BLE startup. The sensor
//! runner bounds I2C transactions and retries failures. BLE is open, without
//! pairing or encryption. Logs are lost on reset; panic records remain in
//! retained memory until reset policy expires them and appear in system status.
//! Other Insight peripherals are not initialized.
//! BLE exposes Wi-Fi credentials and identity secrets to passive listeners
//! during provisioning, and nearby clients can mutate settings. NTP uses
//! default servers and is unauthenticated. Hardware operation and resource
//! high-water marks are not verified.

/// Persistent configuration and its runtime publication.
pub mod config;
/// The sensors, logging and system service registries.
pub mod control;
/// RAM logging without a flash log partition.
pub mod logging;
/// Sensor events, the measurement owner and deferred reboot.
pub mod runtime;
/// Model identification adapters; common sensor status belongs to `sensors`.
pub mod sensor;
/// NTP-backed wall-clock service.
pub mod time;

#[cfg(feature = "esp32c6")]
pub mod esp;

/// Open BLE control with a MAC-derived suffix and the standard ROHI GATT layout.
pub const BLE_CONFIG: rohi_sdk::net::BleConfig = rohi_sdk::net::BleConfig {
    name_prefix: "ALTRUIST-INSIGHT",
    name: None,
    gatt: rohi_sdk::net::BleGattSpec {
        service: rohi_sdk::ble::uuid::SERVICE_UUID,
        rx: rohi_sdk::ble::uuid::RX_CHARACTERISTIC_UUID,
        tx: rohi_sdk::ble::uuid::TX_CHARACTERISTIC_UUID,
    },
};

/// Mutex shared by the firmware runtime primitives.
pub type RawMutex = embassy_sync::blocking_mutex::raw::CriticalSectionRawMutex;
