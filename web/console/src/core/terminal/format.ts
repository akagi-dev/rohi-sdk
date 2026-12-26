import { blake2b } from "@noble/hashes/blake2.js";
import {
  ActionAccess,
  DeviceHealth,
  IssueSeverity,
  ResultFormat,
  ServiceHealth,
  Unit,
  ValueKind,
  type ActionInfo,
  type ConfigSectionInfo,
  type EnumDescriptor,
  type FeedPage,
  type FieldDescriptor,
  type FieldValue,
  type GetActionSchemaResponse,
  type GetConfigSchemaResponse,
  type GetServicesStatusResponse,
  type SelectionDescriptor,
  type ServiceStatusSummary,
} from "../../gen/rohi/control/v2/control_pb";
import { enumTable, formatValue, toHex, unitLabel, type EnumTable, type MaybeScalar } from "../control/values";
import { wallText, type LogRecord } from "../logs/line";
import type { ConfigView, Identity, ServiceView } from "../session/session";

/**
 * What the terminal prints: the text of `tools/rohi/src/format.rs` and the documents of `cli/dto.rs`. Everything comes
 * from the schemas of the device; nothing here knows a section, a service or an action by name.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Body = { [key: string]: Json };

/** The version of every JSON document, the one of the CLI. */
const SCHEMA_VERSION = 1;

// C0, DEL and C1 controls, the line and paragraph separators, and the characters that change the direction of the text.
const SPECIAL = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;
/** What `JSON.stringify` leaves as it is; the newlines in its output are the layout of the document. */
const SPECIAL_IN_JSON = /[\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;
const SHORT: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };
const hex = (char: string, digits: number): string => char.charCodeAt(0).toString(16).padStart(digits, "0");

/**
 * Text of the device as one line that cannot pass for anything else: a network name with a newline in it would
 * otherwise print a line of its own that reads like the prompt.
 */
export const escapeText = (text: string): string =>
  text.replace(SPECIAL, (char) => SHORT[char] ?? (char < "\u0100" ? `\\x${hex(char, 2)}` : `\\u{${hex(char, 4)}}`));

/** One document: indented, or on one line where many follow each other. */
export const document = (body: Body, line = false): string =>
  JSON.stringify({ schema_version: SCHEMA_VERSION, ...body }, null, line ? undefined : 2).replace(SPECIAL_IN_JSON, (char) => `\\u${hex(char, 4)}`);

// -- layout --------------------------------------------------------------------------------------------------------

/** Rows of cells, the columns padded to the widest cell and two spaces apart. A cell can be any text of the device. */
function columns(raw: readonly (readonly string[])[]): string {
  const rows = raw.map((row) => row.map(escapeText));
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, at) => (widths[at] = Math.max(widths[at] ?? 0, cell.length)));
  return rows.map((row) => row.map((cell, at) => cell.padEnd((widths[at] ?? 0) + 2)).join("").trimEnd()).join("\n");
}

export const table = (headers: readonly string[], rows: readonly (readonly string[])[]): string => columns([headers, ...rows]);

const indented = (rows: readonly (readonly string[])[]): string => columns(rows).replace(/^/gm, "  ");

/** A duration as `2h 14m`, `34s` or `120ms`. */
export function duration(ms: number | bigint): string {
  const seconds = Math.floor(Number(ms) / 1000);
  if (seconds === 0) return `${ms}ms`;
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  return `${Math.floor(seconds / 86_400)}d ${Math.floor((seconds % 86_400) / 3600)}h`;
}

// -- names ---------------------------------------------------------------------------------------------------------

/** The lower-case name of an enum value of the protocol, as the CLI writes it. */
const nameIn =
  (names: Record<number, string | undefined>) =>
  (value: number): string =>
    (value === 0 ? undefined : names[value]?.toLowerCase()) ?? "unrecognized";

const accessName = nameIn(ActionAccess);
const formatName = nameIn(ResultFormat);
const kindName = nameIn(ValueKind);
const severityName = nameIn(IssueSeverity);
const deviceHealthName = nameIn(DeviceHealth);
const serviceHealthName = (health: ServiceHealth): string => (health === ServiceHealth.UNKNOWN ? "unknown" : nameIn(ServiceHealth)(health));

/** The names the CLI gives the units in JSON, where they differ from what a screen shows. */
const ASCII_UNITS: Partial<Record<Unit, string>> = {
  [Unit.DEGREES]: "deg",
  [Unit.CELSIUS]: "C",
  [Unit.MICROGRAMS_PER_CUBIC_METER]: "ug/m3",
  [Unit.MICROSIEVERTS_PER_HOUR]: "uSv/h",
  [Unit.OHMS]: "ohm",
};
const unitName = (unit: Unit): string => ASCII_UNITS[unit] ?? unitLabel(unit);

