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
use embassy_sync::mutex::Mutex;
use rohi_sdk::config::{ConfigSection, ConfigStorage, ConfigStore, materialize};
use rohi_sdk::identity::{Identity, IdentityStore, IdentityStoreError, PublicKey};
use rohi_sdk::logging::{LoggingConfig, LoggingOverrides};
use rohi_sdk::net::{BleSettings, WifiHandle, WifiShared, WirelessConfig, WirelessOverrides};
use rohi_sdk::service::{
    Config, ConfigError, ConfigRegistry, FactoryReset, Mutation, Patched, Section, SectionInfo,
    SectionSchema, SectionStore, SectionValues, StoreError,
};

use crate::{RawMutex, logging};

/// Sensors expected by Insight, independent of runtime detection.
pub const SENSOR_INVENTORY: &[rohi_sdk::sensors::SensorKind] = &[
    rohi_sdk::sensors::SensorKind::Scd4x,
    rohi_sdk::sensors::SensorKind::Bme680,
];

enum State<S: ConfigStorage> {
    Ready(ConfigStore<S>),
    Failed(S),
    Missing,
}

/// Owns the configuration region and atomically publishes committed settings.
///
/// The lock is async, but flash operations and publication are synchronous
/// inside it. Cancellation cannot separate a successful commit from publication.
/// After a failed commit the store is reopened and its effective settings
/// republished; an unreadable store is quarantined and runtime defaults apply.
/// A corrupt region remains unavailable until an explicit factory reset.
pub struct Configuration<S: ConfigStorage> {
    state: Mutex<RawMutex, State<S>>,
    publish: fn(LoggingConfig),
    wifi: WifiShared<RawMutex>,
    ble: BleSettings,
}

impl<S: ConfigStorage> Configuration<S>
where
    S::Error: Debug,
{
    /// Opens storage, retaining failed media for explicit factory reset.
    ///
    /// `None` represents an absent partition. Unavailable or invalid settings
    /// publish the firmware defaults without erasing any stored bytes.
    pub fn open(storage: Option<S>, publish: fn(LoggingConfig)) -> Self {
        let mut state = match storage {
            Some(storage) => match ConfigStore::try_open(storage) {
                Ok(store) => State::Ready(store),
                Err(failure) => {
                    log::error!(target: "config", "Storage unavailable (err={:?})", failure.error);
                    State::Failed(failure.storage)
                }
            },
            None => State::Missing,
        };
        let mut effective = logging::INITIAL;
        if let State::Ready(store) = &mut state {
            match store.get::<LoggingOverrides>() {
                Ok(user) => {
                    let candidate = materialize::<LoggingConfig>(
                        &logging::overrides(),
                        &user.unwrap_or_default(),
                    );
                    if Config::validate(&candidate).is_ok() {
                        effective = candidate;
                    } else {
                        log::warn!(target: "config", "Stored logging settings invalid, using defaults");
                    }
                }
                Err(error) => {
                    log::warn!(target: "config", "Logging settings unavailable (err={error:?})");
                }
            }
        }
        publish(effective);
        let mut wireless = WirelessConfig::default();
        if let State::Ready(store) = &mut state {
            match store.get::<WirelessOverrides>() {
                Ok(user) => {
                    let candidate = materialize::<WirelessConfig>(
                        &WirelessOverrides::default(),
                        &user.unwrap_or_default(),
                    );
                    if Config::validate(&candidate).is_ok() {
                        wireless = candidate;
                    } else {
                        log::warn!(target: "config", "Stored wireless settings invalid, using defaults");
                    }
                }
                Err(error) => {
                    log::warn!(target: "config", "Wireless settings unavailable (err={error:?})");
                }
            }
        }
        let wifi = WifiShared::new();
        wifi.handle().set_wifi_config(wireless.wifi());
        wifi.handle().set_network_config(wireless.network());
        Self {
            state: Mutex::new(state),
            publish,
            wifi,
            ble: wireless.ble(),
        }
    }

    /// Returns the Wi-Fi manager's shared state.
    pub fn wifi(&self) -> &WifiShared<RawMutex> {
        &self.wifi
    }

    /// Returns the BLE settings applied at boot.
    pub fn ble(&self) -> &BleSettings {
        &self.ble
    }

    fn publish_wireless(&self, effective: &WirelessConfig) {
        let wifi: WifiHandle<'_, RawMutex> = self.wifi.handle();
        wifi.set_wifi_config(effective.wifi());
        wifi.set_network_config(effective.network());
    }

    fn reconcile(&self, state: &mut State<S>) {
        let State::Ready(store) = core::mem::replace(state, State::Missing) else {
            return;
        };
        let mut store = match ConfigStore::try_open(store.into_storage()) {
            Ok(store) => store,
            Err(failure) => {
                log::error!(target: "config", "Recovery failed (err={:?})", failure.error);
                *state = State::Failed(failure.storage);
                self.publish_unavailable();
                return;
            }
        };
        let values =
            Self::read_effective_section::<LoggingOverrides>(&mut store).and_then(|logging| {
                Self::read_effective_section::<WirelessOverrides>(&mut store)
                    .map(|wireless| (logging, wireless))
            });
        match values {
            Ok((logging, wireless)) => {
                let logging = materialize::<LoggingConfig>(
                    &logging::overrides(),
                    &logging.unwrap_or_default(),
                );
                let wireless = materialize::<WirelessConfig>(
                    &WirelessOverrides::default(),
                    &wireless.unwrap_or_default(),
                );
                (self.publish)(if Config::validate(&logging).is_ok() {
                    logging
                } else {
                    logging::INITIAL
                });
                self.publish_wireless(&if Config::validate(&wireless).is_ok() {
                    wireless
                } else {
                    WirelessConfig::default()
                });
                *state = State::Ready(store);
            }
            Err(error) => {
                log::error!(target: "config", "Recovery read failed (err={error:?})");
                *state = State::Failed(store.into_storage());
                self.publish_unavailable();
            }
        }
    }

    fn read_effective_section<T: ConfigSection>(
        store: &mut ConfigStore<S>,
    ) -> Result<Option<T>, rohi_sdk::config::ConfigError<S::Error>> {
        match store.get::<T>() {
            Err(rohi_sdk::config::ConfigError::Section(error)) => {
                log::warn!(target: "config", "Section unreadable, using defaults (err={error:?})");
                Ok(None)
            }
            result => result,
        }
    }

    fn publish_unavailable(&self) {
        (self.publish)(logging::INITIAL);
        self.publish_wireless(&WirelessConfig::default());
    }

    /// Formats only the configuration region, including unknown sections.
    ///
    /// # Errors
    ///
    /// Returns `Unavailable` for an absent region or a failed format. It never
    /// reboots and never touches application flash or the volatile log.
    pub async fn factory_reset(&self) -> Result<FactoryReset, ConfigError> {
        let mut state = self.state.lock().await;
        let storage = match core::mem::replace(&mut *state, State::Missing) {
            State::Ready(store) => store.into_storage(),
            State::Failed(storage) => storage,
            State::Missing => return Err(ConfigError::Unavailable),
        };
        match ConfigStore::format(storage) {
            Ok(store) => {
                *state = State::Ready(store);
                (self.publish)(logging::INITIAL);
                self.publish_wireless(&WirelessConfig::default());
                Ok(FactoryReset {
                    restart_required: true,
                })
            }
            Err(failure) => {
                log::error!(target: "config", "Factory reset failed (err={:?})", failure.error);
                *state = State::Failed(failure.storage);
                self.publish_unavailable();
                Err(ConfigError::Unavailable)
            }
        }
    }
}

