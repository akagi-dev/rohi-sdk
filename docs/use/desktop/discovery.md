# Discovery & connection

Commands that operate on a device open a Bluetooth LE or WebSocket link. BLE discovery needs no Wi-Fi or cloud;
WebSocket requires a reachable IP endpoint. This page covers device selection and connection troubleshooting.

```bash
rohi scan                  # list nearby ROHI devices
```

## Choose a device

| Situation | What `rohi` does |
|-----------|------------------|
| One device found | uses it |
| Several devices, interactive terminal | shows a numbered list on stderr and asks |
| Several devices, no terminal | fails and lists them; it never picks one for you |
| `-D`, `--device <DEVICE>` | uses the device that matches; fails if none or more than one does |

`--device` (`-D`) accepts the exact platform ID, the exact advertised name, or a unique prefix or suffix of either
(`A12F` for `ALTRUIST-URBAN-A12F`). Setting `ROHI_DEVICE` is the same as passing `--device`.

```bash
rohi -D A12F status
export ROHI_DEVICE=ALTRUIST-URBAN-A12F
```

The value may also be a URI, so the transport is explicit: `ble://ALTRUIST-URBAN-A12F`. Without a scheme the transport
follows from the content: `host:port` is WebSocket, anything else is a Bluetooth name or ID. Prefer the explicit
`ws://HOST:PORT/` form for Urban ESP32-C3/C6 or the [`std` Altruist Urban](../../guides/altruist-urban-std.md).
The client library uses `WsLink`; the old `tcp://` transport is no longer supported.
ESP defaults to private access: provision the key over BLE first, then pass `--psk-file`, see
[Access and the WebSocket key](access.md). Hardware operation remains unverified.

`--scan-timeout <SECONDS>` bounds the search for the device (or the connection to a WebSocket endpoint) and `--timeout <SECONDS>` the wait for each response. A scan
without `--device` keeps looking for a couple of seconds after the first device appears, so a second device can show up.

## Troubleshooting

| Symptom | Check |
|---------|-------|
| `no ROHI device found` | Bluetooth is on, the device is powered and advertising, no other client holds its connection; raise `--scan-timeout` |
| `timed out waiting for the device` | the device is in range; raise `--timeout` |
| `multiple ROHI devices found` | pass `--device` or set `ROHI_DEVICE`; `rohi scan` lists them |
| `the device has no section …` / `NotFound` | the name is not one the device lists: `rohi config`, `rohi status`, `rohi action` |
| a section shows fewer fields than expected | the tool is older than the firmware; rebuild `rohi` from the same revision |
| `the device refused the request: permission denied` | the change needs an encrypted or authenticated link, see [Control plane](https://docs.rs/rohi-control) |
