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

//! Persistent configuration service.
//!
//! The [`ConfigStore`] on the configuration flash region has exactly one
//! owner: the [`ConfigOwner`] that the platform runs in its configuration task
//! (see [`ConfigOwner::run`]). Everything else (the
//! Wi-Fi boot logic today, the control layer later) talks to it through the
//! cloneable [`ConfigHandle`] and a bounded request channel, so nothing outside
//! this module touches the raw configuration flash and there is no global
//! mutable store.
//!
//! ```text
//! caller -> ConfigHandle -> requests (bounded) -> config task -> ConfigStore -> flash
//!        <-                 responses            <-
//! ```
//!
//! Feature code defines its own `ConfigSection` types and uses the typed
//! [`ConfigHandle::get`], [`ConfigHandle::set`] and [`ConfigHandle::remove`].
//! Committed-but-corrupted configuration never looks like an empty one: the
//! service then reports [`Unavailable`] for every request instead of pretending
//! nothing was provisioned. The only way out is the explicit, separate
//! [`StorageMaintenance::format_storage`]: it formats the region and the service
//! becomes ready with an empty store.
//!
//! There is deliberately no generic "erase every section" operation on
//! [`ConfigHandle`]: ordinary configuration maintenance (`remove` of one
//! section) must never touch unrelated or future protected sections such as an
//! identity. The full factory reset is an explicit operation of its
//! own, reached through the `system.factory_reset` action: [`StorageMaintenance::factory_reset`] formats the whole region.
//!
//! The published value is always `C::default() + firmware overrides + stored
//! user overrides` (see [`crate::bindings`], [`materialize`]), also for a section
//! that is not stored: a removal publishes the firmware overrides alone.
//!
//! Persistent configuration is *state*. The sections and their consumers are
//! listed once, by the [`firmware_configs!`](crate::firmware_configs)
//! declaration at the end of this module, with one [`crate::bindings`] binding
//! per section. After the owner task committed (or removed) a section it hands
//! the effective value to the consumer of its binding, synchronously, in the
//! same task step as the commit: the Wi-Fi manager gets the desired Wi-Fi and
//! IPv4 configuration, the shared location is updated for the telemetry frames
//! and the `location` service, the telemetry and NTP tasks are signalled and
//! restart with the new values, the identity updates the signer. A
//! restart-required section (`control`) is only published at boot: a later commit only
//! persists it, so it applies as a whole after a reboot. The `wireless` section is the one
//! exception: its Wi-Fi and IP fields apply right after a commit and only the BLE name, read
//! once when the peripheral starts, waits for a reboot; it is reported as restart-required. The same step,
//! with the same firmware overrides, runs once at boot for every section and
//! after a factory reset. There is no `.await` between commit and
//! publication, so a caller that is cancelled while waiting for the response
//! cannot leave a stored configuration unknown to the runtime.
//!
//! Flash erase and programming are synchronous. On the ESP, the `esp-hal` flash driver runs
//! them in a critical section with the flash cache disabled, so an update stalls
//! the whole CPU (each 4 KiB sector erase takes tens of milliseconds), not only
//! this task. Another executor or priority would not help; configuration
//! updates are rare and must not be issued from timing-critical paths.
//!
//! The owner is generic over the [`ConfigStorage`] backend, so the same logic
//! runs on the ESP flash and on the file-backed flash of the `std` platform.
//! The backend error is erased into a [`StorageFault`] at the owner boundary,
//! which keeps [`ConfigHandle`] and everything that holds it non-generic.

use core::fmt;
use core::sync::atomic::{AtomicU32, Ordering};

/// Sensors expected by this firmware, independent of runtime detection.
#[cfg(any(not(feature = "std"), feature = "sensor-simulator"))]
pub const SENSOR_INVENTORY: &[rohi_sdk::sensors::SensorKind] = &[
    rohi_sdk::sensors::SensorKind::Scd4x,
    rohi_sdk::sensors::SensorKind::Bme680,
];

/// The host firmware without simulated sensors expects no sensors.
#[cfg(all(feature = "std", not(feature = "sensor-simulator")))]
pub const SENSOR_INVENTORY: &[rohi_sdk::sensors::SensorKind] = &[];

use embassy_sync::channel::Channel;
use embassy_sync::mutex::Mutex;
use heapless::String;
use log::{error, info, warn};
use rohi_sdk::config::{
    ConfigError, ConfigOpenState, ConfigSection, ConfigStorage, ConfigStore, Corruption,
    EncodeError, HasOverrides, MAX_SECTION_PAYLOAD, SectionError, SectionId, materialize,
};

use rohi_sdk::service::{
    Config, ConfigError as RegistryError, ConfigRegistry, FactoryReset, Mutation, Patched,
    SectionInfo, SectionSchema, SectionValues,
};

#[cfg(any(feature = "std-ws", feature = "esp"))]
use crate::bindings::ControlBinding;
use crate::bindings::{
    Binding, ConfigRuntime, IdentityBinding, LocationBinding, LoggingBinding, PrivateBinding,
    TimeBinding, WirelessBinding, WsPskBinding,
};
use crate::connectivity::ConnectivityBinding;
use crate::tasks::RawMutex;
use crate::telemetry::TelemetryBinding;

