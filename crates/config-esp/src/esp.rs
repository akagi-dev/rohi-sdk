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

//! ESP32 flash driver and configuration partition lookup.
//!
//! [`config_storage`] reads the partition table from flash, finds the data
//! partition labelled [`PARTITION_LABEL`]
//! (`rohi-cfg`; only the label and the data type identify it, the sub-type is
//! not parsed), requires at least two erase sectors and builds an
//! [`EspConfigStorage`] on [`EspFlash`], a NOR flash over the `esp-hal` flash
//! driver. The errors are the typed [`PartitionError`]. [`EspFlash`] implements
//! [`MultiwriteNorFlash`](embedded_storage::nor_flash::MultiwriteNorFlash),
//! which the store needs to program a commit word more than once; encrypted
//! flash would not qualify. The storage knows nothing about CBOR, sections or
//! any feature's configuration.
//!
//! Enabled by the `esp32c3` or `esp32c6` feature (exactly one). The expected
//! partition tables are described in [`layout`](crate::layout).

use esp_bootloader_esp_idf::partitions::{
    PARTITION_TABLE_MAX_LEN, PartitionTable, read_partition_table,
};
use esp_hal::flash::{Config, Flash};
use esp_hal::peripherals::FLASH;

use crate::layout::{LOG_PARTITION_LABEL, PARTITION_LABEL, SECTOR_SIZE};
use crate::{EspConfigStorage, EspStorageError, FlashRegion};

mod flash;

pub use flash::{EspFlash, EspFlashError};

const DATA_PARTITION_TYPE: u8 = 1;

// Run once per boot, out of line to keep the frames of the callers small.
#[cold]
#[inline(never)]
fn warn_partition(label: &str, error: PartitionError) {
    log::warn!(target: "config.flash", "Partition not usable (label={label} err={error:?})");
}

#[cold]
#[inline(never)]
fn warn_table(error: &dyn core::fmt::Debug) {
    log::warn!(target: "config.flash", "Cannot read the partition table (err={error:?})");
}

#[cold]
#[inline(never)]
fn info_partition(label: &str, region: FlashRegion) {
    log::info!(
        target: "config.flash",
        "Partition found (label={label} offset={:#x} size_b={})",
        region.offset,
        region.length,
    );
}

/// Failure to locate the configuration partition.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PartitionError {
    /// The partition table could not be read or is invalid.
    PartitionTable,
    /// No data partition labelled [`PARTITION_LABEL`] exists.
    NotFound,
    /// The partition is too small for two A/B slots.
    TooSmall,
    /// The partition is not usable as a flash region.
    Region(EspStorageError),
}

fn find_region(table: &PartitionTable<'_>) -> Result<FlashRegion, PartitionError> {
    find_labelled(table, PARTITION_LABEL, 2)
}

fn find_labelled(
    table: &PartitionTable<'_>,
    label: &str,
    min_sectors: usize,
) -> Result<FlashRegion, PartitionError> {
    let found = table.iter().find(|entry| {
        // The sub-type is deliberately not parsed: only the label and the
        // data type identify a ROHI partition.
        entry.raw_type() == DATA_PARTITION_TYPE && entry.label_as_str() == label
    });
    let Some(entry) = found else {
        warn_partition(label, PartitionError::NotFound);
        return Err(PartitionError::NotFound);
    };
    let region = FlashRegion::new(entry.offset() as usize, entry.len() as usize);
    if region.length < min_sectors * SECTOR_SIZE {
        warn_partition(label, PartitionError::TooSmall);
        return Err(PartitionError::TooSmall);
    }
    info_partition(label, region);
    Ok(region)
}

fn read_table<'a>(
    flash: &mut FLASH<'_>,
    buffer: &'a mut [u8; PARTITION_TABLE_MAX_LEN],
) -> Result<PartitionTable<'a>, PartitionError> {
    let mut driver = Flash::new(flash.reborrow(), Config::default()).map_err(|error| {
        warn_table(&error);
        PartitionError::PartitionTable
    })?;
    read_partition_table(&mut driver, buffer).map_err(|error| {
        warn_table(&error);
        PartitionError::PartitionTable
    })
}

/// Resolves the persistent log region (`rohi-log`) from the on-flash partition
/// table.
///
/// # Errors
///
/// [`PartitionError::PartitionTable`] if the table cannot be read,
/// [`PartitionError::NotFound`] if there is no data partition labelled
/// `rohi-log`, [`PartitionError::TooSmall`] if it is smaller than four erase
/// sectors (two ring sectors for two one-sector segments and the two sectors of
/// the format header).
pub fn log_partition_region(flash: &mut FLASH<'_>) -> Result<FlashRegion, PartitionError> {
    let mut buffer = [0u8; PARTITION_TABLE_MAX_LEN];
    let table = read_table(flash, &mut buffer)?;
    find_labelled(&table, LOG_PARTITION_LABEL, 4)
}

/// Resolves the configuration region from the on-flash partition table.
///
/// # Errors
///
/// [`PartitionError::PartitionTable`] if the table cannot be read,
/// [`PartitionError::NotFound`] if there is no data partition labelled
/// `rohi-cfg`, [`PartitionError::TooSmall`] if it is smaller than two erase
/// sectors.
pub fn partition_region(flash: &mut FLASH<'_>) -> Result<FlashRegion, PartitionError> {
    let mut buffer = [0u8; PARTITION_TABLE_MAX_LEN];
    let table = read_table(flash, &mut buffer)?;
    find_region(&table)
}

/// Builds the configuration storage on the `rohi-cfg` partition.
///
/// Takes the flash peripheral by value: the returned storage owns the driver built on it. Pass it to
/// [`rohi_config::ConfigStore::open`] (see
/// `firmwares/altruist-urban/src/esp/config.rs` and `examples/src/bin/config.rs`
/// for complete use).
///
/// # Errors
///
/// The errors of [`partition_region`], and [`PartitionError::Region`] if the
/// partition is not a valid [`FlashRegion`] for the flash (for example not
/// erase-sector aligned).
pub fn config_storage(
    mut flash: FLASH<'static>,
) -> Result<EspConfigStorage<EspFlash<'static>>, PartitionError> {
    let region = partition_region(&mut flash)?;
    let driver = EspFlash::from_peripheral(flash).map_err(|error| {
        warn_table(&error);
        PartitionError::PartitionTable
    })?;
    EspConfigStorage::new(driver, region).map_err(|error| {
        warn_partition(PARTITION_LABEL, PartitionError::Region(error));
        PartitionError::Region(error)
    })
}
