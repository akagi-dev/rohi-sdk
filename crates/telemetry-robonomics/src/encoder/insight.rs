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

//! Maps observations to the sensors of `device.v1.Insight`.
//!
//! The same rules as for `device.v1.Urban` apply: only what the protocol can say
//! correctly is encoded, the rest is rejected when a profile is edited (see [`supported`])
//! and never relabelled:
//!
//! * `bme680.*` become `BME680` messages (temperature, humidity, pressure); the gas
//!   resistance has no protocol message and is not cataloged.
//! * `scd4x.*` become `SCD41` messages (CO₂, temperature, humidity). The SCD4x family
//!   shares one measurement set; the Insight protocol names its member `SCD41`.
//! * a position becomes `GPS`; a missing altitude is `0`.

use heapless::Vec;
use rohi_telemetry::catalog::{
    BME680_HUMIDITY, BME680_PRESSURE, BME680_TEMPERATURE, LOCATION, SCD4X_CO2, SCD4X_HUMIDITY,
    SCD4X_TEMPERATURE,
};
use rohi_telemetry::{MeasurementId, Observation, ObservationValue, SectionView, Selection};

use super::{EncodeError, centi_celsius, centi_percent, deci, whole};
use crate::wire::device_v1::{InsightSensor, InsightSensor_};
use crate::wire::limits::MAX_SENSORS_PER_MESSAGE;
use crate::wire::sensor_v1::{
    BME680, BME680_, CO2, GPS, Humidity, Pressure, SCD41, SCD41_, Temperature,
};

/// The sensors of one section.
pub type Sensors = Vec<InsightSensor, MAX_SENSORS_PER_MESSAGE>;

/// The measurements the Insight protocol can encode correctly.
pub const SUPPORTED_MEASUREMENTS: [MeasurementId; 7] = [
    LOCATION,
    BME680_TEMPERATURE,
    BME680_HUMIDITY,
    BME680_PRESSURE,
    SCD4X_CO2,
    SCD4X_TEMPERATURE,
    SCD4X_HUMIDITY,
];

/// The measurements the Insight protocol can encode correctly, as a selection.
pub fn supported() -> Selection {
    SUPPORTED_MEASUREMENTS
        .into_iter()
        .fold(Selection::NONE, |selection, id| selection.with(id))
}

/// Encodes the observations of `view`. Values that cannot be represented (out of range) are
/// omitted; a relative humidity outside 0-100 % is omitted, never clamped.
///
/// # Errors
///
/// [`EncodeError`]; nothing is returned on error.
pub fn encode_section<const N: usize, const SRC: usize>(
    view: &SectionView<'_, N, SRC>,
) -> Result<Sensors, EncodeError> {
    let mut sensors = Sensors::new();
    for observation in view.observations() {
        if let Some(sensor) = sensor_of(observation)? {
            sensors
                .push(InsightSensor {
                    sensor: Some(sensor),
                })
                .map_err(|_| EncodeError::TooLarge)?;
        }
    }
    Ok(sensors)
}

fn sensor_of(observation: &Observation) -> Result<Option<InsightSensor_::Sensor>, EncodeError> {
    let id = observation.measurement;
    if id == LOCATION {
        let ObservationValue::Location(point) = observation.value else {
            return Ok(None);
        };
        return Ok(Some(InsightSensor_::Sensor::Gps(GPS {
            lat: point.latitude,
            lon: point.longitude,
            height_m: point.altitude_m.unwrap_or(0.0),
        })));
    }
    let ObservationValue::Number(value) = observation.value else {
        return Ok(None);
    };
    let bme680 = |measurement| {
        InsightSensor_::Sensor::Bme680(BME680 {
            measurement: Some(measurement),
        })
    };
    let scd41 = |measurement| {
        InsightSensor_::Sensor::Scd41(SCD41 {
            measurement: Some(measurement),
        })
    };
    Ok(match id {
        BME680_TEMPERATURE => centi_celsius(value).map(|centi_celsius| {
            bme680(BME680_::Measurement::Temperature(Temperature {
                centi_celsius,
            }))
        }),
        BME680_HUMIDITY => centi_percent(value).map(|centi_percent| {
            bme680(BME680_::Measurement::Humidity(Humidity { centi_percent }))
        }),
        BME680_PRESSURE => deci(value)
            .map(|deci_pascal| bme680(BME680_::Measurement::Pressure(Pressure { deci_pascal }))),
        SCD4X_CO2 => whole(value).map(|ppm| scd41(SCD41_::Measurement::Co2(CO2 { ppm }))),
        SCD4X_TEMPERATURE => centi_celsius(value).map(|centi_celsius| {
            scd41(SCD41_::Measurement::Temperature(Temperature {
                centi_celsius,
            }))
        }),
        SCD4X_HUMIDITY => centi_percent(value)
            .map(|centi_percent| scd41(SCD41_::Measurement::Humidity(Humidity { centi_percent }))),
        other => return Err(EncodeError::Unsupported(other)),
    })
}