/** A 64-bit number: a JSON number while it is exact, otherwise its digits. */
const integer = (value: bigint): Json => (Number.isSafeInteger(Number(value)) ? Number(value) : String(value));

/** The shortest decimal that is this f32, not its expansion as a double. */
function float(value: number): Json {
  if (!Number.isFinite(value)) return null;
  for (let digits = 1; digits < 9; digits++) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === Math.fround(value)) return short;
  }
  return Number(value.toPrecision(9));
}

function valueJson(value: MaybeScalar, field: FieldDescriptor | undefined, enums: EnumTable): Json {
  switch (value.case) {
    case undefined:
      return null;
    case "i64Value":
    case "u64Value":
      return integer(value.value);
    case "f32Value":
      return float(value.value);
    case "bytesValue":
      return toHex(value.value);
    case "enumValue":
      return enums.get(field?.enumId ?? -1)?.variants.find((variant) => variant.value === value.value)?.name ?? `#${value.value}`;
    default:
      return value.value;
  }
}

/** Values keyed by the name of their field. */
function valuesJson(values: readonly FieldValue[], fields: readonly FieldDescriptor[], enums: EnumTable): Json {
  return Object.fromEntries(
    values.map((entry) => {
      const field = fields.find(({ id }) => id === entry.fieldId);
      return [field?.name ?? `#${entry.fieldId}`, valueJson(entry.value, field, enums)];
    }),
  );
}

const unitsJson = (fields: readonly FieldDescriptor[]): Json =>
  Object.fromEntries(fields.filter((field) => unitName(field.unit) !== "").map((field) => [field.name, unitName(field.unit)]));

// -- schemas -------------------------------------------------------------------------------------------------------

/** The bitset a bytes field of an action is, if it is one. */
export const selectionOf = (field: FieldDescriptor, selections: readonly SelectionDescriptor[]): SelectionDescriptor | undefined =>
  field.kind === ValueKind.BYTES ? selections.find(({ id }) => id === field.enumId) : undefined;

/** The names an enum field accepts. */
export const variantsOf = (field: FieldDescriptor, enums: readonly EnumDescriptor[]): string[] =>
  field.kind === ValueKind.ENUM ? (enums.find(({ id }) => id === field.enumId)?.variants.map(({ name }) => name) ?? []) : [];

function fieldJson(field: FieldDescriptor, enums: readonly EnumDescriptor[], selections: readonly SelectionDescriptor[] = []): Body {
  const selection = selectionOf(field, selections);
  return {
    id: field.id,
    name: field.name,
    kind: kindName(field.kind),
    unit: unitName(field.unit),
    variants: variantsOf(field, enums),
    selection: selection
      ? { size_bytes: selection.sizeBytes, catalog_service_id: selection.catalogServiceId, catalog_action_id: selection.catalogActionId }
      : null,
  };
}

/** The type of a field as the help shows it: `u64 ms`, `enum (dhcp|static)`. */
function fieldType(field: FieldDescriptor, enums: readonly EnumDescriptor[], selections: readonly SelectionDescriptor[] = []): string {
  const kind = selectionOf(field, selections) ? "bitset: names, all or none" : kindName(field.kind);
  const variants = variantsOf(field, enums);
  return [kind, variants.length > 0 ? `(${variants.join("|")})` : "", unitLabel(field.unit)].filter(Boolean).join(" ");
}

// -- device and status ---------------------------------------------------------------------------------------------

const deviceJson = ({ firmware, board, build }: Identity): Body => ({ firmware, board, build });
const deviceRows = ({ firmware, build }: Identity): string[][] => [
  ["Firmware:", firmware],
  ["Build:", build],
];

export interface View {
  text: string;
  body: Body;
}

export const infoView = (device: Identity): View => ({ text: columns(deviceRows(device)), body: { device: deviceJson(device) } });

const summaryJson = (service: ServiceStatusSummary): Body => ({
  id: service.serviceId,
  service: service.name,
  version: service.version,
  health: serviceHealthName(service.health),
  revision: service.revision,
});

