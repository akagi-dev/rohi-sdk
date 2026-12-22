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

//! `embedded-storage` NOR flash over the `esp-hal` flash driver.
//!
//! The capacity comes from the ROM-cached JEDEC id, the same source the
//! partition table is read through. `esp-storage` instead queries the chip
//! with a live `RDID` command, which can answer `0` on the ESP32-C6 and make
//! every region look out of range.

use embedded_storage::nor_flash::{
    ErrorType, MultiwriteNorFlash, NorFlash, NorFlashError, NorFlashErrorKind, ReadNorFlash,
};
use esp_hal::Blocking;
use esp_hal::flash::{ConfigError, Error, Flash};

const WORD: usize = 4;
const CHUNK_WORDS: usize = 16;

/// Failure of the `esp-hal` flash driver.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EspFlashError(pub Error);

impl NorFlashError for EspFlashError {
    fn kind(&self) -> NorFlashErrorKind {
        match self.0 {
            Error::NotAligned => NorFlashErrorKind::NotAligned,
            Error::OutOfBounds => NorFlashErrorKind::OutOfBounds,
            _ => NorFlashErrorKind::Other,
        }
    }
}

/// The internal SPI flash as a [`NorFlash`] with 4-byte reads and writes and
/// 4096-byte erases.
///
/// Offsets and lengths of reads and writes must be multiples of four. Data goes
/// through a 64-byte stack buffer because the driver only accepts word slices
/// in DRAM. Flash encryption is not supported.
pub struct EspFlash<'d> {
    driver: Flash<'d, Blocking>,
}

impl<'d> EspFlash<'d> {
    /// Wraps the driver.
    pub fn new(driver: Flash<'d, Blocking>) -> Self {
        Self { driver }
    }

    /// Builds the driver on the peripheral.
    ///
    /// # Errors
    ///
    /// [`ConfigError::UnknownFlashChip`] if the flash chip is not recognized.
    pub fn from_peripheral(flash: esp_hal::peripherals::FLASH<'d>) -> Result<Self, ConfigError> {
        Flash::new(flash, esp_hal::flash::Config::default()).map(Self::new)
    }

    fn check(offset: u32, len: usize) -> Result<(), EspFlashError> {
        if (offset as usize).is_multiple_of(WORD) && len.is_multiple_of(WORD) {
            Ok(())
        } else {
            Err(EspFlashError(Error::NotAligned))
        }
    }
}

impl ErrorType for EspFlash<'_> {
    type Error = EspFlashError;
}

impl ReadNorFlash for EspFlash<'_> {
    const READ_SIZE: usize = WORD;

    fn read(&mut self, offset: u32, bytes: &mut [u8]) -> Result<(), Self::Error> {
        Self::check(offset, bytes.len())?;
        let mut words = [0u32; CHUNK_WORDS];
        let mut at = offset;
        for chunk in bytes.chunks_mut(CHUNK_WORDS * WORD) {
            let part = &mut words[..chunk.len() / WORD];
            self.driver.read(at, part).map_err(EspFlashError)?;
            let (out, _) = chunk.as_chunks_mut::<WORD>();
            for (out, word) in out.iter_mut().zip(part.iter()) {
                *out = word.to_le_bytes();
            }
            at = at.saturating_add(chunk.len() as u32);
        }
        Ok(())
    }

    fn capacity(&self) -> usize {
        self.driver.capacity()
    }
}

impl NorFlash for EspFlash<'_> {
    const WRITE_SIZE: usize = WORD;
    const ERASE_SIZE: usize = Flash::<Blocking>::SECTOR_SIZE as usize;

    fn write(&mut self, offset: u32, bytes: &[u8]) -> Result<(), Self::Error> {
        Self::check(offset, bytes.len())?;
        let mut words = [0u32; CHUNK_WORDS];
        let mut at = offset;
        for chunk in bytes.chunks(CHUNK_WORDS * WORD) {
            let part = &mut words[..chunk.len() / WORD];
            let (raw, _) = chunk.as_chunks::<WORD>();
            for (word, raw) in part.iter_mut().zip(raw) {
                *word = u32::from_le_bytes(*raw);
            }
            // SAFETY: the callers only write data partitions, which are never
            // mapped for instruction fetch or read-only data.
            unsafe { self.driver.write(at, part) }.map_err(EspFlashError)?;
            at = at.saturating_add(chunk.len() as u32);
        }
        Ok(())
    }

    fn erase(&mut self, from: u32, to: u32) -> Result<(), Self::Error> {
        // SAFETY: as for `write`, only data partitions are erased.
        unsafe { self.driver.erase(from, to) }.map_err(EspFlashError)
    }
}

impl MultiwriteNorFlash for EspFlash<'_> {}