/// The section that keeps the boot counter: four little-endian bytes. It is no
/// configuration of a service: nothing registers or shows it, the `system`
/// status reports its value.
const BOOT_COUNT_ID: SectionId = SectionId::from_name("BootCount");
const BOOT_COUNT_VERSION: u16 = 1;

/// Starts of the device, this one included; 0 until the owner has counted it.
static BOOT_COUNT: AtomicU32 = AtomicU32::new(0);

/// How many times the device has started, counting this start; `None` when
/// the configuration storage could not be read at boot.
///
/// The configuration owner increments and stores it in
/// [`ConfigOwner::publish_boot`], once per start, and keeps it across a factory
/// reset, so no two starts share a value. It is the `boot_count` of the
/// `system` status. It is not the session of the log tail, which must not
/// depend on storage that can fail (see `crate::logging`).
pub fn boot_count() -> Option<u32> {
    match BOOT_COUNT.load(Ordering::Relaxed) {
        0 => None,
        count => Some(count),
    }
}

// Counts this start. A counter that cannot be read starts again from 1, which
// can repeat an earlier value; the log tail does not use it (its session is a
// fresh token of every start), so nothing but the reported number is affected.
fn count_boot<S: ConfigStorage>(store: &mut ConfigStore<S>)
where
    S::Error: fmt::Debug,
{
    let mut bytes = [0u8; 4];
    let previous = match store.read_raw(BOOT_COUNT_ID, &mut bytes) {
        Ok(Some(info)) if info.version == BOOT_COUNT_VERSION && info.length == bytes.len() => {
            u32::from_le_bytes(bytes)
        }
        Ok(_) => 0,
        Err(error) => {
            warn_boot_count("read", &error);
            0
        }
    };
    let count = previous.saturating_add(1);
    BOOT_COUNT.store(count, Ordering::Relaxed);
    keep_boot_count(store);
}

// Writes the counter of this start into a store that was just formatted or
// counted.
fn keep_boot_count<S: ConfigStorage>(store: &mut ConfigStore<S>)
where
    S::Error: fmt::Debug,
{
    let Some(count) = boot_count() else {
        return;
    };
    if let Err(error) = store.set_raw(BOOT_COUNT_ID, BOOT_COUNT_VERSION, &count.to_le_bytes()) {
        warn_boot_count("write", &error);
    }
}

#[cold]
#[inline(never)]
fn warn_boot_count(what: &str, error: &dyn fmt::Debug) {
    warn!(target: "config", "Boot counter {what} failed ({error:?})");
}

/// A failure of the storage backend, as text: the backend error type does not
/// leak into the runtime API.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StorageFault(String<48>);

impl StorageFault {
    fn of(error: &dyn fmt::Debug) -> Self {
        use fmt::Write as _;
        let mut text = String::new();
        // A message that does not fit is cut, never dropped.
        let _ = write!(text, "{error:?}");
        Self(text)
    }

    /// The backend error, as its `Debug` text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A configuration store error with the backend error erased.
pub type StoreFailure = ConfigError<StorageFault>;

/// Erases the backend error of `error`.
fn erase<E: fmt::Debug>(error: ConfigError<E>) -> StoreFailure {
    match error {
        ConfigError::Storage(error) => ConfigError::Storage(StorageFault::of(&error)),
        ConfigError::Section(error) => ConfigError::Section(error),
        ConfigError::InvalidStorage(reason) => ConfigError::InvalidStorage(reason),
        ConfigError::CorruptStorage(reason) => ConfigError::CorruptStorage(reason),
        ConfigError::SectionTooLarge { id, len, max } => {
            ConfigError::SectionTooLarge { id, len, max }
        }
        ConfigError::StorageFull => ConfigError::StorageFull,
        ConfigError::TooManySections => ConfigError::TooManySections,
        ConfigError::EncodeMismatch { id } => ConfigError::EncodeMismatch { id },
        ConfigError::VerifyFailed => ConfigError::VerifyFailed,
        ConfigError::Encode(error) => ConfigError::Encode(error),
        ConfigError::BufferTooSmall { required } => ConfigError::BufferTooSmall { required },
    }
}

/// Why the configuration store is not usable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Unavailable {
    /// The configuration region is missing or unusable (on the ESP: a wrong
    /// partition table), with the reason.
    Partition(&'static str),
    /// The store could not be opened. [`ConfigError::CorruptStorage`] means
    /// committed configuration exists but no slot is valid.
    Open(StoreFailure),
}

impl Unavailable {
    /// `true` if committed configuration exists but is unreadable.
    pub fn is_corrupt(&self) -> bool {
        matches!(self, Self::Open(ConfigError::CorruptStorage(_)))
    }

