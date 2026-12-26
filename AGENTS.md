# Instructions for AI coding agents

ROHI SDK: Rust libraries, firmware and desktop tools for Robonomics Open Hardware Interface (ROHI) devices
(ESP32-C3 / ESP32-C6). This file is the entry point; the repository-wide onboarding is tracked in #50.

## Build and test

`cargo` may not be on `PATH`: run it as `nix develop --command bash -c '<cargo command>'`.

```bash
cargo test                                     # host: crates/*, tools/* and the portable part of firmwares/altruist-urban (includes doctests)
cargo test -p altruist-urban --features std,std-ws,sensor-simulator   # the std platform, incl. end-to-end tests
cargo test -p rohi-logging --features lz4    # the optional LZ4 log codec (off by default; also `rohi --features lz4 --test logs`)
cargo test -p rohi-connectivity --no-default-features   # without the `get_payload` export
cargo test -p rohi-connectivity-http -p rohi-meshtastic -p rohi-connectivity-meshtastic   # HTTP delivery, the meshtastic service and session, Meshtastic delivery (incl. the mixed-route test)
cargo clippy --all-targets -- -D warnings
cargo fmt --all -- --check
cargo check-esp32c3 && cargo check-esp32c6   # firmware, one chip per invocation
cargo check-esp32c3 --features meshtastic-uart   # the opt-in Meshtastic UART backend (also esp32c6); it cannot be built with `std`
mdbook build docs && mdbook test docs        # the book
(cd web/console && npm ci && npm test && npm run build)   # the web application: the Console (/console/) and the Flasher page (/flasher/) in one build; then `scripts/assemble-site.sh site && node scripts/check-site.mjs site` builds and checks the unified Pages site (/, /flasher/, /console/, /docs/)
scripts/memcheck.sh images esp32c3 out && scripts/memcheck.sh analyze esp32c3 out   # task pools, main stack, frames; CI: job Memcheck
scripts/measure.sh esp32c3 [lz4]   # image and static RAM sizes of a variant (flash, .text, .rodata, .data, .bss); see docs/validation/compact-firmware-report.md
cargo run -p altruist-urban --bin altruist-urban --features std,std-ws,sensor-simulator   # Altruist Urban on std, see docs/guides/altruist-urban-std.md
cargo test -p altruist-insight --no-default-features --features insight-wall,std,std-ws,sensor-simulator   # Insight Wall on the host (not a default member: the package defaults select ESP32-C6)
cargo check-insight   # Insight Wall firmware (ESP32-C6, default features insight-wall + esp32c6)
```

Never use `--all-features` or `--workspace`: `esp32c3` and `esp32c6` are mutually exclusive, and so are `std` and the ESP
features of `altruist-urban`. The std platform uses one reactor (tokio, inside `rohi-net-std`); do not add `async-io` or
`blocking`.
See [Targets and features](crates/sdk/src/portability.rs) (rustdoc of `rohi-sdk`).

## Documentation

- **Writing or changing rustdoc (`//!`, `///`) or doctests: follow the
  [Rustdoc authoring guide](docs/contributing/rustdoc-for-agents.md).** It defines the crate page structure, the
  doctest policy, the agent workflow and the validation commands. Do not invent behaviour, examples or hardware results.
- Where each kind of documentation lives: [Documentation style and policy](docs/contributing/docs-style.md).
- Hardware support and verification evidence: [support matrix](device-matrix.toml); update it with any change to a
  board, sensor driver, firmware wiring or hardware result.

## Exception safety (no panics in firmware)

Firmware must not panic: `unwrap()`, `expect()`, `panic!`, `unreachable!`, `todo!` and `unimplemented!` are allowed **in tests only**.
Handle the error instead: log it and degrade (a task that cannot start, a board that cannot initialize), return a typed error,
or park. This is enforced with `#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used, clippy::panic,
clippy::unreachable, clippy::todo, clippy::unimplemented))]` in `altruist-urban` (ESP and std platform), `rohi-hal-esp`,
`rohi-net-esp`, `rohi-config-esp` and `rohi-examples`; the CI clippy jobs of both chips and the host fail on a violation. Start
Embassy tasks with `altruist_urban::tasks::spawn`, never `spawner.spawn(task().unwrap())`. Code in a new firmware or ESP crate
carries the same attribute.


