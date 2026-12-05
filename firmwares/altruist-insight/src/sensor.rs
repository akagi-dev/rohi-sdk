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

use rohi_sdk::sensors::runtime::MeasurementHandle;
use rohi_sdk::sensors::{MeasurementsSnapshot, SensorErrorCode, SensorKind, SensorState};
use rohi_sdk::service::{
    EnumDescriptor, EnumVariant, FieldDescriptor, Service, ServiceHealth, ServiceSummary, Status,
    StatusWriter, Unit, ValueKind, WriteError, service_id,
};

use crate::RawMutex;

/// Insight's SCD41 lifecycle, read from the one measurement owner.
///
/// The `sensors` service owns the standard measurement schema. This adapter
/// adds model, state, availability (`Ready`), error count, last error and last
/// success time without owning or caching a second sensor state.
pub struct Scd41Service<'a>(pub MeasurementHandle<'a, RawMutex>);

/// Insight's BME680 lifecycle, read from the same measurement owner.
pub struct Bme680Service<'a>(pub MeasurementHandle<'a, RawMutex>);

impl Service for Scd41Service<'_> {
    const ID: u32 = service_id("scd41");
    const NAME: &'static str = "scd41";
}

impl Status for Scd41Service<'_> {
    const VERSION: u16 = 1;
    const ESSENTIAL: bool = false;
    const STATUS_SCHEMA: &'static [FieldDescriptor] = &[
        FieldDescriptor::new(1, "model", ValueKind::String),
        FieldDescriptor::new(2, "state", ValueKind::Enum).with_enum(1),
        FieldDescriptor::new(3, "available", ValueKind::Bool),
        FieldDescriptor::new(4, "error_count", ValueKind::U64),
        FieldDescriptor::new(5, "last_error", ValueKind::String),
        FieldDescriptor::new(6, "last_success_ms", ValueKind::U64).unit(Unit::Ms),
    ];
    const ENUMS: &'static [EnumDescriptor] = &[EnumDescriptor::new(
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

    async fn summary(&self) -> ServiceSummary {
        summary(self.0, SensorKind::Scd4x).await
    }

    async fn status(&self, out: &mut impl StatusWriter) -> Result<(), WriteError> {
        if let Ok(snapshot) = self.0.snapshot().await {
            write(out, &snapshot, SensorKind::Scd4x, "SCD41")?;
        }
        Ok(())
    }
}

impl Service for Bme680Service<'_> {
    const ID: u32 = service_id("bme680");
    const NAME: &'static str = "bme680";
}

impl Status for Bme680Service<'_> {
    const VERSION: u16 = 1;
    const ESSENTIAL: bool = false;
    const STATUS_SCHEMA: &'static [FieldDescriptor] = &[
        FieldDescriptor::new(1, "model", ValueKind::String),
        FieldDescriptor::new(2, "state", ValueKind::Enum).with_enum(1),
        FieldDescriptor::new(3, "available", ValueKind::Bool),
        FieldDescriptor::new(4, "error_count", ValueKind::U64),
        FieldDescriptor::new(5, "last_error", ValueKind::String),
        FieldDescriptor::new(6, "last_success_ms", ValueKind::U64).unit(Unit::Ms),
        FieldDescriptor::new(7, "temperature", ValueKind::F32).unit(Unit::Celsius),
        FieldDescriptor::new(8, "humidity", ValueKind::F32).unit(Unit::Percent),
        FieldDescriptor::new(9, "pressure", ValueKind::F32).unit(Unit::Pascal),
        FieldDescriptor::new(10, "gas_resistance", ValueKind::F32).unit(Unit::Ohms),
    ];
    const ENUMS: &'static [EnumDescriptor] = Scd41Service::ENUMS;

    async fn summary(&self) -> ServiceSummary {
        summary(self.0, SensorKind::Bme680).await
    }

    async fn status(&self, out: &mut impl StatusWriter) -> Result<(), WriteError> {
        if let Ok(snapshot) = self.0.snapshot().await {
            write_bme680(out, &snapshot)?;
        }
        Ok(())
    }
}

fn write_bme680(
    out: &mut impl StatusWriter,
    snapshot: &MeasurementsSnapshot,
) -> Result<(), WriteError> {
    write(out, snapshot, SensorKind::Bme680, "BME680")?;
    if let Some(measurements) = &snapshot.measurements.bme680 {
        if let Some(value) = measurements.temperature.value {
            out.f32(7, value.0)?;
        }
        if let Some(value) = measurements.humidity.value {
            out.f32(8, value.0)?;
        }
        if let Some(value) = measurements.pressure.value {
            out.f32(9, value.0)?;
        }
        if let Some(value) = measurements.gas_resistance.value {
            out.f32(10, value.0)?;
        }
    }
    Ok(())
}

async fn summary(handle: MeasurementHandle<'_, RawMutex>, kind: SensorKind) -> ServiceSummary {
    let health = match handle.snapshot().await {
        Ok(snapshot) => match snapshot.sensor_statuses.get(kind).state {
            SensorState::Ready => ServiceHealth::Ok,
            SensorState::Degraded => ServiceHealth::Degraded,
            SensorState::Error => ServiceHealth::Error,
            _ => ServiceHealth::Unknown,
        },
        Err(_) => ServiceHealth::Unknown,
    };
    ServiceSummary::new(health)
}

