
## Device identity

`GetInfo` reports the `firmware` name (no version), the `board` and the `build` identifier
`<platform>/<version>+<sha8>.<YYYYMMDD>`, for example `urban-esp32c3/0.8.0+5c582f4a.20261122`; `rohi info` and
`rohi status` show `firmware` and `build`. The firmware generates it in its `build.rs`: `<sha8>` is the Git commit
(`ROHI_BUILD_SHA` overrides it in CI) and the UTC date comes from the build time (`SOURCE_DATE_EPOCH` makes it
reproducible). The same text is the `User-Agent` of the telemetry HTTP requests. `board` stays for compatibility until
the protocol drops it.
# Control protocol

The **control protocol** is the shared contract that lets a generic application operate any firmware. It exists so
that a firmware author describes a device once, in [Config, Status and Action](core-concepts.md), and every client can
use it without a firmware-specific integration.

```text
 Firmware        sections · services · actions
    │            described by schemas the device publishes
 Protocol        request/response messages (protobuf), one schema, bounded sizes
    │
 Transport       moves bytes: BLE (GATT) or WebSocket over IP
    │
 Application     rohi desktop · mobile app (planned) · your client
```

## What it does

- **Makes capabilities discoverable.** Clients ask what sections, services and actions exist and fetch their schemas. Config
  becomes readable and editable settings, Status becomes health and metrics, Action becomes callable operations.
- **Avoids per-firmware clients.** The protocol, the dispatcher and the client know no module by name, so a new
  firmware module needs no client change.
- **Separates concerns.** The firmware owns meaning, the protocol owns the wire format and the transport owns delivery.
  The transport carries opaque bytes, so replacing it does not change the firmware or the clients.

## Current state

