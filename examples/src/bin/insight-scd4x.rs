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
#![no_main]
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

//! Altruist Insight SCD41 bring-up using the portable SCD4x driver.

use altruist_urban::esp::sensors::{SharedI2cBus, i2c_handle};
use embassy_sync::mutex::Mutex;
use esp_backtrace as _;
use esp_hal::clock::CpuClock;
use esp_hal::timer::timg::TimerGroup;
use esp_rtos::embassy::Executor;
use rohi_examples::{print_events_task, scd4x_task};
use rohi_sdk::esp::hal::board::altruist_insight::{AltruistInsight, Hardware};
use static_cell::StaticCell;

esp_bootloader_esp_idf::esp_app_desc!();

#[esp_hal::main]
fn main() -> ! {
    esp_println::logger::init_logger(log::LevelFilter::Debug);
    let peripherals = esp_hal::init(esp_hal::Config::default().with_cpu_clock(CpuClock::max()));
    let (hardware, runtime) = Hardware::split(peripherals);
    esp_alloc::heap_allocator!(size: 16 * 1024);
    esp_rtos::start(TimerGroup::new(runtime.timg0).timer0, runtime.sw_interrupt);

    let board = match AltruistInsight::new(hardware) {
        Ok(board) => board,
        Err(error) => {
            log::error!(target: "board", "Initialization failed (err={:?})", error);
            loop {
                core::hint::spin_loop();
            }
        }
    };

    static I2C_BUS: StaticCell<SharedI2cBus> = StaticCell::new();
    let bus = I2C_BUS.init(Mutex::new(board.i2c));
    static EXECUTOR: StaticCell<Executor> = StaticCell::new();
    EXECUTOR.init(Executor::new()).run(|spawner| {
        altruist_urban::tasks::spawn(spawner, "print_events_task", print_events_task());
        altruist_urban::tasks::spawn(spawner, "scd4x_task", scd4x_task(i2c_handle(bus)));
    })
}
