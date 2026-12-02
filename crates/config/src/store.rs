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

use core::fmt;

use minicbor::Encoder;

use crate::format::{
    COMMIT_WORD, COMMIT_WORD_SIZE, ERASED_WORD, FORMAT_VERSION, INVALIDATED_WORD,
    MAX_SECTION_PAYLOAD, MAX_SECTIONS, MAX_SLOT_SIZE, bytes_head, head_len,
};
use crate::slot::{CHUNK, Entry, Fault, SlotInfo, SlotState, inspect, is_newer};
use crate::writer::{SlotWriter, WriteAbort};
use crate::{
    ConfigError, ConfigSection, ConfigStorage, Corruption, EncodeError, SectionError, SectionId,
};

/// Smallest usable slot: envelope, payload head and the commit word.
const MIN_SLOT_SIZE: usize = 64;

/// Metadata of a stored section, available without decoding its payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SectionInfo {
    pub id: SectionId,
    pub version: u16,
    /// Typed payload length in bytes.
    pub length: usize,
}

impl From<Entry> for SectionInfo {
    fn from(entry: Entry) -> Self {
        Self {
            id: entry.id,
            version: entry.version,
            length: entry.payload_len,
        }
    }
}

/// Health of the configuration storage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfigOpenState {
    /// Neither slot holds a committed configuration: a fresh (erased) device,
    /// or a first write interrupted before its commit word was programmed.
    Empty,
    /// Every committed slot validated; the newest one is active.
    Valid,
    /// One committed slot is invalid and the other, valid, slot is active.
    /// The damaged slot's generation cannot be read, so the active
    /// configuration may be older than the one that was lost. The next
    /// successful update overwrites the damaged slot.
    Recovered,
}

/// A failed [`ConfigStore::try_open`] or [`ConfigStore::format`], handing the
/// storage back so that the caller can still recover it (for example format
/// corrupted configuration).
pub struct OpenFailure<S: ConfigStorage> {
    pub storage: S,
    pub error: ConfigError<S::Error>,
}

impl<S: ConfigStorage> fmt::Debug for OpenFailure<S>
where
    S::Error: fmt::Debug,
{
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OpenFailure")
            .field("error", &self.error)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug)]
struct Active {
    slot: usize,
    info: SlotInfo,
}

enum Edit {
    Set {
        id: SectionId,
        version: u16,
        len: usize,
    },
    Remove(SectionId),
    Clear,
    Refresh,
}

/// Size of a `SectionRecord` array: head, ID, version and payload byte string.
fn record_len(id: SectionId, version: u16, payload_len: usize) -> usize {
    1 + head_len(id.0) + head_len(u64::from(version)) + head_len(payload_len as u64) + payload_len
}

/// Size of a record inside the `ConfigPayload`: byte string head plus record.
fn record_total(record_len: usize) -> usize {
    head_len(record_len as u64) + record_len
}

