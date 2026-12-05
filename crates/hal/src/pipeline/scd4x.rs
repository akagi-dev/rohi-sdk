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
//! Measurement pipeline of the SCD40 / SCD41: validation and temperature
//! compensation.
//!
//! ```text
//! Scd4xUpdate -> Scd4xValidation -> Scd4xCompensation -> Scd4xUpdate
//! ```
//!
//! * [`Scd4xValidation`] fails a non-finite value as
//!   [`SensorErrorCode::InvalidData`] and drops a value outside the physical
//!   range (CO₂ outside `(0, 40_000]` ppm, humidity outside 0..=100 %,
//!   temperature outside [`TEMPERATURE_RANGE_C`]).
//! * [`Scd4xCompensation`] removes a constant self-heating offset from the
//!   temperature and recomputes the relative humidity for the corrected
//!   temperature at constant absolute humidity (Magnus formula). The offset is
//!   [`Scd4xPipelineConfig::temperature_offset_c`], 0 by default, and with 0
//!   the values pass through exactly as the driver produced them. With a
//!   validated input, an invalid offset fails processing, and compensated
//!   values outside the temperature or humidity range are dropped, not clamped.
//!
//! The default configuration is not tuned for any board: no offset has been
//! measured on hardware.
//!
//! ```
//! use rohi_hal::pipeline::{ProcessContext, ProcessResult, Processor};
//! use rohi_hal::pipeline::scd4x::{Scd4xPipelineConfig, scd4x_pipeline};
//! use rohi_sensors::{Celsius, Ppm, RelativeHumidity, Scd4xUpdate, SensorKind};
//! use rohi_time::MonotonicTimestamp;
//!
//! let mut pipeline = scd4x_pipeline(Scd4xPipelineConfig {
//!     temperature_offset_c: 2.0,
//! });
//! let at = MonotonicTimestamp::from_millis(0);
//! let context = ProcessContext { sensor: SensorKind::Scd4x, sequence: 0, timestamp: at };
//! let raw = Scd4xUpdate {
//!     co2: Ppm(600.0),
//!     temperature: Celsius(25.0),
//!     humidity: RelativeHumidity(40.0),
//!     timestamp: at,
//! };
//! let ProcessResult::Output(update) = pipeline.process(raw, &context) else {
//!     panic!("expected an output");
//! };
//! assert_eq!(update.temperature, Celsius(23.0));
//! assert!(update.humidity.0 > 40.0);
//! ```

use core::ops::RangeInclusive;

use rohi_sensors::{Celsius, RelativeHumidity, Scd4xUpdate, SensorErrorCode};

use crate::pipeline::{Chain, DropReason, ProcessContext, ProcessError, ProcessResult, Processor};

/// Temperatures outside this range, in °C, are dropped. It is the measurement
/// range of the sensor.
pub const TEMPERATURE_RANGE_C: RangeInclusive<f32> = -10.0..=60.0;

// Same upper limit as the driver; zero means there is no valid reading yet.
const MAX_CO2_PPM: f32 = 40_000.0;
const MAX_OFFSET_C: f32 = *TEMPERATURE_RANGE_C.end() - *TEMPERATURE_RANGE_C.start();
const HUMIDITY_RANGE_PERCENT: RangeInclusive<f32> = 0.0..=100.0;

/// Configuration of [`Scd4xCompensation`], supplied when the pipeline is
/// built.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Scd4xPipelineConfig {
    /// Self-heating of the sensor in °C, subtracted from the temperature.
    ///
    /// Must be finite, nonnegative, and no larger than the span of
    /// [`TEMPERATURE_RANGE_C`].
    pub temperature_offset_c: f32,
}

impl Scd4xPipelineConfig {
    /// No compensation.
    pub const DEFAULT: Self = Self {
        temperature_offset_c: 0.0,
    };
}

