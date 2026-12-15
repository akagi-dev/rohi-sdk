# Hardware testing

What the host tests cannot prove — real radios, flash, buses and long-term stability — is validated on devices. The
test pyramid and what must be covered without hardware is in [Host testing](host-testing.md). This page lists the
hardware checks, their procedure and their **current status**. Anything not listed as measured has **not** been
validated on hardware yet. The per-board, per-capability status and evidence is in the [support matrix](../support/overview.md).

## Procedure

Build and flash with the per-chip commands in [Targets and features](https://docs.rs/rohi-sdk/latest/rohi_sdk/portability/index.html#targets-and-features); the runner
flashes the chip's partition table. Examples (one per sensor and a configuration self-test) live in `examples/` and print
typed results; the firmware logs a snapshot summary every 30 s.

```bash
EXAMPLE="cargo run --release -p rohi-examples --features esp32c3 --target riscv32imc-unknown-none-elf"
$EXAMPLE --bin example-bmx280
$EXAMPLE --bin example-scd4x
$EXAMPLE --bin example-sds011
$EXAMPLE --bin example-noise
$EXAMPLE --bin example-all-sensors
$EXAMPLE --bin example-config        # configuration persistence self-test
```

(ESP32-C6: `--features esp32c6 --target riscv32imac-unknown-none-elf`.) Urban has no SCD4x;
`example-scd4x` requires a separately connected sensor.

## Sensors

Combined test checklist: BMx280 keeps updating; SDS011 completes its duty cycle and sleeps; noise
windows keep arriving; no sensor starves another. Hot-reconnect check: unplug and replug an I²C sensor and confirm
`Error → Initializing → Ready` without a reboot; repeat for the SDS011 UART. The ESP32-C6 pin map is **not yet verified
on hardware** (see [Boards](https://docs.rs/rohi-hal-esp)).

## Configuration store

`example-config` verifies persistence: every boot checks what the previous boot stored (typed write + reboot + read,
several sections, replacement preserving unrelated sections, repeated write cycles) and logs `SELFTEST PASS` or
`SELFTEST FAIL`. On the third boot it corrupts the newest slot on purpose and checks that the store reports `Recovered`
and falls back to the previous generation.

## Persistent logging

**Not validated on hardware.** The log ring is host-tested on an emulated NOR flash (4-byte write words, a word programmed at
most twice, power-loss injected at every write) and on a RAM medium with power loss injected at every write and every
sector erase of a format and of a clear. The log lives in the `rohi-log` partition (128 KiB at `0x20000`, right after `rohi-cfg`, on ESP32-C3;
1 MiB at `0x20000`, also right after `rohi-cfg`, on ESP32-C6), see the [firmware README](https://github.com/akagi-dev/rohi-sdk/blob/master/firmwares/altruist-urban/README.md). Checklist for a device
(record the results here; the issue is #67):

0. **Flash and first boot (ESP32-C3):** `cargo flash-esp32c3` from a device that ran an earlier layout, so that the partition table and the
   firmware are rewritten (the ESP32-C3 app moved from `0x20000` to `0x40000`). Read the partition table back (`espflash read-flash 0x8000 0xC00 pt.bin` and `espflash partition-table pt.bin`) and confirm `rohi-log` at `0x20000` (`0x20000` bytes, 128 KiB) and `factory` at `0x40000` (`0x3C0000` bytes) on ESP32-C3; `rohi-log` at `0x20000` (`0x100000` bytes) and `factory` at `0x120000` (`0x6E0000` bytes) on ESP32-C6. The console shows `No valid format header, the region was formatted` (target `logging`) once and no panic; measure
   the time from boot to `Running` of `rohi status logging`, and watch Wi-Fi, BLE and the sensors meanwhile. Reset: no second format message, the
   earlier records and the `history` number are still there. Record whether boot records were dropped (`dropped_records`).
1. `rohi logs` shows boot records; reboot (`rohi system reboot`) and confirm the earlier records are still there and the sequence continues.
2. Pull power while `rohi config logging level=debug` is active and the device logs heavily; after power-up `rohi logs`
   shows a contiguous history, `rohi status logging` has no `storage_corrupt` issue or only the one for the cut segment.
   Repeat with the power cut during the first format (erase a fresh board with `espflash erase-flash` first, then flash and cut
   power a few seconds after boot) and during `rohi logs clear`: the next start must finish the work and no old record may come back.
3. `rohi logs download -d DIR` while Wi-Fi is connected: all files are readable text (`lz4 -d` first on a firmware built with `lz4`), and record the time it takes over BLE (8 KiB segments on ESP32-C3, 64 KiB on ESP32-C6).
4. Watch Wi-Fi, BLE and the microphone (noise windows keep arriving) while the log fills its budget (128 KiB on ESP32-C3, 1 MiB on ESP32-C6) and the oldest segments are erased: measure
   how long a flush stalls the CPU.
5. Fill beyond the retention, confirm `dropped_records` stays 0 at the default `warn` level in normal operation.
6. `rohi logs clear --yes` with a full log: record how long it takes (it must stay below the 40 s action timeout of the client, also over
   BLE), that Wi-Fi/BLE/sensors keep running meanwhile, that the status shows an empty log and a new `history`, and that logging continues after a reset.
7. **Download and clear:** start `rohi logs download` and, from a second client while it runs, `rohi logs clear --yes`: the clear must be answered `Busy`, the
   download must finish with every file decodable and `rohi status logging` must show the same `history` and `stored_records` as before. Clear again after
   the download ended, and after a download was abandoned (kill `rohi` mid-download, wait 60 s): both must succeed.
8. **Tail and follow (both chips):** `rohi logs` and `rohi logs -f` over BLE and over Wi-Fi/WebSocket. A page is at most 512 bytes of whole lines, so check that `rohi logs`
   shows every record the RAM holds (8 on ESP32-C3, 7 on ESP32-C6) in order, once. With `rohi config logging level=debug` let `rohi logs -f` run for several
   minutes on an idle device: no line about the control plane, BLE or the tail itself may appear (polling must not generate records), and a burst of
   records (a Wi-Fi scan) must show up once each, or as `N log record(s) were overwritten` when more arrive between two polls.
9. **Session across reboots:** with `rohi logs -f` running, `rohi system reboot`: the client must say `The device restarted` and show the new boot from its first
   record. Repeat with the configuration storage unable to keep the boot counter (a full or erased `rohi-cfg` region: erase it with `espflash` and
   keep reboot-looping): `boot_count` may repeat but the client must still notice every restart.
10. **Retained panic records (both chips):** provoke a panic (the `crash-inject` feature), reboot and confirm that `rohi logs download` has the panic record of the
    previous run before the records of the new one, once, and that `rohi logs` of the new boot starts at sequence 1.

## Wi-Fi and IP

**Not yet measured on hardware:** scan, connect/DHCP, reconnect after reboot, wrong password, access point loss,
configuration change while connecting/backing off/connected, DNS and TCP through `NetworkHandle`,
BLE + Wi-Fi coexistence, minimum free wireless heap (idle, scanning, connected), 24 h stability. Record results
here together with the final `WIRELESS_HEAP_SIZE`.

## Device identity

The hardware checklist (provision, reboot, erase, re-provision) is in the [`rohi-identity` rustdoc](https://docs.rs/rohi-identity) (see also [Device identity](https://docs.rs/rohi-identity)); its results are not yet recorded.

## WebSocket control over Wi-Fi (#86)

**All eight scenarios are unverified on hardware**, on both Urban ESP32-C3 and ESP32-C6. Target builds, host tests and
static resource reports do not replace these checks. Use default images and record chip, firmware revision, configuration,
duration and results before changing the [support matrix](../support/overview.md):

1. Boot with Wi-Fi disconnected: BLE control remains usable, the WS listener waits without a socket; connect Wi-Fi and
   confirm the listener becomes available without rebooting.
2. With the default `private` access mode, refuse plaintext and a wrong PSK; generate a PSK over BLE, then run Config,
   Status and Actions through `rohi -D ws://DEVICE:9300/ --psk-file ws.key`.
3. Exercise `open`, `protected` and `private`, live bind/port changes and PSK rotation; confirm old sessions and queued
   stale requests cannot keep operating and reconnect with the new settings/key.
4. Disconnect/reconnect Wi-Fi, renew/change the device IP and change Wi-Fi settings during a WS session; verify recovery
   without a permanently occupied socket or control slot.
5. Run BLE and WS control together, including a long action and log download; confirm shared-worker serialization,
   bounded Busy responses and recovery after either client disconnects.
6. Attempt missing, allowed and rejected browser Origins, including cross-site requests; confirm the explicit exact
   allowlist while the CLI without Origin still connects. Test the chosen HTTP or WSS deployment, not mixed-content bypasses.
7. Send malformed Upgrade requests, text, oversized/fragmented invalid messages, bad secure records and slow/idle clients;
   verify bounded rejection, no panic and a successful subsequent ordinary client.
8. Run sensors, telemetry, Wi-Fi/BLE churn and repeated WS connect/disconnect for 24–72 h; measure heap and control-stack
   high-water marks and verify both existing TCP slots remain usable without resource leaks. Compare default and `no-ws`
   images using [Resource budget](resource-budget.md), separately from the hardware measurements.

## Meshtastic radio over UART

**No hardware run is recorded.** Run on both ESP32-C3 and ESP32-C6 with a Meshtastic radio whose Serial module is in
`PROTO` mode (build with `--features meshtastic-uart`, see [Meshtastic radio over UART](../guides/meshtastic.md)):

1. Boot; the radio answers and `rohi status meshtastic` shows its `node_id` and `firmware_version`.
2. `rohi action meshtastic send to=<second node> text=...`; the second node receives the text.
3. `rohi action meshtastic inbox` shows the routing ACK, and an incoming text after the second node replies.
4. Restart the radio; the session recovers by itself (`reconnects` grows, health returns to `ok`).
5. `rohi action meshtastic reconnect` resynchronizes without rebooting the ESP32.
6. Unplug the radio; sensors, Wi-Fi and the control plane keep working, `rohi status meshtastic` reports the issue.
7. Plug it back; normal operation resumes.
8. Telemetry: a route with `meshtastic+uart://!<gateway>` and an HTTP fallback delivers one SINGLE and one FRAGMENT packet
   to a `robins edge` gateway and receives the routing ACK of every fragment.
9. Pins: confirm the C3 GPIO21/GPIO20 and the C6 GPIO22/GPIO20 directions and that the log reaches USB Serial/JTAG.

## BLE control

**First hardware data point** (96 KiB heap, Wi-Fi + BLE running, chip not recorded): 14 656 B free, 11 120 B minimum
free, i.e. about 87 KB peak use, too little margin, hence 128 KiB. Re-measure the minimum free with the larger heap
during BLE connected + Wi-Fi scan/reconnect.

**Not yet measured:** BLE advertising with Wi-Fi disconnected and connected, BLE connected with Wi-Fi connected /
scanning / reconnecting, minimum free wireless heap for each, MTU negotiation, and a 24 h (preferably 72 h) stability
run exercising BLE connect/disconnect, sensor reads, config reads and updates, Wi-Fi status, scan and reconnect.
Expected outcome: no panic, no allocator exhaustion, no deadlock, no permanent BLE or Wi-Fi failure.

## Control plane stack

The stack high-water mark of the control path (`rohi status` with Wi-Fi and identity configured and all services active,
config and action requests, factory reset) is **not yet measured**. The procedure, the scenarios and the table for the
results are in [Resource budget](resource-budget.md#measuring-the-control-task).

Static evidence (task pools, main-stack allocation, function frames) comes from `scripts/memcheck.sh` and is not a
measurement of stack use. A measured peak is attached to its report as a hardware observation, see
[Task memory and stack budget](resource-budget.md#task-memory-and-stack-budget-memcheck).

## Sensor stability test

Run `altruist-urban` without networking for at least 24 h (preferably 72 h) with all sensors attached and record the
following. The table is filled in after each hardware run:

| Item | Result |
|------|--------|
| Duration | |
| Unexpected reboots / panics | |
| Sensor errors per sensor | |
| Successful recoveries | |
| `dropped events` (log) | |
| Task stalls (snapshots stop updating) | |
| Stale measurements | |
| Memory stability | |

## Control worker stack high-water

`scripts/memcheck.sh` reports static frames, not the stack depth that a request reaches. Measure it on the device before
any claim about the shared `control_task`: fill the main stack with a pattern at boot, run each of the paths below over BLE
(BLE control is open and unencrypted in this build), then read how much of the pattern is overwritten.

- Config read and patch, Status of every service, `rohi status logging`;
- an expensive action (`rohi connectivity get_payload 0`), a stream (`rohi logs download`) and its close;
- `rohi action wireless wifi_reconnect`;
- one request while a second central is refused (`Busy`) and a disconnect during a running action.

Record the result and the margin in the [support matrix](../support/overview.md) before the resource budget is lowered. Also
connect a phone or a Linux adapter to the open BLE endpoint and record that Config, Status and Actions work without pairing:
that path is implemented but not verified on a device. After removing the pairing code of the host stack (#83), also check advertising,
connection, writes, notifications, disconnect and reconnect of an image built without it.
