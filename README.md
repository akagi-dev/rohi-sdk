<div align="center">
  
![ROHI Logo](./docs/images/robo-hw-logo-white.png#gh-dark-mode-only)
![ROHI Logo](./docs/images/robo-hw-logo-black.png#gh-light-mode-only)
  
# Robonomics Open Hardware Interface (ROHI) SDK


> This SDK provides the components to build such firmware for devices powered by [Robonomics Network](https://robonomics.network/),
> a Web3 cloud platform designed to manage IoT devices and robotics.

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0) [![Crates.io Version](https://img.shields.io/crates/v/rohi-hal)](https://crates.io/crates/hal) [![Documentation](https://docs.rs/rohi-hal/badge.svg)](https://docs.rs/rohi-hal)

</div>

## 🌟 Features

* Reusable firmware components and a generic control protocol (config, status, action) that shared clients discover from the device
* Type- & memory-safe using [Rust Language](https://www.rust-lang.org/)
* Fully async code powered by [Embassy Framework](https://embassy.dev/)
* Secure & decentralized infrastructure on [Robonomics Network](https://robonomics.network/)

## 🔌 Supported hardware

* Altruist Urban on **ESP32-C3** and **ESP32-C6** (the C6 pin map is not yet verified on hardware).
* Altruist Insight on **ESP32-C6**: the headless Insight Wall (SCD41 and BME680 sensing, BLE and WebSocket Control, Wi-Fi/IP, NTP, persistent logging and Robonomics telemetry), also as a host `std` process; not yet verified on hardware. See [build, connection and security notes](docs/getting-started/build-and-test.md#altruist-insight-wall-headless-esp32-c6-and-host).
* What is implemented, integrated, built and verified per board: the [support matrix](docs/support/overview.md) (machine-readable: [`device-matrix.toml`](device-matrix.toml)).


## 🧰 Main capabilities

* Sensors: BMP280/BME280, BME680, SCD40/SCD41, SDS011, I²S noise microphone, typed measurements.
* Power-fail-safe configuration store of typed sections.
* Wi-Fi station and portable DNS/TCP networking.
* Local BLE and WebSocket control (`ws://`) with the `rohi` desktop client; see [access and key setup](docs/use/desktop/access.md).

## 📡 Control protocol

A client discovers a device's settings, status and actions from the device itself, over BLE or WebSocket, using
Protobuf messages (`rohi.control.v2`, still under development). The schema is published on the Buf Schema Registry:
[`buf.build/akagi-dev/rohi-control-proto`](https://buf.build/akagi-dev/rohi-control-proto) — use the release matching
your firmware. Details: [control protocol](docs/build/control-protocol.md).

## ⚡ Quickstart

```bash
nix develop                  # or install the toolchain from rust-toolchain.toml
cargo test                   # host tests, no hardware needed
cargo check-urban-c3 && cargo check-urban
cargo flash-urban-c3  # flash a C3 board
```

More: [usage examples](examples/src/bin) and the **[ROHI SDK Book](https://rohi.akagi.dev/docs/)**.

## 📚 Documentation

* **[The Book](https://rohi.akagi.dev/docs/)** — vision, using a device, building firmware, verifying and sharing
  (sources in [`docs/`](docs/README.md)).
* [Support matrix](docs/support/overview.md) — what is supported per board, firmware and capability, and what is verified.
* [API documentation](https://docs.rs/rohi-sdk) — SDK overview and crate map (`cargo doc --no-deps` for the whole workspace).
* [Rustdoc authoring guide](docs/contributing/rustdoc-for-agents.md) — how crate documentation is written and validated (also for AI agents).
* [Robonomics Wiki](https://wiki.robonomics.network/), [Espressif Rust](https://docs.esp-rs.org/book/),
  [Embassy Framework](https://embassy.dev/book/)

## 🗺️ Repository map

| Path | Content |
|------|---------|
| [`crates/`](crates) | SDK libraries: `rohi-sensors`, `rohi-hal`, `rohi-config`, `rohi-net`, `rohi-control*` and their ESP and `std` platform crates (`rohi-net-std`, `rohi-sim`) |
| [`firmwares/altruist-urban`](firmwares/altruist-urban) | [Altruist Urban](https://robonomics.network/devices/altruist/) firmware |
| [`firmwares/altruist-insight`](firmwares/altruist-insight) | Headless Insight Wall: SCD41 and BME680 sensing, BLE and WebSocket Control, Wi-Fi/IP, NTP, logging and telemetry; ESP32-C6 firmware and host `std` mode |
| [`firmwares/altruist-urban`](firmwares/altruist-urban) `--features std` | the same application as a host process: host IP, WebSocket and BlueZ BLE control, optional simulated sensors (`cargo run -p altruist-urban --bin altruist-urban --features std,std-ws,sensor-simulator`) |
| [`examples/`](examples/src/bin) | one hardware example per sensor and a configuration self-test |
| [`tools/rohi`](tools/rohi) | BLE and WebSocket (`ws://HOST:PORT/`) client library and command line tool |
| [`device-matrix.toml`](device-matrix.toml) | machine-readable support matrix (validated by `tools/devices`) |
| [`docs/`](docs) | the SDK book (mdBook) |