| Aspect | State |
|--------|-------|
| Protocol | version 2; **still under development**: keep client and firmware on the same revision |
| Transport | BLE on devices and, on Linux, on the [`std` Altruist Urban](../guides/linux-ble.md) (BlueZ); independently, WebSocket (`ws://HOST:PORT/`) on Urban ESP32-C3/C6 and the [`std` Altruist Urban](../guides/altruist-urban-std.md#control-over-websocket-and-the-rohi-tool). Hardware operation is not verified |
| Security | WebSocket defaults to `private` on ESP and `protected` on the host; a handshake with a 32-byte pre-shared key authenticates and encrypts the application messages, without forward secrecy. **BLE is open** (no pairing, no link encryption), an accepted insecure state; no native TLS, see [Access control](#access-control) |
| Scope | local control only; telemetry uplink is a separate service |

## Buf schema module

The canonical schema is configured for publication at
[`buf.build/akagi-dev/rohi-control-proto`](https://buf.build/akagi-dev/rohi-control-proto), starting with the first
tagged release after the registry setup below. Its Protobuf package `rohi.control.v2` identifies the protocol generation;
the repository release version identifies a specific schema revision. While the protocol is under development, use a
release matching the device firmware, not an unpinned latest version.

For example, after a `v0.8.0` release has been published, a client's `buf.yaml` can include:

```yaml
version: v2
deps:
  - buf.build/akagi-dev/rohi-control-proto:v0.8.0
```

Run `buf dep update` and commit the resulting `buf.lock`. It pins the exact registry commit and digest, even if a label
is moved. Select an actually published release label for the firmware in use. Buf can then resolve imports such as
`rohi/control/v2/control.proto` for the client's own generation workflow; the SDK's Rust build continues to use
`micropb-gen`.

### Publishing and compatibility

Before enabling the workflow, a registry administrator must create the **public** module
`buf.build/akagi-dev/rohi-control-proto` with default label `main`, and add a Buf token with permission to push that
module as the GitHub Actions repository secret `BUF_TOKEN`. Never commit the token. An empty module has no baseline
for breaking checks until the first release is published; a missing or inaccessible module fails the check.

Pull requests and pushes to `master` run `buf lint` and `buf breaking --against-registry` against the latest published
`main` label. The `FILE` policy protects generated source compatibility as well as wire compatibility. The existing
`UNIT_NONE` zero enum value is exempt from the zero-value suffix lint rule to preserve the public API.

Publish a release by pushing an immutable `vMAJOR.MINOR.PATCH` Git tag (for example `v0.8.0`) on the tested release
commit. The tag workflow repeats lint and the registry breaking check, then pushes the schema with both `main` and the
tag as Buf labels. The first release establishes the baseline. Publish releases in order and do not move or reuse tags:
`main` tracks the most recently published release, not every commit on the Git branch. Pre-release tags are not
published by this workflow. Creating a GitHub Release without pushing a matching tag does not publish a schema.

## Access control

Requests have a **privilege**: `Read` (observe and discover), `Mutate` (change configuration, reboot, factory reset,
reconnect) or `Provision` (initialize protected state: the identity, the WebSocket pre-shared key). Every action declares its
privilege in its descriptor, and the schema shows it. `secret_args` marks sensitive arguments; it does not make an action
privileged.

The WebSocket endpoint has an **access mode**, the `ws_access_mode` field of the `control` config section.
The BLE endpoint has none: it is open. There is one public service, `control`, for both.

| Request | WS `open` | WS `protected` | WS `private` | BLE |
|---------|------------|-----------------|---------------|-----|
| Read, no key | allowed | allowed | denied | allowed |
| Mutate, no key | allowed | denied | denied | allowed |
| Provision, no key | allowed | denied | denied | allowed |
| Any request after the handshake with the key | allowed | allowed | allowed | n/a (BLE link: open, **not** encrypted and **not** authenticated) |

The defaults are ESP `private` and host `protected`. The mode is authorization, not link confidentiality: `secure_link` actions (below) are an
additional rule in every mode. A missing key does not change the state of a running endpoint (`ws_state` stays `running`); it only
makes the authenticated rows impossible until a key is generated. An unencrypted BLE link is never reported as `encrypted` or `authenticated`; the policy
decides from the properties the transport reports, never from a configuration flag, so a restricted BLE mode can return
without changing the transports. A refusal is `PermissionDenied` with a stable reason (`no_psk`, `encryption_required`) and
the service never runs.

**Security belongs to the transport.** The common control layer (`rohi-control`) implements no encryption, no signature and no
challenge: it only reads what the transport established, as the encrypted and authenticated flags of the link, and nothing in a
request can change them. An action that carries key material of a transport (`control.ws_generate_psk`) is additionally marked
`secure_link`: on WebSocket it runs only on the authenticated and encrypted connection of the current key and is refused as
`encryption_required` otherwise, so `open` never lets the key travel in plaintext. Open BLE counts as allowed for it in this phase: that is the one place where a secret
reaches an open link, and it is an accepted exception, not a design.

**WebSocket, not raw TCP.** Clients perform an HTTP RFC 6455 Upgrade with `GET /`, then exchange binary messages only.
For plaintext, the first binary message is `ROHP` + version 1; each subsequent message is one raw Protobuf request or response,
with **no four-byte length prefix**. For secure operation, `ClientHello`, `ServerHello` and `ClientFinish` each occupy a
binary message; subsequent binary messages each contain the three-byte record header, ciphertext and 16-byte tag.
There is no fallback to plaintext after a failed handshake. The authoritative framing and security contracts are in
[`rohi-control-ws`](https://docs.rs/rohi-control-ws) and its
[`secure.rs` protocol definition](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ws/src/secure.rs).

The secure channel retains HKDF-SHA256 and XChaCha20-Poly1305. The `rohi-control-tcp v1 ...` crypto domain strings are
**intentionally unchanged** for compatibility: they are not names to rename in a client implementation.

**Limits.** The PSK design has **no forward secrecy**: whoever learns the key later can decrypt a recorded session and
impersonate the device or a client. There is no native TLS, no certificate and no key agreement beyond the PSK. A network attacker can
still drop or delay traffic. BLE is open in this build: anyone in radio range can change the configuration, provision the identity, reset the device and
run `ws_generate_psk`; restricting WebSocket does not secure a device that has BLE control. Telemetry payload encryption is a
separate, packet-level property and is not affected.

**WebSocket key.** The device always generates the key. `control.ws_generate_psk` (Provision, `secure_link`) makes a new random key on
every call, stores it, ends the WebSocket connections of the old one and returns the new key in its result; no client chooses a key
and no action reads the current one. A factory reset removes it and restores the defaults. Without a key a `private` WebSocket
endpoint serves nobody and a `protected` one only reads; a client that asks for the handshake is refused and never falls back to plaintext. The first key is therefore fetched over BLE (open, so in
the clear) or over the connection of an existing key; a device whose key is lost is recovered with `ws_generate_psk` or a factory
reset. The `std` host can also take the key from a file for one run (`--control-psk-file`). See [Access and the WebSocket key](../use/desktop/access.md).

## Browser access

Browser origins require an **explicit exact allowlist**: the default rejects requests carrying an `Origin` header,
while CLI connections without `Origin` are allowed. On the host, repeat `--ws-origin https://app.example` for each
allowed origin; ESP images accept one exact origin through compile-time `ROHI_WS_ORIGIN`.
Origin checks limit browser cross-site access; **Origin is not authentication**, and CORS is not WebSocket Origin protection.

An HTTPS page cannot normally connect to `ws://` because browsers block mixed content. Use a WSS reverse proxy or
trusted WSS endpoint, or an explicitly compatible local HTTP deployment. The device itself does not provide TLS.
The [Console](../use/console.md) is a static browser client of this kind: it supports the plain WebSocket protocol only and has no
secure channel yet, so direct secure browser-to-device control is **not** available and not production-ready.
Browser WebCrypto does **not** supply XChaCha20-Poly1305: a secure browser client needs a compatible audited library
implementing the existing protocol, not a substitute cipher or an invented WebCrypto handshake. Refer to the
[`secure.rs` definition](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-ws/src/secure.rs) for exact
transcripts, derivation labels, nonces and record authentication.

## One control worker

BLE and WebSocket are thin frontends: they frame bytes, own their connections and hand each
request to a slot of a bounded mailbox. One `control_task` owns the one `Controller` and runs Config, Status, Actions and
streams for every transport, one request at a time. A connection has one request in flight; a full mailbox is answered
`Busy`. A long action therefore delays the requests of other connections. Every connection has a session identity that is
unique across transports; closing it releases only its streams and result snapshots.

On Urban ESP images WebSocket control is enabled by default; `--features no-ws` explicitly opts out.
It shares the existing single-slot control hub with BLE rather than allocating another set of Protobuf buffers.
Its accepted socket uses one of the existing two TCP pool entries (1024-byte RX and 1024-byte TX each), not an enlarged
TCP pool. With Wi-Fi disconnected it waits without holding a socket; settings, PSK or IP changes cancel the active session.
Resource measurements belong in [Resource budget](../validation/resource-budget.md); these are not hardware results.



## Where to go next

- Operate a device: [Desktop application](../use/desktop/index.md), [Mobile application](../use/mobile.md) (planned).
- The authoritative definition is the schema [`control.proto`](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/control-proto/proto/rohi/control/v2/control.proto)
  and the rustdoc of `rohi-control-proto`, `rohi-control` and `rohi-control-ble`, see [SDK crates](sdk-crates.md).
- Extend the protocol: [Add a control operation or an action](../guides/add-control-operation.md).