impl<S: ConfigStorage> SectionStore<WirelessConfig> for &Configuration<S>
where
    S::Error: Debug,
{
    fn firmware_overrides(&self) -> WirelessOverrides {
        WirelessOverrides::default()
    }

    async fn load(&self) -> Result<Option<WirelessOverrides>, StoreError> {
        match &mut *self.state.lock().await {
            State::Ready(store) => store.get().map_err(|_| StoreError::Internal),
            _ => Err(StoreError::Unavailable),
        }
    }

    async fn store(
        &self,
        user: &WirelessOverrides,
        effective: &WirelessConfig,
    ) -> Result<(), StoreError> {
        let mut state = self.state.lock().await;
        match &mut *state {
            State::Ready(store) => {
                if store.set(user).and_then(|()| store.refresh()).is_err() {
                    self.reconcile(&mut state);
                    return Err(StoreError::Internal);
                }
                self.publish_wireless(effective);
                Ok(())
            }
            _ => Err(StoreError::Unavailable),
        }
    }

    async fn remove(&self, effective: &WirelessConfig) -> Result<(), StoreError> {
        let mut state = self.state.lock().await;
        match &mut *state {
            State::Ready(store) => {
                if store
                    .remove::<WirelessOverrides>()
                    .and_then(|()| store.refresh())
                    .is_err()
                {
                    self.reconcile(&mut state);
                    return Err(StoreError::Internal);
                }
                self.publish_wireless(effective);
                Ok(())
            }
            _ => Err(StoreError::Unavailable),
        }
    }

    fn restart_required(&self) -> bool {
        true
    }
}

impl<S: ConfigStorage> IdentityStore for &Configuration<S>
where
    S::Error: Debug,
{
    async fn public_key(&self) -> Result<Option<PublicKey>, IdentityStoreError> {
        match &mut *self.state.lock().await {
            State::Ready(store) => store
                .get::<Identity>()
                .map(|identity| identity.map(|identity| identity.public_key()))
                .map_err(|_| IdentityStoreError::Internal),
            _ => Err(IdentityStoreError::Unavailable),
        }
    }

    async fn store(&self, identity: &Identity) -> Result<(), IdentityStoreError> {
        let mut state = self.state.lock().await;
        match &mut *state {
            State::Ready(store) => match store.set(identity) {
                Ok(()) => Ok(()),
                Err(_) => {
                    self.reconcile(&mut state);
                    Err(IdentityStoreError::Internal)
                }
            },
            _ => Err(IdentityStoreError::Unavailable),
        }
    }

    async fn erase(&self) -> Result<(), IdentityStoreError> {
        let mut state = self.state.lock().await;
        match &mut *state {
            State::Ready(store) => {
                // Refresh even if absent: an interrupted erase may have left
                // the identity in the fallback slot.
                let result = store.remove::<Identity>().and_then(|()| store.refresh());
                if result.is_err() {
                    self.reconcile(&mut state);
                    return Err(IdentityStoreError::Internal);
                }
                Ok(())
            }
            _ => Err(IdentityStoreError::Unavailable),
        }
    }
}

