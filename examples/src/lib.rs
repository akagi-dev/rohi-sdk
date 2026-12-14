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
        clippy::unimplemented,
        reason = "firmware must not panic: handle the error, see AGENTS.md"
    )
)]

//! Shared setup of the hardware examples.
//!
//! The examples start sensor tasks and print the typed [`SensorEvent`]s they publish.

use altruist_urban::esp::sensors::I2cHandle;
use altruist_urban::tasks::EVENTS;
use embassy_executor::Spawner;
use embassy_time::Delay;
use esp_hal::Async;
use esp_hal::clock::CpuClock;
use esp_hal::i2c::master::I2c;
use esp_hal::timer::timg::TimerGroup;
use esp_hal::uart::Uart;
use esp_rtos::embassy::Executor;
use log::{error, info};
use rohi_sdk::esp::hal::I2sMicrophone;
use rohi_sdk::esp::hal::board::altruist_urban::{AltruistUrban, Hardware};
use rohi_sdk::hal::pipeline::scd4x::{Scd4xPipelineConfig, scd4x_pipeline};
use rohi_sdk::hal::runtime::{Runner, RunnerConfig};
use rohi_sdk::hal::sensors::scd4x;
use rohi_sdk::sensors::{SensorEvent, SensorKind};
use rohi_sdk::time::EmbassyClock;
use static_cell::StaticCell;

static EXECUTOR: StaticCell<Executor> = StaticCell::new();

const RTOS_HEAP_SIZE: usize = 16 * 1024;

/// Board peripherals handed to an example.
pub struct Board {
    /// I2C bus of BMx280 and SCD4x.
    pub i2c: I2c<'static, Async>,
    /// UART of the SDS011.
    pub sds011_uart: Uart<'static, Async>,
    /// Noise microphone.
    pub microphone: I2sMicrophone,
}

/// Initialize logging, the Embassy runtime and the board, then run `init` on
/// the executor to spawn the example tasks.
pub fn run(init: impl FnOnce(Spawner, Board)) -> ! {
    esp_println::logger::init_logger(log::LevelFilter::Debug);

    let config = esp_hal::Config::default().with_cpu_clock(CpuClock::max());
    let peripherals = esp_hal::init(config);
    let (hardware, runtime) = Hardware::split(peripherals);

    // `esp-rtos` provides the Embassy time base and needs a small heap for its task stacks.
    esp_alloc::heap_allocator!(size: RTOS_HEAP_SIZE);
    esp_rtos::start(TimerGroup::new(runtime.timg0).timer0, runtime.sw_interrupt);
    info!("Embassy execution engine ready");

    let board = match AltruistUrban::new(hardware) {
        Ok(board) => board,
        Err(error) => {
            // An example without its board has nothing to show: stop, do not panic.
            error!("Board initialization failed: {:?}", error);
            loop {
                core::hint::spin_loop();
            }
        }
    };
    let board = Board {
        i2c: board.i2c,
        sds011_uart: board.sds011_uart,
        microphone: board.microphone,
    };

    EXECUTOR
        .init(Executor::new())
        .run(|spawner| init(spawner, board))
}

/// Runs an SCD4x sensor on the shared I2C bus and publishes its events.
#[embassy_executor::task]
pub async fn scd4x_task(i2c: I2cHandle) {
    let driver = scd4x::Scd4x::new(i2c, Delay);
    Runner::new(
        driver,
        scd4x_pipeline(Scd4xPipelineConfig::DEFAULT),
        altruist_urban::tasks::reporter(SensorKind::Scd4x, EmbassyClock),
        Delay,
        RunnerConfig::DEFAULT,
    )
    .run()
    .await
}

/// Print every sensor event: measurements, state changes and errors.
#[embassy_executor::task]
pub async fn print_events_task() {
    loop {
        match EVENTS.receive().await {
            SensorEvent::Measurements(update) => info!("{:?}", update),
            SensorEvent::StateChanged {
                sensor,
                state,
                timestamp,
            } => info!(
                "[{} ms] {:?} state -> {:?}",
                timestamp.millis, sensor, state
            ),
            SensorEvent::Error {
                sensor,
                stage,
                error,
                timestamp,
            } => error!(
                target: "sensor",
                "Operation failed (sensor={} stage={:?} error={:?} time_ms={})",
                sensor.tag(), stage, error, timestamp.millis
            ),
        }
    }
}
