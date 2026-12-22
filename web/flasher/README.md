# ROHI Web Flasher (#88)

Static, official-release-only USB installer for ESP32-C3 / ESP32-C6, deployed under `/flasher/` of the Pages site.
It installs only bundles published in `akagi-dev/rohi-sdk` GitHub Releases: no custom binary, URL, manifest or offset.

## MVP: nightly images

The first shippable version installs the **unsigned development images of the rolling `nightly` release**, built by
`.github/workflows/nightly.yml`. The UI follows the three steps of the Cyberpunks installer: choose firmware, choose chip,
connect and install.

- **Source:** `manifest.json` and the merged `<firmware>-<chip>.bin` images (bootloader, partition table and application, written at offset 0).
- **Hosting:** GitHub release downloads send no CORS headers, so the site build (`site-gh-pages.yml`) stages the assets with `scripts/fetch-nightly.mjs` next to the app under `/flasher/firmware/nightly/` and re-runs after every `Nightly firmware` run. A missing or incomplete release shows "No supported releases available"; a digest mismatch fails the build. Nothing is stored in git.
- **Checks before any write** (`src/mvp/`): manifest shape, file name, size and SHA-256 of the release; image header chip and flash size; device chip equals the image chip; Secure Boot, Flash Encryption, secure download off (unreadable state refuses); device flash at least the image flash size; explicit consent. After the write esptool-js compares the flash MD5.
- **Trust:** the digests only detect damage and mix-ups. They do **not** authenticate the build; the page says so. No user file, URL or offset is accepted. The channel list shows Stable as unavailable until a stable release exists.
- **Serial dock:** a footer that can be collapsed or expanded, with a read-only view of the device log over the USB serial port at 115200 baud (`src/mvp/console.ts`). It releases DTR/RTS after opening, offers a Reset (EN pulse through RTS, boot strap released), and attaches after a successful install and restarts the device to show the boot log. Bounded to the newest 1000 lines, ANSI colours and control characters stripped, nothing uploaded; mutually exclusive with an install. Not verified on real boards.
- **Impact:** a merged image replaces the whole flash layout, including configuration, identity and logs.
- **Local use:** `npm run fetch-nightly` stages the images into `public/firmware/nightly`, then `npm run dev`.

## Status

| Part | State |
|------|-------|
| MVP: nightly discovery, image/device checks, Web Serial flashing, UI | implemented; unit-tested with a fake device; page smoke-tested in headless Chrome; **not tested with real ESP32-C3/C6 hardware** |
| Pages deployment of the app and nightly images | workflow updated; not yet run in Actions |
| Install manifest schema, manifest parser, signature and bundle verification | implemented, unit-tested (`src/core/`); not used by the MVP |
| Partition table parser, layout classification, install/recover planner | implemented, unit-tested (`src/core/`); not used by the MVP |
| Release pipeline producing signed bundles, A/B install and recovery | **not implemented**; blocked on #29 (release key, A/B layout, OTA bootloader) |
| Hardware validation on ESP32-C3 and ESP32-C6 | **not done** |

## Install bundle contract (v1, planned signed path)

Assets of one release, per `<product>-<chip>-` prefix (`altruist-urban-esp32c3-...`):

| Asset | Content |
|-------|---------|
| `install-manifest.json` + `install-manifest.sig` | manifest and its raw 64-byte Ed25519 signature |
| `bootloader.bin`, `partition-table.bin`, `otadata.bin` | boot components named by the manifest |
| `firmware.bin` + `firmware.sig` | OTA image and its #29 signature |

- The manifest is signed over the **exact downloaded bytes**: `Ed25519(release key, "ROHI-INSTALL-MANIFEST-V1" || SHA256(manifest bytes))`. There is no JSON canonicalisation. It is verified before it is parsed.
- The firmware keeps the #29 rule `"ROHI-FIRMWARE-SHA256-V1" || SHA256(firmware.bin)` and is verified with the same key. The two domain prefixes make the signatures non-interchangeable.
- The manifest lists release identity (channel, tag, 40-hex commit), target (product, chip, flash size, layout version), the OTA-rollback bootloader, the full partition layout, every written component (file, size, SHA-256, offset), the firmware signature digest, and the `preserve` / `erase` partition names. Optional `legacy_layouts` name the only legacy tables a later migration may recognise.
- All files of an attempt are pinned to one manifest, hence one commit, not to the mutable `nightly` tag.
- Checks before any write: signature, schema, alignment (apps 64 KiB, data 4 KiB), non-overlap, bounds, chip bootloader / partition table offsets, app at `ota_0`, `otadata` at the `ota` partition, no write into a preserved partition, no `factory` app, file names prefixed by product and chip, asset sizes and digests, firmware signature, chip and flash size of the device.
- Structure: `schema/install-manifest.schema.json`; the full rules: `src/core/manifest.ts`; shared cases: `fixtures/invalid-cases.json` (to be reused by the producer's validator).

## Safety rules enforced by the planner

- Install only on a blank device, recovery only on the exact manifest layout; legacy and unknown layouts are refused (inspect-only).
- Secure Boot, Flash Encryption or a disabled download mode refuse the plan.
- No whole-chip erase; only manifest-named writes and erases.
- Order: app, `otadata`, partition table, then the bootloader last, so a blank device is not bootable until the end.
- Rewriting `otadata`, the partition table or the bootloader needs a separate confirmation.

## Development

```bash
cd web/flasher
npm ci
npm run typecheck && npm test && npm run build
```

The CI job `Web Flasher` runs the same commands.