    /// The corruption reason, if the flash holds corrupted configuration.
    pub fn corruption(&self) -> Option<Corruption> {
        match self {
            Self::Open(ConfigError::CorruptStorage(reason)) => Some(*reason),
            _ => None,
        }
    }
}

impl fmt::Display for Unavailable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Partition(reason) => write!(f, "configuration partition: {reason}"),
            Self::Open(error) => write!(f, "{error}"),
        }
    }
}

/// State of the configuration store as seen by the runtime.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConfigStatus {
    /// The store is serving requests; the current [`ConfigStore::state`].
    Ready(ConfigOpenState),
    /// Every request but [`StorageMaintenance::format_storage`] fails with
    /// [`ServiceError::Unavailable`].
    Unavailable(Unavailable),
}

/// Failure of a configuration request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ServiceError {
    Unavailable(Unavailable),
    /// [`StorageMaintenance::format_storage`] refused: the store is healthy.
    StorageHealthy,
    Store(StoreFailure),
    /// The stored section could not be decoded into the requested type.
    Section(SectionError),
    /// The value could not be encoded into a section payload.
    Encode(EncodeError),
    /// The owner task answered another request than the one asked; never
    /// expected, reported instead of trusting the answer.
    Protocol,
}

impl fmt::Display for ServiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable(reason) => write!(f, "configuration unavailable: {reason}"),
            Self::StorageHealthy => f.write_str("configuration storage is healthy, not formatting"),
            Self::Store(error) => write!(f, "{error}"),
            Self::Section(error) => write!(f, "{error}"),
            Self::Encode(error) => write!(f, "{error}"),
            Self::Protocol => f.write_str("configuration owner answered another request"),
        }
    }
}

/// An encoded section payload crossing the request channel.
#[derive(Clone)]
struct Blob {
    version: u16,
    len: usize,
    bytes: [u8; MAX_SECTION_PAYLOAD],
}

impl Blob {
    const fn empty() -> Self {
        Self {
            version: 0,
            len: 0,
            bytes: [0; MAX_SECTION_PAYLOAD],
        }
    }

    fn payload(&self) -> &[u8] {
        &self.bytes[..self.len]
    }
}

// Boxing is not an option without a heap; the channels hold one message each.
#[allow(clippy::large_enum_variant)]
enum Command {
    Status,
    Get(SectionId),
    Set { id: SectionId, blob: Blob },
    Remove(SectionId),
    FormatStorage,
    FactoryReset,
}

#[allow(clippy::large_enum_variant)]
enum Outcome {
    Status(ConfigStatus),
    Section(Blob),
    NotFound,
    Done,
    Failed(ServiceError),
}

struct Request {
    seq: u32,
    command: Command,
}

struct Response {
    seq: u32,
    outcome: Outcome,
}

/// The request channel pair and the lock serializing callers.
///
/// Statics only exist to give the owner task and the handles a common place;
/// the store itself lives in the task.
pub struct ConfigService {
    requests: Channel<RawMutex, Request, 1>,
    responses: Channel<RawMutex, Response, 1>,
    /// Held for the whole call; the value numbers the requests so that the
    /// response of an abandoned call is never mistaken for a later one.
    call: Mutex<RawMutex, u32>,
}

impl ConfigService {
    const fn new() -> Self {
        Self {
            requests: Channel::new(),
            responses: Channel::new(),
            call: Mutex::new(0),
        }
    }
}

static SERVICE: ConfigService = ConfigService::new();

/// Cloneable handle to the configuration owner task.
#[derive(Clone, Copy)]
pub struct ConfigHandle {
    service: &'static ConfigService,
}

impl ConfigHandle {
    async fn call(&self, command: Command) -> Outcome {
        let mut seq = self.service.call.lock().await;
        *seq = seq.wrapping_add(1);
        let seq = *seq;
        self.service.requests.send(Request { seq, command }).await;
        loop {
            let response = self.service.responses.receive().await;
            if response.seq == seq {
                return response.outcome;
            }
        }
    }

    /// State of the store, for diagnostics and policy decisions.
    pub async fn status(&self) -> ConfigStatus {
        match self.call(Command::Status).await {
            Outcome::Status(status) => status,
            _ => ConfigStatus::Unavailable(Unavailable::Partition(
                "configuration owner answered another request",
            )),
        }
    }

    /// Loads section `T`, `None` if it was never stored.
    pub async fn get<T: ConfigSection>(&self) -> Result<Option<T>, ServiceError> {
        match self.call(Command::Get(T::ID)).await {
            Outcome::Section(blob) => T::decode_versioned(blob.version, blob.payload())
                .map(Some)
                .map_err(ServiceError::Section),
            Outcome::NotFound => Ok(None),
            Outcome::Failed(error) => Err(error),
            _ => Err(ServiceError::Protocol),
        }
    }

