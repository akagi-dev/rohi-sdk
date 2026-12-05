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
//! Typed measurement pipeline between a [`SensorDriver`](crate::runtime::SensorDriver)
//! and the [`Reporter`](rohi_sensors::runtime::Reporter).
//!
//! ```text
//! SensorDriver::sample() -> Sample -> MeasurementPipeline -> Output -> Reporter
//! ```
//!
//! Every sample of every sensor passes through a pipeline: a
//! [`Runner`](crate::runtime::Runner) owns one and publishes only its output.
//! Sensors that need no processing use [`IdentityPipeline`]. Drivers stay
//! hardware-only and algorithms live in [`Processor`]s that can be tested on
//! their own.
//!
//! * **Static composition.** [`Processor::then`] builds a [`Chain`]; it
//!   compiles only if the output type of one processor is the input type of
//!   the next. The order is the order of the calls, there is no heap and no
//!   runtime assembly.
//! * **Configuration at construction.** A processor receives its
//!   configuration, and the state restored by the initialization code, in its
//!   constructor. It owns its state in RAM and has no access to storage, the
//!   reporter or the event bus: a future persistent processor store is
//!   plugged in by the code that constructs the pipeline, never by
//!   [`Processor::process`].
//! * **Outcomes.** [`ProcessResult`] is an output, an intentional
//!   [`DropReason`] or a [`ProcessError`]. The runner never publishes the raw
//!   input when processing does not produce an output.
//!
//! ```
//! use rohi_hal::pipeline::{ProcessContext, ProcessResult, Processor};
//!
//! struct Double;
//! impl Processor for Double {
//!     type Input = u32;
//!     type Output = u32;
//!     fn process(&mut self, input: u32, _: &ProcessContext) -> ProcessResult<u32> {
//!         ProcessResult::Output(input * 2)
//!     }
//! }
//!
//! struct Describe;
//! impl Processor for Describe {
//!     type Input = u32;
//!     type Output = bool;
//!     fn process(&mut self, input: u32, _: &ProcessContext) -> ProcessResult<bool> {
//!         ProcessResult::Output(input > 10)
//!     }
//! }
//!
//! let mut pipeline = Double.then(Describe);
//! # use rohi_sensors::SensorKind;
//! # use rohi_time::MonotonicTimestamp;
//! let ctx = ProcessContext {
//!     sensor: SensorKind::Scd4x,
//!     sequence: 0,
//!     timestamp: MonotonicTimestamp::from_millis(0),
//! };
//! assert_eq!(pipeline.process(6, &ctx), ProcessResult::Output(true));
//! ```
//!
//! Stages whose types do not match are rejected at compile time:
//!
//! ```compile_fail
//! use rohi_hal::pipeline::{IdentityPipeline, Processor};
//! struct NeedsBool;
//! impl Processor for NeedsBool {
//!     type Input = bool;
//!     type Output = bool;
//!     fn process(
//!         &mut self,
//!         input: bool,
//!         _: &rohi_hal::pipeline::ProcessContext,
//!     ) -> rohi_hal::pipeline::ProcessResult<bool> {
//!         rohi_hal::pipeline::ProcessResult::Output(input)
//!     }
//! }
//! let _ = IdentityPipeline::<u32>::new().then(NeedsBool);
//! ```

pub mod scd4x;

use core::marker::PhantomData;

use rohi_sensors::{SensorErrorCode, SensorKind};
use rohi_time::MonotonicTimestamp;

/// Per-measurement metadata handed to every processor.
///
/// It carries values only; it is not a service locator.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessContext {
    /// Sensor whose measurement is processed.
    pub sensor: SensorKind,
    /// Number of measurements the runner has handed to the pipeline before
    /// this one, wrapping.
    pub sequence: u32,
    /// Acquisition time carried by the driver's sample, not processing time.
    pub timestamp: MonotonicTimestamp,
}

/// Why a processor intentionally dropped a measurement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DropReason(pub &'static str);

