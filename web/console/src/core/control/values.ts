import {
  Unit,
  ValueKind,
  type EnumDescriptor,
  type FieldDescriptor,
} from "../../gen/rohi/control/v2/control_pb";

/** A typed scalar; its case names match the value cases of `FieldValue`, `ConfigMutation` and `ActionArg`. */
export type Scalar =
  | { case: "boolValue"; value: boolean }
  | { case: "i64Value"; value: bigint }
  | { case: "u64Value"; value: bigint }
  | { case: "f32Value"; value: number }
  | { case: "stringValue"; value: string }
  | { case: "bytesValue"; value: Uint8Array }
  | { case: "enumValue"; value: number };

export type MaybeScalar = Scalar | { case: undefined; value?: undefined };

export class ParseError extends Error {}

const UNIT: Partial<Record<Unit, string>> = {
  [Unit.MS]: "ms",
  [Unit.S]: "s",
  [Unit.HZ]: "Hz",
  [Unit.DBM]: "dBm",
  [Unit.BYTES]: "B",
  [Unit.PERCENT]: "%",
  [Unit.DEGREES]: "°",
  [Unit.METERS]: "m",
  [Unit.CELSIUS]: "°C",
  [Unit.PASCAL]: "Pa",
  [Unit.PPM]: "ppm",
  [Unit.PPB]: "ppb",
  [Unit.DECIBELS]: "dB",
  [Unit.MICROGRAMS_PER_CUBIC_METER]: "µg/m³",
  [Unit.MICROSIEVERTS_PER_HOUR]: "µSv/h",
  [Unit.OHMS]: "Ω",
};

export const unitLabel = (unit: Unit): string => UNIT[unit] ?? "";

export const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function fromHex(text: string): Uint8Array {
  const clean = text.replace(/[\s:]/g, "");
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) throw new ParseError("Enter an even number of hex digits");
  return Uint8Array.from(clean.match(/../g) ?? [], (h) => parseInt(h, 16));
}

export type EnumTable = ReadonlyMap<number, EnumDescriptor>;

export const enumTable = (enums: readonly EnumDescriptor[]): EnumTable => new Map(enums.map((e) => [e.id, e]));

const enumName = (enums: EnumTable, field: FieldDescriptor, value: number): string => {
  const variant = enums.get(field.enumId)?.variants.find((v) => v.value === value);
  return variant ? variant.name : `unknown (${value})`;
};

/** Display text of a value, with its unit. */
export function formatValue(value: MaybeScalar, field: FieldDescriptor, enums: EnumTable): string {
  const unit = unitLabel(field.unit);
  const suffix = unit ? ` ${unit}` : "";
  switch (value.case) {
    case undefined:
      return "";
    case "boolValue":
      return value.value ? "true" : "false";
    case "i64Value":
    case "u64Value":
      return `${value.value}${suffix}`;
    case "f32Value":
      return `${Number(value.value.toPrecision(7))}${suffix}`;
    case "stringValue":
      return value.value;
    case "bytesValue":
      return toHex(value.value);
    case "enumValue":
      return enumName(enums, field, value.value);
  }
}

/** The text a user edits: the value without its unit. */
export function editText(value: MaybeScalar, field: FieldDescriptor, enums: EnumTable): string {
  switch (value.case) {
    case undefined:
      return "";
    case "enumValue":
      return String(value.value);
    case "i64Value":
    case "u64Value":
    case "boolValue":
      return String(value.value);
    default:
      return formatValue(value, { ...field, unit: Unit.NONE } as FieldDescriptor, enums);
  }
}

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;
const U64_MAX = 2n ** 64n - 1n;

/** Parses text typed for `field` into the case its kind needs. */
export function parseInput(text: string, field: FieldDescriptor): Scalar {
  const t = text.trim();
  switch (field.kind) {
    case ValueKind.BOOL: {
      if (/^(true|1|on|yes)$/i.test(t)) return { case: "boolValue", value: true };
      if (/^(false|0|off|no)$/i.test(t)) return { case: "boolValue", value: false };
      throw new ParseError("Enter true or false");
    }
    case ValueKind.I64: {
      if (!/^[+-]?\d+$/.test(t)) throw new ParseError("Enter a whole number");
      const n = BigInt(t);
      if (n < I64_MIN || n > I64_MAX) throw new ParseError("The number does not fit 64 bits");
      return { case: "i64Value", value: n };
    }
    case ValueKind.U64: {
      if (!/^\+?\d+$/.test(t)) throw new ParseError("Enter a whole number, zero or more");
      const n = BigInt(t);
      if (n > U64_MAX) throw new ParseError("The number does not fit 64 bits");
      return { case: "u64Value", value: n };
    }
    case ValueKind.F32: {
      const n = Number(t);
      if (t === "" || !Number.isFinite(n)) throw new ParseError("Enter a number");
      // The wire value is a 32-bit float: a number beyond its range would become infinity.
      if (!Number.isFinite(Math.fround(n))) throw new ParseError("The number is too large");
      return { case: "f32Value", value: n };
    }
    case ValueKind.STRING:
      return { case: "stringValue", value: text };
    case ValueKind.BYTES:
    case ValueKind.ADDRESS:
      return { case: "bytesValue", value: fromHex(t) };
    case ValueKind.ENUM: {
      if (!/^\d+$/.test(t)) throw new ParseError("Choose a value");
      if (Number(t) > 0xffff_ffff) throw new ParseError("The number is too large");
      return { case: "enumValue", value: Number(t) };
    }
    default:
      throw new ParseError("This kind of value is not supported by the Console");
  }
}