## Capacities and transport security

The capacities of the Altruist Urban are compile-time: route and profile slots (two of each, addressed by index) are const generics (`firmwares/altruist-urban/src/{connectivity,telemetry}.rs`) that size the storage, the status schema and the persisted sections, and the snapshot holds only what the compiled packet format encodes; a stored value over capacity is refused, never truncated. Security is owned by each transport: `rohi-control` consumes only the encrypted/authenticated flags that a transport sets (never a request field) and implements no cryptography; WebSocket does its own handshake and AEAD in `rohi-control-ws::secure` (pre-shared key, no forward secrecy), BLE control is open (no pairing, no encryption) in the current phase, an accepted insecure state. An action with `.secure_link()` never runs on an unprotected WS link; the PSK is always device-generated (`control.ws_generate_psk`); the WS access mode (`open`, `protected`, `private`) decides what a client without the PSK may do. After RFC 6455 Upgrade (`GET /`), plaintext starts with one binary `ROHP` + version 1 message, followed by raw Protobuf binary messages (no four-byte prefix). Secure handshake messages and encrypted records each occupy one binary message. Keep the `rohi-control-tcp v1 ...` crypto domain strings and private PSK section ID unchanged. LZ4 is the off-by-default `lz4` feature of `rohi-logging`; the log has no reader for older formats.

Urban ESP WebSocket control defaults to private access on the wildcard address and is enabled unless `--features no-ws` is set; host `std-ws` defaults to protected loopback. Browser Origin is an exact explicit allowlist (`--ws-origin` on host, compile-time `ROHI_WS_ORIGIN` on ESP), not authentication; absent Origin is allowed for CLI. See [Control protocol](docs/build/control-protocol.md#browser-access) for browser deployment and crypto limitations. ESP shares `ControlHub<1>` and its Protobuf buffers with BLE; accepting a WS connection borrows an existing TCP pool entry, never adds TCP static bytes. Wi-Fi down waits without a socket; settings/PSK/IP changes cancel the active session.

The connectivity core is transport-neutral: `rohi-connectivity` stores opaque endpoint URIs (at most 64 bytes) and never depends on a transport crate; `rohi-connectivity-http` (`http://`) and `rohi-connectivity-meshtastic` (`meshtastic+uart://!xxxxxxxx`) implement `PacketTransport` and `EndpointPolicy`, composed statically with `Mux` by the firmware. Every route change is checked with the policy of the build before it is stored, and a stored route a build cannot deliver stays untouched and is repaired by removing it. The `meshtastic` service (`rohi-meshtastic`) owns the one UART session of the radio; the UART port and pins are chosen by the board HAL, never by configuration or by an endpoint, and UART0 is not shared with the log (`esp-println` `jtag-serial`). A status or action name over 24 bytes (an issue name, for example) or an enum over 9 variants fails the firmware build, not the unit tests of a crate: build a `Statuses` registry in a test.

## Logging

Follow the logging conventions of PR #68. Every call has an explicit lowercase `target:` of at most 24 bytes (`wifi`, `ble`,
`config`, `logging`, `sensor.scd4x`); the message is sentence case without a trailing period and does not repeat the
component; diagnostic context follows in parentheses with units (`Update started (id=42 size_b=1572864)`). The message
fits 120 UTF-8 bytes, important information first, one event per record. Levels: `error` operation failed, `warn`
unexpected degradation, `info` lifecycle and state transitions (rare, persisted), `debug` detailed diagnostics, `trace`
low-level and not persisted; no per-packet logging at `info`/`warn`. Never log passwords, tokens, keys, provisioning
secrets or payloads. Rare reports in stack-sensitive code go in `#[cold] #[inline(never)]` helpers. Storage-layer events
of `rohi-logging` keep the module-path target so they stay out of the persistent sink. The persistent queue holds
`QUEUE_DEPTH` records (24 on a chip) and drops the newest on overflow: keep the boot burst small.

## Before you finish

- `RUSTDOCFLAGS="-D warnings" cargo doc --no-deps`, `cargo test`, `cargo clippy --all-targets -- -D warnings` pass.
- Report what you verified and what you could not validate (hardware, chip-only code).
