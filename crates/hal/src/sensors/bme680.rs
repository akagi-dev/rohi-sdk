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
//
// Compensation and heater formulas adapted from Bosch Sensortec BME68x
// Sensor API v4.4.8 (bme68x.c, bme68x_defs.h):
// https://github.com/boschsensortec/BME68x_SensorAPI
//
// Copyright (c) 2023 Bosch Sensortec GmbH. All rights reserved.
// BSD-3-Clause
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are met:
// 1. Redistributions of source code must retain the above copyright notice,
//    this list of conditions and the following disclaimer.
// 2. Redistributions in binary form must reproduce the above copyright
//    notice, this list of conditions and the following disclaimer in the
//    documentation and/or other materials provided with the distribution.
// 3. Neither the name of the copyright holder nor the names of its
//    contributors may be used to endorse or promote products derived from
//    this software without specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
// AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
// IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
// ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
// LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
// CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
// SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
// INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
// CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
// ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
// POSSIBILITY OF SUCH DAMAGE.
///////////////////////////////////////////////////////////////////////////////
//! Portable BME680 I²C forced-mode driver.
//!
//! Uses Bosch's BME68x Sensor API formulas and calibration register layout.
//! The default configuration uses temperature ×2, pressure ×4, humidity ×1,
//! no IIR filter and a 320 °C heater for 148 ms, assuming a 25 °C ambient
//! heater calibration. [`Config`] offers bounded settings. Gas resistance is
//! absent unless both gas-valid and heater
//! stable flags are set; it is not an air-quality index.
//!
//! Polling is bounded, but each I²C transaction must also be bounded by the
//! caller, for example with [`crate::runtime::TimeoutI2c`]. Dropping a
//! measurement may leave a conversion running; the next measurement waits
//! for sleep before starting another. Humidity and gas control settings are
//! checked before and after each conversion; a reset produces an error until
//! the runner reinitializes the driver. Only the BME680 low-gas variant is
//! accepted, not the BME688. Hardware operation is not verified.

use core::fmt::Debug;
use embedded_hal::i2c::ErrorKind;
use embedded_hal_async::{delay::DelayNs, i2c::I2c};
use rohi_sensors::{
    Bme680Update, Celsius, MeasurementUpdate, Ohms, Pascal, RelativeHumidity, SensorErrorCode,
    SensorKind,
};
use rohi_time::Clock;

use crate::runtime::{DriverError, SensorDriver};

/// I²C address when SDO is low.
pub const ADDRESS_PRIMARY: u8 = 0x76;
/// I²C address when SDO is high.
pub const ADDRESS_SECONDARY: u8 = 0x77;
/// Addresses probed in order by [`Bme680::auto`].
pub const ADDRESSES: [u8; 2] = [ADDRESS_PRIMARY, ADDRESS_SECONDARY];
/// Delay between successful measurements.
pub const MEASUREMENT_INTERVAL_MS: u32 = 10_000;

const POLLS: usize = 65;
const POLL_MS: u32 = 10;

/// Nonzero oversampling; skipped conversions cannot produce observations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Oversampling {
    /// One sample.
    X1 = 1,
    /// Two samples.
    X2 = 2,
    /// Four samples.
    X4 = 3,
    /// Eight samples.
    X8 = 4,
    /// Sixteen samples.
    X16 = 5,
}

/// IIR filter coefficient, as specified by Bosch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Filter {
    /// Filter disabled.
    Off = 0,
    /// Coefficient 1.
    Size1 = 1,
    /// Coefficient 3.
    Size3 = 2,
    /// Coefficient 7.
    Size7 = 3,
    /// Coefficient 15.
    Size15 = 4,
    /// Coefficient 31.
    Size31 = 5,
    /// Coefficient 63.
    Size63 = 6,
    /// Coefficient 127.
    Size127 = 7,
}

/// Forced-mode configuration. Heater temperature is 200–400 °C and duration
/// is 1–400 ms; the sensor quantizes durations above 63 ms down to a multiple
/// of four or sixteen milliseconds. Heater compensation assumes 25 °C ambient.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Config {
    /// Temperature oversampling.
    pub temperature: Oversampling,
    /// Pressure oversampling.
    pub pressure: Oversampling,
    /// Humidity oversampling.
    pub humidity: Oversampling,
    /// Pressure and temperature IIR filter.
    pub filter: Filter,
    /// Heater target in degrees Celsius.
    pub heater_temperature_c: u16,
    /// Heater duration in milliseconds.
    pub heater_duration_ms: u16,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            temperature: Oversampling::X2,
            pressure: Oversampling::X4,
            humidity: Oversampling::X1,
            filter: Filter::Off,
            heater_temperature_c: 320,
            heater_duration_ms: 150,
        }
    }
}

