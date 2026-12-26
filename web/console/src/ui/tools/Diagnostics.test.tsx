// @vitest-environment happy-dom
import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServices, ServicesProvider, type Services } from "../../app/services";
import { FakeFirmware, minimalCatalog, scalar, urbanCatalog, type FakeCatalog } from "../../core/control/fake-firmware";
import { ErrorCode, IssueSeverity, ServiceHealth } from "../../gen/rohi/control/v2/control_pb";
import { Diagnostics } from "./Diagnostics";

let root: HTMLDivElement;

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
  vi.useRealTimers();
});

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const draw = (services: Services, path: string[]) => render(<ServicesProvider value={services}><Diagnostics path={path} /></ServicesProvider>, root);

async function open(catalog: FakeCatalog, ...path: string[]) {
  const firmware = new FakeFirmware(catalog);
  const services = createServices(firmware.connector());
  await services.session.connect();
  draw(services, path);
  await settle();
  return { firmware, services };
}

const button = (label: string): HTMLButtonElement => {
  const element = [...root.querySelectorAll("button")].find((b) => b.textContent === `[ ${label} ]`);
  if (!element) throw new Error(`no button ${label}`);
  return element;
};
const rows = (label: string) => [...root.querySelectorAll(`table[aria-label="${label}"] tbody tr`)].map((tr) => [...tr.children].map((cell) => cell.textContent));
const property = (name: string) => [...root.querySelectorAll("dt")].find((dt) => dt.textContent === name)?.nextElementSibling?.textContent;
const names = () => [...root.querySelectorAll(".list a span:first-child")].map((e) => e.textContent);
const status = () => root.querySelector("[role=status]")?.textContent;
const asked = (firmware: FakeFirmware, what: string) => firmware.requests.filter((r) => r.request.case === what).length;

describe("Diagnostics list", () => {
  it("lists the services with their health and a hint, and reads no detail", async () => {
    const { firmware } = await open(urbanCatalog());
    expect([...root.querySelectorAll(".list a")].map((a) => [a.getAttribute("href"), a.textContent])).toEqual([
      ["#/control/diagnostics/wireless", "wirelessdegraded"],
      ["#/control/diagnostics/sensors", "sensorsok"],
      ["#/control/diagnostics/system", "systemok"],
      ["#/control/diagnostics/logging", "loggingunknown"],
    ]);
    expect(root.textContent).toContain("Select a service");
    expect(root.querySelector("input")).toBeNull();
    expect(asked(firmware, "getServiceStatus")).toBe(0);
  });

  it("reads the list again when it is opened, and shows when the list was read next to a detail", async () => {
    const firmware = new FakeFirmware(urbanCatalog());
    const services = createServices(firmware.connector());
    await services.session.connect();
    // Time passes on another screen, and a service that is not looked at fails.
    firmware.catalog.services!.find((s) => s.name === "sensors")!.health = ServiceHealth.ERROR;
    draw(services, ["system"]);
    await settle();
    const sensors = [...root.querySelectorAll(".list a")].find((a) => a.textContent?.includes("sensors"))!;
    expect(sensors.textContent).toContain("error");
    expect(root.textContent).toMatch(/List read at \d/);
  });

  it("says that a service of the route is not on this device", async () => {
    await open(urbanCatalog(), "gps");
    expect(root.textContent).toContain("gps is not on this device");
    expect(root.querySelector("[aria-current]")).toBeNull();
  });

  it("shows the empty state of a firmware without services", async () => {
    await open(minimalCatalog());
    expect(root.textContent).toContain("The device reports no services.");
    expect(root.querySelector(".list")).toBeNull();
  });

  it("filters a long list by name and health", async () => {
    const catalog = urbanCatalog();
    for (let i = 10; i < 14; i++) catalog.services!.push({ id: i, name: `extra_${i}`, health: i === 12 ? ServiceHealth.ERROR : ServiceHealth.OK });
    await open(catalog);
    const input = root.querySelector("input")!;
    input.value = "EXTRA";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(names()).toEqual(["extra_10", "extra_11", "extra_12", "extra_13"]);
    const select = root.querySelector("select")!;
    select.value = "error";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(names()).toEqual(["extra_12"]);
    select.value = "unknown";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(root.textContent).toContain("No service matches the filter.");
  });
});

