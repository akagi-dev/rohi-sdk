<!-- Generated from device-matrix.toml by `cargo run -p rohi-devices -- render`. Do not edit. -->

# Support matrix

Reviewed on 2026-12-01, schema version 1. The data is published as [`device-matrix.toml`](https://github.com/akagi-dev/rohi-sdk/blob/master/device-matrix.toml); how to read the statuses is explained in [Reading the matrix](overview.md).

## Boards

| Board | Revision | Chip | ROHI support | Firmware | Upstream documentation |
|-------|----------|------|--------------|----------|------------------------|
| Altruist Urban | ES-ALTRUIST-URB-1, ESP32-C6-WROOM-1-N8 | esp32c6 | **supported** | ROHI altruist-urban (ROHI SDK)<br>altruist-firmware (other project) | upstream [airalab/hardware: Altruist Urban](https://github.com/airalab/hardware/tree/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Urban) |
| Altruist Urban (legacy) | legacy ESP32-C3 Urban | esp32c3 | **supported** | ROHI altruist-urban (ROHI SDK)<br>altruist-firmware (other project) | upstream [airalab/altruist-firmware README](https://github.com/airalab/altruist-firmware#readme) |
| Altruist Insight | ESP32-C6 (airalab/hardware, Altruist/Insight) | esp32c6 | **supported** | ROHI altruist-insight (ROHI SDK)<br>altruist-firmware (other project) | upstream [airalab/hardware: Altruist Insight](https://github.com/airalab/hardware/tree/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight) |

- **Altruist Urban** (esp32c6): Outdoor air-quality station: SDS011, BME280 and ICS-43434 microphone. The ROHI C6 pin map is taken from the upstream schematic and is not yet verified on hardware.
- **Altruist Urban (legacy)** (esp32c3): Legacy ESP32-C3 variant of the Urban. The ROHI pin map is checked against the Urban pinout, but airalab/hardware documents only the ESP32-C6 board, so there is no upstream schematic for this variant.
- **Altruist Insight** (esp32c6): Indoor station with SCD41 and BME680 sensors. ROHI provides the headless Insight Wall composition: sensing, open BLE and WebSocket Control, Wi-Fi/IP, NTP, identity, location, persistent logging and Robonomics telemetry; display support is not implemented. Hardware operation is not verified.

## Firmware

| Firmware | Maintainer | Chips | Location |
|----------|------------|-------|----------|
| ROHI altruist-urban | ROHI SDK | esp32c3, esp32c6 | [`firmwares/altruist-urban`](https://github.com/akagi-dev/rohi-sdk/tree/master/firmwares/altruist-urban) |
| ROHI altruist-insight | ROHI SDK | esp32c6 | [`firmwares/altruist-insight`](https://github.com/akagi-dev/rohi-sdk/tree/master/firmwares/altruist-insight) |
| altruist-firmware | other project | esp32c3, esp32c6 | <https://github.com/airalab/altruist-firmware> |

- **ROHI altruist-urban**: Rust firmware of this repository, selected per chip by the `esp32c3` / `esp32c6` feature.
- **ROHI altruist-insight**: Headless Insight Wall firmware (`insight-wall`, default) for ESP32-C6, also built as a host `std` process with simulated sensors: SCD41 and BME680 sensing, BLE and WebSocket Control, Wi-Fi/IP, NTP, identity, location, persistent logging and Robonomics Insight telemetry.
- **altruist-firmware**: Independent PlatformIO firmware of the Altruist devices with its own feature set; ROHI has not assessed it and its claims are not ROHI support.

## Capabilities per board and firmware

### Altruist Urban with ROHI altruist-urban (esp32c6)

| Capability | Board part | Implementation | Integration | Host tests | Simulation | Target build | Hardware | Evidence |
|------------|------------|----------------|-------------|------------|------------|--------------|----------|----------|
| BMP280 / BME280 environment | documented | implemented | integrated | passing | none | ci-built | **not-verified** | source [bmx280.rs](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/bmx280.rs), test [bmx280 tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/bmx280.rs), source [firmware sensor tasks](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/esp/sensors.rs), source [C6 board module](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/esp32c6.rs), source [Boards](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/mod.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), upstream [Altruist Urban sensor specification](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Urban/README.md), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| SCD40 / SCD41 CO2 | not-on-board | implemented | integrated | passing | none | ci-built | **not-verified** | source [scd4x.rs](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/scd4x.rs), test [scd4x tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/scd4x.rs), source [firmware sensor tasks](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/esp/sensors.rs), source [C6 board module](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/esp32c6.rs), source [Boards](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/mod.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), upstream [Altruist Urban sensor specification](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Urban/README.md) |
| SDS011 particulate matter | documented | implemented | integrated | passing | none | ci-built | **not-verified** | source [sds011](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/sds011), test [sds011 tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/sds011), source [firmware sensor tasks](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/esp/sensors.rs), source [C6 board module](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/esp32c6.rs), source [Boards](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/mod.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), upstream [Altruist Urban sensor specification](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Urban/README.md), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| I²S microphone noise level | documented | implemented | integrated | passing | none | ci-built | **not-verified** | source [noise.rs](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/noise.rs), test [noise tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/noise.rs), source [firmware sensor tasks](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/esp/sensors.rs), source [C6 board module](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/esp32c6.rs), source [Boards](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/mod.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), upstream [Altruist Urban sensor specification](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Urban/README.md), source [Sensors](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/mod.rs) |
| Wi-Fi station and IP networking | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-net](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/net), test [rohi-net tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/net/tests), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| Time synchronisation (NTP) | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-time-ntp](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/time-ntp), test [rohi-time-ntp tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/time-ntp/src/tests.rs), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| Telemetry (profiles, packets and delivery routes) | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-connectivity](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/connectivity), test [rohi-connectivity router and publisher tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/connectivity/src/router/tests.rs), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| BLE control plane | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-control-ble](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ble), test [rohi-control-ble tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ble/src/tests.rs), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md), source [memcheck task memory and stack budget analyzer](https://github.com/akagi-dev/rohi-sdk/blob/master/tools/memcheck), source [Resource budget: static task memory, stack and frame results](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/resource-budget.md) |
| Persistent configuration store | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-config-esp](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/config-esp), test [rohi-config store tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/config/tests/store.rs), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| Device identity | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-identity](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/identity), test [rohi-identity tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/identity/src/tests.rs), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| Persistent logging | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-logging](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/logging), source [altruist-urban logging task and log backend](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/esp/logging.rs), test [rohi-logging service and storage tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/logging/src/service_tests.rs), test [altruist-urban host process: logging service, file-backed log flash, restart](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/tests/std_logging.rs), test [rohi logs against the real logging service](https://github.com/akagi-dev/rohi-sdk/blob/master/tools/rohi/tests/logs.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md), source [memcheck task memory and stack budget analyzer](https://github.com/akagi-dev/rohi-sdk/blob/master/tools/memcheck), source [Resource budget: static task memory, stack and frame results](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/resource-budget.md) |
| WebSocket control plane | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-control-ws: binary WebSocket transport and PSK channel](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ws), test [rohi-control-ws transport tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ws/src/tests.rs), source [rohi-control-endpoints, rohi-control-ws (secure channel), rohi-control (hub, access policy)](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-endpoints), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md), source [Resource budget: static task memory, stack and frame results](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/resource-budget.md) |
| Managed control endpoints and transport security | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-control-endpoints, rohi-control-ws (secure channel), rohi-control (hub, access policy)](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-endpoints), test [altruist-urban host process: access modes, pre-shared key and the secure channel over WebSocket](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/tests/std_control.rs), test [rohi positional actions and the system actions against the in-memory device](https://github.com/akagi-dev/rohi-sdk/blob/master/tools/rohi/tests/cli.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| System actions | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-system](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/system), source [altruist-urban system service adapter (deferred reboot, storage-aware factory reset)](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/control.rs), test [rohi-system service tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/system/src/tests.rs), test [altruist-urban host process: system.reboot and system.factory_reset](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/tests/std_system.rs), test [rohi positional actions and the system actions against the in-memory device](https://github.com/akagi-dev/rohi-sdk/blob/master/tools/rohi/tests/cli.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| Meshtastic radio over UART | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-meshtastic](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/meshtastic), source [rohi-connectivity-meshtastic](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/connectivity-meshtastic), test [rohi-meshtastic session, link and service tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/meshtastic/src/uart/tests.rs), test [rohi-connectivity-meshtastic transport and mixed-route tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/connectivity-meshtastic/tests/mixed_route.rs), source [Boards](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/mod.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |

Limitations of BMP280 / BME280 environment:

- The ESP32-C6 pin map comes from the upstream schematic and is not verified on hardware.
- The driver handles BMP280 (no humidity) and BME280; the Urban documents a BME280.

Limitations of SCD40 / SCD41 CO2:

- The Urban sensor list has no SCD4x; the firmware starts the driver anyway and reports no measurement and an unhealthy sensor state when none answers on the I²C bus.
- Attaching an external SCD4x is not documented upstream and not verified.

Limitations of SDS011 particulate matter:

- The ESP32-C6 pin map comes from the upstream schematic and is not verified on hardware.
- The schematic names the SDS011 nets PM_TX and PM_RX without a viewpoint; swap the pins if the sensor stays silent.
- The SDS011 accuracy is ±10 µg/m³ or ±15 % (upstream datasheet figure).

Limitations of I²S microphone noise level:

- The ESP32-C6 pin map comes from the upstream schematic and is not verified on hardware.
- Unweighted dB SPL (not dBA) from the nominal ICS-43434 sensitivity (-26 dBFS at 94 dB SPL); no per-device calibration, so values include the microphone response and the device's own noise.
- Not comparable to a calibrated, A-weighted sound level meter.

Limitations of Wi-Fi station and IP networking:

- Scan, connect, reconnect, wrong password, heap minimum and 24 h stability are listed as not yet measured on hardware.

Limitations of Time synchronisation (NTP):

- Depends on a working Wi-Fi connection; no hardware run recorded.

Limitations of Telemetry (profiles, packets and delivery routes):

- Depends on Wi-Fi, time and a provisioned device identity; no hardware run against a connectivity provider is recorded.
- The independent altruist-firmware reports to Robonomics through its own mechanism; the two are not interchangeable.

Limitations of BLE control plane:

- One heap measurement exists (Wi-Fi and BLE running, chip not recorded); advertising, coexistence, MTU and 24 h stability are not measured.
- BLE control runs open in this build: no pairing, no link encryption and no mode to change it, and the host stack is built without pairing support (an accepted, temporary insecure state, suitable only for trusted environments); open BLE control is not verified on a device.
- Static analysis only (`scripts/memcheck.sh`, CI job Memcheck): 121 816 B main stack; the frames of the control request path (`rohi status`, `config`, `action`) are below 1.8 KB since #63, but the stack peak is not measured on a device and the exception reported for `rohi status logging` and `rohi logs clear --yes` is not shown to be fixed.

Limitations of Persistent configuration store:

- The flash self-test (example-config) exists, but no run is recorded.

Limitations of Device identity:

- The hardware checklist (provision, reboot, erase, re-provision) has no recorded results.

Limitations of Persistent logging:

- Only the internal-flash backend exists; the SD backend is not implemented (issue #26 is implemented only in part) and `storage = sd` reports `storage_unavailable`.
- Flash erase and programming stall the whole CPU for tens of milliseconds per sector; the effect on Wi-Fi, BLE and the microphone DMA ring is not measured.
- Persistence across reset, power-loss recovery (including payload checksum validation and the history generation), flash rotation, coexistence with the configuration partition and the transfer speed of `rohi logs download` over BLE are covered by host emulation only; no hardware run is recorded.
- Static analysis only (`scripts/memcheck.sh`, CI job Memcheck): 121 816 B main stack; the frame of invoking the logging service fell from 8 016 B to 5 808 B when `logging.read` was replaced by the RAM-only tail (#70), which is now the `logging.tail` action returning one bounded page (no stream; since #78 the `control_task` pool is 560 B larger and the largest frame is unchanged), but the stack peak is not measured on a device and the exception reported for `rohi status logging` and `rohi logs clear --yes` is not shown to be fixed.

Limitations of WebSocket control plane:

- Default-enabled on Urban; no-ws opts out. Private access and wildcard bind are the ESP defaults; a first PSK must be generated over open BLE.
- All eight WebSocket hardware scenarios remain unverified, including coexistence, live reconfiguration, recovery and stack/heap measurements.
- No native TLS or forward secrecy; browser Origins require an exact compile-time ROHI_WS_ORIGIN allowlist entry.

Limitations of Managed control endpoints and transport security:

- BLE is open: anyone in radio range can change the configuration, provision the identity and generate the WebSocket key; restricting WebSocket does not secure the device while BLE stays open.
- WebSocket PSK sessions authenticate both peers and encrypt messages, but have no forward secrecy or native TLS.
- The stack high-water mark of the control worker are not measured on a device.

Limitations of System actions:

- The chip reset after the grace period and the formatting of the configuration partition by `system.factory_reset` are not run on a device; the host process stands in for them in the tests.
- Both actions are Mutate: open to any client in BLE range (the BLE control endpoint is open in this build) and, over WebSocket, need the authenticated and encrypted connection of the pre-shared key unless the mode of the endpoint (`ws_access_mode`) is `open`.

Limitations of Meshtastic radio over UART:

- Opt-in: build with the `meshtastic-uart` feature. It needs a separate Meshtastic radio whose Serial module speaks the protobuf PhoneAPI (`PROTO`) on UART0.
- UART0 uses GPIO22 (TX) and GPIO20 (RX), the pins the CN4 documentation reserves for the Meshtastic module; which signal is TX is not documented, so the direction is unverified: swap them if the radio stays silent.
- The firmware log goes over USB Serial/JTAG, so UART0 is free; the ROM bootloader still prints on UART0 at reset.
- The routing ACK of every fragment is the delivery proof; interoperability with the robins edge ingress is not verified on hardware. BLE is not implemented.

### Altruist Urban with altruist-firmware (esp32c6)

| Capability | Board part | Implementation | Integration | Host tests | Simulation | Target build | Hardware | Evidence |
|------------|------------|----------------|-------------|------------|------------|--------------|----------|----------|
| BMP280 / BME280 environment | documented | external | not-applicable | none | none | not-applicable | **not-verified** | upstream [airalab/altruist-firmware README](https://github.com/airalab/altruist-firmware#readme), upstream [Altruist Urban sensor specification](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Urban/README.md) |
| SDS011 particulate matter | documented | external | not-applicable | none | none | not-applicable | **not-verified** | upstream [airalab/altruist-firmware README](https://github.com/airalab/altruist-firmware#readme), upstream [Altruist Urban sensor specification](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Urban/README.md) |
| I²S microphone noise level | documented | external | not-applicable | none | none | not-applicable | **not-verified** | upstream [airalab/altruist-firmware README](https://github.com/airalab/altruist-firmware#readme), upstream [Altruist Urban sensor specification](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Urban/README.md) |

Limitations of BMP280 / BME280 environment:

- Claimed by the altruist-firmware README; ROHI has not built or verified it.

Limitations of SDS011 particulate matter:

- Claimed by the altruist-firmware README; ROHI has not built or verified it.

Limitations of I²S microphone noise level:

- Claimed by the altruist-firmware README; ROHI has not built or verified it.
- Reports the level in dBA, a different metric from the unweighted dB SPL of ROHI; the values must not be compared.

### Altruist Urban (legacy) with ROHI altruist-urban (esp32c3)

| Capability | Board part | Implementation | Integration | Host tests | Simulation | Target build | Hardware | Evidence |
|------------|------------|----------------|-------------|------------|------------|--------------|----------|----------|
| BMP280 / BME280 environment | undocumented | implemented | integrated | passing | none | ci-built | **not-verified** | source [bmx280.rs](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/bmx280.rs), test [bmx280 tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/bmx280.rs), source [firmware sensor tasks](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/esp/sensors.rs), source [C3 board module](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/esp32c3.rs), source [Boards](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/mod.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| SCD40 / SCD41 CO2 | undocumented | implemented | integrated | passing | none | ci-built | **not-verified** | source [scd4x.rs](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/scd4x.rs), test [scd4x tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/scd4x.rs), source [firmware sensor tasks](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/esp/sensors.rs), source [C3 board module](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/esp32c3.rs), source [Boards](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/mod.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml) |
| SDS011 particulate matter | undocumented | implemented | integrated | passing | none | ci-built | **not-verified** | source [sds011](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/sds011), test [sds011 tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/sds011), source [firmware sensor tasks](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/esp/sensors.rs), source [C3 board module](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/esp32c3.rs), source [Boards](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/mod.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| I²S microphone noise level | undocumented | implemented | integrated | passing | none | ci-built | **not-verified** | source [noise.rs](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/noise.rs), test [noise tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/noise.rs), source [firmware sensor tasks](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/esp/sensors.rs), source [C3 board module](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/esp32c3.rs), source [Boards](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/mod.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Sensors](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/mod.rs) |
| Wi-Fi station and IP networking | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-net](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/net), test [rohi-net tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/net/tests), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| Time synchronisation (NTP) | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-time-ntp](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/time-ntp), test [rohi-time-ntp tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/time-ntp/src/tests.rs), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| Telemetry (profiles, packets and delivery routes) | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-connectivity](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/connectivity), test [rohi-connectivity router and publisher tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/connectivity/src/router/tests.rs), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| BLE control plane | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-control-ble](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ble), test [rohi-control-ble tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ble/src/tests.rs), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md), source [memcheck task memory and stack budget analyzer](https://github.com/akagi-dev/rohi-sdk/blob/master/tools/memcheck), source [Resource budget: static task memory, stack and frame results](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/resource-budget.md) |
| Persistent configuration store | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-config-esp](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/config-esp), test [rohi-config store tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/config/tests/store.rs), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| Device identity | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-identity](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/identity), test [rohi-identity tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/identity/src/tests.rs), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| Persistent logging | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-logging](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/logging), source [altruist-urban logging task and log backend](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/esp/logging.rs), test [rohi-logging service and storage tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/logging/src/service_tests.rs), test [altruist-urban host process: logging service, file-backed log flash, restart](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/tests/std_logging.rs), test [rohi logs against the real logging service](https://github.com/akagi-dev/rohi-sdk/blob/master/tools/rohi/tests/logs.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md), source [memcheck task memory and stack budget analyzer](https://github.com/akagi-dev/rohi-sdk/blob/master/tools/memcheck), source [Resource budget: static task memory, stack and frame results](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/resource-budget.md) |
| Managed control endpoints and transport security | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-control-endpoints, rohi-control-ws (secure channel), rohi-control (hub, access policy)](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-endpoints), test [altruist-urban host process: access modes, pre-shared key and the secure channel over WebSocket](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/tests/std_control.rs), test [rohi positional actions and the system actions against the in-memory device](https://github.com/akagi-dev/rohi-sdk/blob/master/tools/rohi/tests/cli.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| WebSocket control plane | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-control-ws: binary WebSocket transport and PSK channel](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ws), test [rohi-control-ws transport tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ws/src/tests.rs), source [rohi-control-endpoints, rohi-control-ws (secure channel), rohi-control (hub, access policy)](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-endpoints), source [firmware startup](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/bin/firmware.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md), source [Resource budget: static task memory, stack and frame results](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/resource-budget.md) |
| System actions | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-system](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/system), source [altruist-urban system service adapter (deferred reboot, storage-aware factory reset)](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/src/control.rs), test [rohi-system service tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/system/src/tests.rs), test [altruist-urban host process: system.reboot and system.factory_reset](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/tests/std_system.rs), test [rohi positional actions and the system actions against the in-memory device](https://github.com/akagi-dev/rohi-sdk/blob/master/tools/rohi/tests/cli.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |
| Meshtastic radio over UART | not-applicable | implemented | integrated | passing | none | ci-built | **not-verified** | source [rohi-meshtastic](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/meshtastic), source [rohi-connectivity-meshtastic](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/connectivity-meshtastic), test [rohi-meshtastic session, link and service tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/meshtastic/src/uart/tests.rs), test [rohi-connectivity-meshtastic transport and mixed-route tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/connectivity-meshtastic/tests/mixed_route.rs), source [Boards](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_urban/mod.rs), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml), source [Hardware testing status](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/validation/hardware-testing.md) |

Limitations of BMP280 / BME280 environment:

- The ESP32-C3 pin map is checked against the Urban pinout, but this variant has no schematic in airalab/hardware and no recorded hardware run.
- The driver handles BMP280 (no humidity) and BME280; the Urban documents a BME280.

Limitations of SCD40 / SCD41 CO2:

- No upstream documentation of the variant's sensors; the firmware starts the SCD4x driver and reports no measurement and an unhealthy sensor state when none answers.

Limitations of SDS011 particulate matter:

- The ESP32-C3 pin map is checked against the Urban pinout, but this variant has no schematic in airalab/hardware and no recorded hardware run.
- The UART wiring was not recorded in a hardware report.
- The SDS011 accuracy is ±10 µg/m³ or ±15 % (upstream datasheet figure).

Limitations of I²S microphone noise level:

- The ESP32-C3 pin map is checked against the Urban pinout, but this variant has no schematic in airalab/hardware and no recorded hardware run.
- Unweighted dB SPL (not dBA) from the nominal ICS-43434 sensitivity (-26 dBFS at 94 dB SPL); no per-device calibration, so values include the microphone response and the device's own noise.
- Not comparable to a calibrated, A-weighted sound level meter.

Limitations of Wi-Fi station and IP networking:

- Scan, connect, reconnect, wrong password, heap minimum and 24 h stability are listed as not yet measured on hardware.

Limitations of Time synchronisation (NTP):

- Depends on a working Wi-Fi connection; no hardware run recorded.

Limitations of Telemetry (profiles, packets and delivery routes):

- Depends on Wi-Fi, time and a provisioned device identity; no hardware run against a connectivity provider is recorded.
- The independent altruist-firmware reports to Robonomics through its own mechanism; the two are not interchangeable.

Limitations of BLE control plane:

- One heap measurement exists (Wi-Fi and BLE running, chip not recorded); advertising, coexistence, MTU and 24 h stability are not measured.
- BLE control runs open in this build: no pairing, no link encryption and no mode to change it, and the host stack is built without pairing support (an accepted, temporary insecure state, suitable only for trusted environments); open BLE control is not verified on a device.
- Static analysis only (`scripts/memcheck.sh`, CI job Memcheck): 21 976 B main stack; the frames of the control request path (`rohi status`, `config`, `action`) are below 1.8 KB since #63, but the stack peak is not measured on a device and the exception reported for `rohi status logging` and `rohi logs clear --yes` is not shown to be fixed.

Limitations of Persistent configuration store:

- The flash self-test (example-config) exists, but no run is recorded.

Limitations of Device identity:

- The hardware checklist (provision, reboot, erase, re-provision) has no recorded results.

Limitations of Persistent logging:

- Only the internal-flash backend exists; the SD backend is not implemented (issue #26 is implemented only in part) and `storage = sd` reports `storage_unavailable`.
- Flash erase and programming stall the whole CPU for tens of milliseconds per sector; the effect on Wi-Fi, BLE and the microphone DMA ring is not measured.
- Persistence across reset, power-loss recovery (including payload checksum validation and the history generation), flash rotation, coexistence with the configuration partition and the transfer speed of `rohi logs download` over BLE are covered by host emulation only; no hardware run is recorded.
- Static analysis only (`scripts/memcheck.sh`, CI job Memcheck): 21 976 B main stack; the frame of invoking the logging service fell from 8 016 B to 5 808 B when `logging.read` was replaced by the RAM-only tail (#70), which is now the `logging.tail` action returning one bounded page (no stream; since #78 the `control_task` pool is 560 B larger and the largest frame is unchanged), but the stack peak is not measured on a device and the exception reported for `rohi status logging` and `rohi logs clear --yes` is not shown to be fixed.

Limitations of Managed control endpoints and transport security:

- BLE is open: anyone in radio range can change the configuration, provision the identity and generate the WebSocket key; restricting WebSocket does not secure the device while BLE stays open.
- WebSocket PSK sessions authenticate both peers and encrypt messages, but have no forward secrecy or native TLS.
- The stack high-water mark of the control worker are not measured on a device.

Limitations of WebSocket control plane:

- Default-enabled on Urban; no-ws opts out. Private access and wildcard bind are the ESP defaults; a first PSK must be generated over open BLE.
- All eight WebSocket hardware scenarios remain unverified, including coexistence, live reconfiguration, recovery and stack/heap measurements.
- No native TLS or forward secrecy; browser Origins require an exact compile-time ROHI_WS_ORIGIN allowlist entry.

Limitations of System actions:

- The chip reset after the grace period and the formatting of the configuration partition by `system.factory_reset` are not run on a device; the host process stands in for them in the tests.
- Both actions are Mutate: open to any client in BLE range (the BLE control endpoint is open in this build) and, over WebSocket, need the authenticated and encrypted connection of the pre-shared key unless the mode of the endpoint (`ws_access_mode`) is `open`.

Limitations of Meshtastic radio over UART:

- Opt-in: build with the `meshtastic-uart` feature. It needs a separate Meshtastic radio whose Serial module speaks the protobuf PhoneAPI (`PROTO`) on UART0.
- UART0 uses GPIO21 (TX) and GPIO20 (RX), the chip defaults; they are not verified against the C3 board revision, and no hardware run against a radio is recorded.
- The firmware log goes over USB Serial/JTAG, so UART0 is free; the ROM bootloader still prints on UART0 at reset.
- The routing ACK of every fragment is the delivery proof; interoperability with the robins edge ingress is not verified on hardware. BLE is not implemented.

### Altruist Urban (legacy) with altruist-firmware (esp32c3)

| Capability | Board part | Implementation | Integration | Host tests | Simulation | Target build | Hardware | Evidence |
|------------|------------|----------------|-------------|------------|------------|--------------|----------|----------|
| BMP280 / BME280 environment | undocumented | external | not-applicable | none | none | not-applicable | **not-verified** | upstream [airalab/altruist-firmware README](https://github.com/airalab/altruist-firmware#readme) |
| SDS011 particulate matter | undocumented | external | not-applicable | none | none | not-applicable | **not-verified** | upstream [airalab/altruist-firmware README](https://github.com/airalab/altruist-firmware#readme) |
| I²S microphone noise level | undocumented | external | not-applicable | none | none | not-applicable | **not-verified** | upstream [airalab/altruist-firmware README](https://github.com/airalab/altruist-firmware#readme) |

Limitations of BMP280 / BME280 environment:

- Claimed by the altruist-firmware README; ROHI has not built or verified it.

Limitations of SDS011 particulate matter:

- Claimed by the altruist-firmware README; ROHI has not built or verified it.

Limitations of I²S microphone noise level:

- Claimed by the altruist-firmware README; ROHI has not built or verified it.
- Reports the level in dBA, a different metric from the unweighted dB SPL of ROHI; the values must not be compared.

### Altruist Insight with ROHI altruist-insight (esp32c6)

| Capability | Board part | Implementation | Integration | Host tests | Simulation | Target build | Hardware | Evidence |
|------------|------------|----------------|-------------|------------|------------|--------------|----------|----------|
| BME680 environment and gas resistance | documented | implemented | integrated | passing | none | not-built | **not-verified** | source [Portable BME680 driver and tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/bme680.rs), source [Insight C6 board module and I2C pin map](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_insight/mod.rs), source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), upstream [airalab/hardware: Altruist Insight](https://github.com/airalab/hardware/tree/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight), test [Insight service schemas, configuration recovery, RAM logging and sensor lifecycle tests](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src) |
| SCD40 / SCD41 CO2 | documented | implemented | integrated | passing | none | not-built | **not-verified** | source [scd4x.rs](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/scd4x.rs), test [scd4x tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/src/sensors/scd4x.rs), upstream [Insight SCD4x datasheet](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight/Docs/Datasheets/CD_DS_SCD4x_Datasheet_D1.pdf), source [Insight C6 board module and I2C pin map](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal-esp/src/board/altruist_insight/mod.rs), source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), source [Insight local build commands, BLE access and hardware checklist](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/getting-started/build-and-test.md), test [Insight service schemas, configuration recovery, RAM logging and sensor lifecycle tests](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src) |
| BLE control plane | documented | implemented | integrated | none | none | not-built | **not-verified** | source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), source [Insight local build commands, BLE access and hardware checklist](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/getting-started/build-and-test.md), upstream [airalab/hardware: Altruist Insight](https://github.com/airalab/hardware/tree/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight) |
| Persistent configuration store | not-applicable | implemented | integrated | passing | none | not-built | **not-verified** | source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), source [rohi-config-esp](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/config-esp), test [Insight service schemas, configuration recovery, RAM logging and sensor lifecycle tests](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src) |
| Wi-Fi station and IP networking | not-applicable | implemented | integrated | passing | none | not-built | **not-verified** | source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), source [Insight local build commands, BLE access and hardware checklist](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/getting-started/build-and-test.md), test [Insight service schemas, configuration recovery, RAM logging and sensor lifecycle tests](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src) |
| Time synchronisation (NTP) | not-applicable | partial | integrated | passing | none | not-built | **not-verified** | source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), source [Insight local build commands, BLE access and hardware checklist](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/getting-started/build-and-test.md), test [Insight service schemas, configuration recovery, RAM logging and sensor lifecycle tests](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src) |
| Device identity | not-applicable | partial | integrated | passing | none | not-built | **not-verified** | source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), source [Insight local build commands, BLE access and hardware checklist](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/getting-started/build-and-test.md), test [Insight service schemas, configuration recovery, RAM logging and sensor lifecycle tests](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src) |
| Persistent logging | not-applicable | implemented | integrated | passing | none | not-built | **not-verified** | source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), source [Insight local build commands, BLE access and hardware checklist](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/getting-started/build-and-test.md), test [Insight service schemas, configuration recovery, RAM logging and sensor lifecycle tests](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src) |
| System actions | not-applicable | implemented | integrated | passing | none | not-built | **not-verified** | source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), source [Insight local build commands, BLE access and hardware checklist](https://github.com/akagi-dev/rohi-sdk/blob/master/docs/getting-started/build-and-test.md), test [Insight service schemas, configuration recovery, RAM logging and sensor lifecycle tests](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src) |
| Display | documented | not-implemented | not-integrated | none | none | not-built | **not-verified** | upstream [airalab/hardware: Altruist Insight](https://github.com/airalab/hardware/tree/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight) |
| Telemetry (profiles, packets and delivery routes) | not-applicable | implemented | integrated | passing | yes | not-built | **not-verified** | source [rohi-connectivity](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/connectivity), test [rohi-connectivity router and publisher tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/connectivity/src/router/tests.rs), source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), test [Insight service schemas, configuration recovery, RAM logging and sensor lifecycle tests](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml) |
| WebSocket control plane | not-applicable | implemented | integrated | passing | yes | not-built | **not-verified** | source [rohi-control-ws: binary WebSocket transport and PSK channel](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ws), test [rohi-control-ws transport tests](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ws/src/tests.rs), source [rohi-control-endpoints, rohi-control-ws (secure channel), rohi-control (hub, access policy)](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-endpoints), source [Headless Insight firmware and Control composition](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), test [Insight service schemas, configuration recovery, RAM logging and sensor lifecycle tests](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-insight/src), ci [CI](https://github.com/akagi-dev/rohi-sdk/blob/master/.github/workflows/ci.yml) |

Limitations of BME680 environment and gas resistance:

- The schematic labels the shared I²C address 0x76; sensing, error recovery and accuracy have not been verified on physical Insight hardware.
- Gas resistance is not a VOC concentration or air-quality index; heater stabilization and enclosure effects remain unmeasured.

Limitations of SCD40 / SCD41 CO2:

- Uses the schematic-backed Insight I²C bus and shared SCD4x driver. No sensor acquisition or error-recovery run on physical Insight hardware is recorded.
- Local ESP32-C6 check/build commands are documented; there is no dedicated Insight CI build yet.

Limitations of BLE control plane:

- Open BLE: no pairing, bonding, encryption or authentication. Nearby centrals can change settings and provision identity; passive listeners can capture Wi-Fi and identity secrets.
- Advertising, reconnects and Control actions require physical Insight verification; suitable only for a trusted, supervised MVP environment.

Limitations of Persistent configuration store:

- Only the configuration sections composed by Insight are exposed; flash persistence has not been verified on a board.

Limitations of Wi-Fi station and IP networking:

- Wi-Fi association, reconnect, BLE coexistence and shared radio heap have not been verified on Insight hardware.

Limitations of Time synchronisation (NTP):

- Uses fixed default public NTP servers; server configuration and hardware synchronization are not verified.

Limitations of Device identity:

- Provisioning over open BLE exposes the secret; the identity signs the telemetry packets.
- Successful erase rewrites both configuration slots, but interrupted erase can leave a recoverable identity and no physical secret destruction is guaranteed.

Limitations of Persistent logging:

- Persistent log in the `rohi-log` flash partition (host emulation only; no hardware run); no MicroSD backend. The partition table differs from earlier Insight builds, so a device needs a reflash.

Limitations of System actions:

- System information and actions are exposed over open BLE; reboot and reset behavior require on-device verification.

Limitations of Display:

- ROHI has no display driver.

Limitations of Telemetry (profiles, packets and delivery routes):

- Packets carry the `device.v1.Insight` payload: BME680 temperature, humidity and pressure, SCD41 CO2, temperature and humidity, and the location. BME680 gas resistance has no protocol message and is not published.
- Depends on Wi-Fi, time and a provisioned device identity; no hardware run against a connectivity provider is recorded.

Limitations of WebSocket control plane:

- Private access and wildcard bind are the ESP defaults, as on Urban; a first PSK must be generated over open BLE.
- No hardware run of WebSocket coexistence with BLE and Wi-Fi is recorded; no native TLS or forward secrecy.

### Altruist Insight with altruist-firmware (esp32c6)

| Capability | Board part | Implementation | Integration | Host tests | Simulation | Target build | Hardware | Evidence |
|------------|------------|----------------|-------------|------------|------------|--------------|----------|----------|
| SCD40 / SCD41 CO2 | documented | external | not-applicable | none | none | not-applicable | **not-verified** | upstream [airalab/altruist-firmware README](https://github.com/airalab/altruist-firmware#readme), upstream [Insight SCD4x datasheet](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight/Docs/Datasheets/CD_DS_SCD4x_Datasheet_D1.pdf) |
| Display | documented | external | not-applicable | none | none | not-applicable | **not-verified** | upstream [airalab/altruist-firmware README](https://github.com/airalab/altruist-firmware#readme), upstream [airalab/hardware: Altruist Insight](https://github.com/airalab/hardware/tree/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight) |

Limitations of SCD40 / SCD41 CO2:

- Claimed by the altruist-firmware README; ROHI has not built or verified it.

Limitations of Display:

- Claimed by the altruist-firmware README (display and QR code); ROHI has not built or verified it.

## Use cases

| Use case | Verdict | Summary |
|----------|---------|---------|
| Measure CO2 with Altruist Urban | **unsupported** | The Urban board carries no SCD4x. The firmware runs the SCD4x driver and would read a sensor wired to the I²C bus, but no wiring is documented upstream and nothing was verified. |
| Measure environmental noise with ROHI | **partial** | The Urban microphone yields unweighted dB SPL from the nominal ICS-43434 sensitivity. There is no per-device calibration and no A-weighting, so it is not dBA and not comparable to a calibrated sound level meter. |
| Run ROHI on Altruist Insight | **partial** | The headless altruist-insight firmware (Insight Wall) integrates SCD41 and BME680 sensing, BLE and WebSocket Control, Wi-Fi/IP, NTP, identity, persistent logging and Robonomics telemetry. Display support is absent; hardware operation remains unverified. |
| Build a water-quality monitor with existing ROHI firmware | **unsupported** | ROHI has no water-quality sensor driver (pH, turbidity, conductivity, temperature probes), no such board and no firmware. A new device would reuse the SDK services but needs all sensing work. |

Still missing for "Measure CO2 with Altruist Urban":

- An upstream-documented way to attach an SCD4x to the Urban
- A hardware report with an SCD4x on the Urban

Still missing for "Measure environmental noise with ROHI":

- A-weighting (dBA)
- Per-device calibration against a reference meter
- Hardware verification on a board

Still missing for "Run ROHI on Altruist Insight":

- Display driver
- Hardware verification

Still missing for "Build a water-quality monitor with existing ROHI firmware":

- Sensor drivers
- A board definition and firmware
- Calibration procedures
- Hardware verification