export function summaryView(device: Identity, status: GetServicesStatusResponse, sensorId: string | null): View {
  const head = [
    ...(sensorId === null ? [] : [["SensorId:", sensorId]]),
    ...deviceRows(device),
    ["Uptime:", duration(status.uptimeMs)],
    ["Health:", deviceHealthName(status.health)],
  ];
  const rows = status.services.map(({ name, health }) => [name, health === ServiceHealth.UNKNOWN ? "-" : serviceHealthName(health)]);
  return {
    text: `${columns(head)}\n\n${table(["SERVICE", "HEALTH"], rows)}`,
    body: {
      device: deviceJson(device),
      sensor_id: sensorId,
      uptime_ms: integer(status.uptimeMs),
      health: deviceHealthName(status.health),
      services: status.services.map(summaryJson),
    },
  };
}

/** Codes below 256 belong to the SDK and are not listed by the schema of a service. */
const BUILTIN_ISSUES: Record<number, string> = { 1: "startup_failed" };

export function serviceView({ schema, summary, status }: ServiceView): View {
  const enums = enumTable(schema.enums);
  const issues = status.issues.map((issue) => ({
    severity: severityName(issue.severity),
    id: issue.code,
    code: schema.issues.find(({ code }) => code === issue.code)?.name ?? BUILTIN_ISSUES[issue.code] ?? `code_${issue.code}`,
    age_ms: issue.ageMs,
  }));
  const values = status.fields.map((entry) => {
    const field = schema.fields.find(({ id }) => id === entry.fieldId);
    return field ? [field.name, formatValue(entry.value, field, enums)] : [`#${entry.fieldId}`, String(valueJson(entry.value, field, enums))];
  });
  const parts = [
    columns([
      ["Service:", summary.name],
      ["Health:", serviceHealthName(summary.health)],
    ]),
  ];
  if (values.length > 0) parts.push(columns(values));
  if (issues.length > 0) {
    parts.push(`Issues:\n${indented(issues.map(({ severity, code, age_ms }) => [severity.toUpperCase(), code, `(${duration(age_ms)})`]))}`);
  }
  return {
    text: parts.join("\n\n"),
    body: { service: summaryJson(summary), values: valuesJson(status.fields, schema.fields, enums), units: unitsJson(schema.fields), issues },
  };
}

// -- configuration -------------------------------------------------------------------------------------------------

const sectionJson = ({ id, name, version }: ConfigSectionInfo): Body => ({ id: integer(id), name, version });

export const sectionsView = (sections: readonly ConfigSectionInfo[]): View => ({
  text:
    sections.length === 0
      ? "The device has no configuration sections"
      : table(["SECTION", "VERSION"], sections.map(({ name, version }) => [name, String(version)])),
  body: { sections: sections.map(sectionJson) },
});

/**
 * The effective values of a section. A secret that is set is `<redacted>`; a field without a value is `<unset>`, or
 * `<none>` when it was set to no value. The mark tells an override from a firmware default.
 */
export function configView(info: ConfigSectionInfo, { schema, values }: ConfigView, restartRequired = false): View {
  const enums = enumTable(schema.enums);
  const fields = schema.fields.flatMap(({ field }) => (field ? [field] : []));
  const overridden = (id: number) => values.overridden.includes(id);
  const json: Body = {};
  const rows = fields.map((field) => {
    const state = values.effective.find(({ fieldId }) => fieldId === field.id)?.state;
    const mark = overridden(field.id) ? "(overridden)" : "(default)";
    if (state === undefined || state.case === undefined) {
      json[field.name] = null;
      return [field.name, overridden(field.id) ? "<none>" : "<unset>", mark];
    }
    if (state.case === "redacted") {
      json[field.name] = { secret: true };
      return [field.name, "<redacted>", mark];
    }
    json[field.name] = valueJson(state, field, enums);
    return [field.name, formatValue(state, field, enums), mark];
  });
  return {
    text: columns(rows) + (restartRequired ? `\n\n${RESTART}` : ""),
    body: {
      section: { ...sectionJson(info), version: values.version },
      values: json,
      overridden: fields.filter(({ id }) => overridden(id)).map(({ name }) => name),
      ...(restartRequired ? { restart_required: true } : {}),
    },
  };
}

const RESTART = "A restart is required for the change to take effect";

/** What a dry run or a reset answered. */
export const appliedView = (section: string, restartRequired: boolean, dryRun: boolean, done: string): View => ({
  text: dryRun ? `\`${escapeText(section)}\` is valid; nothing was changed` : `\`${escapeText(section)}\` ${done}${restartRequired ? `\n${RESTART}` : ""}`,
  body: { section, restart_required: restartRequired, dry_run: dryRun },
});

