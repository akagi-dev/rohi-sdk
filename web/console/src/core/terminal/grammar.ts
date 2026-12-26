import { ParseError, tokenize } from "./tokenize";

export { ParseError };

/** Valid syntax of the `rohi` CLI that a browser cannot do; the message says why and what to use instead. */
export class UnsupportedError extends Error {
  override name = "UnsupportedError";
}

export interface Globals {
  output: "human" | "json";
  /** `--timeout`: how long to wait for a device response. */
  timeoutS?: number;
}

export type Assignment =
  | { field: string; op: "set"; value: string }
  /** `FIELD=none`: a nullable field set to no value. */
  | { field: string; op: "none" }
  /** `FIELD=null`: remove the override. */
  | { field: string; op: "null" }
  /** `FIELD=-`: ask for the value with a masked prompt. */
  | { field: string; op: "prompt" };

export type Command =
  /** `topic` is always one that `helpText` knows, such as `status` or `logs clear`. */
  | { kind: "help"; topic?: string }
  | { kind: "clear" }
  | { kind: "connect" }
  | { kind: "disconnect" }
  | { kind: "info" }
  | { kind: "status"; service?: string; watch: boolean; intervalS: number }
  /** `help` only with a section: describe its fields. The assignments are empty then. */
  | { kind: "config"; section?: string; assignments: Assignment[]; dryRun: boolean; help: boolean }
  | { kind: "configReset"; section: string; yes: boolean; dryRun: boolean }
  /** `NAME=VALUE` arguments; `op` is `set` or `prompt` only. `help` without an action lists the actions, as in the CLI. */
  | { kind: "action"; service?: string; action?: string; args: Assignment[]; help: boolean }
  /** `SERVICE ACTION ARG...`: which argument a word is for is decided by the schema of the action. */
  | { kind: "positional"; service: string; action?: string; args: string[]; help: boolean }
  | { kind: "logs"; lines: number; follow: boolean }
  | { kind: "logsDownload" }
  | { kind: "logsClear"; yes: boolean };

export interface Parsed {
  globals: Globals;
  command: Command;
}

/** The first words that are commands; any other first word is the name of a service. */
export const COMMANDS: readonly string[] = [
  "help",
  "clear",
  "connect",
  "disconnect",
  "info",
  "status",
  "config",
  "action",
  "logs",
  "scan",
];

/** Commands of the CLI that are refused here, by path. */
const UNSUPPORTED: ReadonlyMap<string, string> = new Map([
  ["scan", "a page cannot scan for devices: use `connect`, the browser shows the devices nearby"],
  ["config export", "`config export` writes a local file, which this terminal cannot do: `-o json config SECTION` shows a section"],
  ["config diff", "`config diff` reads a local file, which this terminal cannot do: `config SECTION` shows what is set"],
  ["config apply", "`config apply` reads a local file, which this terminal cannot do: use `config SECTION FIELD=VALUE...`"],
]);

export interface Option {
  long: string;
  short?: string;
  /** Name of the value it takes; a flag has none. */
  value?: string;
  /** Why a browser refuses it. */
  unsupported?: string;
}

const HELP: Option = { long: "help", short: "h" };
const VERSION: Option = { long: "version", short: "V" };
const YES: Option = { long: "yes", short: "y" };
const DRY_RUN: Option = { long: "dry-run" };

/** Accepted before and after the command word. */
const GLOBAL_OPTIONS: readonly Option[] = [
  { long: "output", short: "o", value: "FORMAT" },
  { long: "timeout", value: "SECONDS" },
  {
    long: "device",
    short: "D",
    value: "DEVICE",
    unsupported: "`--device` is not available: the terminal talks to the one connected device, use `connect` to choose another",
  },
  { long: "color", value: "WHEN", unsupported: "`--color` is not available: the terminal follows the theme of the page" },
  {
    long: "scan-timeout",
    value: "SECONDS",
    unsupported: "`--scan-timeout` is not available: the browser searches for devices itself, use `connect`",
  },
  {
    long: "psk-file",
    value: "FILE",
    unsupported: "`--psk-file` is not available: a page has no key files, and a Bluetooth connection needs no key. Use `connect`",
  },
];