    /// Stores `value`, replacing the previous section `T`.
    ///
    /// Cancellation: dropping the future before the request is queued leaves
    /// the store unchanged; afterwards the owner task still commits it (and
    /// publishes a `NetworkConfig` to the Wi-Fi runtime), so the operation is
    /// logically completed and the caller only misses the result.
    pub async fn set<T: ConfigSection>(&self, value: &T) -> Result<(), ServiceError> {
        let mut blob = Blob::empty();
        blob.version = T::VERSION;
        blob.len = rohi_sdk::config::encode_to_slice(value, &mut blob.bytes)
            .map_err(ServiceError::Encode)?;
        let command = Command::Set { id: T::ID, blob };
        match self.call(command).await {
            Outcome::Done => Ok(()),
            Outcome::Failed(error) => Err(error),
            _ => Err(ServiceError::Protocol),
        }
    }

    /// Removes section `T`; a no-op if it is absent.
    ///
    /// Cancellation: same as [`ConfigHandle::set`].
    pub async fn remove<T: ConfigSection>(&self) -> Result<(), ServiceError> {
        match self.call(Command::Remove(T::ID)).await {
            Outcome::Done => Ok(()),
            Outcome::Failed(error) => Err(error),
            _ => Err(ServiceError::Protocol),
        }
    }
}

/// Low-level operations on the whole configuration storage: recovery of
/// unusable storage and factory reset.
///
/// Kept apart from [`ConfigHandle`] on purpose: they are not configuration
/// mutations of one section and must not be reachable from ordinary section
/// maintenance.
#[derive(Clone, Copy)]
pub struct StorageMaintenance {
    service: &'static ConfigService,
}

impl StorageMaintenance {
    /// Formats the configuration region of an unavailable (corrupt or
    /// unreadable) store, discarding everything in it; the service then becomes
    /// ready with an empty store.
    ///
    /// A ready store is never touched: this fails with
    /// [`ServiceError::StorageHealthy`]. A missing partition cannot be
    /// formatted and fails with [`ServiceError::Unavailable`].
    pub async fn format_storage(&self) -> Result<(), ServiceError> {
        let handle = ConfigHandle {
            service: self.service,
        };
        match handle.call(Command::FormatStorage).await {
            Outcome::Done => Ok(()),
            Outcome::Failed(error) => Err(error),
            _ => Err(ServiceError::Protocol),
        }
    }

    /// Factory reset: formats the configuration region whatever its state,
    /// healthy or not, and returns every runtime consumer (Wi-Fi, identity,
    /// connectivity, NTP, location) to its defaults in the same step.
    ///
    /// Everything is discarded: the sections of this firmware, the identity,
    /// sections it does not know and the generation counter. Only the boot
    /// counter (see [`boot_count`]) is written again, so that it only grows. A
    /// missing partition cannot be formatted and fails with
    /// [`ServiceError::Unavailable`].
    pub async fn factory_reset(&self) -> Result<(), ServiceError> {
        let handle = ConfigHandle {
            service: self.service,
        };
        match handle.call(Command::FactoryReset).await {
            Outcome::Done => Ok(()),
            Outcome::Failed(error) => Err(error),
            _ => Err(ServiceError::Protocol),
        }
    }
}

/// A registry of config sections plus the factory reset of the storage behind
/// them, which formats the whole region: this also removes the identity and
/// sections this firmware does not know. Only the boot counter is written
/// again afterwards, so that it only grows; the format already left every
/// section at its firmware defaults and the owner published them. Everything else is delegated to the
/// sections.
pub struct StorageConfig<R: 'static> {
    sections: &'static R,
    storage: StorageMaintenance,
}

impl<R> StorageConfig<R> {
    /// The `sections` with the factory reset of `storage`.
    pub const fn new(sections: &'static R, storage: StorageMaintenance) -> Self {
        Self { sections, storage }
    }
}

// Both parts are shared references or handles, so a copy is another view of
// the same storage; the derive would demand `R: Copy`.
impl<R> Clone for StorageConfig<R> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<R> Copy for StorageConfig<R> {}

impl<R: ConfigRegistry> ConfigRegistry for StorageConfig<R> {
    fn section_count(&self) -> usize {
        self.sections.section_count()
    }

    fn section_info(&self, index: usize) -> Option<SectionInfo> {
        self.sections.section_info(index)
    }

    fn schema(&self, section: u64) -> Option<SectionSchema> {
        self.sections.schema(section)
    }

    async fn get(&self, section: u64) -> Result<SectionValues, RegistryError> {
        self.sections.get(section).await
    }

    async fn patch(
        &self,
        section: u64,
        mutations: &[Mutation],
        dry_run: bool,
    ) -> Result<Patched, RegistryError> {
        self.sections.patch(section, mutations, dry_run).await
    }

    async fn reset(&self, section: u64, dry_run: bool) -> Result<Patched, RegistryError> {
        self.sections.reset(section, dry_run).await
    }

    fn restart_required(&self) -> bool {
        self.sections.restart_required()
    }

    async fn factory_reset(&self) -> Result<FactoryReset, RegistryError> {
        self.storage
            .factory_reset()
            .await
            .map_err(|error| match error {
                ServiceError::Unavailable(_) => RegistryError::Unavailable,
                _ => RegistryError::Internal,
            })?;
        Ok(FactoryReset {
            restart_required: self.sections.restart_required(),
        })
    }
}

