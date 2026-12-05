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
use embassy_time::Delay;
use rohi_sdk::config::ConfigStorage;
use rohi_sdk::control::{Device, DeviceInfo};
use rohi_sdk::crash::Report;
use rohi_sdk::identity::IdentityService;
use rohi_sdk::net::{BleProbe, HeapStats, WirelessProbe, WirelessService};
use rohi_sdk::sensors::SensorsService;
use rohi_sdk::service::{FactoryReset, Startup, Statuses};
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

type Wireless<B> = Startup<WirelessService<'static, RawMutex, Delay, EmbassyClock, HeapProbe, B>>;

/// Reports wireless heap statistics with the `esp32c6` feature; otherwise unavailable.
pub struct HeapProbe;

impl WirelessProbe for HeapProbe {
    fn heap(&self) -> Option<HeapStats> {
        #[cfg(feature = "esp32c6")]
        {
            Some(rohi_sdk::esp::net::wireless_heap().stats())
        }
        #[cfg(not(feature = "esp32c6"))]
        {
            None
        }
    }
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
pub struct Services<S: ConfigStorage + 'static, B: BleProbe + 'static> {
    sensors: SensorsService<'static, RawMutex>,
    scd41: crate::sensor::Scd41Service<'static>,
    bme680: crate::sensor::Bme680Service<'static>,
    logging: logging::Service,
    identity: IdentityService<&'static Configuration<S>>,
    wireless: Wireless<B>,
    time: Startup<crate::time::TimeStatus>,
    system: SystemService<Platform<S>>,
}

/// The status services; constructing `Statuses` checks schema capacity.
pub type StatusServices<S, B> = (
    &'static SensorsService<'static, RawMutex>,
    &'static crate::sensor::Scd41Service<'static>,
    &'static crate::sensor::Bme680Service<'static>,
    &'static logging::Service,
    &'static IdentityService<&'static Configuration<S>>,
    &'static Wireless<B>,
    &'static Startup<crate::time::TimeStatus>,
    &'static SystemService<Platform<S>>,
);
/// Read-only sensor actions plus wireless, identity, logging and system actions.
pub type Actions<S, B> = (
    &'static SensorsService<'static, RawMutex>,
    &'static logging::Service,
    &'static IdentityService<&'static Configuration<S>>,
    &'static Wireless<B>,
    &'static SystemService<Platform<S>>,
);
/// The portable control backend.
pub type InsightDevice<S, B> =
    Device<Registry<S>, Statuses<RawMutex, StatusServices<S, B>>, Actions<S, B>>;

/// Composes the standard services over runtime handles.
///
/// `slot` is initialized once per boot. Sensing and all control
/// services are usable without an identity, IP address or synchronized time.
pub fn device<S: ConfigStorage + 'static, B: BleProbe + 'static>(
    slot: &'static StaticCell<Services<S, B>>,
    platform: Platform<S>,
    ble: B,
    network_failed: bool,
    time_failed: bool,
) -> InsightDevice<S, B>
where
    S::Error: Debug,
{
    let owner = platform.config;
    let services: &'static Services<S, B> = slot.init(Services {
        sensors: SensorsService(runtime::measurements()),
        scd41: crate::sensor::Scd41Service(runtime::measurements()),
        bme680: crate::sensor::Bme680Service(runtime::measurements()),
        logging: logging::LOGGING.service(),
        identity: IdentityService(owner),
        wireless: Startup::new(
            WirelessService::new(owner.wifi().handle(), Delay, EmbassyClock, HeapProbe, ble),
            network_failed,
        ),
        time: Startup::new(crate::time::TimeStatus, time_failed),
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
            &services.identity,
            &services.wireless,
            &services.time,
            &services.system,
        )),
        (
            &services.sensors,
            &services.logging,
            &services.identity,
            &services.wireless,
            &services.system,
        ),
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
    use rohi_sdk::service::{
        ActionRegistry, ConfigRegistry, ServiceHealth, Status, StatusRegistry, service_id,
    };
    use std::boxed::Box;

    static REBOOTS: AtomicU32 = AtomicU32::new(0);

    struct Ble;
    impl BleProbe for Ble {
        fn state(&self) -> rohi_sdk::net::BleState {
            rohi_sdk::net::BleState::Advertising
        }
    }

    #[test]
    fn composition_has_identity_but_sensing_needs_no_provisioning() {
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
            Ble,
            false,
            false,
        );
        assert_eq!(device.device_info().firmware, "altruist-insight");
        assert_eq!(device.config().section_count(), 2);
        let statuses = device.statuses();
        assert_eq!(statuses.service_count(), 8);
        for name in [
            "sensors", "scd41", "bme680", "logging", "identity", "wireless", "time", "system",
        ] {
            assert!(statuses.contains(service_id(name)));
            assert!(statuses.schema(service_id(name)).is_some());
        }
        for name in ["connectivity", "telemetry"] {
            assert!(!statuses.contains(service_id(name)));
        }
        assert_eq!(device.actions().service_count(), 5);
        assert!(device.actions().contains(service_id("sensors")));
        block_on(device.actions().invoke(service_id("system"), 1, &[])).unwrap();
        assert_eq!(REBOOTS.load(Ordering::SeqCst), 1);
        block_on(device.actions().invoke(service_id("system"), 2, &[])).unwrap();
        assert_eq!(REBOOTS.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn failed_network_and_ntp_start_are_reported() {
        let owner = Box::leak(Box::new(Configuration::<MemoryStorage<16384>>::open(
            None,
            |_| {},
        )));
        let services = Box::leak(Box::new(Services {
            sensors: SensorsService(runtime::measurements()),
            scd41: crate::sensor::Scd41Service(runtime::measurements()),
            bme680: crate::sensor::Bme680Service(runtime::measurements()),
            logging: logging::LOGGING.service(),
            identity: IdentityService(&*owner),
            wireless: Startup::new(
                WirelessService::new(owner.wifi().handle(), Delay, EmbassyClock, HeapProbe, Ble),
                true,
            ),
            time: Startup::new(crate::time::TimeStatus, true),
            system: SystemService(Platform {
                config: owner,
                reboot: || {},
                boot_report: || None,
            }),
        }));
        assert_eq!(
            block_on(services.wireless.summary()).health,
            ServiceHealth::Error
        );
        assert_eq!(
            block_on(services.time.summary()).health,
            ServiceHealth::Error
        );
    }

    #[test]
    fn access_policy_preserves_transport_secret_rules() {
        use rohi_sdk::control::{
            AccessPolicy, AuthorizationPolicy, ControlAccess, LinkSecurity, Transport,
        };
        let access = ControlAccess::new(|_| false);
        let policy = AccessPolicy::new(&access);
        assert!(policy.protects_secrets(&LinkSecurity::new(Transport::Ble)));
        assert!(!policy.protects_secrets(&LinkSecurity::new(Transport::Ws)));
        assert!(policy.protects_secrets(&LinkSecurity {
            encrypted: true,
            authenticated: true,
            ..LinkSecurity::new(Transport::Ws)
        }));
    }
}
