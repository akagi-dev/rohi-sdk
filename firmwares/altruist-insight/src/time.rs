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

//! The wall clock synchronized from the SDK's default NTP servers.

use embassy_time::Delay;
use rohi_sdk::net::{IpBackend, NetworkHandle};
use rohi_sdk::ntp::{NtpConfig, NtpTimeSource};
use rohi_sdk::service::{
    EnumDescriptor, FieldDescriptor, Issue, IssueDescriptor, MAX_ISSUES, Service, ServiceSummary,
    Status, StatusWriter, WriteError,
};
use rohi_sdk::time::{EmbassyClock, SyncSchedule, Synchronizer, TimeConfig, TimeService, UnixTime};

use crate::RawMutex;

const fn parse_secs(text: &str) -> u64 {
    let bytes = text.as_bytes();
    let mut value = 0;
    let mut index = 0;
    while index < bytes.len() {
        assert!(bytes[index].is_ascii_digit());
        value = value * 10 + (bytes[index] - b'0') as u64;
        index += 1;
    }
    value
}

const BUILD_TIME: UnixTime = UnixTime::from_secs(parse_secs(env!("BUILD_TIMESTAMP")));
const _: () = assert!(BUILD_TIME.as_secs() >= 1_767_225_600);

/// Shared clock, initially unsynchronized.
pub static TIME: TimeService<EmbassyClock, RawMutex> =
    TimeService::new(EmbassyClock, TimeConfig::new(BUILD_TIME));

type Inner = TimeService<EmbassyClock, RawMutex>;

/// Status view of the shared clock.
pub struct TimeStatus;

impl Service for TimeStatus {
    const ID: u32 = <Inner as Service>::ID;
    const NAME: &'static str = <Inner as Service>::NAME;
}

impl Status for TimeStatus {
    const VERSION: u16 = <Inner as Status>::VERSION;
    const STATUS_SCHEMA: &'static [FieldDescriptor] = <Inner as Status>::STATUS_SCHEMA;
    const ENUMS: &'static [EnumDescriptor] = <Inner as Status>::ENUMS;
    const ISSUES: &'static [IssueDescriptor] = <Inner as Status>::ISSUES;
    const ESSENTIAL: bool = <Inner as Status>::ESSENTIAL;

    async fn summary(&self) -> ServiceSummary {
        Status::summary(&TIME).await
    }

    async fn issues(&self, out: &mut heapless::Vec<Issue, MAX_ISSUES>) {
        Status::issues(&TIME, out).await
    }

    async fn status(&self, out: &mut impl StatusWriter) -> Result<(), WriteError> {
        Status::status(&TIME, out).await
    }
}

/// Synchronizes the clock in the background, retrying failures with backoff.
pub async fn run<I: IpBackend>(network: NetworkHandle<'static, I>) -> ! {
    let source = NtpTimeSource::new(network, Delay, NtpConfig::default(), || TIME.pivot());
    Synchronizer::new(&TIME, source, Delay, SyncSchedule::DEFAULT)
        .run()
        .await
}
