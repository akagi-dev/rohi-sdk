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

//! End-to-end tests: a real simulator process driven through the real `rohi`
//! client over the WebSocket control transport and the management interface.
//!
//! Every test runs its own simulator on free ports with its own storage, and
//! waits for the READY line and for observable state, never for a fixed time.

mod common;

use std::time::Duration;

use common::*;
use rohi::model::{ActionAccess, ActionOutcome, ErrorCode, ServiceHealth, Value};
use rohi::{Device, Error, WsLink};
use tempfile::TempDir;

const WAIT: Duration = Duration::from_secs(20);

/// A scenario with fast sensors and a short freshness window.
fn scenario(dir: &TempDir, extra: &str) -> std::path::PathBuf {
    let path = dir.path().join("scenario.toml");
    std::fs::write(
        &path,
        format!(
            "[sensors]\nco2 = 700\ninterval = \"100ms\"\n\n[freshness]\nstale_after = \"1s\"\n\n{extra}"
        ),
    )
    .unwrap();
    path
}

#[tokio::test(flavor = "current_thread")]
async fn starts_with_empty_storage_and_answers_get_info() {
    let sim = Sim::start(&Launch::new());
    let mut device = sim.device().await;

    let info = device.info().await.unwrap();
    assert_eq!(info.firmware, "altruist-insight", "{info:?}");
    assert!(info.build.starts_with("insight-std/"), "{info:?}");
    assert_eq!(info.board, "insight-std");

    let services = device.services().await.unwrap();
    let names: Vec<_> = services.iter().map(|s| s.name.as_str()).collect();
    for expected in ["wireless", "sensors", "identity", "time"] {
        assert!(names.contains(&expected), "{names:?}");
    }
    // Wi-Fi, IP and BLE are one public service, not three.
    for gone in ["wifi", "network", "ble"] {
        assert!(!names.contains(&gone), "{names:?}");
    }
    drop(device);
    assert!(sim.stop().success());
}

async fn bme680(device: &mut Device<WsLink>) -> std::collections::HashMap<u32, Value> {
    device
        .invoke_inline("sensors", "bme680_measurements", &[])
        .await
        .unwrap()
        .into_iter()
        .map(|field| (field.field_id, field.value))
        .collect()
}

#[tokio::test(flavor = "current_thread")]
async fn sensor_values_flow_through_the_measurement_runtime_and_age() {
    let dir = TempDir::new().unwrap();
    let sim = Sim::start(&Launch::new().scenario(&scenario(&dir, "")));
    let mut device = sim.device().await;

    let co2 = eventually("the scenario CO2", WAIT, async || {
        f32_of(fields(&mut device, "sensors").await.get("scd4x.co2")).filter(|v| *v == 700.0)
    })
    .await;
    assert_eq!(co2, 700.0);
    // The BME680 measurements are read with the `bme680_measurements` action, not as status fields.
    let record = bme680(&mut device).await;
    assert_eq!(f32_of(record.get(&1)), Some(22.5), "temperature");
    assert_eq!(f32_of(record.get(&3)), Some(101_300.0), "pressure");
    assert!(f32_of(record.get(&4)).is_some(), "gas resistance");

    sim.manage_ok("set co2 1200");
    eventually("the new CO2", WAIT, async || {
        f32_of(fields(&mut device, "sensors").await.get("scd4x.co2")).filter(|v| *v == 1200.0)
    })
    .await;

    eventually("a valid measurement", WAIT, async || {
        sim.manage_ok("measurements")
            .contains("measurement bme680.temperature state=Valid")
            .then_some(())
    })
    .await;
    sim.manage_ok("fail bme680 nodata");
    eventually("the measurement to go stale", WAIT, async || {
        sim.manage_ok("measurements")
            .contains("measurement bme680.temperature state=Stale")
            .then_some(())
    })
    .await;
    sim.manage_ok("recover bme680");
    eventually("the measurement to be fresh again", WAIT, async || {
        sim.manage_ok("measurements")
            .contains("measurement bme680.temperature state=Valid")
            .then_some(())
    })
    .await;
    drop(device);
    sim.stop();
}

