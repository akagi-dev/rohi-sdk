// @vitest-environment happy-dom
import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServices, ServicesProvider, type Services } from "../../app/services";
import { FakeFirmware, urbanCatalog } from "../../core/control/fake-firmware";
import { DeviceHealth } from "../../gen/rohi/control/v2/control_pb";
import { ConnectionBar } from "./ConnectionBar";
import { Dock, type DockTab } from "./Dock";
import { areaOf, href, navigate, route } from "./router";

const tick = async (times = 5) => {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  localStorage.clear();
});
afterEach(() => {
  render(null, root);
  root.remove();
});

const key = (target: EventTarget, init: KeyboardEventInit) => target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));

describe("router", () => {
  it("maps the hash to an area and falls back to the Dashboard", async () => {
    expect(areaOf([])).toBe("dashboard");
    expect(areaOf(["nonsense"])).toBe("dashboard");
    expect(areaOf(["control", "config", "wireless"])).toBe("control");
    expect(href("control", "config", "a b/c")).toBe("#/control/config/a%20b%2Fc");
    navigate("control", "actions", "a b");
    await tick();
    expect(route.value).toEqual(["control", "actions", "a b"]);
    navigate("dashboard");
    await tick();
  });
});

describe("Dock", () => {
  const tabs: DockTab[] = [
    { id: "terminal", label: "Terminal", render: () => <p>terminal body</p> },
    { id: "logs", label: "Logs", status: "following", render: () => <p>logs body</p> },
  ];
  const toggle = () => root.querySelector<HTMLButtonElement>(".dock-toggle")!;
  const body = () => root.querySelector<HTMLElement>("#dock-body")!;
  const panel = (id: string) => root.querySelector<HTMLElement>(`#panel-${id}`)!;

  it("is collapsed by default and keeps every tab mounted", () => {
    render(<Dock label="Dock" tabs={tabs} />, root);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(body().hidden).toBe(true);
    expect(root.textContent).toContain("terminal body");
    expect(root.textContent).toContain("logs body");
    expect(root.querySelector("#tab-logs")?.textContent).toContain("following");
  });

  it("opens from the toggle, from a tab and from Ctrl+`", async () => {
    render(<Dock label="Dock" tabs={tabs} />, root);
    toggle().click();
    await tick();
    expect(body().hidden).toBe(false);
    expect(panel("terminal").hidden).toBe(false);
    expect(panel("logs").hidden).toBe(true);

    toggle().click();
    await tick();
    expect(body().hidden).toBe(true);
    root.querySelector<HTMLButtonElement>("#tab-logs")!.click();
    await tick();
    expect(body().hidden).toBe(false);
    expect(panel("logs").hidden).toBe(false);
    expect(root.querySelector("#tab-logs")?.getAttribute("aria-selected")).toBe("true");

    key(window, { key: "`", ctrlKey: true });
    await tick();
    expect(body().hidden).toBe(true);
  });

  it("moves the focus to the toggle when what held it is hidden, and changes once for a held key", async () => {
    render(<Dock label="Dock" tabs={[{ id: "terminal", label: "Terminal", render: () => <input id="line" /> }]} initial="terminal" />, root);
    await tick();
    const line = root.querySelector<HTMLInputElement>("#line")!;
    line.focus();
    key(window, { key: "`", ctrlKey: true });
    await tick();
    expect(body().hidden).toBe(true);
    expect(document.activeElement).toBe(toggle());
    // The repeats of a held key change nothing.
    key(window, { key: "`", ctrlKey: true, repeat: true });
    key(window, { key: "`", ctrlKey: true, repeat: true });
    await tick();
    expect(body().hidden).toBe(true);
    // A backtick typed with AltGr, which is Ctrl+Alt to the browser, is not the shortcut.
    key(window, { key: "`", ctrlKey: true, altKey: true });
    await tick();
    expect(body().hidden).toBe(true);
  });

  it("opens on the tab it is told to", () => {
    render(<Dock label="Dock" tabs={tabs} initial="logs" />, root);
    expect(body().hidden).toBe(false);
    expect(panel("logs").hidden).toBe(false);
  });

  it("is resized with the keyboard on its grip and remembers the height", async () => {
    render(<Dock label="Dock" tabs={tabs} initial="terminal" />, root);
    const grip = root.querySelector<HTMLElement>("[role=separator]")!;
    expect(grip.tabIndex).toBe(0);
    key(grip, { key: "ArrowUp" });
    await tick();
    const height = Number(localStorage.getItem("rohi.dock.height"));
    expect(height).toBeGreaterThan(0);
    expect(body().style.height).toBe(`${height}px`);
  });
});