/// Owns the [`ConfigStore`] on `S` and answers the requests of the
/// [`ConfigHandle`]s, one at a time.
///
/// Build it with [`ConfigOwner::open`] (or [`ConfigOwner::unavailable`] when
/// the platform has no usable region), publish the boot state with
/// [`ConfigOwner::publish_boot`] and then move it into the configuration task
/// that calls [`ConfigOwner::run`]. An Embassy task cannot be generic, so each
/// platform declares its own task around the owner of its storage.
#[allow(clippy::large_enum_variant)]
pub enum ConfigOwner<S: ConfigStorage> {
    Ready(ConfigStore<S>),
    /// The storage is kept whenever the region exists, so that
    /// the storage can be formatted by [`StorageMaintenance::format_storage`].
    Unavailable {
        reason: Unavailable,
        storage: Option<S>,
    },
}

impl<S: ConfigStorage> ConfigOwner<S>
where
    S::Error: fmt::Debug,
{
    /// The owner of a configuration region that cannot be used at all: every
    /// request fails with [`ServiceError::Unavailable`] and there is nothing
    /// to format.
    pub fn unavailable(reason: &'static str) -> Self {
        error!("Configuration region unavailable: {}", reason);
        Self::Unavailable {
            reason: Unavailable::Partition(reason),
            storage: None,
        }
    }

    /// Opens the store on `storage`. Corrupted committed configuration does
    /// not stop the firmware: the owner then answers every request with
    /// [`ServiceError::Unavailable`], so that corruption is never mistaken
    /// for an empty (unprovisioned) configuration; [`maintenance`] can format
    /// it.
    pub fn open(storage: S) -> Self {
        let store = match ConfigStore::try_open(storage) {
            Ok(store) => store,
            Err(failure) => {
                match &failure.error {
                    ConfigError::CorruptStorage(reason) => error!(
                        "Configuration is CORRUPT ({}): committed data exists but is unreadable, \
                         not treating it as empty (format_storage recovers it)",
                        reason
                    ),
                    error => error!("Configuration store unavailable: {}", error),
                }
                return Self::Unavailable {
                    reason: Unavailable::Open(erase(failure.error)),
                    storage: Some(failure.storage),
                };
            }
        };
        match store.open_state() {
            ConfigOpenState::Empty => warn!("Configuration: empty"),
            ConfigOpenState::Valid => info!(
                "Configuration: {} section(s), generation {}",
                store.section_count(),
                store.generation().unwrap_or(0),
            ),
            ConfigOpenState::Recovered => warn!(
                "Configuration: ignored a damaged slot, using generation {} (slot {}), \
                 {} section(s); a lost newer update cannot be ruled out",
                store.generation().unwrap_or(0),
                store.active_slot().unwrap_or(0),
                store.section_count()
            ),
        }
        Self::Ready(store)
    }

    /// Publishes every section to its consumer from the stored overrides or
    /// the firmware policy, so that the consumers never read the store
    /// themselves at start. Call it once, before [`run`](Self::run).
    pub fn publish_boot(&mut self, runtime: &ConfigRuntime) {
        publish_boot(
            match self {
                Self::Ready(store) => Some(store),
                Self::Unavailable { .. } => None,
            },
            runtime,
        );
        if let Self::Ready(store) = self {
            count_boot(store);
        }
    }

    /// Answers the requests of the [`ConfigHandle`]s, one at a time; never
    /// returns.
    ///
    /// Cancellation: the owner only awaits the request and the response
    /// channels; every request is handled to completion once received.
    pub async fn run(&mut self, runtime: &ConfigRuntime) -> ! {
        let service = &SERVICE;
        loop {
            let Request { seq, command } = service.requests.receive().await;
            let outcome = self.handle(command, runtime);
            service.responses.send(Response { seq, outcome }).await;
        }
    }

    fn handle(&mut self, command: Command, runtime: &ConfigRuntime) -> Outcome {
        if let Command::FormatStorage = command {
            return self.format_storage(runtime);
        }
        if let Command::FactoryReset = command {
            return self.factory_reset(runtime);
        }
        match self {
            Self::Unavailable { reason, .. } => match command {
                Command::Status => Outcome::Status(ConfigStatus::Unavailable(reason.clone())),
                _ => Outcome::Failed(ServiceError::Unavailable(reason.clone())),
            },
            Self::Ready(store) => match command {
                Command::Status => Outcome::Status(ConfigStatus::Ready(store.state())),
                Command::Get(id) => {
                    let mut blob = Blob::empty();
                    match store.read_raw(id, &mut blob.bytes) {
                        Ok(Some(info)) => {
                            blob.version = info.version;
                            blob.len = info.length;
                            Outcome::Section(blob)
                        }
                        Ok(None) => Outcome::NotFound,
                        Err(error) => Outcome::Failed(ServiceError::Store(erase(error))),
                    }
                }
                Command::Set { id, blob } => {
                    match store.set_raw(id, blob.version, blob.payload()) {
                        Ok(()) => {
                            publish_section(runtime, id, Some(&blob), false);
                            Outcome::Done
                        }
                        Err(error) => self.mutation_failure(runtime, id, error),
                    }
                }
                Command::Remove(id) => match store.remove_raw(id) {
                    Ok(()) => {
                        publish_section(runtime, id, None, false);
                        Outcome::Done
                    }
                    Err(error) => self.mutation_failure(runtime, id, error),
                },
                // Answered above.
                Command::FormatStorage | Command::FactoryReset => {
                    Outcome::Failed(ServiceError::Protocol)
                }
            },
        }
    }

    fn mutation_failure(
        &mut self,
        runtime: &ConfigRuntime,
        id: SectionId,
        error: ConfigError<S::Error>,
    ) -> Outcome {
        let recover = matches!(
            error,
            ConfigError::Storage(_) | ConfigError::VerifyFailed | ConfigError::CorruptStorage(_)
        );
        let error = erase(error);
        if recover {
            self.recover_section(runtime, id);
        }
        Outcome::Failed(ServiceError::Store(error))
    }

    fn recover_section(&mut self, runtime: &ConfigRuntime, id: SectionId) {
        let taken = core::mem::replace(
            self,
            Self::Unavailable {
                reason: Unavailable::Partition("being reopened"),
                storage: None,
            },
        );
        let Self::Ready(store) = taken else {
            *self = taken;
            return;
        };
        *self = Self::open(store.into_storage());
        if let Self::Ready(store) = self {
            let mut blob = Blob::empty();
            match store.read_raw(id, &mut blob.bytes) {
                Ok(Some(info)) => {
                    blob.version = info.version;
                    blob.len = info.length;
                    publish_section(runtime, id, Some(&blob), false);
                }
                Ok(None) => publish_section(runtime, id, None, false),
                Err(error) => {
                    let reason = Unavailable::Open(erase(error));
                    let taken = core::mem::replace(
                        self,
                        Self::Unavailable {
                            reason: reason.clone(),
                            storage: None,
                        },
                    );
                    if let Self::Ready(store) = taken {
                        *self = Self::Unavailable {
                            reason,
                            storage: Some(store.into_storage()),
                        };
                    }
                }
            }
        }
    }

    /// Formats the region whatever its state, then returns the runtime to the
    /// defaults. Unlike [`Self::format_storage`] it also acts on a healthy
    /// store, so it erases the identity and sections unknown to this firmware.
    fn factory_reset(&mut self, runtime: &ConfigRuntime) -> Outcome {
        // Every path below puts a real state back.
        let taken = core::mem::replace(
            self,
            Self::Unavailable {
                reason: Unavailable::Partition("being formatted"),
                storage: None,
            },
        );
        let raw = match taken {
            Self::Ready(store) => store.into_storage(),
            Self::Unavailable {
                storage: Some(raw), ..
            } => raw,
            Self::Unavailable {
                reason,
                storage: None,
            } => {
                let error = ServiceError::Unavailable(reason.clone());
                *self = Self::Unavailable {
                    reason,
                    storage: None,
                };
                return Outcome::Failed(error);
            }
        };
        match ConfigStore::format(raw) {
            Ok(mut store) => {
                warn!("Configuration: factory reset, region formatted");
                keep_boot_count(&mut store);
                *self = Self::Ready(store);
                publish_factory_reset(runtime);
                Outcome::Done
            }
            Err(failure) => {
                error!("Configuration: factory reset failed: {}", failure.error);
                let error = erase(failure.error);
                *self = Self::Unavailable {
                    reason: Unavailable::Open(error.clone()),
                    storage: Some(failure.storage),
                };
                Outcome::Failed(ServiceError::Store(error))
            }
        }
    }

    /// The recovered store is empty, which the runtime learns here: an identity
    /// that was unreadable at boot is now known to be absent. A
    /// section that is only applied at boot (`control`) is not published, as after any commit.
    fn format_storage(&mut self, runtime: &ConfigRuntime) -> Outcome {
        match self {
            Self::Ready(_) => Outcome::Failed(ServiceError::StorageHealthy),
            Self::Unavailable { reason, storage } => {
                let Some(raw) = storage.take() else {
                    return Outcome::Failed(ServiceError::Unavailable(reason.clone()));
                };
                match ConfigStore::format(raw) {
                    Ok(mut store) => {
                        warn!("Configuration: region formatted, previous configuration discarded");
                        keep_boot_count(&mut store);
                        *self = Self::Ready(store);
                        publish_factory_reset(runtime);
                        Outcome::Done
                    }
                    Err(failure) => {
                        error!("Configuration: format failed: {}", failure.error);
                        *storage = Some(failure.storage);
                        Outcome::Failed(ServiceError::Store(erase(failure.error)))
                    }
                }
            }
        }
    }
}

