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
//! Sensor identity, runtime state, errors and events.
//!
//! [`SensorKind`] identifies a physical sensor, [`SensorState`] and
//! [`SensorStatus`] describe its health, the `*Update` structs carry one
//! successful observation each, and [`SensorEvent`] is what sensor tasks send
//! to the [`MeasurementStore`](crate::MeasurementStore).
//!
//! ```
//! use rohi_time::MonotonicTimestamp;
//! use rohi_sensors::{
//!     Celsius, MeasurementStore, MeasurementUpdate, Ppm, RelativeHumidity,
//!     Scd4xUpdate, SensorEvent, SensorKind, SensorState, SensorStatuses,
//! };
//!
//! // Every sensor starts as not detected.
//! assert_eq!(SensorStatuses::new().get(SensorKind::Scd4x).state, SensorState::NotDetected);
//!
//! // One successful observation implies `Ready`.
//! let update = MeasurementUpdate::Scd4x(Scd4xUpdate {
//!     co2: Ppm(640.0),
//!     temperature: Celsius(22.0),
//!     humidity: RelativeHumidity(41.0),
//!     timestamp: MonotonicTimestamp::from_millis(10_000),
//! });
//! assert_eq!(update.sensor(), SensorKind::Scd4x);
//!
//! let mut store = MeasurementStore::new();
//! store.apply(SensorEvent::Measurements(update));
//! let snapshot = store.snapshot(MonotonicTimestamp::from_millis(10_500));
//! assert_eq!(snapshot.sensor_statuses.get(SensorKind::Scd4x).state, SensorState::Ready);
//! // `new()` has empty inventory; observations do not declare expected sensors.
//! assert_eq!(snapshot.sensor_statuses.inventory(), 0);
//! ```

use crate::units::{
    Aqi, Celsius, Decibels, MicrogramsPerCubicMeter, Ohms, Pascal, Ppb, Ppm, PulseCount,
    RadiationLevel, RelativeHumidity,
};
use rohi_time::MonotonicTimestamp;

/// Sensors known to the measurement model.
///
/// The model, the store and the `sensors` status service cover every variant,
/// independently of which drivers are present in a particular build.
///
/// The declaration order is the stable [`index`](Self::index) order of
/// [`SensorKind::ALL`].
///
/// ```
/// use rohi_sensors::SensorKind;
///
/// assert_eq!(SensorKind::ALL.len(), SensorKind::COUNT);
/// assert_eq!(SensorKind::Bmx280.index(), 0);
/// assert!(SensorKind::ALL.iter().enumerate().all(|(i, kind)| kind.index() == i));
/// ```
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SensorKind {
    /// BMP280 / BME280 pressure, temperature and (BME280 only) humidity sensor.
    Bmx280,
    /// SCD4x CO2, temperature and humidity sensor.
    Scd4x,
    /// SDS011 particulate matter sensor.
    Sds011,
    /// Noise microphone.
    Microphone,
    /// ZMOD4510 O3 / NO2 sensor.
    Zmod4510,
    /// AGS3871 CO sensor.
    Ags3871,
    /// RadSens radiation sensor.
    RadSens,
    /// BME680 temperature, humidity, pressure and gas resistance sensor.
    Bme680,
}

impl SensorKind {
    /// Number of supported sensors.
    pub const COUNT: usize = 8;

    /// All supported sensors.
    pub const ALL: [SensorKind; Self::COUNT] = [
        SensorKind::Bmx280,
        SensorKind::Scd4x,
        SensorKind::Sds011,
        SensorKind::Microphone,
        SensorKind::Zmod4510,
        SensorKind::Ags3871,
        SensorKind::RadSens,
        SensorKind::Bme680,
    ];

    /// Stable index of the sensor, suitable for fixed-size storage.
    pub const fn index(self) -> usize {
        self as usize
    }

    /// Lowercase `[tag]` of log messages, the same as the driver of the sensor uses.
    pub const fn tag(self) -> &'static str {
        match self {
            SensorKind::Bmx280 => "bmx280",
            SensorKind::Scd4x => "scd4x",
            SensorKind::Sds011 => "sds011",
            SensorKind::Microphone => "noise",
            SensorKind::Zmod4510 => "zmod4510",
            SensorKind::Ags3871 => "ags3871",
            SensorKind::RadSens => "radsens",
            SensorKind::Bme680 => "bme680",
        }
    }
}

