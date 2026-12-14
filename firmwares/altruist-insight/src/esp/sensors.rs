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

//! One task per sensor. The BME680 and SCD41 share one I2C bus, so a long
//! operation of one sensor never blocks the other sensor task.

use embassy_embedded_hal::shared_bus::asynch::i2c::I2cDevice;
use embassy_executor::Spawner;
use embassy_sync::mutex::Mutex;
use embassy_time::Delay;
use esp_hal::Async;
use esp_hal::i2c::master::I2c;
use log::info;
use rohi_sdk::esp::hal::board::altruist_insight::AltruistInsight;
use rohi_sdk::hal::pipeline::IdentityPipeline;
use rohi_sdk::hal::pipeline::scd4x::{Scd4xPipelineConfig, scd4x_pipeline};
use rohi_sdk::hal::runtime::{Runner, RunnerConfig, TimeoutI2c};
use rohi_sdk::hal::sensors::{bme680, scd4x};
use rohi_sdk::sensors::SensorKind;
use rohi_sdk::sensors::runtime::{EVENT_QUEUE_CAPACITY, Reporter};
use rohi_sdk::time::EmbassyClock;
use static_cell::StaticCell;

use crate::tasks::{RawMutex, reporter};

/// Upper bound of a single I2C transaction.
const I2C_TRANSACTION_TIMEOUT_MS: u32 = 200;

/// Async mutex around the I2C bus.
pub type SharedI2cBus = Mutex<RawMutex, I2c<'static, Async>>;

/// I2C bus handle of one sensor: shared bus with bounded transactions.
pub type I2cHandle = TimeoutI2c<I2cDevice<'static, RawMutex, I2c<'static, Async>>, Delay>;

/// Create a handle to the shared I2C bus.
pub fn i2c_handle(bus: &'static SharedI2cBus) -> I2cHandle {
    TimeoutI2c::new(I2cDevice::new(bus), Delay, I2C_TRANSACTION_TIMEOUT_MS)
}

static I2C_BUS: StaticCell<SharedI2cBus> = StaticCell::new();

/// Starts the sensor tasks of the Altruist Insight `board`: the I2C sensors share
/// one bus, every sensor has its own task, so a failing or slow sensor never
/// delays the other one.
pub fn start(spawner: Spawner, board: AltruistInsight) {
    let i2c_bus = I2C_BUS.init(Mutex::new(board.i2c));
    let scd4x = scd4x_task(i2c_handle(i2c_bus));
    if scd4x.is_err() {
        crate::tasks::sensor_unavailable(SensorKind::Scd4x);
    }
    crate::tasks::spawn(spawner, "scd4x_task", scd4x);
    let bme680 = bme680_task(i2c_handle(i2c_bus));
    if bme680.is_err() {
        crate::tasks::sensor_unavailable(SensorKind::Bme680);
    }
    crate::tasks::spawn(spawner, "bme680_task", bme680);
    info!(target: "sensors", "Sensor tasks initialized");
}

fn esp_reporter(
    kind: SensorKind,
) -> Reporter<'static, RawMutex, EmbassyClock, EVENT_QUEUE_CAPACITY> {
    reporter(kind, EmbassyClock)
}

/// SCD41.
#[embassy_executor::task]
pub async fn scd4x_task(i2c: I2cHandle) {
    let driver = scd4x::Scd4x::new(i2c, Delay);
    let mut runner = Runner::new(
        driver,
        scd4x_pipeline(Scd4xPipelineConfig::DEFAULT),
        esp_reporter(SensorKind::Scd4x),
        Delay,
        RunnerConfig::DEFAULT,
    );
    runner.run().await
}

/// BME680.
#[embassy_executor::task]
pub async fn bme680_task(i2c: I2cHandle) {
    let driver = bme680::Bme680::new(i2c, Delay, bme680::ADDRESS_PRIMARY);
    let mut runner = Runner::new(
        driver,
        IdentityPipeline::new(),
        esp_reporter(SensorKind::Bme680),
        Delay,
        RunnerConfig::DEFAULT,
    );
    runner.run().await
}