#[tokio::test(flavor = "current_thread")]
async fn a_failing_sensor_is_reported_and_recovers() {
    let dir = TempDir::new().unwrap();
    let sim = Sim::start(&Launch::new().scenario(&scenario(&dir, "")));
    let mut device = sim.device().await;

    eventually("a healthy sensors service", WAIT, async || {
        let (health, issues) = summary(&mut device, "sensors").await;
        (health == ServiceHealth::Ok && issues.is_empty()).then_some(())
    })
    .await;

    sim.manage_ok("fail scd4x read");
    let issues = eventually("the sensor fault", WAIT, async || {
        let (health, issues) = summary(&mut device, "sensors").await;
        (health == ServiceHealth::Degraded && issues.contains(&"scd4x_fault".to_owned()))
            .then_some(issues)
    })
    .await;
    assert_eq!(issues, ["scd4x_fault"]);

    sim.manage_ok("recover scd4x");
    eventually("the sensor to recover", WAIT, async || {
        let (health, issues) = summary(&mut device, "sensors").await;
        (health == ServiceHealth::Ok && issues.is_empty()).then_some(())
    })
    .await;
    eventually("valid CO2 again", WAIT, async || {
        f32_of(fields(&mut device, "sensors").await.get("scd4x.co2")).filter(|v| *v == 700.0)
    })
    .await;
    drop(device);
    sim.stop();
}

#[tokio::test(flavor = "current_thread")]
async fn configuration_survives_a_restart() {
    let dir = TempDir::new().unwrap();
    let storage = dir.path().join("device.flash");

    let sim = Sim::start(&Launch::new().storage(&storage));
    let mut device = sim.device().await;
    assert_eq!(
        config_text(&mut device, "wireless", wireless::WIFI_SSID).await,
        None
    );
    device
        .config_patch(
            "wireless",
            &[
                set(wireless::WIFI_SSID, text("persisted-net")),
                set(wireless::WIFI_PASSWORD, text("correct horse")),
            ],
            false,
        )
        .await
        .unwrap();
    drop(device);
    assert!(sim.stop().success());

    let sim = Sim::start(&Launch::new().storage(&storage));
    let mut device = sim.device().await;
    assert_eq!(
        config_text(&mut device, "wireless", wireless::WIFI_SSID)
            .await
            .as_deref(),
        Some("persisted-net")
    );
    drop(device);
    sim.stop();
}

#[tokio::test(flavor = "current_thread")]
async fn an_interrupted_config_write_recovers_the_committed_generation() {
    let dir = TempDir::new().unwrap();
    let storage = dir.path().join("device.flash");

    let mut sim = Sim::start(&Launch::new().storage(&storage));
    let mut device = sim.device().await;
    device
        .config_patch(
            "wireless",
            &[set(wireless::WIFI_SSID, text("generation-one"))],
            false,
        )
        .await
        .unwrap();

    // Power is lost while the next generation is being programmed.
    sim.manage_ok("storage power-loss program 8");
    let outcome = device
        .config_patch(
            "wireless",
            &[set(wireless::WIFI_SSID, text("generation-two"))],
            false,
        )
        .await;
    assert!(outcome.is_err(), "the device lost power: {outcome:?}");
    drop(device);
    let status = sim
        .wait_exit(Duration::from_secs(10))
        .expect("the device stopped");
    assert_eq!(status.code(), Some(70), "{}", sim.log());

    let sim = Sim::start(&Launch::new().storage(&storage));
    let mut device = sim.device().await;
    assert_eq!(
        config_text(&mut device, "wireless", wireless::WIFI_SSID)
            .await
            .as_deref(),
        Some("generation-one")
    );
    // The recovered store is fully usable.
    device
        .config_patch(
            "wireless",
            &[set(wireless::WIFI_SSID, text("generation-three"))],
            false,
        )
        .await
        .unwrap();
    assert_eq!(
        config_text(&mut device, "wireless", wireless::WIFI_SSID)
            .await
            .as_deref(),
        Some("generation-three")
    );
    drop(device);
    sim.stop();
}