/// Runtime state of a sensor, separate from its measurement values.
///
/// The sensor runner of `rohi-hal` drives the lifecycle
/// `NotDetected` -> `Initializing` -> (`WarmingUp`) -> `Ready`, with
/// `Degraded` after a first failure and `Error` after repeated failures; see
/// the driver documentation. The default is
/// [`NotDetected`](Self::NotDetected).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum SensorState {
    /// The sensor is not present.
    #[default]
    NotDetected,
    /// The sensor is being initialized.
    Initializing,
    /// The sensor is warming up and does not provide valid values yet.
    WarmingUp,
    /// The sensor works normally.
    Ready,
    /// The sensor works with reduced quality.
    Degraded,
    /// The sensor failed.
    Error,
}

/// Domain-level sensor error. Driver specific errors are mapped into these
/// codes by `DriverError::code` of `rohi-hal`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SensorErrorCode {
    /// The sensor did not answer in time.
    Timeout,
    /// Bus communication failed.
    Bus,
    /// A checksum did not match.
    Crc,
    /// The sensor returned invalid data.
    InvalidData,
    /// The sensor has no data ready yet.
    NotReady,
    /// Calibration data is missing or invalid.
    Calibration,
    /// Unclassified error.
    Unknown,
}

/// Runtime status of a sensor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SensorStatus {
    /// The sensor.
    pub kind: SensorKind,
    /// Current state.
    pub state: SensorState,
    /// Time of the last successful measurement update.
    pub last_success_at: Option<MonotonicTimestamp>,
    /// Total number of reported acquisition errors.
    pub error_count: u32,
    /// Last reported acquisition error, cleared by the next successful update.
    pub last_error: Option<SensorErrorCode>,
    /// Total number of reported processing errors.
    pub processing_error_count: u32,
    /// Last reported processing error, cleared by the next successful update.
    pub last_processing_error: Option<SensorErrorCode>,
}

impl SensorStatus {
    /// Whether acquisition can currently provide measurements.
    ///
    /// A degraded sensor remains available. Processing errors do not affect
    /// this value; initializing, warming up, absent and failed sensors are unavailable.
    pub const fn available(&self) -> bool {
        matches!(self.state, SensorState::Ready | SensorState::Degraded)
    }

    /// Initial status of a sensor: not detected.
    pub const fn new(kind: SensorKind) -> Self {
        Self {
            kind,
            state: SensorState::NotDetected,
            last_success_at: None,
            error_count: 0,
            last_error: None,
            processing_error_count: 0,
            last_processing_error: None,
        }
    }
}

/// Statuses of all supported sensors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SensorStatuses {
    statuses: [SensorStatus; SensorKind::COUNT],
    expected: u8,
}

impl Default for SensorStatuses {
    fn default() -> Self {
        Self::new()
    }
}

impl SensorStatuses {
    /// Creates undetected statuses with an empty expected inventory.
    pub const fn new() -> Self {
        Self::with_inventory(&[])
    }

    pub(crate) const fn with_inventory(inventory: &[SensorKind]) -> Self {
        let mut statuses = [SensorStatus::new(SensorKind::Bmx280); SensorKind::COUNT];
        let mut i = 0;
        while i < SensorKind::COUNT {
            statuses[i] = SensorStatus::new(SensorKind::ALL[i]);
            i += 1;
        }
        let mut expected = 0;
        let mut i = 0;
        while i < inventory.len() {
            expected |= 1 << inventory[i].index();
            i += 1;
        }
        Self { statuses, expected }
    }

    /// Status of a sensor.
    pub const fn get(&self, sensor: SensorKind) -> &SensorStatus {
        &self.statuses[sensor.index()]
    }

    pub(crate) fn get_mut(&mut self, sensor: SensorKind) -> &mut SensorStatus {
        &mut self.statuses[sensor.index()]
    }

    /// Inventory bitset in stable [`SensorKind::index`] order.
    pub const fn inventory(&self) -> u8 {
        self.expected
    }

    /// Whether the firmware expects this sensor, even when not detected.
    pub const fn expects(&self, sensor: SensorKind) -> bool {
        self.expected & (1 << sensor.index()) != 0
    }

    /// Runtime entries for expected sensors only.
    pub fn expected(&self) -> impl Iterator<Item = &SensorStatus> {
        self.iter().filter(|status| self.expects(status.kind))
    }

    /// Iterate over all sensor statuses.
    pub fn iter(&self) -> impl Iterator<Item = &SensorStatus> {
        self.statuses.iter()
    }
}

/// BMP280 / BME280 observation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bmx280Update {
    /// Temperature.
    pub temperature: Celsius,
    /// Relative humidity, `None` for BMP280.
    pub humidity: Option<RelativeHumidity>,
    /// Pressure.
    pub pressure: Pascal,
    /// Time of the observation.
    pub timestamp: MonotonicTimestamp,
}

