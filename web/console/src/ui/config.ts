import { create } from "@bufbuild/protobuf";
import {
  ConfigMutationSchema,
  EmptySchema,
  ValueKind,
  type ConfigFieldDescriptor,
  type ConfigMutation,
  type ConfigEntry,
  type GetConfigSchemaResponse,
  type GetConfigSectionResponse,
} from "../gen/rohi/control/v2/control_pb";
import type { ControlClient } from "../protocol/client";
import { editText, enumTable, formatValue, parseInput, unitLabel, type EnumTable, type MaybeScalar } from "../protocol/values";
import { button, clear, guarded, h, type Notify } from "./dom";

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

const valueOf = (entry: ConfigEntry | undefined): MaybeScalar =>
  !entry || entry.state.case === "redacted" ? { case: undefined } : (entry.state as MaybeScalar);

function control(f: ConfigFieldDescriptor, current: MaybeScalar, enums: EnumTable): HTMLInputElement | HTMLSelectElement {
  const id = `cfg-${f.field?.id}`;
  const kind = f.field?.kind;
  if (kind === ValueKind.BOOL || kind === ValueKind.ENUM) {
    const select = h("select", { id, "aria-label": f.field?.name });
    const options: [string, string][] =
      kind === ValueKind.BOOL
        ? [["true", "true"], ["false", "false"]]
        : (enums.get(f.field?.enumId ?? 0)?.variants ?? []).map((v) => [String(v.value), v.name]);
    for (const [value, label] of options) select.append(h("option", { value }, label));
    select.value = editText(current, f.field!, enums);
    return select;
  }
  return h("input", {
    id,
    type: f.secret ? "password" : "text",
    autocomplete: "off",
    spellcheck: false,
    "aria-label": f.field?.name,
    placeholder: f.secret ? "write-only" : "",
    value: f.secret ? "" : editText(current, f.field!, enums),
  });
}

export async function renderConfig(root: HTMLElement, client: ControlClient, notify: Notify): Promise<void> {
  clear(root);
  const { sections } = await client.listConfigSections();
  if (sections.length === 0) {
    root.append(h("p", { class: "lead" }, "This device has no configuration sections."));
    return;
  }
  const picker = h("select", { id: "section", "aria-label": "Configuration section" });
  for (const s of sections) picker.append(h("option", { value: s.id.toString() }, s.name));
  const body = h("div", { "aria-live": "polite" });
  root.append(h("label", {}, "Section", picker), body);

  const show = async (): Promise<void> => {
    const id = BigInt(picker.value);
    clear(body);
    body.append(h("p", { class: "lead" }, "Loading…"));
    try {
      const [schema, values] = await Promise.all([client.getConfigSchema(id), client.getConfigSection(id)]);
      draw(body, client, notify, id, schema, values, show);
    } catch (e) {
      clear(body);
      notify(e instanceof Error ? e.message : String(e), "error");
    }
  };
  picker.addEventListener("change", () => void show());
  await show();
}

function draw(
  body: HTMLElement,
  client: ControlClient,
  notify: Notify,
  sectionId: bigint,
  schema: GetConfigSchemaResponse,
  values: GetConfigSectionResponse,
  reload: () => Promise<void>,
): void {
  const enums = enumTable(schema.enums);
  const overridden = new Set(values.overridden);
  const table = h("table", { class: "fields" }, h("thead", {}, h("tr", {}, ...["Field", "Type", "Value", "Change"].map((t) => h("th", { scope: "col" }, t)))));
  const rows = h("tbody");
  table.append(rows);

  const apply = async (buttons: HTMLButtonElement[], mutation: ConfigMutation) =>
    guarded(buttons, notify, async () => {
      const res = await client.patchConfigSection(sectionId, [mutation]);
      await reload();
      notify(res.restartRequired ? "Saved. Restart the device to apply the change." : "Saved.");
    });

  for (const f of schema.fields) {
    const field = f.field;
    if (!field) continue;
    const entry = values.effective.find((e) => e.fieldId === field.id);
    const current = valueOf(entry);
    const unit = unitLabel(field.unit);
    const shown = entry?.state.case === "redacted" ? "set (hidden)" : entry ? formatValue(current, field, enums) : "none";
    const tags = [overridden.has(field.id) ? "overridden" : "", f.optional ? "optional" : "", f.writable ? "" : "read-only"].filter(Boolean);

    const cells: HTMLElement[] = [
      h("th", { scope: "row" }, field.name, tags.length ? h("small", { class: "tags" }, ` ${tags.join(", ")}`) : null),
      h("td", {}, (KIND[field.kind] ?? "unknown") + (unit ? ` (${unit})` : "")),
      h("td", { class: entry ? "" : "dim" }, shown),
    ];
    if (f.writable) {
      const input = control(f, current, enums);
      const save = button("Save", () => {
        try {
          const scalar = parseInput(input.value, field);
          void apply(all, create(ConfigMutationSchema, { fieldId: field.id, operation: scalar }));
        } catch (e) {
          notify(`${field.name}: ${e instanceof Error ? e.message : String(e)}`, "error");
        }
      });
      const all = [save];
      if (overridden.has(field.id)) {
        const def = button("Default", () => void apply(all, create(ConfigMutationSchema, { fieldId: field.id, operation: { case: "clear", value: create(EmptySchema) } })));
        all.push(def);
      }
      if (f.optional) {
        const none = button("None", () => void apply(all, create(ConfigMutationSchema, { fieldId: field.id, operation: { case: "none", value: create(EmptySchema) } })));
        all.push(none);
      }
      cells.push(h("td", { class: "edit" }, input, ...all));
    } else {
      cells.push(h("td", { class: "dim" }, "—"));
    }
    rows.append(h("tr", {}, ...cells));
  }

  const reset = button("Reset section to defaults", () => {
    if (!confirm(`Remove every override of "${schema.section?.name}"? The firmware defaults apply again.`)) return;
    void guarded([reset], notify, async () => {
      const res = await client.resetConfigSection(sectionId);
      await reload();
      notify(res.restartRequired ? "Reset. Restart the device to apply the change." : "Reset.");
    });
  });

  clear(body);
  body.append(h("p", { class: "build" }, `Version ${values.version}. Changes are written to the device and kept across restarts.`), table, h("p", {}, reset));
}
