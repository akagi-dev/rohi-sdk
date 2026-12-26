import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMMANDS, parse, UnsupportedError, type Command } from "./grammar";

const source = readFileSync(new URL("../../../../../tools/rohi/src/cli/args.rs", import.meta.url), "utf8");

/** Every line of the `Examples:` blocks, as the user reads it. */
function examplesOf(text: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const line of text.split("\n")) {
    if (line === "Examples:") inside = true;
    else if (inside && /^ {2}\S/.test(line)) out.push(line.trim().replace(/"(\)\])?,?$/, ""));
    else inside = false;
    if (/"(\)\])?,?$/.test(line)) inside = false;
  }
  return out;
}

/** The `rohi` command of a shell example, without what the shell does around it. */
const commandOf = (example: string): string => (example.split(" | ").at(-1) ?? "").split(" > ", 1)[0] ?? "";

const examples = examplesOf(source);

const UNSUPPORTED = [
  "rohi scan",
  "rohi scan --duration 10",
  "rohi -o json scan",
  "rohi identity provision -",
  "rohi config export config.json",
  "rohi config export > config.json",
  "rohi config diff config.json",
  "rohi config apply config.json --dry-run",
  "rohi config apply config.json",
  "rohi config apply config.json --yes",
  "rohi logs download -d ./logs",
  "rohi logs download --force",
];

describe("the examples in the help of the CLI", () => {
  it("are all found", () => {
    expect(examples.length).toBeGreaterThan(40);
    // Every block is one the extractor reads: `Examples:` alone on its line, as all of them are written today.
    expect(source.split("Examples:").length - 1).toBe(source.split("\n").filter((line) => line === "Examples:").length);
    expect(examples).toHaveLength(source.split("\n").filter((line) => /^ {2}\S.*\brohi |^ {2}rohi /.test(line)).length);
    for (const example of examples) expect(commandOf(example)).toMatch(/^rohi /);
    expect(examples).toContain("echo 'hunter2hunter2' | rohi config wireless wifi_password=-");
  });

  it("parse, except those listed as unsupported", () => {
    const unsupported = examples.filter((example) => {
      try {
        expect(parse(commandOf(example)), example).not.toBeNull();
        return false;
      } catch (error) {
        if (error instanceof UnsupportedError) return true;
        throw new Error(`\`${example}\` neither parses nor is unsupported`, { cause: error });
      }
    });
    expect(new Set(unsupported)).toEqual(new Set(UNSUPPORTED));
  });

  const action = (service?: string, name?: string, extra: Partial<Extract<Command, { kind: "action" }>> = {}): Command => ({
    kind: "action",
    service,
    action: name,
    args: [],
    help: false,
    ...extra,
  });
  const config = (section?: string, extra: Partial<Extract<Command, { kind: "config" }>> = {}): Command => ({
    kind: "config",
    section,
    assignments: [],
    dryRun: false,
    help: false,
    ...extra,
  });
  const positional = (service: string, name: string, help = false): Command => ({ kind: "positional", service, action: name, args: [], help });

  it.each<[string, Command]>([
    ["rohi info", { kind: "info" }],
    ["rohi status", { kind: "status", watch: false, intervalS: 2 }],
    ["rohi status wireless", { kind: "status", service: "wireless", watch: false, intervalS: 2 }],
    ["rohi status connectivity --watch --interval 5", { kind: "status", service: "connectivity", watch: true, intervalS: 5 }],
    ["rohi config", config()],
    ["rohi config wireless", config("wireless")],
    [
      "rohi config wireless wifi_ssid=office wifi_password=-",
      config("wireless", {
        assignments: [
          { field: "wifi_ssid", op: "set", value: "office" },
          { field: "wifi_password", op: "prompt" },
        ],
      }),
    ],
    ["rohi config wireless wifi_scan_timeout=null", config("wireless", { assignments: [{ field: "wifi_scan_timeout", op: "null" }] })],
    ["rohi config wireless wifi_password=none", config("wireless", { assignments: [{ field: "wifi_password", op: "none" }] })],
    ["rohi config wireless --help", config("wireless", { help: true })],
    ["rohi config reset connectivity --yes", { kind: "configReset", section: "connectivity", yes: true, dryRun: false }],
    ["rohi action", action()],
    ["rohi action wireless wifi_scan", action("wireless", "wifi_scan")],
    ["rohi action wireless wifi_reconnect --help", action("wireless", "wifi_reconnect", { help: true })],
    ["rohi action identity provision secret=-", action("identity", "provision", { args: [{ field: "secret", op: "prompt" }] })],
    ["rohi wireless wifi_scan", positional("wireless", "wifi_scan")],
    ["rohi system reboot", positional("system", "reboot")],
    ["rohi system reboot --help", positional("system", "reboot", true)],
    ["rohi logs", { kind: "logs", lines: 20, follow: false }],
    ["rohi logs -n 100 -f", { kind: "logs", lines: 100, follow: true }],
    ["rohi logs download", { kind: "logsDownload" }],
    ["rohi logs clear --yes", { kind: "logsClear", yes: true }],
  ])("%s", (example, expected) => {
    expect(examples).toContain(example);
    expect(parse(example)?.command).toEqual(expected);
  });

  it("are read with their output format", () => {
    expect(parse("rohi -o json logs -n 50")).toEqual({ globals: { output: "json" }, command: { kind: "logs", lines: 50, follow: false } });
  });
});

describe("the examples of the terminal", () => {
  it.each<[string, Command]>([
    [
      "config wireless wifi_ssid=ROHI-LAB --dry-run",
      {
        kind: "config",
        section: "wireless",
        assignments: [{ field: "wifi_ssid", op: "set", value: "ROHI-LAB" }],
        dryRun: true,
        help: false,
      },
    ],
    ["logs -n 20", { kind: "logs", lines: 20, follow: false }],
  ])("%s", (line, expected) => {
    expect(parse(line)?.command).toEqual(expected);
  });
});

describe("the commands of the CLI", () => {
  /** The names of the variants of an enum of `args.rs`, in the spelling of clap. */
  const variants = (name: string): string[] => {
    const body = source.split(`pub enum ${name} {\n`)[1]?.split("\n}")[0] ?? "";
    return [...body.matchAll(/^ {4}([A-Z]\w*)(?: \{|,|\()/gm)].map(([, variant]) => (variant ?? "").toLowerCase());
  };

  it("are commands here too, so that none becomes a service", () => {
    const names = variants("Command").filter((name) => name !== "external");
    expect(names).toContain("scan");
    for (const name of names) expect(COMMANDS).toContain(name);
  });

  it("have the known sub-commands", () => {
    expect(variants("ConfigAction")).toEqual(["reset", "export", "diff", "apply"]);
    expect(variants("LogsAction")).toEqual(["download", "clear"]);
  });
});