/// Handle to the configuration owner, see [`ConfigOwner`]. The only way to
/// reach the configuration.
pub fn handle() -> ConfigHandle {
    ConfigHandle { service: &SERVICE }
}

/// Handle for recovering unusable configuration storage, see
/// [`StorageMaintenance`]. Not part of the normal runtime API.
pub fn maintenance() -> StorageMaintenance {
    StorageMaintenance { service: &SERVICE }
}

/// The persisted section of binding `B`: the id of its overrides.
pub(crate) const fn managed_id<B: Binding>() -> u64 {
    <<B::Config as HasOverrides>::Overrides as ConfigSection>::ID.0
}

fn section_id<B: Binding>() -> SectionId {
    SectionId(managed_id::<B>())
}

const fn private_id<B: PrivateBinding>() -> u64 {
    <B::Section as ConfigSection>::ID.0
}

/// Whether no id appears twice. A clash would make one section's commit
/// publish to another's consumer.
const fn ids_are_unique(ids: &[u64]) -> bool {
    let mut index = 0;
    while index < ids.len() {
        let mut other = 0;
        while other < index {
            if ids[index] == ids[other] {
                return false;
            }
            other += 1;
        }
        index += 1;
    }
    true
}

/// Publishes a committed (`Some`) or removed (`None`) managed section: the
/// defaults, the firmware overrides and the user overrides of `blob`, handed to
/// the consumer of `B`. Synchronous on purpose, see the module documentation.
///
/// A restart-required section is only published at `boot`; a later commit
/// is only persisted, unless the binding applies part of it live
/// ([`Binding::PUBLISH_LIVE`]). At boot an
/// unusable stored value falls back to the firmware policy: the consumer must
/// get a value to start with, and the stored section stays untouched for the
/// user to fix.
fn publish_managed<B: Binding>(runtime: &ConfigRuntime, blob: Option<&Blob>, boot: bool) {
    if !boot && !B::PUBLISH_LIVE {
        return;
    }
    match effective::<B::Config>(blob, B::firmware_overrides) {
        Ok(config) => publish_effective::<B>(runtime, &config, boot),
        Err(error) => {
            warn!(
                "{}: stored configuration cannot be decoded: {}",
                <B::Config as Config>::NAME,
                error
            );
            if boot {
                publish_effective::<B>(runtime, &B::firmware_only(), true);
            }
        }
    }
}