/// A processor could not process a measurement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessError {
    /// Domain error code published as `SensorEvent::Error`.
    pub code: SensorErrorCode,
    /// What went wrong, for the log.
    pub reason: &'static str,
}

/// Outcome of processing one measurement.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ProcessResult<T> {
    /// The processed measurement.
    Output(T),
    /// Intentionally not published; not a failure.
    Dropped(DropReason),
    /// Processing failed for this measurement.
    Failed(ProcessError),
}

/// Outcome of a whole pipeline.
pub type PipelineResult<T> = ProcessResult<T>;

impl<T> ProcessResult<T> {
    /// Continue with `next` on an output; a drop or a failure passes through.
    pub fn and_then<U>(self, next: impl FnOnce(T) -> ProcessResult<U>) -> ProcessResult<U> {
        match self {
            Self::Output(value) => next(value),
            Self::Dropped(reason) => ProcessResult::Dropped(reason),
            Self::Failed(error) => ProcessResult::Failed(error),
        }
    }
}

/// One processing stage with its own state in RAM.
pub trait Processor {
    /// Type consumed by the stage.
    type Input;
    /// Type produced by the stage.
    type Output;

    /// Process one measurement. Must not block, wait or write to storage.
    fn process(
        &mut self,
        input: Self::Input,
        context: &ProcessContext,
    ) -> ProcessResult<Self::Output>;

    /// Run `next` on the output of this processor.
    ///
    /// Compiles only if `next` takes what this processor produces.
    fn then<N>(self, next: N) -> Chain<Self, N>
    where
        Self: Sized,
        N: Processor<Input = Self::Output>,
    {
        Chain {
            first: self,
            second: next,
        }
    }
}

/// Two processors in sequence, made by [`Processor::then`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Chain<A, B> {
    first: A,
    second: B,
}

impl<A, B> Processor for Chain<A, B>
where
    A: Processor,
    B: Processor<Input = A::Output>,
{
    type Input = A::Input;
    type Output = B::Output;

    fn process(&mut self, input: A::Input, context: &ProcessContext) -> ProcessResult<B::Output> {
        let second = &mut self.second;
        self.first
            .process(input, context)
            .and_then(|mid| second.process(mid, context))
    }
}

/// What a [`Runner`](crate::runtime::Runner) executes between sampling and
/// reporting.
///
/// Every [`Processor`], and so every [`Chain`], is a pipeline.
pub trait MeasurementPipeline {
    /// Raw type, the `Sample` of the driver.
    type Input;
    /// Processed type handed to the reporter.
    type Output;

    /// Process one measurement. Named differently from [`Processor::process`]
    /// so that both traits can be in scope.
    fn run(&mut self, input: Self::Input, context: &ProcessContext)
    -> PipelineResult<Self::Output>;
}

impl<P: Processor> MeasurementPipeline for P {
    type Input = P::Input;
    type Output = P::Output;

    fn run(&mut self, input: P::Input, context: &ProcessContext) -> PipelineResult<P::Output> {
        Processor::process(self, input, context)
    }
}

/// The pipeline of a sensor that needs no processing: the value is passed
/// through unchanged.
#[derive(Debug)]
pub struct IdentityPipeline<T>(PhantomData<fn(T) -> T>);

impl<T> IdentityPipeline<T> {
    /// Create the pipeline.
    pub const fn new() -> Self {
        Self(PhantomData)
    }
}

impl<T> Default for IdentityPipeline<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> Clone for IdentityPipeline<T> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<T> Copy for IdentityPipeline<T> {}

impl<T> Processor for IdentityPipeline<T> {
    type Input = T;
    type Output = T;

