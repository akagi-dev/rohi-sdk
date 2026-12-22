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

//! The one SPI flash of the device and the partitions that live on it.
//!
//! ```text
//! FLASH peripheral ─► EspFlash ─► SharedFlash ─┬─► rohi-cfg  config owner task
//!                                                  └─► rohi-log  logging task
//! ```
//!
//! [`init`] takes the peripheral once, reads the partition table and returns a
//! [`Flash`] handle with the two regions. The handle only serializes
//! operations; what a region may be used for is decided by its owner, which
//! never names the other's bytes.

use esp_hal::peripherals::FLASH;
use log::{error, info};
use rohi_sdk::esp::config::esp::{
    EspFlash, PartitionError, log_partition_region, partition_region,
};
use rohi_sdk::esp::config::{FlashCell, FlashRegion, SharedFlash};
use static_cell::StaticCell;

use crate::tasks::RawMutex;

/// The flash driver behind its lock.
static SHARED: StaticCell<FlashCell<RawMutex, EspFlash<'static>>> = StaticCell::new();

/// A handle to the device flash.
pub type Flash = SharedFlash<RawMutex, EspFlash<'static>>;

/// Where the partitions are: each lookup can fail independently, and a missing
/// partition only takes its owner out of service.
pub struct Partitions {
    /// The `rohi-cfg` configuration region.
    pub config: Result<FlashRegion, PartitionError>,
    /// The `rohi-log` persistent log region.
    pub log: Result<FlashRegion, PartitionError>,
}

/// Takes the flash peripheral, finds the partitions and shares the driver.
/// Call once at boot. `None` if the flash chip is not recognized: no partition can be located.
pub fn init(mut peripheral: FLASH<'static>) -> Option<(Flash, Partitions)> {
    let partitions = Partitions {
        config: partition_region(&mut peripheral),
        log: log_partition_region(&mut peripheral),
    };
    match &partitions.log {
        Ok(region) => info!("Log partition @ {:#x}+{:#x}", region.offset, region.length),
        Err(error) => error!("Log partition unavailable: {:?}", error),
    }
    let driver = EspFlash::from_peripheral(peripheral)
        .inspect_err(|error| error!(target: "flash", "Chip not recognized (err={error:?})"))
        .ok()?;
    let cell = SHARED.init(Flash::cell(driver));
    #[cfg(feature = "crash-inject")]
    cell.lock(|flash| {
        // The lock and the driver are held, as in the middle of a write.
        let _driver = flash.borrow_mut();
        super::inject::at("flash");
    });
    Some((Flash::new(cell), partitions))
}