/// Hands `config` to the consumer of `B`; at `boot` also the part that is read
/// once, when the consumer starts.
fn publish_effective<B: Binding>(runtime: &ConfigRuntime, config: &B::Config, boot: bool) {
    if boot {
        B::publish_boot(runtime, config);
    }
    B::publish(runtime, config);
}

/// Publishes a committed (`Some`) or removed (`None`) private section.
fn publish_private<B: PrivateBinding>(blob: Option<&Blob>) {
    match blob {
        None => B::publish(None),
        Some(blob) => match B::Section::decode_versioned(blob.version, blob.payload()) {
            Ok(section) => B::publish(Some(&section)),
            Err(error) => warn!("Committed private section cannot be decoded: {}", error),
        },
    }
}

/// Reads the section of `B` at boot and publishes it. Missing, stored and
/// unreadable are three different states: a missing section is the firmware
/// policy, a stored one is applied, an unreadable one logs and also gets the
/// firmware policy (see [`publish_managed`]).
fn boot_managed<B: Binding, S: ConfigStorage>(store: &mut ConfigStore<S>, runtime: &ConfigRuntime)
where
    S::Error: fmt::Debug,
{
    let mut blob = Blob::empty();
    match store.read_raw(section_id::<B>(), &mut blob.bytes) {
        Ok(Some(info)) => {
            blob.version = info.version;
            blob.len = info.length;
            publish_managed::<B>(runtime, Some(&blob), true);
        }
        Ok(None) => publish_managed::<B>(runtime, None, true),
        Err(error) => {
            warn!(
                "{}: configuration unreadable, using the firmware policy: {}",
                <B::Config as Config>::NAME,
                error
            );
            publish_managed::<B>(runtime, None, true);
        }
    }
}

/// [`boot_managed`] for a private section; an unreadable one is reported to
/// the binding, which must not treat it as missing.
fn boot_private<B: PrivateBinding, S: ConfigStorage>(store: &mut ConfigStore<S>)
where
    S::Error: fmt::Debug,
{
    let mut blob = Blob::empty();
    match store.read_raw(SectionId(private_id::<B>()), &mut blob.bytes) {
        Ok(Some(info)) => {
            blob.version = info.version;
            blob.len = info.length;
            match B::Section::decode_versioned(blob.version, blob.payload()) {
                Ok(section) => B::publish(Some(&section)),
                Err(error) => B::unreadable(&error),
            }
        }
        Ok(None) => B::publish(None),
        Err(error) => B::unreadable(&error),
    }
}

/// The effective configuration of a committed (or removed) section: the
/// defaults, the `firmware` overrides and the stored user overrides. A removed
/// section (`None`) has no user overrides.
fn effective<C: HasOverrides + Default>(
    blob: Option<&Blob>,
    firmware: fn() -> C::Overrides,
) -> Result<C, SectionError> {
    let user = match blob {
        Some(blob) => C::Overrides::decode_versioned(blob.version, blob.payload())?,
        None => C::Overrides::default(),
    };
    Ok(materialize(&firmware(), &user))
}