    fn process(&mut self, input: T, _: &ProcessContext) -> ProcessResult<T> {
        ProcessResult::Output(input)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::vec::Vec;

    fn context(sequence: u32) -> ProcessContext {
        ProcessContext {
            sensor: SensorKind::Scd4x,
            sequence,
            timestamp: MonotonicTimestamp::from_millis(7),
        }
    }

    /// Appends its name to a trace and maps the value.
    struct Step<'a, I, O> {
        name: &'static str,
        trace: &'a core::cell::RefCell<Vec<(&'static str, u32)>>,
        map: fn(I) -> ProcessResult<O>,
    }

    impl<I, O> Processor for Step<'_, I, O> {
        type Input = I;
        type Output = O;

        fn process(&mut self, input: I, context: &ProcessContext) -> ProcessResult<O> {
            self.trace.borrow_mut().push((self.name, context.sequence));
            (self.map)(input)
        }
    }

    #[test]
    fn identity_preserves_the_input() {
        let mut pipeline = IdentityPipeline::<(u8, f32)>::new();
        assert_eq!(
            pipeline.run((3, 1.5), &context(0)),
            ProcessResult::Output((3, 1.5))
        );
    }

    #[test]
    fn processors_run_in_declared_order_and_feed_each_other() {
        let trace = core::cell::RefCell::new(Vec::new());
        let mut pipeline = Step {
            name: "a",
            trace: &trace,
            map: |v: u32| ProcessResult::Output(v + 1),
        }
        .then(Step {
            name: "b",
            trace: &trace,
            map: |v: u32| ProcessResult::Output(v as f32 * 10.0),
        })
        .then(Step {
            name: "c",
            trace: &trace,
            map: |v: f32| ProcessResult::Output(v > 25.0),
        });

        let ctx = context(4);
        assert_eq!(pipeline.process(2, &ctx), ProcessResult::Output(true));
        assert_eq!(trace.borrow().as_slice(), [("a", 4), ("b", 4), ("c", 4)]);
    }

    #[test]
    fn a_drop_stops_the_chain_and_propagates() {
        let trace = core::cell::RefCell::new(Vec::new());
        let reason = DropReason("out of range");
        let mut pipeline = Step {
            name: "a",
            trace: &trace,
            map: |_: u32| ProcessResult::<u32>::Dropped(DropReason("out of range")),
        }
        .then(Step {
            name: "b",
            trace: &trace,
            map: |v: u32| ProcessResult::Output(v),
        });

        assert_eq!(
            pipeline.process(1, &context(0)),
            ProcessResult::Dropped(reason)
        );
        assert_eq!(trace.borrow().as_slice(), [("a", 0)]);
    }

    #[test]
    fn a_failure_stops_the_chain_and_propagates() {
        let trace = core::cell::RefCell::new(Vec::new());
        let error = ProcessError {
            code: SensorErrorCode::InvalidData,
            reason: "bad value",
        };
        let mut pipeline = Step {
            name: "a",
            trace: &trace,
            map: |v: u32| ProcessResult::Output(v),
        }
        .then(Step {
            name: "b",
            trace: &trace,
            map: |_: u32| {
                ProcessResult::<u32>::Failed(ProcessError {
                    code: SensorErrorCode::InvalidData,
                    reason: "bad value",
                })
            },
        })
        .then(Step {
            name: "c",
            trace: &trace,
            map: |v: u32| ProcessResult::Output(v),
        });

        assert_eq!(
            pipeline.process(1, &context(0)),
            ProcessResult::Failed(error)
        );
        assert_eq!(trace.borrow().as_slice(), [("a", 0), ("b", 0)]);
    }

    #[test]
    fn processors_keep_their_state_between_measurements() {
        struct Sum(u32);
        impl Processor for Sum {
            type Input = u32;
            type Output = u32;
            fn process(&mut self, input: u32, _: &ProcessContext) -> ProcessResult<u32> {
                self.0 += input;
                ProcessResult::Output(self.0)
            }
        }
        let mut pipeline = IdentityPipeline::new().then(Sum(0));
        assert_eq!(pipeline.process(2, &context(0)), ProcessResult::Output(2));
        assert_eq!(pipeline.process(3, &context(1)), ProcessResult::Output(5));
    }
}
