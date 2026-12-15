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
//! Telemetry delivery of the device: routes, the packet builder and the
//! publisher task.
//!
//! The routes are one private section kept by the configuration owner (see
//! [`crate::config`]); a commit publishes them to [`state`] in the same step.
//! [`InsightPackets`] builds sealed packets: it captures the local sensors and
//! the location once, applies a telemetry profile and lets the Robonomics
//! format encrypt and sign the result with the device identity. The
//! publisher ([`run`]) and the `get_payload` export use it; the publisher only
//! reads snapshots, so whatever the uplink does it can neither delay nor stop
//! the sensors.

use core::fmt;

use embassy_time::Delay;
use log::{info, warn};
use rohi_sdk::connectivity::{
    BuildFailure, ConnectivitySection, ConnectivityService, ConnectivityState, ConnectivityStore,
    PacketExporter, PacketProvider, Publisher, RouteError, Routes, StoreError,
};
use rohi_sdk::connectivity_http::HttpPolicy;
use rohi_sdk::connectivity_http::HttpTransport;
use rohi_sdk::net::{IpBackend, NetworkHandle};
use rohi_sdk::sensors::runtime::MeasurementHandle;
use rohi_sdk::telemetry::adapters::{LocationTelemetrySource, SensorsTelemetrySource};
use rohi_sdk::telemetry::{
    PacketFormat, ProfileStamp, SealError, TelemetrySnapshot, capture_accepting, prepare,
};
use rohi_sdk::telemetry_robonomics::encoder::insight::{SUPPORTED_MEASUREMENTS, supported};
use rohi_sdk::telemetry_robonomics::wire::limits::INSIGHT_MAX_ENVELOPE_LEN;
use rohi_sdk::telemetry_robonomics::{Entropy, EntropyError, InsightPayload, RobonomicsFormat};
use rohi_sdk::time::{Clock, EmbassyClock};

use crate::bindings::PrivateBinding;
use crate::config::{ConfigHandle, ServiceError};
use crate::identity::StaticSigner;
use crate::tasks::{OnDemand, RawMutex};
use crate::{location, telemetry, time};

/// Route slots the device keeps, addressed by index `0` and `1` (a route has one endpoint and at
/// most one fallback): the storage of the route table, of the runtime and of the status schema is
/// sized for this many. A stored table with another count is refused, not truncated.
pub const ROUTES: usize = 2;

/// The endpoint schemes this build can deliver: the policy the configuration is checked with.
pub type Policy = HttpPolicy;

/// The delivery backends composed by this build, see [`Policy`].
pub const POLICY: Policy = HttpPolicy;

/// The routes of the device.
pub type RouteSet = Routes<ROUTES>;

/// The persisted section of the routes of the device.
pub type Section = ConnectivitySection<ROUTES>;

/// The effective routes and the status of the publisher, for the capacities of the device.
pub type State = ConnectivityState<RawMutex, ROUTES>;

/// Packets queued per route while the uplink is down. When the outbox is full
/// new packets are skipped, never queued over old ones.
pub const OUTBOX_DEPTH: usize = 2;
/// Sealed packets the pool holds: queued, being sent or being built.
pub const POOL_SLOTS: usize = 2;
/// Packet streams `get_payload` keeps open at once.
pub const EXPORT_STREAMS: usize = 1;
/// Size of a sealed packet buffer: the largest envelope of the format.
pub const PACKET_BYTES: usize = INSIGHT_MAX_ENVELOPE_LEN;
/// Observations a capture holds: one slot for every measurement the compiled packet format
/// can encode (the 7 sensor measurements and the location), because the capture stores only
/// those, see [`capture_accepting`]. A source that also reports a measurement nobody can send
/// (the SCD4x, the gas sensors) is not discarded for it: the extra is skipped. A smaller
/// snapshot would discard the whole dataset of a source (a capture is atomic per source), so
/// this is never a tuning knob below the number of packaged measurements. The local sensors
/// and their status are not read through the snapshot and are unaffected.
pub const SNAPSHOT_OBSERVATIONS: usize = SUPPORTED_MEASUREMENTS.len();
/// Sources of a capture: the sensors and the location. Each has one report in the snapshot.
pub const SNAPSHOT_SOURCES: usize = 2;

