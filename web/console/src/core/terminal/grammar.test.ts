import { describe, expect, it } from "vitest";
import {
  COMMANDS,
  HELP_TOPICS,
  helpText,
  parse,
  ParseError,
  UnsupportedError,
  words,
  type Assignment,
  type Command,
  type Globals,
} from "./grammar";

const command = (line: string): Command | undefined => parse(line)?.command;
const globals = (line: string): Globals | undefined => parse(line)?.globals;

const config = (section: string | undefined, assignments: Assignment[] = [], extra: { dryRun?: boolean; help?: boolean } = {}): Command => ({
  kind: "config",
  section,
  assignments,
  dryRun: false,
  help: false,
  ...extra,
});
const positional = (service: string, action?: string, args: string[] = [], help = false): Command => ({
  kind: "positional",
  service,
  action,
  args,
  help,
});

/** The lines are refused with the error and the message. */
const refused = (type: typeof ParseError | typeof UnsupportedError, cases: [string, RegExp][]): void => {
  it.each(cases)("%s", (line, message) => {
    expect(() => parse(line)).toThrow(type);
    expect(() => parse(line)).toThrow(message);
  });
};

describe("the line", () => {
  it("is nothing when it is empty", () => {
    expect(parse("")).toBeNull();
    expect(parse("   ")).toBeNull();
  });

  it("may start with the prompt word", () => {
    expect(parse("rohi status -w")).toEqual(parse("status -w"));
    expect(command("rohi")).toEqual({ kind: "help" });
    expect(command("rohi rohi reboot")).toEqual(positional("rohi", "reboot"));
  });

  it("has the commands of the browser", () => {
    for (const kind of ["clear", "connect", "disconnect"] as const) expect(command(kind)).toEqual({ kind });
  });
});

describe("global options", () => {
  it.each(["-o json info", "info -o json", "info -ojson", "info -o=json", "--output json info", "info --output=json", "system reboot -o json"])(
    "%s",
    (line) => {
      expect(globals(line)).toEqual({ output: "json" });
    },
  );

  it("default to human and take a timeout", () => {
    expect(globals("info")).toEqual({ output: "human" });
    expect(globals("info --timeout 30")).toEqual({ output: "human", timeoutS: 30 });
    expect(globals("--timeout=5 system reboot -o json")).toEqual({ output: "json", timeoutS: 5 });
  });

  it("may be repeated after the command, which wins", () => {
    expect(globals("-o json status -o human")).toEqual({ output: "human" });
  });

  refused(ParseError, [
    ["-o xml info", /`xml`.*human or json/],
    ["-o JSON info", /`JSON`/],
    ["info -o", /`--output` needs a value/],
    ["info --output=", /`--output` needs a value/],
    ["info --timeout -1", /`--timeout` needs a value/],
    ["info --timeout 1.5", /whole number/],
    ["info -o json -o json", /given twice/],
    ["-o json system reboot -o json", /given twice/],
    ["system reboot --timeout -- x", /`--timeout` needs a value/],
    ["-o json", /no command/],
    ["--", /no command/],
    ["--bogus info", /`--bogus`/],
    ["-5", /`-5`/],
    ["--version", /no version/],
    ["-V", /no version/],
    ["info --version", /unknown option `--version`/],
  ]);
});

describe("status", () => {
  const status = (service?: string, watch = false, intervalS = 2): Command => ({ kind: "status", service, watch, intervalS });

  it.each<[string, Command]>([
    ["status", status()],
    ["status wireless -w", status("wireless", true)],
    ["status --watch wireless --interval 5", status("wireless", true, 5)],
    ["status --interval=5 --watch", status(undefined, true, 5)],
    ["status -- wireless", status("wireless")],
    ["status -- -x", status("-x")],
  ])("%s", (line, expected) => {
    expect(command(line)).toEqual(expected);
  });

  refused(ParseError, [
    ["status a b", /unexpected argument `b`/],
    ["status --interval 5", /needs `--watch`/],
    ["status -w --interval", /needs a value/],
    ["status -w --interval abc", /`abc`/],
    ["status -w -w", /given twice/],
    ["status --watch=true", /takes no value/],
    ["status --wat", /unknown option `--wat`/],
    ["status -wx", /unknown option `-x`/],
    ["info wireless", /unexpected argument `wireless`/],
  ]);
});

