import { create } from "@bufbuild/protobuf";
import {
  ActionAccess,
  ActionArgSchema,
  ValueKind,
  type ActionInfo,
  type FieldDescriptor,
  type FieldValue,
  type GetActionSchemaResponse,
} from "../gen/rohi/control/v2/control_pb";
import type { ControlClient } from "../protocol/client";
import { enumTable, formatValue, parseInput, type EnumTable, type MaybeScalar } from "../protocol/values";
import { button, clear, guarded, h, type Notify } from "./dom";

const MAX_PAGES = 20;

const ACCESS: Record<number, string> = {
  [ActionAccess.READ]: "read",
  [ActionAccess.MUTATE]: "changes the device",
  [ActionAccess.PROVISION]: "provisions the device",
};

export async function renderActions(root: HTMLElement, client: ControlClient, notify: Notify): Promise<void> {
  clear(root);
  const actions = await client.listActions();
  if (actions.length === 0) {
    root.append(h("p", { class: "lead" }, "This device has no actions."));
    return;
  }
  const form = h("div", { "aria-live": "polite" });
  const rows = h("tbody");
  for (const a of actions) {
    const open = button("Open", () => void guarded([open], notify, () => openAction(form, client, notify, a)));
    rows.append(
      h("tr", {}, h("th", { scope: "row" }, `${a.service}.${a.name}`), h("td", {}, h("span", { class: `badge ${a.access === ActionAccess.READ ? "ok" : "warn"}` }, ACCESS[a.access] ?? "unknown")), h("td", {}, open)),
    );
  }
  root.append(
    h("table", { class: "fields" }, h("thead", {}, h("tr", {}, ...["Action", "Access", ""].map((t) => h("th", { scope: "col" }, t)))), rows),
    form,
  );
}

async function openAction(host: HTMLElement, client: ControlClient, notify: Notify, info: ActionInfo): Promise<void> {
  const schema = await client.getActionSchema(info.serviceId, info.id);
  const enums = enumTable(schema.enums);
  const inputs = new Map<number, HTMLInputElement | HTMLSelectElement>();
  const result = h("div", { class: "result", "aria-live": "polite" });
  const fields = h("div", { class: "args" });

  for (const arg of schema.args) {
    const input = argControl(arg, enums, info.secretArgs);
    inputs.set(arg.id, input);
    fields.append(h("label", { for: input.id }, arg.name, input));
  }

  const run = button("Run", () => {
    let args;
    try {
      args = schema.args.map((arg) => create(ActionArgSchema, { fieldId: arg.id, value: parseInput(inputs.get(arg.id)!.value, arg) }));
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
      return;
    }
    if (info.access !== ActionAccess.READ && !confirm(`Run ${info.service}.${info.name}? It ${ACCESS[info.access]}.`)) return;
    void guarded([run], notify, async () => {
      clear(result);
      result.append(h("p", { class: "dim" }, "Running…"));
      await show(result, client, info, schema, enums, await client.invokeAction(info.serviceId, info.id, args));
    });
  });

  clear(host);
  host.append(
    h("h3", {}, `${info.service}.${info.name}`),
    info.secretArgs ? h("p", { class: "build" }, "The arguments are secrets: they are not shown and not kept.") : "",
    fields,
    h("p", {}, run),
    result,
  );
}

function argControl(arg: FieldDescriptor, enums: EnumTable, secret: boolean): HTMLInputElement | HTMLSelectElement {
  const id = `arg-${arg.id}`;
  const variants = enums.get(arg.enumId)?.variants;
  if (variants && variants.length > 0 && arg.kind === ValueKind.ENUM) {
    const select = h("select", { id });
    for (const v of variants) select.append(h("option", { value: String(v.value) }, v.name));
    return select;
  }
  if (arg.kind === ValueKind.BOOL) {
    const select = h("select", { id }, h("option", { value: "false" }, "false"), h("option", { value: "true" }, "true"));
    return select;
  }
  return h("input", { id, type: secret ? "password" : "text", autocomplete: "off", spellcheck: false });
}

function table(columns: readonly FieldDescriptor[], records: readonly (readonly FieldValue[])[], enums: EnumTable): HTMLElement {
  return h(
    "table",
    { class: "fields" },
    h("thead", {}, h("tr", {}, ...columns.map((c) => h("th", { scope: "col" }, c.name)))),
    h(
      "tbody",
      {},
      ...records.map((fields) =>
        h("tr", {}, ...columns.map((c) => {
          const v = fields.find((f) => f.fieldId === c.id);
          return h("td", {}, v ? formatValue(v.value as MaybeScalar, c, enums) : "—");
        })),
      ),
    ),
  );
}

async function show(
  out: HTMLElement,
  client: ControlClient,
  info: ActionInfo,
  schema: GetActionSchemaResponse,
  enums: EnumTable,
  answer: Awaited<ReturnType<ControlClient["invokeAction"]>>,
): Promise<void> {
  clear(out);
  switch (answer.case) {
    case "actionEmpty":
      out.append(h("p", {}, "Done."));
      return;
    case "actionInline":
      out.append(table(schema.results, [answer.value.fields], enums));
      return;
    case "recordsPage": {
      const records = answer.value.records.map((r) => r.fields);
      let token = answer.value.pageToken;
      let pages = 1;
      while (token.length > 0 && pages < MAX_PAGES) {
        const next = await client.readResultPage(info.serviceId, info.id, token);
        records.push(...next.records.map((r) => r.fields));
        token = next.pageToken;
        pages += 1;
      }
      if (token.length > 0) await client.closeResultPage(info.serviceId, info.id, token);
      out.append(
        records.length === 0 ? h("p", {}, "No records.") : table(schema.results, records, enums),
        token.length > 0 ? h("p", { class: "build" }, `Showing the first ${pages} pages only.`) : "",
      );
      return;
    }
    case "feedPage": {
      const page = answer.value;
      const text = new TextDecoder().decode(page.data);
      out.append(
        h("p", { class: "build" }, `Session ${page.session}, cursor ${page.cursor}${page.gap > 0n ? `, ${page.gap} entries lost` : ""}${page.reset ? ", started over" : ""}`),
        h("pre", { class: "feed", tabindex: 0 }, text === "" ? "Nothing newer." : text),
      );
      return;
    }
    case "actionStream":
      await client.closeStream(answer.value.serviceId, answer.value.id);
      out.append(h("p", { class: "error" }, "The action returned a binary stream, which the Console cannot download yet. The stream was released on the device."));
      return;
    default:
      out.append(h("p", { class: "error" }, "Unexpected result from the device."));
  }
}