/// The snapshot of the device.
pub type Snapshot = TelemetrySnapshot<SNAPSHOT_OBSERVATIONS, SNAPSHOT_SOURCES>;
/// Budget of one source during a capture, in milliseconds.
const SOURCE_TIMEOUT_MS: u32 = 2_000;

static STATE: OnDemand<State> = OnDemand::new();

/// The effective routes and the runtime status of the publisher.
pub fn state() -> &'static State {
    STATE.get(State::new)
}

/// Fills a buffer with unpredictable bytes; `false` when no entropy is
/// available. A true random source on hardware, a seeded one for a
/// reproducible simulation. It must never repeat a value: it feeds the nonces
/// of encrypted sections.
pub type EntropyFn = fn(&mut [u8]) -> bool;

#[derive(Clone, Copy)]
struct FnEntropy(EntropyFn);

impl Entropy for FnEntropy {
    fn fill(&mut self, dst: &mut [u8]) -> Result<(), EntropyError> {
        if (self.0)(dst) {
            Ok(())
        } else {
            Err(EntropyError)
        }
    }
}

/// The stored routes: published to [`state`] when committed, removed or loaded
/// at boot.
pub struct ConnectivityBinding;

impl PrivateBinding for ConnectivityBinding {
    type Section = Section;

    fn publish(section: Option<&Section>) {
        match section {
            Some(section) => {
                if let Err(error) = validate_routes(&section.0) {
                    warn_invalid_routes(error);
                    // An unsupported scheme is not damage: the stored value stays as it is.
                    if error == RouteError::UnsupportedEndpoint {
                        state().mark_unsupported();
                    } else {
                        state().mark_unreadable();
                    }
                    return;
                }
                info!(
                    "Connectivity: {} route(s), generation {}",
                    section.0.count(),
                    section.0.generation
                );
                state().publish(&section.0);
            }
            None => {
                info!("Connectivity: no routes");
                state().publish(&empty_routes(state().generation()));
            }
        }
    }

    fn unreadable(error: &dyn fmt::Display) {
        warn!(
            "Connectivity: stored routes unreadable, nothing is sent: {}",
            error
        );
        state().mark_unreadable();
    }
}

fn validate_routes(routes: &RouteSet) -> Result<(), RouteError> {
    routes.validate(&POLICY)?;
    // A route bound to a profile slot this firmware does not have publishes nothing useful.
    if routes
        .slots
        .iter()
        .flatten()
        .any(|route| usize::from(route.profile_index) >= telemetry::PROFILES)
    {
        return Err(RouteError::InvalidIndex);
    }
    Ok(())
}

#[cold]
#[inline(never)]
fn warn_invalid_routes(error: RouteError) {
    warn!(
        target: "connectivity",
        "Stored routes are invalid, nothing is sent (err={:?})",
        error
    );
}

#[cold]
#[inline(never)]
fn warn_replaced(target: &'static str, error: &dyn fmt::Display) {
    warn!(target: target, "Stored section not readable, a commit replaces it (err={})", error);
}

fn empty_routes(generation: u32) -> RouteSet {
    RouteSet {
        generation,
        ..RouteSet::default()
    }
}

/// [`ConnectivityStore`] over the configuration owner task.
#[derive(Clone, Copy)]
pub struct StoredRoutes(ConfigHandle);

fn store_error(error: ServiceError) -> StoreError {
    match error {
        ServiceError::Unavailable(_) => StoreError::Unavailable,
        _ => StoreError::Internal,
    }
}

impl ConnectivityStore<ROUTES> for StoredRoutes {
    async fn load(&self) -> Result<RouteSet, StoreError> {
        match self.0.get::<Section>().await {
            // Not validated here: the service checks the whole candidate of every edit, so a set this
            // build cannot deliver can still be repaired (removing the route) without erasing flash.
            Ok(Some(section)) => Ok(section.0),
            Ok(None) => Ok(empty_routes(state().generation())),
            // A section of another version or format is not read and not migrated: the next
            // commit replaces it, so the device is never stuck on it.
            Err(ServiceError::Section(error)) => {
                warn_replaced("connectivity", &error);
                Ok(empty_routes(state().generation()))
            }
            Err(error) => Err(store_error(error)),
        }
    }