describe("config", () => {
  it.each<[string, Command]>([
    ["config", config(undefined)],
    ["config wireless", config("wireless")],
    ["config wireless --help", config("wireless", [], { help: true })],
    ["config wireless noequals -h", config("wireless", [], { help: true })],
    [
      "config wireless --dry-run a=1 b=none c=null d=- e=",
      config(
        "wireless",
        [
          { field: "a", op: "set", value: "1" },
          { field: "b", op: "none" },
          { field: "c", op: "null" },
          { field: "d", op: "prompt" },
          { field: "e", op: "set", value: "" },
        ],
        { dryRun: true },
      ),
    ],
    // Only the exact words are special, and only the first `=` splits.
    [
      "config s a=None b=NULL c=-1 d=x=y 'e=two words'",
      config("s", [
        { field: "a", op: "set", value: "None" },
        { field: "b", op: "set", value: "NULL" },
        { field: "c", op: "set", value: "-1" },
        { field: "d", op: "set", value: "x=y" },
        { field: "e", op: "set", value: "two words" },
      ]),
    ],
    ["config s -- -x=1", config("s", [{ field: "-x", op: "set", value: "1" }])],
    ["config reset wireless", { kind: "configReset", section: "wireless", yes: false, dryRun: false }],
    ["config reset -y wireless --dry-run", { kind: "configReset", section: "wireless", yes: true, dryRun: true }],
    ["config reset reset", { kind: "configReset", section: "reset", yes: false, dryRun: false }],
    // As in clap, a sub-command is one only right after `config`.
    ["config -- reset", config("reset")],
    ["config -o json export", config("export")],
  ])("%s", (line, expected) => {
    expect(command(line)).toEqual(expected);
  });

  refused(ParseError, [
    ["config wireless ssid", /^argument 1 is not NAME=VALUE$/],
    ["config wireless =x", /^argument 1 is not NAME=VALUE$/],
    ["config wireless wifi_password= hunter2", /^argument 2 is not NAME=VALUE$/],
    ["config wireless a=1 a=2", /a is given twice/],
    ["config --dry-run", /name the section/],
    ["config wireless --dry-run", /needs FIELD=VALUE/],
    ["config wireless -y", /unknown option `-y`/],
    ["config wireless -5", /unknown option `-5`/],
    ["config reset", /name the section/],
    ["config reset a b", /unexpected argument `b`/],
    ["config connectivity url=http://h/?a&b", /not a shell/],
  ]);
});

describe("action", () => {
  const action = (service?: string, name?: string, args: Assignment[] = [], help = false): Command => ({
    kind: "action",
    service,
    action: name,
    args,
    help,
  });

  it.each<[string, Command]>([
    ["action", action()],
    ["action wireless", action("wireless")],
    ["action wireless --help", action("wireless", undefined, [], true)],
    ["action wireless scan -h", action("wireless", "scan", [], true)],
    ["action status reboot", action("status", "reboot")],
    // `none` and `null` are ordinary values of an argument.
    [
      "action s a x=none y=null z=-",
      action("s", "a", [
        { field: "x", op: "set", value: "none" },
        { field: "y", op: "set", value: "null" },
        { field: "z", op: "prompt" },
      ]),
    ],
  ])("%s", (line, expected) => {
    expect(command(line)).toEqual(expected);
  });

  refused(ParseError, [
    ["action s a value", /^argument 1 is not NAME=VALUE$/],
    ["action s a -5", /unknown option `-5`/],
    ["action s a x=1 x=2", /x is given twice/],
  ]);
});

describe("logs", () => {
  const logs = (lines = 20, follow = false): Command => ({ kind: "logs", lines, follow });

  it.each<[string, Command]>([
    ["logs", logs()],
    ["logs -n 5", logs(5)],
    ["logs -n5", logs(5)],
    ["logs -n=5", logs(5)],
    ["logs --lines 5", logs(5)],
    ["logs --lines=5 --follow", logs(5, true)],
    ["logs -fn5", logs(5, true)],
    ["logs -fn 5", logs(5, true)],
    ["logs download", { kind: "logsDownload" }],
    ["logs clear", { kind: "logsClear", yes: false }],
    ["logs clear -y", { kind: "logsClear", yes: true }],
  ])("%s", (line, expected) => {
    expect(command(line)).toEqual(expected);
  });

  refused(ParseError, [
    ["logs wireless", /download and clear/],
    ["logs -f download", /right after `logs`/],
    ["logs -nf", /`f`/],
    ["logs -n -5", /`--lines` needs a value/],
    ["logs -n ''", /whole number/],
    ["logs -n 99999999999999999999", /too large/],
    ["logs clear -n 5", /unknown option `-n`/],
    ["logs download extra", /unexpected argument `extra`/],
  ]);
});

