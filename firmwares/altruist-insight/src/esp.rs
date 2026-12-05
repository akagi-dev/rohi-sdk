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

//! ESP32-C6 backends for BLE, Wi-Fi, NTP, configuration flash, serial and sensors.

use embassy_embedded_hal::shared_bus::asynch::i2c::I2cDevice;
use embassy_executor::Spawner;
use embassy_sync::mutex::Mutex;
use embassy_time::Delay;
use esp_hal::Async;
use esp_hal::i2c::master::I2c;
use log::{Log, Metadata, Record};
use rohi_sdk::ble::ControlBle;
use rohi_sdk::control::{AccessPolicy, ControlAccess, ControlHub, Controller};
use rohi_sdk::esp::config::EspConfigStorage;
use rohi_sdk::esp::config::esp::{esp_storage::FlashStorage, partition_region};
use rohi_sdk::esp::hal::board::altruist_insight::AltruistInsight;
use rohi_sdk::esp::net::{
    BleResources, BleRunner, EspBle, EspBleStatus, EspWifi, EspWireless, NetRunner,
};
use rohi_sdk::hal::pipeline::IdentityPipeline;
use rohi_sdk::hal::pipeline::scd4x::{Scd4xPipelineConfig, scd4x_pipeline};
use rohi_sdk::hal::runtime::{Runner, RunnerConfig, TimeoutI2c};
use rohi_sdk::hal::sensors::{bme680, scd4x};
use rohi_sdk::net::{ManagerConfig, NetworkHandle, WifiManager};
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
type BleStatus = EspBleStatus<4, 4>;
type NetResources = rohi_sdk::esp::net::NetResources<
    { 2 + 1 + rohi_sdk::esp::net::STACK_INTERNAL_SOCKETS },
    2,
    1024,
    1024,
    1,
    128,
>;
type Ip = rohi_sdk::esp::net::EspIp<2, 1024, 1024, 1, 128>;

static I2C_BUS: StaticCell<SharedI2c> = StaticCell::new();
static CONFIG: StaticCell<Configuration<Storage>> = StaticCell::new();
static SERVICES: StaticCell<Services<Storage, BleStatus>> = StaticCell::new();
static BLE: StaticCell<RadioResources> = StaticCell::new();
static NET: StaticCell<NetResources> = StaticCell::new();
static IP: StaticCell<Ip> = StaticCell::new();
static HUB: ControlHub<'static, 1> = ControlHub::new();
static ACCESS: ControlAccess = ControlAccess::new(|_| false);

/// Wireless allocator capacity, conservative until measured on an Insight.
///
/// Shared by BLE and Wi-Fi; coexistence and high-water marks are unverified.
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

/// Initializes BLE before Wi-Fi can consume the shared radio heap.
pub fn init_ble(
    wireless: &mut EspWireless,
    config: &'static Configuration<Storage>,
) -> Option<(Transport, RadioRunner)> {
    match wireless.ble(
        BLE_CONFIG.with_settings(config.ble()),
        BLE.init(Default::default()),
    ) {
        Ok(parts) => Some(parts),
        Err(error) => {
            log::error!(target: "ble", "Control unavailable (err={error})");
            None
        }
    }
}

/// Starts open BLE control over the initialized peripheral.
pub fn start_control(
    spawner: Spawner,
    ble: Option<(Transport, RadioRunner)>,
    config: &'static Configuration<Storage>,
    network_failed: bool,
    time_failed: bool,
) {
    if let Some((transport, runner)) = ble {
        let device = crate::control::device(
            &SERVICES,
            Platform {
                config,
                reboot: runtime::request_reboot,
                boot_report: || Some(rohi_sdk::esp::crash::report()),
            },
            transport.status(),
            network_failed,
            time_failed,
        );
        let radio_started = runtime::spawn(spawner, "ble", radio_task(runner));
        let control_started = runtime::spawn(spawner, "control", control_task(device));
        let link_started = runtime::spawn(spawner, "ble_control", ble_task(transport));
        if radio_started && control_started && link_started {
            log::info!(target: "ble", "Control started");
        }
    }
}

/// Starts Wi-Fi, the IP runner and background NTP without blocking sensing.
pub fn start_network(
    spawner: Spawner,
    wireless: &mut EspWireless,
    config: &'static Configuration<Storage>,
) -> (bool, bool) {
    match wireless.wifi(NET.init(NetResources::new())) {
        Ok((backend, runner, ip)) => {
            let network = NetworkHandle::new(IP.init(ip));
            let net_started = runtime::spawn(spawner, "net", net_task(runner));
            let wifi_started = runtime::spawn(spawner, "wifi", wifi_task(backend, config));
            if net_started && wifi_started {
                let time_started = runtime::spawn(spawner, "ntp", ntp_task(network));
                (true, time_started)
            } else {
                (false, false)
            }
        }
        Err(error) => {
            log::error!(target: "wifi", "Network unavailable (err={error})");
            (false, false)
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
        scd4x_pipeline(Scd4xPipelineConfig::DEFAULT),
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
        IdentityPipeline::new(),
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
async fn control_task(device: InsightDevice<Storage, BleStatus>) {
    HUB.serve(&Controller::new(device, AccessPolicy::new(&ACCESS)))
        .await
}

#[embassy_executor::task]
async fn net_task(runner: NetRunner) {
    runner.run().await
}

#[embassy_executor::task]
async fn wifi_task(backend: EspWifi, config: &'static Configuration<Storage>) {
    WifiManager::new(backend, Delay, config.wifi(), ManagerConfig::DEFAULT)
        .run()
        .await
}

#[embassy_executor::task]
async fn ntp_task(network: NetworkHandle<'static, Ip>) {
    crate::time::run(network).await
}
