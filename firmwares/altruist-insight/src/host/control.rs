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

//! The control plane of the Altruist Insight on the host.
//!
//! One [`Controller`] over the portable [`InsightDevice`] runs in one
//! `control_task` and serves every transport the build enables. WebSocket
//! (`std-ws`) and BLE (`std-ble`) are thin frontends: they frame their bytes
//! into the slots of one [`ControlHub`] and never call the controller.
//!
//! ```text
//! rohi CLI -> WebSocket (rohi-control-ws) -> ControlWs --+
//!                                                            +-> ControlHub -> control_task
//! mobile   -> GATT (BlueZ, rohi-control-ble) -> ControlBle --+   (one Controller, InsightDevice)
//! ```
//!
//! The access policy follows the access mode of the WebSocket endpoint ([`crate::control::access`]):
//! `protected` by default, where a plaintext client may read and a client that completed the
//! handshake with the pre-shared key (authenticated, encrypted records) may do everything;
//! `open` and `private` are the other two. BLE is open (no pairing, no link encryption). WebSocket is bound to the loopback address
//! unless the developer asks otherwise, see
//! [`Args::unsafe_allow_remote`](super::args::Args::unsafe_allow_remote).

use rohi_sdk::control::{AccessPolicy, ControlHub, Controller, DeviceInfo};
use rohi_sdk::host::NativeIp;
use rohi_sdk::net::{BleProbe, BleState, NetworkHandle};
use rohi_sdk::sim::ip::SimIp;
use static_cell::StaticCell;

use super::logging;
use crate::build::{BOARD, BUILD, FIRMWARE};
use crate::control::{InsightDevice, Platform, ServicesSlot};
use crate::{config, identity, reboot};

/// The IP backend of the host platform: the sockets of the host behind the
/// faults of the simulated world.
pub type HostIp = SimIp<NativeIp>;

/// The view of the BLE peripheral for the `wireless` service.
#[cfg(feature = "std-ble")]
pub type HostBle = rohi_sdk::host::ble::BluezProbe;

/// The view of the BLE peripheral for the `wireless` service.
#[cfg(not(feature = "std-ble"))]
pub type HostBle = NoBle;

/// The BLE view of a build without a BLE peripheral: it is disabled, not
/// pretending to advertise.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoBle;

impl BleProbe for NoBle {
    fn state(&self) -> BleState {
        BleState::Disabled
    }
}

/// The control backend of the Altruist Insight on the host.
pub type HostDevice = InsightDevice<HostBle, logging::Service>;

/// The controller every transport serves, through the [`HUB`].
pub type HostController = Controller<HostDevice, AccessPolicy<'static>>;

/// The request slots of the control worker: one per live connection of the two
/// transports.
pub static HUB: ControlHub<'static, 2> = ControlHub::new();

static SERVICES: ServicesSlot<HostBle, logging::Service> = StaticCell::new();
static CONTROLLER: StaticCell<HostController> = StaticCell::new();

/// The controller over the runtime handles of the application, built once.
///
/// `network` is the IP data plane; `ble` the view of the BLE peripheral for
/// the `wireless` service.
pub fn controller(
    network: Option<NetworkHandle<'static, HostIp>>,
    ble: HostBle,
) -> &'static HostController {
    let device = crate::control::device(
        Platform {
            info: DeviceInfo {
                firmware: FIRMWARE,
                board: BOARD,
                build: BUILD,
            },
            services: &SERVICES,
            network,
            heap: None,
            ble,
            logging: logging::runtime().service(),
            reboot: reboot::request,
            entropy: super::app::host_entropy,
            boot_report: || None,
        },
        config::handle(),
        identity::start(config::handle()),
    );
    HUB.bind(crate::control::access());
    CONTROLLER.init(Controller::new(
        device,
        AccessPolicy::new(crate::control::access()),
    ))
}

/// Records the control listener, which the launch options may have moved away
/// from the stored `control` settings; `None` when it could not listen (`failed`).
#[cfg(feature = "std-ws")]
pub fn record_ws(listening: Option<std::net::SocketAddr>) {
    use rohi_sdk::control::{EndpointState, Transport};

    let access = crate::control::access();
    match listening {
        Some(address) => {
            let octets = match address.ip() {
                std::net::IpAddr::V4(address) => address.octets(),
                std::net::IpAddr::V6(_) => [0; 4],
            };
            access.set_listening(Transport::Ws, octets, address.port());
            access.set_state(Transport::Ws, EndpointState::Running);
        }
        None => {
            access.set_listening(Transport::Ws, [0; 4], 0);
            access.set_state(Transport::Ws, EndpointState::Failed);
        }
    }
}

/// The control worker: the one task that runs the controller.
#[embassy_executor::task]
pub async fn control_task(controller: &'static HostController) {
    HUB.serve(controller).await
}

/// Serves control requests received over WebSocket with an exact browser Origin allowlist.
#[cfg(feature = "std-ws")]
#[embassy_executor::task]
pub async fn ws_task(acceptor: rohi_sdk::host::TcpAcceptor, origins: Vec<String>) {
    let origins: Vec<&str> = origins.iter().map(String::as_str).collect();
    let mut control = rohi_sdk::ws::ControlWs::with_psk(acceptor, &HUB, crate::control::WsKey)
        .with_origins(&origins);
    let error = control.run().await;
    log::error!(target: "control.ws", "Listener failed (err={error})");
    crate::control::access().set_state(
        rohi_sdk::control::Transport::Ws,
        rohi_sdk::control::EndpointState::Failed,
    );
}

/// Serves control requests received over the BLE peripheral.
#[cfg(feature = "std-ble")]
#[embassy_executor::task]
pub async fn ble_task(transport: rohi_sdk::host::ble::BluezBle) {
    let mut control = rohi_sdk::ble::ControlBle::new(transport, &HUB);
    control.run().await
}
