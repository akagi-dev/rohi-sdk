# Console in the browser

The **ROHI Console** is a browser workspace for one ROHI device: it shows its health, changes its configuration, runs its
actions, reads its logs and installs its firmware. It is served at `/console/` of this site as static files: nothing is
stored in the firmware and there is no backend. It knows no device module by name; it discovers config sections,
services and actions from the device through the [control protocol](../build/control-protocol.md) and draws them.

> **Status: experimental.** The Console controls a device over **Bluetooth LE only**, and the BLE link of the current
> firmware has **no pairing and no encryption**: anyone in radio range can read and send the same requests. The HTTPS
> page does not protect the radio link. The Console has been run against simulated devices in automated tests and in
> headless Chrome; it has **not been tried against real hardware or a real Bluetooth adapter**.

## What you need

| For | Browser | Device |
|-----|---------|--------|
| Dashboard, Control, Terminal, Logs | Chrome or Edge with Web Bluetooth (desktop or Android), on an HTTPS page | ROHI firmware that advertises the control service |
| Serial Monitor, USB install | desktop Chrome or Edge with Web Serial, on an HTTPS page | a USB cable that carries data; no working firmware needed |

Firefox and Safari have neither API. The Console says what is missing instead of offering controls that cannot work.

## The workspace

| Area | What it is for |
|------|----------------|
| **Dashboard** | Is the device healthy, and what needs attention: identity, firmware build, uptime, the device health as the firmware reports it, every service with its health, the active issues, and when all this was last read. |
| **Control** | Everything the device lets a client do, discovered from its schema: **Configuration**, **Actions** and **Diagnostics** (the detailed status of each service). |
| **Firmware** | The firmware the device runs, the published releases, and the USB installer. See [Install firmware from the browser](flasher.md). |
| **Dock** | At the bottom of every screen, collapsed until you open it (`` Ctrl+` ``): **Terminal**, **Logs** and **Serial**. Drag its top edge or use the arrow keys on it to resize; on a phone it opens as a bottom sheet. |

The bar under the title shows the connected device, the transport with its security (`Unsecured BLE`), the state of the
session (`ready`, `busy`) and the device health. One device is controlled at a time.

### What the Console shows is what the device reported

Values on screen come from the device. After a change the Console reads the state back and shows that, not what you
typed. When the link is lost the last readings stay, marked **STALE** with the time they were read; nothing is
presented as live. A request that was sent and not answered (a timeout, a lost link) is reported as **outcome unknown**:
the device may have carried it out, so the Console never sends it again by itself. Read the status first.

## Connect

1. Open the Console and press **Connect via Bluetooth**. The browser shows the devices that advertise the ROHI control
   service; choose yours. The page never sees the other devices.
2. The Console reads what the device is and what it offers, then shows the Dashboard.

To try it without a board, run the `std` Altruist Urban as a BLE peripheral on Linux, see
[Linux BLE peripheral and mobile testing](../guides/linux-ble.md).

## Control

**Configuration.** Pick a section. Each field shows its type, unit, whether it follows the firmware default or is
overridden, and its current value. Edit a draft, **Validate** it on the device without storing anything, then **Apply**
it: one atomic change of the section, after which the section is read back. A field can be set, set to **none** (an
optional field with no value) or returned to its **default**; fields you did not touch are not sent. A change that needs
a restart says so; the Console never restarts the device by itself. **Reset section** removes every override after an
inline confirmation.

**Actions.** Every action with its access level: *read only*, *changes the device* or *provisions the device*. The form
comes from the schema. Actions that change or provision the device ask for confirmation and state the effect. Results
are shown in their declared format: a confirmation, a record, a table of records, a feed page, or files to download.
Stream downloads are limited to 16 MiB in total; larger results are refused before any file is read.

**Diagnostics.** Per service: health, typed values with units, active issues with severity, code and age.

**Secrets.** A secret field or argument is typed masked, is never shown again, and is not kept in history, storage or
exports. Because the BLE link is not encrypted, the Console shows an `Unsecured BLE` warning next to every operation
that carries a secret; the device, not the Console, decides what a link may do, see
[Access control](../build/control-protocol.md#access-control).

## Terminal

The **Terminal** tab runs the commands of the [`rohi` tool](desktop/index.md) against the same device session as the
screens. The prompt is `rohi $`; type the command without the word `rohi`:

```console
rohi $ info
rohi $ status wireless
rohi $ config wireless wifi_scan_timeout=5000 --dry-run
rohi $ wireless wifi_scan
rohi $ logs -n 20
```

`Tab` completes commands and the names the device listed, `Up`/`Down` walk the history of this page, `Ctrl+L` clears
the output and `Ctrl+C` stops waiting or following. A request that was not sent yet is withdrawn ("Nothing was sent");
one the device already received is not cancelled by stopping.
A change made in the terminal shows up in the screens, and the other way round. It is not a shell: there are no pipes,
files or programs. What needs local files or another transport answers that it is not available in the browser:
`scan`, `--device`, `--psk-file`, `config export`, `config diff`, `config apply`. A secret is never typed in the
command line: use `FIELD=-` and the terminal asks for it without showing it. A line with a secret in it is refused before
anything is sent. Whatever the terminal cannot tell to be harmless (a value of a field it does not know, a mistyped name)
is shown as `(hidden)` and such a line is not kept in the history.

## Logs and Serial

They are two different things with separate buffers and connections:

| Tab | Source | Shows |
|-----|--------|-------|
| **Logs** | the log service of the device, through the control protocol over Bluetooth | structured records: time, level, target, message; filters by level and target, search, export. Lost records and restarts of the device are marked, never hidden. **Clear** empties the view only. |
| **Serial** | a USB serial port (Web Serial) | the raw byte stream: bytes that are not text are shown escaped, and the binary export is exactly what was received. The text view keeps the newest lines and says when older ones left it. Pause, auto-scroll, clear, export. |

The Serial Monitor is **read-only**: it never sends data to the device. Its **Reset** restarts the board with a pulse on
a control line of the port. Bluetooth and USB serial work at the same time, and losing one does not affect the other.
The USB installer and the Serial Monitor never hold the port together: starting an install closes the monitor first.

## Run it locally

```bash
cd web/console
npm ci
npm run dev       # generates the protobuf bindings from crates/control-proto, then starts Vite
npm test          # unit and component tests with simulated devices
```

Open `http://localhost:5173/console/`. In development only, `?fake=urban&connect=1` replaces Bluetooth with a simulated
device. The bindings are generated at build time from `crates/control-proto/proto` with `buf`, so the Console never
keeps its own copy of the schema.
