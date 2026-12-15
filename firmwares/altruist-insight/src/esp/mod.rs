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

//! The ESP platform of the Altruist Insight: the backends, resource budget and
//! Embassy tasks around the portable application of this crate.
//!
//! Everything here needs the `esp32c6` feature; the rest of the crate builds
//! without it and runs on the `std` platform too.

#[cfg(not(feature = "esp32c6"))]
compile_error!("select the ESP target: enable the `esp32c6` feature (use `cargo check-insight`)");

pub mod config;
pub mod connectivity;
pub mod control;
pub mod crash;
pub mod flash;
pub mod logging;
pub mod net;
pub mod reboot;
pub mod resources;
pub mod sensors;
pub mod store;
pub mod time;
pub mod ws;