    async fn commit(&self, candidate: &RouteSet) -> Result<(), StoreError> {
        if let Err(error) = validate_routes(candidate) {
            warn_invalid_routes(error);
            return Err(StoreError::Internal);
        }
        // The owner task commits and publishes in one step.
        self.0
            .set(&ConnectivitySection(candidate.clone()))
            .await
            .map_err(store_error)
    }
}

/// Builds sealed packets of the telemetry profiles of the device.
#[derive(Clone, Copy)]
pub struct InsightPackets {
    measurements: MeasurementHandle<'static, RawMutex>,
    entropy: EntropyFn,
}

/// The packet builder over `measurements`, with `entropy` for the nonces.
pub const fn packets(
    measurements: MeasurementHandle<'static, RawMutex>,
    entropy: EntropyFn,
) -> InsightPackets {
    InsightPackets {
        measurements,
        entropy,
    }
}

fn map_seal(error: SealError) -> BuildFailure {
    match error {
        SealError::NothingToPackage => BuildFailure::NothingToPackage,
        SealError::TimeUnavailable => BuildFailure::TimeUnavailable,
        SealError::IdentityUnavailable => BuildFailure::IdentityUnavailable,
        SealError::EntropyUnavailable => BuildFailure::EntropyUnavailable,
        SealError::BufferTooSmall | SealError::TooLarge => BuildFailure::TooLarge,
        SealError::Unsupported(_) | SealError::Encryption | SealError::Signing => {
            BuildFailure::Failed
        }
    }
}

impl InsightPackets {
    async fn capture_snapshot(&self) -> Result<Snapshot, BuildFailure> {
        let mut sources = (
            SensorsTelemetrySource::new(self.measurements),
            LocationTelemetrySource::new(location::shared(), || EmbassyClock.now()),
        );
        Ok(capture_accepting(
            &mut sources,
            &EmbassyClock,
            &mut Delay,
            SOURCE_TIMEOUT_MS,
            supported(),
        )
        .await)
    }

    async fn seal(
        &self,
        snapshot: &Snapshot,
        stamp: &ProfileStamp,
        out: &mut [u8],
    ) -> Result<usize, BuildFailure> {
        let profile = telemetry::state()
            .with_profile(stamp.profile_index, |profile| *profile)
            .filter(|profile| profile.revision == stamp.revision)
            .ok_or(BuildFailure::ProfileChanged)?;
        let key = StaticSigner;
        let mut format = RobonomicsFormat::<_, _, _, _, InsightPayload>::insight(
            &key,
            FnEntropy(self.entropy),
            time::service(),
            EmbassyClock,
        );
        let sections = prepare(snapshot, stamp.profile_index, &profile, &format.supported())
            .map_err(|_| BuildFailure::NothingToPackage)?;
        let len = format
            .seal(&sections, out)
            .await
            .map_err(map_seal)?
            .info()
            .length;
        // A policy edit that completed while sealing revokes the packet.
        if !telemetry::state().is_current(stamp) {
            return Err(BuildFailure::ProfileChanged);
        }
        Ok(len)
    }
}

impl PacketProvider for InsightPackets {
    type Snapshot = Snapshot;

    fn resolve(&self, profile_index: u8) -> Option<ProfileStamp> {
        telemetry::state().resolve(profile_index)
    }

    fn is_current(&self, stamp: &ProfileStamp) -> bool {
        telemetry::state().is_current(stamp)
    }

    async fn capture(&mut self) -> Result<Self::Snapshot, BuildFailure> {
        self.capture_snapshot().await
    }

    async fn build(
        &mut self,
        snapshot: &Self::Snapshot,
        stamp: &ProfileStamp,
        out: &mut [u8],
    ) -> Result<usize, BuildFailure> {
        self.seal(snapshot, stamp, out).await
    }

