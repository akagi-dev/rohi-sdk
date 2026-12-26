// @vitest-environment happy-dom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSerialServices, createServices, ServicesProvider, type SerialServices } from "../../app/services";
import { FakeFirmware, urbanCatalog } from "../../core/control/fake-firmware";
import { fakeRelease, fakeRom, image } from "../../core/firmware/testkit";
import { Firmware } from "./Firmware";

const connect = vi.hoisted(() => vi.fn());
vi.mock("../../core/firmware/esptool", () => ({ connect }));

const images = [image("esp32c3", 4), image("esp32c6", 8)];
let root: HTMLDivElement;

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "serial", { value: {}, configurable: true });
  vi.stubGlobal("fetch", fakeRelease(images).fetch);
});

afterEach(() => {
  render(null, root);
  root.remove();
  Reflect.deleteProperty(navigator, "serial");
  vi.unstubAllGlobals();
  connect.mockReset();
});

const draw = (services: SerialServices) =>
  act(() => render(<ServicesProvider value={services}><Firmware /></ServicesProvider>, root));

/** Draws and waits until the manifest was loaded or found missing. */
async function show(services: SerialServices = createSerialServices()) {
  await draw(services);
  await vi.waitFor(() => expect(root.textContent).not.toContain("Loading…"));
  return services;
}

const panel = (name: string) => root.querySelector<HTMLElement>(`section[aria-label="${name}"]`);
const installButton = () => panel("Install over USB")!.querySelector("button")!;
const consent = () => root.querySelector<HTMLInputElement>("input[type=checkbox]")!;
const status = () => root.querySelector("[role=status]")!.textContent;

function selectNamed(label: string): HTMLSelectElement {
  const found = [...root.querySelectorAll("label")].find((l) => l.firstChild?.textContent === label)?.querySelector("select");
  if (!found) throw new Error(`no select ${label}`);
  return found;
}

async function chooseChip(chip: string) {
  await act(() => {
    selectNamed("Chip").value = chip;
    selectNamed("Chip").dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function connected() {
  const services = createServices(new FakeFirmware(urbanCatalog()).connector());
  await services.session.connect();
  return services;
}

describe("without a device session", () => {
  it("shows the releases and the USB install, and nothing about an installed firmware", async () => {
    await show();
    expect(panel("Installed firmware")).toBeNull();
    expect(root.textContent).not.toContain("Bluetooth session");
    expect(panel("Releases")!.textContent).toContain("commit 7ea7a40312e1, built 2026-12-22");
    expect(panel("Releases")!.querySelector("a")!.href).toBe("https://github.com/akagi-dev/rohi-sdk/actions/runs/1");
    expect(selectNamed("Firmware").value).toBe("altruist-urban");
    expect([...selectNamed("Chip").options].map((o) => o.text)).toEqual(["Select chip", "ESP32-C3", "ESP32-C6"]);
  });

  it("offers Nightly only", async () => {
    await show();
    const [nightly, stable] = selectNamed("Channel").options;
    expect([nightly!.disabled, stable!.disabled]).toEqual([false, true]);
    expect(stable!.text).toContain("not published yet");
  });

  it("shows an honest empty state without a manifest", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    await show();
    expect(panel("Releases")!.textContent).toContain("No supported releases available");
    expect(panel("Releases")!.querySelectorAll("select")).toHaveLength(1);
    expect(installButton().disabled).toBe(true);
    expect(consent().disabled).toBe(true);
  });

  it("has no Bluetooth update to offer", async () => {
    await show();
    expect(panel("Update over Bluetooth")!.textContent).toContain("does not support updates over Bluetooth yet. Use USB.");
    expect(panel("Update over Bluetooth")!.querySelector("button, input, [role=progressbar]")).toBeNull();
  });

  it("says when the browser cannot install", async () => {
    Reflect.deleteProperty(navigator, "serial");
    await show();
    await chooseChip("esp32c3");
    await vi.waitFor(() => expect(status()).toContain("verified and ready"));
    await act(() => consent().click());
    expect(root.textContent).toContain("This browser cannot install firmware over USB.");
    expect(installButton().disabled).toBe(true);
  });

  it("installs only after the image is verified and the consent is given", async () => {
    await show();
    expect(consent().disabled).toBe(true);
    await chooseChip("esp32c3");
    await vi.waitFor(() => expect(status()).toBe("Altruist Urban for ESP32-C3 is verified and ready (0.1 MiB)."));
    expect(installButton().disabled).toBe(true);
    await act(() => consent().click());
    expect(installButton().disabled).toBe(false);
    connect.mockRejectedValue(new DOMException("", "NotFoundError"));
    await act(() => installButton().click());
    await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toBe("No device was selected."));
    expect(installButton().disabled).toBe(true);
    expect(consent().checked).toBe(false);
  });

  it("keeps showing a running install after the area was left and opened again", async () => {
    const services = await show();
    await chooseChip("esp32c3");
    await vi.waitFor(() => expect(consent().disabled).toBe(false));
    await act(() => consent().click());
    const { session } = fakeRom();
    let fail = (_: Error) => {};
    session.write = (_, progress) => {
      progress(42);
      return new Promise((_, reject) => (fail = reject));
    };
    connect.mockResolvedValue({ session, port: {}, close: async () => {} });
    await act(() => installButton().click());
    await vi.waitFor(() => expect(status()).toBe("Writing firmware…"));
    await act(() => render(null, root));
    await draw(services);
    expect(root.querySelector("[role=progressbar]")!.getAttribute("aria-valuenow")).toBe("42");
    expect(installButton().disabled).toBe(true);
    expect(selectNamed("Chip").disabled).toBe(true);
    fail(new Error("lost"));
    await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toContain("may not start until you install again"));
    expect(root.querySelector("[role=progressbar]")).toBeNull();
  });
});

describe("in the workspace", () => {
  it.each([
    ["5c582f4a", "The device runs this nightly build."],
    ["0a582f4a", "The device runs another build."],
  ])("compares the device with a release of commit %s…", async (sha8, text) => {
    vi.stubGlobal("fetch", fakeRelease(images, { commit: sha8.padEnd(40, "0") }).fetch);
    const services = await connected();
    await show(services);
    const installed = panel("Installed firmware")!;
    expect(installed.textContent).toContain("urban-esp32c6/0.8.0+5c582f4a.20261122");
    expect(installed.textContent).toContain(text);
    expect(installed.textContent).toContain("not reported by the device");
    expect(installed.textContent).not.toContain("STALE");
    expect(root.textContent).toContain("its Bluetooth session will drop by itself");
    await act(() => services.session.disconnect());
    expect(installed.textContent).toContain("STALE");
    expect(root.textContent).not.toContain("its Bluetooth session will drop");
  });

  it("does not need a device", async () => {
    await show(createServices(new FakeFirmware(urbanCatalog()).connector()));
    expect(panel("Installed firmware")!.textContent).toContain("No device connected");
    expect(selectNamed("Firmware").disabled).toBe(false);
  });
});