#[cfg(test)]
mod tests {
    use rohi_telemetry::catalog::{BMX280_TEMPERATURE, SDS011_PM10};
    use rohi_telemetry::{DataSelection, GeoPoint, SourceId, TelemetrySnapshot, prepare};
    use rohi_time::MonotonicTimestamp;

    use super::*;

    fn at(ms: u64) -> MonotonicTimestamp {
        MonotonicTimestamp::from_millis(ms)
    }

    fn snapshot() -> TelemetrySnapshot<16, 8> {
        let mut snapshot = TelemetrySnapshot::new(at(10));
        let mut writer = snapshot.writer(SourceId::LOCAL);
        writer.number(BME680_TEMPERATURE, 21.456, at(1)).unwrap();
        writer.number(BME680_HUMIDITY, 45.0, at(1)).unwrap();
        writer.number(BME680_PRESSURE, 100_800.04, at(1)).unwrap();
        writer.number(SCD4X_CO2, 640.4, at(1)).unwrap();
        writer.number(SCD4X_TEMPERATURE, 22.0, at(1)).unwrap();
        writer.number(SCD4X_HUMIDITY, 40.0, at(1)).unwrap();
        writer.finish(Ok(()));
        let mut writer = snapshot.writer(SourceId::LOCATION);
        writer
            .write(
                LOCATION,
                ObservationValue::Location(GeoPoint {
                    latitude: 52.52,
                    longitude: 13.405,
                    altitude_m: None,
                }),
                at(2),
            )
            .unwrap();
        writer.finish(Ok(()));
        snapshot
    }

    fn encode(selection: Selection) -> Result<Sensors, EncodeError> {
        struct Caps;
        impl rohi_telemetry::FormatCapabilities for Caps {
            fn supported(&self) -> Selection {
                rohi_telemetry::catalog::all_cataloged()
            }
            fn accepts_recipient(&self, _: &rohi_telemetry::RecipientAddress) -> bool {
                true
            }
        }
        let mut config = rohi_telemetry::TelemetryConfig::<2>::default();
        config
            .set_public(0, DataSelection::local(selection), &Caps)
            .unwrap();
        let profile = *config.get(0).unwrap();
        let snapshot = snapshot();
        let sections = prepare(
            &snapshot,
            0,
            &profile,
            &rohi_telemetry::catalog::all_cataloged(),
        )
        .unwrap();
        encode_section(&sections.public)
    }

    #[test]
    fn the_supported_set_is_pinned() {
        let bits: std::vec::Vec<u8> = supported().bits().map(|id| id.0).collect();
        assert_eq!(bits, [0, 4, 5, 6, 18, 19, 20]);
        assert_eq!(bits.len(), MAX_SENSORS_PER_MESSAGE - 1);
    }

    #[test]
    fn every_measurement_is_scaled_into_its_own_sensor_message() {
        let list = encode(supported()).unwrap();
        let sensors: std::vec::Vec<_> = list.iter().filter_map(|s| s.sensor.as_ref()).collect();
        assert_eq!(sensors.len(), 7);
        let (mut bme, mut scd, mut gps) = (0, 0, 0);
        for sensor in &sensors {
            match sensor {
                InsightSensor_::Sensor::Bme680(b) => {
                    bme += 1;
                    match b.measurement {
                        Some(BME680_::Measurement::Temperature(t)) => {
                            assert_eq!(t.centi_celsius, 2146)
                        }
                        Some(BME680_::Measurement::Humidity(h)) => {
                            assert_eq!(h.centi_percent, 4500)
                        }
                        Some(BME680_::Measurement::Pressure(p)) => {
                            assert_eq!(p.deci_pascal, 1_008_000)
                        }
                        None => panic!("a measurement"),
                    }
                }
                InsightSensor_::Sensor::Scd41(s) => {
                    scd += 1;
                    match s.measurement {
                        Some(SCD41_::Measurement::Co2(c)) => assert_eq!(c.ppm, 640),
                        Some(SCD41_::Measurement::Temperature(t)) => {
                            assert_eq!(t.centi_celsius, 2200)
                        }
                        Some(SCD41_::Measurement::Humidity(h)) => {
                            assert_eq!(h.centi_percent, 4000)
                        }
                        None => panic!("a measurement"),
                    }
                }
                InsightSensor_::Sensor::Gps(g) => {
                    gps += 1;
                    assert_eq!((g.lat, g.lon, g.height_m), (52.52, 13.405, 0.0));
                }
            }
        }
        assert_eq!((bme, scd, gps), (3, 3, 1));
    }

