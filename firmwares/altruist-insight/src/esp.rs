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

//! ESP32-C6 backends: BLE only, configuration flash, serial and sensors.

use embassy_embedded_hal::shared_bus::asynch::i2c::I2cDevice;
use embassy_executor::Spawner;
use embassy_sync::mutex::Mutex;
use embassy_time::Delay;
use esp_hal::Async;
use esp_hal::i2c::master::I2c;
use log::{Log, Metadata, Record};
use rohi_sdk::ble::ControlBle;
use rohi_sdk::control::{ControlHub, Controller, OpenPolicy};
use rohi_sdk::esp::config::EspConfigStorage;
use rohi_sdk::esp::config::esp::{esp_storage::FlashStorage, partition_region};
use rohi_sdk::esp::hal::board::altruist_insight::AltruistInsight;
use rohi_sdk::esp::net::{BleResources, BleRunner, EspBle, EspWireless};
use rohi_sdk::hal::runtime::{Runner, RunnerConfig, TimeoutI2c};
use rohi_sdk::hal::sensors::{bme680, scd4x};
use rohi_sdk::sensors::SensorKind;
use static_cell::StaticCell;

use crate::config::Configuration;
use crate::control::{InsightDevice, Platform, Services};
use crate::{BLE_CONFIG, RawMutex, logging, runtime};

type Storage = EspConfigStorage<FlashStorage<'static>>;
type SharedI2c = Mutex<RawMutex, I2c<'static, Async>>;
type SensorI2c = TimeoutI2c<I2cDevice<'static, RawMutex, I2c<'static, Async>>, Delay>;
type Transport = EspBle<4, 4>;
type RadioRunner = BleRunner<4, 4, 1, 2, 24, 4>;
type RadioResources = BleResources<4, 4, 1, 2, 24, 4>;

static I2C_BUS: StaticCell<SharedI2c> = StaticCell::new();
static CONFIG: StaticCell<Configuration<Storage>> = StaticCell::new();
static SERVICES: StaticCell<Services<Storage>> = StaticCell::new();
static BLE: StaticCell<RadioResources> = StaticCell::new();
static HUB: ControlHub<'static, 1> = ControlHub::new();

/// Wireless allocator capacity, conservative until measured on an Insight.
///
/// Only BLE is initialized; the Wi-Fi and IP startup methods are never called.
pub const WIRELESS_HEAP_SIZE: usize = 112 * 1024;

/// Opens the independent configuration partition and publishes its settings.
///
/// Missing, incompatible or corrupted storage leaves defaults active. BLE and
/// sensing are not disabled by a storage failure.
pub fn configuration(
    flash: esp_hal::peripherals::FLASH<'static>,
) -> &'static Configuration<Storage> {
    let mut flash = FlashStorage::new(flash);
    let storage = match partition_region(&mut flash) {
        Ok(region) => EspConfigStorage::new(flash, region).ok(),
        Err(error) => {
            log::error!(target: "config", "Partition unavailable (err={error:?})");
            None
        }
    };
    CONFIG.init(Configuration::open(storage, logging::apply))
}

/// Starts the store and reboot tasks before any sensor can publish an event.
pub fn start_runtime(spawner: Spawner) {
    runtime::spawn(spawner, "store", store_task());
    runtime::spawn(spawner, "reboot", reboot_task());
    runtime::spawn(spawner, "logging", logging_task());
}

/// Starts SCD41 and BME680 on the HAL's shared asynchronous I2C bus.
///
/// Each transaction is bounded to 200 ms; the existing sensor runner handles
/// detection failures and retries without stopping BLE or the store.
pub fn start_sensors(spawner: Spawner, board: AltruistInsight) {
    let bus = I2C_BUS.init(Mutex::new(board.i2c));
    let scd_i2c = TimeoutI2c::new(I2cDevice::new(bus), Delay, 200);
    if !runtime::spawn(spawner, "scd4x", sensor_task(scd_i2c)) {
        runtime::sensor_unavailable(SensorKind::Scd4x);
    }
    let bme_i2c = TimeoutI2c::new(I2cDevice::new(bus), Delay, 200);
    if !runtime::spawn(spawner, "bme680", bme680_task(bme_i2c)) {
        runtime::sensor_unavailable(SensorKind::Bme680);
    }
}