#[tokio::test(flavor = "current_thread")]
async fn wifi_connects_backs_off_and_recovers() {
    let sim = Sim::start(&Launch::new());
    let mut device = sim.device().await;

    // Not configured: the manager is idle.
    let (health, _) = summary(&mut device, "wireless").await;
    assert_eq!(health, ServiceHealth::Unknown);

    device
        .config_patch(
            "wireless",
            &[
                set(wireless::WIFI_SSID, text("ROHI-LAB")),
                set(wireless::WIFI_PASSWORD, text("correct horse")),
                set(wireless::WIFI_BACKOFF_INITIAL, Value::U64(100)),
                set(wireless::WIFI_BACKOFF_MAX, Value::U64(400)),
            ],
            false,
        )
        .await
        .unwrap();
    eventually("the Wi-Fi link", WAIT, async || {
        let (health, _) = summary(&mut device, "wireless").await;
        (health == ServiceHealth::Ok).then_some(())
    })
    .await;
    let status = eventually("the link to have an address", WAIT, async || {
        let status = fields(&mut device, "wireless").await;
        status.contains_key("wifi_ip").then_some(status)
    })
    .await;
    assert_eq!(
        status.get("wifi_state"),
        Some(&Value::Enum("connected".to_owned())),
        "{status:?}"
    );

    // The access point disappears: the manager reports it and keeps retrying.
    sim.manage_ok("ap ROHI-LAB down");
    let issues = eventually("the Wi-Fi failure", WAIT, async || {
        let (health, issues) = summary(&mut device, "wireless").await;
        (health != ServiceHealth::Ok && issues.contains(&"network_not_found".to_owned()))
            .then_some(issues)
    })
    .await;
    assert!(!issues.is_empty());

    sim.manage_ok("ap ROHI-LAB up");
    eventually("the Wi-Fi to recover", WAIT, async || {
        let (health, issues) = summary(&mut device, "wireless").await;
        (health == ServiceHealth::Ok && issues.is_empty()).then_some(())
    })
    .await;

    // Wrong credentials flow through the same error model.
    sim.manage_ok("wifi fail authentication");
    sim.manage_ok("wifi drop");
    let issues = eventually("an authentication failure", WAIT, async || {
        let (health, issues) = summary(&mut device, "wireless").await;
        (health != ServiceHealth::Ok && issues.contains(&"authentication_failed".to_owned()))
            .then_some(issues)
    })
    .await;
    assert!(!issues.is_empty());
    sim.manage_ok("wifi recover");
    eventually("recovery after the fault", WAIT, async || {
        let (health, _) = summary(&mut device, "wireless").await;
        (health == ServiceHealth::Ok).then_some(())
    })
    .await;
    drop(device);
    sim.stop();
}

#[tokio::test(flavor = "current_thread")]
async fn one_wireless_section_and_service_replace_wifi_network_and_ble() {
    let sim = Sim::start(&Launch::new());
    let mut device = sim.device().await;

    let sections = device.config_sections().await.unwrap();
    let names: Vec<_> = sections.iter().map(|s| s.name.as_str()).collect();
    assert!(names.contains(&"wireless"), "{names:?}");
    for gone in ["wifi", "network", "ble"] {
        assert!(!names.contains(&gone), "{names:?}");
    }

    let schema = device.config_schema("wireless").await.unwrap();
    let fields: Vec<_> = schema
        .fields
        .iter()
        .map(|f| f.field.name.as_str())
        .collect();
    assert_eq!(
        fields,
        [
            "wifi_ssid",
            "wifi_password",
            "wifi_scan_timeout",
            "wifi_connect_timeout",
            "wifi_backoff_initial",
            "wifi_backoff_max",
            "wifi_link_refresh",
            "ip_mode",
            "ip_address",
            "ip_prefix_len",
            "ip_gateway",
            "ip_dns",
            "ip_hostname",
            "ip_dhcp_timeout",
            "ble_name",
        ]
    );
    let secret: Vec<_> = schema
        .fields
        .iter()
        .filter(|f| f.secret)
        .map(|f| f.field.name.as_str())
        .collect();
    assert_eq!(secret, ["wifi_password"]);

    // The five diagnostic fields; no SSID and no BLE state or name.
    let service = device.service_schema("wireless").await.unwrap();
    let status: Vec<_> = service.fields.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(
        status,
        [
            "wifi_state",
            "wifi_ip",
            "wifi_rssi",
            "wifi_reconnects",
            "heap_free"
        ]
    );

    // Exactly three actions, all of the wireless service.
    let actions = device.actions().await.unwrap();
    let actions: Vec<_> = actions
        .iter()
        .filter(|a| a.service == "wireless")
        .map(|a| (a.name.as_str(), a.access))
        .collect();
    assert_eq!(
        actions,
        [
            ("wifi_scan", ActionAccess::Read),
            ("wifi_reconnect", ActionAccess::Mutate),
            ("wifi_disconnect", ActionAccess::Mutate),
        ]
    );
    drop(device);
    assert!(sim.stop().success());
}