const SAVED = "the browser saves the files into its download folder, use `logs download` alone";

const OPTIONS: ReadonlyMap<string, readonly Option[]> = new Map([
  ["status", [{ long: "watch", short: "w" }, { long: "interval", value: "SECONDS" }]],
  ["config", [DRY_RUN]],
  ["config reset", [YES, DRY_RUN]],
  ["logs", [{ long: "lines", short: "n", value: "N" }, { long: "follow", short: "f" }]],
  [
    "logs download",
    [
      { long: "directory", short: "d", value: "DIR", unsupported: `\`--directory\` is not available: ${SAVED}` },
      { long: "force", unsupported: `\`--force\` is not available: ${SAVED}` },
    ],
  ],
  ["logs clear", [YES]],
]);

/** The options of a command (`status`, `logs clear`); of the terminal itself and of a service for any other path. */
export const optionsOf = (path: string): readonly Option[] => [...(OPTIONS.get(path) ?? []), ...GLOBAL_OPTIONS, HELP];

/** Whether `word` is an option for a command; `-` alone is a value. */
export const isOption = (word: string): boolean => word.length > 1 && word.startsWith("-");

/** Thrown where clap stops to print a static help. */
class HelpRequest {
  constructor(readonly topic: string) {}
}

/** The options given at one level of the line (the terminal, a command, a sub-command), each at most once. */
class Level {
  private readonly given = new Map<string, string>();

  /** With a `topic`, `--help` stops the parsing and shows that topic; without, it is a flag like any other. */
  constructor(
    private readonly known: readonly Option[],
    private readonly topic?: string,
  ) {}

  has(long: string): boolean {
    return this.given.has(long);
  }

  get(long: string): string | undefined {
    return this.given.get(long);
  }

  number(long: string): number | undefined {
    const text = this.given.get(long);
    if (text === undefined) return undefined;
    const value = /^\+?\d+$/.test(text) ? Number(text) : NaN;
    if (Number.isSafeInteger(value)) return value;
    const why = Number.isNaN(value) ? "expected a whole number" : "the number is too large";
    throw new ParseError(`invalid value \`${text}\` for \`--${long}\`: ${why}`);
  }

  /** Reads the option at `index` with its value and returns the index of the word after them. */
  read(words: readonly string[], index: number): number {
    const word = words[index] ?? "";
    if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const name = equals < 0 ? word.slice(2) : word.slice(2, equals);
      const option = this.find(`--${name}`, (known) => known.long === name);
      const attached = equals < 0 ? undefined : word.slice(equals + 1);
      if (option.value !== undefined) return this.readValue(option, attached, words, index);
      if (attached !== undefined) throw new ParseError(`\`--${name}\` takes no value`);
      this.set(option, "");
      return index + 1;
    }
    const letters = [...word.slice(1)];
    for (const [at, letter] of letters.entries()) {
      const option = this.find(`-${letter}`, (known) => known.short === letter);
      if (option.value !== undefined) {
        const rest = letters.slice(at + 1).join("");
        return this.readValue(option, rest === "" ? undefined : rest.replace(/^=/, ""), words, index);
      }
      this.set(option, "");
    }
    return index + 1;
  }

  private find(name: string, matches: (option: Option) => boolean): Option {
    const option = this.known.find(matches);
    if (!option) throw new ParseError(`unknown option \`${name}\``);
    if (option.unsupported !== undefined) throw new UnsupportedError(option.unsupported);
    return option;
  }

  private readValue(option: Option, attached: string | undefined, words: readonly string[], index: number): number {
    const value = attached ?? words[index + 1];
    if (value === undefined || attached === "" || (attached === undefined && isOption(value))) {
      throw new ParseError(`\`--${option.long}\` needs a value: --${option.long} ${option.value}`);
    }
    this.set(option, value);
    return attached === undefined ? index + 2 : index + 1;
  }

  private set(option: Option, value: string): void {
    if (option === HELP && this.topic !== undefined) throw new HelpRequest(this.topic);
    if (option === VERSION) throw new ParseError("the terminal has no version: `info` shows the firmware of the device");
    if (this.given.has(option.long)) throw new ParseError(`\`--${option.long}\` is given twice`);
    this.given.set(option.long, value);
  }
}

