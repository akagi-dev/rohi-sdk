# Sensors pipeline

A sensor reading is not published the moment a driver produces it. Between the driver and the rest of the firmware sits a
**measurement pipeline**: validation, compensation or any other processing a sensor needs. This page explains the idea and
what the firmware does today. The contracts (traits, result types, the lifecycle table of the runner) are in the
[`rohi-hal` rustdoc](https://docs.rs/rohi-hal/latest/rohi_hal/pipeline/index.html); how to add your own stage is
[Write a processor](write-a-processor.md).

## Why a pipeline

| Layer | Responsibility | Knows nothing about |
|-------|----------------|---------------------|
| **Driver** | talks to the hardware and returns a raw sample with its acquisition time | processing, networks, serialization |
| **Pipeline** | turns the raw sample into the measurement that is published | the bus, the hardware, the event bus |
| **Runner** | schedules sampling, recovers from failures, publishes the pipeline output | which processors are in the pipeline |
| **Store** | keeps the latest measurement and the health of every sensor | where a value came from |

Keeping the algorithm out of the driver means a driver stays a hardware-only piece of code, and a processor can be tested
on the host with plain values, without a bus or a clock.

## The flow

```text
driver sample -> pipeline (processor, processor, ...) -> Runner -> Reporter -> event bus -> measurement store
```

- **Every sensor has a pipeline.** A sensor that needs no processing uses an `IdentityPipeline`, which passes the value on
  unchanged, so there is one path and no sensor skips it.
- **Composed at compile time.** The processors and their order are fixed in the firmware source. A stage compiles only if
  it accepts what the previous one produces. There is no heap, no runtime assembly and no runtime reconfiguration.
- **Configured at construction.** A processor gets its settings (and any state the firmware restored) when it is
  created; it never loads them itself.
- **One pipeline per sensor, one sample at a time.** Each sensor task owns its own driver and pipeline, so processing is
  sequential and a slow or failing sensor never delays another.
- **Processors are isolated.** A processor keeps its state in RAM and cannot reach storage, the reporter or the event bus.
  It must not block or write to flash.

The acquisition time of a sample is carried through the pipeline unchanged: a published measurement is dated when the
sensor was read, not when it was processed.

## What happens to one measurement

| Outcome | Published | Effect on the sensor |
|---------|-----------|----------------------|
| Output | the processed measurement | the sensor is `Ready`; failures and backoff reset |
| Dropped on purpose (for example a value outside the physical range) | nothing | none; the runner waits for the next poll |
| Processing failed | an error with stage `Processing` | none: no recovery, no backoff; the runner waits for the next poll |
| The driver failed to sample | an error with stage `Acquisition` | the usual recovery and backoff |

The raw sample is **never** published as a fallback when processing produced no output, and a drop or a failure never
stops the runner. The last good measurement stays in the store and ages under the usual freshness policy, so a
persistently dropped sensor eventually shows as stale.

A client sees the difference in the `sensors` [status](status.md): acquisition and processing errors are counted
separately (`acquisition_errors`, `processing_errors`, `last_acquisition_error`, `last_processing_error`), so a bus fault
and a rejected value are not confused.

## Current state

| Firmware / sensor | Pipeline |
|-------------------|----------|
| Altruist Urban: all sensors | identity |
| Altruist Insight: BME680 | identity |
| Altruist Insight: SCD41 | validation, then temperature and humidity compensation |

The SCD40 / SCD41 pipeline rejects non-finite values, drops values outside the physical range and can remove a constant
self-heating offset from the temperature, recomputing the relative humidity for the corrected temperature. The offset is
0 by default: **no offset has been measured on hardware**, so the SCD41 values are not corrected today.

## Not implemented

- **Persistent processor state.** A processor can be given a restored state when it is built, but there is no storage for
  processor state yet; a processor that learns over time would start from scratch after a reboot.
- **Runtime configuration.** Pipelines are not assembled or reconfigured from settings; changing one means changing the
  firmware.
- **Fusion across sensors.** A pipeline sees one sensor's samples only.

## Where to go next

- Add a stage: [Write a processor](write-a-processor.md).
- Add a sensor with its driver: [Add a sensor](../guides/add-sensor.md).
- Contracts and types: the [`rohi-hal` pipeline](https://docs.rs/rohi-hal/latest/rohi_hal/pipeline/index.html) and
  [runtime](https://docs.rs/rohi-hal/latest/rohi_hal/runtime/index.html) rustdoc, and [`rohi-sensors`](https://docs.rs/rohi-sensors)
  for the measurement model and the store.
