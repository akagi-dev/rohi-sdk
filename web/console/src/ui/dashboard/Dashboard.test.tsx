// @vitest-environment happy-dom
import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServices, ServicesProvider, type Services } from "../../app/services";
import { FakeFirmware, minimalCatalog, urbanCatalog, type FakeCatalog } from "../../core/control/fake-firmware";
import { DeviceHealth, ErrorCode, IssueSeverity, ServiceHealth } from "../../gen/rohi/control/v2/control_pb";
import { Dashboard } from "./Dashboard";

let root: HTMLDivElement;

const bluetooth = (value: unknown) => Object.defineProperty(navigator, "bluetooth", { value, configurable: true });

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  bluetooth({});
});

afterEach(() => {
  render(null, root);
  root.remove();
  vi.useRealTimers();
});

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const show = async (services: Services) => {
  render(<ServicesProvider value={services}><Dashboard /></ServicesProvider>, root);
  await settle();
};
async function connected(catalog: FakeCatalog) {
  const firmware = new FakeFirmware(catalog);
  const services = createServices(firmware.connector());
  await services.session.connect();
  await show(services);
  return { firmware, services };
}

const panel = (label: string): HTMLElement => {
  const element = root.querySelector<HTMLElement>(`section[aria-label="${label}"]`);
  if (!element) throw new Error(`no panel ${label} in ${root.innerHTML}`);
  return element;
};
const button = (label: string): HTMLButtonElement => {
  const element = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
  if (!element) throw new Error(`no button ${label}`);
  return element;
};
const property = (name: string) => [...root.querySelectorAll("dt")].find((dt) => dt.textContent === name)?.nextElementSibling?.textContent;
const rows = (element: HTMLElement) => [...element.querySelectorAll("tbody tr")].map((tr) => [...tr.children].map((cell) => cell.textContent));
const links = (element: HTMLElement) => [...element.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.textContent]);
const asked = (firmware: FakeFirmware, what: string) => firmware.requests.filter((r) => r.request.case === what).length;

describe("Dashboard without a device", () => {
  it("offers to connect, warns about the link and shows no device data", async () => {
    const services = createServices(new FakeFirmware(urbanCatalog()).connector());
    await show(services);
    expect(button("Connect via Bluetooth").disabled).toBe(false);
    expect(root.textContent).toContain("no pairing and no encryption");
    expect(root.querySelector('a[href="#/firmware"]')).not.toBeNull();
    expect(root.querySelector("dl, table, .badge")).toBeNull();
    expect(root.textContent).not.toMatch(/urban|uptime|health:|last updated/i);

    button("Connect via Bluetooth").click();
    await settle();
    expect(property("Firmware")).toBe("altruist-urban");
  });

  it("says why Bluetooth cannot be used and leaves no usable control", async () => {
    bluetooth(undefined);
    await show(createServices(new FakeFirmware(urbanCatalog()).connector()));
    expect(root.textContent).toContain("This browser has no Web Bluetooth");
    expect(button("Connect via Bluetooth").disabled).toBe(true);
  });

  it("shows the progress of a connection, then why it failed", async () => {
    let open!: (error: Error) => void;
    const services = createServices({
      transport: "BLE",
      secure: false,
      choose: async () => ({ name: "X", open: () => new Promise((_, reject) => (open = reject)) }),
    });
    await show(services);
    button("Connect via Bluetooth").click();
    await settle();
    expect(root.querySelector("[role=status]")?.textContent).toBe("Connecting…");
    expect(button("Connect via Bluetooth").disabled).toBe(true);

    open(new Error("Could not connect. Is the device in range?"));
    await settle();
    expect(root.querySelector("[role=status]")?.textContent).toBe("Could not connect. Is the device in range?");
    expect(button("Connect via Bluetooth").disabled).toBe(false);
  });
});

