import { ValueKind, type FieldDescriptor } from "../../gen/rohi/control/v2/control_pb";
import { formatValue, unitLabel, type EnumTable, type MaybeScalar } from "../../core/control/values";

const KIND: Record<number, string> = {
  [ValueKind.BOOL]: "bool",
  [ValueKind.I64]: "integer",
  [ValueKind.U64]: "unsigned",
  [ValueKind.F32]: "float",
  [ValueKind.STRING]: "text",
  [ValueKind.BYTES]: "hex bytes",
  [ValueKind.ENUM]: "choice",
  [ValueKind.ADDRESS]: "address (hex)",
};

/** The type of a field as the device declares it, with its unit: `unsigned (ms)`. An unknown kind is named, not hidden. */
export function kindLabel(field: FieldDescriptor): string {
  const unit = unitLabel(field.unit);
  return (KIND[field.kind] ?? `unknown kind ${field.kind}`) + (unit ? ` (${unit})` : "");
}

/**
 * The 32-bit float that `value` becomes on the wire, as text: a whole number in full (`868123456`, also when
 * `868123457` was typed), anything else as the shortest decimal that names it (`0.1`, not `0.10000000149011612`).
 */
export function exactFloat(value: number): string {
  const wire = Math.fround(value);
  if (Number.isInteger(wire) && Math.abs(wire) < 1e21) return String(wire);
  for (let digits = 1; digits <= 9; digits++) {
    const short = Number(wire.toPrecision(digits));
    if (Math.fround(short) === wire) return String(short);
  }
  return String(wire);
}

/**
 * A value about to be sent, as `formatValue` but with a float that is the one the wire carries: a reading is rounded
 * to seven digits, which can name another float.
 */
export function sentText(value: MaybeScalar, field: FieldDescriptor, enums: EnumTable): string {
  if (value.case !== "f32Value") return formatValue(value, field, enums);
  const unit = unitLabel(field.unit);
  return exactFloat(value.value) + (unit ? ` ${unit}` : "");
}

/** What to type for a secret whose choices are not shown as a list; empty for the other kinds. */
export function secretHint(field: FieldDescriptor, enums: EnumTable): string {
  if (field.kind === ValueKind.BOOL) return "Type true or false.";
  if (field.kind !== ValueKind.ENUM) return "";
  const variants = enums.get(field.enumId)?.variants ?? [];
  return variants.length > 0 ? `Type a number: ${variants.map((v) => `${v.value} = ${v.name}`).join(", ")}.` : "Type the number of the choice.";
}

export interface ValueInputProps {
  field: FieldDescriptor;
  enums: EnumTable;
  /** The text being edited, in the form `parseInput` reads: for an enum the number of the variant. */
  value: string;
  onInput: (text: string) => void;
  /** A secret of any kind is typed masked and is never pre-filled; the caller shows `secretHint`. */
  secret?: boolean;
  disabled?: boolean;
  id?: string;
  /** Names the control when it has no visible label. */
  label?: string;
  placeholder?: string;
  /** The text is not a valid value; `describedBy` is the id of the element that says why. */
  invalid?: boolean;
  describedBy?: string;
}

/**
 * The one editor of a typed value, for config fields and action arguments alike: a masked box for every secret, a
 * choice for bool and enum fields, a text box for everything else. It only edits text; `parseInput` of
 * `core/control/values` turns the text into the typed value and reports what is wrong with it.
 */
export function ValueInput({ field, enums, value, onInput, secret, disabled, id, label, placeholder, invalid, describedBy }: ValueInputProps) {
  const state = { "aria-invalid": invalid || undefined, "aria-describedby": describedBy };
  const variants = field.kind === ValueKind.ENUM ? enums.get(field.enumId)?.variants : undefined;
  if (!secret && (field.kind === ValueKind.BOOL || (variants && variants.length > 0))) {
    const options: (readonly [string, string])[] =
      field.kind === ValueKind.BOOL
        ? [["true", "true"], ["false", "false"]]
        : (variants ?? []).map((v) => [String(v.value), v.name] as const);
    // A value outside the list (an enum variant this firmware no longer names) stays selectable as it is.
    const known = value === "" || options.some(([v]) => v === value);
    return (
      <select id={id} aria-label={label} {...state} disabled={disabled} value={value} onChange={(event) => onInput(event.currentTarget.value)}>
        {value === "" && <option value="">choose…</option>}
        {!known && <option value={value}>unknown ({value})</option>}
        {options.map(([v, name]) => (
          <option key={v} value={v}>
            {name}
          </option>
        ))}
      </select>
    );
  }
  const common = {
    id,
    autocapitalize: "off",
    spellcheck: false,
    "aria-label": label,
    ...state,
    disabled,
    value,
    onInput: (event: { currentTarget: HTMLInputElement }) => onInput(event.currentTarget.value),
  } as const;
  return secret ? (
    <input {...common} type="password" autocomplete="new-password" placeholder={placeholder ?? "write-only"} />
  ) : (
    <input {...common} type="text" autocomplete="off" placeholder={placeholder ?? ""} />
  );
}