#[tokio::test(flavor = "current_thread")]
async fn a_wireless_change_is_applied_live_and_never_returns_the_password() {
    let sim = Sim::start(&Launch::new());
    let mut device = sim.device().await;

    let applied = device
        .config_patch(
            "wireless",
            &[
                set(wireless::WIFI_SSID, text("ROHI-LAB")),
                set(wireless::WIFI_PASSWORD, text("correct horse")),
            ],
            false,
        )
        .await
        .unwrap();
    // The whole section is reported as restart-required, the BLE name needs it.
    assert!(applied.restart_required);

    // The Wi-Fi settings apply without a restart.
    eventually("the Wi-Fi link", WAIT, async || {
        let status = fields(&mut device, "wireless").await;
        (status.get("wifi_state") == Some(&Value::Enum("connected".to_owned()))).then_some(())
    })
    .await;
    let values = device.config_get("wireless").await.unwrap();
    assert_eq!(values.overridden, [1, 2]);
    assert!(values.entries.iter().any(|entry| {
        entry.field_id == wireless::WIFI_PASSWORD
            && entry.state == rohi::model::EntryState::Redacted
    }));
    drop(device);
    assert!(sim.stop().success());
}

#[tokio::test(flavor = "current_thread")]
async fn the_wifi_actions_scan_disconnect_and_reconnect() {
    let sim = Sim::start(&Launch::new());
    let mut device = sim.device().await;

    // The scan lists the access points of the simulated world, SSIDs included.
    let records = device
        .records_all("wireless", "wifi_scan", &[])
        .await
        .unwrap();
    assert!(!records.is_empty());
    assert!(
        records
            .iter()
            .any(|record| record.iter().any(|field| field.value == text("ROHI-LAB")))
    );
    assert!(records.iter().all(|record| record.len() == 4));

    device
        .config_patch(
            "wireless",
            &[
                set(wireless::WIFI_SSID, text("ROHI-LAB")),
                set(wireless::WIFI_PASSWORD, text("correct horse")),
            ],
            false,
        )
        .await
        .unwrap();
    let state = async |device: &mut Device<WsLink>, expected: &str| {
        fields(device, "wireless").await.get("wifi_state")
            == Some(&Value::Enum(expected.to_owned()))
    };
    eventually("the Wi-Fi link", WAIT, async || {
        state(&mut device, "connected").await.then_some(())
    })
    .await;

    // Disconnecting keeps the radio idle, until it is told to connect again.
    device
        .invoke_empty("wireless", "wifi_disconnect", &[])
        .await
        .unwrap();
    eventually("the radio to be idle", WAIT, async || {
        state(&mut device, "idle").await.then_some(())
    })
    .await;
    // The request is accepted; the connection follows.
    device
        .invoke_empty("wireless", "wifi_reconnect", &[])
        .await
        .unwrap();
    eventually("the Wi-Fi link again", WAIT, async || {
        state(&mut device, "connected").await.then_some(())
    })
    .await;
    drop(device);
    assert!(sim.stop().success());
}

/// A link that delivers every request and never reads its answer, like a
/// client that goes away or gives up: the cancelled call of the device side.
struct Abandoning {
    link: rohi::WsLink,
}

impl rohi::ClientTransport for Abandoning {
    fn max_payload(&self) -> usize {
        self.link.max_payload()
    }

    fn framing(&self) -> rohi::Framing {
        self.link.framing()
    }

    async fn send(&mut self, chunk: &[u8]) -> rohi::Result<()> {
        self.link.send(chunk).await
    }

    async fn recv(&mut self) -> rohi::Result<Vec<u8>> {
        Err(rohi::Error::Timeout)
    }
}