const unexpected = (word: string): ParseError => new ParseError(`unexpected argument \`${word}\``);

/** Reads the words of a command into `level` and returns those that are not options; `--` ends the options. */
function operands(level: Level, words: readonly string[], max = Infinity, refuse = unexpected): string[] {
  const out: string[] = [];
  let options = true;
  for (let index = 0; index < words.length; ) {
    const word = words[index] ?? "";
    if (options && isOption(word)) {
      if (word === "--") {
        options = false;
        index += 1;
      } else {
        index = level.read(words, index);
      }
      continue;
    }
    if (out.length >= max) throw refuse(word);
    out.push(word);
    index += 1;
  }
  return out;
}

/** Splits `NAME=VALUE` words at the first `=`; `special` are the values with a meaning of their own. */
function assignments(words: readonly string[], special: Readonly<Record<"-", "prompt">> & { none?: "none"; null?: "null" }): Assignment[] {
  const out: Assignment[] = [];
  for (const [index, word] of words.entries()) {
    const equals = word.indexOf("=");
    // The word is not repeated: it may be the value of a secret that a stray space cut off its name.
    if (equals < 1) throw new ParseError(`argument ${index + 1} is not NAME=VALUE`);
    const field = word.slice(0, equals);
    const value = word.slice(equals + 1);
    if (out.some((other) => other.field === field)) throw new ParseError(`${field} is given twice`);
    const op = value === "-" || value === "none" || value === "null" ? special[value] : undefined;
    out.push(op === undefined ? { field, op: "set", value } : { field, op });
  }
  return out;
}

interface Read {
  level: Level;
  command: Command;
}

function readHelp(words: readonly string[]): Read {
  const level = new Level(optionsOf("help"), "help");
  const topic = operands(level, words).join(" ");
  if (topic === "") return { level, command: { kind: "help" } };
  const refused = UNSUPPORTED.get(topic);
  if (refused !== undefined) throw new UnsupportedError(refused);
  if (!TOPICS.has(topic)) {
    throw new ParseError(`no help for \`${topic}\`; a service describes itself: \`SERVICE\` and \`SERVICE ACTION --help\``);
  }
  return { level, command: { kind: "help", topic } };
}

/** A command without arguments of its own. */
function readPlain(kind: "clear" | "connect" | "disconnect" | "info", words: readonly string[]): Read {
  const level = new Level(optionsOf(kind), kind);
  operands(level, words, 0);
  return { level, command: { kind } };
}

function readStatus(words: readonly string[]): Read {
  const level = new Level(optionsOf("status"), "status");
  const [service] = operands(level, words, 1);
  const watch = level.has("watch");
  const intervalS = level.number("interval");
  if (intervalS !== undefined && !watch) throw new ParseError("`--interval` needs `--watch`");
  return { level, command: { kind: "status", service, watch, intervalS: intervalS ?? 2 } };
}

