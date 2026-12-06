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
//! The sensors in the generic service pipeline.
//!
//! Measurements other than BME680 are status fields named
//! `<sensor>.<measurement>` in the canonical unit of their type, absent until
//! the sensor delivered a value. BME680 still contributes to health and issues;
//! its measurements are available in the snapshot.

use embassy_sync::blocking_mutex::raw::RawMutex;
use embassy_time::{Duration, with_timeout};
use heapless::Vec;
use rohi_service::{
    Action, ActionAccess, ActionDescriptor, ActionError, ActionOutput, EnumDescriptor, EnumVariant,
    FIRST_SERVICE_ISSUE, FieldDescriptor, Issue, IssueDescriptor, IssueSeverity, MAX_ISSUES,
    ResultFormat, Service, ServiceHealth, ServiceSummary, Status, StatusWriter, Unit, Value,
    ValueKind, WriteError, isolated,
};

use crate::measurements::{Measurement, MeasurementsSnapshot};
use crate::runtime::{MeasurementHandle, MeasurementServiceError};
use crate::sensor::{SensorKind, SensorState, SensorStatuses};
use crate::units::{
    Aqi, Celsius, Decibels, MicrogramsPerCubicMeter, Pascal, Ppb, Ppm, PulseCount, RadiationLevel,
    RelativeHumidity,
};

/// A typed unit value in the canonical unit of its measurement type.
trait Canonical: Copy {
    fn canonical(self) -> Value;
}

macro_rules! canonical {
    ($($unit:ty => $variant:ident($conversion:ty)),+) => {$(
        impl Canonical for $unit {
            fn canonical(self) -> Value {
                Value::$variant(<$conversion>::from(self.0))
            }
        }
    )+};
}

// Counters and indices are integers on the wire, never floats.
canonical!(
    Celsius => F32(f32),
    RelativeHumidity => F32(f32),
    Pascal => F32(f32),
    Ppm => F32(f32),
    Ppb => F32(f32),
    Decibels => F32(f32),
    MicrogramsPerCubicMeter => F32(f32),
    Aqi => U64(u64),
    RadiationLevel => F32(f32),
    PulseCount => U64(u64)
);

macro_rules! measurement_fields {
    ($($id:expr, $name:expr, $kind:expr, $unit:expr;)+) => {
        &[$(FieldDescriptor::new($id, $name, $kind).unit($unit)),+,
          FieldDescriptor::new(18, "inventory", ValueKind::Bytes)]
    };
}

/// Status fields of the `sensors` service: `<sensor>.<measurement>`.
const FIELDS: &[FieldDescriptor] = measurement_fields! {
    1, "bmx280.temperature", ValueKind::F32, Unit::Celsius;
    2, "bmx280.humidity", ValueKind::F32, Unit::Percent;
    3, "bmx280.pressure", ValueKind::F32, Unit::Pascal;
    4, "scd4x.co2", ValueKind::F32, Unit::Ppm;
    5, "scd4x.temperature", ValueKind::F32, Unit::Celsius;
    6, "scd4x.humidity", ValueKind::F32, Unit::Percent;
    7, "sds011.pm2_5", ValueKind::F32, Unit::MicrogramsPerCubicMeter;
    8, "sds011.pm10", ValueKind::F32, Unit::MicrogramsPerCubicMeter;
    9, "microphone.average", ValueKind::F32, Unit::Decibels;
    10, "microphone.maximum", ValueKind::F32, Unit::Decibels;
    11, "zmod4510.o3", ValueKind::F32, Unit::Ppb;
    12, "zmod4510.no2", ValueKind::F32, Unit::Ppb;
    13, "zmod4510.aqi_fast", ValueKind::U64, Unit::None;
    14, "zmod4510.aqi_epa", ValueKind::U64, Unit::None;
    15, "ags3871.co", ValueKind::F32, Unit::Ppm;
    16, "radsens.radiation", ValueKind::F32, Unit::MicrosievertsPerHour;
    17, "radsens.pulses", ValueKind::U64, Unit::None;
};