/// An unsafe or unsupported heater profile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConfigError;

impl Config {
    fn valid(self) -> bool {
        (200..=400).contains(&self.heater_temperature_c)
            && (1..=400).contains(&self.heater_duration_ms)
    }

    fn gas_wait(self) -> u8 {
        let mut duration = self.heater_duration_ms;
        let mut factor = 0;
        while duration > 63 {
            duration /= 4;
            factor += 1;
        }
        duration as u8 | (factor << 6)
    }
}

/// Driver errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error<E> {
    /// The device did not acknowledge its address.
    Absent,
    /// I²C transaction failed.
    Bus(E),
    /// The chip ID or gas variant is unsupported.
    UnsupportedChip(u8),
    /// Factory calibration is missing or invalid.
    Calibration,
    /// Humidity or gas configuration was lost; reinitialize the sensor.
    ConfigurationLost,
    /// A conversion or return to sleep did not complete in time.
    Timeout,
    /// The conversion produced an invalid result.
    InvalidData,
}

impl<E: embedded_hal::i2c::Error> From<E> for Error<E> {
    fn from(value: E) -> Self {
        if matches!(value.kind(), ErrorKind::NoAcknowledge(_)) {
            Self::Absent
        } else {
            Self::Bus(value)
        }
    }
}

impl<E: Debug> DriverError for Error<E> {
    fn code(&self) -> SensorErrorCode {
        match self {
            Self::Absent | Self::Timeout => SensorErrorCode::Timeout,
            Self::Bus(_) | Self::UnsupportedChip(_) | Self::ConfigurationLost => {
                SensorErrorCode::Bus
            }
            Self::Calibration => SensorErrorCode::Calibration,
            Self::InvalidData => SensorErrorCode::InvalidData,
        }
    }

    fn is_absent(&self) -> bool {
        matches!(self, Self::Absent | Self::UnsupportedChip(_))
    }
}

#[derive(Clone, Copy, Default)]
struct Calibration {
    t1: u16,
    t2: i16,
    t3: i8,
    p1: u16,
    p2: i16,
    p3: i8,
    p4: i16,
    p5: i16,
    p6: i8,
    p7: i8,
    p8: i16,
    p9: i16,
    p10: u8,
    h1: u16,
    h2: u16,
    h3: i8,
    h4: i8,
    h5: i8,
    h6: u8,
    h7: i8,
    gh1: i8,
    gh2: i16,
    gh3: i8,
    heat_range: u8,
    heat_value: i8,
    range_error: i8,
}

impl Calibration {
    fn parse(a: &[u8; 23], b: &[u8; 14], c: &[u8; 5]) -> Self {
        fn u(b: &[u8], i: usize) -> u16 {
            u16::from_le_bytes([b[i], b[i + 1]])
        }
        fn s(b: &[u8], i: usize) -> i16 {
            i16::from_le_bytes([b[i], b[i + 1]])
        }
        Self {
            t1: u(b, 8),
            t2: s(a, 0),
            t3: a[2] as i8,
            p1: u(a, 4),
            p2: s(a, 6),
            p3: a[8] as i8,
            p4: s(a, 10),
            p5: s(a, 12),
            p6: a[15] as i8,
            p7: a[14] as i8,
            p8: s(a, 18),
            p9: s(a, 20),
            p10: a[22],
            h1: ((b[2] as u16) << 4) | (b[1] as u16 & 15),
            h2: ((b[0] as u16) << 4) | (b[1] as u16 >> 4),
            h3: b[3] as i8,
            h4: b[4] as i8,
            h5: b[5] as i8,
            h6: b[6],
            h7: b[7] as i8,
            gh1: b[12] as i8,
            gh2: s(b, 10),
            gh3: b[13] as i8,
            heat_value: c[0] as i8,
            heat_range: (c[2] & 0x30) >> 4,
            range_error: (c[4] as i8) >> 4,
        }
    }

    fn plausible(&self) -> bool {
        self.t1 != 0
            && self.t1 != u16::MAX
            && self.p1 != 0
            && self.p1 != u16::MAX
            && self.h2 != 0
            && self.h2 != 0xfff
    }