function readConfig(words: readonly string[]): Read {
  // As in clap, a sub-command is one only right after `config`; later the same word is a section.
  const refused = UNSUPPORTED.get(`config ${words[0]}`);
  if (refused !== undefined) throw new UnsupportedError(refused);
  if (words[0] === "reset") {
    const level = new Level(optionsOf("config reset"), "config reset");
    const [section] = operands(level, words.slice(1), 1);
    if (section === undefined) throw new ParseError("name the section to reset: config reset SECTION");
    return { level, command: { kind: "configReset", section, yes: level.has("yes"), dryRun: level.has("dry-run") } };
  }
  const level = new Level(optionsOf("config"));
  const [section, ...rest] = operands(level, words);
  const help = level.has("help");
  const dryRun = level.has("dry-run");
  if (section === undefined) {
    if (help) throw new HelpRequest("config");
    if (dryRun) throw new ParseError("name the section to change");
  } else if (dryRun && !help && rest.length === 0) {
    throw new ParseError("--dry-run needs FIELD=VALUE to validate");
  }
  const changes = help ? [] : assignments(rest, { "-": "prompt", none: "none", null: "null" });
  return { level, command: { kind: "config", section, assignments: changes, dryRun, help } };
}

function readAction(words: readonly string[]): Read {
  const level = new Level(optionsOf("action"));
  const [service, action, ...rest] = operands(level, words);
  const help = level.has("help");
  if (service === undefined && help) throw new HelpRequest("action");
  return { level, command: { kind: "action", service, action, args: help ? [] : assignments(rest, { "-": "prompt" }), help } };
}

function readLogs(words: readonly string[]): Read {
  const [first, ...rest] = words;
  if (first === "help") return readHelp(["logs", ...rest]);
  if (first === "download") {
    const level = new Level(optionsOf("logs download"), "logs download");
    operands(level, rest, 0);
    return { level, command: { kind: "logsDownload" } };
  }
  if (first === "clear") {
    const level = new Level(optionsOf("logs clear"), "logs clear");
    operands(level, rest, 0);
    return { level, command: { kind: "logsClear", yes: level.has("yes") } };
  }
  const level = new Level(optionsOf("logs"), "logs");
  operands(level, words, 0, (word) =>
    word === "download" || word === "clear"
      ? new ParseError(`\`${word}\` must come right after \`logs\`: it takes none of its options`)
      : new ParseError(`unexpected argument \`${word}\`; the sub-commands of \`logs\` are download and clear`),
  );
  return { level, command: { kind: "logs", lines: level.number("lines") ?? 20, follow: level.has("follow") } };
}

export interface Words {
  service: string;
  action?: string;
  args: string[];
  help: boolean;
}

/**
 * Splits `SERVICE [ACTION [ARG]...]` like `positional::words` of the CLI. The errors do not repeat a word: it can be a
 * secret.
 */
export function words(tail: readonly string[]): Words {
  const [service, ...rest] = tail;
  if (service === undefined) throw new ParseError("no service given");
  const out: Words = { service, args: [], help: false };
  let options = true;
  for (const word of rest) {
    if (options && word === "--") options = false;
    else if (options && (word === "-h" || word === "--help")) out.help = true;
    // Negative numbers (`-5`, `-.5`) are values, other than for a command.
    else if (options && isOption(word) && !/^-[.\d]/.test(word)) {
      throw new ParseError("unknown option; put `--` before a value that starts with `-`");
    } else if (options && out.action === undefined) out.action = word;
    else out.args.push(word);
  }
  if (!options && out.action === undefined) {
    throw new ParseError(`\`--\` must come after the action: ${service} ACTION -- ARG...`);
  }
  return out;
}

const isGlobalOption = (word: string): boolean =>
  GLOBAL_OPTIONS.some(({ long, short }) =>
    word.startsWith("--") ? word.slice(2).split("=", 1)[0] === long : short !== undefined && word.startsWith(`-${short}`),
  );

/** Moves the global options among the words of a service, up to `--`, to `top`; returns the other words. */
function liftGlobals(top: Level, tail: readonly string[]): string[] {
  const kept: string[] = [];
  let index = 0;
  while (index < tail.length && tail[index] !== "--") {
    const word = tail[index] ?? "";
    if (isGlobalOption(word)) {
      index = top.read(tail, index);
    } else {
      kept.push(word);
      index += 1;
    }
  }
  return [...kept, ...tail.slice(index)];
}

