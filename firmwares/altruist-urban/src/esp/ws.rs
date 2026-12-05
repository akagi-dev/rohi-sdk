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

//! Fixed-resource WebSocket listener over the existing Embassy TCP buffer pool.
//!
//! The portable `rohi-control-ws` implementation owns Upgrade, frames and PSK security.
//! This task owns only acceptance, absolute deadlines and network/configuration recovery.
//! Browser origins are denied unless `ROHI_WS_ORIGIN` is set at build time to one exact
//! origin. Hardware coexistence and stack high-water marks are not verified.

use core::net::Ipv4Addr;
use core::time::Duration;

use embassy_futures::select::{Either, select};
use embassy_time::{Instant, Timer, with_deadline};
use embedded_io_async::{ErrorType, Read, Write};
use rohi_sdk::control::{EndpointSettings, EndpointState, Transport};
use rohi_sdk::esp::net::EspTcpConnection;
use rohi_sdk::net::{IpBackend, NetError};
use rohi_sdk::ws::{Acceptor, ControlWs, Timed};

use super::control::HUB;
use super::resources::{Ip, TCP_CONNECTIONS, TCP_RX_BUFFER, TCP_TX_BUFFER};

type Socket = EspTcpConnection<'static, TCP_CONNECTIONS, TCP_RX_BUFFER, TCP_TX_BUFFER>;

struct Connection {
    socket: Socket,
    deadline: Option<Instant>,
    epoch: u32,
}

impl Connection {
    fn deadline(&self) -> Instant {
        self.deadline
            .unwrap_or_else(|| Instant::now() + embassy_time::Duration::from_secs(60))
    }
}

impl ErrorType for Connection {
    type Error = NetError;
}

impl Read for Connection {
    async fn read(&mut self, buf: &mut [u8]) -> Result<usize, NetError> {
        let epoch = self.epoch;
        if crate::control::access().ws_psk_epoch() != epoch {
            return Err(NetError::ConnectionReset);
        }
        let deadline = self.deadline();
        let read = async {
            match select(self.socket.read(buf), key_changed(epoch)).await {
                Either::First(result) => result,
                Either::Second(()) => Err(NetError::ConnectionReset),
            }
        };
        with_deadline(deadline, read)
            .await
            .map_err(|_| NetError::Timeout)?
    }
}

impl Write for Connection {
    async fn write(&mut self, buf: &[u8]) -> Result<usize, NetError> {
        with_deadline(self.deadline(), self.socket.write(buf))
            .await
            .map_err(|_| NetError::Timeout)?
    }

    async fn flush(&mut self) -> Result<(), NetError> {
        with_deadline(self.deadline(), self.socket.flush())
            .await
            .map_err(|_| NetError::Timeout)?
    }
}

impl Timed for Connection {
    fn set_deadline(&mut self, limit: Option<Duration>) {
        self.deadline = limit.map(|duration| {
            Instant::now()
                + embassy_time::Duration::from_micros(
                    duration.as_micros().min(u64::MAX as u128) as u64
                )
        });
    }
}

struct Listener {
    ip: &'static Ip,
    settings: EndpointSettings,
}

impl Acceptor for Listener {
    type Stream = Connection;
    type Error = NetError;

    async fn accept(&mut self) -> Result<Connection, NetError> {
        let socket = self
            .ip
            .accept(Ipv4Addr::from(self.settings.address), self.settings.port)
            .await?;
        Ok(Connection {
            socket,
            deadline: None,
            epoch: crate::control::access().ws_psk_epoch(),
        })
    }
}

async fn key_changed(epoch: u32) {
    loop {
        if crate::control::access().ws_psk_epoch() != epoch {
            return;
        }
        Timer::after_millis(250).await;
    }
}

async fn changed(ip: &Ip, settings: EndpointSettings) {
    let address = ip.local_address();
    loop {
        Timer::after_millis(250).await;
        let access = crate::control::access();
        if !ip.is_ready()
            || ip.local_address() != address
            || access.stats(Transport::Ws).settings != settings
        {
            return;
        }
    }
}

/// Serves one WebSocket client at a time alongside BLE through the same hub slot.
///
/// With no IP interface this task waits without reserving TCP resources. A network,
/// endpoint-setting or PSK change drops the pending listener/session and its keys.
#[embassy_executor::task]
pub async fn control_ws_task(ip: &'static Ip) {
    let access = crate::control::access();
    access.expect(Transport::Ws);
    loop {
        access.set_state(Transport::Ws, EndpointState::Disabled);
        ip.wait_ready().await;
        let mut settings = access.stats(Transport::Ws).settings;
        if settings.port == 0 {
            let mut random = [0; 2];
            if !access.fill_random(&mut random) {
                access.set_state(Transport::Ws, EndpointState::Failed);
                Timer::after_secs(1).await;
                continue;
            }
            settings.port = 49152 | (u16::from_be_bytes(random) & 0x3fff);
            access.set_listening(Transport::Ws, settings.address, settings.port);
        }
        log::info!(target: "control.ws", "Listener started (addr={} port={})",
            Ipv4Addr::from(settings.address), settings.port);
        let listener = Listener { ip, settings };
        let configured_origin = option_env!("ROHI_WS_ORIGIN").filter(|origin| !origin.is_empty());
        let origins = [configured_origin.unwrap_or("")];
        let mut control = ControlWs::with_psk(listener, &HUB, crate::control::WsKey).with_origins(
            if configured_origin.is_some() {
                &origins
            } else {
                &[]
            },
        );
        access.set_state(Transport::Ws, EndpointState::Running);
        match select(control.run(), changed(ip, settings)).await {
            Either::First(error) => {
                access.set_state(Transport::Ws, EndpointState::Failed);
                log::warn!(target: "control.ws", "Listener restarting (err={:?})", error);
                Timer::after_secs(1).await;
            }
            Either::Second(()) => {}
        }
    }
}