    fn heater(&self, temperature: u16) -> Option<u8> {
        let a = self.gh1 as f32 / 16.0 + 49.0;
        let b = self.gh2 as f32 / 32768.0 * 0.0005 + 0.00235;
        let c = self.gh3 as f32 / 1024.0;
        let value = 3.4
            * ((a * (1.0 + b * temperature as f32) + c * 25.0)
                * (4.0 / (4.0 + self.heat_range as f32))
                / (1.0 + self.heat_value as f32 * 0.002)
                - 25.0);
        if value.is_finite() && (0.0..=255.0).contains(&value) {
            Some(value as u8)
        } else {
            None
        }
    }

    fn compensate(&self, raw: &Raw) -> Option<Reading> {
        if raw.t == 0x80000 || raw.p == 0x80000 || raw.h == 0x8000 {
            return None;
        }
        let d = raw.t as f32 / 131072.0 - self.t1 as f32 / 8192.0;
        let fine = (raw.t as f32 / 16384.0 - self.t1 as f32 / 1024.0) * self.t2 as f32
            + d * d * self.t3 as f32 * 16.0;
        let temperature = fine / 5120.0;
        let x = fine / 2.0 - 64000.0;
        let y = (x * x * self.p6 as f32 / 131072.0 + x * self.p5 as f32 * 2.0) / 4.0
            + self.p4 as f32 * 65536.0;
        let div = (1.0
            + (self.p3 as f32 * x * x / 16384.0 + self.p2 as f32 * x) / 524288.0 / 32768.0)
            * self.p1 as f32;
        if div.abs() < 1.0 {
            return None;
        }
        let p = (1048576.0 - raw.p as f32 - y / 4096.0) * 6250.0 / div;
        let pressure = p
            + (self.p9 as f32 * p * p / 2147483648.0
                + p * self.p8 as f32 / 32768.0
                + (p / 256.0) * (p / 256.0) * (p / 256.0) * self.p10 as f32 / 131072.0
                + self.p7 as f32 * 128.0)
                / 16.0;
        let h = raw.h as f32 - (self.h1 as f32 * 16.0 + self.h3 as f32 / 2.0 * temperature);
        let h = h * self.h2 as f32 / 262144.0
            * (1.0
                + self.h4 as f32 / 16384.0 * temperature
                + self.h5 as f32 / 1048576.0 * temperature * temperature);
        let humidity = (h
            + (self.h6 as f32 / 16384.0 + self.h7 as f32 / 2097152.0 * temperature) * h * h)
            .clamp(0.0, 100.0);
        if !(-40.0..=85.0).contains(&temperature)
            || !(30_000.0..=110_000.0).contains(&pressure)
            || !humidity.is_finite()
        {
            return None;
        }
        let gas_resistance = if raw.gas_valid {
            const K1: [f32; 16] = [
                0.0, 0.0, 0.0, 0.0, 0.0, -1.0, 0.0, -0.8, 0.0, 0.0, -0.2, -0.5, 0.0, -1.0, 0.0, 0.0,
            ];
            const K2: [f32; 16] = [
                0.0, 0.0, 0.0, 0.0, 0.1, 0.7, 0.0, -0.8, -0.1, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
            ];
            let range = raw.range as usize;
            let v = (1340.0 + 5.0 * self.range_error as f32) * (1.0 + K1[range] / 100.0);
            let denominator = (1.0 + K2[range] / 100.0)
                * 0.000000125
                * (1u32 << range) as f32
                * ((raw.gas as f32 - 512.0) / v + 1.0);
            let resistance = 1.0 / denominator;
            if !resistance.is_finite() || resistance <= 0.0 {
                return None;
            }
            Some(resistance)
        } else {
            None
        };
        Some(Reading {
            temperature,
            pressure,
            humidity,
            gas_resistance,
        })
    }
}

struct Raw {
    p: u32,
    t: u32,
    h: u16,
    gas: u16,
    range: u8,
    gas_valid: bool,
}
impl Raw {
    fn parse(d: &[u8; 15]) -> Self {
        let adc = |i: usize| {
            (u32::from(d[i]) << 12) | (u32::from(d[i + 1]) << 4) | u32::from(d[i + 2] >> 4)
        };
        Self {
            p: adc(2),
            t: adc(5),
            h: u16::from_be_bytes([d[8], d[9]]),
            gas: u16::from(d[13]) * 4 + u16::from(d[14] >> 6),
            range: d[14] & 0x0f,
            gas_valid: d[14] & 0x30 == 0x30,
        }
    }
}

