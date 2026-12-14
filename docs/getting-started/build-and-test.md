# Build and test

All commands run from the repository root (inside `nix develop` if you use Nix). The authoritative description of
targets, chip features and why they are never combined is [Targets and features](https://docs.rs/rohi-sdk/latest/rohi_sdk/portability/index.html#targets-and-features).

## On the host

```bash
cargo test                 # portable crates, framing, dispatcher, rohi client end to end
cargo fmt --all -- --check
cargo clippy --all-targets -- -D warnings
```

No board is needed. What the host tests cover and what they cannot is in [Host testing](../validation/host-testing.md).
To run the Altruist Urban application itself on the host, use
`cargo run -p altruist-urban --bin altruist-urban --features std,std-ws,sensor-simulator`, see
[Run Altruist Urban on std](../guides/altruist-urban-std.md). Its end-to-end tests need the features:
`cargo test -p altruist-urban --features std,std-ws,sensor-simulator`.

## For the ESP chips

```bash
cargo check-esp32c3        # ESP32-C3 (riscv32imc-unknown-none-elf)
cargo check-esp32c6        # ESP32-C6 (riscv32imac-unknown-none-elf)
cargo build-esp32c3        # release build
cargo build-esp32c6
```

## Altruist Insight: headless ESP32-C6

The independent `altruist-insight` package reads the onboard SCD41 and BME680, serves ROHI Control over BLE, runs Wi-Fi/IP
and synchronizes time over NTP. Wi-Fi starts unconfigured; sensing and BLE do not require a network or identity.
There is no TCP control endpoint, connectivity service or telemetry uplink. The Robonomics packet format cannot
encode SCD4x measurements; SCD41 telemetry requires a supported encoding and an integrated delivery backend.
MicroSD, the display, LEDs and buttons are not initialized.

Run from the repository root:

```bash
cargo test -p altruist-insight
cargo check-insight
cargo build-insight
cargo clippy -p altruist-insight --features esp32c6 --target riscv32imac-unknown-none-elf -- -D warnings
cargo flash-insight
```

These are also the local ESP32-C6 validation commands; the existing Urban aliases still target Urban.
`flash-insight` selects the Insight binary and its own partition table, overriding the shared C6 target runner.
Do not flash Insight using a bare `cargo run --target …`: the default C6 runner selects Urban's partition table.

The [Nightly pre-release](https://github.com/akagi-dev/rohi-sdk/releases/tag/nightly) also carries an unsigned merged
Insight image, `altruist-insight-esp32c6.bin`, with a short flashing guide in the release notes; it is not hardware-verified.

### Board and flash layout

The firmware uses the Insight HAL, not Urban GPIO assignments. The pinned
[Insight schematic](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight/Schematics/SCH_Schematic%20Altruist_Insight.pdf)
identifies an ESP32-C6-WROOM-1-N8 module and maps SDA to GPIO19 and SCL to GPIO18; the HAL owns this mapping.
The pinned [Insight specification](https://github.com/airalab/hardware/blob/73a4d5cd97b85a514f8f8a19c6285d21fb3797e4/Altruist/Insight/README.md)
also specifies 8 MB flash for this module. Confirm the module marking and detected flash capacity on the actual board before flashing.

Insight's `partitions.csv` reserves a 16 KiB `rohi-cfg` region at `0x10000` for the shared A/B configuration
store and places the factory application at `0x20000`, ending at `0x800000`. There is no Urban `rohi-log` partition:
diagnostic storage is RAM-only. Do not use this layout on a smaller-flash variant. Flashing over another firmware
can replace its application and partition layout; back up anything needed first.

### Discover and connect

Build/install the `rohi` client from the same revision, enable Bluetooth on the computer and power the board:

```bash
rohi scan
rohi -D ble://ALTRUIST-INSIGHT-XXXX status
rohi -D ble://ALTRUIST-INSIGHT-XXXX status sensors
rohi -D ble://ALTRUIST-INSIGHT-XXXX status scd41
rohi -D ble://ALTRUIST-INSIGHT-XXXX status bme680
rohi -D ble://ALTRUIST-INSIGHT-XXXX config
rohi -D ble://ALTRUIST-INSIGHT-XXXX action
rohi -D ble://ALTRUIST-INSIGHT-XXXX logs
```

Replace `XXXX` with the MAC-derived suffix shown by the scan. One central can connect at a time; disconnect other
clients when troubleshooting. The transport uses the existing ROHI GATT service and client framing, not a text
terminal over a generic Bluetooth serial service.

| Available service or operation | Use |
|--------------------------------|-----|
| Device summary | Firmware/platform identity, uptime and service health |
| `sensors` | Expected inventory, standard measurements, lifecycle, availability, acquisition and processing diagnostics; see [the common API](https://docs.rs/rohi-sensors/latest/rohi_sensors/#the-sensors-service) |
| `scd41` | Sensor model only; common runtime information belongs to `sensors` |
| `bme680` | Sensor model only; standard measurements are read through `sensors.bme680_measurements` |
| `wireless` | Wi-Fi and BLE status; scan, reconnect and disconnect actions |
| `wireless` configuration | Wi-Fi and IP settings apply live; BLE name changes require a reboot |
| `time` | NTP synchronization status; default public servers, not configurable on Insight |
| `identity` | Provision or erase a device identity; not used for telemetry on Insight |
| `logging` | RAM diagnostic tail, download and clear actions; records do not survive reboot |
| `logging` configuration | Existing logging settings, persisted in `rohi-cfg`; changes apply without a network identity |
| `system` | System information and reset/crash diagnostics; `rohi … system reboot` and `rohi … system factory_reset` |

Use the discovered section/action help before changing settings. Internal logging means **RAM** on this firmware;
selecting SD does not enable the board's MicroSD hardware. The log has monotonic timestamps, not synchronized UTC.
Factory reset formats only configuration, not application flash; it does not provision an identity.

On a trusted, supervised bench, provision Wi-Fi via the existing generic client (password from a hidden prompt
or stdin), then inspect status:

```bash
rohi -D ble://ALTRUIST-INSIGHT-XXXX config wireless wifi_ssid=office wifi_password=-
rohi -D ble://ALTRUIST-INSIGHT-XXXX status wireless
rohi -D ble://ALTRUIST-INSIGHT-XXXX status time
rohi -D ble://ALTRUIST-INSIGHT-XXXX action identity provision secret=-
```

Identity provisioning takes a host-derived 32-byte Ed25519 secret in hexadecimal via a hidden prompt or stdin;
see [identity provisioning](../use/desktop/actions.md). It is optional and has no current uplink consumer.
NTP is unauthenticated and must not be used for security decisions. The time service is unsynchronized until a
valid sample arrives; the RAM log continues to use monotonic timestamps.

Identity erase removes the section and rewrites both configuration slots before reporting success, preventing
normal A/B recovery from restoring that identity from the previous slot. If an erase fails or power is lost before
success, the older identity may still be recovered even when the current status says unprovisioned; retry the erase
and confirm success. Erasure is not a guarantee of physical secret destruction, including flash remanence or copies
outside the configuration slots. The rewrite copies all other sections without decoding them.

Wireless configuration changes and resets also refresh the fallback slot before reporting success, so normal A/B
recovery does not restore an older password after a completed rotation or reset. If an operation fails or power is
lost before success, old credentials can remain recoverable; retry the operation (or reset the `wireless` section)
and confirm success. This is not a guarantee of physical secret destruction. These operations perform extra flash
commits, increasing wear.

Configuration writes can report an error after their commit reached flash. Insight reopens the store and republishes
its recovered Wi-Fi and logging settings before returning the error; inspect status and configuration before
retrying. If recovery cannot read the store, it is quarantined, Wi-Fi is unconfigured and logging defaults apply.
A failed factory reset likewise leaves storage unavailable until a successful retry.

Sensor startup and transactions use independent sensor runners on a shared bounded I²C bus. Readings are absent
until available; faults are reported rather than stopping BLE or the whole runtime. Configuration storage failures
also leave basic sensing and BLE diagnostics available.

The schematic labels SCD41 at `0x62` and BME680 at `0x76` on SDA GPIO19 and SCL GPIO18.
Gas resistance is a raw compensated resistance, not a VOC concentration or air-quality index. It is omitted
until the sensor reports a valid measurement and a stable heater; temperature and humidity may be affected by
heater self-heating and enclosure conditions. Stabilization and accuracy on this board are not yet measured.

### BLE security and deployment limits

**This endpoint is open.** The current ESP BLE backend uses TrouBLE without its security feature; it implements
no pairing, bonding, link encryption or authentication. ROHI BLE framing adds no cryptography. The firmware does
not add a new security protocol and does not claim that a discovered device or connected central is authenticated.

Anyone in radio range can connect, read diagnostics, change exposed configuration, provision or erase the identity,
clear logs, reboot or factory-reset the device. Wi-Fi passwords and identity secrets sent over BLE are exposed
to passive radio listeners; nearby clients can also send their own provisioning and configuration requests.
The secret input prompt only protects against command-line exposure, not BLE interception. A provisioned network
identity would not secure this link. This behavior permits diagnostics before
provisioning, but is suitable only for a trusted, supervised MVP/bench environment with no sensitive data. It is
**not suitable for unattended or adversarial deployment**. Deployment owners must accept this limitation explicitly;
real-world suitability and provisioning behavior remain unverified.

The security follow-up belongs in the shared BLE transport: supported pairing/bonding and authenticated encryption,
accurate link-security reporting to Control, an access/provisioning policy and on-device security tests. Do not
treat an advertised name, a MAC address or proximity as authentication.

### Hardware verification still required

No physical Insight verification is claimed by this change. Before deployment, record the board revision and
firmware commit, then check:

- USB serial boot/reset diagnostics and the detected flash capacity.
- Advertising, connection, MTU/framing, disconnect and reconnect using `rohi`, before identity provisioning.
- SCD41 discovery, periodic changes in readings and sensor state through Control.
- BME680 discovery, environmental readings against reference instruments and gas resistance stabilization.
- Sensor absence/read errors/timeouts without loss of BLE diagnostics, and recovery after the sensor returns.
- Configuration persistence, RAM log tail/download/clear, system information, reboot and factory reset.
- Wi-Fi scan, association, reconnect, IP acquisition, NTP synchronization and radio heap under concurrent BLE.
- Verify open BLE access behavior, including unpaired access to mutations and provisioning.

Record results in the [support matrix](../support/overview.md) only with hardware evidence. Compilation and host
tests do not satisfy the on-device acceptance criteria.

## Flash and run

Connect the board via USB:

```bash
cargo run --release -p altruist-urban --features esp32c3 --target riscv32imc-unknown-none-elf
# ESP32-C6
cargo run --release -p altruist-urban --features esp32c6 --target riscv32imac-unknown-none-elf
```

The runner flashes the chip's partition table, which reserves the configuration region
([configuration store](https://docs.rs/rohi-config)). Examples are built the same
way with `-p rohi-examples --features esp32c3 --target riscv32imc-unknown-none-elf --bin example-<name>`.

## Documentation

```bash
mdbook build docs          # the book
mdbook test docs           # plain Rust snippets of the book
cargo doc --no-deps        # API reference of the host crates
```

See [Documentation style and policy](../contributing/docs-style.md) for the checks that CI runs.

## Next

[Create & customize](../build/create-and-customize.md) shows how to add your own capabilities, also with an AI assistant;
[Hardware testing](../validation/hardware-testing.md) lists what is validated on devices.
