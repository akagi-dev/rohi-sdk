# Console in the browser

The **ROHI Console** is a browser frontend for the [control protocol](../build/control-protocol.md). It is served at
`/console/` of this site as static files: nothing is stored in the firmware and there is no backend. It knows no device
module by name; it discovers config sections, services and actions from the device and draws them.

> **Status: experimental.** The Console speaks **plain WebSocket only**. The secure link (the pre-shared key, see
> [Access and the WebSocket key](desktop/access.md)) is **not implemented in the Console**, so direct secure browser
> control is not available and the Console is not a production tool. Traffic is not encrypted. Its protocol client has been run against the
> `std` Altruist Urban over WebSocket; the user interface has not been tried in a browser, and nothing has been tried on hardware.

## What it does

| Tab | Function |
|-----|----------|
| Config | Pick a section; read effective values; **Save** a field, return it to its firmware **Default**, set an optional field to **None**, or reset the section. The value is read back from the device after every change. Secret fields are write-only. |
| Status | Device health and uptime, every service with its health, and per service the status fields and active issues. |
| Actions | Every action with its access level. Arguments come from the schema; actions that change the device or provision it ask for confirmation. Empty, inline, records and feed results are shown; a binary stream result is released on the device but not downloaded yet. |

The device decides what is allowed: a refused request is reported with its reason. Writes and actions that change the
device need a WebSocket endpoint in the `open` access mode; a `protected` endpoint allows reads only, and a `private` one
serves nothing without the key. See [Access control](../build/control-protocol.md#access-control).

## Connect

1. Run a device with WebSocket control. The `std` Altruist Urban is the easiest:
   `altruist-urban --control-open --ws-origin https://rohi.akagi.dev` (open is plaintext, loopback only; see
   [Run Altruist Urban on std](../guides/altruist-urban-std.md)).
2. Open the Console, type the address (`ws://127.0.0.1:9300/` by default) and press **Connect**.

A browser sends an `Origin` header, and a device accepts only exact origins that are allowed explicitly: `--ws-origin`
on the host, the compile-time `ROHI_WS_ORIGIN` on ESP. This limits cross-site use and is not authentication.

## Browser limits

- A page served over HTTPS cannot open `ws://` connections to other machines (mixed content), so the Console refuses such
  an address and says why. Browsers that treat loopback as a secure context (Chromium-based browsers and Firefox do)
  allow `ws://127.0.0.1` and `ws://localhost`.
- To reach a device on the network use a `wss://` endpoint: a TLS reverse proxy you operate in front of the device,
  which then terminates TLS (the device has no TLS). Alternatively run the Console from a local copy served over `http://`.
- The secure PSK channel needs XChaCha20-Poly1305 and HKDF with the existing labels; WebCrypto does not offer the cipher.
  A browser client must use an audited implementation of the same protocol, which the Console does not include yet.

## Run it locally

```bash
cd web/console
npm ci
npm run dev       # generates the protobuf bindings from crates/control-proto, then starts Vite
npm test          # unit tests with a fake device
```

The bindings are generated at build time from `crates/control-proto/proto` with `buf`, so the Console never keeps its
own copy of the schema.
