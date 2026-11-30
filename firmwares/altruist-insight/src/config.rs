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
use rohi_sdk::config::{ConfigStorage, ConfigStore, materialize};
use rohi_sdk::logging::{LoggingConfig, LoggingOverrides};
use rohi_sdk::service::{
    Config, ConfigError, ConfigRegistry, FactoryReset, Mutation, Patched, Section, SectionInfo,
    SectionSchema, SectionStore, SectionValues, StoreError,
};

use crate::{RawMutex, logging};

enum State<S: ConfigStorage> {
    Ready(ConfigStore<S>),
    Failed(S),
    Missing,
}

/// Owns the configuration region and atomically publishes committed settings.
///
/// The lock is async, but flash operations and publication are synchronous
/// inside it. Cancellation cannot separate a successful commit from publication.
/// A corrupt region remains unavailable until an explicit factory reset.
pub struct Configuration<S: ConfigStorage> {
    state: Mutex<RawMutex, State<S>>,
    publish: fn(LoggingConfig),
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
        Self {
            state: Mutex::new(state),
            publish,
        }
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
                Ok(FactoryReset {
                    restart_required: false,
                })
            }
            Err(failure) => {
                log::error!(target: "config", "Factory reset failed (err={:?})", failure.error);
                *state = State::Failed(failure.storage);
                Err(ConfigError::Unavailable)
            }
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
        match &mut *self.state.lock().await {
            State::Ready(store) => {
                store.set(user).map_err(|_| StoreError::Internal)?;
                (self.publish)(*effective);
                Ok(())
            }
            _ => Err(StoreError::Unavailable),
        }
    }

    async fn remove(&self, effective: &LoggingConfig) -> Result<(), StoreError> {
        match &mut *self.state.lock().await {
            State::Ready(store) => {
                store
                    .remove::<LoggingOverrides>()
                    .map_err(|_| StoreError::Internal)?;
                (self.publish)(*effective);
                Ok(())
            }
            _ => Err(StoreError::Unavailable),
        }
    }
}

/// The logging section, using the existing schema, validation and patch engine.
pub type LoggingSection<S> = Section<LoggingConfig, &'static Configuration<S>, RawMutex>;

/// The registry of this product, with whole-region factory reset.
pub struct Registry<S: ConfigStorage + 'static> {
    sections: (LoggingSection<S>,),
    /// The one configuration owner.
    pub owner: &'static Configuration<S>,
}

impl<S: ConfigStorage + 'static> Registry<S>
where
    S::Error: Debug,
{
    /// Builds the one-section registry over `owner`.
    pub fn new(owner: &'static Configuration<S>) -> Self {
        Self {
            sections: (Section::new(owner),),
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
        self.sections.patch(id, mutations, dry_run).await
    }
    async fn reset(&self, id: u64, dry_run: bool) -> Result<Patched, ConfigError> {
        self.sections.reset(id, dry_run).await
    }
    fn restart_required(&self) -> bool {
        false
    }
    async fn factory_reset(&self) -> Result<FactoryReset, ConfigError> {
        self.owner.factory_reset().await
    }
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use core::sync::atomic::{AtomicU32, Ordering};
    use embassy_futures::block_on;
    use rohi_sdk::config::{MemoryStorage, Override, SectionId};
    use rohi_sdk::service::{ConfigSectionOps, MutationOp, Value};
    use std::boxed::Box;

    type Memory = MemoryStorage<16384>;
    static PUBLISHED: AtomicU32 = AtomicU32::new(0);

    fn publish(config: LoggingConfig) {
        PUBLISHED.store(config.flush_interval_ms, Ordering::SeqCst);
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
        assert!(block_on((&owner).load()).unwrap().is_none());
        block_on(section.patch(&patch, false)).unwrap();
        assert_eq!(PUBLISHED.load(Ordering::SeqCst), 2000);
        assert_eq!(
            block_on((&owner).load())
                .unwrap()
                .unwrap()
                .flush_interval_ms,
            Override::Value(2000),
        );
        block_on(section.reset(false)).unwrap();
        assert_eq!(PUBLISHED.load(Ordering::SeqCst), 1000);
        assert!(block_on((&owner).load()).unwrap().is_none());
    }

    #[test]
    fn missing_and_failed_storage_report_errors_without_automatic_format() {
        let missing = Configuration::<Memory>::open(None, |_| {});
        assert_eq!(block_on((&missing).load()), Err(StoreError::Unavailable));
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
            block_on((&failed).store(&user, &logging::INITIAL)),
            Err(StoreError::Internal),
        );
        assert!(block_on((&failed).load()).unwrap().is_none());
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
        assert_eq!(block_on((&owner).load()), Err(StoreError::Unavailable));
        block_on(owner.factory_reset()).unwrap();
        assert!(block_on((&owner).load()).unwrap().is_none());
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
        assert_eq!(registry.section_count(), 1);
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
}
