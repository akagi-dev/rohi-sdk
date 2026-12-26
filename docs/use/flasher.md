# Install firmware from the browser

The **Firmware** area of the [Console](console.md), at `/console/#/firmware` of this site, installs firmware over USB from
a desktop browser, with no tools to install. It does not need working firmware, Wi-Fi or Bluetooth on the device. When a
device is connected over Bluetooth, the area also shows the firmware it reports.

> **Status: development builds only.** The installer installs the unsigned images of the rolling `nightly` pre-release. They
> are not signed and have **not been verified on hardware** through the installer yet. A stable channel and signed images
> are planned ([#88](https://github.com/akagi-dev/rohi-sdk/issues/88), [#29](https://github.com/akagi-dev/rohi-sdk/issues/29)).

## What you need

- A desktop **Chrome** or **Edge** (Web Serial is not available in Firefox, Safari or most mobile browsers), on an HTTPS page.
- An Altruist Urban (ESP32-C3 or ESP32-C6) or Altruist Insight (ESP32-C6) and a USB cable that carries data.

## Install

1. Open the Firmware area and choose the **firmware**. The **chip** is offered for that firmware; pick yours.
2. Wait until the page reports the image as verified, tick the consent box and press **Connect and install**.
3. Select the device in the browser dialog. Keep the cable connected until the page reports completion; the device then restarts.
   If the page says the firmware was written but the device could not be restarted, press its RESET button.

If the firmware cannot be loaded, press **Retry**: the page reads the published release again.

If the device is not listed, hold the BOOT button while plugging it in (or while pressing RESET) to enter download mode,
and close other programs that use the serial port. On Linux your user must be in the `dialout` group.

## Serial log

The **Serial** tab of the dock at the bottom of the page shows what the device prints on its USB serial port. It is the
[Serial Monitor of the Console](console.md#logs-and-serial): read-only, raw, with pause, export and a **Reset** button
that restarts the board through a control line of the port.

- After an install it attaches by itself and restarts the device, so you see the boot log of the new firmware.
- Otherwise press **Open**, choose the port, then **Reset** to restart the device and see its boot log. Opening the port
  releases the DTR and RTS lines so the device keeps running.
- Collapsing the dock keeps the connection and the output. Nothing is uploaded. There is no input: the firmware has no
  serial shell.
- Only one program can use the port. Starting an install closes the monitor by itself and gives the port back
  afterwards.

> Reset and auto-attach are not yet verified on real ESP32-C3/C6 boards.

## What it checks and what it does not

Before it writes, the installer checks that the image matches its release (size and SHA-256), that the image header names the
chip you chose, that the connected chip is that chip, that the device has enough flash, and that Secure Boot, Flash Encryption
and secure download mode are off. It refuses if any check fails or if the security state cannot be read, and it compares the
flash contents with the image after writing.

The SHA-256 digests detect a damaged or mismatched download only. They do **not** prove who built the image.

## Data loss

The image contains the bootloader, the partition table and the application and is written from the start of the flash. It
**replaces the whole layout, including the stored configuration, the device identity and the logs.** There is no option to keep
them yet. Reinstall with data preservation and migration of older layouts are planned and not available.

For developers: the installer is part of the web application in [`web/console`](https://github.com/akagi-dev/rohi-sdk/tree/master/web/console); its README holds the install bundle contract.
