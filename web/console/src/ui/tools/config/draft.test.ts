import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { ConfigFieldDescriptorSchema, EnumDescriptorSchema, Unit, ValueKind } from "../../../gen/rohi/control/v2/control_pb";
import { enumTable } from "../../../core/control/values";
import { describeEdit, plan, withoutSecrets, type Draft, type Edit } from "./draft";

const field = (id: number, name: string, kind: ValueKind, extra: { unit?: Unit; enumId?: number; secret?: boolean; optional?: boolean } = {}) =>
  create(ConfigFieldDescriptorSchema, {
    field: { id, name, kind, unit: extra.unit ?? Unit.NONE, enumId: extra.enumId ?? 0 },
    writable: true,
    secret: extra.secret ?? false,
    optional: extra.optional ?? false,
  });

const FIELDS = [
  field(1, "ssid", ValueKind.STRING, { optional: true }),
  field(2, "password", ValueKind.STRING, { optional: true, secret: true }),
  field(3, "timeout", ValueKind.U64, { unit: Unit.MS }),
  field(4, "mode", ValueKind.ENUM, { enumId: 1 }),
  field(5, "gain", ValueKind.F32),
  field(6, "key", ValueKind.BYTES),
];
const ENUMS = enumTable([create(EnumDescriptorSchema, { id: 1, variants: [{ value: 0, name: "off" }, { value: 2, name: "fast" }] })]);
const set = (text: string): Edit => ({ op: "set", text });
const operations = (draft: Draft) => plan(draft, FIELDS).mutations.map((m) => [m.fieldId, m.operation.case, m.operation.value]);

describe("plan", () => {
  it("has nothing to send without edits", () => {
    expect(plan(new Map(), FIELDS)).toEqual({ mutations: [], errors: new Map(), blocked: "" });
  });

  it("makes one typed mutation per edited field, in schema order", () => {
    expect(operations(new Map([[4, set("2")], [3, set(" 5000 ")], [1, set("")]]))).toEqual([
      [1, "stringValue", ""],
      [3, "u64Value", 5000n],
      [4, "enumValue", 2],
    ]);
  });

  it("keeps an empty text, none and the default apart", () => {
    expect(operations(new Map([[1, set("")]]))[0]?.[1]).toBe("stringValue");
    expect(operations(new Map([[1, { op: "none" }]]))[0]?.[1]).toBe("none");
    expect(operations(new Map([[1, { op: "default" }]]))[0]?.[1]).toBe("clear");
  });

  it("reports what is wrong at the field and blocks the draft", () => {
    const { errors, blocked, mutations } = plan(new Map([[3, set("soon")], [1, set("lab")]]), FIELDS);
    expect([...errors]).toEqual([[3, "Enter a whole number, zero or more"]]);
    expect(mutations.map((m) => m.fieldId)).toEqual([1]);
    expect(blocked).toBe("Correct the marked fields first.");
  });

  it("refuses numbers the wire types cannot carry", () => {
    expect(plan(new Map([[5, set("1e39")], [4, set("4294967296")]]), FIELDS).errors.size).toBe(2);
    expect(plan(new Map([[5, set("1e38")], [4, set("4294967295")]]), FIELDS).errors.size).toBe(0);
  });

  it("takes 8 changes at once and not 9", () => {
    const fields = Array.from({ length: 9 }, (_, i) => field(i + 1, `f${i}`, ValueKind.BOOL));
    const draft = new Map(fields.map((f) => [f.field!.id, set("true")]));
    expect(plan(draft, fields).blocked).toContain("at most 8 changes at once and this draft has 9");
    draft.delete(9);
    expect(plan(draft, fields).blocked).toBe("");
  });
});

describe("describeEdit", () => {
  it.each([
    [2, set("5000"), "will be set to 5000 ms"],
    [3, set("2"), "will be set to fast"],
    [0, set("lab"), "will be set to lab"],
    [0, set(""), "will be set to an empty text"],
    [5, set(""), "will be set to an empty value"],
    [0, { op: "none" }, "will be set to none"],
    [2, { op: "default" }, "will follow the firmware default"],
    [1, set("hunter2"), "will be replaced"],
    [1, { op: "none" }, "will be set to none"],
  ] as [number, Edit, string][])("field %i %o: %s", (index, edit, text) => {
    expect(describeEdit(edit, FIELDS[index]!, ENUMS)).toBe(text);
  });

  it("shows a float exactly as it is sent, with its unit", () => {
    const frequency = field(7, "frequency", ValueKind.F32, { unit: Unit.HZ });
    expect(describeEdit(set("868123456"), frequency, ENUMS)).toBe("will be set to 868123456 Hz");
    // Not a 32-bit float: the nearest one is what the device gets.
    expect(describeEdit(set("868123457"), frequency, ENUMS)).toBe("will be set to 868123456 Hz");
    expect(describeEdit(set("0.1"), frequency, ENUMS)).toBe("will be set to 0.1 Hz");
    expect(describeEdit(set("1.5"), frequency, ENUMS)).toBe("will be set to 1.5 Hz");
  });
});

describe("withoutSecrets", () => {
  it("forgets a typed secret and asks for it again instead of sending an empty one", () => {
    const draft = withoutSecrets(new Map([[1, set("lab")], [2, set("hunter2")]]), FIELDS);
    expect(draft.get(1)).toEqual(set("lab"));
    expect(draft.get(2)).toEqual(set(""));
    expect(plan(draft, FIELDS).errors.get(2)).toBe("Type the value again, or undo the edit");
  });

  it("keeps an edit that carries no secret", () => {
    expect(withoutSecrets(new Map([[2, { op: "none" }]]), FIELDS).get(2)).toEqual({ op: "none" });
  });
});