fn write(
    out: &mut impl StatusWriter,
    snapshot: &MeasurementsSnapshot,
    kind: SensorKind,
    model: &str,
) -> Result<(), WriteError> {
    let status = snapshot.sensor_statuses.get(kind);
    out.text(1, model)?;
    out.variant(
        2,
        match status.state {
            SensorState::NotDetected => 0,
            SensorState::Initializing => 1,
            SensorState::WarmingUp => 2,
            SensorState::Ready => 3,
            SensorState::Degraded => 4,
            SensorState::Error => 5,
        },
    )?;
    out.bool(3, status.state == SensorState::Ready)?;
    out.u64(4, status.error_count.into())?;
    if let Some(error) = status.last_error {
        out.text(
            5,
            match error {
                SensorErrorCode::Timeout => "timeout",
                SensorErrorCode::Bus => "bus",
                SensorErrorCode::Crc => "crc",
                SensorErrorCode::InvalidData => "invalid_data",
                SensorErrorCode::NotReady => "not_ready",
                SensorErrorCode::Calibration => "calibration",
                SensorErrorCode::Unknown => "unknown",
            },
        )?;
    }
    if let Some(time) = status.last_success_at {
        out.u64(6, time.millis)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use rohi_sdk::sensors::{
        Bme680Update, Celsius, MeasurementStore, MeasurementUpdate, Ohms, Pascal, Ppm,
        RelativeHumidity, Scd4xUpdate, SensorErrorStage, SensorEvent,
    };
    use rohi_sdk::service::Value;
    use rohi_sdk::time::MonotonicTimestamp;

    #[derive(Default)]
    struct Fields(std::vec::Vec<(u32, Value)>);

    impl StatusWriter for Fields {
        fn put(&mut self, id: u32, value: Value) -> Result<(), WriteError> {
            self.0.push((id, value));
            Ok(())
        }
    }

    #[test]
    fn lifecycle_and_failures_are_visible_without_duplicate_state() {
        let time = MonotonicTimestamp::from_millis(100);
        let mut store = MeasurementStore::new();
        for (state, variant) in [
            (SensorState::NotDetected, 0),
            (SensorState::Initializing, 1),
            (SensorState::WarmingUp, 2),
            (SensorState::Ready, 3),
            (SensorState::Degraded, 4),
            (SensorState::Error, 5),
        ] {
            store.apply(SensorEvent::StateChanged {
                sensor: SensorKind::Scd4x,
                state,
                timestamp: time,
            });
            let mut out = Fields::default();
            write(&mut out, &store.snapshot(time), SensorKind::Scd4x, "SCD41").unwrap();
            assert!(out.0.contains(&(2, Value::Enum(variant))));
            assert!(
                out.0
                    .contains(&(3, Value::Bool(state == SensorState::Ready)))
            );
        }
        store.apply(SensorEvent::Error {
            sensor: SensorKind::Scd4x,
            stage: SensorErrorStage::Acquisition,
            error: SensorErrorCode::Timeout,
            timestamp: time,
        });
        let mut out = Fields::default();
        write(&mut out, &store.snapshot(time), SensorKind::Scd4x, "SCD41").unwrap();
        assert!(out.0.contains(&(4, Value::U64(1))));
        assert!(out.0.contains(&(5, Value::text("timeout").unwrap())));
        store.apply(SensorEvent::Measurements(MeasurementUpdate::Scd4x(
            Scd4xUpdate {
                co2: Ppm(640.0),
                temperature: Celsius(22.0),
                humidity: RelativeHumidity(40.0),
                timestamp: time,
            },
        )));
        let mut out = Fields::default();
        write(&mut out, &store.snapshot(time), SensorKind::Scd4x, "SCD41").unwrap();
        assert!(out.0.contains(&(2, Value::Enum(3))));
        assert!(out.0.contains(&(6, Value::U64(100))));
        assert!(!out.0.iter().any(|(id, _)| *id == 5));
    }

    #[test]
    fn bme680_lifecycle_is_independent_of_scd41() {
        let time = MonotonicTimestamp::from_millis(100);
        let mut store = MeasurementStore::new();
        store.apply(SensorEvent::StateChanged {
            sensor: SensorKind::Bme680,
            state: SensorState::Degraded,
            timestamp: time,
        });
        let mut out = Fields::default();
        write(
            &mut out,
            &store.snapshot(time),
            SensorKind::Bme680,
            "BME680",
        )
        .unwrap();
        assert!(out.0.contains(&(1, Value::text("BME680").unwrap())));
        assert!(out.0.contains(&(2, Value::Enum(4))));
        assert!(out.0.contains(&(3, Value::Bool(false))));
    }

    #[test]
    fn bme680_status_reports_units_and_omits_invalid_gas() {
        let time = MonotonicTimestamp::from_millis(100);
        let mut store = MeasurementStore::new();
        let mut update = Bme680Update {
            temperature: Celsius(21.5),
            humidity: RelativeHumidity(40.0),
            pressure: Pascal(101_325.0),
            gas_resistance: Some(Ohms(42_000.0)),
            timestamp: time,
        };
        store.apply(SensorEvent::Measurements(MeasurementUpdate::Bme680(update)));
        let mut out = Fields::default();
        write_bme680(&mut out, &store.snapshot(time)).unwrap();
        assert!(out.0.contains(&(7, Value::F32(21.5))));
        assert!(out.0.contains(&(8, Value::F32(40.0))));
        assert!(out.0.contains(&(9, Value::F32(101_325.0))));
        assert!(out.0.contains(&(10, Value::F32(42_000.0))));
        assert_eq!(Bme680Service::STATUS_SCHEMA[9].unit, Unit::Ohms);

        update.gas_resistance = None;
        store.apply(SensorEvent::Measurements(MeasurementUpdate::Bme680(update)));
        let mut out = Fields::default();
        write_bme680(&mut out, &store.snapshot(time)).unwrap();
        assert!(!out.0.iter().any(|(id, _)| *id == 10));
    }
}