fn put<T: Canonical>(
    out: &mut impl StatusWriter,
    id: u32,
    measurement: &Measurement<T>,
) -> Result<(), WriteError> {
    match measurement.value {
        Some(value) => out.put(id, value.canonical()),
        None => Ok(()),
    }
}

fn write(out: &mut impl StatusWriter, snapshot: &MeasurementsSnapshot) -> Result<(), WriteError> {
    out.bytes(18, &[snapshot.sensor_statuses.inventory()])?;
    let m = &snapshot.measurements;
    if let Some(g) = &m.bmx280 {
        put(out, 1, &g.temperature)?;
        if let Some(humidity) = &g.humidity {
            put(out, 2, humidity)?;
        }
        put(out, 3, &g.pressure)?;
    }
    if let Some(g) = &m.scd4x {
        put(out, 4, &g.co2)?;
        put(out, 5, &g.temperature)?;
        put(out, 6, &g.humidity)?;
    }
    if let Some(g) = &m.sds011 {
        put(out, 7, &g.pm25)?;
        put(out, 8, &g.pm10)?;
    }
    if let Some(g) = &m.microphone {
        put(out, 9, &g.average)?;
        put(out, 10, &g.maximum)?;
    }
    if let Some(g) = &m.zmod4510 {
        put(out, 11, &g.o3)?;
        put(out, 12, &g.no2)?;
        put(out, 13, &g.fast_aqi)?;
        put(out, 14, &g.epa_aqi)?;
    }
    if let Some(g) = &m.ags3871 {
        put(out, 15, &g.co)?;
    }
    if let Some(g) = &m.radsens {
        put(out, 16, &g.radiation)?;
        put(out, 17, &g.pulses)?;
    }
    Ok(())
}

/// One issue per sensor; its severity tells a failure from a degradation.
const ISSUES: &[IssueDescriptor] = &[
    IssueDescriptor::new(FIRST_SERVICE_ISSUE, "bmx280_fault"),
    IssueDescriptor::new(FIRST_SERVICE_ISSUE + 1, "scd4x_fault"),
    IssueDescriptor::new(FIRST_SERVICE_ISSUE + 2, "sds011_fault"),
    IssueDescriptor::new(FIRST_SERVICE_ISSUE + 3, "microphone_fault"),
    IssueDescriptor::new(FIRST_SERVICE_ISSUE + 4, "zmod4510_fault"),
    IssueDescriptor::new(FIRST_SERVICE_ISSUE + 5, "ags3871_fault"),
    IssueDescriptor::new(FIRST_SERVICE_ISSUE + 6, "radsens_fault"),
    IssueDescriptor::new(FIRST_SERVICE_ISSUE + 7, "bme680_fault"),
];

fn issue_code(kind: SensorKind) -> u32 {
    FIRST_SERVICE_ISSUE
        + match kind {
            SensorKind::Bmx280 => 0,
            SensorKind::Scd4x => 1,
            SensorKind::Sds011 => 2,
            SensorKind::Microphone => 3,
            SensorKind::Zmod4510 => 4,
            SensorKind::Ags3871 => 5,
            SensorKind::RadSens => 6,
            SensorKind::Bme680 => 7,
        }
}

fn summary(snapshot: &MeasurementsSnapshot) -> ServiceSummary {
    let present = || snapshot.sensor_statuses.expected();
    let total = present().count();
    if total == 0 {
        return ServiceSummary::new(ServiceHealth::Unknown);
    }
    let failed = present()
        .filter(|status| matches!(status.state, SensorState::Error | SensorState::NotDetected))
        .count();
    let degraded = present()
        .filter(|status| {
            status.state == SensorState::Degraded || status.last_processing_error.is_some()
        })
        .count();
    let ready = present().any(|status| status.state == SensorState::Ready);
    let starting = present().all(|status| {
        matches!(
            status.state,
            SensorState::Initializing | SensorState::WarmingUp
        )
    });
    if starting {
        return ServiceSummary::new(ServiceHealth::Unknown);
    }
    let health = if failed == total {
        ServiceHealth::Error
    } else if failed + degraded > 0 || !ready {
        ServiceHealth::Degraded
    } else {
        ServiceHealth::Ok
    };
    ServiceSummary::new(health)
}