impl Bmx280Update {
    /// BMP280 observation, which has no humidity.
    pub const fn bmp280(
        temperature: Celsius,
        pressure: Pascal,
        timestamp: MonotonicTimestamp,
    ) -> Self {
        Self {
            temperature,
            humidity: None,
            pressure,
            timestamp,
        }
    }

    /// BME280 observation.
    pub const fn bme280(
        temperature: Celsius,
        humidity: RelativeHumidity,
        pressure: Pascal,
        timestamp: MonotonicTimestamp,
    ) -> Self {
        Self {
            temperature,
            humidity: Some(humidity),
            pressure,
            timestamp,
        }
    }
}

/// BME680 observation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bme680Update {
    /// Temperature.
    pub temperature: Celsius,
    /// Relative humidity.
    pub humidity: RelativeHumidity,
    /// Pressure.
    pub pressure: Pascal,
    /// Gas resistance, or `None` when the gas reading is invalid or unavailable.
    pub gas_resistance: Option<Ohms>,
    /// Time of the observation.
    pub timestamp: MonotonicTimestamp,
}

/// SCD4x observation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Scd4xUpdate {
    /// CO2 concentration.
    pub co2: Ppm,
    /// Temperature.
    pub temperature: Celsius,
    /// Relative humidity.
    pub humidity: RelativeHumidity,
    /// Time of the observation.
    pub timestamp: MonotonicTimestamp,
}

/// SDS011 observation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sds011Update {
    /// PM2.5 concentration.
    pub pm25: MicrogramsPerCubicMeter,
    /// PM10 concentration.
    pub pm10: MicrogramsPerCubicMeter,
    /// Time of the observation.
    pub timestamp: MonotonicTimestamp,
}

/// Microphone noise observation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NoiseUpdate {
    /// Average (equivalent continuous) sound level of the window, in dB SPL
    /// without frequency weighting; not dBA.
    pub average: Decibels,
    /// Highest short-interval sound level of the window, in dB SPL without
    /// frequency weighting; not dBA.
    pub maximum: Decibels,
    /// Time of the observation.
    pub timestamp: MonotonicTimestamp,
}

/// ZMOD4510 observation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Zmod4510Update {
    /// Ozone concentration.
    pub o3: Ppb,
    /// Nitrogen dioxide concentration.
    pub no2: Ppb,
    /// Fast AQI.
    pub fast_aqi: Aqi,
    /// EPA AQI.
    pub epa_aqi: Aqi,
    /// Time of the observation.
    pub timestamp: MonotonicTimestamp,
}

/// AGS3871 observation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Ags3871Update {
    /// Carbon monoxide concentration.
    pub co: Ppm,
    /// Time of the observation.
    pub timestamp: MonotonicTimestamp,
}

/// RadSens observation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RadSensUpdate {
    /// Radiation dose rate.
    pub radiation: RadiationLevel,
    /// Detected pulses.
    pub pulses: PulseCount,
    /// Time of the observation.
    pub timestamp: MonotonicTimestamp,
}

/// A successful observation of one physical sensor.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum MeasurementUpdate {
    /// BMP280 / BME280.
    Bmx280(Bmx280Update),
    /// SCD4x.
    Scd4x(Scd4xUpdate),
    /// SDS011.
    Sds011(Sds011Update),
    /// Microphone.
    Microphone(NoiseUpdate),
    /// ZMOD4510.
    Zmod4510(Zmod4510Update),
    /// AGS3871.
    Ags3871(Ags3871Update),
    /// RadSens.
    RadSens(RadSensUpdate),
    /// BME680.
    Bme680(Bme680Update),
}

/// A raw sample carrying the time at which the driver acquired it.
pub trait TimestampedSample {
    /// The original acquisition timestamp.
    fn timestamp(&self) -> MonotonicTimestamp;
}

macro_rules! update_into_measurement {
    ($($variant:ident($update:ty)),+ $(,)?) => {
        $(impl From<$update> for MeasurementUpdate {
            fn from(update: $update) -> Self {
                Self::$variant(update)
            }
        }

        impl TimestampedSample for $update {
            fn timestamp(&self) -> MonotonicTimestamp {
                self.timestamp
            }
        })+

        impl MeasurementUpdate {
            /// Set the observation time to the original acquisition timestamp.
            pub fn with_timestamp(mut self, timestamp: MonotonicTimestamp) -> Self {
                match &mut self {
                    $(Self::$variant(update) => update.timestamp = timestamp,)+
                }
                self
            }
        }
    };
}

