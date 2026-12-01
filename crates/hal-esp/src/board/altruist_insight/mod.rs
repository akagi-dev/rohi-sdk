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
//! Altruist Insight board support, available with the `esp32c6` feature.
//!
//! [`Hardware::split`] assigns the I2C controller and pins to the board and
//! returns the runtime peripherals separately, dropping other peripherals.
//! Use [`Hardware::from_parts`] instead to retain peripherals needed by the
//! application. [`AltruistInsight::new`]
//! configures the asynchronous bus without communicating with the sensors.
//! `examples/src/bin/insight-scd4x.rs` shows initialization and use with the
//! portable SCD4x driver. As on Urban, share the bus using an Embassy async
//! mutex and an `I2cDevice` per sensor, wrapped in `rohi_hal::runtime::TimeoutI2c`
//! (the Urban sensor tasks use a 200 ms transaction timeout).
//!
//! # I2C pin map
//!
//! | Function | ESP32-C6 |
//! |----------|----------|
//! | I2C0 SDA | GPIO19 |
//! | I2C0 SCL | GPIO18 |
//!
//! The [Insight schematic] (sheets 1 and 5) and [BOM] show the SCD41 and
//! BME680 on the same nets, with R15 and R16 (4.7 kΩ) pulling SDA and SCL
//! up to 3.3 V. The schematic labels the SCD41 address 0x62 and the BME680
//! address 0x76.
//! ESP32-C6 routes I2C0 to these GPIOs through its GPIO matrix. This mapping
//! has not been verified on hardware.
//!
//! Only the I2C bus is initialized here. Display, MicroSD, LEDs and buttons
//! are not implemented here. The `firmwares/altruist-insight` package provides
//! headless SCD41 and BME680 sensing and BLE Control; it is not verified on hardware.
//!
//! Check the bring-up example with:
//!
//! ```text
//! cargo check -p rohi-examples --no-default-features --features esp32c6 --target riscv32imac-unknown-none-elf --bin example-insight-scd4x
//! ```
//!
//! [Insight schematic]: https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight/Schematics/SCH_Schematic%20Altruist_Insight.pdf
//! [BOM]: https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight/BOM/PCB_BOM_Altruist_Insight_Full.xlsx

mod esp32c6;

use esp_hal::Async;
use esp_hal::i2c::master::{BusTimeout, Config, ConfigError, I2c};
use esp_hal::peripherals::{BT, FLASH, FROM_CPU_INTR0, TIMG0, WIFI};

pub use esp32c6::Hardware;

/// Peripherals left for the runtime, radios and configuration store.
pub struct Runtime {
    /// Timer group 0, the scheduler and Embassy time base.
    pub timg0: TIMG0<'static>,
    /// Software interrupt for the `esp-rtos` scheduler.
    pub sw_interrupt: FROM_CPU_INTR0<'static>,
    /// Wi-Fi radio.
    pub wifi: WIFI<'static>,
    /// Bluetooth radio.
    pub bt: BT<'static>,
    /// SPI flash.
    pub flash: FLASH<'static>,
}

/// Configured Insight board peripherals.
pub struct AltruistInsight {
    /// Shared sensor I2C bus, ready for an async embedded-hal driver.
    pub i2c: I2c<'static, Async>,
}

impl AltruistInsight {
    /// Configures I2C0 at the `esp-hal` default 100 kHz and maximum hardware timeout.
    ///
    /// This does not communicate with any sensor.
    ///
    /// # Errors
    ///
    /// Returns `ConfigError` if `esp-hal` rejects the I2C configuration.
    pub fn new(hardware: Hardware) -> Result<Self, ConfigError> {
        let i2c = I2c::new(
            hardware.i2c,
            Config::default().with_timeout(BusTimeout::Maximum),
        )?
        .with_sda(hardware.i2c_sda)
        .with_scl(hardware.i2c_scl)
        .into_async();

        Ok(Self { i2c })
    }
}