describe("Diagnostics detail", () => {
  it("draws every field of the schema with its value, unit and type, and the active issues", async () => {
    await open(urbanCatalog(), "wireless");
    expect(root.querySelector("[aria-current=true]")?.textContent).toBe("wirelessdegraded");
    expect(["Health", "Status revision", "Schema version"].map(property)).toEqual(["degraded", "4", "1"]);
    expect(rows("Status fields")).toEqual([
      ["wifi_state", "connecting", "choice"],
      ["rssi", "-71 dBm", "integer (dBm)"],
      ["ip", "—", "text"],
    ]);
    expect(rows("Active issues")).toEqual([["warning", "connection_timeout", "300", "42s"]]);
    expect(root.textContent).toMatch(/Last updated \d\d:\d\d:\d\d/);
  });

  it("shows what the schema does not explain: an enum value, an issue code, an empty text", async () => {
    const catalog = urbanCatalog();
    const wireless = catalog.services![0]!;
    wireless.health = ServiceHealth.ERROR;
    wireless.fields![0]!.value = scalar.variant(9);
    wireless.fields![2]!.value = scalar.text("");
    wireless.issues = [{ code: 7, name: "", severity: IssueSeverity.CRITICAL, ageMs: 61_000 }];
    await open(catalog, "wireless");
    expect(property("Health")).toBe("error");
    expect(rows("Status fields").map((r) => r[1])).toEqual(["unknown (9)", "-71 dBm", "(empty)"]);
    expect(rows("Active issues")).toEqual([["critical", "code 7", "7", "1m 1s"]]);
  });

  it("says that a service has no status fields", async () => {
    await open(urbanCatalog(), "logging");
    expect(root.textContent).toContain("This service has no status fields.");
    expect(root.textContent).toContain("No active issues.");
  });

  it("reports a failed read and recovers with Refresh", async () => {
    const firmware = new FakeFirmware(urbanCatalog());
    const services = createServices(firmware.connector());
    await services.session.connect();
    await settle();
    firmware.refuse = ErrorCode.INTERNAL;
    draw(services, ["wireless"]);
    await settle();
    expect(status()).toMatch(/^Could not read the device: /);
    expect(root.querySelector("table")).toBeNull();

    firmware.refuse = null;
    button("Refresh").click();
    await settle();
    expect(status()).toBe("");
    expect(rows("Status fields")).toHaveLength(3);

    firmware.refuse = ErrorCode.INTERNAL;
    button("Refresh").click();
    await settle();
    expect(status()).toMatch(/^The last refresh failed: /);
    expect(rows("Status fields")).toHaveLength(3);
  });

  it("keeps the last reading after a disconnect, marked stale, with its controls disabled", async () => {
    const { firmware } = await open(urbanCatalog(), "wireless");
    firmware.drop();
    await settle();
    expect(root.textContent).toContain("STALE");
    expect(rows("Status fields")[1]?.[1]).toBe("-71 dBm");
    expect(button("Refresh").disabled).toBe(true);
    expect(button("Auto-refresh").disabled).toBe(true);
  });

  it("refreshes by itself only while the toggle is on, and turns it off for another service", async () => {
    vi.useFakeTimers();
    const firmware = new FakeFirmware(urbanCatalog());
    const services = createServices(firmware.connector());
    await services.session.connect();
    draw(services, ["wireless"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(button("Auto-refresh").getAttribute("aria-pressed")).toBe("false");
    let reads = asked(firmware, "getServiceStatus");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(asked(firmware, "getServiceStatus")).toBe(reads);

    button("Auto-refresh").click();
    await vi.advanceTimersByTimeAsync(100);
    expect(button("Auto-refresh").getAttribute("aria-pressed")).toBe("true");
    firmware.catalog.services![0]!.fields![1]!.value = scalar.i64(-60);
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked(firmware, "getServiceStatus")).toBe(reads + 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(rows("Status fields")[1]?.[1]).toBe("-60 dBm");

    draw(services, ["sensors"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(button("Auto-refresh").getAttribute("aria-pressed")).toBe("false");
    reads = asked(firmware, "getServiceStatus");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(asked(firmware, "getServiceStatus")).toBe(reads);
  });
});