// The `control` section exists only where there is a WebSocket endpoint to configure.
#[cfg(any(feature = "std-ws", feature = "esp"))]
crate::firmware_configs! {
    managed WirelessBinding, LocationBinding, TimeBinding, LoggingBinding, ControlBinding;
    private IdentityBinding, TelemetryBinding, ConnectivityBinding, WsPskBinding
}

#[cfg(not(any(feature = "std-ws", feature = "esp")))]
crate::firmware_configs! {
    managed WirelessBinding, LocationBinding, TimeBinding, LoggingBinding;
    private IdentityBinding, TelemetryBinding, ConnectivityBinding, WsPskBinding
}

#[cfg(all(test, feature = "std"))]
mod tests {
    use super::*;
    use core::sync::atomic::{AtomicU8, Ordering};
    use rohi_sdk::config::{COMMIT_WORD, MemoryError, MemoryStorage, Override, encode_to_slice};
    use rohi_sdk::logging::{LoggingConfig, LoggingOverrides};
    use std::sync::Arc;

    struct FaultStorage {
        inner: MemoryStorage<8192>,
        fault: Arc<AtomicU8>,
    }

    impl ConfigStorage for FaultStorage {
        type Error = MemoryError;
        const ERASE_SIZE: usize = 4096;
        const WRITE_SIZE: usize = 4;

        fn capacity(&self) -> usize {
            self.inner.capacity()
        }

        fn read(&mut self, offset: usize, output: &mut [u8]) -> Result<(), Self::Error> {
            if self.fault.load(Ordering::SeqCst) == 4 {
                return Err(MemoryError::Injected);
            }
            self.inner.read(offset, output)
        }

        fn write(&mut self, offset: usize, data: &[u8]) -> Result<(), Self::Error> {
            let fault = self.fault.load(Ordering::SeqCst);
            if data == COMMIT_WORD.to_le_bytes() && fault == 1 {
                self.fault.store(0, Ordering::SeqCst);
                return Err(MemoryError::Injected);
            }
            self.inner.write(offset, data)?;
            if data == COMMIT_WORD.to_le_bytes() && (fault == 2 || fault == 3) {
                self.fault
                    .store(if fault == 3 { 4 } else { 0 }, Ordering::SeqCst);
                return Err(MemoryError::Injected);
            }
            Ok(())
        }

        fn erase(&mut self, offset: usize, len: usize) -> Result<(), Self::Error> {
            self.inner.erase(offset, len)
        }
    }

    static PUBLISHED: AtomicU32 = AtomicU32::new(0);

    fn record_logging(config: LoggingConfig) {
        PUBLISHED.store(config.flush_interval_ms, Ordering::SeqCst);
    }

    fn logging_command(flush_interval_ms: u32) -> Command {
        let value = LoggingOverrides {
            flush_interval_ms: Override::Value(flush_interval_ms),
            ..Default::default()
        };
        let mut blob = Blob::empty();
        blob.version = LoggingOverrides::VERSION;
        blob.len = encode_to_slice(&value, &mut blob.bytes).unwrap();
        Command::Set {
            id: LoggingOverrides::ID,
            blob,
        }
    }

    #[test]
    fn failed_commits_reopen_and_publish_only_the_committed_value() {
        let fault = Arc::new(AtomicU8::new(0));
        let mut owner = ConfigOwner::open(FaultStorage {
            inner: MemoryStorage::new(),
            fault: fault.clone(),
        });
        let runtime = ConfigRuntime::new(crate::net::handle(), record_logging);

        assert!(matches!(
            owner.handle(logging_command(20_000), &runtime),
            Outcome::Done
        ));
        assert_eq!(PUBLISHED.load(Ordering::SeqCst), 20_000);

        fault.store(1, Ordering::SeqCst);
        assert!(matches!(
            owner.handle(logging_command(30_000), &runtime),
            Outcome::Failed(_)
        ));
        assert_eq!(PUBLISHED.load(Ordering::SeqCst), 20_000);

        fault.store(2, Ordering::SeqCst);
        assert!(matches!(
            owner.handle(logging_command(30_000), &runtime),
            Outcome::Failed(_)
        ));
        assert_eq!(PUBLISHED.load(Ordering::SeqCst), 30_000);

        fault.store(2, Ordering::SeqCst);
        assert!(matches!(
            owner.handle(Command::Remove(LoggingOverrides::ID), &runtime),
            Outcome::Failed(_)
        ));
        assert_eq!(
            PUBLISHED.load(Ordering::SeqCst),
            LoggingBinding::firmware_only().flush_interval_ms
        );

        fault.store(3, Ordering::SeqCst);
        assert!(matches!(
            owner.handle(logging_command(40_000), &runtime),
            Outcome::Failed(_)
        ));
        assert!(matches!(
            owner,
            ConfigOwner::Unavailable {
                storage: Some(_),
                ..
            }
        ));
        assert_eq!(
            PUBLISHED.load(Ordering::SeqCst),
            LoggingBinding::firmware_only().flush_interval_ms
        );
    }
}
