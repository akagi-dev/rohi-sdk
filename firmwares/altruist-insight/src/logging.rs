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

use rohi_sdk::config::Override;
use rohi_sdk::logging::storage::{RamLogStorage, RamMedium, RingStorage};
use rohi_sdk::logging::{
    Backends, LogClock, LogLevel, LogStorageKind, Logging, LoggingConfig, LoggingOverrides,
    LoggingService,
};
use rohi_sdk::time::{Clock, EmbassyClock, UnixTime};

use crate::RawMutex;

/// Monotonic record timestamps, without a wall-clock synchronization source.
#[derive(Clone, Copy)]
pub struct Monotonic;

impl LogClock for Monotonic {
    fn monotonic_ms(&self) -> u64 {
        EmbassyClock.now().millis
    }

    fn wall_time(&self) -> Option<UnixTime> {
        None
    }
}

/// Volatile internal log storage; SD is deliberately unavailable.
pub struct RamBackends;

impl Backends for RamBackends {
    type Storage = RamLogStorage<4>;

    async fn open(&mut self, kind: LogStorageKind) -> Option<Self::Storage> {
        match kind {
            LogStorageKind::Internal => Some(RingStorage::new(RamMedium::new())),
            LogStorageKind::Sd => None,
        }
    }
}

/// The bounded logging runtime: 24 queued records and eight RAM-tail records.
pub type Runtime = Logging<RawMutex, Monotonic, RamBackends, 24, 8>;
/// The existing logging diagnostic service over the RAM runtime.
pub type Service = LoggingService<'static, RawMutex, Monotonic, RamBackends, 24, 8>;

/// RAM ring policy: two data sectors, with two more sectors for ring headers.
pub const INITIAL: LoggingConfig = LoggingConfig {
    level: LogLevel::Info,
    storage: LogStorageKind::Internal,
    retention_bytes: 8192,
    segment_bytes: 4096,
    flush_interval_ms: 1000,
};

/// Returns the firmware policy layered below persisted user overrides.
pub fn overrides() -> LoggingOverrides {
    LoggingOverrides {
        level: Override::Value(INITIAL.level),
        retention_bytes: Override::Value(INITIAL.retention_bytes),
        segment_bytes: Override::Value(INITIAL.segment_bytes),
        flush_interval_ms: Override::Value(INITIAL.flush_interval_ms),
        ..LoggingOverrides::default()
    }
}

/// The one RAM logging runtime, driven by the ESP logging task.
pub static LOGGING: Runtime = Logging::new(Monotonic, RamBackends, INITIAL);

/// Publishes committed logging settings synchronously.
pub fn apply(config: LoggingConfig) {
    LOGGING.apply(config);
}

#[cfg(test)]
mod tests {
    use super::*;
    use embassy_futures::block_on;
    use rohi_sdk::logging::storage::{Limits, LogStorage};

    #[test]
    fn log_backend_is_volatile_and_reports_sd_unavailable() {
        let mut backends = RamBackends;
        assert!(block_on(backends.open(LogStorageKind::Sd)).is_none());
        let mut storage = block_on(backends.open(LogStorageKind::Internal)).unwrap();
        let limits = Limits {
            retention_bytes: INITIAL.retention_bytes,
            segment_bytes: INITIAL.segment_bytes,
        };
        block_on(storage.recover()).unwrap();
        block_on(storage.begin_segment(INITIAL.compression(), limits)).unwrap();
        let stats = block_on(storage.stats()).unwrap();
        assert_eq!(stats.capacity_bytes, 8192);
        assert_eq!(stats.records, 0);
        assert!(INITIAL.validate().is_ok());
    }
}