/// Starts open BLE control without starting a Wi-Fi driver or IP stack.
pub fn start_control(
    spawner: Spawner,
    wireless: &mut EspWireless,
    config: &'static Configuration<Storage>,
) {
    match wireless.ble(BLE_CONFIG, BLE.init(Default::default())) {
        Ok((transport, runner)) => {
            let device = crate::control::device(
                &SERVICES,
                Platform {
                    config,
                    reboot: runtime::request_reboot,
                    boot_report: || Some(rohi_sdk::esp::crash::report()),
                },
            );
            runtime::spawn(spawner, "ble", radio_task(runner));
            runtime::spawn(spawner, "control", control_task(device));
            runtime::spawn(spawner, "ble_control", ble_task(transport));
            log::info!(target: "ble", "Control started");
        }
        Err(error) => {
            log::error!(target: "ble", "Control unavailable (err={error})");
        }
    }
}

struct SerialAndRam;

impl Log for SerialAndRam {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        metadata.level() <= log::LevelFilter::Info || logging::LOGGING.sink().enabled(metadata)
    }

    fn log(&self, record: &Record<'_>) {
        if record.level() <= log::LevelFilter::Info {
            esp_println::println!("{} [{}] {}", record.level(), record.target(), record.args());
        }
        logging::LOGGING.sink().log(record);
    }

    fn flush(&self) {}
}

/// Installs serial/RAM logging and prints retained panic diagnostics at boot.
///
/// Call once, before the scheduler starts. Retained panic records are not
/// acknowledged: a RAM log is not durable crash storage.
pub fn init_logger(reset: rohi_sdk::crash::Reset) {
    // SAFETY: the boot entry point calls this once, before starting interrupts
    // or other tasks that could access the global logger.
    unsafe {
        let _ = log::set_logger_racy(&SerialAndRam);
        log::set_max_level_racy(log::LevelFilter::Debug);
    }
    if reset.is_fault() {
        log::warn!(target: "system", "Reset (reason={})", reset.name());
    } else {
        log::info!(target: "system", "Reset (reason={})", reset.name());
    }
    if let Some(stored) = rohi_sdk::esp::crash::pending() {
        let mut index = 0;
        while let Some(line) = stored.crash.line(index) {
            log::error!(target: "panic", "{line}");
            index += 1;
        }
    }
}

#[embassy_executor::task]
async fn store_task() {
    runtime::store().await
}

#[embassy_executor::task]
async fn reboot_task() {
    runtime::reboot_due().await;
    esp_hal::system::software_reset();
}

#[embassy_executor::task]
async fn logging_task() {
    logging::LOGGING.run(Delay).await
}

#[embassy_executor::task]
async fn sensor_task(i2c: SensorI2c) {
    let driver = scd4x::Scd4x::new(i2c, Delay);
    Runner::new(
        driver,
        runtime::reporter(SensorKind::Scd4x),
        Delay,
        RunnerConfig::DEFAULT,
    )
    .run()
    .await
}

#[embassy_executor::task]
async fn bme680_task(i2c: SensorI2c) {
    let driver = bme680::Bme680::new(i2c, Delay, bme680::ADDRESS_PRIMARY);
    Runner::new(
        driver,
        runtime::reporter(SensorKind::Bme680),
        Delay,
        RunnerConfig::DEFAULT,
    )
    .run()
    .await
}

#[embassy_executor::task]
async fn radio_task(runner: RadioRunner) {
    runner.run().await
}

#[embassy_executor::task]
async fn ble_task(transport: Transport) {
    ControlBle::new(transport, &HUB).run().await
}

#[embassy_executor::task]
async fn control_task(device: InsightDevice<Storage>) {
    HUB.serve(&Controller::new(device, OpenPolicy)).await
}
