import { create, toBinary } from "@bufbuild/protobuf";
import {
  ActionAccess,
  ActionArgSchema,
  ResultFormat,
  ValueKind,
  type ActionArg,
  type ActionInfo,
  type FieldDescriptor,
  type FieldValue,
  type GetActionSchemaResponse,
  type SelectionDescriptor,
} from "../../../gen/rohi/control/v2/control_pb";
import { ParseError, enumTable, formatValue, parseInput, type EnumTable, type MaybeScalar } from "../../../core/control/values";
import type { Tone } from "../../format";
import { sentText } from "../ValueInput";

export const actionName = (info: ActionInfo): string => `${info.service}.${info.name}`;

export interface AccessText {
  /** One word, for the badge. */
  word: string;
  tone: Tone;
  phrase: string;
  /** What running the action does, for the confirmation. */
  effect: string;
}

const ACCESS: Partial<Record<ActionAccess, AccessText>> = {
  [ActionAccess.READ]: { word: "read", tone: "ok", phrase: "read only", effect: "reads the device and changes nothing" },
  [ActionAccess.MUTATE]: {
    word: "mutate",
    tone: "warn",
    phrase: "changes the device",
    effect: "changes the runtime or the stored configuration of the device",
  },
  [ActionAccess.PROVISION]: {
    word: "provision",
    tone: "err",
    phrase: "provisions the device",
    effect: "changes what identifies or provisions the device: identity or the whole configuration storage",
  },
};

export const accessText = (access: ActionAccess): AccessText =>
  ACCESS[access] ?? { word: "unknown", tone: "err", phrase: "may change the device", effect: "may change the device: its access level is not known to the Console" };

const FORMAT: Partial<Record<ResultFormat, string>> = {
  [ResultFormat.EMPTY]: "no data, only whether it was accepted",
  [ResultFormat.INLINE]: "one record of values",
  [ResultFormat.RECORDS]: "a list of records",
  [ResultFormat.FEED]: "one page of a source that keeps changing",
  [ResultFormat.STREAM]: "files to download",
};

export const formatText = (format: ResultFormat): string => FORMAT[format] ?? "not known to the Console";

export interface ActionGroup {
  service: string;
  actions: ActionInfo[];
}

/** The actions by service, in the order of the device. Every word of `query` must occur in `service.action`. */
export function groupActions(actions: readonly ActionInfo[], query = ""): ActionGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const groups = new Map<string, ActionInfo[]>();
  for (const info of actions) {
    const name = actionName(info).toLowerCase();
    if (!words.every((word) => name.includes(word))) continue;
    const group = groups.get(info.service);
    if (group) group.push(info);
    else groups.set(info.service, [info]);
  }
  return [...groups].map(([service, list]) => ({ service, actions: list }));
}

/** The catalog a bytes argument is a bitset over, if it is one. */
export const selectionOf = (field: FieldDescriptor, schema: GetActionSchemaResponse): SelectionDescriptor | undefined =>
  field.kind === ValueKind.BYTES && field.enumId !== 0 ? schema.selections.find((s) => s.id === field.enumId) : undefined;

export function selectionHint(selection: SelectionDescriptor, actions: readonly ActionInfo[]): string {
  const catalog = actions.find((a) => a.serviceId === selection.catalogServiceId && a.id === selection.catalogActionId);
  return (
    `A set of entries, one bit each: exactly ${selection.sizeBytes} bytes (${selection.sizeBytes * 2} hex digits), lowest bit of the first byte first. ` +
    `All zeros selects nothing, all ones everything.${catalog ? ` ${actionName(catalog)} lists the entries.` : ""}`
  );
}

const ADDRESS_BYTES = 32;

export interface BuiltArgs {
  args: ActionArg[];
  /** What is wrong, by argument id. It never repeats what was typed. */
  errors: ReadonlyMap<number, string>;
}

/**
 * The typed arguments of the texts in the form, in schema order. The action may only run when `errors` is empty.
 * With `secret` an empty text or byte string is an error: the confirmation could not show that it is empty.
 */
export function buildArgs(schema: GetActionSchemaResponse, texts: ReadonlyMap<number, string>, secret = false): BuiltArgs {
  const args: ActionArg[] = [];
  const errors = new Map<number, string>();
  for (const field of schema.args) {
    try {
      const value = parseInput(texts.get(field.id) ?? "", field);
      const size = selectionOf(field, schema)?.sizeBytes ?? (field.kind === ValueKind.ADDRESS ? ADDRESS_BYTES : undefined);
      if (value.case === "bytesValue" && size !== undefined && value.value.length !== size) {
        throw new ParseError(`Enter exactly ${size} bytes (${size * 2} hex digits)`);
      }
      if (secret && (value.case === "stringValue" || value.case === "bytesValue") && value.value.length === 0) throw new ParseError("Type the value");
      const arg = create(ActionArgSchema, { fieldId: field.id, value });
      // The encoder refuses numbers outside f32 and u32, with the number in its message.
      toBinary(ActionArgSchema, arg);
      args.push(arg);
    } catch (error) {
      errors.set(field.id, error instanceof ParseError ? error.message : "The value is out of range");
    }
  }
  return { args, errors };
}

/** A returned value for display: a dash when the device left it out, which is not the same as an empty text. */
export function fieldText(values: readonly FieldValue[], field: FieldDescriptor, enums: EnumTable): string {
  const found = values.find((v) => v.fieldId === field.id)?.value;
  if (!found || found.case === undefined) return "-";
  return formatValue(found, field, enums) || "(empty)";
}

const quoted = (value: MaybeScalar, field: FieldDescriptor, enums: EnumTable): string => {
  const text = sentText(value, field, enums);
  return value.case === "stringValue" ? `"${text}"` : text || "(empty)";
};

/** What is about to happen, asked before anything that is not read-only. Secret arguments are never part of it. */
export function confirmationText(info: ActionInfo, schema: GetActionSchemaResponse, args: readonly ActionArg[]): string {
  const parts = [`${actionName(info)} ${accessText(info.access).effect}.`];
  // The one action known by name, only to say more about it.
  if (info.name === "factory_reset") parts.push("Configuration and identity are erased. The device does not restart by itself.");
  if (info.secretArgs) parts.push("Its arguments are secret and are not shown here.");
  else if (args.length > 0) {
    const enums = enumTable(schema.enums);
    const values = schema.args.flatMap((field) => {
      const arg = args.find((a) => a.fieldId === field.id);
      return arg ? [`${field.name} = ${quoted(arg.value, field, enums)}`] : [];
    });
    parts.push(`Arguments: ${values.join(", ")}.`);
  }
  return parts.join(" ");
}
