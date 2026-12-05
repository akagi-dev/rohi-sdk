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
use rohi_sdk::service::{
    FieldDescriptor, Service, ServiceHealth, ServiceSummary, Status, StatusWriter, ValueKind,
    WriteError, service_id,
};

use crate::RawMutex;

/// Identifies Insight's SCD41 model using the existing measurement handle.
///
/// This optional adapter leaves lifecycle and standard measurements to `sensors`.
pub struct Scd41Service<'a>(pub MeasurementHandle<'a, RawMutex>);

/// Identifies Insight's BME680 model using the existing measurement handle.
///
/// This optional adapter leaves lifecycle and standard measurements to `sensors`.
pub struct Bme680Service<'a>(pub MeasurementHandle<'a, RawMutex>);

impl Service for Scd41Service<'_> {
    const ID: u32 = service_id("scd41");
    const NAME: &'static str = "scd41";
}

impl Status for Scd41Service<'_> {
    const VERSION: u16 = 2;
    const ESSENTIAL: bool = false;
    const STATUS_SCHEMA: &'static [FieldDescriptor] =
        &[FieldDescriptor::new(1, "model", ValueKind::String)];

    async fn summary(&self) -> ServiceSummary {
        ServiceSummary::new(ServiceHealth::Unknown)
    }

    async fn status(&self, out: &mut impl StatusWriter) -> Result<(), WriteError> {
        out.text(1, "SCD41")
    }
}

impl Service for Bme680Service<'_> {
    const ID: u32 = service_id("bme680");
    const NAME: &'static str = "bme680";
}

impl Status for Bme680Service<'_> {
    const VERSION: u16 = 2;
    const ESSENTIAL: bool = false;
    const STATUS_SCHEMA: &'static [FieldDescriptor] =
        &[FieldDescriptor::new(1, "model", ValueKind::String)];

    async fn summary(&self) -> ServiceSummary {
        ServiceSummary::new(ServiceHealth::Unknown)
    }

    async fn status(&self, out: &mut impl StatusWriter) -> Result<(), WriteError> {
        out.text(1, "BME680")
    }
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use embassy_futures::block_on;
    use rohi_sdk::sensors::runtime::MeasurementService;
    use rohi_sdk::service::Value;

    #[derive(Default)]
    struct Fields(std::vec::Vec<(u32, Value)>);

    impl StatusWriter for Fields {
        fn put(&mut self, id: u32, value: Value) -> Result<(), WriteError> {
            self.0.push((id, value));
            Ok(())
        }
    }

    fn assert_model_only<S: Status>(service: &S, name: &str, model: &str) {
        assert_eq!(S::ID, service_id(name));
        assert_eq!(S::NAME, name);
        assert_eq!(S::VERSION, 2);
        assert!(!S::ESSENTIAL);
        assert_eq!(
            S::STATUS_SCHEMA,
            &[FieldDescriptor::new(1, "model", ValueKind::String)]
        );
        assert!(S::ENUMS.is_empty());
        assert_eq!(block_on(service.summary()).health, ServiceHealth::Unknown);
        let mut out = Fields::default();
        block_on(service.status(&mut out)).unwrap();
        assert_eq!(out.0, [(1, Value::text(model).unwrap())]);
    }

    #[test]
    fn specialized_services_only_identify_models_without_snapshot_requests() {
        let owner = MeasurementService::<RawMutex>::new();
        assert_model_only(&Scd41Service(owner.handle()), "scd41", "SCD41");
        assert_model_only(&Bme680Service(owner.handle()), "bme680", "BME680");
    }
}