    async fn changed(&self) {
        telemetry::state().changed().await;
    }
}

impl PacketExporter for InsightPackets {
    fn now_ms(&self) -> u64 {
        EmbassyClock.now().millis
    }

    fn resolve(&self, profile_index: u8) -> Option<ProfileStamp> {
        telemetry::state().resolve(profile_index)
    }

    async fn export(
        &self,
        profile_index: u8,
        out: &mut [u8],
    ) -> Result<(ProfileStamp, usize), BuildFailure> {
        let stamp = telemetry::state()
            .resolve(profile_index)
            .ok_or(BuildFailure::ProfileChanged)?;
        let snapshot = self.capture_snapshot().await?;
        let len = self.seal(&snapshot, &stamp, out).await?;
        Ok((stamp, len))
    }
}

/// The `connectivity` service as the firmware composes it.
pub type InsightConnectivity = ConnectivityService<
    'static,
    RawMutex,
    StoredRoutes,
    InsightPackets,
    Policy,
    ROUTES,
    EXPORT_STREAMS,
    PACKET_BYTES,
>;

/// The service over the routes stored behind `config`.
pub fn service(config: ConfigHandle, packets: InsightPackets) -> InsightConnectivity {
    ConnectivityService::new(StoredRoutes(config), packets, POLICY, state())
}

/// Runs the publisher; never returns. The platform runs it in its connectivity
/// task. It reads snapshots only.
pub async fn run<I: IpBackend>(network: NetworkHandle<'static, I>, packets: InsightPackets) -> ! {
    let http = HttpTransport::new(network, Delay).with_user_agent(crate::build::BUILD);
    let transport = http;
    let mut publisher: Publisher<
        '_,
        RawMutex,
        InsightPackets,
        _,
        Delay,
        EmbassyClock,
        ROUTES,
        OUTBOX_DEPTH,
        POOL_SLOTS,
        PACKET_BYTES,
    > = Publisher::new(state(), packets, transport, Delay, EmbassyClock);
    publisher.run().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_routes_keep_the_runtime_generation() {
        assert_eq!(empty_routes(42).generation, 42);
    }

    #[test]
    fn invalid_persisted_routes_are_rejected() {
        let mut routes = RouteSet::default();
        routes
            .set_endpoint(0, 0, Some("http://example.test"), &POLICY)
            .unwrap();
        if let Some(route) = routes.slots[0].as_mut() {
            route.interval_s = 0;
        }

        assert_eq!(validate_routes(&routes), Err(RouteError::InvalidInterval));
    }

    #[test]
    fn a_route_of_a_missing_profile_slot_is_rejected() {
        let mut routes = RouteSet::default();
        routes
            .set_endpoint(
                1,
                telemetry::PROFILES as u8,
                Some("http://example.test"),
                &POLICY,
            )
            .unwrap();

        assert_eq!(validate_routes(&routes), Err(RouteError::InvalidIndex));
    }
}

#[cfg(all(test, any(not(feature = "std"), feature = "sensor-simulator")))]
mod packet_tests {
    extern crate std;

    use rohi_sdk::identity::Identity;
    use rohi_sdk::sensors::{
        Bme680Update, Celsius, MeasurementUpdate, Pascal, Ppm, RelativeHumidity, Scd4xUpdate,
        SensorKind,
    };
    use rohi_sdk::telemetry::catalog::{
        BME680_PRESSURE, BME680_TEMPERATURE, SCD4X_CO2, SCD4X_HUMIDITY,
    };
    use rohi_sdk::telemetry::{DataSelection, FormatCapabilities, Selection, TelemetryConfig};
    use rohi_sdk::telemetry_robonomics::InsightCapabilities;
    use rohi_sdk::telemetry_robonomics::wire::core_v1::{Message, Message_};
    use rohi_sdk::telemetry_robonomics::wire::crypto_v1::SignedEnvelope;
    use rohi_sdk::telemetry_robonomics::wire::decode;
    use rohi_sdk::telemetry_robonomics::wire::device_v1::InsightSensor_::Sensor;
    use rohi_sdk::time::{TimeSample, TimeSourceKind, UnixTime};

