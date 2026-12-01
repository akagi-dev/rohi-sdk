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

use core::fmt::Debug;
use rohi_sdk::config::ConfigStorage;
use rohi_sdk::control::{Device, DeviceInfo};
use rohi_sdk::crash::Report;
use rohi_sdk::sensors::SensorsService;
use rohi_sdk::service::{FactoryReset, Statuses};
use rohi_sdk::system::{SystemError, SystemPlatform, SystemService};
use rohi_sdk::time::{Clock, EmbassyClock};
use static_cell::StaticCell;

use crate::config::{Configuration, Registry};
use crate::{RawMutex, logging, runtime};

/// Platform hooks for the existing system service.
pub struct Platform<S: ConfigStorage + 'static> {
    /// The owner of the configuration region.
    pub config: &'static Configuration<S>,
    /// Requests a deferred platform reset.
    pub reboot: fn(),
    /// Returns reset and retained panic diagnostics, if available.
    pub boot_report: fn() -> Option<Report>,
}

impl<S: ConfigStorage + 'static> SystemPlatform for Platform<S>
where
    S::Error: Debug,
{
    fn schedule_reboot(&self) -> Result<(), SystemError> {
        (self.reboot)();
        Ok(())
    }

    async fn factory_reset(&self) -> Result<FactoryReset, SystemError> {
        self.config
            .factory_reset()
            .await
            .map_err(|_| SystemError::Unavailable)
    }

    fn boot_report(&self) -> Option<Report> {
        (self.boot_report)()
    }
}

/// One instance of every service, shared by the action and status registries.
pub struct Services<S: ConfigStorage + 'static> {
    sensors: SensorsService<'static, RawMutex>,
    scd41: crate::sensor::Scd41Service<'static>,
    bme680: crate::sensor::Bme680Service<'static>,
    logging: logging::Service,
    system: SystemService<Platform<S>>,
}

/// The status services; constructing `Statuses` checks schema capacity.
pub type StatusServices<S> = (
    &'static SensorsService<'static, RawMutex>,
    &'static crate::sensor::Scd41Service<'static>,
    &'static crate::sensor::Bme680Service<'static>,
    &'static logging::Service,
    &'static SystemService<Platform<S>>,
);
/// Logging diagnostics and the system reboot/factory-reset actions.
pub type Actions<S> = (
    &'static logging::Service,
    &'static SystemService<Platform<S>>,
);
/// The portable control backend, without identity or network services.
pub type InsightDevice<S> = Device<Registry<S>, Statuses<RawMutex, StatusServices<S>>, Actions<S>>;

/// Composes the standard services over runtime handles.
///
/// `slot` is initialized once per boot. Sensing and all control
/// services are usable without an identity, IP address or synchronized time.
pub fn device<S: ConfigStorage + 'static>(
    slot: &'static StaticCell<Services<S>>,
    platform: Platform<S>,
) -> InsightDevice<S>
where
    S::Error: Debug,
{
    let owner = platform.config;
    let services: &'static Services<S> = slot.init(Services {
        sensors: SensorsService(runtime::measurements()),
        scd41: crate::sensor::Scd41Service(runtime::measurements()),
        bme680: crate::sensor::Bme680Service(runtime::measurements()),
        logging: logging::LOGGING.service(),
        system: SystemService(platform),
    });
    Device::new(
        DeviceInfo {
            firmware: "altruist-insight",
            board: "insight-esp32c6",
            build: concat!("insight-esp32c6/", env!("CARGO_PKG_VERSION")),
        },
        uptime_ms,
        Registry::new(owner),
        Statuses::new((
            &services.sensors,
            &services.scd41,
            &services.bme680,
            &services.logging,
            &services.system,
        )),
        (&services.logging, &services.system),
    )
}

fn uptime_ms() -> u64 {
    EmbassyClock.now().millis
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use core::sync::atomic::{AtomicU32, Ordering};
    use embassy_futures::block_on;
    use rohi_sdk::config::MemoryStorage;
    use rohi_sdk::control::ControlBackend;
    use rohi_sdk::service::{ActionRegistry, ConfigRegistry, StatusRegistry, service_id};
    use std::boxed::Box;

    static REBOOTS: AtomicU32 = AtomicU32::new(0);

    #[test]
    fn composition_has_only_local_services_and_needs_no_identity() {
        let owner = Box::leak(Box::new(Configuration::open(
            Some(MemoryStorage::<16384>::new()),
            |_| {},
        )));
        let slot = Box::leak(Box::new(StaticCell::new()));
        let device = device(
            slot,
            Platform {
                config: owner,
                reboot: || {
                    REBOOTS.fetch_add(1, Ordering::SeqCst);
                },
                boot_report: || None,
            },
        );
        assert_eq!(device.device_info().firmware, "altruist-insight");
        assert_eq!(device.config().section_count(), 1);
        let statuses = device.statuses();
        assert_eq!(statuses.service_count(), 5);
        for name in ["sensors", "scd41", "bme680", "logging", "system"] {
            assert!(statuses.contains(service_id(name)));
            assert!(statuses.schema(service_id(name)).is_some());
        }
        for name in ["identity", "wireless", "time", "connectivity", "telemetry"] {
            assert!(!statuses.contains(service_id(name)));
        }
        assert_eq!(device.actions().service_count(), 2);
        block_on(device.actions().invoke(service_id("system"), 1, &[])).unwrap();
        assert_eq!(REBOOTS.load(Ordering::SeqCst), 1);
        block_on(device.actions().invoke(service_id("system"), 2, &[])).unwrap();
        assert_eq!(REBOOTS.load(Ordering::SeqCst), 1);
    }
}
