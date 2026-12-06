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

use embassy_executor::{SpawnError, SpawnToken, Spawner};
use embassy_futures::select::{Either, select};
use embassy_sync::signal::Signal;
use embassy_time::{Duration, Timer};
use rohi_sdk::sensors::MeasurementStore;
use rohi_sdk::sensors::SensorKind;
use rohi_sdk::sensors::runtime::{
    EVENT_QUEUE_CAPACITY, EventBus, MeasurementHandle, MeasurementService, Reporter,
};
use rohi_sdk::time::{Clock, EmbassyClock};

use crate::RawMutex;

static EVENTS: EventBus<RawMutex, EVENT_QUEUE_CAPACITY> = EventBus::new();
static SNAPSHOTS: MeasurementService<RawMutex> = MeasurementService::new();
static REBOOT: Signal<RawMutex, ()> = Signal::new();

/// Returns a sensor reporter for the bounded sensor event queue.
pub fn reporter(
    sensor: SensorKind,
) -> Reporter<'static, RawMutex, EmbassyClock, EVENT_QUEUE_CAPACITY> {
    Reporter::new(sensor, &EVENTS, EmbassyClock)
}

/// Returns the snapshot handle; the mutable measurement store is never shared.
pub fn measurements() -> MeasurementHandle<'static, RawMutex> {
    SNAPSHOTS.handle()
}

/// Owns the measurement store and serves snapshots stamped when requested.
pub async fn store() -> ! {
    let mut store = MeasurementStore::with_inventory(crate::config::SENSOR_INVENTORY);
    loop {
        match select(EVENTS.receive(), SNAPSHOTS.accept()).await {
            Either::First(event) => store.apply(event),
            Either::Second(request) => request.respond(store.snapshot(EmbassyClock.now())),
        }
    }
}

/// Starts a task without panicking on exhausted task-pool capacity.
pub fn spawn<S>(spawner: Spawner, name: &str, task: Result<SpawnToken<S>, SpawnError>) -> bool {
    match task {
        Ok(token) => {
            spawner.spawn(token);
            true
        }
        Err(error) => {
            log::error!(target: "runtime", "Task not started (name={name} err={error:?})");
            false
        }
    }
}

/// Reports an unavailable sensor runtime through the existing event queue.
pub fn sensor_unavailable(sensor: SensorKind) {
    let mut reporter = reporter(sensor);
    reporter.error(rohi_sdk::sensors::SensorErrorCode::Unknown);
    reporter.set_state(rohi_sdk::sensors::SensorState::Error);
}

/// Requests a reboot without delaying the control response.
pub fn request_reboot() {
    REBOOT.signal(());
}

/// Waits for a reboot request and a response-delivery grace period.
pub async fn reboot_due() {
    REBOOT.wait().await;
    Timer::after(Duration::from_millis(1500)).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use embassy_futures::block_on;
    use rohi_sdk::sensors::{SensorErrorCode, SensorState};

    #[test]
    fn startup_failure_reaches_the_single_measurement_owner() {
        block_on(select(
            async {
                let initial = measurements().snapshot().await.unwrap();
                assert_eq!(initial.sensor_statuses.inventory(), 0b1000_0010);
                assert_eq!(initial.sensor_statuses.expected().count(), 2);
                for status in initial.sensor_statuses.expected() {
                    assert_eq!(status.state, SensorState::NotDetected);
                }
                assert_eq!(initial.measurements, rohi_sdk::sensors::Measurements::new());
                let mut reporter = reporter(SensorKind::Scd4x);
                reporter.set_state(SensorState::Initializing);
                let snapshot = measurements().snapshot().await.unwrap();
                assert_eq!(
                    snapshot.sensor_statuses.get(SensorKind::Scd4x).state,
                    SensorState::Initializing
                );
                sensor_unavailable(SensorKind::Scd4x);
                let snapshot = measurements().snapshot().await.unwrap();
                let status = snapshot.sensor_statuses.get(SensorKind::Scd4x);
                assert_eq!(status.state, SensorState::Error);
                assert_eq!(status.last_error, Some(SensorErrorCode::Unknown));
                assert_eq!(status.error_count, 1);
                reporter.set_state(SensorState::Ready);
                sensor_unavailable(SensorKind::Bme680);
                let snapshot = measurements().snapshot().await.unwrap();
                assert_eq!(
                    snapshot.sensor_statuses.get(SensorKind::Scd4x).state,
                    SensorState::Ready
                );
                let bme = snapshot.sensor_statuses.get(SensorKind::Bme680);
                assert_eq!(bme.state, SensorState::Error);
                assert_eq!(bme.error_count, 1);
            },
            store(),
        ));
    }
}
