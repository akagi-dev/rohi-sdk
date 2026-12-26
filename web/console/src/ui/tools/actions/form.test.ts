import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
  ActionAccess,
  ActionInfoSchema,
  FieldDescriptorSchema,
  FieldValueSchema,
  GetActionSchemaResponseSchema,
  Unit,
  ValueKind,
  type FieldDescriptor,
} from "../../../gen/rohi/control/v2/control_pb";
import { enumTable } from "../../../core/control/values";
import { exactFloat } from "../ValueInput";
import { accessText, buildArgs, confirmationText, fieldText, groupActions, selectionHint, selectionOf } from "./form";

const info = (service: string, name: string, access = ActionAccess.MUTATE, extra: { secretArgs?: boolean; serviceId?: number; id?: number } = {}) =>
  create(ActionInfoSchema, { service, name, access, ...extra });
const field = (id: number, name: string, kind: ValueKind, enumId = 0) => create(FieldDescriptorSchema, { id, name, kind, enumId });
const schemaOf = (...args: FieldDescriptor[]) =>
  create(GetActionSchemaResponseSchema, {
    args,
    enums: [{ id: 1, variants: [{ value: 0, name: "2g4" }, { value: 1, name: "5g" }] }],
    selections: [{ id: 9, sizeBytes: 2, catalogServiceId: 4, catalogActionId: 7 }],
  });
const texts = (...values: [number, string][]) => new Map(values);

describe("groupActions", () => {
  const all = [info("wireless", "wifi_scan"), info("system", "reboot"), info("wireless", "set_channel")];
  const names = (query?: string) => groupActions(all, query).map((g) => [g.service, g.actions.map((a) => a.name)]);

  it("groups by service in the order of the device", () => {
    expect(names()).toEqual([["wireless", ["wifi_scan", "set_channel"]], ["system", ["reboot"]]]);
  });

  it("filters by service and action name", () => {
    expect(names("SYS")).toEqual([["system", ["reboot"]]]);
    expect(names("wireless scan")).toEqual([["wireless", ["wifi_scan"]]]);
    expect(names("nothing")).toEqual([]);
  });
});

describe("buildArgs", () => {
  it("builds every argument with the case of its kind", () => {
    const schema = schemaOf(field(1, "n", ValueKind.U64), field(2, "band", ValueKind.ENUM, 1), field(3, "text", ValueKind.STRING), field(4, "on", ValueKind.BOOL));
    const { args, errors } = buildArgs(schema, texts([1, "11"], [2, "1"], [4, "false"]));
    expect(errors.size).toBe(0);
    expect(args.map((a) => [a.fieldId, a.value.case, a.value.value])).toEqual([
      [1, "u64Value", 11n],
      [2, "enumValue", 1],
      [3, "stringValue", ""],
      [4, "boolValue", false],
    ]);
  });

  it("reports what is missing or wrong at the argument, without the text", () => {
    const schema = schemaOf(field(1, "n", ValueKind.U64), field(2, "band", ValueKind.ENUM, 1), field(3, "gain", ValueKind.F32));
    const { errors } = buildArgs(schema, texts([1, "abc"], [3, "4e38"]));
    expect([...errors]).toEqual([[1, "Enter a whole number, zero or more"], [2, "Choose a value"], [3, "The number is too large"]]);
  });

  it("needs the exact size of a bitset and of an address", () => {
    const bitset = field(1, "set", ValueKind.BYTES, 9);
    const schema = schemaOf(bitset, field(2, "key", ValueKind.ADDRESS), field(3, "raw", ValueKind.BYTES));
    expect([...buildArgs(schema, texts([1, "ff"], [2, "00"], [3, "ff"])).errors]).toEqual([
      [1, "Enter exactly 2 bytes (4 hex digits)"],
      [2, "Enter exactly 32 bytes (64 hex digits)"],
    ]);
    expect(buildArgs(schema, texts([1, "ff:00"], [2, "00".repeat(32)], [3, "ff"])).errors.size).toBe(0);
    const hint = selectionHint(selectionOf(bitset, schema)!, [info("telemetry", "catalog", ActionAccess.READ, { serviceId: 4, id: 7 })]);
    expect(hint).toContain("exactly 2 bytes");
    expect(hint).toContain("telemetry.catalog lists the entries");
  });

  it("does not take an empty secret for a value", () => {
    const schema = schemaOf(field(1, "user", ValueKind.STRING), field(2, "key", ValueKind.BYTES), field(3, "pin", ValueKind.STRING));
    expect([...buildArgs(schema, texts([2, " "], [3, "1234"]), true).errors]).toEqual([[1, "Type the value"], [2, "Type the value"]]);
    expect(buildArgs(schema, texts([1, "a"], [2, "00"], [3, "1234"]), true).errors.size).toBe(0);
    expect(buildArgs(schema, texts(), false).errors.size).toBe(0);
  });
});

