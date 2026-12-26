import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { EnumDescriptorSchema, EnumVariantSchema, FieldDescriptorSchema, Unit, ValueKind } from "../../gen/rohi/control/v2/control_pb";
import { editText, enumTable, formatValue, fromHex, parseInput, ParseError, toHex } from "./values";

const field = (kind: ValueKind, extra: Partial<{ unit: Unit; enumId: number }> = {}) =>
  create(FieldDescriptorSchema, { id: 1, name: "f", kind, ...extra });

describe("parseInput bounds", () => {
  it("refuses a float outside 32 bits and an enum number outside u32", () => {
    expect(() => parseInput("1e39", field(ValueKind.F32))).toThrow("too large");
    expect(parseInput("3.4e38", field(ValueKind.F32))).toEqual({ case: "f32Value", value: 3.4e38 });
    expect(() => parseInput("4294967296", field(ValueKind.ENUM))).toThrow("too large");
    expect(parseInput("4294967295", field(ValueKind.ENUM))).toEqual({ case: "enumValue", value: 4294967295 });
  });
});

describe("parseInput", () => {
  it("parses booleans", () => {
    expect(parseInput("On", field(ValueKind.BOOL))).toEqual({ case: "boolValue", value: true });
    expect(parseInput("0", field(ValueKind.BOOL))).toEqual({ case: "boolValue", value: false });
    expect(() => parseInput("maybe", field(ValueKind.BOOL))).toThrow(ParseError);
  });

  it("keeps 64-bit integers exact and refuses overflow", () => {
    expect(parseInput("9223372036854775807", field(ValueKind.I64))).toEqual({ case: "i64Value", value: 9223372036854775807n });
    expect(parseInput("-5", field(ValueKind.I64))).toEqual({ case: "i64Value", value: -5n });
    expect(() => parseInput("9223372036854775808", field(ValueKind.I64))).toThrow(/64 bits/);
    expect(parseInput("18446744073709551615", field(ValueKind.U64))).toEqual({ case: "u64Value", value: 18446744073709551615n });
    expect(() => parseInput("-1", field(ValueKind.U64))).toThrow(ParseError);
    expect(() => parseInput("1.5", field(ValueKind.I64))).toThrow(ParseError);
  });

  it("parses floats and refuses non-numbers", () => {
    expect(parseInput("2.5", field(ValueKind.F32))).toEqual({ case: "f32Value", value: 2.5 });
    expect(() => parseInput("", field(ValueKind.F32))).toThrow(ParseError);
    expect(() => parseInput("NaN", field(ValueKind.F32))).toThrow(ParseError);
  });

  it("keeps a string exactly as typed", () => {
    expect(parseInput("  a b ", field(ValueKind.STRING))).toEqual({ case: "stringValue", value: "  a b " });
  });

  it("parses hex bytes and addresses", () => {
    expect(parseInput("de:ad be", field(ValueKind.BYTES))).toEqual({ case: "bytesValue", value: Uint8Array.of(0xde, 0xad, 0xbe) });
    expect(() => parseInput("abc", field(ValueKind.ADDRESS))).toThrow(/even/);
    expect(() => parseInput("zz", field(ValueKind.BYTES))).toThrow(ParseError);
  });

  it("parses an enum choice and refuses text", () => {
    expect(parseInput("3", field(ValueKind.ENUM, { enumId: 1 }))).toEqual({ case: "enumValue", value: 3 });
    expect(() => parseInput("open", field(ValueKind.ENUM))).toThrow(ParseError);
  });

  it("refuses a kind it does not know", () => {
    expect(() => parseInput("1", field(ValueKind.UNSPECIFIED))).toThrow(/not supported/);
  });
});

describe("formatValue", () => {
  const enums = enumTable([
    create(EnumDescriptorSchema, { id: 1, variants: [create(EnumVariantSchema, { value: 2, name: "protected" })] }),
  ]);

  it("names enum variants and marks unknown ones", () => {
    const f = field(ValueKind.ENUM, { enumId: 1 });
    expect(formatValue({ case: "enumValue", value: 2 }, f, enums)).toBe("protected");
    expect(formatValue({ case: "enumValue", value: 9 }, f, enums)).toBe("unknown (9)");
  });

  it("adds the unit and trims float noise", () => {
    expect(formatValue({ case: "u64Value", value: 300n }, field(ValueKind.U64, { unit: Unit.MS }), enums)).toBe("300 ms");
    expect(formatValue({ case: "f32Value", value: Math.fround(21.1) }, field(ValueKind.F32, { unit: Unit.CELSIUS }), enums)).toBe("21.1 °C");
  });

  it("shows bytes as hex and nothing for an absent value", () => {
    expect(formatValue({ case: "bytesValue", value: Uint8Array.of(1, 255) }, field(ValueKind.BYTES), enums)).toBe("01ff");
    expect(formatValue({ case: undefined }, field(ValueKind.BYTES), enums)).toBe("");
  });

  it("edits a value without its unit", () => {
    expect(editText({ case: "u64Value", value: 300n }, field(ValueKind.U64, { unit: Unit.MS }), enums)).toBe("300");
    expect(editText({ case: "f32Value", value: 2.5 }, field(ValueKind.F32, { unit: Unit.CELSIUS }), enums)).toBe("2.5");
  });
});

describe("hex", () => {
  it("round-trips", () => {
    expect(toHex(fromHex("00ff10"))).toBe("00ff10");
  });
});
