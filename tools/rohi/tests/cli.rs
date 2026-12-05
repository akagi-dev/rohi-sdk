///////////////////////////////////////////////////////////////////////////////
//
//  Copyright 2025-2026 Akagi Engineering <admin@akagi.dev>
//
//  Licensed under the Apache License, Version 2.0 (the "License");
//  you may not use this file except in compliance with the License.
//  You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
//  Unless required by applicable law or agreed to in writing, software
//  distributed under the License is distributed on an "AS IS" BASIS,
//  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
//  See the License for the specific language governing permissions and
//  limitations under the License.
//
///////////////////////////////////////////////////////////////////////////////
//! The `rohi` command line without Bluetooth: parsing, help, output contract,
//! the generic `status`, `config` and `action` commands, run through
//! `rohi::cli::execute` against the in-memory device.

mod common;

use std::cell::RefCell;
use std::io::{self, Write};
use std::rc::Rc;

use clap::CommandFactory;
use common::ConnectivityConfig;
use common::*;
use rohi::cli::{Cli, CliError, Ctx, Io, PartialApply, execute};
use rohi::{Device, Error};
use rohi_config::Override;
use rohi_control::{ControlAccess, ControlHub, Controller, OpenPolicy};
use rohi_control_ble::ControlBle;
use rohi_net::WifiPassword;
use serde_json::{Value, json};

const DEV_PHRASE: &str = "bottom drive obey lake curtain smoke basket hold race lonely fit walk";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct Buf(Rc<RefCell<Vec<u8>>>);

impl Buf {
    fn text(&self) -> String {
        String::from_utf8(self.0.borrow().clone()).unwrap()
    }
}

impl Write for Buf {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.0.borrow_mut().extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// How the terminal behaves in a test.
#[derive(Default)]
struct Terminal<'a> {
    interactive: bool,
    screen: bool,
    size: Option<(usize, usize)>,
    input: &'a [&'a str],
}

struct Outcome {
    result: Result<(), CliError>,
    stdout: String,
    stderr: String,
}

impl Outcome {
    fn ok(&self) -> &Self {
        if let Err(error) = &self.result {
            panic!("the command failed: {error}\nstderr: {}", self.stderr);
        }
        self
    }

    fn json(&self) -> Value {
        serde_json::from_str(&self.stdout)
            .unwrap_or_else(|error| panic!("stdout is not JSON ({error}): {:?}", self.stdout))
    }

    fn error(&self) -> &CliError {
        self.result.as_ref().expect_err("the command succeeded")
    }

    fn device_error(&self) -> &Error {
        match self.error() {
            CliError::Device(error) => error,
            other => panic!("not a device error: {other:?}"),
        }
    }

    fn message(&self) -> String {
        self.error().diagnostic().to_string()
    }
}

fn parse(args: &[&str]) -> Result<Cli, clap::Error> {
    Cli::parse_args(std::iter::once("rohi").chain(args.iter().copied()))
}

async fn run_with(bench: &Bench, args: &[&str], terminal: Terminal<'_>) -> Outcome {
    run_watching(bench, args, terminal, None).await
}

async fn run_watching(
    bench: &Bench,
    args: &[&str],
    terminal: Terminal<'_>,
    watch_limit: Option<usize>,
) -> Outcome {
    let cli = parse(args).unwrap();
    let (stdout, stderr) = (Buf::default(), Buf::default());
    let io = Io::scripted(
        stdout.clone(),
        stderr.clone(),
        terminal.interactive,
        terminal.input,
    )
    .with_screen(terminal.screen);
    let io = match terminal.size {
        Some((columns, rows)) => io.with_size(columns, rows),
        None => io,
    };
    let mut ctx = Ctx::new(io, cli.output);
    ctx.color(cli.color);
    ctx.uri = Some("ble://BENCH-1234".into());
    ctx.watch_limit = watch_limit;

    let (client, device) = link(244);
    let access = ControlAccess::new(|_| false);
    let hub = ControlHub::<2>::with_access(&access);
    let controller = Controller::new(backend(bench), OpenPolicy);
    let mut server = ControlBle::new(device, &hub);
    let command = cli.command;
    let result = tokio::select! {
        () = async { server.run().await } => unreachable!(),
        never = hub.serve(&controller) => never,
        result = async {
            let mut device = Device::new(client);
            execute(&mut device, command, &mut ctx).await
        } => result,
    };
    Outcome {
        result,
        stdout: stdout.text(),
        stderr: stderr.text(),
    }
}

async fn run(bench: &Bench, args: &[&str]) -> Outcome {
    run_with(bench, args, Terminal::default()).await
}

/// The `--help` page of a command: clap's, or for `config` and `action` the
/// static one printed before any device is contacted.
fn help(args: &[&str]) -> String {
    let argv = std::iter::once("rohi")
        .chain(args.iter().copied())
        .chain(["--help"]);
    match Cli::parse_args(argv) {
        Err(error) => error.to_string(),
        Ok(cli) => rohi::cli::static_help(&cli.command)
            .unwrap_or_else(|| panic!("`{args:?} --help` is not a static page")),
    }
}

fn golden(name: &str, actual: &str) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/golden")
        .join(name);
    if std::env::var_os("UPDATE_GOLDEN").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, actual).unwrap();
        return;
    }
    let expected = std::fs::read_to_string(&path)
        .unwrap_or_else(|_| panic!("missing {name}; run with UPDATE_GOLDEN=1 to create it"));
    assert_eq!(
        actual, expected,
        "{name} changed; review the diff and run with UPDATE_GOLDEN=1 to accept it"
    );
}