update_into_measurement! {
    Bme680(Bme680Update),
    Bmx280(Bmx280Update),
    Scd4x(Scd4xUpdate),
    Sds011(Sds011Update),
    Microphone(NoiseUpdate),
    Zmod4510(Zmod4510Update),
    Ags3871(Ags3871Update),
    RadSens(RadSensUpdate),
}

impl MeasurementUpdate {
    /// Sensor that produced the update.
    pub const fn sensor(&self) -> SensorKind {
        match self {
            MeasurementUpdate::Bmx280(_) => SensorKind::Bmx280,
            MeasurementUpdate::Scd4x(_) => SensorKind::Scd4x,
            MeasurementUpdate::Sds011(_) => SensorKind::Sds011,
            MeasurementUpdate::Microphone(_) => SensorKind::Microphone,
            MeasurementUpdate::Zmod4510(_) => SensorKind::Zmod4510,
            MeasurementUpdate::Ags3871(_) => SensorKind::Ags3871,
            MeasurementUpdate::RadSens(_) => SensorKind::RadSens,
            MeasurementUpdate::Bme680(_) => SensorKind::Bme680,
        }
    }

    /// Time of the observation.
    pub const fn timestamp(&self) -> MonotonicTimestamp {
        match self {
            MeasurementUpdate::Bmx280(u) => u.timestamp,
            MeasurementUpdate::Scd4x(u) => u.timestamp,
            MeasurementUpdate::Sds011(u) => u.timestamp,
            MeasurementUpdate::Microphone(u) => u.timestamp,
            MeasurementUpdate::Zmod4510(u) => u.timestamp,
            MeasurementUpdate::Ags3871(u) => u.timestamp,
            MeasurementUpdate::RadSens(u) => u.timestamp,
            MeasurementUpdate::Bme680(u) => u.timestamp,
        }
    }
}

impl TimestampedSample for MeasurementUpdate {
    fn timestamp(&self) -> MonotonicTimestamp {
        MeasurementUpdate::timestamp(self)
    }
}

/// The stage at which a sensor operation failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SensorErrorStage {
    /// The driver failed to initialize or acquire a sample.
    Acquisition,
    /// A processor failed after the driver acquired a sample.
    Processing,
}

/// An event published by a sensor task and consumed by the
/// [`MeasurementStore`](crate::MeasurementStore).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SensorEvent {
    /// A new successful observation.
    Measurements(MeasurementUpdate),
    /// The runtime state of a sensor changed.
    StateChanged {
        /// The sensor.
        sensor: SensorKind,
        /// New state.
        state: SensorState,
        /// Time of the change.
        timestamp: MonotonicTimestamp,
    },
    /// A sensor operation failed.
    Error {
        /// The sensor.
        sensor: SensorKind,
        /// The source of the error.
        stage: SensorErrorStage,
        /// Error code.
        error: SensorErrorCode,
        /// Time the failure was reported, not the sample's acquisition time.
        timestamp: MonotonicTimestamp,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kind_indices_are_dense_and_match_all() {
        assert_eq!(
            SensorKind::ALL,
            [
                SensorKind::Bmx280,
                SensorKind::Scd4x,
                SensorKind::Sds011,
                SensorKind::Microphone,
                SensorKind::Zmod4510,
                SensorKind::Ags3871,
                SensorKind::RadSens,
                SensorKind::Bme680
            ]
        );
        for (i, kind) in SensorKind::ALL.iter().enumerate() {
            assert_eq!(kind.index(), i);
        }
    }

    #[test]
    fn statuses_start_not_detected() {
        let statuses = SensorStatuses::new();
        for kind in SensorKind::ALL {
            let status = statuses.get(kind);
            assert_eq!(status.kind, kind);
            assert_eq!(status.state, SensorState::NotDetected);
            assert_eq!(status.error_count, 0);
        }
        assert_eq!(statuses.iter().count(), SensorKind::COUNT);
    }

    #[test]
    fn bmp280_has_no_humidity_and_bme280_has() {
        let t = MonotonicTimestamp::from_millis(0);
        assert!(
            Bmx280Update::bmp280(Celsius(20.0), Pascal(100_000.0), t)
                .humidity
                .is_none()
        );
        assert!(
            Bmx280Update::bme280(Celsius(20.0), RelativeHumidity(40.0), Pascal(100_000.0), t)
                .humidity
                .is_some()
        );
    }

    #[test]
    fn update_sensor_and_timestamp() {
        let t = MonotonicTimestamp::from_millis(42);
        let update = MeasurementUpdate::Ags3871(Ags3871Update {
            co: Ppm(1.0),
            timestamp: t,
        });
        assert_eq!(update.sensor(), SensorKind::Ags3871);
        assert_eq!(update.timestamp(), t);
    }
}
