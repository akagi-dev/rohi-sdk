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
//! ESP32-C6 peripheral assignment for the Altruist Insight.

use esp_hal::peripherals::{GPIO18, GPIO19, I2C0, Peripherals};

use super::Runtime;

/// Board peripherals with the Insight I2C pin assignments.
pub struct Hardware {
    pub(super) i2c: I2C0<'static>,
    pub(super) i2c_sda: GPIO19<'static>,
    pub(super) i2c_scl: GPIO18<'static>,
}

impl Hardware {
    /// Assigns the Insight I2C controller and pins, leaving other peripherals with the caller.
    pub fn from_parts(i2c: I2C0<'static>, sda: GPIO19<'static>, scl: GPIO18<'static>) -> Self {
        Self {
            i2c,
            i2c_sda: sda,
            i2c_scl: scl,
        }
    }

    /// Splits chip peripherals into board hardware and runtime peripherals.
    ///
    /// Other peripherals are not returned.
    pub fn split(peripherals: Peripherals) -> (Self, Runtime) {
        (
            Self::from_parts(peripherals.I2C0, peripherals.GPIO19, peripherals.GPIO18),
            Runtime {
                timg0: peripherals.TIMG0,
                sw_interrupt: peripherals.FROM_CPU_INTR0,
                wifi: peripherals.WIFI,
                bt: peripherals.BT,
                flash: peripherals.FLASH,
            },
        )
    }
}