#[cold]
#[inline(never)]
fn warn_unavailable(what: &str, error: MeasurementServiceError) {
    log::warn!(target: "sensor", "Snapshot unavailable for {} (err={:?})", what, error);
}

/// The measurement runtime as the `sensors` service of the status plane.
///
/// Wraps a [`MeasurementHandle`]: every request takes a fresh snapshot from the
/// store owner task. The status fields (`<sensor>.<measurement>`, canonical
/// units) are listed in the [crate documentation](crate#the-sensors-service).
///
/// * **Health.** `unknown` when the inventory is empty or while
///   every expected sensor is initializing or warming up. Otherwise `ok`;
///   `degraded` when some sensor is degraded or failed, or when no sensor is
///   `Ready`, or processing has failed; `error` when all expected sensors
///   failed or are not detected. If the measurement owner
///   does not answer, the health is `unknown` and the status is empty.
/// * **Issues.** An expected sensor in `NotDetected`, `Error` or `Degraded`
///   state, or with a processing error, is an active issue
///   with the code `<sensor>_fault` (`bmx280_fault`, `scd4x_fault`,
///   `sds011_fault`, `microphone_fault`, `zmod4510_fault`, `ags3871_fault`,
///   `radsens_fault`, `bme680_fault`); its severity tells a failure (error) from a degradation
///   (warning). At most four issues are listed.
/// * **Essential.** The service is not essential for the device: a device
///   without a working sensor still serves its other roles.
#[derive(Service)]
pub struct SensorsService<'a, M: RawMutex>(pub MeasurementHandle<'a, M>);

impl<M: RawMutex> SensorsService<'_, M> {
    async fn snapshot(&self) -> Result<MeasurementsSnapshot, MeasurementServiceError> {
        with_timeout(Duration::from_secs(1), self.0.snapshot())
            .await
            .map_err(|_| MeasurementServiceError::TimedOut)?
    }

    /// Returns the shared runtime snapshot; [`SensorStatuses::expected`]
    /// enumerates firmware inventory, including unavailable sensors.
    ///
    /// # Errors
    ///
    /// Returns [`MeasurementServiceError::TimedOut`] if the owner does not
    /// answer within one second. Cancellation releases the snapshot call lock.
    pub async fn runtime_statuses(&self) -> Result<SensorStatuses, MeasurementServiceError> {
        Ok(self.snapshot().await?.sensor_statuses)
    }
}