describe("confirmationText", () => {
  it("states the effect and the values", () => {
    const schema = schemaOf(field(1, "channel", ValueKind.U64), field(2, "band", ValueKind.ENUM, 1), field(3, "note", ValueKind.STRING));
    const { args } = buildArgs(schema, texts([1, "11"], [2, "1"], [3, "a "]));
    expect(confirmationText(info("wireless", "set_channel"), schema, args)).toBe(
      'wireless.set_channel changes the runtime or the stored configuration of the device. Arguments: channel = 11, band = 5g, note = "a ".',
    );
  });

  it("shows a float exactly as it is sent, with its unit", () => {
    const schema = schemaOf(create(FieldDescriptorSchema, { id: 1, name: "frequency", kind: ValueKind.F32, unit: Unit.HZ }));
    const { args } = buildArgs(schema, texts([1, "868123456"]));
    expect(confirmationText(info("radio", "tune"), schema, args)).toContain("Arguments: frequency = 868123456 Hz.");
  });

  it("says more about a factory reset", () => {
    const text = confirmationText(info("system", "factory_reset", ActionAccess.PROVISION), schemaOf(), []);
    expect(text).toContain("changes what identifies or provisions the device: identity or the whole configuration storage.");
    expect(text).toContain("Configuration and identity are erased. The device does not restart by itself.");
  });

  it("never contains a secret", () => {
    const schema = schemaOf(field(1, "secret", ValueKind.STRING));
    const { args } = buildArgs(schema, texts([1, "hunter2"]));
    expect(confirmationText(info("identity", "provision", ActionAccess.PROVISION, { secretArgs: true }), schema, args)).not.toContain("hunter2");
  });
});

it("does not take an unknown access level for read only", () => {
  expect(accessText(9 as ActionAccess)).toMatchObject({ word: "unknown", tone: "err" });
});

it("shows a dash for an absent value and names an empty one", () => {
  const ssid = field(1, "ssid", ValueKind.STRING);
  const none = enumTable([]);
  expect(fieldText([], ssid, none)).toBe("-");
  expect(fieldText([create(FieldValueSchema, { fieldId: 1, value: { case: "stringValue", value: "" } })], ssid, none)).toBe("(empty)");
});

describe("exactFloat", () => {
  it.each([
    [0.1, "0.1"],
    [1.5, "1.5"],
    [868123456, "868123456"],
    [868123457, "868123456"],
    [16777217, "16777216"],
    [1e-7, "1e-7"],
    [0, "0"],
    [-2.5, "-2.5"],
  ])("%s", (value, text) => {
    expect(exactFloat(value)).toBe(text);
    // The text names the float that is sent, not a neighbour of it.
    expect(Math.fround(Number(text))).toBe(Math.fround(value));
  });

  it("differs from the seven digits of a reading where those name another float", () => {
    expect(Math.fround(Number((868123456).toPrecision(7)))).not.toBe(Math.fround(868123456));
  });
});
