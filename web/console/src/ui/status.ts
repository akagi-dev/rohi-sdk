import { DeviceHealth, IssueSeverity, ServiceHealth, type FieldValue } from "../gen/rohi/control/v2/control_pb";
import type { ControlClient } from "../protocol/client";
import { enumTable, formatValue, type MaybeScalar } from "../protocol/values";
import { button, clear, guarded, h, type Notify } from "./dom";

const SERVICE_HEALTH: Record<number, string> = {
  [ServiceHealth.UNKNOWN]: "unknown",
  [ServiceHealth.OK]: "ok",
  [ServiceHealth.DEGRADED]: "degraded",
  [ServiceHealth.ERROR]: "error",
};
const DEVICE_HEALTH: Record<number, string> = {
  [DeviceHealth.OK]: "ok",
  [DeviceHealth.DEGRADED]: "degraded",
  [DeviceHealth.ERROR]: "error",
};
const SEVERITY: Record<number, string> = {
  [IssueSeverity.INFO]: "info",
  [IssueSeverity.WARNING]: "warning",
  [IssueSeverity.ERROR]: "error",
  [IssueSeverity.CRITICAL]: "critical",
};

export const duration = (ms: number | bigint): string => {
  let s = Math.floor(Number(ms) / 1000);
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const hh = Math.floor(s / 3600);
  s -= hh * 3600;
  const mm = Math.floor(s / 60);
  return `${d ? `${d}d ` : ""}${hh}h ${mm}m ${s - mm * 60}s`;
};

const badge = (text: string) => h("span", { class: `badge ${text === "ok" ? "ok" : text === "unknown" ? "" : "warn"}` }, text);

export async function renderStatus(root: HTMLElement, client: ControlClient, notify: Notify): Promise<void> {
  const refresh = button("Refresh", () => void guarded([refresh], notify, () => renderStatus(root, client, notify)));
  const summary = await client.getServicesStatus();
  clear(root);
  root.append(
    h("p", {}, "Device ", badge(DEVICE_HEALTH[summary.health] ?? "unknown"), ` up ${duration(summary.uptimeMs)} `, refresh),
  );
  if (summary.services.length === 0) {
    root.append(h("p", { class: "lead" }, "This device reports no services."));
    return;
  }
  const rows = h("tbody");
  for (const s of summary.services) {
    const detail = h("tr", { hidden: true }, h("td", { colspan: 3 }));
    const toggle = button("Details", () => {
      if (!detail.hidden) {
        detail.hidden = true;
        return;
      }
      void guarded([toggle], notify, async () => {
        await loadDetail(detail.firstElementChild as HTMLElement, client, s.serviceId);
        detail.hidden = false;
      });
    });
    rows.append(
      h("tr", {}, h("th", { scope: "row" }, s.name), h("td", {}, badge(SERVICE_HEALTH[s.health] ?? "unknown")), h("td", {}, toggle)),
      detail,
    );
  }
  root.append(
    h("table", { class: "fields" }, h("thead", {}, h("tr", {}, ...["Service", "Health", ""].map((t) => h("th", { scope: "col" }, t)))), rows),
  );
}

async function loadDetail(cell: HTMLElement, client: ControlClient, serviceId: number): Promise<void> {
  const [schema, status] = await Promise.all([client.getServiceSchema(serviceId), client.getServiceStatus(serviceId)]);
  const enums = enumTable(schema.enums);
  const byId = new Map(status.fields.map((f: FieldValue) => [f.fieldId, f]));
  clear(cell);
  const list = h("dl", { class: "kv" });
  for (const field of schema.fields) {
    const v = byId.get(field.id);
    list.append(h("dt", {}, field.name), h("dd", {}, v ? formatValue(v.value as MaybeScalar, field, enums) : "—"));
  }
  cell.append(list);
  if (status.issues.length > 0) {
    const names = new Map(schema.issues.map((i) => [i.code, i.name]));
    cell.append(
      h("p", {}, "Active issues"),
      h("ul", {}, ...status.issues.map((i) => h("li", {}, `${names.get(i.code) ?? `code ${i.code}`} (${SEVERITY[i.severity] ?? "unknown"}, ${duration(i.ageMs)})`))),
    );
  }
}