#[tokio::test(flavor = "current_thread")]
async fn an_abandoned_request_leaves_the_services_usable() {
    let sim = Sim::start(&Launch::new());

    // The client sends a configuration change and disappears before the answer.
    let link = rohi::WsLink::connect(&sim.control.to_string(), Duration::from_secs(10))
        .await
        .unwrap();
    let mut abandoning = rohi::Device::new(Abandoning { link });
    let abandoned = abandoning
        .config_patch(
            "wireless",
            &[set(wireless::WIFI_SSID, text("abandoned"))],
            false,
        )
        .await;
    assert!(abandoned.is_err());
    drop(abandoning);

    // The device serves the next client; the abandoned change was either
    // committed whole or not at all, and every service answers.
    let mut device = sim.device().await;
    let ssid = config_text(&mut device, "wireless", wireless::WIFI_SSID).await;
    assert!(
        matches!(ssid.as_deref(), None | Some("abandoned")),
        "{ssid:?}"
    );
    let status = device.services_status().await.unwrap();
    assert!(!status.services.is_empty());
    device
        .config_patch(
            "wireless",
            &[set(wireless::WIFI_SSID, text("after"))],
            false,
        )
        .await
        .unwrap();
    assert_eq!(
        config_text(&mut device, "wireless", wireless::WIFI_SSID)
            .await
            .as_deref(),
        Some("after")
    );
    drop(device);
    sim.stop();
}

#[test]
fn a_busy_control_port_is_a_startup_error_not_a_panic() {
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = taken.local_addr().unwrap().port();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_altruist-insight"))
        .args(["--ephemeral", "--control-port", &port.to_string()])
        .args(["--manage-port", "0"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(75));
    assert!(String::from_utf8_lossy(&output.stderr).contains("cannot listen"));
}

#[test]
fn an_invalid_scenario_is_a_startup_error_not_a_panic() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("broken.toml");
    std::fs::write(&path, "[[events]]\nat = \"soon\"\naction = \"explode\"\n").unwrap();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_altruist-insight"))
        .args(["--ephemeral", "--control-port", "0", "--scenario"])
        .arg(&path)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(65));
}

#[test]
fn bad_arguments_are_a_usage_error() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_altruist-insight"))
        .arg("--no-such-flag")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
}

fn is_invalid_argument(response: &rohi_control_proto::control::Response) -> bool {
    use rohi_control_proto::control::{ErrorCode, Response_::Response as Reply};

    matches!(&response.response, Some(Reply::Error(error)) if error.code == ErrorCode::InvalidArgument)
}

#[test]
fn the_ws_framing_rejects_oversized_and_malformed_records() {
    let sim = Sim::start(&Launch::new());

    // The oversized message is rejected before its advertised payload is read.
    let mut stream = common::RawWs::connect(sim.control, None).unwrap();
    stream.send(&rohi_control_ws::frame::plain_preamble());
    stream.header(1 << 20);
    assert!(stream.receive().is_none());
    drop(stream);

    // A binary message that is not a Protobuf request produces a protocol error.
    let mut stream = common::RawWs::connect(sim.control, None).unwrap();
    stream.send(&rohi_control_ws::frame::plain_preamble());
    stream.send(&[0xffu8; 9]);
    let response = rohi_control_proto::decode(&stream.receive().unwrap()).unwrap();
    assert!(is_invalid_argument(&response));
    drop(stream);

    // The device keeps serving real clients after all of it.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let mut device = sim.device().await;
        assert!(device.info().await.is_ok());
    });
    sim.stop();
}

#[test]
fn browser_origins_are_denied_by_default_and_allowed_only_by_exact_match() {
    let sim = Sim::start(&Launch::new());
    assert!(common::RawWs::connect(sim.control, Some("https://console.example")).is_none());
    assert!(common::RawWs::connect(sim.control, None).is_some());
    sim.stop();

    let sim = Sim::start(
        &Launch::new()
            .arg("--ws-origin")
            .arg("https://console.example"),
    );
    assert!(common::RawWs::connect(sim.control, Some("https://console.example")).is_some());
    assert!(common::RawWs::connect(sim.control, Some("https://console.example.evil")).is_none());
    assert!(common::RawWs::connect(sim.control, Some("https://other.example")).is_none());
    sim.stop();
}

#[tokio::test(flavor = "current_thread")]
async fn a_client_can_disconnect_and_reconnect() {
    let sim = Sim::start(&Launch::new());
    for _ in 0..3 {
        let mut device = sim.device().await;
        assert!(device.info().await.is_ok());
        drop(device);
    }
    sim.stop();
}

#[test]
fn a_remote_bind_needs_an_explicit_unsafe_flag() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_altruist-insight"))
        .args(["--ephemeral", "--control-port", "0", "--bind", "0.0.0.0"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(75));
    assert!(String::from_utf8_lossy(&output.stderr).contains("--unsafe-allow-remote"));
}

