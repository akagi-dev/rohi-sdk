# Run Altruist Insight on `std`

The Altruist Insight Wall also runs as a normal process on your computer. It is the same `altruist-insight` package
and the same portable services as the ESP32-C6 firmware, built for the **`std` platform** instead of the ESP32-C6
platform. Use it to develop and test the desktop and mobile applications and the telemetry flow without a board, and
to reproduce sensor, network and storage failures on demand. The layout and the options follow
[Run Altruist Urban on std](altruist-urban-std.md); this page lists what differs.

```text
SCD41 / BME680 (simulated) -> sensor runners -> event queue -> measurement store -> sensors, telemetry
FileFlash (config + log)   -> config owner task -> bindings -> Wi-Fi manager, NTP, location, connectivity
WebSocket / BlueZ BLE      -> rohi-control -> Controller -> InsightDevice
```

## Cargo features

| Feature | Purpose |
|---------|---------|
| `insight-wall` | the Insight Wall service composition; on by default and required |
| `std` | the host platform and the binary `altruist-insight`; excludes `esp32c6` |
| `std-ws` | control over WebSocket; implies `std` |
| `std-ble` | control over a BlueZ BLE peripheral (Linux); implies `std` |
| `sensor-simulator` | simulated BME680 and SCD41 sensors and scenarios; implies `std`; without it no sensor is fabricated and the `sensors` service reports them as not detected |
| `lz4` | LZ4 compressed log segments |
| `esp32c6` | the hardware platform (default); **cannot** be combined with `std` |

The hardware defaults must be switched off for the host:

```bash
cargo check -p altruist-insight --no-default-features --features insight-wall,std
cargo run -p altruist-insight --no-default-features --features insight-wall,std,std-ws,sensor-simulator
```

The host build pulls no ESP HAL, bootloader or RTOS crate. Command-line options, the `READY` line, the management
interface, scenarios, the security model and the `rohi --device ws://127.0.0.1:9300/` workflow are those of the Urban
guide; the default device name is `insight-std` and the default storage is `.altruist-insight/device.flash`.

## What is simulated

The simulator drives the **real sensor runner** with a BME680 and an SCD41 driver, so the measurements, the sensor
lifecycle and the errors are those of the device: `fail bme680 read`, `fail scd4x timeout`, `recover scd4x`,
`set co2 1200`, `set temperature 25`. The BME680 reports the world's temperature, humidity and pressure and a fixed
gas resistance. The BME680 measurements are read with the `sensors.bme680_measurements` action.

Wi-Fi, IP, NTP, flash and the control transports are the host backends described in the Urban guide. Losing the
network (`network down`, `wifi fail association`, `ip fail offline`) does not stop sensing, and the sensors need no
restart when it comes back. A telemetry packet needs a synchronized UTC clock and a provisioned identity.

This is software integration testing, not hardware validation: CPU timing, RF, I²C electrical behaviour and memory use
stay hardware concerns, see [Hardware testing](../validation/hardware-testing.md).