/// Compensated observation, with gas resistance in ohms if valid.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Reading {
    /// Temperature in degrees Celsius.
    pub temperature: f32,
    /// Pressure in pascals.
    pub pressure: f32,
    /// Relative humidity in percent.
    pub humidity: f32,
    /// Gas resistance in ohms, if the sensor reports a stable heater and valid gas.
    pub gas_resistance: Option<f32>,
}

/// BME680 driver owning its bus and delay.
pub struct Bme680<I2C, D> {
    i2c: I2C,
    delay: D,
    address: u8,
    auto: bool,
    config: Config,
    calibration: Option<Calibration>,
}

impl<I2C: I2c, D: DelayNs> Bme680<I2C, D> {
    /// Creates a driver using a fixed I²C address.
    pub fn new(i2c: I2C, delay: D, address: u8) -> Self {
        Self {
            i2c,
            delay,
            address,
            auto: false,
            config: Config::default(),
            calibration: None,
        }
    }

    /// Creates a driver that detects either supported I²C address.
    pub fn auto(i2c: I2C, delay: D) -> Self {
        Self {
            i2c,
            delay,
            address: ADDRESS_PRIMARY,
            auto: true,
            config: Config::default(),
            calibration: None,
        }
    }

    /// Creates a fixed-address driver with a validated configuration.
    ///
    /// # Errors
    /// Returns [`ConfigError`] if the heater profile is outside the bounds of
    /// [`Config`].
    pub fn with_config(
        i2c: I2C,
        delay: D,
        address: u8,
        config: Config,
    ) -> Result<Self, ConfigError> {
        if !config.valid() {
            return Err(ConfigError);
        }
        Ok(Self {
            i2c,
            delay,
            address,
            auto: false,
            config,
            calibration: None,
        })
    }

    /// Creates an auto-detecting driver with a validated configuration.
    ///
    /// # Errors
    /// Returns [`ConfigError`] if the heater profile is outside the bounds of
    /// [`Config`].
    pub fn auto_with_config(i2c: I2C, delay: D, config: Config) -> Result<Self, ConfigError> {
        let mut driver = Self::with_config(i2c, delay, ADDRESS_PRIMARY, config)?;
        driver.auto = true;
        Ok(driver)
    }
    /// Returns the currently selected address.
    pub fn address(&self) -> u8 {
        self.address
    }

    async fn read(&mut self, reg: u8, buf: &mut [u8]) -> Result<(), Error<I2C::Error>> {
        self.i2c
            .write_read(self.address, &[reg], buf)
            .await
            .map_err(Into::into)
    }
    async fn write(&mut self, reg: u8, value: u8) -> Result<(), Error<I2C::Error>> {
        self.i2c
            .write(self.address, &[reg, value])
            .await
            .map_err(Into::into)
    }

    async fn probe(&mut self) -> Result<(), Error<I2C::Error>> {
        let mut id = [0];
        self.read(0xd0, &mut id).await?;
        if id[0] != 0x61 {
            return Err(Error::UnsupportedChip(id[0]));
        }
        self.read(0xf0, &mut id).await?;
        if id[0] != 0 {
            return Err(Error::UnsupportedChip(id[0]));
        }
        Ok(())
    }

    /// Detects, resets, reads calibration and configures the sensor.
    ///
    /// # Errors
    /// Returns a bus, identity or calibration error on failure.
    pub async fn initialize(&mut self) -> Result<(), Error<I2C::Error>> {
        self.calibration = None;
        if self.auto {
            let mut failure = Error::Absent;
            for addr in ADDRESSES {
                self.address = addr;
                match self.probe().await {
                    Ok(()) => break,
                    Err(e) => {
                        let rank = |e: &Error<I2C::Error>| match e {
                            Error::Bus(_) => 2,
                            Error::UnsupportedChip(_) => 1,
                            _ => 0,
                        };
                        if rank(&e) > rank(&failure) {
                            failure = e;
                        }
                        if addr == ADDRESS_SECONDARY {
                            self.address = ADDRESS_PRIMARY;
                            return Err(failure);
                        }
                    }
                }
            }
        } else {
            self.probe().await?;
        }
        self.write(0xe0, 0xb6).await?;
        self.delay.delay_ms(10).await;
        let mut a = [0; 23];
        let mut b = [0; 14];
        let mut c = [0; 5];
        self.read(0x8a, &mut a).await?;
        self.read(0xe1, &mut b).await?;
        self.read(0x00, &mut c).await?;
        let cal = Calibration::parse(&a, &b, &c);
        if !cal.plausible() {
            return Err(Error::Calibration);
        }
        let heater = cal
            .heater(self.config.heater_temperature_c)
            .ok_or(Error::Calibration)?;
        self.write(0x75, (self.config.filter as u8) << 2).await?;
        self.write(0x72, self.config.humidity as u8).await?;
        self.write(0x5a, heater).await?;
        self.write(0x64, self.config.gas_wait()).await?;
        self.write(0x70, 0).await?;
        self.write(0x71, 0x10).await?;
        self.calibration = Some(cal);
        Ok(())
    }

