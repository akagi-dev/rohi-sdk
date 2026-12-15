# Current capabilities

What exists today. Hardware and verification details are authoritative in the [support matrix](../support/matrix.md);
this page is an overview.

| Area | State |
|------|-------|
| Boards | Altruist Urban on ESP32-C3 and ESP32-C6, plus headless Altruist Insight on ESP32-C6 with SCD41, BME680, BLE and WebSocket Control and telemetry; it also runs as a host process. The C6 pin maps and Insight runtime are **not verified on hardware**; see the [Insight workflow and security limits](../getting-started/build-and-test.md#altruist-insight-wall-headless-esp32-c6-and-host). |
| Sensors | BMP280/BME280, BME680, SCD40/SCD41, SDS011, I²S microphone noise level (unweighted dB SPL, not dBA). See [Sensors](https://docs.rs/rohi-hal/latest/rohi_hal/sensors/index.html). |
| Configuration | typed sections in a power-fail-safe store; only the user's overrides are persisted: [Configuration store](https://docs.rs/rohi-config) |
| Networking | Wi-Fi station, DNS and TCP: [Networking](https://docs.rs/rohi-net) |
| Services | config, status and actions of every module, discovered by name: [Service pipeline](https://docs.rs/rohi-service) |
| Control | open BLE and PSK-secured WebSocket (`ws://`) control on Urban ESP and host, with the `rohi` desktop client; WebSocket hardware scenarios remain unverified: [Control protocol](../build/control-protocol.md) |
| Telemetry, time, identity, location | [Telemetry](https://docs.rs/rohi-connectivity), [Time](https://docs.rs/rohi-time), [Identity](https://docs.rs/rohi-identity), [Location](https://docs.rs/rohi-location) |
| Logging | persistent, rotated, compressed device log in internal flash, read with `rohi logs`; SD backend not implemented: [Device log](../use/desktop/logs.md), [Logging](https://docs.rs/rohi-logging) |
| Hardware validation | host tests and CI builds for both chips; hardware results are mostly **not yet recorded**: [Hardware testing](../validation/hardware-testing.md) |

## Not available

- A mobile application and additional control transports: planned, see
  [One App. Any Firmware.](one-app-any-firmware.md#implemented-and-planned).
- Support for other boards. Adding one is described in [Add or support a board](../guides/add-board.md).

How to read the status words used here (implemented, integrated, built, verified): [Reading the support matrix](../support/overview.md).