fn temp_file(name: &str, content: &str) -> std::path::PathBuf {
    let dir =
        std::path::PathBuf::from("target").join(format!("rohi-cli-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, content).unwrap();
    path
}

fn path(path: &std::path::Path) -> &str {
    path.to_str().unwrap()
}

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

#[test]
fn help_texts_are_snapshots() {
    let pages: &[&[&str]] = &[
        &[],
        &["scan"],
        &["info"],
        &["status"],
        &["config"],
        &["config", "reset"][..],
        &["config", "export"],
        &["config", "diff"],
        &["config", "apply"],
        &["action"],
        &["logs"],
        &["logs", "download"],
        &["logs", "clear"],
    ];
    for page in pages {
        let name = format!("help-{}.txt", page.join("-")).replace("help-.txt", "help.txt");
        golden(&name, &help(page));
    }
}

#[test]
fn help_groups_options_and_hides_transport_tuning() {
    let top = help(&[]);
    for heading in ["Target:", "Output:", "Connection:"] {
        assert!(top.contains(heading), "{heading}\n{top}");
    }
    assert!(top.contains("-D, --device <DEVICE>"));
    assert!(top.contains("ROHI_DEVICE"));
    assert!(top.contains("--output <FORMAT>"));
    assert!(top.contains("--scan-timeout <SECONDS>"));
    assert!(!top.contains("--payload"));
    assert!(!top.contains("Examples:"));
}

fn examples(command: &clap::Command, found: &mut Vec<String>) {
    let text = command
        .get_after_help()
        .map(ToString::to_string)
        .unwrap_or_default();
    for line in text.lines().map(str::trim) {
        if line.starts_with("rohi ") {
            found.push(line.split(" > ").next().unwrap().to_owned());
        }
    }
    for subcommand in command.get_subcommands() {
        examples(subcommand, found);
    }
}

#[test]
fn every_example_in_the_help_parses() {
    let mut found = Vec::new();
    examples(&Cli::command(), &mut found);
    assert!(found.len() > 25, "{found:#?}");
    for example in found {
        let argv: Vec<_> = example.split_whitespace().collect();
        if let Err(error) = Cli::parse_args(argv) {
            panic!("`{example}` does not parse: {error}");
        }
    }
}

#[test]
fn the_command_tree_has_no_module_specific_commands() {
    // No compile-time list of sections, services or modules: only the
    // generic verbs.
    let names: Vec<_> = Cli::command()
        .get_subcommands()
        .map(|command| command.get_name().to_owned())
        .collect();
    assert_eq!(
        names,
        ["scan", "info", "status", "config", "action", "logs"]
    );
    // Any other word is a service of the device, resolved when connected.
    for service in ["wireless", "connectivity", "backup", "sensors", "time"] {
        let cli = parse(&[service]).unwrap();
        assert!(
            matches!(&cli.command, rohi::cli::Command::External(words) if words == &[service]),
            "{service}"
        );
    }
    for gone in ["reboot", "factory-reset"] {
        // Removed commands: a service of that name, if the device has one.
        assert!(matches!(
            parse(&[gone]).unwrap().command,
            rohi::cli::Command::External(_)
        ));
    }
    assert!(parse(&["-o", "json", "status"]).is_ok());
    assert!(parse(&["-o", "yaml", "status"]).is_err());
}

#[test]
fn usage_errors_have_exit_code_2() {
    for args in [
        &["config", "reset"][..],
        &["config", "diff"],
        &["config", "wireless", "--bogus"],
        &["action", "wireless", "wifi_scan", "--bogus"],
        &["status", "--interval", "5"],
    ] {
        assert_eq!(parse(args).err().unwrap().exit_code(), 2, "{args:?}");
    }
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "current_thread")]
async fn status_is_one_compact_summary_of_all_services() {
    let bench = Bench::new();
    let outcome = run(&bench, &["status"]).await;
    outcome.ok();
    assert_eq!(
        outcome.stdout,
        "\
Firmware:  fake
Build:     bench-esp32c3/1.0.0+00000000.20260101
Uptime:    1m 30s
Health:    ok

SERVICE   HEALTH
radio     ok
identity  -
location  -
"
    );
    assert!(outcome.stderr.is_empty());
}

#[tokio::test(flavor = "current_thread")]
async fn info_shows_the_firmware_name_and_the_build() {
    let bench = Bench::new();
    let outcome = run(&bench, &["info"]).await;
    assert_eq!(
        outcome.ok().stdout,
        "Firmware:  fake\nBuild:     bench-esp32c3/1.0.0+00000000.20260101\n"
    );

    let json = run(&bench, &["-o", "json", "info"]).await.ok().json();
    assert_eq!(json["device"]["firmware"], "fake");
    assert_eq!(
        json["device"]["build"],
        "bench-esp32c3/1.0.0+00000000.20260101"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn a_service_in_detail_shows_values_units_and_issues() {
    let bench = Bench::new();
    bench.radio.degraded.set(true);
    let outcome = run(&bench, &["status", "radio"]).await;
    outcome.ok();
    assert!(
        outcome
            .stdout
            .starts_with("Service:  radio\nHealth:   degraded\n"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.contains("ssid  office"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.contains("rssi  -61 dBm"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.contains("WARNING  link_lost"),
        "{}",
        outcome.stdout
    );

    let outcome = run(&bench, &["status", "missing"]).await;
    assert!(matches!(
        outcome.device_error(),
        Error::Device(rohi::model::ErrorCode::NotFound)
    ));
}

#[tokio::test(flavor = "current_thread")]
async fn status_json_is_keyed_by_names_and_carries_no_protocol_types() {
    let bench = Bench::new();
    let all = run(&bench, &["-o", "json", "status"]).await;
    let json = all.ok().json();
    assert_eq!(json["schema_version"], 1);
    assert_eq!(json["device"]["firmware"], "fake");
    assert_eq!(
        json["device"]["build"],
        "bench-esp32c3/1.0.0+00000000.20260101"
    );
    assert_eq!(json["health"], "ok");
    assert_eq!(json["services"][0]["service"], "radio");
    assert_eq!(json["services"][0]["health"], "ok");
    assert!(json["services"][0].get("state").is_none());

    let one = run(&bench, &["-o", "json", "status", "radio"]).await;
    let json = one.ok().json();
    assert_eq!(json["service"]["service"], "radio");
    assert_eq!(json["values"]["ssid"], "office");
    assert_eq!(json["values"]["rssi"], -61);
    assert_eq!(json["units"]["rssi"], "dBm");
    assert_eq!(json["issues"], json!([]));
}

#[tokio::test(flavor = "current_thread")]
async fn status_shows_the_sensor_id_once_an_identity_is_provisioned() {
    use sp_core::crypto::Ss58Codec;

    let bench = Bench::new();
    let outcome = run(&bench, &["status"]).await;
    assert!(
        !outcome.ok().stdout.contains("SensorId"),
        "{}",
        outcome.stdout
    );

    let derived = rohi::derive_identity(DEV_PHRASE, 7).unwrap();
    let expected = sp_core::ed25519::Public::from_raw(derived.public_key().to_bytes())
        .to_ss58check_with_version(
            sp_core::crypto::Ss58AddressFormatRegistry::RobonomicsAccount.into(),
        );
    let secret = hex(derived.secret().expose_secret());
    let terminal = Terminal {
        interactive: false,
        input: &[&secret],
        ..Default::default()
    };
    run_with(
        &bench,
        &["action", "identity", "provision", "secret=-"],
        terminal,
    )
    .await
    .ok();

    let outcome = run(&bench, &["status"]).await;
    let lines: Vec<&str> = outcome.ok().stdout.lines().collect();
    assert_eq!(lines[0], format!("SensorId:  {expected}"));
    assert_eq!(lines[1], "Firmware:  fake");
    assert_eq!(lines[2], "Build:     bench-esp32c3/1.0.0+00000000.20260101");
    assert_eq!(lines[3], "Uptime:    1m 30s");

    let json = run(&bench, &["-o", "json", "status"]).await.ok().json();
    assert_eq!(json["sensor_id"], expected);
}

#[tokio::test(flavor = "current_thread")]
async fn a_watch_prints_again_only_when_the_status_changed() {
    let bench = Bench::new();
    // Unchanged status: the first document is printed, the rest is silent
    // until something changes. The limit stops the loop after the change.
    let toggler = async {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        bench.radio.degraded.set(true);
    };
    let (outcome, ()) = tokio::join!(
        run_watching(
            &bench,
            &["status", "--watch", "--interval", "0"],
            Terminal::default(),
            Some(2),
        ),
        toggler
    );
    outcome.ok();
    let documents = outcome.stdout.matches("Firmware:").count();
    assert_eq!(documents, 2, "{}", outcome.stdout);
    assert!(outcome.stdout.contains("degraded"), "{}", outcome.stdout);
}

#[tokio::test(flavor = "current_thread")]
async fn color_is_applied_only_when_asked_for_and_never_to_json() {
    let bench = Bench::new();
    let plain = run(&bench, &["status"]).await;
    assert!(!plain.ok().stdout.contains('\x1b'), "{:?}", plain.stdout);

    let never = run(&bench, &["--color", "never", "status"]).await;
    assert_eq!(never.ok().stdout, plain.stdout);

    let colored = run(&bench, &["--color", "always", "status"]).await;
    let text = &colored.ok().stdout;
    // Health words take their color; padding stays outside of the escapes so
    // the columns line up.
    assert!(text.contains("radio     \x1b[32mok\x1b[0m\n"), "{text:?}");
    assert!(text.contains("\x1b[1mSERVICE\x1b[0m   "), "{text:?}");
    let stripped: String = text
        .split('\x1b')
        .enumerate()
        .map(|(index, part)| match (index, part.find('m')) {
            (0, _) => part,
            (_, Some(end)) => &part[end + 1..],
            _ => part,
        })
        .collect();
    assert_eq!(stripped, plain.stdout);

    let json = run(&bench, &["--color", "always", "-o", "json", "status"]).await;
    assert!(!json.ok().stdout.contains('\x1b'), "{:?}", json.stdout);
}

#[tokio::test(flavor = "current_thread")]
async fn a_watch_on_a_terminal_redraws_in_place() {
    let bench = Bench::new();
    let outcome = run_watching(
        &bench,
        &["status", "--watch", "--interval", "0"],
        Terminal {
            screen: true,
            ..Terminal::default()
        },
        Some(3),
    )
    .await;
    outcome.ok();
    // Every refresh homes the cursor, even when nothing changed.
    assert_eq!(outcome.stdout.matches("\x1b[H").count(), 3);
    assert_eq!(outcome.stdout.matches("Firmware:").count(), 3);
    assert!(outcome.stdout.ends_with("\x1b[J"), "{:?}", outcome.stdout);
}

#[tokio::test(flavor = "current_thread")]
async fn a_watch_redraws_in_place_only_while_it_fits_the_terminal() {
    let bench = Bench::new();
    let bench = &bench;
    let watch = |size, limit| async move {
        run_watching(
            bench,
            &["status", "--watch", "--interval", "0"],
            Terminal {
                screen: true,
                size,
                ..Terminal::default()
            },
            Some(limit),
        )
        .await
    };

    // Plenty of room: the last line has no newline, so a full screen would
    // not scroll either.
    let outcome = watch(Some((200, 100)), 2).await;
    outcome.ok();
    assert_eq!(outcome.stdout.matches("\x1b[H").count(), 2);
    assert!(
        !outcome.stdout.contains("\x1b[K\n\x1b[J"),
        "{:?}",
        outcome.stdout
    );

    // Too few rows: ordinary output.
    let outcome = watch(Some((200, 2)), 1).await;
    assert!(!outcome.stdout.contains("\x1b[H"), "{:?}", outcome.stdout);
    assert!(outcome.stdout.contains("Firmware:"), "{:?}", outcome.stdout);

    // Wrapping makes lines take more than one row.
    let outcome = watch(Some((4, 20)), 1).await;
    assert!(!outcome.stdout.contains("\x1b[H"), "{:?}", outcome.stdout);
}

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "current_thread")]
async fn sections_are_listed_and_described_from_the_device() {
    let bench = Bench::new();
    let outcome = run(&bench, &["config"]).await;
    outcome.ok();
    assert_eq!(
        outcome.stdout,
        "SECTION       VERSION\nwireless      1\nconnectivity  1\ngadget        3\nlocation      1\n"
    );
    let outcome = run(&bench, &["-o", "json", "config"]).await;
    assert_eq!(outcome.ok().json()["sections"][2]["name"], "gadget");

    // The help of a section is generated from the schema of the device.
    let outcome = run(&bench, &["config", "gadget", "--help"]).await;
    assert_eq!(
        outcome.ok().stdout,
        "\
Usage:
  rohi config gadget [FIELD=VALUE...]

Fields:
  label   string
  level   u64 %
  mode    enum (fast|slow), nullable
  serial  string, read-only

Special values:
  FIELD=none  set a nullable field to no value, whatever the default is
  FIELD=null  clear the override and use the field default

Without FIELD=VALUE the effective configuration is shown: the defaults of the
firmware with your overrides applied. `rohi config reset gadget` removes
all overrides.
"
    );

    // Secrets get their own line in the help.
    let outcome = run(&bench, &["config", "wireless", "-h"]).await;
    let help = outcome.ok().stdout.clone();
    assert!(help.contains("password"), "{help}");
    assert!(help.contains("string, secret, nullable"), "{help}");
    assert!(help.contains("SECRET=-"), "{help}");
    assert!(help.contains("scan_timeout"), "{help}");

    // JSON gets the schema.
    let outcome = run(&bench, &["-o", "json", "config", "gadget", "--help"]).await;
    let json = outcome.ok().json();
    assert_eq!(json["fields"][1]["field"]["name"], "level");

    // The dynamic help needs the device: an unknown section is an error.
    let outcome = run(&bench, &["config", "missing", "--help"]).await;
    assert!(matches!(
        outcome.device_error(),
        Error::Device(rohi::model::ErrorCode::NotFound)
    ));
    let outcome = run(&bench, &["config", "missing"]).await;
    assert!(matches!(
        outcome.device_error(),
        Error::Device(rohi::model::ErrorCode::NotFound)
    ));
}

#[tokio::test(flavor = "current_thread")]
async fn the_static_help_of_config_and_action_needs_no_device() {
    let bench = Bench::new();
    for command in ["config", "action"] {
        let outcome = run(&bench, &[command, "--help"]).await;
        let text = outcome.ok().stdout.clone();
        assert!(text.contains(&format!("rohi {command}")), "{text}");
        assert!(text.contains("Examples:"), "{text}");
    }
    assert_eq!(bench.writes(), 0);
}

#[tokio::test(flavor = "current_thread")]
async fn setting_fields_shows_the_effective_configuration_the_device_reports() {
    let bench = Bench::new();
    let outcome = run(
        &bench,
        &["config", "gadget", "label=lamp", "level=70", "mode=slow"],
    )
    .await;
    outcome.ok();
    assert_eq!(
        outcome.stdout,
        "label   lamp\nlevel   70 %\nmode    slow\nserial  SN-1\n\nA restart is required for the change to take effect\n"
    );
    assert_eq!(
        bench.gadget.effective::<Gadget>(),
        Gadget {
            label: "lamp".into(),
            level: 70,
            mode: Some(1),
            serial: "SN-1".into(),
        }
    );

    let outcome = run(&bench, &["config", "gadget"]).await;
    assert_eq!(
        outcome.ok().stdout,
        "label   lamp\nlevel   70 %\nmode    slow\nserial  SN-1\n"
    );
    let outcome = run(&bench, &["-o", "json", "config", "gadget"]).await;
    let json = outcome.ok().json();
    assert_eq!(json["values"]["level"], 70);
    assert_eq!(json["values"]["mode"], "slow");
    assert_eq!(json["overridden"], json!(["label", "level", "mode"]));
    assert_eq!(json["section"]["name"], "gadget");
    assert!(json.get("configured").is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn a_field_that_is_not_overridden_shows_its_default_and_null_restores_it() {
    let bench = Bench::new();
    // Nothing is overridden: the effective configuration is the defaults, a
    // field whose default is none is `<unset>`.
    let outcome = run(&bench, &["config", "gadget"]).await;
    assert_eq!(
        outcome.ok().stdout,
        "label   \nlevel   50 %\nmode    <unset>\nserial  SN-1\n"
    );
    let outcome = run(&bench, &["-o", "json", "config", "gadget"]).await;
    let json = outcome.ok().json();
    assert_eq!(json["values"]["mode"], Value::Null);
    assert_eq!(json["overridden"], json!([]));
    assert!(bench.gadget.value.borrow().is_none());

    run(
        &bench,
        &["config", "gadget", "label=lamp", "level=70", "mode=slow"],
    )
    .await
    .ok();

    // `null` removes the override: the field follows the default again.
    let outcome = run(&bench, &["config", "gadget", "level=null"]).await;
    assert_eq!(
        outcome.ok().stdout,
        "label   lamp\nlevel   50 %\nmode    slow\nserial  SN-1\n\nA restart is required for the change to take effect\n"
    );
    let stored = bench.gadget.value.borrow().clone().unwrap();
    assert_eq!(stored.level, Override::Default);
    assert_eq!(stored.mode, Override::Value(Some(1)));

    // For a field whose default is none it is the same: no value.
    let outcome = run(&bench, &["config", "gadget", "mode=null"]).await;
    assert!(
        outcome.ok().stdout.contains("mode    <unset>\n"),
        "{}",
        outcome.stdout
    );
    assert_eq!(
        bench.gadget.value.borrow().clone().unwrap().mode,
        Override::Default
    );

    // A required field can be cleared too; the section is then not valid, but
    // it has no override left except the label.
    let outcome = run(&bench, &["config", "gadget", "label=null"]).await;
    assert!(
        outcome.ok().stdout.contains("label   \n"),
        "{}",
        outcome.stdout
    );
    assert!(bench.gadget.value.borrow().is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn setting_and_clearing_fields_can_be_combined_in_one_patch() {
    let bench = Bench::new();
    run(
        &bench,
        &["config", "gadget", "label=lamp", "level=70", "mode=slow"],
    )
    .await
    .ok();
    let outcome = run(&bench, &["config", "gadget", "level=null", "mode=fast"]).await;
    outcome.ok();
    let stored = bench.gadget.value.borrow().clone().unwrap();
    assert_eq!(stored.label, Override::Value("lamp".into()));
    assert_eq!(stored.level, Override::Default);
    assert_eq!(stored.mode, Override::Value(Some(0)));
}

#[tokio::test(flavor = "current_thread")]
async fn bad_input_is_refused_before_anything_is_stored() {
    let bench = Bench::new();
    let cases: &[(&[&str], &str)] = &[
        (
            &["config", "gadget", "level=lots"],
            "level: expected a non-negative integer, got `lots`",
        ),
        (
            &["config", "gadget", "mode=medium"],
            "mode: expected one of fast, slow, got `medium`",
        ),
        (
            &["config", "gadget", "colour=red"],
            "gadget has no field `colour`; its fields are: label, level, mode, serial",
        ),
        (
            &["config", "gadget", "serial=X"],
            "gadget.serial is read-only",
        ),
        (
            &["config", "gadget", "serial=null"],
            "gadget.serial is read-only",
        ),
        (&["config", "gadget", "label"], "`label` is not NAME=VALUE"),
        (
            &["config", "gadget", "label=a", "label=b"],
            "label is given twice",
        ),
        (
            &["config", "gadget", "--dry-run"],
            "--dry-run needs FIELD=VALUE",
        ),
        (&["config", "--dry-run"], "name the section"),
    ];
    for (args, message) in cases {
        let outcome = run(&bench, args).await;
        assert!(
            matches!(outcome.error(), CliError::Usage(_)),
            "{args:?}: {}",
            outcome.message()
        );
        assert!(
            outcome.message().contains(message),
            "{args:?}: {}",
            outcome.message()
        );
    }
    // The device refuses what the schema cannot express: nothing is stored.
    let outcome = run(&bench, &["config", "gadget", "level=500"]).await;
    assert!(matches!(
        outcome.device_error(),
        Error::Device(rohi::model::ErrorCode::InvalidArgument)
    ));
    let outcome = run(&bench, &["config", "gadget", "mode=fast"]).await;
    assert!(
        matches!(outcome.error(), CliError::Device(_)),
        "a label is needed"
    );
    assert_eq!(bench.writes(), 0);
}

#[tokio::test(flavor = "current_thread")]
async fn dry_run_validates_without_storing() {
    let bench = Bench::new();
    let outcome = run(&bench, &["config", "gadget", "label=lamp", "--dry-run"]).await;
    assert_eq!(
        outcome.ok().stdout,
        "`gadget` is valid; nothing was changed\n"
    );
    assert_eq!(bench.writes(), 0);
    let outcome = run(&bench, &["config", "gadget", "mode=fast", "--dry-run"]).await;
    assert!(matches!(outcome.error(), CliError::Device(_)));
}

#[tokio::test(flavor = "current_thread")]
async fn secrets_never_travel_on_the_command_line_or_come_back() {
    let bench = Bench::new();
    let outcome = run(
        &bench,
        &[
            "config",
            "wireless",
            "wifi_ssid=office",
            "wifi_password=hunter2hunter2",
        ],
    )
    .await;
    assert!(matches!(outcome.error(), CliError::Usage(_)));
    assert!(
        outcome.message().contains("wifi_password=-"),
        "{}",
        outcome.message()
    );
    assert!(!outcome.message().contains("hunter2"));
    assert_eq!(bench.writes(), 0);

    // From stdin.
    let terminal = Terminal {
        input: &["hunter2hunter2"],
        ..Default::default()
    };
    let outcome = run_with(
        &bench,
        &["config", "wireless", "wifi_ssid=office", "wifi_password=-"],
        terminal,
    )
    .await;
    outcome.ok();
    assert!(!outcome.stdout.contains("hunter2") && !outcome.stderr.contains("hunter2"));
    assert!(
        outcome
            .stdout
            .contains("wifi_password         <redacted>\n"),
        "{}",
        outcome.stdout
    );

    // On a terminal the user is asked without echo.
    let terminal = Terminal {
        interactive: true,
        input: &["hunter2hunter3"],
        ..Default::default()
    };
    let outcome = run_with(&bench, &["config", "wireless", "wifi_password=-"], terminal).await;
    outcome.ok();
    assert_eq!(outcome.stderr, "wifi_password: \n");
    let stored = bench.wireless.value.borrow().clone().unwrap();
    assert_eq!(
        stored.wifi_password,
        Override::Value(Some(WifiPassword::from_bytes(b"hunter2hunter3").unwrap()))
    );

    // Reading shows the secret as redacted, in text and in JSON.
    let outcome = run(&bench, &["config", "wireless"]).await;
    assert_eq!(
        outcome.ok().stdout,
        "wifi_ssid             office\nwifi_password         <redacted>\n\
wifi_scan_timeout     20000 ms\n\
wifi_connect_timeout  30000 ms\n\
wifi_backoff_initial  1000 ms\n\
wifi_backoff_max      60000 ms\n\
wifi_link_refresh     10000 ms\n\
ip_mode               dhcp\n\
ip_address            <unset>\n\
ip_prefix_len         <unset>\n\
ip_gateway            <unset>\n\
ip_dns                <unset>\n\
ip_hostname           <unset>\n\
ip_dhcp_timeout       20000 ms\n\
ble_name              <unset>\n"
    );
    let outcome = run(&bench, &["-o", "json", "config", "wireless"]).await;
    let json = outcome.ok().json();
    assert_eq!(json["values"]["wifi_password"], json!({ "secret": true }));
    assert!(!outcome.stdout.contains("hunter2"));

    // Empty stdin is an error, never an empty secret.
    let outcome = run(&bench, &["config", "wireless", "wifi_password=-"]).await;
    assert!(matches!(outcome.error(), CliError::PasswordRequired { .. }));

    // An empty line is a value for the device to judge, not a missing one.
    let terminal = Terminal {
        input: &[""],
        ..Default::default()
    };
    let outcome = run_with(&bench, &["config", "wireless", "wifi_password=-"], terminal).await;
    assert!(
        !matches!(outcome.result, Err(CliError::PasswordRequired { .. })),
        "{}",
        outcome.stderr
    );

    // `null` is not a secret: it removes the override, no input is read.
    let outcome = run(&bench, &["config", "wireless", "wifi_password=null"]).await;
    assert!(
        outcome
            .ok()
            .stdout
            .contains("wifi_password         <unset>\n"),
        "{}",
        outcome.stdout
    );
    assert_eq!(
        bench.wireless.value.borrow().clone().unwrap().wifi_password,
        Override::Default
    );
}

#[tokio::test(flavor = "current_thread")]
async fn reset_asks_only_where_somebody_can_answer() {
    let bench = Bench::new();
    run(&bench, &["config", "gadget", "label=lamp"]).await.ok();

    let outcome = run(&bench, &["config", "reset", "gadget"]).await;
    assert!(matches!(outcome.error(), CliError::ConfirmationRequired));
    assert!(bench.gadget.value.borrow().is_some());

    let terminal = Terminal {
        interactive: true,
        input: &["n"],
        ..Default::default()
    };
    let outcome = run_with(&bench, &["config", "reset", "gadget"], terminal).await;
    assert!(matches!(outcome.error(), CliError::Cancelled));
    assert!(bench.gadget.value.borrow().is_some());

    let terminal = Terminal {
        interactive: true,
        input: &["y"],
        ..Default::default()
    };
    let outcome = run_with(&bench, &["config", "reset", "gadget"], terminal).await;
    outcome.ok();
    assert!(
        outcome
            .stderr
            .contains("Every override of the `gadget` section"),
        "{}",
        outcome.stderr
    );
    assert_eq!(
        outcome.stdout,
        "`gadget` reset to the defaults\nA restart is required for the change to take effect\n"
    );
    assert!(bench.gadget.value.borrow().is_none());

    run(&bench, &["config", "gadget", "label=lamp"]).await.ok();
    run(&bench, &["config", "reset", "gadget", "--yes"])
        .await
        .ok();
    assert!(bench.gadget.value.borrow().is_none());

    // The name is checked before anybody is asked.
    let outcome = run(&bench, &["config", "reset", "missing", "--yes"]).await;
    assert!(matches!(
        outcome.device_error(),
        Error::Device(rohi::model::ErrorCode::NotFound)
    ));
}

// ---------------------------------------------------------------------------
// config files
// ---------------------------------------------------------------------------

async fn configured() -> Bench {
    let bench = Bench::new();
    run(
        &bench,
        &[
            "config",
            "connectivity",
            "endpoint=http://old.example.org:80",
            "interval_s=60",
        ],
    )
    .await
    .ok();
    let terminal = Terminal {
        input: &["hunter2hunter2"],
        ..Default::default()
    };
    run_with(
        &bench,
        &["config", "wireless", "wifi_ssid=office", "wifi_password=-"],
        terminal,
    )
    .await
    .ok();
    run(&bench, &["config", "gadget", "label=lamp", "mode=fast"])
        .await
        .ok();
    bench
}

#[tokio::test(flavor = "current_thread")]
async fn export_writes_the_explicit_overrides_without_secrets_or_read_only_fields() {
    let bench = configured().await;
    let outcome = run(&bench, &["config", "export"]).await;
    outcome.ok();
    let json = outcome.json();
    // Only what was set: the timing of the Wi-Fi and the other fields that
    // follow the defaults are not frozen into the file. A value that was set
    // explicitly stays, also when it equals the default (the port).
    assert_eq!(
        json,
        json!({
            "wireless": { "wifi_ssid": "office" },
            "connectivity": { "interval_s": 60, "endpoint": "http://old.example.org:80" },
            "gadget": { "label": "lamp", "mode": "fast" },
        })
    );
    assert!(!outcome.stdout.contains("hunter2"));
    assert!(!outcome.stdout.contains("serial"));
    assert!(!outcome.stdout.contains("wifi_scan_timeout"));

    // A section without overrides is not exported.
    let outcome = run(&Bench::new(), &["config", "export"]).await;
    assert_eq!(outcome.ok().json(), json!({}));

    let file = temp_file("exported.json", "");
    let outcome = run(&bench, &["config", "export", path(&file)]).await;
    assert_eq!(
        outcome.ok().stdout,
        format!("Exported 3 section(s) to {}\n", file.display())
    );
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(written["wireless"]["wifi_ssid"], "office");
    assert!(written["wireless"].get("wifi_password").is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn diff_shows_what_applying_would_change_and_changes_nothing() {
    let bench = configured().await;
    let writes = bench.writes();
    let file = temp_file(
        "diff.json",
        r#"{
            "connectivity": { "endpoint": "http://new.example.org:80", "interval_s": 120 },
            "gadget": { "mode": null, "level": 20 },
            "wireless": null
        }"#,
    );
    let outcome = run(&bench, &["config", "diff", path(&file)]).await;
    outcome.ok();
    assert_eq!(
        outcome.stdout,
        "\
connectivity:
  ~ endpoint        http://old.example.org:80 -> http://new.example.org:80
  ~ interval_s      60 s -> 120 s
gadget:
  + level           20 %
  - mode            fast -> (default)
wireless:
  reset section
"
    );
    assert_eq!(bench.writes(), writes);

    // The same file against a device that already matches.
    let same = temp_file(
        "same.json",
        r#"{ "connectivity": { "endpoint": "http://old.example.org:80" } }"#,
    );
    let outcome = run(&bench, &["config", "diff", path(&same)]).await;
    assert_eq!(outcome.ok().stdout, "No differences\n");

    // A value that equals the default is still a change when it is not an
    // override yet, and clearing a field that is not overridden is none.
    let pin = temp_file(
        "pin.json",
        r#"{ "gadget": { "level": 50, "mode": null, "label": "lamp" } }"#,
    );
    let outcome = run(&bench, &["config", "diff", path(&pin)]).await;
    assert_eq!(
        outcome.ok().stdout,
        "gadget:\n  + level           50 %\n  - mode            fast -> (default)\n"
    );
    let clear_default = temp_file("clear.json", r#"{ "gadget": { "level": null } }"#);
    let outcome = run(&bench, &["config", "diff", path(&clear_default)]).await;
    assert_eq!(outcome.ok().stdout, "No differences\n");

    let outcome = run(&bench, &["-o", "json", "config", "diff", path(&file)]).await;
    let json = outcome.ok().json();
    assert_eq!(json["differences"][0]["section"], "connectivity");
    assert_eq!(json["differences"][2]["reset"], true);
}

#[tokio::test(flavor = "current_thread")]
async fn apply_merges_unsets_and_resets_with_one_confirmation() {
    let bench = configured().await;
    let file = temp_file(
        "apply.json",
        r#"{
            "connectivity": { "endpoint": "http://new.example.org:443" },
            "gadget": { "mode": null },
            "wireless": null
        }"#,
    );
    let terminal = Terminal {
        interactive: true,
        input: &["y"],
        ..Default::default()
    };
    let outcome = run_with(&bench, &["config", "apply", path(&file)], terminal).await;
    outcome.ok();
    assert!(
        outcome.stderr.contains("This changes the device"),
        "{}",
        outcome.stderr
    );
    assert!(
        outcome
            .stdout
            .starts_with("Applied: connectivity, gadget, wireless\n"),
        "{}",
        outcome.stdout
    );
    // The gadget needs a restart.
    assert!(outcome.stdout.contains("restart"), "{}", outcome.stdout);

    let connectivity = bench.telemetry.effective::<ConnectivityConfig>();
    assert_eq!(
        connectivity
            .endpoint()
            .map(|endpoint| (endpoint.host, endpoint.port)),
        Some(("new.example.org", 443))
    );
    // Missing fields are left alone.
    assert_eq!(connectivity.interval_s, 60);
    // `null` removed the override of the mode: it follows the default.
    assert_eq!(
        bench.gadget.value.borrow().clone().unwrap().mode,
        Override::Default
    );
    assert!(bench.wireless.value.borrow().is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn apply_validates_every_section_before_changing_any() {
    let bench = configured().await;
    let writes = bench.writes();
    // The first section is fine, the second one is out of range for the
    // device: nothing may be applied.
    let file = temp_file(
        "invalid.json",
        r#"{ "connectivity": { "endpoint": "http://new.example.org" }, "gadget": { "level": 101 } }"#,
    );
    let outcome = run(&bench, &["config", "apply", path(&file), "--yes"]).await;
    assert!(
        matches!(outcome.error(), CliError::Device(_)),
        "{}",
        outcome.message()
    );
    assert_eq!(bench.writes(), writes);
    assert_eq!(
        bench
            .telemetry
            .effective::<ConnectivityConfig>()
            .endpoint
            .as_ref()
            .map(|endpoint| endpoint.as_str()),
        Some("http://old.example.org:80")
    );
}

#[tokio::test(flavor = "current_thread")]
async fn apply_dry_run_and_non_interactive_confirmation() {
    let bench = configured().await;
    let writes = bench.writes();
    let file = temp_file(
        "dry.json",
        r#"{ "connectivity": { "endpoint": "http://old.example.org:8080" } }"#,
    );

    let outcome = run(&bench, &["config", "apply", path(&file), "--dry-run"]).await;
    outcome.ok();
    assert!(
        outcome
            .stdout
            .starts_with("The file is valid; nothing was changed"),
        "{}",
        outcome.stdout
    );
    assert_eq!(bench.writes(), writes);

    let outcome = run(&bench, &["config", "apply", path(&file)]).await;
    assert!(matches!(outcome.error(), CliError::ConfirmationRequired));
    assert_eq!(bench.writes(), writes);

    let outcome = run(&bench, &["config", "apply", path(&file), "--yes"]).await;
    outcome.ok();
    assert_eq!(
        bench
            .telemetry
            .effective::<ConnectivityConfig>()
            .endpoint()
            .map(|endpoint| endpoint.port),
        Some(8080)
    );

    // A second application has nothing to do.
    let outcome = run(&bench, &["config", "apply", path(&file), "--yes"]).await;
    assert_eq!(outcome.ok().stdout, "Nothing to change\n");
}

#[tokio::test(flavor = "current_thread")]
async fn bad_files_never_reach_the_device() {
    let bench = configured().await;
    let writes = bench.writes();
    let cases: &[(&str, &str)] = &[
        ("[]", "must be a JSON object"),
        ("{", "not valid JSON"),
        (
            r#"{ "mqtt": {} }"#,
            "the device has no section `mqtt`; its sections are: wireless, connectivity, gadget, location",
        ),
        (
            r#"{ "gadget": { "colour": 1 } }"#,
            "gadget has no field `colour`",
        ),
        (
            r#"{ "gadget": { "serial": "x" } }"#,
            "gadget.serial is read-only",
        ),
        (
            r#"{ "wireless": { "wifi_password": "hunter2hunter2" } }"#,
            "secret and cannot be part of a file",
        ),
        (
            r#"{ "gadget": { "level": "high" } }"#,
            "level: expected a non-negative integer",
        ),
        (
            r#"{ "gadget": { "mode": "medium" } }"#,
            "mode: expected one of fast, slow",
        ),
        (
            r#"{ "gadget": 5 }"#,
            "gadget must be an object of fields or null",
        ),
    ];
    for (content, message) in cases {
        let file = temp_file("bad.json", content);
        for command in ["apply", "diff"] {
            let outcome = run(
                &bench,
                &["config", command, path(&file), "--yes"][..if command == "diff" { 3 } else { 4 }],
            )
            .await;
            assert!(
                matches!(outcome.error(), CliError::File(_)),
                "{content}: {}",
                outcome.message()
            );
            assert!(
                outcome.message().contains(message),
                "{content}: {}",
                outcome.message()
            );
        }
    }
    let outcome = run(&bench, &["config", "diff", "/nonexistent/rohi.json"]).await;
    assert!(
        outcome.message().contains("cannot read"),
        "{}",
        outcome.message()
    );
    assert_eq!(bench.writes(), writes);
}

#[test]
fn a_partial_apply_names_what_was_and_was_not_applied() {
    let error = CliError::PartialApply(Box::new(PartialApply {
        applied: vec!["wireless".into()],
        failed: "connectivity".into(),
        pending: vec!["gadget".into()],
        source: Error::Timeout,
    }));
    let text = error.diagnostic().to_string();
    assert!(text.contains("failed: connectivity"), "{text}");
    assert!(text.contains("applied:\n  wireless"), "{text}");
    assert!(text.contains("not applied:\n  gadget"), "{text}");
    assert!(text.contains("atomic per section only"), "{text}");
}

// ---------------------------------------------------------------------------
// action
// ---------------------------------------------------------------------------

/// The rows of a printed table as words.
fn table_rows(text: &str) -> Vec<Vec<&str>> {
    text.lines()
        .map(|line| line.split_whitespace().collect())
        .collect()
}

#[tokio::test(flavor = "current_thread")]
async fn actions_are_listed_described_and_run_from_the_schema() {
    let bench = Bench::new();
    let outcome = run(&bench, &["action"]).await;
    outcome.ok();
    let rows = table_rows(&outcome.stdout);
    assert_eq!(
        rows[0],
        ["SERVICE", "ACTION", "ACCESS"],
        "{}",
        outcome.stdout
    );
    for expected in [
        ["radio", "reconnect", "mutate"],
        ["radio", "scan", "read"],
        ["identity", "provision", "provision"],
        ["identity", "erase", "mutate"],
        ["system", "reboot", "mutate"],
        ["system", "factory_reset", "provision"],
    ] {
        assert!(
            rows.contains(&expected.to_vec()),
            "{expected:?}\n{}",
            outcome.stdout
        );
    }

    // The actions of one service with their arguments.
    let outcome = run(&bench, &["action", "radio"]).await;
    outcome.ok();
    let rows = table_rows(&outcome.stdout);
    assert_eq!(rows[0], ["ACTION", "ARGS", "ACCESS"], "{}", outcome.stdout);
    assert!(
        rows.contains(&vec!["tune", "channel", "read"]),
        "{}",
        outcome.stdout
    );
    assert!(
        rows.contains(&vec!["scan", "-", "read"]),
        "{}",
        outcome.stdout
    );
    assert!(!outcome.stdout.contains("provision"), "{}", outcome.stdout);
    let outcome = run(&bench, &["action", "missing"]).await;
    assert!(matches!(
        outcome.device_error(),
        Error::Device(rohi::model::ErrorCode::NotFound)
    ));

    // The help of an action is generated from its schema.
    let outcome = run(&bench, &["action", "radio", "scan", "--help"]).await;
    outcome.ok();
    assert!(
        outcome
            .stdout
            .starts_with("Usage:\n  rohi action radio scan\n"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.contains("Results (one record each):"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.contains("security  enum (open|wpa2)"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.ends_with("Access: read\n"),
        "{}",
        outcome.stdout
    );
    let outcome = run(&bench, &["action", "radio", "tune", "-h"]).await;
    assert!(
        outcome
            .ok()
            .stdout
            .starts_with("Usage:\n  rohi action radio tune channel=VALUE\n"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome
            .stdout
            .contains("Arguments (all required):\n  channel  u64"),
        "{}",
        outcome.stdout
    );
    let outcome = run(&bench, &["-o", "json", "action", "radio", "scan", "--help"]).await;
    let json = outcome.ok().json();
    assert_eq!(json["action"]["name"], "scan");
    // Asking for help runs nothing.
    assert!(bench.radio.calls.borrow().is_empty());

    let outcome = run(&bench, &["action", "radio", "scan"]).await;
    assert_eq!(
        outcome.ok().stdout,
        "SSID    RSSI     SECURITY\noffice  -50 dBm  wpa2\nguest   -70 dBm  open\n"
    );
    let outcome = run(&bench, &["-o", "json", "action", "radio", "scan"]).await;
    let json = outcome.ok().json();
    assert_eq!(json["records"][1]["ssid"], "guest");
    assert_eq!(json["records"][0]["rssi"], -50);
    assert_eq!(json["units"]["rssi"], "dBm");

    let outcome = run(&bench, &["action", "radio", "reconnect"]).await;
    assert_eq!(outcome.ok().stdout, "Done\n");
    let outcome = run(&bench, &["action", "radio", "tune", "channel=11"]).await;
    outcome.ok();
    assert!(
        bench
            .radio
            .calls
            .borrow()
            .contains(&"channel=11".to_owned())
    );
}

#[tokio::test(flavor = "current_thread")]
async fn action_arguments_are_checked_and_failures_are_typed() {
    let bench = Bench::new();
    let outcome = run(&bench, &["action", "radio", "tune"]).await;
    assert!(
        outcome.message().contains("radio tune needs: channel"),
        "{}",
        outcome.message()
    );
    let outcome = run(&bench, &["action", "radio", "tune", "channel=high"]).await;
    assert!(
        outcome
            .message()
            .contains("channel: expected a non-negative integer"),
        "{}",
        outcome.message()
    );
    let outcome = run(&bench, &["action", "radio", "tune", "speed=1"]).await;
    assert!(
        outcome.message().contains("has no field `speed`"),
        "{}",
        outcome.message()
    );
    let outcome = run(
        &bench,
        &["action", "radio", "tune", "channel=1", "channel=2"],
    )
    .await;
    assert!(
        outcome.message().contains("given twice"),
        "{}",
        outcome.message()
    );
    let outcome = run(&bench, &["action", "radio", "missing"]).await;
    assert!(matches!(
        outcome.device_error(),
        Error::Device(rohi::model::ErrorCode::NotFound)
    ));

    let outcome = run(&bench, &["action", "radio", "explode"]).await;
    assert!(matches!(outcome.device_error(), Error::Rejected(reason) if reason == "not_today"));
    assert!(
        outcome
            .message()
            .contains("the device rejected the action: not_today"),
        "{}",
        outcome.message()
    );
    assert!(
        bench
            .radio
            .calls
            .borrow()
            .iter()
            .all(|call| call != "channel=1")
    );
}

// ---------------------------------------------------------------------------
// identity, through the generic commands
// ---------------------------------------------------------------------------

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[tokio::test(flavor = "current_thread")]
async fn identity_is_provisioned_and_erased_with_the_generic_commands() {
    let bench = Bench::new();
    let outcome = run(&bench, &["status", "identity"]).await;
    assert!(
        outcome.ok().stdout.contains("not_provisioned"),
        "{}",
        outcome.stdout
    );

    let derived = rohi::derive_identity(DEV_PHRASE, 7).unwrap();
    let secret = hex(derived.secret().expose_secret());
    let terminal = Terminal {
        interactive: false,
        input: &[&secret],
        ..Default::default()
    };
    let outcome = run_with(
        &bench,
        &["action", "identity", "provision", "secret=-"],
        terminal,
    )
    .await;
    outcome.ok();
    assert_eq!(
        bench.identity.0.borrow().as_ref().unwrap().public_key(),
        derived.public_key()
    );
    assert!(!outcome.stdout.contains(&secret) && !outcome.stderr.contains(&secret));

    // The device never replaces an identity.
    let terminal = Terminal {
        interactive: false,
        input: &[&secret],
        ..Default::default()
    };
    let outcome = run_with(
        &bench,
        &["action", "identity", "provision", "secret=-"],
        terminal,
    )
    .await;
    assert!(
        matches!(outcome.device_error(), Error::Rejected(reason) if reason == "already_provisioned")
    );
    assert!(
        outcome.message().contains("rohi action run identity erase"),
        "{}",
        outcome.message()
    );

    run(&bench, &["action", "identity", "erase"]).await.ok();
    assert!(bench.identity.0.borrow().is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn a_malformed_secret_is_not_echoed() {
    let bench = Bench::new();
    let terminal = Terminal {
        interactive: false,
        input: &["zz-hidden-secret"],
        ..Default::default()
    };
    let outcome = run_with(
        &bench,
        &["action", "identity", "provision", "secret=-"],
        terminal,
    )
    .await;
    assert!(matches!(outcome.error(), CliError::Usage(_)));
    assert!(
        !outcome.message().contains("zz-hidden-secret"),
        "{}",
        outcome.message()
    );
    assert!(bench.identity.0.borrow().is_none());
}

// ---------------------------------------------------------------------------
// system: reboot and factory reset are ordinary actions
// ---------------------------------------------------------------------------

async fn configure_everything(bench: &Bench) {
    run(bench, &["config", "gadget", "label=lamp"]).await.ok();
    run(
        bench,
        &["config", "location", "latitude=1.5", "longitude=2.5"],
    )
    .await
    .ok();
    assert!(bench.gadget.value.borrow().is_some());
    assert!(bench.location.mem.value.borrow().is_some());
}

#[tokio::test(flavor = "current_thread")]
async fn system_factory_reset_formats_the_configuration_and_does_not_reboot() {
    for args in [
        &["system", "factory_reset"][..],
        &["action", "system", "factory_reset"],
    ] {
        let bench = Bench::new();
        configure_everything(&bench).await;
        *bench.identity.0.borrow_mut() =
            Some(rohi_identity::Identity::from_secret(&[7; 32]).unwrap());

        // No confirmation prompt, and the result is the generic record.
        let outcome = run(&bench, args).await;
        assert_eq!(outcome.ok().stdout, "restart_required: true\n", "{args:?}");
        assert!(bench.gadget.value.borrow().is_none());
        assert!(bench.location.mem.value.borrow().is_none());
        assert!(bench.identity.0.borrow().is_none());
        assert_eq!(bench.system.0.resets.get(), 1);
        // Factory reset never reboots by itself.
        assert_eq!(bench.system.0.reboots.get(), 0);
    }

    let bench = Bench::new();
    let json = run(&bench, &["-o", "json", "system", "factory_reset"])
        .await
        .ok()
        .json();
    assert_eq!(json["format"], "inline");
    assert_eq!(json["record"]["restart_required"], true);
}

#[tokio::test(flavor = "current_thread")]
async fn system_reboot_is_its_own_action() {
    for args in [&["system", "reboot"][..], &["action", "system", "reboot"]] {
        let bench = Bench::new();
        let outcome = run(&bench, args).await;
        assert_eq!(outcome.ok().stdout, "Done\n", "{args:?}");
        assert_eq!(bench.system.0.reboots.get(), 1);
        assert_eq!(bench.system.0.resets.get(), 0);
    }

    let bench = Bench::new();
    let json = run(&bench, &["-o", "json", "system", "reboot"])
        .await
        .ok()
        .json();
    // No data is neither an empty collection nor an empty record.
    assert_eq!(json["format"], "empty");
    assert_eq!(json.get("records"), None);
    assert_eq!(json.get("record"), None);

    // A device that cannot schedule a reboot says so.
    bench.system.0.can_reboot.set(false);
    let outcome = run(&bench, &["system", "reboot"]).await;
    assert!(matches!(
        outcome.device_error(),
        Error::Device(rohi::model::ErrorCode::Unavailable)
    ));
    assert_eq!(bench.system.0.reboots.get(), 1);
}

#[tokio::test(flavor = "current_thread")]
async fn the_dedicated_commands_are_gone() {
    let bench = Bench::new();
    for gone in ["reboot", "factory-reset"] {
        let outcome = run(&bench, &[gone]).await;
        assert!(
            outcome
                .message()
                .contains("neither a command nor a service of the device"),
            "{}",
            outcome.message()
        );
    }
    assert_eq!(
        bench.system.0.reboots.get() + bench.system.0.resets.get(),
        0
    );
}

// ---------------------------------------------------------------------------
// positional actions: rohi SERVICE ACTION [ARG]...
// ---------------------------------------------------------------------------

fn calls(bench: &Bench) -> Vec<Call> {
    bench.example.calls.borrow().clone()
}

fn int(value: i64) -> rohi_service::Value {
    rohi_service::Value::I64(value)
}

#[test]
fn built_in_commands_take_precedence_over_services() {
    use rohi::cli::Command;
    assert!(matches!(
        parse(&["status"]).unwrap().command,
        Command::Status { .. }
    ));
    assert!(matches!(
        parse(&["config"]).unwrap().command,
        Command::Config { .. }
    ));
    assert!(matches!(
        parse(&["action", "wireless"]).unwrap().command,
        Command::Action { .. }
    ));
    assert!(matches!(
        parse(&["logs"]).unwrap().command,
        Command::Logs { .. }
    ));
    assert!(matches!(
        parse(&["scan"]).unwrap().command,
        Command::Scan { .. }
    ));
    assert!(matches!(
        parse(&["system", "reboot"]).unwrap().command,
        Command::External(_)
    ));
}

#[tokio::test(flavor = "current_thread")]
async fn positional_arguments_follow_the_schema_order_not_the_field_ids() {
    use rohi_service::Value as V;
    let bench = Bench::new();
    // endpoint id 7, enabled id 2, timeout_ms id 9.
    let outcome = run(
        &bench,
        &[
            "example",
            "configure",
            "https://example.org",
            "true",
            "5000",
        ],
    )
    .await;
    assert_eq!(outcome.ok().stdout, "endpoint: https://example.org\n");
    let [(name, args)] = &calls(&bench)[..] else {
        panic!()
    };
    assert_eq!(*name, "configure");
    let by_id = |id: u32| {
        args.iter()
            .find(|(field, _)| *field == id)
            .map(|(_, v)| v.clone())
    };
    assert_eq!(
        by_id(7),
        Some(V::String(
            heapless::String::try_from("https://example.org").unwrap()
        ))
    );
    assert_eq!(by_id(2), Some(V::Bool(true)));
    assert_eq!(by_id(9), Some(V::U64(5000)));
    assert_eq!(args.len(), 3);
}

#[tokio::test(flavor = "current_thread")]
async fn actions_with_zero_one_two_and_three_arguments_run() {
    use rohi_service::Value as V;
    let bench = Bench::new();
    run(&bench, &["system", "reboot"]).await.ok();
    assert_eq!(bench.system.0.reboots.get(), 1);
    run(&bench, &["example", "one", "42"]).await.ok();
    run(&bench, &["example", "two", "hello", "1.5"]).await.ok();
    run(&bench, &["example", "configure", "e", "false", "1"])
        .await
        .ok();
    let names: Vec<_> = calls(&bench)
        .iter()
        .map(|(name, args)| (*name, args.len()))
        .collect();
    assert_eq!(names, [("one", 1), ("two", 2), ("configure", 3)]);
    assert_eq!(calls(&bench)[0].1, [(5, int(42))]);
    assert_eq!(
        calls(&bench)[1].1,
        [
            (4, V::String(heapless::String::try_from("hello").unwrap())),
            (1, V::F32(1.5))
        ]
    );
}

#[tokio::test(flavor = "current_thread")]
async fn missing_and_extra_arguments_are_rejected_before_the_call() {
    let bench = Bench::new();
    let cases: &[(&[&str], &[&str])] = &[
        (
            &["example", "configure", "e", "true"],
            &[
                "needs 3 arguments",
                "endpoint enabled timeout_ms",
                "2 given",
                "missing timeout_ms",
            ],
        ),
        (&["example", "configure"], &["needs 3 arguments", "0 given"]),
        (&["example", "one"], &["needs 1 argument (count)"]),
        (
            &["example", "one", "1", "2"],
            &["takes 1 argument (count)", "2 given"],
        ),
        (
            &["system", "reboot", "x"],
            &["takes no arguments", "1 given"],
        ),
        (
            &["identity", "provision"],
            &["needs 1 argument (secret)", "secrets are read with `-`"],
        ),
        (
            &["identity", "provision", "-", "-"],
            &["takes 1 argument (secret)", "2 given"],
        ),
    ];
    for (args, expected) in cases {
        let outcome = run(&bench, args).await;
        assert!(matches!(outcome.error(), CliError::Usage(_)), "{args:?}");
        let message = outcome.message();
        for expected in *expected {
            assert!(
                message.contains(expected),
                "{args:?}: {expected}\n{message}"
            );
        }
    }
    assert!(calls(&bench).is_empty());
    assert_eq!(bench.system.0.reboots.get(), 0);
    assert!(bench.identity.0.borrow().is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn positional_values_are_typed_and_enums_are_checked_before_the_call() {
    let bench = Bench::new();
    for (args, expected) in [
        (&["example", "one", "abc"][..], "count: expected an integer"),
        (&["example", "two", "x", "fast"], "gain: expected a number"),
        (
            &["example", "configure", "e", "maybe", "1"],
            "enabled: expected true or false",
        ),
        (
            &["example", "configure", "e", "true", "-1"],
            "timeout_ms: expected a non-negative integer",
        ),
        (
            &["example", "pick", "slowest", "00"],
            "speed: expected one of slow, fast",
        ),
        (
            &["example", "pick", "fast", "abc"],
            "data: expected hex bytes",
        ),
    ] {
        let outcome = run(&bench, args).await;
        assert!(matches!(outcome.error(), CliError::Usage(_)), "{args:?}");
        assert!(
            outcome.message().contains(expected),
            "{args:?}\n{}",
            outcome.message()
        );
    }
    assert!(calls(&bench).is_empty());

    run(&bench, &["example", "pick", "fast", "0aff"]).await.ok();
    assert_eq!(
        calls(&bench)[0].1,
        [
            (3, rohi_service::Value::Enum(1)),
            (
                8,
                rohi_service::Value::Bytes(heapless::Vec::from_slice(&[0x0a, 0xff]).unwrap())
            )
        ]
    );
}

#[tokio::test(flavor = "current_thread")]
async fn option_like_values_need_dashes() {
    let bench = Bench::new();
    // A negative number is a value; so is anything after `--`.
    run(&bench, &["example", "one", "-5"]).await.ok();
    run(&bench, &["example", "one", "--", "-7"]).await.ok();
    run(&bench, &["example", "configure", "--", "--odd", "on", "3"])
        .await
        .ok();
    let all = calls(&bench);
    assert_eq!(all[0].1, [(5, int(-5))]);
    assert_eq!(all[1].1, [(5, int(-7))]);
    assert_eq!(
        all[2].1[0].1,
        rohi_service::Value::String(heapless::String::try_from("--odd").unwrap())
    );

    let outcome = run(&bench, &["example", "configure", "--odd", "on", "3"]).await;
    assert!(
        outcome.message().contains("unknown option"),
        "{}",
        outcome.message()
    );
    assert!(
        !outcome.message().contains("--odd"),
        "{}",
        outcome.message()
    );
    assert_eq!(calls(&bench).len(), 3);
}

#[tokio::test(flavor = "current_thread")]
async fn option_like_secrets_are_not_echoed_by_the_positional_parser() {
    let bench = Bench::new();
    let secret = "--hidden-secret";
    let outcome = run(&bench, &["identity", "provision", secret]).await;
    assert!(matches!(outcome.error(), CliError::Usage(_)));
    assert!(
        outcome.message().contains("unknown option"),
        "{}",
        outcome.message()
    );
    assert!(!outcome.message().contains(secret), "{}", outcome.message());
    assert!(bench.identity.0.borrow().is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn unknown_services_and_actions_are_reported_with_what_exists() {
    let bench = Bench::new();
    let outcome = run(&bench, &["nosuch", "go"]).await;
    let message = outcome.message();
    assert!(
        message.contains("`nosuch` is neither a command nor a service"),
        "{message}"
    );
    assert!(
        message.contains("example") && message.contains("system"),
        "{message}"
    );

    let outcome = run(&bench, &["nosuch"]).await;
    assert!(
        outcome.message().contains("`nosuch`"),
        "{}",
        outcome.message()
    );

    let outcome = run(&bench, &["example", "nosuch"]).await;
    let message = outcome.message();
    assert!(
        message.contains("example has no action `nosuch`"),
        "{message}"
    );
    assert!(message.contains("one, two, configure, pick"), "{message}");

    // A service without actions (status only) is not a target either.
    let outcome = run(&bench, &["sensors", "scan"]).await;
    assert!(matches!(outcome.error(), CliError::Usage(_)));
    assert!(calls(&bench).is_empty());
}

#[tokio::test(flavor = "current_thread")]
async fn service_and_action_help_is_generated_from_the_discovered_schema() {
    let bench = Bench::new();

    for args in [&["system"][..], &["system", "--help"]] {
        let outcome = run(&bench, args).await;
        let rows = table_rows(&outcome.ok().stdout);
        assert_eq!(rows[0], ["Usage:"], "{}", outcome.stdout);
        assert!(
            outcome.stdout.contains("rohi system ACTION [ARG]..."),
            "{}",
            outcome.stdout
        );
        assert!(
            rows.contains(&vec!["ACTION", "ARGS", "ACCESS"]),
            "{}",
            outcome.stdout
        );
        assert!(
            rows.contains(&vec!["reboot", "-", "mutate"]),
            "{}",
            outcome.stdout
        );
        assert!(
            rows.contains(&vec!["factory_reset", "-", "provision"]),
            "{}",
            outcome.stdout
        );
    }

    let outcome = run(&bench, &["system", "reboot", "--help"]).await;
    assert!(
        outcome
            .ok()
            .stdout
            .starts_with("Usage:\n  rohi system reboot\n"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.ends_with("Access: mutate\n"),
        "{}",
        outcome.stdout
    );
    let outcome = run(&bench, &["system", "factory_reset", "-h"]).await;
    assert!(
        outcome.ok().stdout.contains("Results (one record each):"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.ends_with("Access: provision\n"),
        "{}",
        outcome.stdout
    );
    assert!(!outcome.stdout.contains("ecret"), "{}", outcome.stdout);

    let outcome = run(&bench, &["example", "configure", "--help"]).await;
    let help = outcome.ok().stdout.clone();
    assert!(
        help.starts_with("Usage:\n  rohi example configure <endpoint> <enabled> <timeout_ms>\n"),
        "{help}"
    );
    let order: Vec<_> = ["endpoint", "enabled", "timeout_ms"]
        .iter()
        .map(|name| {
            help.find(&format!("  {name} "))
                .unwrap_or_else(|| panic!("{name}\n{help}"))
        })
        .collect();
    assert!(order.windows(2).all(|pair| pair[0] < pair[1]), "{help}");
    assert!(help.contains("in this order"), "{help}");

    let outcome = run(&bench, &["example", "pick", "--help"]).await;
    assert!(
        outcome.ok().stdout.contains("speed  enum (slow|fast)"),
        "{}",
        outcome.stdout
    );

    let outcome = run(&bench, &["-o", "json", "example", "pick", "--help"]).await;
    let json = outcome.ok().json();
    assert_eq!(json["action"]["access"], "read");
    assert_eq!(json["args"][0]["name"], "speed");

    // Asking for help runs nothing.
    assert!(calls(&bench).is_empty());
    assert_eq!(bench.system.0.reboots.get(), 0);
}

#[tokio::test(flavor = "current_thread")]
async fn named_and_positional_invocations_share_one_implementation() {
    let bench = Bench::new();
    let positional = run(&bench, &["example", "configure", "u", "true", "5"])
        .await
        .ok()
        .stdout
        .clone();
    let named = run(
        &bench,
        &[
            "action",
            "example",
            "configure",
            "timeout_ms=5",
            "endpoint=u",
            "enabled=true",
        ],
    )
    .await
    .ok()
    .stdout
    .clone();
    assert_eq!(positional, named);
    let json_positional = run(
        &bench,
        &["-o", "json", "example", "configure", "u", "true", "5"],
    )
    .await
    .ok()
    .stdout
    .clone();
    let json_named = run(
        &bench,
        &[
            "-o",
            "json",
            "action",
            "example",
            "configure",
            "endpoint=u",
            "enabled=true",
            "timeout_ms=5",
        ],
    )
    .await
    .ok()
    .stdout
    .clone();
    assert_eq!(json_positional, json_named);
    let all = calls(&bench);
    assert_eq!(all[0].1, all[2].1);
}

#[tokio::test(flavor = "current_thread")]
async fn global_options_work_before_and_after_the_service() {
    for args in [
        &["-o", "json", "system", "factory_reset"][..],
        &["system", "factory_reset", "-o", "json"],
        &["system", "-o", "json", "factory_reset"],
        &["system", "factory_reset", "--output=json"],
    ] {
        let bench = Bench::new();
        let cli = parse(args).unwrap();
        assert_eq!(cli.output, rohi::cli::OutputFormat::Json, "{args:?}");
        let json = run(&bench, args).await.ok().json();
        assert_eq!(json["format"], "inline", "{args:?}");
        assert_eq!(json["record"]["restart_required"], true, "{args:?}");
    }
    let cli = parse(&["--device", "ws://localhost:9000", "system", "reboot"]).unwrap();
    assert_eq!(cli.device.as_deref(), Some("ws://localhost:9000"));
    let cli = parse(&[
        "system",
        "reboot",
        "-D",
        "ws://localhost:9000",
        "--timeout",
        "3",
    ])
    .unwrap();
    assert_eq!(
        (cli.device.as_deref(), cli.timeout),
        (Some("ws://localhost:9000"), 3)
    );
}

#[tokio::test(flavor = "current_thread")]
async fn positional_secrets_are_read_hidden_and_never_taken_from_the_command_line() {
    let bench = Bench::new();
    let derived = rohi::derive_identity(DEV_PHRASE, 7).unwrap();
    let secret = hex(derived.secret().expose_secret());

    // A secret on the command line is refused, and is not echoed.
    let outcome = run(&bench, &["identity", "provision", &secret]).await;
    assert!(matches!(outcome.error(), CliError::Usage(_)));
    let message = outcome.message();
    assert!(
        message.contains("takes secrets") && message.contains("use - to read it from stdin"),
        "{message}"
    );
    assert!(!message.contains(&secret), "{message}");
    assert!(bench.identity.0.borrow().is_none());

    // A malformed secret is not echoed either.
    let terminal = Terminal {
        interactive: false,
        input: &["zz-hidden-secret"],
        ..Default::default()
    };
    let outcome = run_with(&bench, &["identity", "provision", "-"], terminal).await;
    assert!(matches!(outcome.error(), CliError::Usage(_)));
    assert!(
        !outcome.message().contains("zz-hidden-secret"),
        "{}",
        outcome.message()
    );
    assert!(bench.identity.0.borrow().is_none());

    // `-` reads the secret from stdin, as with `rohi action`.
    let terminal = Terminal {
        interactive: false,
        input: &[&secret],
        ..Default::default()
    };
    let outcome = run_with(&bench, &["identity", "provision", "-"], terminal).await;
    outcome.ok();
    assert!(!outcome.stdout.contains(&secret) && !outcome.stderr.contains(&secret));
    assert_eq!(
        bench.identity.0.borrow().as_ref().unwrap().public_key(),
        derived.public_key()
    );
}

// ---------------------------------------------------------------------------
// Output contract
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "current_thread")]
async fn human_results_go_to_stdout_only_and_json_is_versioned() {
    let bench = Bench::new();
    for args in [
        &["status"][..],
        &["status", "radio"],
        &["config"],
        &["config", "gadget"],
        &["config", "gadget", "--help"],
        &["action"],
        &["action", "radio"],
        &["action", "radio", "scan", "--help"],
    ] {
        let outcome = run(&bench, args).await;
        outcome.ok();
        assert!(!outcome.stdout.is_empty(), "{args:?}");
        assert!(outcome.stderr.is_empty(), "{args:?}: {}", outcome.stderr);
    }
    for args in [
        &["-o", "json", "status"][..],
        &["-o", "json", "config"],
        &["-o", "json", "config", "gadget"],
        &["-o", "json", "config", "gadget", "--help"],
        &["-o", "json", "action"],
        &["-o", "json", "action", "radio"],
        &["-o", "json", "action", "radio", "scan", "--help"],
    ] {
        let outcome = run(&bench, args).await;
        assert_eq!(outcome.ok().json()["schema_version"], 1, "{args:?}");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn a_failing_stdout_fails_the_command_and_a_closed_pipe_is_quiet() {
    struct Failing(io::ErrorKind);

    impl Write for Failing {
        fn write(&mut self, _: &[u8]) -> io::Result<usize> {
            Err(self.0.into())
        }

        fn flush(&mut self) -> io::Result<()> {
            Err(self.0.into())
        }
    }

    for (kind, quiet) in [
        (io::ErrorKind::BrokenPipe, true),
        (io::ErrorKind::PermissionDenied, false),
    ] {
        let bench = Bench::new();
        let (client, device) = link(244);
        let access = ControlAccess::new(|_| false);
        let hub = ControlHub::<2>::with_access(&access);
        let controller = Controller::new(backend(&bench), OpenPolicy);
        let mut server = ControlBle::new(device, &hub);
        let error = tokio::select! {
            () = async { server.run().await } => unreachable!(),
            never = hub.serve(&controller) => never,
            result = async {
                let mut ctx = Ctx::new(
                    Io::scripted(Failing(kind), Buf::default(), false, &[]),
                    rohi::cli::OutputFormat::Human,
                );
                let mut device = Device::new(client);
                let command = parse(&["status"]).unwrap().command;
                execute(&mut device, command, &mut ctx).await
            } => result.unwrap_err(),
        };
        assert_eq!(error.is_broken_pipe(), quiet, "{kind:?}");
        assert!(matches!(error, CliError::Output(_)));
    }
}

#[tokio::test(flavor = "current_thread")]
async fn a_schema_of_many_fields_arrives_complete_in_one_response() {
    // The telemetry section has three fields, all in one schema response.
    let bench = Bench::new();
    run(
        &bench,
        &[
            "config",
            "connectivity",
            "endpoint=http://a.example.org:443",
        ],
    )
    .await
    .ok();
    let outcome = run(&bench, &["config", "connectivity"]).await;
    outcome.ok();
    assert_eq!(
        outcome.stdout,
        "node_id     0\ninterval_s  60 s\nendpoint    http://a.example.org:443\n"
    );
    let outcome = run(&bench, &["config", "connectivity", "--help"]).await;
    assert!(
        outcome.ok().stdout.contains("endpoint"),
        "{}",
        outcome.stdout
    );
}

// ---------------------------------------------------------------------------
// location
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "current_thread")]
async fn the_location_is_set_with_the_generic_config_and_shows_in_the_status() {
    let bench = Bench::new();
    let outcome = run(&bench, &["status", "location"]).await;
    assert!(
        outcome.ok().stdout.contains("Health:   unknown"),
        "{}",
        outcome.stdout
    );
    assert!(outcome.stdout.contains("INFO"), "{}", outcome.stdout);
    assert!(outcome.stdout.contains("not_set"), "{}", outcome.stdout);

    let outcome = run(
        &bench,
        &[
            "config",
            "location",
            "latitude=52.52",
            "longitude=13.405",
            "height_m=34",
        ],
    )
    .await;
    assert_eq!(
        outcome.ok().stdout,
        "latitude   52.52 deg\nlongitude  13.405 deg\nheight_m   34 m\n"
    );

    let outcome = run(&bench, &["config", "location"]).await;
    assert_eq!(
        outcome.ok().stdout,
        "latitude   52.52 deg\nlongitude  13.405 deg\nheight_m   34 m\n"
    );

    let outcome = run(&bench, &["status", "location"]).await;
    outcome.ok();
    assert!(
        outcome.stdout.contains("Health:   ok"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.contains("latitude   52.52 deg"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.contains("source     configured"),
        "{}",
        outcome.stdout
    );
    let outcome = run(&bench, &["-o", "json", "status", "location"]).await;
    let json = outcome.ok().json();
    assert_eq!(json["values"]["longitude"], 13.405);
    assert_eq!(json["values"]["source"], "configured");
    assert_eq!(json["units"]["height_m"], "m");
}

#[tokio::test(flavor = "current_thread")]
async fn a_location_needs_both_coordinates_in_range() {
    let bench = Bench::new();
    // A first height alone must not store "0, 0".
    let outcome = run(&bench, &["config", "location", "height_m=10"]).await;
    assert!(
        matches!(outcome.error(), CliError::Device(_)),
        "{}",
        outcome.message()
    );
    let outcome = run(&bench, &["config", "location", "latitude=52.5"]).await;
    assert!(matches!(outcome.error(), CliError::Device(_)));
    let outcome = run(
        &bench,
        &["config", "location", "latitude=91", "longitude=0"],
    )
    .await;
    assert!(matches!(
        outcome.device_error(),
        Error::Device(rohi::model::ErrorCode::InvalidArgument)
    ));
    let outcome = run(
        &bench,
        &["config", "location", "latitude=north", "longitude=0"],
    )
    .await;
    assert!(
        outcome.message().contains("latitude: expected a number"),
        "{}",
        outcome.message()
    );
    assert!(bench.location.mem.value.borrow().is_none());

    run(
        &bench,
        &["config", "location", "latitude=1.5", "longitude=-2.5"],
    )
    .await
    .ok();
    // The height can be removed again: it follows the default, no height.
    run(&bench, &["config", "location", "height_m=12"])
        .await
        .ok();
    let outcome = run(&bench, &["config", "location", "height_m=null"]).await;
    assert!(
        outcome.ok().stdout.contains("height_m   <unset>\n"),
        "{}",
        outcome.stdout
    );
    assert_eq!(
        bench.location.mem.value.borrow().clone().unwrap().height_m,
        rohi_config::Override::Default
    );
    // Without a coordinate the position is not valid any more.
    let outcome = run(&bench, &["config", "location", "latitude=null"]).await;
    assert!(
        matches!(outcome.error(), CliError::Device(_)),
        "{}",
        outcome.message()
    );
}

#[tokio::test(flavor = "current_thread")]
async fn resetting_the_location_makes_the_device_not_know_where_it_is() {
    let bench = Bench::new();
    run(&bench, &["config", "location", "latitude=1", "longitude=2"])
        .await
        .ok();
    assert!(bench.location.shared.current().is_some());
    run(&bench, &["config", "reset", "location", "--yes"])
        .await
        .ok();
    assert!(bench.location.shared.current().is_none());
    let outcome = run(&bench, &["status", "location"]).await;
    assert!(
        outcome.ok().stdout.contains("Health:   unknown"),
        "{}",
        outcome.stdout
    );
}

#[tokio::test(flavor = "current_thread")]
async fn export_and_apply_carry_the_location() {
    let bench = Bench::new();
    run(
        &bench,
        &["config", "location", "latitude=52.52", "longitude=13.405"],
    )
    .await
    .ok();
    let outcome = run(&bench, &["config", "export"]).await;
    assert_eq!(
        outcome.ok().json()["location"],
        json!({ "latitude": 52.52, "longitude": 13.405 })
    );
    let file = temp_file("location.json", r#"{ "location": { "height_m": 40.5 } }"#);
    let outcome = run(&bench, &["config", "apply", path(&file), "--yes"]).await;
    outcome.ok();
    assert_eq!(
        bench.location.mem.value.borrow().clone().unwrap().height_m,
        rohi_config::Override::Value(Some(40.5))
    );
}

// ---------------------------------------------------------------------------
// `config apply` without revisions
// ---------------------------------------------------------------------------

/// A client link that lets another client change the device right before its
/// `at`-th request is sent; `at == 0` never does.
struct Interfering {
    inner: ClientEnd,
    sent: usize,
    at: usize,
    seen: Rc<std::cell::Cell<usize>>,
    rival: Option<Device<ClientEnd>>,
}

impl rohi::ClientTransport for Interfering {
    fn max_payload(&self) -> usize {
        self.inner.max_payload()
    }

    async fn send(&mut self, chunk: &[u8]) -> rohi::Result<()> {
        self.sent += 1;
        self.seen.set(self.sent);
        if self.sent == self.at
            && let Some(mut rival) = self.rival.take()
        {
            let node = rohi::model::Mutation {
                field_id: 2,
                op: rohi::model::MutationOp::Set(rohi::model::Value::U64(9000)),
            };
            rival
                .config_patch("connectivity", &[node], false)
                .await
                .unwrap();
        }
        self.inner.send(chunk).await
    }

    async fn recv(&mut self) -> rohi::Result<Vec<u8>> {
        self.inner.recv().await
    }
}

/// Applies `file` while a rival client changes the device before request
/// number `at`; returns how many requests were sent.
async fn apply_with_rival(bench: &Bench, file: &std::path::Path, at: usize) -> (Outcome, usize) {
    let cli = parse(&["config", "apply", path(file), "--yes"]).unwrap();
    let (stdout, stderr) = (Buf::default(), Buf::default());
    let mut ctx = Ctx::new(
        Io::scripted(stdout.clone(), stderr.clone(), false, &[]),
        cli.output,
    );
    ctx.uri = Some("ble://BENCH-1234".into());

    let (client, device) = link(244);
    let (rival_client, rival_device) = link(244);
    let access = ControlAccess::new(|_| false);
    let hub = ControlHub::<2>::with_access(&access);
    let controller = Controller::new(backend(bench), OpenPolicy);
    let mut server = ControlBle::new(device, &hub);
    let mut rival_server = ControlBle::new(rival_device, &hub);
    let seen = Rc::new(std::cell::Cell::new(0));
    let transport = Interfering {
        inner: client,
        sent: 0,
        at,
        seen: seen.clone(),
        rival: Some(Device::new(rival_client)),
    };
    let command = cli.command;
    let result = tokio::select! {
        () = async { server.run().await } => unreachable!(),
        never = hub.serve(&controller) => never,
        () = async { rival_server.run().await } => unreachable!(),
        result = async {
            let mut device = Device::new(transport);
            execute(&mut device, command, &mut ctx).await
        } => result,
    };
    let outcome = Outcome {
        result,
        stdout: stdout.text(),
        stderr: stderr.text(),
    };
    (outcome, seen.get())
}

#[tokio::test(flavor = "current_thread")]
async fn apply_keeps_a_change_another_client_made_after_the_diff_was_shown() {
    let file = temp_file("race.json", r#"{ "connectivity": { "interval_s": 120 } }"#);

    // Undisturbed, the last request is the store of the section.
    let bench = configured().await;
    let (outcome, requests) = apply_with_rival(&bench, &file, 0).await;
    outcome.ok();
    assert_eq!(
        bench.telemetry.effective::<ConnectivityConfig>().interval_s,
        120
    );

    // Another client gets in just before that store: the apply goes through
    // and the other client's change of another field is kept.
    let bench = configured().await;
    let (outcome, _) = apply_with_rival(&bench, &file, requests).await;
    outcome.ok();
    let stored = bench.telemetry.effective::<ConnectivityConfig>();
    assert_eq!(stored.node_id, 9000);
    assert_eq!(stored.interval_s, 120);
}

#[tokio::test(flavor = "current_thread")]
async fn none_sets_an_explicit_empty_override_and_null_clears_it() {
    let bench = Bench::new();
    run(&bench, &["config", "gadget", "label=lamp", "mode=slow"])
        .await
        .ok();

    // `none` is an override without a value; the section says so.
    let outcome = run(&bench, &["config", "gadget", "mode=none"]).await;
    assert!(
        outcome.ok().stdout.contains("mode    <none>\n"),
        "{}",
        outcome.stdout
    );
    assert_eq!(
        bench.gadget.value.borrow().clone().unwrap().mode,
        Override::Value(None)
    );
    let outcome = run(&bench, &["-o", "json", "config", "gadget"]).await;
    let json = outcome.ok().json();
    assert_eq!(json["values"]["mode"], Value::Null);
    assert_eq!(json["overridden"], json!(["label", "mode"]));

    // `null` follows the default again, which is no value too, but not an
    // override.
    let outcome = run(&bench, &["config", "gadget", "mode=null"]).await;
    assert!(
        outcome.ok().stdout.contains("mode    <unset>\n"),
        "{}",
        outcome.stdout
    );
    assert_eq!(
        bench.gadget.value.borrow().clone().unwrap().mode,
        Override::Default
    );

    // An open network is an explicit choice, for a secret field as well.
    run(&bench, &["config", "wireless", "wifi_ssid=office"])
        .await
        .ok();
    let outcome = run(&bench, &["config", "wireless", "wifi_password=none"]).await;
    assert!(
        outcome
            .ok()
            .stdout
            .contains("wifi_password         <none>\n"),
        "{}",
        outcome.stdout
    );
    assert_eq!(
        bench.wireless.value.borrow().clone().unwrap().wifi_password,
        Override::Value(None)
    );
}

#[tokio::test(flavor = "current_thread")]
async fn none_is_refused_locally_for_a_field_that_is_not_nullable() {
    let bench = Bench::new();
    let outcome = run(&bench, &["config", "gadget", "level=none"]).await;
    assert!(
        outcome.message().contains("level is not nullable"),
        "{}",
        outcome.message()
    );
    assert_eq!(bench.writes(), 0);
    // Nothing reached the device: this is a usage error.
    assert!(matches!(outcome.error(), CliError::Usage(_)));
}

#[tokio::test(flavor = "current_thread")]
async fn export_diff_and_apply_keep_none_apart_from_clear_and_default() {
    let bench = configured().await;
    run(&bench, &["config", "gadget", "mode=none"]).await.ok();
    let exported = run(&bench, &["config", "export"]).await.ok().json();
    assert_eq!(
        exported["gadget"],
        json!({ "label": "lamp", "mode": { "none": true } })
    );

    // The exported file matches the device.
    let file = temp_file("none.json", &exported.to_string());
    let outcome = run(&bench, &["config", "diff", path(&file)]).await;
    assert_eq!(outcome.ok().stdout, "No differences\n");

    // From none to a value, to the default, and back to none.
    let value = temp_file("value.json", r#"{ "gadget": { "mode": "slow" } }"#);
    assert_eq!(
        run(&bench, &["config", "diff", path(&value)])
            .await
            .ok()
            .stdout,
        "gadget:\n  ~ mode            (none) -> slow\n"
    );
    let default = temp_file("default.json", r#"{ "gadget": { "mode": null } }"#);
    assert_eq!(
        run(&bench, &["config", "diff", path(&default)])
            .await
            .ok()
            .stdout,
        "gadget:\n  - mode            (none) -> (default)\n"
    );
    run(&bench, &["config", "apply", path(&default), "--yes"])
        .await
        .ok();
    assert_eq!(
        bench.gadget.value.borrow().clone().unwrap().mode,
        Override::Default
    );
    let outcome = run(&bench, &["config", "diff", path(&file)]).await;
    assert_eq!(outcome.ok().stdout, "gadget:\n  + mode            (none)\n");
    run(&bench, &["config", "apply", path(&file), "--yes"])
        .await
        .ok();
    assert_eq!(
        bench.gadget.value.borrow().clone().unwrap().mode,
        Override::Value(None)
    );
    // Nothing is left to do now.
    let outcome = run(&bench, &["config", "diff", path(&file)]).await;
    assert_eq!(outcome.ok().stdout, "No differences\n");

    // A required field cannot be none in a file either.
    let bad = temp_file(
        "bad-none.json",
        r#"{ "gadget": { "level": { "none": true } } }"#,
    );
    let outcome = run(&bench, &["config", "diff", path(&bad)]).await;
    assert!(
        outcome.message().contains("gadget.level is not nullable"),
        "{}",
        outcome.message()
    );
}

#[tokio::test(flavor = "current_thread")]
async fn no_ssid_means_wifi_is_disabled_and_ssid_none_disables_it_explicitly() {
    let bench = Bench::new();
    // Disabled by default: no network name.
    let outcome = run(&bench, &["config", "wireless"]).await;
    assert!(
        outcome
            .ok()
            .stdout
            .contains("wifi_ssid             <unset>\n"),
        "{}",
        outcome.stdout
    );
    run(&bench, &["config", "wireless", "wifi_ssid=office"])
        .await
        .ok();
    let outcome = run(&bench, &["config", "wireless", "wifi_ssid=none"]).await;
    assert!(
        outcome
            .ok()
            .stdout
            .contains("wifi_ssid             <none>\n"),
        "{}",
        outcome.stdout
    );
    assert_eq!(
        bench.wireless.value.borrow().clone().unwrap().wifi_ssid,
        Override::Value(None)
    );
    let outcome = run(&bench, &["config", "wireless", "wifi_ssid=null"]).await;
    assert!(
        outcome
            .ok()
            .stdout
            .contains("wifi_ssid             <unset>\n"),
        "{}",
        outcome.stdout
    );
}

#[tokio::test(flavor = "current_thread")]
async fn a_collection_longer_than_a_page_is_followed_and_released() {
    let bench = Bench::new();
    let outcome = run(&bench, &["action", "radio", "survey"]).await;
    let stdout = outcome.ok().stdout.clone();
    // All fourteen rows, header first: the pages are one table.
    let rows = table_rows(&stdout);
    assert_eq!(rows.len(), 1 + usize::from(SURVEY), "{stdout}");
    assert_eq!(rows[1], ["net00"]);
    assert_eq!(rows[14], ["net13"]);
    assert_eq!(bench.radio.pages.get(), 3);
    // Nothing is left held on the device.
    assert_eq!(bench.radio.held.get(), 0);

    let json = run(&bench, &["-o", "json", "action", "radio", "survey"])
        .await
        .ok()
        .json();
    assert_eq!(json["format"], "records");
    assert_eq!(
        json["records"].as_array().unwrap().len(),
        usize::from(SURVEY)
    );
    assert_eq!(json["records"][13]["ssid"], "net13");
    assert_eq!(bench.radio.held.get(), 0);
}

#[tokio::test(flavor = "current_thread")]
async fn an_empty_collection_an_empty_result_and_one_record_are_shown_differently() {
    let bench = Bench::new();
    // No data: the action has no result.
    let outcome = run(&bench, &["action", "radio", "reconnect"]).await;
    assert_eq!(outcome.ok().stdout, "Done\n");
    let json = run(&bench, &["-o", "json", "action", "radio", "reconnect"])
        .await
        .ok()
        .json();
    assert_eq!(json["format"], "empty");

    // One record is one object, not a one-element collection.
    let json = run(
        &bench,
        &[
            "-o",
            "json",
            "action",
            "example",
            "configure",
            "endpoint=https://example.org",
            "enabled=true",
            "timeout_ms=5",
        ],
    )
    .await
    .ok()
    .json();
    assert_eq!(json["format"], "inline");
    assert_eq!(json["record"]["endpoint"], "https://example.org");
    assert_eq!(json.get("records"), None);
}