    async fn wait_sleep(&mut self) -> Result<(), Error<I2C::Error>> {
        for _ in 0..POLLS {
            let mut status = [0];
            self.read(0x74, &mut status).await?;
            if status[0] & 3 == 0 {
                return Ok(());
            }
            self.delay.delay_ms(POLL_MS).await;
        }
        Err(Error::Timeout)
    }

    async fn check_configuration(&mut self) -> Result<(), Error<I2C::Error>> {
        let mut controls = [0; 3];
        self.read(0x70, &mut controls).await?;
        if controls[0] & 0x08 != 0
            || controls[1] & 0x3f != 0x10
            || controls[2] & 0x07 != self.config.humidity as u8
        {
            return Err(Error::ConfigurationLost);
        }
        Ok(())
    }

    /// Starts one conversion and returns a compensated observation.
    ///
    /// # Errors
    /// Returns [`Error::Calibration`] before initialization, [`Error::Timeout`]
    /// if conversion does not finish, [`Error::ConfigurationLost`] if humidity
    /// or gas settings no longer match, or a bus or invalid-data error.
    pub async fn measure(&mut self) -> Result<Reading, Error<I2C::Error>> {
        let cal = self.calibration.ok_or(Error::Calibration)?;
        self.wait_sleep().await?;
        self.check_configuration().await?;
        let mut previous = [0; 2];
        self.read(0x1d, &mut previous).await?;
        self.write(
            0x74,
            ((self.config.temperature as u8) << 5) | ((self.config.pressure as u8) << 2) | 1,
        )
        .await?;
        self.delay
            .delay_ms(u32::from(self.config.heater_duration_ms) + 10)
            .await;
        for _ in 0..POLLS {
            let mut data = [0; 15];
            self.read(0x1d, &mut data).await?;
            if data[0] & 0x80 != 0 && (previous[0] & 0x80 == 0 || data[1] != previous[1]) {
                self.check_configuration().await?;
                return cal.compensate(&Raw::parse(&data)).ok_or(Error::InvalidData);
            }
            self.delay.delay_ms(POLL_MS).await;
        }
        Err(Error::Timeout)
    }
}

impl<I2C: I2c, D: DelayNs> SensorDriver for Bme680<I2C, D> {
    const KIND: SensorKind = SensorKind::Bme680;
    const WARMS_UP: bool = false;
    type Error = Error<I2C::Error>;