export function configHelp(info: ConfigSectionInfo, schema: GetConfigSchemaResponse): View {
  const rows = schema.fields.flatMap(({ field, secret, optional, writable }) =>
    field
      ? [[field.name, [fieldType(field, schema.enums), secret && "secret", optional && "nullable", !writable && "read-only"].filter(Boolean).join(", ")]]
      : [],
  );
  const name = escapeText(info.name);
  const special = [["FIELD=null", "clear the override and use the field default"]];
  if (schema.fields.some(({ optional }) => optional)) special.unshift(["FIELD=none", "set a nullable field to no value, whatever the default is"]);
  if (schema.fields.some(({ secret }) => secret)) special.push(["SECRET=-", "ask for the secret with a hidden prompt"]);
  return {
    text: [
      `Usage:\n  config ${name} [FIELD=VALUE...]`,
      `Fields:\n${indented(rows)}`,
      `Special values:\n${indented(special)}`,
      `Without FIELD=VALUE the effective configuration is shown: the defaults of the\nfirmware with your overrides applied. \`config reset ${name}\` removes\nall overrides.`,
    ].join("\n\n"),
    body: {
      section: sectionJson(info),
      fields: schema.fields.flatMap(({ field, writable, secret, optional }) => (field ? [{ field: fieldJson(field, schema.enums), writable, secret, optional }] : [])),
    },
  };
}

// -- actions -------------------------------------------------------------------------------------------------------

/** How the arguments are written: `action SERVICE ACTION NAME=VALUE...` or `SERVICE ACTION VALUE...`. */
export type Syntax = "named" | "positional";

const actionJson = (info: ActionInfo): Body => ({
  service_id: info.serviceId,
  service: info.service,
  id: info.id,
  name: info.name,
  access: accessName(info.access),
  secret_args: info.secretArgs,
  format: formatName(info.resultFormat),
});

export const actionsView = (actions: readonly ActionInfo[]): View => ({
  text:
    actions.length === 0
      ? "The device offers no actions"
      : table(["SERVICE", "ACTION", "ACCESS"], actions.map((info) => [info.service, info.name, accessName(info.access)])),
  body: { actions: actions.map(actionJson) },
});

/** The actions of one service with their arguments, in the order they are given when written without `action`. */
export function serviceActionsView(service: string, actions: readonly { info: ActionInfo; schema: GetActionSchemaResponse }[], syntax: Syntax): View {
  const rows = actions.map(({ info, schema }) => [info.name, schema.args.map(({ name }) => name).join(", ") || "-", accessName(info.access)]);
  const name = escapeText(service);
  const usage = `Usage:\n  ${name} ACTION [ARG]...\n  ${name} ACTION --help\n\n`;
  return {
    text: (syntax === "positional" ? usage : "") + table(["ACTION", "ARGS", "ACCESS"], rows),
    body: { actions: actions.map(({ info }) => actionJson(info)) },
  };
}

export function actionHelp(info: ActionInfo, schema: GetActionSchemaResponse, syntax: Syntax): View {
  const named = syntax === "named";
  const path = escapeText(`${info.service} ${info.name}`);
  const argNames = schema.args.map(({ name }) => escapeText(name));
  const type = (field: FieldDescriptor) => fieldType(field, schema.enums, schema.selections);
  const parts = [["Usage:\n ", named ? "action" : "", path, ...argNames.map((name) => (named ? `${name}=VALUE` : `<${name}>`))].filter(Boolean).join(" ")];
  if (schema.args.length > 0) {
    const rows = schema.args.map((field) => [field.name, `${type(field)}${info.secretArgs ? ", secret" : ""}`]);
    parts.push(`Arguments (all required${named ? "" : ", in this order"}):\n${indented(rows)}`);
    if (info.secretArgs) {
      const asked = `action ${path} ${argNames.map((name) => `${name}=-`).join(" ")}`;
      parts.push(`Secrets are never put on the command line: \`${asked}\` asks for the values.`);
    }
  }
  if (schema.results.length > 0) parts.push(`Results (one record each):\n${indented(schema.results.map((field) => [field.name, type(field)]))}`);
  parts.push(`Access: ${accessName(info.access)}`);
  const fields = (list: readonly FieldDescriptor[]) => list.map((field) => fieldJson(field, schema.enums, schema.selections));
  return { text: parts.join("\n\n"), body: { action: actionJson(info), args: fields(schema.args), results: fields(schema.results) } };
}

export const emptyView: View = { text: "Done", body: { format: "empty" } };