    use super::*;
    use crate::tasks::store;

    fn entropy(dst: &mut [u8]) -> bool {
        for (index, byte) in dst.iter_mut().enumerate() {
            *byte = (index as u8).wrapping_mul(37).wrapping_add(11);
        }
        true
    }

    #[test]
    fn the_wall_sensors_are_sealed_as_a_signed_insight_packet() {
        let identity = Identity::from_secret(&[7u8; 32]).unwrap();
        crate::identity::set_signer(Some(identity.signer()));
        let build_time: u64 = env!("BUILD_TIMESTAMP").parse().unwrap();
        time::service()
            .submit(
                TimeSourceKind::External,
                TimeSample {
                    unix_time: UnixTime::from_secs(build_time + 1_000),
                    uncertainty: None,
                },
            )
            .unwrap();

        let mut profiles = TelemetryConfig::<{ telemetry::PROFILES }>::default();
        let selection = [
            SCD4X_CO2,
            SCD4X_HUMIDITY,
            BME680_TEMPERATURE,
            BME680_PRESSURE,
        ]
        .into_iter()
        .fold(Selection::NONE, |selection, id| selection.with(id));
        profiles
            .set_public(0, DataSelection::local(selection), &InsightCapabilities)
            .unwrap();
        // The Urban sensors are not an Insight measurement: refused when the profile is edited.
        assert!(
            profiles
                .set_public(
                    1,
                    DataSelection::local(
                        Selection::NONE.with(rohi_sdk::telemetry::catalog::BMX280_TEMPERATURE)
                    ),
                    &InsightCapabilities,
                )
                .is_err()
        );
        assert!(
            InsightCapabilities
                .supported()
                .contains(rohi_sdk::telemetry::catalog::SCD4X_CO2)
        );
        telemetry::state().publish(&profiles);

        crate::tasks::on_executor(|| {
            std::boxed::Box::pin(async {
                let packets = packets(store::handle(), entropy);
                let mut out = [0u8; PACKET_BYTES];
                let now = EmbassyClock.now();
                tasks_reporter(SensorKind::Scd4x).measurement(MeasurementUpdate::Scd4x(
                    Scd4xUpdate {
                        co2: Ppm(640.0),
                        temperature: Celsius(22.0),
                        humidity: RelativeHumidity(40.0),
                        timestamp: now,
                    },
                ));
                tasks_reporter(SensorKind::Bme680).measurement(MeasurementUpdate::Bme680(
                    Bme680Update {
                        temperature: Celsius(21.5),
                        humidity: RelativeHumidity(45.0),
                        pressure: Pascal(100_800.0),
                        gas_resistance: None,
                        timestamp: now,
                    },
                ));
                let Ok((_, len)) = packets.export(0, &mut out).await else {
                    panic!("a sealed packet");
                };
                check(&out[..len]);
            })
        });
    }

    fn check(packet: &[u8]) {
        let identity = Identity::from_secret(&[7u8; 32]).unwrap();
        let envelope: SignedEnvelope = decode(packet).unwrap();
        assert_eq!(
            envelope.sensor_id.as_slice(),
            identity.public_key().as_bytes()
        );
        let message: Message = decode(&envelope.message).unwrap();
        let Some(Message_::Payload::Insight(insight)) = &message.payload else {
            panic!("an insight payload");
        };
        let (mut scd41, mut bme680) = (0, 0);
        for sensor in &insight.public {
            match sensor.sensor {
                Some(Sensor::Scd41(_)) => scd41 += 1,
                Some(Sensor::Bme680(_)) => bme680 += 1,
                _ => panic!("only the selected Insight sensors"),
            }
        }
        assert_eq!((scd41, bme680), (2, 2));
    }

    fn tasks_reporter(
        kind: SensorKind,
    ) -> rohi_sdk::sensors::runtime::Reporter<
        'static,
        RawMutex,
        EmbassyClock,
        { rohi_sdk::sensors::runtime::EVENT_QUEUE_CAPACITY },
    > {
        crate::tasks::reporter(kind, EmbassyClock)
    }
}