    async fn init(&mut self) -> Result<(), Self::Error> {
        self.initialize().await
    }
    async fn sample<C: Clock>(
        &mut self,
        clock: &C,
    ) -> Result<Option<MeasurementUpdate>, Self::Error> {
        let r = self.measure().await?;
        Ok(Some(MeasurementUpdate::Bme680(Bme680Update {
            temperature: Celsius(r.temperature),
            humidity: RelativeHumidity(r.humidity),
            pressure: Pascal(r.pressure),
            gas_resistance: r.gas_resistance.map(Ohms),
            timestamp: clock.now(),
        })))
    }
    fn poll_interval_ms(&self) -> u32 {
        MEASUREMENT_INTERVAL_MS
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{FixedClock, MockI2c, NoDelay, RecordingDelay, block_on};
    use rohi_time::MonotonicTimestamp;
    use std::vec;

    fn coeffs() -> ([u8; 23], [u8; 14], [u8; 5]) {
        let mut a = [0; 23];
        let mut b = [0; 14];
        let mut c = [0; 5];
        a[0..2].copy_from_slice(&26435i16.to_le_bytes());
        a[2] = 3;
        a[4..6].copy_from_slice(&36477u16.to_le_bytes());
        a[6..8].copy_from_slice(&(-10685i16).to_le_bytes());
        a[8] = 30;
        a[10..12].copy_from_slice(&2855i16.to_le_bytes());
        a[12..14].copy_from_slice(&140i16.to_le_bytes());
        a[14] = 30;
        a[15] = (-7i8) as u8;
        a[18..20].copy_from_slice(&(-14600i16).to_le_bytes());
        a[20..22].copy_from_slice(&6000i16.to_le_bytes());
        a[22] = 30;
        b[0] = (362u16 >> 4) as u8;
        b[1] = (((362u16 & 15) << 4) | (75 & 15)) as u8;
        b[2] = 75 >> 4;
        b[4] = 45;
        b[5] = 20;
        b[6] = 120;
        b[7] = (-100i8) as u8;
        b[8..10].copy_from_slice(&27504u16.to_le_bytes());
        b[10..12].copy_from_slice(&(-2500i16).to_le_bytes());
        b[12] = (-10i8) as u8;
        b[13] = (-5i8) as u8;
        c[0] = (-30i8) as u8;
        c[2] = 0x20;
        c[4] = 0xe0;
        (a, b, c)
    }

    fn field(flags: u8, index: u8) -> [u8; 15] {
        let mut d = [0; 15];
        d[0] = 0x80;
        d[1] = index;
        let p = 415148u32 << 4;
        d[2..5].copy_from_slice(&p.to_be_bytes()[1..]);
        let t = 519888u32 << 4;
        d[5..8].copy_from_slice(&t.to_be_bytes()[1..]);
        d[8..10].copy_from_slice(&30000u16.to_be_bytes());
        d[13] = 125;
        d[14] = flags;
        d
    }

    fn initialized() -> (Bme680<MockI2c, RecordingDelay>, RecordingDelay) {
        let (a, b, c) = coeffs();
        let mut bus = MockI2c::default();
        bus.push_read(&[0x61]);
        bus.push_read(&[0]);
        bus.push_read(&a);
        bus.push_read(&b);
        bus.push_read(&c);
        let delay = RecordingDelay::default();
        let mut driver = Bme680::new(bus, delay.clone(), 0x76);
        block_on(driver.initialize()).unwrap();
        (driver, delay)
    }

    #[test]
    fn calibration_and_compensation_match_reference_vector() {
        let (a, b, c) = coeffs();
        let cal = Calibration::parse(&a, &b, &c);
        assert_eq!(
            (cal.t1, cal.p2, cal.p6, cal.h1, cal.h2),
            (27504, -10685, -7, 75, 362)
        );
        assert_eq!(
            (
                cal.gh1,
                cal.gh2,
                cal.gh3,
                cal.heat_range,
                cal.heat_value,
                cal.range_error
            ),
            (-10, -2500, -5, 2, -30, -2)
        );
        let reading = cal.compensate(&Raw::parse(&field(0x30, 2))).unwrap();
        assert!((reading.temperature - 25.1584).abs() < 0.001);
        assert!((reading.pressure - 100807.66).abs() < 0.1);
        assert!((reading.humidity - 54.3224).abs() < 0.001);
        // The reference equation for range 0 and range switching error -2.
        assert!((reading.gas_resistance.unwrap() - 8_072_838.0).abs() < 10.0);
    }

    #[test]
    fn gas_flags_and_invalid_data() {
        let (a, b, c) = coeffs();
        let cal = Calibration::parse(&a, &b, &c);
        for flags in [0, 0x10, 0x20] {
            assert_eq!(
                cal.compensate(&Raw::parse(&field(flags, 1)))
                    .unwrap()
                    .gas_resistance,
                None
            );
        }
        let mut bad = cal;
        bad.p1 = 0;
        assert!(bad.compensate(&Raw::parse(&field(0x30, 1))).is_none());
        let mut d = field(0x30, 1);
        d[5..8].fill(0);
        assert!(cal.compensate(&Raw::parse(&d)).is_none());
    }

    #[test]
    fn skipped_adcs_are_invalid() {
        let (a, b, c) = coeffs();
        let cal = Calibration::parse(&a, &b, &c);
        for (start, end) in [(2, 5), (5, 8), (8, 10)] {
            let mut d = field(0, 1);
            d[start..end].fill(0);
            d[start] = 0x80;
            assert!(cal.compensate(&Raw::parse(&d)).is_none());
            d[end - 1] = if end - start == 3 { 0x10 } else { 1 };
            assert!(cal.compensate(&Raw::parse(&d)).is_some());
        }

        let mut d = field(0, 1);
        d[2..10].copy_from_slice(&[0x80, 0, 0, 0x80, 0, 0, 0x80, 0]);
        let (mut driver, _) = initialized();
        driver.i2c.push_read(&[0]);
        driver.i2c.push_read(&[0, 0x10, 1]);
        driver.i2c.push_read(&[0, 0]);
        driver.i2c.push_read(&d);
        driver.i2c.push_read(&[0, 0x10, 1]);
        let clock = FixedClock(MonotonicTimestamp::from_millis(42));
        let error = block_on(driver.sample(&clock)).unwrap_err();
        assert_eq!(error, Error::InvalidData);
        assert_eq!(error.code(), SensorErrorCode::InvalidData);
    }

    #[test]
    fn initialization_and_sample_publish_fresh_data() {
        let (mut driver, delay) = initialized();
        let writes = &driver.i2c.writes;
        assert!(writes.contains(&vec![0xe0, 0xb6]));
        assert!(writes.contains(&vec![0x64, 0x65]));
        assert!(writes.contains(&vec![0x71, 0x10]));
        driver.i2c.push_read(&[0]);
        driver.i2c.push_read(&[0, 0x10, 1]);
        driver.i2c.push_read(&[0x80, 255]);
        driver.i2c.push_read(&field(0x30, 255));
        driver.i2c.push_read(&field(0x20, 0));
        driver.i2c.push_read(&[0, 0x10, 1]);
        let clock = FixedClock(MonotonicTimestamp::from_millis(42));
        let Some(MeasurementUpdate::Bme680(update)) = block_on(driver.sample(&clock)).unwrap()
        else {
            panic!("wrong update")
        };
        assert_eq!(update.timestamp, clock.0);
        assert_eq!(update.gas_resistance, None);
        assert_eq!(delay.waits(), [10, 160, 10]);
        assert!(driver.i2c.writes.contains(&vec![0x74, 0x4d]));
    }

    #[test]
    fn timeout_and_bus_errors_are_propagated() {
        let (mut driver, _) = initialized();
        for _ in 0..POLLS {
            driver.i2c.push_read(&[1]);
        }
        assert_eq!(block_on(driver.measure()), Err(Error::Timeout));
        driver.i2c.push_read(&[0]);
        driver.i2c.push_read(&[0, 0x10, 1]);
        driver.i2c.push_read(&[0x80, 9]);
        for _ in 0..POLLS {
            driver.i2c.push_read(&field(0x30, 9));
        }
        assert_eq!(block_on(driver.measure()), Err(Error::Timeout));
        driver.i2c.push_error(MockI2c::nack());
        assert_eq!(block_on(driver.measure()), Err(Error::Absent));
        driver.i2c.push_error(ErrorKind::Bus);
        assert_eq!(block_on(driver.measure()), Err(Error::Bus(ErrorKind::Bus)));
    }

    #[test]
    fn reset_between_samples_fails_until_reinitialized() {
        let (mut driver, _) = initialized();
        let clock = FixedClock(MonotonicTimestamp::from_millis(42));
        driver.i2c.push_read(&[0]);
        driver.i2c.push_read(&[0, 0x10, 1]);
        driver.i2c.push_read(&[0, 0]);
        driver.i2c.push_read(&field(0x30, 1));
        driver.i2c.push_read(&[0, 0x10, 1]);
        assert!(block_on(driver.sample(&clock)).unwrap().is_some());

        for _ in 0..3 {
            driver.i2c.push_read(&[0]);
            driver.i2c.push_read(&[0, 0, 0]);
        }
        let writes_before = driver.i2c.writes.len();
        for _ in 0..3 {
            let err = block_on(driver.sample(&clock)).unwrap_err();
            assert_eq!(err, Error::ConfigurationLost);
            assert_eq!(err.code(), SensorErrorCode::Bus);
            assert!(!err.is_absent());
        }
        assert!(
            !driver.i2c.writes[writes_before..]
                .iter()
                .any(|w| w == &[0x74, 0x4d])
        );

        let (a, b, c) = coeffs();
        driver.i2c.push_read(&[0x61]);
        driver.i2c.push_read(&[0]);
        driver.i2c.push_read(&a);
        driver.i2c.push_read(&b);
        driver.i2c.push_read(&c);
        block_on(driver.init()).unwrap();
        driver.i2c.push_read(&[0]);
        driver.i2c.push_read(&[0, 0x10, 1]);
        driver.i2c.push_read(&[0, 0]);
        driver.i2c.push_read(&field(0x30, 1));
        driver.i2c.push_read(&[0, 0x10, 1]);
        assert!(block_on(driver.sample(&clock)).unwrap().is_some());
    }

    #[test]
    fn configuration_loss_during_conversion_is_not_published() {
        for lost in [[0, 0x10, 0], [0, 0, 1], [8, 0x10, 1]] {
            let (mut driver, _) = initialized();
            driver.i2c.push_read(&[0]);
            driver.i2c.push_read(&[0, 0x10, 1]);
            driver.i2c.push_read(&[0, 0]);
            driver.i2c.push_read(&field(0x30, 1));
            driver.i2c.push_read(&lost);
            assert_eq!(block_on(driver.measure()), Err(Error::ConfigurationLost));
        }
    }

    #[test]
    fn identity_calibration_and_reinitialization_fail_safely() {
        let mut bus = MockI2c::default();
        bus.push_read(&[0x60]);
        let mut driver = Bme680::new(bus, NoDelay, 0x76);
        assert_eq!(
            block_on(driver.initialize()),
            Err(Error::UnsupportedChip(0x60))
        );
        assert_eq!(block_on(driver.measure()), Err(Error::Calibration));

        let mut bus = MockI2c::default();
        bus.push_read(&[0x61]);
        bus.push_read(&[1]);
        let mut driver = Bme680::new(bus, NoDelay, 0x76);
        assert_eq!(
            block_on(driver.initialize()),
            Err(Error::UnsupportedChip(1))
        );

        let (mut driver, _) = initialized();
        driver.i2c.push_read(&[0x61]);
        driver.i2c.push_read(&[0]);
        driver.i2c.push_read(&[0; 23]);
        driver.i2c.push_read(&[0; 14]);
        driver.i2c.push_read(&[0; 5]);
        assert_eq!(block_on(driver.initialize()), Err(Error::Calibration));
        assert_eq!(block_on(driver.measure()), Err(Error::Calibration));
    }

    #[test]
    fn auto_detects_second_address() {
        let (a, b, c) = coeffs();
        let mut bus = MockI2c::default();
        bus.push_error(MockI2c::nack());
        bus.push_read(&[0x61]);
        bus.push_read(&[0]);
        bus.push_read(&a);
        bus.push_read(&b);
        bus.push_read(&c);
        let mut driver = Bme680::auto(bus, NoDelay);
        block_on(driver.initialize()).unwrap();
        assert_eq!(driver.address(), ADDRESS_SECONDARY);
        assert_eq!(&driver.i2c.addresses[..2], &[0x76, 0x77]);
    }

    #[test]
    fn configurable_profile_is_bounded_and_written() {
        let config = Config {
            temperature: Oversampling::X16,
            pressure: Oversampling::X8,
            humidity: Oversampling::X4,
            filter: Filter::Size7,
            heater_temperature_c: 400,
            heater_duration_ms: 400,
        };
        assert_eq!(config.gas_wait(), 0x99);
        for (temp, duration) in [(199, 100), (401, 100), (320, 0), (320, 401)] {
            let bad = Config {
                heater_temperature_c: temp,
                heater_duration_ms: duration,
                ..config
            };
            assert!(Bme680::with_config(MockI2c::default(), NoDelay, 0x76, bad).is_err());
        }
        let (a, b, c) = coeffs();
        let mut bus = MockI2c::default();
        bus.push_read(&[0x61]);
        bus.push_read(&[0]);
        bus.push_read(&a);
        bus.push_read(&b);
        bus.push_read(&c);
        let mut driver = Bme680::with_config(bus, NoDelay, 0x76, config).unwrap();
        block_on(driver.initialize()).unwrap();
        assert!(driver.i2c.writes.contains(&vec![0x75, 12]));
        assert!(driver.i2c.writes.contains(&vec![0x72, 3]));
        assert!(driver.i2c.writes.contains(&vec![0x64, 0x99]));
        driver.i2c.push_read(&[0]);
        driver.i2c.push_read(&[0, 0x10, 3]);
        driver.i2c.push_read(&[0, 0]);
        driver.i2c.push_read(&field(0x30, 0));
        driver.i2c.push_read(&[0, 0x10, 3]);
        block_on(driver.measure()).unwrap();
        assert!(driver.i2c.writes.contains(&vec![0x74, 0xb1]));
    }
}