impl<S: ConfigStorage> SectionStore<LoggingConfig> for &Configuration<S>
where
    S::Error: Debug,
{
    fn firmware_overrides(&self) -> LoggingOverrides {
        logging::overrides()
    }

    async fn load(&self) -> Result<Option<LoggingOverrides>, StoreError> {
        match &mut *self.state.lock().await {
            State::Ready(store) => store.get().map_err(|_| StoreError::Internal),
            _ => Err(StoreError::Unavailable),
        }
    }

    async fn store(
        &self,
        user: &LoggingOverrides,
        effective: &LoggingConfig,
    ) -> Result<(), StoreError> {
        let mut state = self.state.lock().await;
        match &mut *state {
            State::Ready(store) => {
                if store.set(user).is_err() {
                    self.reconcile(&mut state);
                    return Err(StoreError::Internal);
                }
                (self.publish)(*effective);
                Ok(())
            }
            _ => Err(StoreError::Unavailable),
        }
    }

    async fn remove(&self, effective: &LoggingConfig) -> Result<(), StoreError> {
        let mut state = self.state.lock().await;
        match &mut *state {
            State::Ready(store) => {
                if store.remove::<LoggingOverrides>().is_err() {
                    self.reconcile(&mut state);
                    return Err(StoreError::Internal);
                }
                (self.publish)(*effective);
                Ok(())
            }
            _ => Err(StoreError::Unavailable),
        }
    }
}

/// The logging section, using the existing schema, validation and patch engine.
pub type LoggingSection<S> = Section<LoggingConfig, &'static Configuration<S>, RawMutex>;
/// The wireless section, with live Wi-Fi settings and a boot-time BLE name.
pub type WirelessSection<S> = Section<WirelessConfig, &'static Configuration<S>, RawMutex>;

/// The registry of this product, with whole-region factory reset.
pub struct Registry<S: ConfigStorage + 'static> {
    sections: (LoggingSection<S>, WirelessSection<S>),
    /// The one configuration owner.
    pub owner: &'static Configuration<S>,
}

impl<S: ConfigStorage + 'static> Registry<S>
where
    S::Error: Debug,
{
    /// Builds the logging and wireless registry over `owner`.
    pub fn new(owner: &'static Configuration<S>) -> Self {
        Self {
            sections: (Section::new(owner), Section::new(owner)),
            owner,
        }
    }
}