describe("Dashboard with a device", () => {
  it("shows the identity, services, issues and counts the device reported", async () => {
    const { firmware } = await connected(urbanCatalog());
    expect(["Name", "Firmware", "Board", "Build", "Transport", "Session", "Uptime", "Health"].map(property)).toEqual([
      "ALTRUIST-TEST",
      "altruist-urban",
      "urban-esp32c6",
      "urban-esp32c6/0.8.0+5c582f4a.20261122",
      "Unsecured BLE",
      "ready",
      "1h 2m 3s",
      "degraded",
    ]);
    expect(links(panel("Services"))).toEqual([
      ["#/control/diagnostics/wireless", "wirelessdegraded"],
      ["#/control/diagnostics/sensors", "sensorsok"],
      ["#/control/diagnostics/system", "systemok"],
      ["#/control/diagnostics/logging", "loggingunknown"],
    ]);
    expect(rows(panel("Needs attention"))).toEqual([["warning", "wireless", "connection_timeout", "42s"]]);
    expect(links(panel("Needs attention"))).toEqual([["#/control/diagnostics/wireless", "wireless"]]);
    expect(links(panel("Quick actions"))).toEqual([
      ["#/control/config", "Configuration2 sections"],
      ["#/control/actions", "Actions9 actions"],
      ["#/control/diagnostics", "Diagnostics4 services"],
      ["#/firmware", "Firmware"],
    ]);
    expect(root.textContent).toMatch(/Last updated \d\d:\d\d:\d\d/);
    expect(root.textContent).not.toContain("STALE");
    // Only the detail of the service with a problem is read.
    expect(asked(firmware, "getServiceStatus")).toBe(1);
  });

  it("takes the device health from the firmware, not from the services", async () => {
    const catalog = urbanCatalog();
    catalog.health = DeviceHealth.ERROR;
    for (const service of catalog.services!) service.health = ServiceHealth.OK;
    await connected(catalog);
    expect(property("Health")).toBe("error");
    expect(panel("Needs attention").textContent).toContain("The device reports its health as error, but no service reports a problem.");
  });

  it("names an issue the schema does not know by its code, and reports a failed detail read", async () => {
    const catalog = urbanCatalog();
    catalog.services![1]!.health = ServiceHealth.ERROR;
    catalog.services![1]!.issues = [{ code: 777, name: "", severity: IssueSeverity.CRITICAL, ageMs: 3_600_000 }];
    const firmware = new FakeFirmware(catalog);
    const answer = firmware.answer.bind(firmware);
    let broken = true;
    firmware.answer = (request) => {
      if (broken && request.request.case === "getServiceStatus" && request.request.value.serviceId === 1) firmware.refuse = ErrorCode.INTERNAL;
      const reply = answer(request);
      firmware.refuse = null;
      return reply;
    };
    const services = createServices(firmware.connector());
    await services.session.connect();
    await show(services);
    const [failed, issue] = rows(panel("Needs attention"));
    expect(failed?.slice(0, 2)).toEqual(["degraded", "wireless"]);
    expect(failed?.[2]).toContain("Could not read the issues: ");
    expect(issue).toEqual(["critical", "sensors", "code 777", "1h 0m 0s"]);

    broken = false;
    button("Refresh").click();
    await settle();
    expect(rows(panel("Needs attention"))[0]).toEqual(["warning", "wireless", "connection_timeout", "42s"]);
  });

  it("shows the empty states of a firmware that lists nothing", async () => {
    await connected(minimalCatalog());
    expect(property("Health")).toBe("ok");
    expect(panel("Services").textContent).toContain("The device reports no services.");
    expect(panel("Needs attention").textContent).toContain("Nothing needs attention.");
    expect(links(panel("Quick actions"))).toEqual([["#/firmware", "Firmware"]]);
    expect(panel("Quick actions").textContent).toContain("Actions: none on this device");
  });

  it("keeps the last readings after a disconnect and marks them stale", async () => {
    const { firmware, services } = await connected(urbanCatalog());
    firmware.drop();
    await settle();
    expect(root.textContent).toContain("STALE");
    expect(root.textContent).toContain("Last updated");
    expect(property("Uptime")).toBe("1h 2m 3s");
    expect(property("Session")).toBe("error");
    expect(rows(panel("Needs attention"))).toHaveLength(1);
    expect(button("Refresh").disabled).toBe(true);

    await services.session.connect();
    await settle();
    expect(root.textContent).not.toContain("STALE");
    expect(button("Refresh").disabled).toBe(false);
  });

  it("shows a failed first read, then keeps older data next to a failed refresh", async () => {
    const { firmware, services } = await connected(urbanCatalog());
    firmware.refuse = ErrorCode.INTERNAL;
    button("Refresh").click();
    await settle();
    expect(root.querySelector("[role=status]")?.textContent).toMatch(/^The last refresh failed: /);
    expect(property("Uptime")).toBe("1h 2m 3s");

    services.session.summary.clear();
    await services.session.summary.refresh();
    await settle();
    expect(root.querySelector("[role=status]")?.textContent).toMatch(/^Could not read the device: /);
    expect(property("Uptime")).toBe("—");
  });

  it("asks the device again on every poll, reads changed issues, and stops when it is left", async () => {
    vi.useFakeTimers();
    const firmware = new FakeFirmware(urbanCatalog());
    const services = createServices(firmware.connector());
    await services.session.connect();
    render(<ServicesProvider value={services}><Dashboard /></ServicesProvider>, root);
    await vi.advanceTimersByTimeAsync(1000);
    const summaries = asked(firmware, "getServicesStatus");
    const details = asked(firmware, "getServiceStatus");

    firmware.uptimeMs += 5000n;
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked(firmware, "getServicesStatus")).toBe(summaries + 1);
    expect(asked(firmware, "getServiceStatus")).toBe(details);
    expect(property("Uptime")).toBe("1h 2m 8s");
    // The issue is still the one that was read, five seconds older.
    expect(rows(panel("Needs attention"))[0]?.[3]).toMatch(/^4[67]s$/);

    const wireless = firmware.catalog.services![0]!;
    wireless.revision = 5;
    wireless.issues = [{ code: 301, name: "no_ip", severity: IssueSeverity.ERROR, ageMs: 1000 }];
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked(firmware, "getServiceStatus")).toBe(details + 1);

    render(null, root);
    const requests = firmware.requests.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(firmware.requests).toHaveLength(requests);
  });
});