impl Default for Scd4xPipelineConfig {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// The processing chain of an SCD4x.
pub type Scd4xPipeline = Chain<Scd4xValidation, Scd4xCompensation>;

/// Build the pipeline of an SCD4x.
pub fn scd4x_pipeline(config: Scd4xPipelineConfig) -> Scd4xPipeline {
    Scd4xValidation.then(Scd4xCompensation::new(config))
}

/// Rejects observations that cannot be real.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Scd4xValidation;

impl Processor for Scd4xValidation {
    type Input = Scd4xUpdate;
    type Output = Scd4xUpdate;

    fn process(&mut self, input: Scd4xUpdate, _: &ProcessContext) -> ProcessResult<Scd4xUpdate> {
        let (co2, temperature, humidity) = (input.co2.0, input.temperature.0, input.humidity.0);
        if !(co2.is_finite() && temperature.is_finite() && humidity.is_finite()) {
            return ProcessResult::Failed(ProcessError {
                code: SensorErrorCode::InvalidData,
                reason: "non-finite value",
            });
        }
        if co2 <= 0.0
            || co2 > MAX_CO2_PPM
            || !TEMPERATURE_RANGE_C.contains(&temperature)
            || !HUMIDITY_RANGE_PERCENT.contains(&humidity)
        {
            return ProcessResult::Dropped(DropReason("value out of range"));
        }
        ProcessResult::Output(input)
    }
}

/// Removes a constant temperature offset and keeps the humidity consistent.
///
/// Use after [`Scd4xValidation`] so only valid raw measurements are compensated.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Scd4xCompensation {
    offset_c: f32,
}

impl Scd4xCompensation {
    /// Create the processor.
    pub const fn new(config: Scd4xPipelineConfig) -> Self {
        Self {
            offset_c: config.temperature_offset_c,
        }
    }
}

/// Saturation vapour pressure in hPa (Magnus formula, over water).
fn saturation_pressure_hpa(celsius: f32) -> f32 {
    6.112 * libm::expf(17.62 * celsius / (243.12 + celsius))
}

impl Processor for Scd4xCompensation {
    type Input = Scd4xUpdate;
    type Output = Scd4xUpdate;

