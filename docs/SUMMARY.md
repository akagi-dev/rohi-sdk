# Summary

[Introduction](./README.md)

- [Why ROHI?](intro/why-rohi.md)
- [One App. Any Firmware.](intro/one-app-any-firmware.md)
- [Current capabilities](intro/current-capabilities.md)

# Use a Device

- [Getting started](use/getting-started.md)
- [Install firmware from the browser](use/flasher.md)
- [Console in the browser](use/console.md)
- [Desktop application](use/desktop/index.md)
  - [Discovery & connection](use/desktop/discovery.md)
  - [Configuration](use/desktop/configuration.md)
  - [Status & diagnostics](use/desktop/status.md)
  - [Actions](use/desktop/actions.md)
  - [Access and the WebSocket key](use/desktop/access.md)
  - [Logging](use/desktop/logs.md)
  - [Automation](use/desktop/automation.md)
- [Mobile application](use/mobile.md)

# Build Firmware

- [Quick start](build/quick-start.md)
  - [Installation](getting-started/installation.md)
  - [Workspace layout](getting-started/workspace.md)
  - [First device: Air Quality Terminal](getting-started/first-device.md)
  - [Build and test](getting-started/build-and-test.md)
- [Core concepts](build/core-concepts.md)
  - [Config](build/config.md)
  - [Status](build/status.md)
  - [Action](build/action.md)
    - [Action result formats](build/action-results.md)
- [Control protocol](build/control-protocol.md)
- [Sensors pipeline](build/sensors-pipeline.md)
  - [Write a processor](build/write-a-processor.md)
- [Create & customize](build/create-and-customize.md)
  - [Customize firmware with AI](build/customize-with-ai.md)
  - [Add a sensor](guides/add-sensor.md)
  - [Add a ConfigSection](guides/add-config-section.md)
  - [Add or support a board](guides/add-board.md)
  - [Use IP networking](guides/use-network.md)
  - [Telemetry profiles and delivery routes](guides/telemetry.md)
  - [Meshtastic radio over UART](guides/meshtastic.md)
  - [Add a service](guides/add-service.md)
  - [Add a control operation or an action](guides/add-control-operation.md)
  - [Run Altruist Urban on std](guides/altruist-urban-std.md)
  - [Run Altruist Insight on std](guides/altruist-insight-std.md)
  - [Linux BLE peripheral and mobile testing](guides/linux-ble.md)
- [SDK crates](build/sdk-crates.md)

# Verify & Share

- [Supported devices](support/overview.md)
  - [Support matrix](support/matrix.md)
- [Compatibility](verify/compatibility.md)
- [Validation](verify/validation.md)
  - [Host testing](validation/host-testing.md)
  - [Hardware testing](validation/hardware-testing.md)
  - [Resource budget](validation/resource-budget.md)
  - [Compact firmware report](validation/compact-firmware-report.md)
- [Firmware distribution](verify/distribution.md)

# Contributing

- [Documentation style and policy](contributing/docs-style.md)
- [Rustdoc authoring guide](contributing/rustdoc-for-agents.md)
