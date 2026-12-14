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
//! Host-compiled example of a measurement processor, included in the SDK book
//! (`docs/build/write-a-processor.md`). Keep the anchored regions
//! self-contained: they are shown verbatim.

use rohi_hal::pipeline::scd4x::{Scd4xPipelineConfig, scd4x_pipeline};
use rohi_hal::pipeline::{
    DropReason, MeasurementPipeline, ProcessContext, ProcessError, ProcessResult, Processor,
};
use rohi_sensors::{Celsius, Ppm, RelativeHumidity, Scd4xUpdate, SensorErrorCode, SensorKind};
use rohi_time::MonotonicTimestamp;

// ANCHOR: processor
/// Configuration, fixed when the pipeline is built.
#[derive(Debug, Clone, Copy)]
pub struct Co2OffsetConfig {
    /// Calibration offset added to the CO₂ reading, in ppm.
    pub offset_ppm: f32,
}

/// Adds a constant offset to the CO₂ reading.
pub struct Co2Offset {
    offset_ppm: f32,
}

impl Co2Offset {
    /// A processor owns its state; a bad configuration is refused here, not
    /// on every measurement.
    pub fn new(config: Co2OffsetConfig) -> Option<Self> {
        config.offset_ppm.is_finite().then_some(Self {
            offset_ppm: config.offset_ppm,
        })
    }
}

impl Processor for Co2Offset {
    type Input = Scd4xUpdate;
    type Output = Scd4xUpdate;

    fn process(
        &mut self,
        mut input: Scd4xUpdate,
        _context: &ProcessContext,
    ) -> ProcessResult<Scd4xUpdate> {
        if !input.co2.0.is_finite() {
            return ProcessResult::Failed(ProcessError {
                code: SensorErrorCode::InvalidData,
                reason: "co2 is not finite",
            });
        }
        let corrected = input.co2.0 + self.offset_ppm;
        if corrected <= 0.0 {
            return ProcessResult::Dropped(DropReason("co2 below zero after offset"));
        }
        input.co2 = Ppm(corrected);
        ProcessResult::Output(input)
    }
}
// ANCHOR_END: processor

// ANCHOR: compose
/// Validation and compensation of the SDK, then the offset above.
pub fn co2_pipeline(
    offset: Co2OffsetConfig,
) -> Option<impl MeasurementPipeline<Input = Scd4xUpdate, Output = Scd4xUpdate>> {
    let offset = Co2Offset::new(offset)?;
    Some(scd4x_pipeline(Scd4xPipelineConfig::DEFAULT).then(offset))
}
// ANCHOR_END: compose

fn context() -> ProcessContext {
    ProcessContext {
        sensor: SensorKind::Scd4x,
        sequence: 0,
        timestamp: MonotonicTimestamp::from_millis(0),
    }
}

fn sample(co2: f32) -> Scd4xUpdate {
    Scd4xUpdate {
        co2: Ppm(co2),
        temperature: Celsius(22.0),
        humidity: RelativeHumidity(40.0),
        timestamp: MonotonicTimestamp::from_millis(0),
    }
}

// ANCHOR: test
#[test]
fn the_offset_is_applied_after_validation() {
    let mut pipeline = co2_pipeline(Co2OffsetConfig { offset_ppm: -50.0 }).unwrap();

    let ProcessResult::Output(update) = pipeline.run(sample(600.0), &context()) else {
        panic!("expected an output");
    };
    assert_eq!(update.co2, Ppm(550.0));

    // Dropped by the validation of the SDK, before the offset runs.
    assert!(matches!(
        pipeline.run(sample(-1.0), &context()),
        ProcessResult::Dropped(_)
    ));
    // Dropped by the offset itself.
    assert!(matches!(
        pipeline.run(sample(30.0), &context()),
        ProcessResult::Dropped(_)
    ));
}
// ANCHOR_END: test

#[test]
fn a_non_finite_offset_is_refused_at_construction() {
    assert!(
        Co2Offset::new(Co2OffsetConfig {
            offset_ppm: f32::NAN
        })
        .is_none()
    );
}

#[test]
fn a_non_finite_co2_fails_processing() {
    let mut processor = Co2Offset::new(Co2OffsetConfig { offset_ppm: 0.0 }).unwrap();
    assert!(matches!(
        processor.process(sample(f32::NAN), &context()),
        ProcessResult::Failed(ProcessError {
            code: SensorErrorCode::InvalidData,
            ..
        })
    ));
}
