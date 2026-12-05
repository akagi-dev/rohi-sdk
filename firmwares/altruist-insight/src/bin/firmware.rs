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
        clippy::unimplemented
    )
)]
#![deny(clippy::mem_forget)]

use altruist_insight::esp;
use embassy_executor::Spawner;
use esp_hal::clock::CpuClock;
use esp_hal::timer::timg::TimerGroup;
use rohi_sdk::esp::hal::board::altruist_insight::{AltruistInsight, Hardware};
use rohi_sdk::esp::net::{EspWireless, wireless_heap};

esp_bootloader_esp_idf::esp_app_desc!();

#[panic_handler]
fn panic(info: &core::panic::PanicInfo<'_>) -> ! {
    rohi_sdk::esp::crash::on_panic(info)
}

#[esp_rtos::main]
async fn main(spawner: Spawner) -> ! {
    let reset = rohi_sdk::esp::crash::init();
    esp::init_logger(reset);
    let peripherals = esp_hal::init(esp_hal::Config::default().with_cpu_clock(CpuClock::max()));
    altruist_insight::logging::LOGGING.set_session(esp_hal::rng::Rng::new().random());
    let (hardware, runtime) = Hardware::split(peripherals);
    let heap = wireless_heap!(esp::WIRELESS_HEAP_SIZE);
    let mut wireless = EspWireless::new(runtime.wifi, runtime.bt, heap);
    esp_rtos::start(TimerGroup::new(runtime.timg0).timer0, runtime.sw_interrupt);
    let config = esp::configuration(runtime.flash);
    esp::start_runtime(spawner);
    let ble = esp::init_ble(&mut wireless, config);
    let (network_started, time_started) = esp::start_network(spawner, &mut wireless, config);
    esp::start_control(spawner, ble, config, !network_started, !time_started);
    match AltruistInsight::new(hardware) {
        Ok(board) => esp::start_sensors(spawner, board),
        Err(error) => {
            log::error!(target: "board", "Initialization failed, sensors disabled (err={error:?})");
            altruist_insight::runtime::sensor_unavailable(rohi_sdk::sensors::SensorKind::Scd4x);
            altruist_insight::runtime::sensor_unavailable(rohi_sdk::sensors::SensorKind::Bme680);
        }
    }
    core::future::pending().await
}