describe("ConnectionBar", () => {
  const show = (services: Services) =>
    render(
      <ServicesProvider value={services}>
        <ConnectionBar />
      </ServicesProvider>,
      root,
    );

  it("names the device, marks the link as unsecured and shows the health the firmware reports", async () => {
    const firmware = new FakeFirmware(urbanCatalog());
    const services = createServices(firmware.connector());
    show(services);
    expect(root.textContent).toContain("No device");

    await services.session.connect();
    await tick();
    expect(root.textContent).toContain("ALTRUIST-TEST");
    expect(root.textContent).toContain("urban-esp32c6/0.8.0+5c582f4a.20261122");
    expect(root.textContent).toContain("Unsecured BLE");
    expect(root.textContent).toContain("ready");
    expect(root.textContent).toContain("health degraded");

    const release = services.session.hold();
    await tick();
    expect(root.textContent).toContain("busy");
    release();
  });

  it("keeps the identity as stale and says why the link ended", async () => {
    const firmware = new FakeFirmware(urbanCatalog());
    const services = createServices(firmware.connector());
    show(services);
    await services.session.connect();
    firmware.drop("The device disconnected");
    await tick();
    expect(root.textContent).toContain("ALTRUIST-TEST");
    expect(root.textContent).toContain("STALE");
    expect(root.textContent).not.toContain("Unsecured BLE");
    expect(root.querySelector("[role=alert]")?.textContent).toBe("The device disconnected");
  });

  it("disconnects on request without reporting a problem", async () => {
    const services = createServices(new FakeFirmware(urbanCatalog()).connector());
    show(services);
    await services.session.connect();
    await tick();
    [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("Disconnect"))!.click();
    await tick();
    expect(services.session.state.value).toBe("disconnected");
    expect(root.querySelector("[role=alert]")).toBeNull();
  });

  it("reads the health again after a change made on a screen that does not read it", async () => {
    const firmware = new FakeFirmware(urbanCatalog());
    const services = createServices(firmware.connector());
    show(services);
    await services.session.connect();
    await tick();
    expect(root.textContent).toContain("health degraded");
    // The device changes with an action; no Dashboard is on screen to poll.
    firmware.catalog.health = DeviceHealth.ERROR;
    const reconnect = (await services.session.findAction("wireless", "wifi_reconnect"))!;
    await services.session.invoke(reconnect, []);
    await tick();
    expect(root.textContent).toContain("health error");
  });

  it("keeps one button in place, and the focus on it, through connecting and disconnecting", async () => {
    const services = createServices(new FakeFirmware(urbanCatalog()).connector());
    show(services);
    const button = root.querySelector<HTMLButtonElement>(".connection .btn")!;
    const status = root.querySelector("[role=status]")!;
    expect(status.textContent).toBe("");
    button.focus();
    await services.session.connect();
    await tick();
    expect(root.querySelector(".connection .btn")).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toContain("Disconnect");
    expect(root.querySelector("[role=status]")).toBe(status);
    button.click();
    await tick();
    expect(services.session.state.value).toBe("disconnected");
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toContain("Connect via Bluetooth");
  });

  it("explains a browser without Web Bluetooth instead of offering a dead button", () => {
    show(createServices(new FakeFirmware(urbanCatalog()).connector()));
    const connect = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("Connect via Bluetooth"))!;
    expect(connect.getAttribute("aria-disabled")).toBe("true");
    expect(connect.title).toMatch(/Web Bluetooth|secure page/);
    expect(root.textContent).toContain("Bluetooth is not available in this browser");
    connect.click();
    expect(root.querySelector("[role=status]")?.textContent).toBe("");
  });
});