#[test]
fn the_ready_line_names_the_interfaces_that_run() {
    let sim = Sim::start(&Launch::new());
    assert!(sim.control.ip().is_loopback());
    assert!(sim.manage.ip().is_loopback());
    sim.stop();
}

/// A scenario with `count` networks around the lab, strongest first.
fn crowded(dir: &TempDir, count: usize) -> std::path::PathBuf {
    let networks: Vec<String> = (0..count)
        .map(|index| {
            format!(
                "{{ ssid = \"net{index:02}\", rssi = {}, security = \"wpa2\", channel = {} }}",
                -40 - index as i32,
                1 + index % 11
            )
        })
        .collect();
    scenario(
        dir,
        &format!("[wifi]\nnetworks = [{}]\n", networks.join(", ")),
    )
}

fn ssids(records: &[rohi::model::Record]) -> Vec<String> {
    records
        .iter()
        .map(|record| match &record[0].value {
            Value::String(ssid) => ssid.clone(),
            other => panic!("{other:?}"),
        })
        .collect()
}

#[tokio::test(flavor = "current_thread")]
async fn a_scan_returns_all_sixteen_networks_of_one_scan_in_three_pages() {
    let dir = TempDir::new().unwrap();
    let sim = Sim::start(&Launch::new().scenario(&crowded(&dir, 16)));
    let mut device = sim.device().await;

    let ActionOutcome::Records(first) = device
        .invoke_outcome("wireless", "wifi_scan", &[])
        .await
        .unwrap()
    else {
        panic!("a scan is a collection");
    };
    // Six records and the token of the rest: the device keeps the scan.
    assert_eq!(first.records.len(), 6);
    assert!(first.next_page_token.is_some());
    let action = device
        .action_schema("wireless", "wifi_scan")
        .await
        .unwrap()
        .action;
    device
        .close_records(
            action.service_id,
            action.id,
            first.next_page_token.as_deref().unwrap(),
        )
        .await
        .unwrap();

    let all = device
        .records_all("wireless", "wifi_scan", &[])
        .await
        .unwrap();
    let expected: Vec<String> = (0..16).map(|index| format!("net{index:02}")).collect();
    assert_eq!(ssids(&all), expected);
    assert!(all.iter().all(|record| record.len() == 4));
    drop(device);
    assert!(sim.stop().success());
}

#[tokio::test(flavor = "current_thread")]
async fn a_short_scan_is_one_page_and_no_networks_is_an_empty_collection() {
    let dir = TempDir::new().unwrap();
    let sim = Sim::start(&Launch::new().scenario(&crowded(&dir, 4)));
    let mut device = sim.device().await;
    let ActionOutcome::Records(page) = device
        .invoke_outcome("wireless", "wifi_scan", &[])
        .await
        .unwrap()
    else {
        panic!("a scan is a collection");
    };
    assert_eq!(ssids(&page.records), ["net00", "net01", "net02", "net03"]);
    assert!(page.next_page_token.is_none());
    drop(device);
    assert!(sim.stop().success());

    let dir = TempDir::new().unwrap();
    let sim = Sim::start(&Launch::new().scenario(&crowded(&dir, 0)));
    let mut device = sim.device().await;
    let ActionOutcome::Records(page) = device
        .invoke_outcome("wireless", "wifi_scan", &[])
        .await
        .unwrap()
    else {
        panic!("no networks is still a collection");
    };
    assert!(page.records.is_empty() && page.next_page_token.is_none());
    assert!(
        device
            .records_all("wireless", "wifi_scan", &[])
            .await
            .unwrap()
            .is_empty()
    );
    drop(device);
    assert!(sim.stop().success());
}