const SENSOR_ARG: &[FieldDescriptor] = &[FieldDescriptor::new(1, "sensor", ValueKind::U64)];
const RUNTIME_FIELDS: &[FieldDescriptor] = &[
    FieldDescriptor::new(1, "status", ValueKind::Enum).with_enum(1),
    FieldDescriptor::new(2, "available", ValueKind::Bool),
    FieldDescriptor::new(3, "last_success_ms", ValueKind::U64).unit(Unit::Ms),
];
const ERROR_FIELDS: &[FieldDescriptor] = &[
    FieldDescriptor::new(1, "acquisition_errors", ValueKind::U64),
    FieldDescriptor::new(2, "processing_errors", ValueKind::U64),
    FieldDescriptor::new(3, "last_acquisition_error", ValueKind::Enum).with_enum(1),
    FieldDescriptor::new(4, "last_processing_error", ValueKind::Enum).with_enum(1),
];
const BME680_FIELDS: &[FieldDescriptor] = &[
    FieldDescriptor::new(1, "bme680.temperature", ValueKind::F32).unit(Unit::Celsius),
    FieldDescriptor::new(2, "bme680.humidity", ValueKind::F32).unit(Unit::Percent),
    FieldDescriptor::new(3, "bme680.pressure", ValueKind::F32).unit(Unit::Pascal),
    FieldDescriptor::new(4, "bme680.gas_resistance", ValueKind::F32).unit(Unit::Ohms),
];
const LIFECYCLE: &[EnumDescriptor] = &[EnumDescriptor::new(
    1,
    &[
        EnumVariant::new(0, "not_detected"),
        EnumVariant::new(1, "initializing"),
        EnumVariant::new(2, "warming_up"),
        EnumVariant::new(3, "ready"),
        EnumVariant::new(4, "degraded"),
        EnumVariant::new(5, "error"),
    ],
)];
const ERRORS: &[EnumDescriptor] = &[EnumDescriptor::new(
    1,
    &[
        EnumVariant::new(0, "timeout"),
        EnumVariant::new(1, "bus"),
        EnumVariant::new(2, "crc"),
        EnumVariant::new(3, "invalid_data"),
        EnumVariant::new(4, "not_ready"),
        EnumVariant::new(5, "calibration"),
        EnumVariant::new(6, "unknown"),
    ],
)];

impl<M: RawMutex> Action for SensorsService<'_, M> {
    const ACTIONS: &'static [ActionDescriptor] = &[
        ActionDescriptor::new(1, "runtime", ActionAccess::Read)
            .args(SENSOR_ARG)
            .format(ResultFormat::Inline)
            .results(RUNTIME_FIELDS)
            .enums(LIFECYCLE),
        ActionDescriptor::new(2, "errors", ActionAccess::Read)
            .args(SENSOR_ARG)
            .format(ResultFormat::Inline)
            .results(ERROR_FIELDS)
            .enums(ERRORS),
        ActionDescriptor::new(3, "bme680_measurements", ActionAccess::Read)
            .format(ResultFormat::Inline)
            .results(BME680_FIELDS),
    ];

    async fn invoke(
        &self,
        action: u32,
        args: &[(u32, Value)],
        out: &mut impl ActionOutput,
    ) -> Result<(), ActionError> {
        if !matches!(action, 1..=3) {
            return Err(ActionError::UnknownAction);
        }
        if action == 3 {
            if !args.is_empty() {
                return Err(ActionError::InvalidArgument);
            }
            let snapshot = self
                .snapshot()
                .await
                .map_err(|_| ActionError::Unavailable)?;
            if !snapshot.sensor_statuses.expects(SensorKind::Bme680) {
                return Err(ActionError::Rejected("not_expected"));
            }
            if let Some(g) = &snapshot.measurements.bme680 {
                (|| {
                    put(out, 1, &g.temperature)?;
                    put(out, 2, &g.humidity)?;
                    put(out, 3, &g.pressure)?;
                    if let Some(value) = g.gas_resistance.value {
                        out.f32(4, value.0)?;
                    }
                    Ok(())
                })()
                .map_err(|_: WriteError| ActionError::Internal)?;
            }
            return Ok(());
        }
        let kind = match args {
            [(1, Value::U64(index))] => usize::try_from(*index)
                .ok()
                .and_then(|index| SensorKind::ALL.get(index))
                .copied(),
            _ => None,
        }
        .ok_or(ActionError::InvalidArgument)?;
        let statuses = self
            .runtime_statuses()
            .await
            .map_err(|_| ActionError::Unavailable)?;
        if !statuses.expects(kind) {
            return Err(ActionError::Rejected("not_expected"));
        }
        let status = statuses.get(kind);
        let result = if action == 1 {
            (|| {
                out.variant(1, status.state as u32)?;
                out.bool(2, status.available())?;
                if let Some(time) = status.last_success_at {
                    out.u64(3, time.millis)?;
                }
                Ok(())
            })()
        } else {
            (|| {
                out.u64(1, status.error_count.into())?;
                out.u64(2, status.processing_error_count.into())?;
                if let Some(error) = status.last_error {
                    out.variant(3, error as u32)?;
                }
                if let Some(error) = status.last_processing_error {
                    out.variant(4, error as u32)?;
                }
                Ok(())
            })()
        };
        result.map_err(|_: WriteError| ActionError::Internal)
    }
}