// The fixtures of the unit tests in `tools/rohi/src/cli/positional.rs`.
describe("the positional form", () => {
  const split = (line: string) => words(line.split(" "));

  it("is a service, an action and arguments", () => {
    expect(split("example configure https://example.org true 5000")).toEqual({
      service: "example",
      action: "configure",
      args: ["https://example.org", "true", "5000"],
      help: false,
    });
    expect(split("system")).toEqual({ service: "system", args: [], help: false });
    expect(split("system reboot --help").help).toBe(true);
    expect(split("system -h").help).toBe(true);
  });

  it("ends the options at dashes", () => {
    expect(split("example set -- --odd -5 -")).toMatchObject({ action: "set", args: ["--odd", "-5", "-"] });
    expect(split("example set -- --help")).toMatchObject({ help: false, args: ["--help"] });
    expect(() => split("example -- set")).toThrow(ParseError);
  });

  it("takes negative numbers and stdin as values, other dashes as options", () => {
    expect(split("example set -5 -.5 -").args).toEqual(["-5", "-.5", "-"]);
    expect(() => split("example set --odd")).toThrow(/^unknown option.*`--`/);
    expect(() => split("example set --odd")).not.toThrow(/--odd/);
    expect(() => split("example -x")).toThrow(ParseError);
  });

  it("takes global options anywhere before dashes", () => {
    expect(parse("wireless wifi_scan -o json")).toEqual({ globals: { output: "json" }, command: positional("wireless", "wifi_scan") });
    expect(parse("--timeout 3 system -ojson reboot")).toEqual({
      globals: { output: "json", timeoutS: 3 },
      command: positional("system", "reboot"),
    });
    expect(parse("example set -o json -- -o x")).toEqual({
      globals: { output: "json" },
      command: positional("example", "set", ["-o", "x"]),
    });
    expect(() => parse("system reboot --device=ws://h:1 --color never")).toThrow(UnsupportedError);
    expect(() => parse("wireless wifi_scan --bogus")).toThrow(/unknown option/);
  });

  it("reaches a service with the name of a command after dashes", () => {
    expect(command("-- status reboot")).toEqual(positional("status", "reboot"));
    expect(command("-o json -- wireless scan")).toEqual(positional("wireless", "scan"));
  });

  it("describes an action", () => {
    expect(command("system reboot --help")).toEqual(positional("system", "reboot", [], true));
  });
});

describe("what a browser cannot do", () => {
  refused(UnsupportedError, [
    ["scan", /`connect`/],
    ["scan --duration 10", /`connect`/],
    ["-D name info", /`connect`/],
    ["info --device=name", /`connect`/],
    ["info -Dname", /`connect`/],
    ["info --psk-file key", /key files/],
    ["info --color never", /theme/],
    ["info --scan-timeout 3", /`connect`/],
    ["config export", /local file/],
    ["config diff a.json", /local file/],
    ["config apply a.json --yes", /FIELD=VALUE/],
    ["logs download -d logs", /download folder/],
    ["logs download --directory=logs", /download folder/],
    ["logs download --force", /download folder/],
    ["identity provision -", /`action identity provision NAME=-`/],
    ["identity provision -- -", /NAME=-/],
    ["help scan", /`connect`/],
    ["help config export", /local file/],
  ]);
});

describe("help", () => {
  it.each<[string, string | undefined]>([
    ["help", undefined],
    ["--help", undefined],
    ["-h", undefined],
    ["-h status", undefined],
    ["help status", "status"],
    ["help config reset", "config reset"],
    ["status wireless --help", "status"],
    ["status -wh", "status"],
    ["config --help", "config"],
    ["config reset --help", "config reset"],
    ["action -h", "action"],
    ["logs --help", "logs"],
    ["logs help", "logs"],
    ["logs help clear", "logs clear"],
    ["logs clear -h", "logs clear"],
    ["connect --help", "connect"],
  ])("%s", (line, topic) => {
    expect(command(line)).toEqual({ kind: "help", topic });
    expect(helpText(topic)).not.toBe("");
  });

  refused(ParseError, [
    ["help wireless", /`wireless`/],
    ["help logs bogus", /`logs bogus`/],
  ]);

  it("exists for every command but `scan`, and its examples parse", () => {
    for (const name of COMMANDS) if (name !== "scan") expect(HELP_TOPICS).toContain(name);
    for (const topic of HELP_TOPICS) {
      const examples = helpText(topic).split("Examples:\n")[1]?.split("\n") ?? [];
      for (const example of examples) expect(() => parse(example), example).not.toThrow();
      expect(helpText(topic)).not.toMatch(/\brohi /);
    }
    expect(() => helpText("wireless")).toThrow(ParseError);
  });
});