impl<S: ConfigStorage + 'static> ConfigRegistry for Registry<S>
where
    S::Error: Debug,
{
    fn section_count(&self) -> usize {
        self.sections.section_count()
    }
    fn section_info(&self, index: usize) -> Option<SectionInfo> {
        self.sections.section_info(index)
    }
    fn schema(&self, id: u64) -> Option<SectionSchema> {
        self.sections.schema(id)
    }
    async fn get(&self, id: u64) -> Result<SectionValues, ConfigError> {
        self.sections.get(id).await
    }
    async fn patch(
        &self,
        id: u64,
        mutations: &[Mutation],
        dry_run: bool,
    ) -> Result<Patched, ConfigError> {
        let result = self.sections.patch(id, mutations, dry_run).await?;
        if id == WirelessOverrides::ID.0 && !dry_run {
            let mut state = self.owner.state.lock().await;
            match &mut *state {
                State::Ready(store) => {
                    // A no-op patch on an absent section bypasses SectionStore::remove.
                    // Refresh its fallback too, including after an interrupted reset.
                    let result = store
                        .contains::<WirelessOverrides>()
                        .and_then(|present| if present { Ok(()) } else { store.refresh() });
                    if result.is_err() {
                        self.owner.reconcile(&mut state);
                        return Err(ConfigError::Internal);
                    }
                }
                _ => return Err(ConfigError::Unavailable),
            }
        }
        Ok(result)
    }
    async fn reset(&self, id: u64, dry_run: bool) -> Result<Patched, ConfigError> {
        self.sections.reset(id, dry_run).await
    }
    fn restart_required(&self) -> bool {
        true
    }
    async fn factory_reset(&self) -> Result<FactoryReset, ConfigError> {
        self.owner.factory_reset().await
    }
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use core::cell::Cell;
    use core::sync::atomic::{AtomicU32, Ordering};
    use embassy_futures::block_on;
    use rohi_sdk::config::{MemoryStorage, Override, SectionId};
    use rohi_sdk::service::{ConfigSectionOps, MutationOp, Value};
    use std::boxed::Box;

    type Memory = MemoryStorage<16384>;
    static PUBLISHED: AtomicU32 = AtomicU32::new(0);

    struct FaultStorage {
        memory: Memory,
        fail_commit: Cell<usize>,
        fail_erase: Cell<bool>,
        fail_reads_after_commit: Cell<bool>,
        reads_failed: Cell<bool>,
    }

    impl FaultStorage {
        fn new() -> Self {
            Self::with_memory(Memory::new())
        }

        fn with_memory(memory: Memory) -> Self {
            Self {
                memory,
                fail_commit: Cell::new(0),
                fail_erase: Cell::new(false),
                fail_reads_after_commit: Cell::new(false),
                reads_failed: Cell::new(false),
            }
        }
    }

    impl ConfigStorage for FaultStorage {
        type Error = rohi_sdk::config::MemoryError;
        const ERASE_SIZE: usize = <Memory as ConfigStorage>::ERASE_SIZE;
        const WRITE_SIZE: usize = <Memory as ConfigStorage>::WRITE_SIZE;

        fn capacity(&self) -> usize {
            self.memory.capacity()
        }

        fn read(&mut self, offset: usize, output: &mut [u8]) -> Result<(), Self::Error> {
            if self.reads_failed.get() {
                return Err(rohi_sdk::config::MemoryError::Injected);
            }
            self.memory.read(offset, output)
        }

        fn write(&mut self, offset: usize, data: &[u8]) -> Result<(), Self::Error> {
            self.memory.write(offset, data)?;
            if data == b"COMT" {
                let remaining = self.fail_commit.get();
                if remaining > 0 {
                    self.fail_commit.set(remaining - 1);
                    if remaining == 1 {
                        self.reads_failed.set(self.fail_reads_after_commit.get());
                        return Err(rohi_sdk::config::MemoryError::Injected);
                    }
                }
            }
            Ok(())
        }

        fn erase(&mut self, offset: usize, len: usize) -> Result<(), Self::Error> {
            if self.fail_erase.get() {
                return Err(rohi_sdk::config::MemoryError::Injected);
            }
            self.memory.erase(offset, len)
        }
    }

    fn arm_commit_n(owner: &Configuration<FaultStorage>, n: usize, fail_reads: bool) {
        let state = block_on(owner.state.lock());
        let State::Ready(store) = &*state else {
            panic!("storage unavailable")
        };
        store.storage().fail_commit.set(n);
        store.storage().fail_reads_after_commit.set(fail_reads);
    }

    fn arm_commit_fault(owner: &Configuration<FaultStorage>, fail_reads: bool) {
        arm_commit_n(owner, 1, fail_reads);
    }

    fn publish(config: LoggingConfig) {
        PUBLISHED.store(config.flush_interval_ms, Ordering::SeqCst);
    }

    fn load_logging(owner: &Configuration<Memory>) -> Result<Option<LoggingOverrides>, StoreError> {
        block_on(<&Configuration<Memory> as SectionStore<LoggingConfig>>::load(&owner))
    }

    #[test]
    fn patch_commits_publishes_and_dry_run_changes_nothing() {
        let owner = Configuration::open(Some(Memory::new()), publish);
        let section = Section::<LoggingConfig, _, RawMutex>::new(&owner);
        let patch = [Mutation {
            field_id: 6,
            op: MutationOp::Set(Value::U64(2000)),
        }];
        block_on(section.patch(&patch, true)).unwrap();
        assert_eq!(PUBLISHED.load(Ordering::SeqCst), 1000);
        assert!(load_logging(&owner).unwrap().is_none());
        block_on(section.patch(&patch, false)).unwrap();
        assert_eq!(PUBLISHED.load(Ordering::SeqCst), 2000);
        assert_eq!(
            load_logging(&owner).unwrap().unwrap().flush_interval_ms,
            Override::Value(2000),
        );
        block_on(section.reset(false)).unwrap();
        assert_eq!(PUBLISHED.load(Ordering::SeqCst), 1000);
        assert!(load_logging(&owner).unwrap().is_none());
    }

    #[test]
    fn missing_and_failed_storage_report_errors_without_automatic_format() {
        let missing = Configuration::<Memory>::open(None, |_| {});
        assert_eq!(load_logging(&missing), Err(StoreError::Unavailable));
        assert_eq!(
            block_on(missing.factory_reset()),
            Err(ConfigError::Unavailable)
        );

        let mut memory = Memory::new();
        memory.fail_write_after(0);
        let failed = Configuration::open(Some(memory), |_| {});
        let user = LoggingOverrides {
            flush_interval_ms: Override::Value(2000),
            ..LoggingOverrides::default()
        };
        assert_eq!(
            block_on(
                <&Configuration<Memory> as SectionStore<LoggingConfig>>::store(
                    &&failed,
                    &user,
                    &logging::INITIAL
                )
            ),
            Err(StoreError::Internal),
        );
        assert!(load_logging(&failed).unwrap().is_none());
    }

    #[test]
    fn corrupt_configuration_is_retained_until_explicit_factory_reset() {
        let mut store = ConfigStore::open(Memory::new()).unwrap();
        store.set(&logging::overrides()).unwrap();
        let mut memory = store.into_storage();
        memory.as_bytes_mut()[16] ^= 1;
        let Err(failure) = ConfigStore::try_open(memory) else {
            panic!("damaged storage unexpectedly opened");
        };
        let owner = Configuration::open(Some(failure.storage), |_| {});
        assert_eq!(load_logging(&owner), Err(StoreError::Unavailable));
        block_on(owner.factory_reset()).unwrap();
        assert!(load_logging(&owner).unwrap().is_none());
    }

    #[test]
    fn registry_factory_reset_removes_unknown_sections_too() {
        let mut store = ConfigStore::open(Memory::new()).unwrap();
        store
            .set_raw(SectionId::from_name("FutureSection"), 1, &[1, 2, 3])
            .unwrap();
        let owner = Box::leak(Box::new(Configuration::open(
            Some(store.into_storage()),
            |_| {},
        )));
        let registry = Registry::new(owner);
        assert_eq!(registry.section_count(), 2);
        assert_eq!(registry.section_info(0).unwrap().name, "logging");
        assert!(matches!(
            block_on(registry.get(0)),
            Err(ConfigError::UnknownSection)
        ));
        block_on(registry.factory_reset()).unwrap();
        let state = block_on(owner.state.lock());
        let State::Ready(store) = &*state else {
            panic!("factory reset did not recover storage")
        };
        assert_eq!(store.section_count(), 0);
    }

    #[test]
    fn wireless_commit_reloads_and_reset_republishes() {
        let owner = Configuration::open(Some(Memory::new()), |_| {});
        let section = Section::<WirelessConfig, _, RawMutex>::new(&owner);
        let patch = [Mutation {
            field_id: 1,
            op: MutationOp::Set(Value::String("office".try_into().unwrap())),
        }];
        block_on(section.patch(&patch, true)).unwrap();
        assert!(!owner.wifi().handle().is_configured());
        block_on(section.patch(&patch, false)).unwrap();
        assert_eq!(
            owner
                .wifi()
                .handle()
                .wifi_config()
                .unwrap()
                .ssid
                .unwrap()
                .as_str(),
            Some("office")
        );
        let state = block_on(owner.state.lock());
        let State::Ready(store) = &*state else {
            panic!("storage unavailable")
        };
        let bytes = store.storage().as_bytes();
        let mut copy = Memory::new();
        copy.as_bytes_mut().copy_from_slice(bytes);
        drop(state);
        let reopened = Configuration::open(Some(copy), |_| {});
        assert!(reopened.wifi().handle().is_configured());
        block_on(section.reset(false)).unwrap();
        assert!(!owner.wifi().handle().is_configured());
    }

    #[test]
    fn wireless_failed_commit_does_not_publish() {
        let mut memory = Memory::new();
        memory.fail_write_after(0);
        let owner = Configuration::open(Some(memory), |_| {});
        let section = Section::<WirelessConfig, _, RawMutex>::new(&owner);
        let patch = [Mutation {
            field_id: 1,
            op: MutationOp::Set(Value::String("office".try_into().unwrap())),
        }];
        assert!(block_on(section.patch(&patch, false)).is_err());
        assert!(!owner.wifi().handle().is_configured());
    }

    fn wireless_patch(password: &str) -> [Mutation; 2] {
        [
            Mutation {
                field_id: 1,
                op: MutationOp::Set(Value::String("office".try_into().unwrap())),
            },
            Mutation {
                field_id: 2,
                op: MutationOp::Set(Value::String(password.try_into().unwrap())),
            },
        ]
    }

    fn assert_wireless_slots(bytes: &[u8], password: Option<&[u8]>) {
        for damaged_slot in 0..2 {
            let mut copy = Memory::new();
            copy.as_bytes_mut().copy_from_slice(bytes);
            copy.as_bytes_mut()[damaged_slot * 8192 + 8] ^= 1;
            let mut recovered = ConfigStore::open(copy).unwrap();
            let user = recovered
                .get::<WirelessOverrides>()
                .unwrap()
                .unwrap_or_default();
            let config = materialize::<WirelessConfig>(&WirelessOverrides::default(), &user);
            assert_eq!(
                config.wifi().password.as_ref().map(|p| p.expose_secret()),
                password
            );
        }
    }

    #[test]
    fn wireless_rotation_and_reset_remove_old_credentials_from_fallback() {
        let mut store = ConfigStore::open(Memory::new()).unwrap();
        let unknown_id = SectionId(0xdead_beef_0000_0002);
        store.set_raw(unknown_id, 77, &[0xff, 0x11]).unwrap();
        let owner = Configuration::open(Some(store.into_storage()), |_| {});
        let section = Section::<WirelessConfig, _, RawMutex>::new(&owner);
        block_on(section.patch(&wireless_patch("oldpassword"), false)).unwrap();
        block_on(section.patch(&wireless_patch("newpassword"), false)).unwrap();
        {
            let state = block_on(owner.state.lock());
            let State::Ready(store) = &*state else {
                panic!("storage unavailable")
            };
            assert_wireless_slots(store.storage().as_bytes(), Some(b"newpassword"));
        }
        block_on(section.reset(false)).unwrap();
        let state = block_on(owner.state.lock());
        let State::Ready(store) = &*state else {
            panic!("storage unavailable")
        };
        assert_wireless_slots(store.storage().as_bytes(), None);
        for damaged_slot in 0..2 {
            let mut copy = Memory::new();
            copy.as_bytes_mut()
                .copy_from_slice(store.storage().as_bytes());
            copy.as_bytes_mut()[damaged_slot * 8192 + 8] ^= 1;
            let mut recovered = ConfigStore::open(copy).unwrap();
            let mut raw = [0; 4];
            let info = recovered.read_raw(unknown_id, &mut raw).unwrap().unwrap();
            assert_eq!(info.version, 77);
            assert_eq!(&raw[..info.length], &[0xff, 0x11]);
        }
    }

    #[test]
    fn interrupted_wireless_rotation_and_reset_can_be_retried() {
        for reset in [false, true] {
            for failed_commit in 1..=2 {
                let owner = Configuration::open(Some(FaultStorage::new()), |_| {});
                let section = Section::<WirelessConfig, _, RawMutex>::new(&owner);
                block_on(section.patch(&wireless_patch("oldpassword"), false)).unwrap();
                arm_commit_n(&owner, failed_commit, false);
                let result = if reset {
                    block_on(section.reset(false))
                } else {
                    block_on(section.patch(&wireless_patch("newpassword"), false))
                };
                assert!(result.is_err());
                if failed_commit == 1 {
                    let state = block_on(owner.state.lock());
                    let State::Ready(store) = &*state else {
                        panic!("storage unavailable")
                    };
                    let mut copy = Memory::new();
                    copy.as_bytes_mut()
                        .copy_from_slice(store.storage().memory.as_bytes());
                    copy.as_bytes_mut()[store.active_slot().unwrap() * 8192 + 8] ^= 1;
                    let mut recovered = ConfigStore::open(copy).unwrap();
                    let user = recovered.get::<WirelessOverrides>().unwrap().unwrap();
                    let config =
                        materialize::<WirelessConfig>(&WirelessOverrides::default(), &user);
                    assert_eq!(
                        config.wifi().password.unwrap().expose_secret(),
                        b"oldpassword"
                    );
                }
                if reset {
                    block_on(section.reset(false)).unwrap();
                } else {
                    block_on(section.patch(&wireless_patch("newpassword"), false)).unwrap();
                }
                let state = block_on(owner.state.lock());
                let State::Ready(store) = &*state else {
                    panic!("storage unavailable")
                };
                let expected = if reset {
                    None
                } else {
                    Some(b"newpassword".as_slice())
                };
                assert_wireless_slots(store.storage().memory.as_bytes(), expected);
            }
        }
    }

    #[test]
    fn no_op_wireless_patch_refreshes_after_interrupted_reset() {
        let owner = Box::leak(Box::new(Configuration::open(
            Some(FaultStorage::new()),
            |_| {},
        )));
        let registry = Registry::new(owner);
        block_on(registry.patch(
            WirelessOverrides::ID.0,
            &wireless_patch("oldpassword"),
            false,
        ))
        .unwrap();
        arm_commit_fault(owner, false);
        assert!(block_on(registry.reset(WirelessOverrides::ID.0, false)).is_err());
        let clear = [Mutation {
            field_id: 1,
            op: MutationOp::Clear,
        }];
        arm_commit_fault(owner, false);
        assert!(block_on(registry.patch(WirelessOverrides::ID.0, &clear, false)).is_err());
        block_on(registry.patch(WirelessOverrides::ID.0, &clear, false)).unwrap();
        let state = block_on(owner.state.lock());
        let State::Ready(store) = &*state else {
            panic!("storage unavailable")
        };
        assert_wireless_slots(store.storage().memory.as_bytes(), None);
    }

    #[test]
    fn late_commit_error_republishes_committed_wireless_and_remove() {
        let owner = Configuration::open(Some(FaultStorage::new()), |_| {});
        let section = Section::<WirelessConfig, _, RawMutex>::new(&owner);
        let patch = [Mutation {
            field_id: 1,
            op: MutationOp::Set(Value::String("office".try_into().unwrap())),
        }];
        arm_commit_fault(&owner, false);
        assert!(block_on(section.patch(&patch, false)).is_err());
        assert_eq!(
            owner
                .wifi()
                .handle()
                .wifi_config()
                .unwrap()
                .ssid
                .unwrap()
                .as_str(),
            Some("office")
        );
        assert!(
            block_on(<&Configuration<FaultStorage> as SectionStore<
                WirelessConfig,
            >>::load(&&owner))
            .unwrap()
            .is_some()
        );
        {
            let state = block_on(owner.state.lock());
            let State::Ready(store) = &*state else {
                panic!("storage unavailable")
            };
            let mut copy = Memory::new();
            copy.as_bytes_mut()
                .copy_from_slice(store.storage().memory.as_bytes());
            let reopened = Configuration::open(Some(copy), |_| {});
            assert!(reopened.wifi().handle().is_configured());
        }

        arm_commit_fault(&owner, false);
        assert!(block_on(section.reset(false)).is_err());
        assert!(!owner.wifi().handle().is_configured());
        assert!(
            block_on(<&Configuration<FaultStorage> as SectionStore<
                WirelessConfig,
            >>::load(&&owner))
            .unwrap()
            .is_none()
        );
    }

    #[test]
    fn unreadable_recovery_disables_wireless_and_quarantines_storage() {
        let owner = Configuration::open(Some(FaultStorage::new()), |_| {});
        let section = Section::<WirelessConfig, _, RawMutex>::new(&owner);
        let patch = [Mutation {
            field_id: 1,
            op: MutationOp::Set(Value::String("office".try_into().unwrap())),
        }];
        block_on(section.patch(&patch, false)).unwrap();
        assert!(owner.wifi().handle().is_configured());
        arm_commit_fault(&owner, true);
        assert!(block_on(section.reset(false)).is_err());
        assert!(!owner.wifi().handle().is_configured());
        assert_eq!(
            block_on(<&Configuration<FaultStorage> as SectionStore<
                WirelessConfig,
            >>::load(&&owner)),
            Err(StoreError::Unavailable)
        );
        let state = block_on(owner.state.lock());
        assert!(matches!(&*state, State::Failed(_)));
    }

    #[test]
    fn failed_factory_reset_disables_wireless_and_quarantines_storage() {
        let owner = Configuration::open(Some(FaultStorage::new()), |_| {});
        let section = Section::<WirelessConfig, _, RawMutex>::new(&owner);
        let patch = [Mutation {
            field_id: 1,
            op: MutationOp::Set(Value::String("office".try_into().unwrap())),
        }];
        block_on(section.patch(&patch, false)).unwrap();
        {
            let state = block_on(owner.state.lock());
            let State::Ready(store) = &*state else {
                panic!("storage unavailable")
            };
            store.storage().fail_erase.set(true);
        }
        assert_eq!(
            block_on(owner.factory_reset()),
            Err(ConfigError::Unavailable)
        );
        assert!(!owner.wifi().handle().is_configured());
        let state = block_on(owner.state.lock());
        assert!(matches!(&*state, State::Failed(_)));
    }

    #[test]
    fn late_logging_commit_error_republishes_committed_settings() {
        static LOGGING: AtomicU32 = AtomicU32::new(0);
        let owner = Configuration::open(Some(FaultStorage::new()), |config| {
            LOGGING.store(config.flush_interval_ms, Ordering::SeqCst);
        });
        let section = Section::<LoggingConfig, _, RawMutex>::new(&owner);
        arm_commit_fault(&owner, false);
        let patch = [Mutation {
            field_id: 6,
            op: MutationOp::Set(Value::U64(2000)),
        }];
        assert!(block_on(section.patch(&patch, false)).is_err());
        assert_eq!(LOGGING.load(Ordering::SeqCst), 2000);
        arm_commit_fault(&owner, false);
        assert!(block_on(section.reset(false)).is_err());
        assert_eq!(LOGGING.load(Ordering::SeqCst), 1000);
    }

    #[test]
    fn completed_identity_erase_cannot_recover_from_either_slot() {
        let owner = Configuration::open(Some(Memory::new()), |_| {});
        let identity = Identity::from_secret(&[7; 32]).unwrap();
        block_on(IdentityStore::store(&&owner, &identity)).unwrap();
        block_on(IdentityStore::erase(&&owner)).unwrap();
        let state = block_on(owner.state.lock());
        let State::Ready(store) = &*state else {
            panic!("storage unavailable")
        };
        for damaged_slot in 0..2 {
            let mut copy = Memory::new();
            copy.as_bytes_mut()
                .copy_from_slice(store.storage().as_bytes());
            copy.as_bytes_mut()[damaged_slot * 8192 + 8] ^= 1;
            let mut recovered = ConfigStore::open(copy).unwrap();
            assert!(recovered.get::<Identity>().unwrap().is_none());
        }
    }

    #[test]
    fn interrupted_identity_erase_retry_removes_the_fallback_copy() {
        for failing_commit in 1..=2 {
            let owner = Configuration::open(Some(FaultStorage::new()), |_| {});
            let identity = Identity::from_secret(&[7; 32]).unwrap();
            block_on(IdentityStore::store(&&owner, &identity)).unwrap();
            arm_commit_n(&owner, failing_commit, false);
            assert!(block_on(IdentityStore::erase(&&owner)).is_err());
            assert!(
                block_on(IdentityStore::public_key(&&owner))
                    .unwrap()
                    .is_none()
            );
            if failing_commit == 1 {
                let state = block_on(owner.state.lock());
                let State::Ready(store) = &*state else {
                    panic!("storage unavailable")
                };
                let mut copy = Memory::new();
                copy.as_bytes_mut()
                    .copy_from_slice(store.storage().memory.as_bytes());
                copy.as_bytes_mut()[store.active_slot().unwrap() * 8192 + 8] ^= 1;
                let mut recovered = ConfigStore::open(copy).unwrap();
                assert!(recovered.get::<Identity>().unwrap().is_some());
            }
            block_on(IdentityStore::erase(&&owner)).unwrap();
            let state = block_on(owner.state.lock());
            let State::Ready(store) = &*state else {
                panic!("storage unavailable")
            };
            for damaged_slot in 0..2 {
                let mut copy = Memory::new();
                copy.as_bytes_mut()
                    .copy_from_slice(store.storage().memory.as_bytes());
                copy.as_bytes_mut()[damaged_slot * 8192 + 8] ^= 1;
                let mut recovered = ConfigStore::open(copy).unwrap();
                assert!(recovered.get::<Identity>().unwrap().is_none());
            }
        }
    }

    #[test]
    fn identity_erase_preserves_incompatible_logging_and_unknown_sections() {
        let mut store = ConfigStore::open(Memory::new()).unwrap();
        let logging_id = LoggingOverrides::ID;
        let unknown_id = SectionId(0xdead_beef_0000_0001);
        store.set_raw(logging_id, 999, &[0xff, 0x00]).unwrap();
        store.set_raw(unknown_id, 17, &[0xde, 0xad]).unwrap();
        let owner = Configuration::open(Some(store.into_storage()), |_| {});
        let identity = Identity::from_secret(&[7; 32]).unwrap();
        block_on(IdentityStore::store(&&owner, &identity)).unwrap();
        block_on(IdentityStore::erase(&&owner)).unwrap();
        let state = block_on(owner.state.lock());
        let State::Ready(store) = &*state else {
            panic!("storage unavailable")
        };
        for damaged_slot in 0..2 {
            let mut copy = Memory::new();
            copy.as_bytes_mut()
                .copy_from_slice(store.storage().as_bytes());
            copy.as_bytes_mut()[damaged_slot * 8192 + 8] ^= 1;
            let mut recovered = ConfigStore::open(copy).unwrap();
            assert!(recovered.get::<Identity>().unwrap().is_none());
            let mut raw = [0; 4];
            let info = recovered.read_raw(logging_id, &mut raw).unwrap().unwrap();
            assert_eq!(info.version, 999);
            assert_eq!(&raw[..info.length], &[0xff, 0x00]);
            let info = recovered.read_raw(unknown_id, &mut raw).unwrap().unwrap();
            assert_eq!(info.version, 17);
            assert_eq!(&raw[..info.length], &[0xde, 0xad]);
        }
    }

    #[test]
    fn interrupted_identity_erase_can_retry_with_incompatible_logging() {
        let mut store = ConfigStore::open(Memory::new()).unwrap();
        store
            .set_raw(LoggingOverrides::ID, 999, &[0xff, 0x00])
            .unwrap();
        let storage = FaultStorage::with_memory(store.into_storage());
        let owner = Configuration::open(Some(storage), |_| {});
        let identity = Identity::from_secret(&[7; 32]).unwrap();
        block_on(IdentityStore::store(&&owner, &identity)).unwrap();
        arm_commit_fault(&owner, false);
        assert!(block_on(IdentityStore::erase(&&owner)).is_err());
        assert!(
            block_on(IdentityStore::public_key(&&owner))
                .unwrap()
                .is_none()
        );
        block_on(IdentityStore::erase(&&owner)).unwrap();
        let state = block_on(owner.state.lock());
        let State::Ready(store) = &*state else {
            panic!("storage unavailable")
        };
        for damaged_slot in 0..2 {
            let mut copy = Memory::new();
            copy.as_bytes_mut()
                .copy_from_slice(store.storage().memory.as_bytes());
            copy.as_bytes_mut()[damaged_slot * 8192 + 8] ^= 1;
            let mut recovered = ConfigStore::open(copy).unwrap();
            assert!(recovered.get::<Identity>().unwrap().is_none());
            let mut raw = [0; 2];
            let info = recovered
                .read_raw(LoggingOverrides::ID, &mut raw)
                .unwrap()
                .unwrap();
            assert_eq!(info.version, 999);
            assert_eq!(raw, [0xff, 0x00]);
        }
    }

    #[test]
    fn identity_store_survives_other_changes_and_factory_reset_clears_it() {
        let owner = Configuration::open(Some(Memory::new()), |_| {});
        let identity = Identity::from_secret(&[7; 32]).unwrap();
        block_on(IdentityStore::store(&&owner, &identity)).unwrap();
        assert_eq!(
            block_on(IdentityStore::public_key(&&owner)).unwrap(),
            Some(identity.public_key())
        );
        block_on(Section::<LoggingConfig, _, RawMutex>::new(&owner).reset(false)).unwrap();
        assert!(
            block_on(IdentityStore::public_key(&&owner))
                .unwrap()
                .is_some()
        );
        block_on(owner.factory_reset()).unwrap();
        assert!(
            block_on(IdentityStore::public_key(&&owner))
                .unwrap()
                .is_none()
        );
    }
}