    #[test]
    fn a_measurement_the_insight_protocol_cannot_say_is_rejected_not_relabelled() {
        for id in [BMX280_TEMPERATURE, SDS011_PM10] {
            assert_eq!(
                {
                    let mut snapshot = TelemetrySnapshot::<16, 8>::new(at(10));
                    let mut writer = snapshot.writer(SourceId::LOCAL);
                    writer.number(id, 1.0, at(1)).unwrap();
                    writer.finish(Ok(()));
                    let mut config = rohi_telemetry::TelemetryConfig::<2>::default();
                    struct Caps;
                    impl rohi_telemetry::FormatCapabilities for Caps {
                        fn supported(&self) -> Selection {
                            rohi_telemetry::catalog::all_cataloged()
                        }
                        fn accepts_recipient(&self, _: &rohi_telemetry::RecipientAddress) -> bool {
                            true
                        }
                    }
                    config
                        .set_public(0, DataSelection::local(Selection::NONE.with(id)), &Caps)
                        .unwrap();
                    let profile = *config.get(0).unwrap();
                    let sections = prepare(
                        &snapshot,
                        0,
                        &profile,
                        &rohi_telemetry::catalog::all_cataloged(),
                    )
                    .unwrap();
                    encode_section(&sections.public)
                },
                Err(EncodeError::Unsupported(id))
            );
        }
    }

    #[test]
    fn dynamic_all_over_the_supported_set_skips_the_location() {
        let mut config = rohi_telemetry::TelemetryConfig::<2>::default();
        struct Caps;
        impl rohi_telemetry::FormatCapabilities for Caps {
            fn supported(&self) -> Selection {
                rohi_telemetry::catalog::all_cataloged()
            }
            fn accepts_recipient(&self, _: &rohi_telemetry::RecipientAddress) -> bool {
                true
            }
        }
        config
            .set_public(0, DataSelection::local(Selection::ALL), &Caps)
            .unwrap();
        let profile = *config.get(0).unwrap();
        let snapshot = snapshot();
        let sections = prepare(&snapshot, 0, &profile, &supported()).unwrap();
        let list = encode_section(&sections.public).unwrap();
        assert_eq!(list.len(), 6);
        assert!(
            list.iter()
                .all(|s| !matches!(s.sensor, Some(InsightSensor_::Sensor::Gps(_))))
        );
    }

    #[test]
    fn an_invalid_humidity_is_left_out_not_published_as_a_valid_one() {
        for faulty in [-5.0f32, 120.0] {
            let mut snapshot = TelemetrySnapshot::<16, 8>::new(at(10));
            let mut writer = snapshot.writer(SourceId::LOCAL);
            writer.number(BME680_TEMPERATURE, 21.0, at(1)).unwrap();
            writer.number(BME680_HUMIDITY, faulty, at(1)).unwrap();
            writer.number(SCD4X_HUMIDITY, faulty, at(1)).unwrap();
            writer.finish(Ok(()));
            let mut config = rohi_telemetry::TelemetryConfig::<2>::default();
            struct Caps;
            impl rohi_telemetry::FormatCapabilities for Caps {
                fn supported(&self) -> Selection {
                    rohi_telemetry::catalog::all_cataloged()
                }
                fn accepts_recipient(&self, _: &rohi_telemetry::RecipientAddress) -> bool {
                    true
                }
            }
            config
                .set_public(0, DataSelection::local(supported()), &Caps)
                .unwrap();
            let profile = *config.get(0).unwrap();
            let sections = prepare(&snapshot, 0, &profile, &supported()).unwrap();
            let list = encode_section(&sections.public).unwrap();
            assert_eq!(list.len(), 1, "{faulty}");
            assert!(matches!(
                list[0].sensor,
                Some(InsightSensor_::Sensor::Bme680(b))
                    if matches!(b.measurement, Some(BME680_::Measurement::Temperature(_)))
            ));
        }
    }
}