    fn process(&mut self, input: Scd4xUpdate, _: &ProcessContext) -> ProcessResult<Scd4xUpdate> {
        if !(0.0..=MAX_OFFSET_C).contains(&self.offset_c) {
            return ProcessResult::Failed(ProcessError {
                code: SensorErrorCode::InvalidData,
                reason: "invalid temperature offset",
            });
        }
        if self.offset_c == 0.0 {
            return ProcessResult::Output(input);
        }
        let corrected = input.temperature.0 - self.offset_c;
        if !TEMPERATURE_RANGE_C.contains(&corrected) {
            return ProcessResult::Dropped(DropReason("compensated temperature out of range"));
        }
        let humidity = input.humidity.0 * saturation_pressure_hpa(input.temperature.0)
            / saturation_pressure_hpa(corrected);
        if !humidity.is_finite() {
            return ProcessResult::Failed(ProcessError {
                code: SensorErrorCode::InvalidData,
                reason: "non-finite compensated humidity",
            });
        }
        if !HUMIDITY_RANGE_PERCENT.contains(&humidity) {
            return ProcessResult::Dropped(DropReason("compensated humidity out of range"));
        }
        ProcessResult::Output(Scd4xUpdate {
            temperature: Celsius(corrected),
            humidity: RelativeHumidity(humidity),
            ..input
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rohi_sensors::{Ppm, SensorKind};
    use rohi_time::MonotonicTimestamp;

    fn context() -> ProcessContext {
        ProcessContext {
            sensor: SensorKind::Scd4x,
            sequence: 0,
            timestamp: MonotonicTimestamp::from_millis(0),
        }
    }

    fn update(co2: f32, temperature: f32, humidity: f32) -> Scd4xUpdate {
        Scd4xUpdate {
            co2: Ppm(co2),
            temperature: Celsius(temperature),
            humidity: RelativeHumidity(humidity),
            timestamp: MonotonicTimestamp::from_millis(9),
        }
    }

    #[test]
    fn the_default_pipeline_passes_values_through() {
        let mut pipeline = scd4x_pipeline(Scd4xPipelineConfig::DEFAULT);
        let raw = update(612.0, 24.3, 41.7);
        assert_eq!(
            pipeline.process(raw, &context()),
            ProcessResult::Output(raw)
        );
    }

    #[test]
    fn the_offset_lowers_the_temperature_and_raises_the_humidity() {
        let mut pipeline = scd4x_pipeline(Scd4xPipelineConfig {
            temperature_offset_c: 2.0,
        });
        let ProcessResult::Output(out) = pipeline.process(update(600.0, 25.0, 40.0), &context())
        else {
            panic!("expected an output");
        };
        assert_eq!(out.co2, Ppm(600.0));
        assert_eq!(out.timestamp, MonotonicTimestamp::from_millis(9));
        assert!((out.temperature.0 - 23.0).abs() < 1e-4);
        // 40 % at 25 °C is about 45.3 % at 23 °C.
        assert!((out.humidity.0 - 44.9).abs() < 0.5, "{}", out.humidity.0);
    }

    #[test]
    fn compensation_drops_out_of_range_results() {
        let mut pipeline = scd4x_pipeline(Scd4xPipelineConfig {
            temperature_offset_c: 10.0,
        });
        assert_eq!(
            pipeline.process(update(600.0, 30.0, 95.0), &context()),
            ProcessResult::Dropped(DropReason("compensated humidity out of range"))
        );
        assert_eq!(
            pipeline.process(update(600.0, -5.0, 40.0), &context()),
            ProcessResult::Dropped(DropReason("compensated temperature out of range"))
        );
    }

    #[test]
    fn invalid_offsets_fail_processing() {
        for offset in [f32::NAN, f32::INFINITY, -1.0, f32::MAX] {
            let mut pipeline = scd4x_pipeline(Scd4xPipelineConfig {
                temperature_offset_c: offset,
            });
            assert_eq!(
                pipeline.process(update(600.0, 25.0, 40.0), &context()),
                ProcessResult::Failed(ProcessError {
                    code: SensorErrorCode::InvalidData,
                    reason: "invalid temperature offset",
                })
            );
        }
    }

    #[test]
    fn non_finite_values_fail() {
        let mut validation = Scd4xValidation;
        for raw in [
            update(f32::NAN, 20.0, 40.0),
            update(500.0, f32::INFINITY, 40.0),
            update(500.0, 20.0, f32::NAN),
        ] {
            assert_eq!(
                validation.process(raw, &context()),
                ProcessResult::Failed(ProcessError {
                    code: SensorErrorCode::InvalidData,
                    reason: "non-finite value",
                })
            );
        }
    }

    #[test]
    fn values_outside_the_physical_range_are_dropped() {
        let mut validation = Scd4xValidation;
        for raw in [
            update(-1.0, 20.0, 40.0),
            update(0.0, 20.0, 40.0),
            update(40_001.0, 20.0, 40.0),
            update(500.0, 70.0, 40.0),
            update(500.0, -20.0, 40.0),
            update(500.0, 20.0, 101.0),
            update(500.0, 20.0, -1.0),
        ] {
            assert_eq!(
                validation.process(raw, &context()),
                ProcessResult::Dropped(DropReason("value out of range"))
            );
        }
        let at_limit = update(40_000.0, 20.0, 40.0);
        assert_eq!(
            validation.process(at_limit, &context()),
            ProcessResult::Output(at_limit)
        );
    }

    #[test]
    fn a_dropped_value_does_not_reach_the_compensation() {
        let mut pipeline = scd4x_pipeline(Scd4xPipelineConfig {
            temperature_offset_c: 2.0,
        });
        assert!(matches!(
            pipeline.process(update(500.0, 80.0, 40.0), &context()),
            ProcessResult::Dropped(_)
        ));
    }
}