impl<M: RawMutex> Status for SensorsService<'_, M> {
    const VERSION: u16 = 2;
    const STATUS_SCHEMA: &'static [FieldDescriptor] = FIELDS;
    const ISSUES: &'static [IssueDescriptor] = ISSUES;
    // A device without a working sensor still serves its other roles.
    const ESSENTIAL: bool = false;

    async fn summary(&self) -> ServiceSummary {
        // Keep snapshot polling out of the observer's shared stack frame.
        match isolated(self.snapshot()).await {
            Ok(snapshot) => summary(&snapshot),
            // The measurement owner did not answer.
            Err(e) => {
                warn_unavailable("summary", e);
                ServiceSummary::new(ServiceHealth::Unknown)
            }
        }
    }

    async fn issues(&self, out: &mut Vec<Issue, MAX_ISSUES>) {
        let snapshot = match isolated(self.snapshot()).await {
            Ok(snapshot) => snapshot,
            Err(e) => {
                warn_unavailable("issues", e);
                return;
            }
        };
        for status in snapshot.sensor_statuses.expected() {
            let failed = matches!(status.state, SensorState::Error | SensorState::NotDetected);
            if !failed
                && status.state != SensorState::Degraded
                && status.last_processing_error.is_none()
            {
                continue;
            }
            let issue = Issue {
                severity: if failed {
                    IssueSeverity::Error
                } else {
                    IssueSeverity::Warning
                },
                code: issue_code(status.kind),
                age_ms: None,
            };
            if out.push(issue).is_err() {
                break;
            }
        }
    }

    async fn status(&self, out: &mut impl StatusWriter) -> Result<(), WriteError> {
        match self.snapshot().await {
            Ok(snapshot) => write(out, &snapshot),
            Err(e) => {
                warn_unavailable("status", e);
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Bme680Update, Bmx280Update, MeasurementStore, MeasurementUpdate, Ohms, SensorEvent,
    };
    use rohi_time::MonotonicTimestamp;

    #[derive(Default)]
    struct Collect(std::vec::Vec<(u32, rohi_service::Value)>);

    impl StatusWriter for Collect {
        fn put(&mut self, id: u32, value: rohi_service::Value) -> Result<(), WriteError> {
            self.0.push((id, value));
            Ok(())
        }
    }

    fn snapshot() -> MeasurementsSnapshot {
        let mut store = MeasurementStore::with_inventory(&[SensorKind::Bmx280]);
        store.apply(SensorEvent::Measurements(MeasurementUpdate::Bmx280(
            Bmx280Update::bme280(
                Celsius(21.5),
                RelativeHumidity(45.0),
                Pascal(100_800.0),
                MonotonicTimestamp::from_millis(100),
            ),
        )));
        store.snapshot(MonotonicTimestamp::from_millis(600))
    }

    #[test]
    fn measurements_are_status_fields_of_the_present_sensors() {
        let mut out = Collect::default();
        write(&mut out, &snapshot()).unwrap();
        assert_eq!(
            out.0,
            [
                (18, Value::bytes(&[1]).unwrap()),
                (1, Value::F32(21.5)),
                (2, Value::F32(45.0)),
                (3, Value::F32(100_800.0))
            ]
        );
    }

    #[test]
    fn bme680_measurements_are_not_in_generic_status() {
        let mut store = MeasurementStore::with_inventory(&[SensorKind::Bme680]);
        let update = |gas_resistance| {
            MeasurementUpdate::Bme680(Bme680Update {
                temperature: Celsius(22.0),
                humidity: RelativeHumidity(50.0),
                pressure: Pascal(100_000.0),
                gas_resistance,
                timestamp: MonotonicTimestamp::from_millis(10),
            })
        };
        store.apply(SensorEvent::Measurements(update(Some(Ohms(1234.0)))));
        let mut out = Collect::default();
        write(
            &mut out,
            &store.snapshot(MonotonicTimestamp::from_millis(10)),
        )
        .unwrap();
        assert_eq!(out.0, [(18, Value::bytes(&[128]).unwrap())]);
        store.apply(SensorEvent::Measurements(update(None)));
        let mut out = Collect::default();
        write(
            &mut out,
            &store.snapshot(MonotonicTimestamp::from_millis(10)),
        )
        .unwrap();
        assert_eq!(out.0, [(18, Value::bytes(&[128]).unwrap())]);
    }

    #[test]
    fn bme680_faults_affect_health_and_are_reported() {
        use crate::runtime::MeasurementService;
        use embassy_futures::{block_on, join::join};
        use embassy_sync::blocking_mutex::raw::NoopRawMutex;

        for (state, health, severity) in [
            (
                SensorState::Error,
                ServiceHealth::Error,
                IssueSeverity::Error,
            ),
            (
                SensorState::Degraded,
                ServiceHealth::Degraded,
                IssueSeverity::Warning,
            ),
        ] {
            let mut store = MeasurementStore::with_inventory(&[SensorKind::Bme680]);
            store.apply(SensorEvent::StateChanged {
                sensor: SensorKind::Bme680,
                state,
                timestamp: MonotonicTimestamp::from_millis(10),
            });
            let snapshot = store.snapshot(MonotonicTimestamp::from_millis(10));
            assert_eq!(summary(&snapshot).health, health);
            let runtime = MeasurementService::<NoopRawMutex>::new();
            let service = SensorsService(runtime.handle());
            let mut issues = Vec::new();
            block_on(join(service.issues(&mut issues), async {
                runtime.accept().await.respond(snapshot);
            }));
            assert_eq!(issues.len(), 1);
            assert_eq!(issues[0].code, FIRST_SERVICE_ISSUE + 7);
            assert_eq!(issues[0].severity, severity);
        }
    }

    #[test]
    fn sensors_schema_builds_in_registry() {
        use crate::runtime::MeasurementService;
        use embassy_sync::blocking_mutex::raw::NoopRawMutex;
        let runtime = MeasurementService::<NoopRawMutex>::new();
        let service = SensorsService(runtime.handle());
        let _registry = rohi_service::Statuses::<NoopRawMutex, _>::new((&service,));
        assert_eq!(FIELDS.len(), 18);
        assert!(FIELDS.len() <= rohi_service::MAX_FIELDS);
        assert_eq!(
            FIELDS
                .iter()
                .map(|field| (field.id, field.name))
                .collect::<std::vec::Vec<_>>(),
            [
                (1, "bmx280.temperature"),
                (2, "bmx280.humidity"),
                (3, "bmx280.pressure"),
                (4, "scd4x.co2"),
                (5, "scd4x.temperature"),
                (6, "scd4x.humidity"),
                (7, "sds011.pm2_5"),
                (8, "sds011.pm10"),
                (9, "microphone.average"),
                (10, "microphone.maximum"),
                (11, "zmod4510.o3"),
                (12, "zmod4510.no2"),
                (13, "zmod4510.aqi_fast"),
                (14, "zmod4510.aqi_epa"),
                (15, "ags3871.co"),
                (16, "radsens.radiation"),
                (17, "radsens.pulses"),
                (18, "inventory"),
            ]
        );
    }

    #[test]
    fn a_ready_sensor_makes_the_service_ready() {
        let summary = summary(&snapshot());
        assert_eq!(summary.health, ServiceHealth::Ok);
        assert_eq!(summary.health, ServiceHealth::Ok);
    }

    #[test]
    fn a_device_without_sensors_is_disabled() {
        let empty = MeasurementStore::new().snapshot(MonotonicTimestamp::from_millis(1));
        assert_eq!(summary(&empty).health, ServiceHealth::Unknown);
    }

    #[test]
    fn field_ids_and_names_are_unique_and_fit_the_protocol() {
        let mut ids: std::vec::Vec<_> = FIELDS.iter().map(|field| field.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), FIELDS.len());
        assert!(FIELDS.len() <= rohi_service::MAX_FIELDS);
        assert!(FIELDS.iter().all(|field| field.name.len() <= 24));
    }

    #[test]
    fn the_service_identity_is_part_of_the_wire_abi() {
        use embassy_sync::blocking_mutex::raw::NoopRawMutex;
        assert_eq!(
            <SensorsService<'static, NoopRawMutex> as Service>::NAME,
            "sensors"
        );
    }

    #[test]
    fn runtime_queries_preserve_inventory_lifecycle_and_error_provenance() {
        use crate::runtime::MeasurementService;
        use crate::{SensorErrorCode, SensorErrorStage};
        use embassy_futures::{block_on, join::join};
        use embassy_sync::blocking_mutex::raw::NoopRawMutex;
        use rohi_service::ActionRegistry;

        let runtime = MeasurementService::<NoopRawMutex>::new();
        let service = SensorsService(runtime.handle());
        let actions = (&service,);
        let mut store = MeasurementStore::with_inventory(&[SensorKind::Scd4x]);
        let at = MonotonicTimestamp::from_millis(100);
        assert_eq!(summary(&store.snapshot(at)).health, ServiceHealth::Error);
        assert!(store.snapshot(at).measurements.scd4x.is_none());
        let query = |action, index, snapshot| {
            block_on(join(
                actions.invoke(
                    SensorsService::<NoopRawMutex>::ID,
                    action,
                    &[(1, Value::U64(index))],
                ),
                async {
                    runtime.accept().await.respond(snapshot);
                },
            ))
            .0
        };
        assert_eq!(
            query(1, 0, store.snapshot(at)),
            Err(ActionError::Rejected("not_expected"))
        );
        for state in [
            SensorState::NotDetected,
            SensorState::Initializing,
            SensorState::WarmingUp,
            SensorState::Ready,
            SensorState::Degraded,
            SensorState::Error,
        ] {
            store.apply(SensorEvent::StateChanged {
                sensor: SensorKind::Scd4x,
                state,
                timestamp: at,
            });
            let result = query(1, 1, store.snapshot(at)).unwrap();
            assert!(
                result
                    .inline()
                    .unwrap()
                    .contains(&(1, Value::Enum(state as u32)))
            );
            assert!(result.inline().unwrap().contains(&(
                2,
                Value::Bool(matches!(state, SensorState::Ready | SensorState::Degraded))
            )));
            assert_eq!(store.snapshot(at).sensor_statuses.expected().count(), 1);
        }
        for stage in [SensorErrorStage::Acquisition, SensorErrorStage::Processing] {
            store.apply(SensorEvent::Error {
                sensor: SensorKind::Scd4x,
                stage,
                error: SensorErrorCode::Timeout,
                timestamp: at,
            });
        }
        let result = query(2, 1, store.snapshot(at)).unwrap();
        assert_eq!(
            result.inline().unwrap().as_slice(),
            &[
                (1, Value::U64(1)),
                (2, Value::U64(1)),
                (3, Value::Enum(0)),
                (4, Value::Enum(0)),
            ]
        );
        store.apply(SensorEvent::Measurements(MeasurementUpdate::Scd4x(
            crate::Scd4xUpdate {
                co2: Ppm(600.0),
                temperature: Celsius(22.0),
                humidity: RelativeHumidity(40.0),
                timestamp: at,
            },
        )));
        store.apply(SensorEvent::Error {
            sensor: SensorKind::Scd4x,
            stage: SensorErrorStage::Processing,
            error: SensorErrorCode::InvalidData,
            timestamp: at,
        });
        let result = query(1, 1, store.snapshot(at)).unwrap();
        assert_eq!(
            result.inline().unwrap().as_slice(),
            &[
                (1, Value::Enum(3)),
                (2, Value::Bool(true)),
                (3, Value::U64(100)),
            ]
        );
        assert_eq!(summary(&store.snapshot(at)).health, ServiceHealth::Degraded);
        let result = query(2, 1, store.snapshot(at)).unwrap();
        assert_eq!(
            result.inline().unwrap().as_slice(),
            &[(1, Value::U64(1)), (2, Value::U64(2)), (4, Value::Enum(3)),]
        );
    }

    #[test]
    fn bme680_common_measurements_are_read_only_and_keep_canonical_units() {
        use crate::runtime::MeasurementService;
        use embassy_futures::{block_on, join::join};
        use embassy_sync::blocking_mutex::raw::NoopRawMutex;
        use rohi_service::ActionRegistry;

        let runtime = MeasurementService::<NoopRawMutex>::new();
        let service = SensorsService(runtime.handle());
        let actions = (&service,);
        let at = MonotonicTimestamp::from_millis(100);
        let mut store = MeasurementStore::with_inventory(&[SensorKind::Bme680]);
        for gas_resistance in [None, Some(Ohms(1234.0))] {
            store.apply(SensorEvent::Measurements(MeasurementUpdate::Bme680(
                Bme680Update {
                    temperature: Celsius(22.0),
                    humidity: RelativeHumidity(50.0),
                    pressure: Pascal(100_000.0),
                    gas_resistance,
                    timestamp: at,
                },
            )));
            let result = block_on(join(
                actions.invoke(SensorsService::<NoopRawMutex>::ID, 3, &[]),
                async {
                    runtime.accept().await.respond(store.snapshot(at));
                },
            ))
            .0
            .unwrap();
            let fields = result.inline().unwrap();
            assert!(fields.contains(&(1, Value::F32(22.0))));
            assert!(fields.contains(&(2, Value::F32(50.0))));
            assert!(fields.contains(&(3, Value::F32(100_000.0))));
            assert_eq!(fields.len(), if gas_resistance.is_some() { 4 } else { 3 });
        }
        assert_eq!(BME680_FIELDS[3].unit, Unit::Ohms);
        assert!(
            SensorsService::<NoopRawMutex>::ACTIONS
                .iter()
                .all(|a| a.access == ActionAccess::Read)
        );
        assert_eq!(
            block_on(actions.invoke(
                SensorsService::<NoopRawMutex>::ID,
                1,
                &[(1, Value::U64(u64::MAX))]
            )),
            Err(ActionError::InvalidArgument)
        );
    }

    #[test]
    fn an_unresponsive_owner_times_out_without_poisoning_later_queries() {
        use crate::runtime::MeasurementService;
        use embassy_futures::{block_on, join::join};
        use embassy_sync::blocking_mutex::raw::NoopRawMutex;
        use rohi_service::ActionRegistry;

        let runtime = MeasurementService::<NoopRawMutex>::new();
        let service = SensorsService(runtime.handle());
        let actions = (&service,);
        assert_eq!(
            block_on(actions.invoke(SensorsService::<NoopRawMutex>::ID, 1, &[(1, Value::U64(0))])),
            Err(ActionError::Unavailable)
        );
        let store = MeasurementStore::with_inventory(&[SensorKind::Bmx280]);
        let result = block_on(join(
            actions.invoke(SensorsService::<NoopRawMutex>::ID, 1, &[(1, Value::U64(0))]),
            async {
                for _ in 0..2 {
                    runtime
                        .accept()
                        .await
                        .respond(store.snapshot(MonotonicTimestamp::from_millis(10)));
                }
            },
        ))
        .0
        .unwrap();
        assert!(result.inline().unwrap().contains(&(1, Value::Enum(0))));
    }
}
