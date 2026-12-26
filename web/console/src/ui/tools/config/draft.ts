import { create } from "@bufbuild/protobuf";
import { ConfigMutationSchema, EmptySchema, ValueKind, type ConfigFieldDescriptor, type ConfigMutation, type FieldDescriptor } from "../../../gen/rohi/control/v2/control_pb";
import { MAX_MUTATIONS } from "../../../core/control/client";
import { ParseError, parseInput, type EnumTable, type Scalar } from "../../../core/control/values";
import { sentText } from "../ValueInput";

/**
 * The one operation intended for an edited field. `none` overrides an optional field with "no value"; `default`
 * removes the override, so that the firmware default applies again.
 */
export type Edit = { op: "set"; text: string } | { op: "none" } | { op: "default" };

/** Edits by field id. A field that is not here was not touched and never becomes part of a patch. */
export type Draft = ReadonlyMap<number, Edit>;

export interface Plan {
  /** In schema order; incomplete while there are errors. */
  mutations: ConfigMutation[];
  /** What is wrong with the text of a field, by field id. */
  errors: ReadonlyMap<number, string>;
  /** Why the draft cannot be sent as one patch; empty when it can. */
  blocked: string;
}

function parse(text: string, { field, secret }: ConfigFieldDescriptor & { field: FieldDescriptor }): Scalar {
  // An empty box is what a secret looks like after it was sent: it must not become an empty password.
  if (secret && text === "") throw new ParseError("Type the value again, or undo the edit");
  const value = parseInput(text, field);
  // The encoder rejects what does not fit the wire type, with the value in its message.
  if (value.case === "f32Value" && !Number.isFinite(Math.fround(value.value))) throw new ParseError("The number is too large");
  if (value.case === "enumValue" && value.value > 0xffff_ffff) throw new ParseError("The number is too large");
  return value;
}

/** Turns a draft into the mutations of one atomic patch: exactly one for every edited field. */
export function plan(draft: Draft, fields: readonly ConfigFieldDescriptor[]): Plan {
  const mutations: ConfigMutation[] = [];
  const errors = new Map<number, string>();
  for (const config of fields) {
    const { field } = config;
    const edit = field && draft.get(field.id);
    if (!edit) continue;
    let operation: ConfigMutation["operation"];
    if (edit.op === "none") operation = { case: "none", value: create(EmptySchema) };
    else if (edit.op === "default") operation = { case: "clear", value: create(EmptySchema) };
    else {
      try {
        operation = parse(edit.text, { ...config, field });
      } catch (error) {
        if (!(error instanceof ParseError)) throw error;
        errors.set(field.id, error.message);
        continue;
      }
    }
    mutations.push(create(ConfigMutationSchema, { fieldId: field.id, operation }));
  }
  let blocked = "";
  if (draft.size > MAX_MUTATIONS) {
    blocked = `The device takes at most ${MAX_MUTATIONS} changes at once and this draft has ${draft.size}. Undo some of them and apply fewer changes at once.`;
  } else if (errors.size > 0) blocked = "Correct the marked fields first.";
  return { mutations, errors, blocked };
}

/** What will happen to a field, in words. The text of a secret is never part of it. */
export function describeEdit(edit: Edit, { field, secret }: ConfigFieldDescriptor, enums: EnumTable): string {
  if (edit.op === "none") return "will be set to none";
  if (edit.op === "default") return "will follow the firmware default";
  if (secret || !field) return "will be replaced";
  return `will be set to ${sentText(parseInput(edit.text, field), field, enums) || `an empty ${field.kind === ValueKind.STRING ? "text" : "value"}`}`;
}

/**
 * The draft after it was applied, or after its section was left or the device went away: a typed secret is forgotten,
 * its edit stays and has to be typed again. A Validate is the exception: it keeps the secret for the Apply that
 * follows, while the section stays on screen.
 */
export function withoutSecrets(draft: Draft, fields: readonly ConfigFieldDescriptor[]): Draft {
  const next = new Map(draft);
  for (const { field, secret } of fields) {
    if (secret && field && next.get(field.id)?.op === "set") next.set(field.id, { op: "set", text: "" });
  }
  return next;
}