export function inlineView(record: readonly FieldValue[], schema: GetActionSchemaResponse): View {
  const enums = enumTable(schema.enums);
  const lines = schema.results.flatMap((field) => {
    const entry = record.find(({ fieldId }) => fieldId === field.id);
    return entry ? [escapeText(`${field.name}: ${formatValue(entry.value, field, enums)}`)] : [];
  });
  return {
    text: lines.join("\n"),
    body: { format: "inline", record: valuesJson(record, schema.results, enums), units: unitsJson(schema.results) },
  };
}

export function recordsView(records: readonly (readonly FieldValue[])[], schema: GetActionSchemaResponse): View {
  const enums = enumTable(schema.enums);
  const rows = records.map((record) =>
    schema.results.map((field) => {
      const entry = record.find(({ fieldId }) => fieldId === field.id);
      return entry ? formatValue(entry.value, field, enums) : "-";
    }),
  );
  return {
    text: rows.length === 0 ? "No results" : table(schema.results.map(({ name }) => name.toUpperCase()), rows),
    body: { format: "records", records: records.map((record) => valuesJson(record, schema.results, enums)), units: unitsJson(schema.results) },
  };
}

/** A feed page: a line of metadata, then the lines of the data, indented so that none reads like the prompt. */
export function feedView(page: FeedPage): View {
  const { session, cursor, oldestSequence, newestSequence, reset, gap, data } = page;
  const head = `# session=${session} cursor=${cursor} oldest_sequence=${oldestSequence} newest_sequence=${newestSequence} reset=${reset} gap=${gap}`;
  const text = new TextDecoder().decode(data).replace(/\n$/, "");
  return {
    text: text === "" ? head : [head, ...text.split("\n").map((line) => `  ${escapeText(line)}`)].join("\n"),
    body: {
      format: "feed",
      session,
      cursor: integer(cursor),
      oldest_sequence: integer(oldestSequence),
      newest_sequence: integer(newestSequence),
      reset,
      gap: integer(gap),
      data: toHex(data),
    },
  };
}

// -- log -----------------------------------------------------------------------------------------------------------

export const logBody = (session: number, records: readonly LogRecord[]): Body => ({
  session,
  records: records.map((record) => ({
    sequence: integer(record.sequence),
    uptime_ms: integer(record.monotonicMs),
    time: wallText(record.wallTime),
    level: record.level,
    target: record.target,
    message: record.message,
    truncated: record.truncated,
  })),
});

// -- SS58 ----------------------------------------------------------------------------------------------------------

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const ADDRESS_LEN = 32;
const CHECKSUM_LEN = 2;
/** The address format of Robonomics accounts, which the CLI shows. */
const ROBONOMICS = 32;

const checksum = (body: Uint8Array): Uint8Array =>
  blake2b(Uint8Array.of(...new TextEncoder().encode("SS58PRE"), ...body)).slice(0, CHECKSUM_LEN);

/** The SS58 address of a public key. `format` is below 64. */
export function toSs58(key: Uint8Array, format = ROBONOMICS): string {
  const body = Uint8Array.of(format, ...key);
  const bytes = Uint8Array.of(...body, ...checksum(body));
  let rest = BigInt(`0x${toHex(bytes)}`);
  let out = "";
  for (; rest > 0n; rest /= 58n) out = ALPHABET.charAt(Number(rest % 58n)) + out;
  return "1".repeat(bytes.findIndex((byte) => byte !== 0)) + out;
}

/** The public key of an SS58 address of any format; `null` when it is not one. */
export function fromSs58(text: string): Uint8Array | null {
  let value = 0n;
  // No address is longer; a longer text is not worth the arithmetic.
  if (text === "" || text.length > 50) return null;
  for (const char of text) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) return null;
    value = value * 58n + BigInt(digit);
  }
  const hex = value.toString(16);
  const digits = (hex.length % 2 === 0 ? hex : `0${hex}`).match(/../g) ?? [];
  const zeros = /^1*/.exec(text)?.[0].length ?? 0;
  const bytes = Uint8Array.from([...Array<number>(zeros).fill(0), ...digits.map((pair) => parseInt(pair, 16))]);
  const prefix = (bytes[0] ?? 0) < 64 ? 1 : 2;
  if ((bytes[0] ?? 0) > 127 || bytes.length !== prefix + ADDRESS_LEN + CHECKSUM_LEN) return null;
  const body = bytes.slice(0, -CHECKSUM_LEN);
  return toHex(checksum(body)) === toHex(bytes.slice(-CHECKSUM_LEN)) ? body.slice(prefix) : null;
}