function readPositional(tail: readonly string[]): Command {
  const { service, action, args, help } = words(tail);
  if (!help && args.includes("-")) {
    throw new UnsupportedError(
      `\`-\` reads the value from stdin, which a browser does not have: \`action ${service} ${action} NAME=-\` asks for it`,
    );
  }
  return { kind: "positional", service, action, args, help };
}

function readCommand(name: string, rest: readonly string[]): Read {
  switch (name) {
    case "help":
      return readHelp(rest);
    case "clear":
    case "connect":
    case "disconnect":
    case "info":
      return readPlain(name, rest);
    case "status":
      return readStatus(rest);
    case "config":
      return readConfig(rest);
    case "action":
      return readAction(rest);
    case "logs":
      return readLogs(rest);
    default:
      throw new UnsupportedError(UNSUPPORTED.get(name) ?? `\`${name}\` is not available in a browser`);
  }
}

/** The global options of the levels; the one nearest to the command wins. */
function globalsOf(...levels: readonly Level[]): Globals {
  const globals: Globals = { output: "human" };
  for (const level of levels) {
    const output = level.get("output");
    if (output === "human" || output === "json") globals.output = output;
    else if (output !== undefined) throw new ParseError(`invalid value \`${output}\` for \`--output\`: expected human or json`);
    const timeoutS = level.number("timeout");
    if (timeoutS !== undefined) globals.timeoutS = timeoutS;
  }
  return globals;
}

/**
 * Parses what is typed after the prompt; `null` for an empty line. A leading `rohi` is dropped, so that examples can be
 * pasted. Throws `ParseError` or `UnsupportedError`.
 */
export function parse(line: string): Parsed | null {
  const all = tokenize(line);
  if (all.length === 0) return null;
  if (all[0] === "rohi") all.shift();
  if (all.length === 0) return { globals: { output: "human" }, command: { kind: "help" } };

  const top = new Level([...GLOBAL_OPTIONS, HELP, VERSION], "");
  try {
    let index = 0;
    while (index < all.length && all[index] !== "--" && isOption(all[index] ?? "")) index = top.read(all, index);
    // After `--` even the name of a command is a service.
    const forced = all[index] === "--";
    const [first, ...rest] = all.slice(forced ? index + 1 : index);
    if (first === undefined) throw new ParseError("no command given; `help` lists the commands");
    if (forced) return { command: readPositional([first, ...rest]), globals: globalsOf(top) };
    if (!COMMANDS.includes(first)) {
      const tail = liftGlobals(top, rest);
      return { globals: globalsOf(top), command: readPositional([first, ...tail]) };
    }
    const { level, command } = readCommand(first, rest);
    return { globals: globalsOf(top, level), command };
  } catch (error) {
    if (!(error instanceof HelpRequest)) throw error;
    return { globals: { output: "human" }, command: error.topic === "" ? { kind: "help" } : { kind: "help", topic: error.topic } };
  }
}

const OVERVIEW = `Control the connected ROHI device. This is not a shell: only these commands exist.

  help [COMMAND]                    this help, or the help of a command
  connect, disconnect               choose a device, close the connection
  clear                             clear the terminal

  info                              firmware and build of the device
  status [SERVICE]                  health of the device, or one service in detail
  config [SECTION [FIELD=VALUE]...] read and change the configuration
  action [SERVICE [ACTION]]         list and run the actions of the services
  logs                              show, follow, download or clear the log

Any other word is a service of the device: \`SERVICE\` lists its actions and
\`SERVICE ACTION [ARG]...\` runs one.

Options of every command:
  -o, --output FORMAT    human (default) or json
      --timeout SECONDS  how long to wait for a device response
  -h, --help             the help of a command, a section or an action`;

