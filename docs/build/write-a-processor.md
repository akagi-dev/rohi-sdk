# Write a processor

A processor is one stage of a [sensors pipeline](sensors-pipeline.md): it takes one measurement, and returns a changed
one, drops it on purpose or fails. This page adds a stage to an SCD4x pipeline. The example is compiled and tested on the
host: [`crates/hal/tests/pipeline_example.rs`](https://github.com/akagi-dev/rohi-sdk/blob/master/crates/hal/tests/pipeline_example.rs).

## 1. Write the processor

Pick an input and an output type (here both are the SCD4x observation) and implement `Processor`. Settings go into a
config struct that is passed to the constructor; the processor owns its state.

```rust,ignore
{{#include ../../crates/hal/tests/pipeline_example.rs:processor}}
```

Choose the outcome deliberately:

| Return | When |
|--------|------|
| `Output` | the measurement is good, possibly changed |
| `Dropped` | the value is intentionally not published and nothing is wrong (out of range, not meaningful yet) |
| `Failed` | processing itself went wrong; the error code is shown in the `sensors` status |

Never publish the raw input as a fallback, and never panic: firmware must not panic, so no `unwrap()` or `expect()`.
Refuse a bad configuration in the constructor, where the firmware can log it and degrade, rather than on every measurement.

## 2. Compose the pipeline

`.then()` joins two processors and compiles only if the output type of the first is the input type of the second. The
order of the calls is the order of execution.

```rust,ignore
{{#include ../../crates/hal/tests/pipeline_example.rs:compose}}
```

A pipeline output must convert into a published measurement update; a pipeline whose output cannot is rejected by the
compiler when it is passed to the runner.

## 3. Test it on the host

A processor is plain code: build a pipeline, run values through it and check the outcome.

```rust,ignore
{{#include ../../crates/hal/tests/pipeline_example.rs:test}}
```

Run it with `cargo test -p rohi-hal --test pipeline_example`. See [Host testing](../validation/host-testing.md).

## 4. Wire it into the firmware

The firmware builds the pipeline where it creates the sensor task and hands it to the runner, next to the driver. The
runner does not know what is inside it. In `firmwares/altruist-insight/src/esp.rs` the SCD41 task looks like this:

```text
Runner::new(
    driver,
    scd4x_pipeline(Scd4xPipelineConfig::DEFAULT),   // your pipeline here
    runtime::reporter(SensorKind::Scd4x),
    Delay,
    RunnerConfig::DEFAULT,
)
```

A sensor with no processing passes `IdentityPipeline::new()` instead. The configuration values come from the code that
builds the pipeline (constants today).

## Rules to keep

- A processor does not touch storage, the reporter or the event bus, and does not block or write to flash.
- Keep state small and in RAM, and do not allocate: the pipeline is statically composed.
- Do not tune a processor with a value that was not measured; say so in its rustdoc when a default is a placeholder.
- A change of behaviour belongs in the rustdoc of the processor and, when a sensor, wiring or hardware result changes, in
  the [support matrix](../support/overview.md).

The contracts are in the [`rohi-hal` pipeline rustdoc](https://docs.rs/rohi-hal/latest/rohi_hal/pipeline/index.html).