#[tokio::test(flavor = "current_thread")]
async fn a_held_scan_is_one_at_a_time_and_a_connection_never_reads_the_pages_of_another() {
    let dir = TempDir::new().unwrap();
    let sim = Sim::start(&Launch::new().scenario(&crowded(&dir, 16)));
    let mut first = sim.device().await;
    let schema = first.action_schema("wireless", "wifi_scan").await.unwrap();
    let (service, action) = (schema.action.service_id, schema.action.id);

    // The held scan is the one slot of the device: a second scan is Busy until
    // the first is closed.
    let ActionOutcome::Records(page) = first
        .invoke_outcome("wireless", "wifi_scan", &[])
        .await
        .unwrap()
    else {
        panic!("a scan is a collection");
    };
    let token = page.next_page_token.unwrap();
    assert!(matches!(
        first.invoke_outcome("wireless", "wifi_scan", &[]).await,
        Err(Error::Device(ErrorCode::Busy))
    ));
    // Pages are read again and again, the same each time.
    let read = async |device: &mut Device<WsLink>| {
        device
            .read_records_page(service, action, &schema.results, &token)
            .await
    };
    let again = read(&mut first).await.unwrap();
    assert_eq!(again, read(&mut first).await.unwrap());
    assert_eq!(again.records.len(), 6);
    first.close_records(service, action, &token).await.unwrap();
    assert!(matches!(
        read(&mut first).await,
        Err(Error::Device(ErrorCode::NotFound))
    ));

    // A scan left open when its connection ends is released with it.
    let ActionOutcome::Records(page) = first
        .invoke_outcome("wireless", "wifi_scan", &[])
        .await
        .unwrap()
    else {
        panic!("a scan is a collection");
    };
    let token = page.next_page_token.unwrap();
    drop(first);
    let mut second = eventually("the next connection to be served", WAIT, async || {
        let mut device = sim.device().await;
        device.info().await.ok().map(|_| device)
    })
    .await;
    // Another connection cannot use the pages of the old one, and is not
    // blocked by its scan.
    assert!(matches!(
        second
            .read_records_page(service, action, &schema.results, &token)
            .await,
        Err(Error::Device(ErrorCode::NotFound))
    ));
    let all = second
        .records_all("wireless", "wifi_scan", &[])
        .await
        .unwrap();
    assert_eq!(all.len(), 16);
    drop(second);
    assert!(sim.stop().success());
}

#[tokio::test(flavor = "current_thread")]
async fn the_wall_composition_has_the_wall_services_and_no_display() {
    let sim = Sim::start(&Launch::new());
    let mut device = sim.device().await;
    let services = device.services().await.unwrap();
    let names: Vec<_> = services.iter().map(|s| s.name.as_str()).collect();
    for expected in [
        "sensors",
        "scd41",
        "bme680",
        "wireless",
        "time",
        "location",
        "connectivity",
        "telemetry",
        "identity",
        "logging",
        "system",
        "control",
    ] {
        assert!(names.contains(&expected), "{expected} in {names:?}");
    }
    for gone in ["display", "screen", "ui", "bmx280", "sds011", "microphone"] {
        assert!(!names.contains(&gone), "{gone} in {names:?}");
    }
    // The existing Insight models are named by their own services.
    assert_eq!(
        fields(&mut device, "scd41").await.get("model"),
        Some(&text("SCD41"))
    );
    assert_eq!(
        fields(&mut device, "bme680").await.get("model"),
        Some(&text("BME680"))
    );
    drop(device);
    sim.stop();
}

#[tokio::test(flavor = "current_thread")]
async fn sensing_continues_without_wifi_or_an_uplink_and_needs_no_restart_to_recover() {
    let dir = TempDir::new().unwrap();
    let sim = Sim::start(&Launch::new().scenario(&scenario(&dir, "")));
    let mut device = sim.device().await;

    sim.manage_ok("network down");
    sim.manage_ok("wifi fail association");
    sim.manage_ok("ip fail offline");
    sim.manage_ok("set co2 900");
    eventually("sensing without a network", WAIT, async || {
        f32_of(fields(&mut device, "sensors").await.get("scd4x.co2")).filter(|v| *v == 900.0)
    })
    .await;
    assert_eq!(f32_of(bme680(&mut device).await.get(&1)), Some(22.5));

    sim.manage_ok("wifi recover");
    sim.manage_ok("ip recover");
    sim.manage_ok("network up");
    sim.manage_ok("set co2 1000");
    eventually("sensing after the network came back", WAIT, async || {
        f32_of(fields(&mut device, "sensors").await.get("scd4x.co2")).filter(|v| *v == 1000.0)
    })
    .await;
    let (health, issues) = summary(&mut device, "sensors").await;
    assert_eq!(health, ServiceHealth::Ok, "{issues:?}");
    drop(device);
    sim.stop();
}