const TOPICS: ReadonlyMap<string, string> = new Map([
  [
    "help",
    `Show the commands, or the help of one command.

Usage: help [COMMAND]

Examples:
  help
  help status
  help logs clear`,
  ],
  ["clear", "Clear the terminal. The history of commands is kept.\n\nUsage: clear"],
  ["connect", "Choose a device in the browser and connect to it.\n\nUsage: connect"],
  ["disconnect", "Close the connection to the device.\n\nUsage: disconnect"],
  [
    "info",
    `Show the firmware and the build of the device.

Usage: info

Examples:
  info
  -o json info`,
  ],
  [
    "status",
    `Show the health of the device and of every service, or one service in detail.

Usage: status [SERVICE] [--watch [--interval SECONDS]]

  -w, --watch             show the status again whenever something changed
      --interval SECONDS  pause between the polls of --watch (default 2)

Examples:
  status
  status wireless
  status --watch
  status connectivity --watch --interval 5
  -o json status sensors`,
  ],
  [
    "config",
    `Read and change the persistent configuration.

  config                       list the sections
  config SECTION               show a section
  config SECTION FIELD=VALUE   change fields of a section
  config SECTION --help        describe the fields of a section
  config reset SECTION         remove every override of a section

\`FIELD=VALUE\` sets an override, \`FIELD=none\` sets a nullable field to no value and
\`FIELD=null\` removes the override, so that the field follows the firmware default
again. \`FIELD=-\` asks for the value: the only way to set a secret. The changes of
one command are applied together or not at all.

      --dry-run  validate on the device without storing anything

Examples:
  config
  config wireless
  config wireless wifi_ssid=office wifi_password=-
  config wireless wifi_scan_timeout=null
  config wireless wifi_password=none
  config wireless wifi_scan_timeout=5000 --dry-run
  config wireless --help`,
  ],
  [
    "config reset",
    `Remove every override of a section: it follows the firmware defaults again.

Usage: config reset SECTION [--yes] [--dry-run]

  -y, --yes      do not ask for confirmation
      --dry-run  validate on the device without removing anything

Examples:
  config reset connectivity
  config reset connectivity --yes`,
  ],
  [
    "action",
    `List and run the actions of the services.

  action                             list all actions
  action SERVICE                     list the actions of a service
  action SERVICE ACTION [NAME=VALUE] run an action
  action SERVICE ACTION --help       describe an action

All arguments are required. \`NAME=-\` asks for the value: the only way to give a
secret. The same actions run without the word \`action\` and with the arguments in
the order the device lists them: \`SERVICE ACTION ARG...\`. Put \`--\` before a value
that starts with \`-\`.

Examples:
  action
  action wireless
  action wireless wifi_scan
  action wireless wifi_reconnect --help
  action identity provision secret=-
  wireless wifi_scan
  system reboot`,
  ],
  [
    "logs",
    `Show the latest records of the device log.

  logs           show the latest records
  logs download  save the log files kept in flash
  logs clear     remove the log history

  -n, --lines N  how many of the latest records to show first (default 20)
  -f, --follow   keep showing new records as they arrive

Examples:
  logs
  logs -n 100
  logs -n 100 -f
  logs download
  logs clear --yes`,
  ],
  [
    "logs download",
    `Save the log files the device keeps in flash. The browser puts them into its
download folder.

Usage: logs download`,
  ],
  [
    "logs clear",
    `Remove the log history of the device.

Usage: logs clear [--yes]

  -y, --yes  do not ask for confirmation

Examples:
  logs clear
  logs clear --yes`,
  ],
]);

/** The names `helpText` knows, such as `status` and `logs clear`. */
export const HELP_TOPICS: readonly string[] = [...TOPICS.keys()];

/** The static help of the terminal: the overview, or one command. */
export function helpText(topic?: string): string {
  const text = topic === undefined ? OVERVIEW : TOPICS.get(topic);
  if (text === undefined) throw new ParseError(`no help for \`${topic}\``);
  return text;
}