fn encoded<S, F>(writer: &mut SlotWriter<'_, S>, f: F) -> Result<(), ConfigError<S::Error>>
where
    S: ConfigStorage,
    F: FnOnce(
        &mut Encoder<&mut SlotWriter<'_, S>>,
    ) -> Result<(), minicbor::encode::Error<WriteAbort>>,
{
    let result = f(&mut Encoder::new(&mut *writer));
    // A storage fault or a full slot explains an aborted encode.
    writer.check()?;
    result.map_err(|_| ConfigError::Encode(EncodeError::Failed))
}

/// Transactional store of independent, typed configuration sections.
///
/// The region is split into two slots (A/B). Every update streams the
/// complete new CBOR document into the inactive slot, verifies it and only then
/// programs the commit word, so after power loss at any point either the
/// previous or the new configuration is loadable. Sections with unknown IDs are
/// copied byte-for-byte on every update. The caller works with typed sections
/// ([`get`](Self::get), [`set`](Self::set), [`remove`](Self::remove),
/// [`clear`](Self::clear), [`refresh`](Self::refresh)) and never handles
/// section IDs, record framing or CRCs.
///
/// # Transactions
///
/// Every update streams the complete new document into the **inactive** slot;
/// the active slot is never modified:
///
/// ```text
/// validate the active slot and plan exact CBOR sizes (nothing written)
///  -> clear the inactive slot's commit word (program it to 0), then erase the slot
///  -> stream envelope, payload and records: the replaced section is encoded, all others copied byte-for-byte
///  -> write CRC
///  -> read back and verify the whole slot
///  -> write commit word LAST
/// ```
///
/// After interruption at any point during an update, the previous valid
/// configuration or the completely committed new configuration remains
/// loadable. The host tests prove it by failing the storage after every
/// possible number of programmed bytes (torn writes, including a torn commit
/// word) and erased bytes, then reopening the store; the erase faults include
/// documents that reach into the sector holding the commit word.
/// Before modifying the fallback, every mutation revalidates the active slot
/// and checks it against the cached metadata and CRC. It validates it again
/// before committing the copied contents. This detects corruption present
/// before the operation; corruption that occurs after the fallback is erased
/// can still make both slots unusable.
///
/// The generation is a `u32` inside the `ConfigPayload`. [`open`](Self::open)
/// picks the committed, valid slot with the newest generation using wrap-safe
/// serial arithmetic, so `u32::MAX -> 0` is handled. The store also exposes
/// [`generation`](Self::generation), [`active_slot`](Self::active_slot) and
/// [`section_count`](Self::section_count) for diagnostics.
///
/// # Open states: empty versus corrupt
///
/// [`open`](Self::open) distinguishes a fresh device from damaged
/// configuration:
///
/// | Flash | Result |
/// |-------|--------|
/// | Neither slot has a commit word (erased, or first write interrupted before the commit) | [`ConfigOpenState::Empty`] |
/// | Every committed slot validates | [`ConfigOpenState::Valid`] (newest generation is used) |
/// | One committed slot is invalid, the other validates | [`ConfigOpenState::Recovered`] (the valid slot is used) |
/// | Committed slot(s) exist but none validates | `Err(`[`ConfigError::CorruptStorage`]`(reason))` |
///
/// `Recovered` does not say which slot was newer: the generation of the
/// damaged slot cannot be read, so the active configuration may be older than
/// an update that was lost, or the damage may have hit the older, inactive
/// copy. The next successful update overwrites the damaged slot.
/// [`open_state`](Self::open_state) keeps reporting how the flash looked at
/// open; [`state`](Self::state) is the current health and turns `Valid` after
/// that update (and after the first update of an empty store).
///
/// Corruption is never reported as an empty store, so a corrupted `Identity`
/// cannot look like "not provisioned". Only genuinely erased storage reads as
/// absent.
///
/// # Recovering corrupt storage
///
/// [`open`](Self::open) drops the storage on failure.
/// [`try_open`](Self::try_open) returns an [`OpenFailure`] instead, so the
/// caller can decide what to do with the flash. [`format`](Self::format) is the
/// explicit way out of `CorruptStorage`: it clears both commit words, erases
/// both slots and returns an empty store, discarding every section (known,
/// unknown or corrupted). An interrupted format never leaves a committed,
/// half-erased slot: each slot is either untouched or uncommitted, and running
/// `format` again completes it.
///
/// ```
/// use rohi_config::{ConfigError, ConfigOpenState, ConfigStore, MemoryStorage};
///
/// let mut store = ConfigStore::open(MemoryStorage::<16384>::new()).unwrap();
/// assert_eq!(store.state(), ConfigOpenState::Empty);
/// store.set_raw(rohi_config::SectionId(1), 1, &[0xA0]).unwrap();
/// assert_eq!(store.state(), ConfigOpenState::Valid);
///
/// // Damage the only committed slot: the store is corrupt, not empty.
/// let mut storage = store.into_storage();
/// storage.as_bytes_mut()[8] ^= 0xFF;
/// let failure = ConfigStore::try_open(storage).err().unwrap();
/// assert!(matches!(failure.error, ConfigError::CorruptStorage(_)));
///
/// // `format` discards everything and returns an empty store.
/// let store = ConfigStore::format(failure.storage).unwrap();
/// assert_eq!(store.open_state(), ConfigOpenState::Empty);
/// ```
pub struct ConfigStore<S: ConfigStorage> {
    storage: S,
    slot_size: usize,
    active: Option<Active>,
    open_state: ConfigOpenState,
    /// The inactive slot is committed but invalid.
    damaged: bool,
}

/// Validates the storage geometry and returns the slot size.
fn slot_size<S: ConfigStorage>(storage: &S) -> Result<usize, ConfigError<S::Error>> {
    if !S::ERASE_SIZE.is_power_of_two() {
        return Err(ConfigError::InvalidStorage(
            "erase size is not a power of two",
        ));
    }
    if !matches!(S::WRITE_SIZE, 1 | 2 | 4) {
        return Err(ConfigError::InvalidStorage("write size must be 1, 2 or 4"));
    }
    let mut slot_size = (storage.capacity() / 2).min(MAX_SLOT_SIZE);
    slot_size -= slot_size % S::ERASE_SIZE;
    if slot_size < MIN_SLOT_SIZE {
        return Err(ConfigError::InvalidStorage(
            "storage too small for two slots",
        ));
    }
    if !slot_size.is_multiple_of(COMMIT_WORD_SIZE) {
        return Err(ConfigError::InvalidStorage(
            "slot size is not a multiple of the commit word",
        ));
    }
    Ok(slot_size)
}

/// Makes the slot at `base` uncommitted by programming its commit word to
/// [`INVALIDATED_WORD`]. NOR programming only clears bits, so this works on a
/// committed or torn word and does not depend on how an erase proceeds.
fn invalidate<S: ConfigStorage>(
    storage: &mut S,
    base: usize,
    slot_size: usize,
) -> Result<(), S::Error> {
    let offset = base + slot_size - COMMIT_WORD_SIZE;
    let mut word = [0u8; COMMIT_WORD_SIZE];
    storage.read(offset, &mut word)?;
    match u32::from_le_bytes(word) {
        ERASED_WORD | INVALIDATED_WORD => Ok(()),
        _ => storage.write(offset, &INVALIDATED_WORD.to_le_bytes()),
    }
}

fn erase_slot<S: ConfigStorage>(
    storage: &mut S,
    base: usize,
    slot_size: usize,
) -> Result<(), S::Error> {
    let mut offset = 0;
    while offset < slot_size {
        storage.erase(base + offset, S::ERASE_SIZE)?;
        offset += S::ERASE_SIZE;
    }
    Ok(())
}

impl<S: ConfigStorage> ConfigStore<S> {
    /// Opens the store, selecting the newest valid committed slot.
    ///
    /// Erased storage opens as [`ConfigOpenState::Empty`]. If committed
    /// configuration exists but no committed slot validates this fails with
    /// [`ConfigError::CorruptStorage`] instead of pretending to be empty.
    ///
    /// The storage is dropped on failure; use [`try_open`](Self::try_open) to
    /// get it back, for example to [`format`](Self::format) it.
    pub fn open(storage: S) -> Result<Self, ConfigError<S::Error>> {
        Self::try_open(storage).map_err(|failure| failure.error)
    }

    /// Like [`open`](Self::open), but returns the storage with the error.
    pub fn try_open(mut storage: S) -> Result<Self, OpenFailure<S>> {
        match Self::scan(&mut storage) {
            Ok((slot_size, active, open_state)) => {
                log_opened(slot_size, active.as_ref(), open_state);
                Ok(Self {
                    storage,
                    slot_size,
                    active,
                    open_state,
                    damaged: open_state == ConfigOpenState::Recovered,
                })
            }
            Err(error) => {
                log_failed("open", &error);
                Err(OpenFailure { storage, error })
            }
        }
    }

    fn scan(
        storage: &mut S,
    ) -> Result<(usize, Option<Active>, ConfigOpenState), ConfigError<S::Error>> {
        let slot_size = slot_size(storage)?;
        let mut best: Option<Active> = None;
        let mut damaged: Option<Corruption> = None;
        for slot in 0..2 {
            match inspect(storage, slot * slot_size, slot_size, true)
                .map_err(ConfigError::Storage)?
            {
                SlotState::Uncommitted => {
                    log::trace!(target: "config", "Slot uncommitted (slot={})", slot)
                }
                SlotState::Invalid(reason) => {
                    log_slot_invalid(slot, reason);
                    damaged = damaged.or(Some(reason));
                }
                SlotState::Valid(info) => {
                    log::trace!(
                        target: "config",
                        "Slot valid (slot={} generation={} count={})",
                        slot,
                        info.generation,
                        info.sections
                    );
                    if best.is_none_or(|b| is_newer(info.generation, b.info.generation)) {
                        best = Some(Active { slot, info });
                    }
                }
            }
        }
        let open_state = match (best, damaged) {
            (Some(_), None) => ConfigOpenState::Valid,
            (Some(_), Some(_)) => ConfigOpenState::Recovered,
            (None, None) => ConfigOpenState::Empty,
            (None, Some(reason)) => return Err(ConfigError::CorruptStorage(reason)),
        };
        Ok((slot_size, best, open_state))
    }

    /// Erases the whole configuration region, valid, unknown or corrupted,
    /// and returns an empty store. This is the explicit way out of
    /// [`ConfigError::CorruptStorage`]; it discards every section.
    ///
    /// Both commit words are invalidated before anything is erased, so after
    /// an interruption the storage opens as empty, or as it was if not even
    /// the first commit word was invalidated. Repeating `format` completes it.
    pub fn format(mut storage: S) -> Result<Self, OpenFailure<S>> {
        let result = slot_size(&storage).and_then(|slot_size| {
            for slot in 0..2 {
                invalidate(&mut storage, slot * slot_size, slot_size)
                    .map_err(ConfigError::Storage)?;
            }
            for slot in 0..2 {
                erase_slot(&mut storage, slot * slot_size, slot_size)
                    .map_err(ConfigError::Storage)?;
            }
            Ok(slot_size)
        });
        match result {
            Ok(slot_size) => {
                log::info!(target: "config", "Storage formatted (slot_size_b={})", slot_size);
                Ok(Self {
                    storage,
                    slot_size,
                    active: None,
                    open_state: ConfigOpenState::Empty,
                    damaged: false,
                })
            }
            Err(error) => {
                log_failed("format", &error);
                Err(OpenFailure { storage, error })
            }
        }
    }

    /// How the storage looked when the store was opened (or formatted).
    pub fn open_state(&self) -> ConfigOpenState {
        self.open_state
    }

    /// Current health: like [`open_state`](Self::open_state), but a
    /// [`Recovered`](ConfigOpenState::Recovered) store becomes
    /// [`Valid`](ConfigOpenState::Valid) once an update overwrote the damaged
    /// slot, and an empty store becomes valid after its first update.
    pub fn state(&self) -> ConfigOpenState {
        match (self.active, self.damaged) {
            (None, _) => ConfigOpenState::Empty,
            (Some(_), true) => ConfigOpenState::Recovered,
            (Some(_), false) => ConfigOpenState::Valid,
        }
    }

    /// Generation of the active configuration, `None` if the store is empty.
    pub fn generation(&self) -> Option<u32> {
        self.active.map(|a| a.info.generation)
    }

    /// Slot (0 = A, 1 = B) holding the active configuration, for diagnostics.
    pub fn active_slot(&self) -> Option<usize> {
        self.active.map(|a| a.slot)
    }

    /// Number of sections in the active configuration.
    pub fn section_count(&self) -> usize {
        self.active.map_or(0, |a| a.info.sections)
    }

    pub fn storage(&self) -> &S {
        &self.storage
    }

    pub fn into_storage(self) -> S {
        self.storage
    }

    fn find(&mut self, id: SectionId) -> Result<Option<Entry>, ConfigError<S::Error>> {
        let Some(active) = self.active else {
            return Ok(None);
        };
        let mut records = active.info.records;
        while let Some(entry) = records.next(&mut self.storage).map_err(into_config)? {
            if entry.id == id {
                return Ok(Some(entry));
            }
        }
        Ok(None)
    }

    /// Loads section `T`, or `None` if it was never stored.
    ///
    /// The payload is decoded through a [`MAX_SECTION_PAYLOAD`](crate::MAX_SECTION_PAYLOAD) stack buffer
    /// with [`ConfigSection::decode_versioned`].
    ///
    /// # Errors
    ///
    /// [`ConfigError::Storage`] when the backend fails, [`ConfigError::Section`]
    /// when the stored payload or version cannot be decoded as `T`, and
    /// [`ConfigError::CorruptStorage`] when the records of the active slot are
    /// malformed.
    pub fn get<T: ConfigSection>(&mut self) -> Result<Option<T>, ConfigError<S::Error>> {
        let Some(entry) = self.find(T::ID)? else {
            return Ok(None);
        };
        let mut workspace = [0u8; MAX_SECTION_PAYLOAD];
        let payload = &mut workspace[..entry.payload_len];
        self.storage
            .read(entry.payload_offset, payload)
            .map_err(ConfigError::Storage)?;
        let value = T::decode_versioned(entry.version, payload)
            .inspect_err(|error| log_section_failed(T::ID, entry.version, error))?;
        Ok(Some(value))
    }

    /// Whether the section `T` is stored (without decoding it).
    ///
    /// # Errors
    ///
    /// As [`get`](Self::get), except that no decode error is possible.
    pub fn contains<T: ConfigSection>(&mut self) -> Result<bool, ConfigError<S::Error>> {
        Ok(self.find(T::ID)?.is_some())
    }

    /// Calls `f` for every stored section, known or not, without decoding.
    ///
    /// # Errors
    ///
    /// [`ConfigError::Storage`] or [`ConfigError::CorruptStorage`] when a record
    /// cannot be read; `f` may already have been called for earlier sections.
    pub fn for_each_section(
        &mut self,
        mut f: impl FnMut(SectionInfo),
    ) -> Result<(), ConfigError<S::Error>> {
        let Some(active) = self.active else {
            return Ok(());
        };
        let mut records = active.info.records;
        while let Some(entry) = records.next(&mut self.storage).map_err(into_config)? {
            f(entry.into());
        }
        Ok(())
    }

    /// Copies the raw typed payload of section `id` into `output`.
    ///
    /// Returns `None` when the section is not stored.
    ///
    /// # Errors
    ///
    /// [`ConfigError::BufferTooSmall`] (with the required length) when `output`
    /// is shorter than the payload, otherwise as [`get`](Self::get).
    pub fn read_raw(
        &mut self,
        id: SectionId,
        output: &mut [u8],
    ) -> Result<Option<SectionInfo>, ConfigError<S::Error>> {
        let Some(entry) = self.find(id)? else {
            return Ok(None);
        };
        let length = entry.payload_len;
        if output.len() < length {
            return Err(ConfigError::BufferTooSmall { required: length });
        }
        self.storage
            .read(entry.payload_offset, &mut output[..length])
            .map_err(ConfigError::Storage)?;
        Ok(Some(entry.into()))
    }

    /// Stores `value`, replacing the previous section `T` and preserving all
    /// other sections. The encoded size is taken from `minicbor::len`.
    ///
    /// The update is atomic: it is written to the inactive slot and becomes
    /// the configuration only when its commit word is programmed last. If it
    /// fails or power is lost before that, the previous configuration stays
    /// active.
    ///
    /// # Errors
    ///
    /// [`ConfigError::SectionTooLarge`] above [`MAX_SECTION_PAYLOAD`](crate::MAX_SECTION_PAYLOAD),
    /// [`ConfigError::StorageFull`] when the resulting document does not fit a
    /// slot, [`ConfigError::TooManySections`] above [`MAX_SECTIONS`](crate::MAX_SECTIONS),
    /// [`ConfigError::Storage`] when the backend fails,
    /// [`ConfigError::CorruptStorage`] when the active slot is invalid, and
    /// [`ConfigError::VerifyFailed`] when the read-back check of the written
    /// slot fails.
    pub fn set<T: ConfigSection>(&mut self, value: &T) -> Result<(), ConfigError<S::Error>> {
        let len = minicbor::len(value);
        self.check_section_size(T::ID, len)?;
        let edit = Edit::Set {
            id: T::ID,
            version: T::VERSION,
            len,
        };
        self.commit(edit, |writer| {
            minicbor::encode(value, &mut *writer).map_err(|_| EncodeError::Failed)
        })
    }

    /// Stores an already encoded section payload under `id`.
    ///
    /// The payload is stored as is; typed code is responsible for it being a
    /// valid encoding of the section type that owns `id`.
    ///
    /// # Errors
    ///
    /// As [`set`](Self::set).
    pub fn set_raw(
        &mut self,
        id: SectionId,
        version: u16,
        payload: &[u8],
    ) -> Result<(), ConfigError<S::Error>> {
        self.check_section_size(id, payload.len())?;
        let edit = Edit::Set {
            id,
            version,
            len: payload.len(),
        };
        self.commit(edit, |writer| {
            writer.put(payload);
            Ok(())
        })
    }

    fn check_section_size(&self, id: SectionId, len: usize) -> Result<(), ConfigError<S::Error>> {
        if len > MAX_SECTION_PAYLOAD {
            log::warn!(
                target: "config",
                "Section too large (id={} size_b={} max_b={})",
                id,
                len,
                MAX_SECTION_PAYLOAD
            );
            return Err(ConfigError::SectionTooLarge {
                id,
                len,
                max: MAX_SECTION_PAYLOAD,
            });
        }
        Ok(())
    }

    /// Removes section `T`; a no-op if it is absent.
    ///
    /// # Errors
    ///
    /// As [`remove_raw`](Self::remove_raw).
    pub fn remove<T: ConfigSection>(&mut self) -> Result<(), ConfigError<S::Error>> {
        self.remove_raw(T::ID)
    }

    /// Removes the section with the given ID, known or unknown to this firmware.
    ///
    /// Atomic like [`set`](Self::set).
    ///
    /// # Errors
    ///
    /// [`ConfigError::Storage`], [`ConfigError::CorruptStorage`] or
    /// [`ConfigError::VerifyFailed`], as for [`set`](Self::set).
    pub fn remove_raw(&mut self, id: SectionId) -> Result<(), ConfigError<S::Error>> {
        self.commit(Edit::Remove(id), |_| Ok(()))
    }

    /// Removes every section, including unknown ones.
    ///
    /// Low-level: runtime APIs must not expose this as a generic reset, since
    /// it also erases sections the firmware does not know about.
    ///
    /// # Errors
    ///
    /// As [`remove_raw`](Self::remove_raw).
    pub fn clear(&mut self) -> Result<(), ConfigError<S::Error>> {
        self.commit(Edit::Clear, |_| Ok(()))
    }

    /// Commits an unchanged copy of the active configuration to the other slot.
    ///
    /// Every section, including unknown versions and payloads, is copied
    /// without decoding. The generation advances even when no sections are
    /// present. On success the inactive slot is replaced by the current
    /// contents; the previous active slot remains committed. This is not a
    /// guarantee of physical erasure of data from flash.
    /// The active slot is validated against its cached metadata and CRC
    /// before the fallback slot is modified. If it has changed or become
    /// invalid, the refresh fails without modifying the fallback.
    ///
    /// # Errors
    ///
    /// As [`set`](Self::set). A failed final commit may nevertheless have
    /// reached flash; reopen the store before relying on its active state.
    pub fn refresh(&mut self) -> Result<(), ConfigError<S::Error>> {
        self.commit(Edit::Refresh, |_| Ok(()))
    }

    fn commit<F>(&mut self, edit: Edit, fill: F) -> Result<(), ConfigError<S::Error>>
    where
        F: FnOnce(&mut SlotWriter<'_, S>) -> Result<(), EncodeError>,
    {
        log_edit(&edit);
        let result = self.commit_inner(edit, fill);
        match &result {
            Ok(()) => log::debug!(
                target: "config",
                "Commit succeeded (slot={:?} generation={:?})",
                self.active_slot(),
                self.generation()
            ),
            Err(error) => log_failed("commit", error),
        }
        result
    }

    fn commit_inner<F>(&mut self, edit: Edit, fill: F) -> Result<(), ConfigError<S::Error>>
    where
        F: FnOnce(&mut SlotWriter<'_, S>) -> Result<(), EncodeError>,
    {
        let slot_size = self.slot_size;
        let limit = slot_size - COMMIT_WORD_SIZE;
        let (target, source) = match self.active {
            Some(active) => (1 - active.slot, Some(active)),
            None => (0, None),
        };
        if let Some(active) = source {
            self.validate_active(active)?;
        }
        let new_record = match edit {
            Edit::Set { id, version, len } => record_total(record_len(id, version, len)),
            _ => 0,
        };

        // Plan: compute the exact size of the resulting document without
        // touching the flash.
        let mut records_total = 0usize;
        let mut count = 0usize;
        let mut replaced = false;
        let mut removed = false;
        if let Some(active) = source {
            let mut records = active.info.records;
            while let Some(entry) = records.next(&mut self.storage).map_err(into_config)? {
                let size = match edit {
                    Edit::Set { id, .. } if id == entry.id => {
                        replaced = true;
                        new_record
                    }
                    Edit::Remove(id) if id == entry.id => {
                        removed = true;
                        continue;
                    }
                    Edit::Clear => {
                        removed = true;
                        continue;
                    }
                    _ => record_total(entry.record_len),
                };
                records_total += size;
                count += 1;
            }
        }
        match edit {
            Edit::Set { .. } if !replaced => {
                records_total += new_record;
                count += 1;
            }
            Edit::Remove(_) | Edit::Clear if !removed => return Ok(()),
            _ => {}
        }
        if count > MAX_SECTIONS {
            return Err(ConfigError::TooManySections);
        }

        let generation = source.map_or(1, |a| a.info.generation.wrapping_add(1));
        let payload_len = 1
            + (1 + head_len(u64::from(FORMAT_VERSION)))
            + (1 + head_len(u64::from(generation)))
            + (1 + head_len(count as u64))
            + records_total;
        // The CRC is encoded last; reserve its largest encoding.
        let envelope_len = 1 + 1 + head_len(payload_len as u64) + payload_len + 1 + 5;
        if envelope_len > limit {
            return Err(ConfigError::StorageFull);
        }

        // Make the inactive slot uncommitted before erasing it: an interrupted
        // erase then never leaves a committed but half-erased slot behind,
        // whatever order the flash erases its cells in.
        log::trace!(
            target: "config",
            "Committing slot (slot={} generation={} count={})",
            target,
            generation,
            count
        );
        let target_base = target * slot_size;
        invalidate(&mut self.storage, target_base, slot_size).map_err(ConfigError::Storage)?;
        erase_slot(&mut self.storage, target_base, slot_size).map_err(ConfigError::Storage)?;

        let mut fill = Some(fill);
        let mut writer = SlotWriter::new(&mut self.storage, target_base, limit);

        encoded(&mut writer, |e| {
            e.map(2)?.u8(0)?;
            Ok(())
        })?;
        let (head, size) = bytes_head(payload_len);
        writer.put(&head[..size]);
        writer.check()?;

        let payload_start = writer.position();
        writer.start_crc();
        encoded(&mut writer, |e| {
            e.map(3)?
                .u8(0)?
                .u16(FORMAT_VERSION)?
                .u8(1)?
                .u32(generation)?
                .u8(2)?
                .array(count as u64)?;
            Ok(())
        })?;

        if let Some(active) = source {
            let mut records = active.info.records;
            while let Some(entry) = records.next(writer.storage).map_err(into_config)? {
                match edit {
                    Edit::Set { id, version, len } if id == entry.id => {
                        write_record(&mut writer, id, version, len, fill.take())?;
                    }
                    Edit::Remove(id) if id == entry.id => {}
                    Edit::Clear => {}
                    _ => copy_record(&mut writer, &entry)?,
                }
            }
        }
        if let Edit::Set { id, version, len } = edit
            && !replaced
        {
            write_record(&mut writer, id, version, len, fill.take())?;
        }
        if writer.position() - payload_start != payload_len {
            return Err(ConfigError::VerifyFailed);
        }

        let crc = writer.finish_crc();
        encoded(&mut writer, |e| {
            e.u8(1)?.u32(crc)?;
            Ok(())
        })?;
        writer.finish();
        writer.check()?;
        drop(writer);

        // Read the whole candidate back before it can become active.
        match inspect(&mut self.storage, target_base, slot_size, false)
            .map_err(ConfigError::Storage)?
        {
            SlotState::Valid(info)
                if info.generation == generation
                    && info.payload_len == payload_len
                    && info.sections == count => {}
            _ => return Err(ConfigError::VerifyFailed),
        }

        if let Some(active) = source {
            self.validate_active(active)?;
        }

        // The commit word is written last: it makes the slot valid.
        let committed = self
            .storage
            .write(
                target_base + slot_size - COMMIT_WORD_SIZE,
                &COMMIT_WORD.to_le_bytes(),
            )
            .and_then(|()| inspect(&mut self.storage, target_base, slot_size, true));
        let info = match committed {
            Ok(SlotState::Valid(info)) => info,
            failed => {
                // The word may have been programmed before the failure: a restart would load
                // the new slot, so the store must agree with the flash, not with the old state.
                if let Ok((_, active, _)) = Self::scan(&mut self.storage) {
                    self.active = active;
                }
                return Err(match failed {
                    Err(error) => ConfigError::Storage(error),
                    Ok(_) => ConfigError::VerifyFailed,
                });
            }
        };
        self.active = Some(Active { slot: target, info });
        // The damaged slot, if any, was the inactive one and is now replaced.
        self.damaged = false;
        Ok(())
    }

    fn validate_active(&mut self, active: Active) -> Result<(), ConfigError<S::Error>> {
        match inspect(
            &mut self.storage,
            active.slot * self.slot_size,
            self.slot_size,
            true,
        )
        .map_err(ConfigError::Storage)?
        {
            SlotState::Valid(info) if info == active.info => Ok(()),
            SlotState::Invalid(reason) => Err(ConfigError::CorruptStorage(reason)),
            SlotState::Valid(_) | SlotState::Uncommitted => Err(ConfigError::VerifyFailed),
        }
    }
}

fn log_edit(edit: &Edit) {
    match edit {
        Edit::Set { id, version, len } => {
            log::debug!(
                target: "config",
                "Committing section set (id={} version={} size_b={})",
                id,
                version,
                len
            )
        }
        Edit::Remove(id) => log::debug!(target: "config", "Committing section removal (id={})", id),
        Edit::Clear => log::debug!(target: "config", "Committing removal of all sections"),
        Edit::Refresh => log::debug!(target: "config", "Refreshing configuration slot"),
    }
}

fn log_opened(slot_size: usize, active: Option<&Active>, state: ConfigOpenState) {
    match active {
        Some(active) => log::info!(
            target: "config",
            "Storage opened: {:?} (slot={} generation={} count={} slot_size_b={})",
            state,
            active.slot,
            active.info.generation,
            active.info.sections,
            slot_size
        ),
        None => {
            log::info!(target: "config", "Storage opened: {:?} (slot_size_b={})", state, slot_size)
        }
    }
}

#[cold]
#[inline(never)]
fn log_slot_invalid(slot: usize, reason: Corruption) {
    log::warn!(target: "config", "Slot invalid: {:?} (slot={})", reason, slot);
}

#[cold]
#[inline(never)]
fn log_corrupt(reason: Corruption) {
    log::warn!(target: "config", "Corrupt record in the active slot: {:?}", reason);
}

#[cold]
#[inline(never)]
fn log_section_failed(id: SectionId, version: u16, error: &SectionError) {
    log::warn!(
        target: "config",
        "Section decode failed: {:?} (id={} version={})",
        error,
        id,
        version
    );
}

// The backend error is not `Debug`: it is reduced to a marker.
fn without_backend<E>(error: &ConfigError<E>) -> ConfigError<()> {
    match error {
        ConfigError::Storage(_) => ConfigError::Storage(()),
        ConfigError::Section(error) => ConfigError::Section(*error),
        ConfigError::InvalidStorage(reason) => ConfigError::InvalidStorage(reason),
        ConfigError::CorruptStorage(reason) => ConfigError::CorruptStorage(*reason),
        ConfigError::SectionTooLarge { id, len, max } => ConfigError::SectionTooLarge {
            id: *id,
            len: *len,
            max: *max,
        },
        ConfigError::StorageFull => ConfigError::StorageFull,
        ConfigError::TooManySections => ConfigError::TooManySections,
        ConfigError::EncodeMismatch { id } => ConfigError::EncodeMismatch { id: *id },
        ConfigError::VerifyFailed => ConfigError::VerifyFailed,
        ConfigError::Encode(error) => ConfigError::Encode(*error),
        ConfigError::BufferTooSmall { required } => ConfigError::BufferTooSmall {
            required: *required,
        },
    }
}

#[cold]
#[inline(never)]
fn log_failed<E>(operation: &'static str, error: &ConfigError<E>) {
    log::warn!(
        target: "config",
        "Storage {} failed: {:?}",
        operation,
        without_backend(error)
    );
}

fn into_config<E>(fault: Fault<E>) -> ConfigError<E> {
    match fault {
        Fault::Storage(error) => ConfigError::Storage(error),
        Fault::Corrupt(reason) => {
            log_corrupt(reason);
            ConfigError::CorruptStorage(reason)
        }
    }
}

fn write_record<S, F>(
    writer: &mut SlotWriter<'_, S>,
    id: SectionId,
    version: u16,
    payload_len: usize,
    fill: Option<F>,
) -> Result<(), ConfigError<S::Error>>
where
    S: ConfigStorage,
    F: FnOnce(&mut SlotWriter<'_, S>) -> Result<(), EncodeError>,
{
    let len = record_len(id, version, payload_len);
    let (head, size) = bytes_head(len);
    writer.put(&head[..size]);
    let start = writer.position();
    encoded(writer, |e| {
        e.array(3)?.u64(id.0)?.u16(version)?;
        Ok(())
    })?;
    let (head, size) = bytes_head(payload_len);
    writer.put(&head[..size]);
    if let Some(fill) = fill {
        let result = fill(writer);
        writer.check()?;
        result.map_err(ConfigError::Encode)?;
    }
    writer.check()?;
    if writer.position() - start != len {
        return Err(ConfigError::EncodeMismatch { id });
    }
    Ok(())
}

/// Copies a record verbatim without decoding it.
fn copy_record<S: ConfigStorage>(
    writer: &mut SlotWriter<'_, S>,
    entry: &Entry,
) -> Result<(), ConfigError<S::Error>> {
    let (head, size) = bytes_head(entry.record_len);
    writer.put(&head[..size]);
    let mut chunk = [0u8; CHUNK];
    let mut done = 0;
    while done < entry.record_len {
        let n = CHUNK.min(entry.record_len - done);
        writer
            .storage
            .read(entry.record_offset + done, &mut chunk[..n])
            .map_err(ConfigError::Storage)?;
        writer.put(&chunk[..n]);
        writer.check()?;
        done += n;
    }
    Ok(())
}
