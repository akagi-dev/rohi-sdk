// @vitest-environment happy-dom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSerialServices, createServices, ServicesProvider, type SerialServices } from "../../app/services";
import { FakeFirmware, urbanCatalog } from "../../core/control/fake-firmware";
import { download } from "../download";
import { SerialMonitor } from "./SerialMonitor";
import { shift } from "./serial/view";

vi.mock("../download", () => ({ download: vi.fn() }));

const settle = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The port of `core/serial/source.test.ts`; touching `writable` fails. */
function fakePort() {
  const calls: string[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let writableTouched = false;
  const port = {
    readable: null as ReadableStream<Uint8Array> | null,
    signalError: null as Error | null,
    get writable(): never {
      writableTouched = true;
      throw new Error("the monitor must not write");
    },
    async open(o: { baudRate: number }) {
      calls.push(`open ${o.baudRate}`);
      this.readable = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    },
    async setSignals(s: { dataTerminalReady?: boolean; requestToSend?: boolean }) {
      if (this.signalError) throw this.signalError;
      calls.push(`dtr=${s.dataTerminalReady} rts=${s.requestToSend}`);
    },
    async close() {
      if (this.readable?.locked) throw new Error("the stream is locked");
      await settle();
      this.readable = null;
      calls.push("close");
    },
  };
  const push = (bytes: ArrayLike<number> | string) =>
    act(async () => {
      controller?.enqueue(typeof bytes === "string" ? new TextEncoder().encode(bytes) : Uint8Array.from(bytes));
      await settle(40);
    });
  const unplug = () =>
    act(async () => {
      controller?.error(new Error("The device has been lost."));
      await settle(40);
    });
  return { port, calls, push, unplug, writableTouched: () => writableTouched };
}

let root: HTMLDivElement;
let fake: ReturnType<typeof fakePort>;
let requestPort: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.mocked(download).mockClear();
  fake = fakePort();
  requestPort = vi.fn(async () => fake.port);
  Object.defineProperty(navigator, "serial", { configurable: true, value: { requestPort } });
  vi.stubGlobal("isSecureContext", true);
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
  Reflect.deleteProperty(navigator, "serial");
  vi.unstubAllGlobals();
});

async function show<T extends SerialServices>(services: T): Promise<T> {
  await act(() => render(<ServicesProvider value={services}><SerialMonitor /></ServicesProvider>, root));
  return services;
}

function get<T extends HTMLElement>(selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`no ${selector} in ${root.innerHTML}`);
  return element;
}

function button(label: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")].find((b) => b.textContent === `[ ${label} ]`);
  if (!found) throw new Error(`no button ${label}`);
  return found;
}

const click = (label: string, ms = 40) =>
  act(async () => {
    button(label).click();
    await settle(ms);
  });

const output = () => get("[role=log]");
const lines = () => [...root.querySelectorAll(".serial-line")].map((line) => line.textContent);
const status = () => get(".dock-status").textContent ?? "";

describe("Open, pressed twice", () => {
  it("asks for a port once", async () => {
    const services = createSerialServices();
    let asked = 0;
    let give: (port: SerialPort) => void = () => {};
    Object.defineProperty(navigator, "serial", {
      configurable: true,
      value: { requestPort: () => (asked++, new Promise<SerialPort>((resolve) => (give = resolve))) },
    });
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    const root = document.createElement("div");
    document.body.append(root);
    render(
      <ServicesProvider value={services}>
        <SerialMonitor />
      </ServicesProvider>,
      root,
    );
    const open = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("Open"))!;
    open.click();
    open.click();
    expect(asked).toBe(1);
    give({} as SerialPort);
    await new Promise((resolve) => setTimeout(resolve, 0));
    render(null, root);
    root.remove();
  });
});

describe("SerialMonitor", () => {
  it.each(["no Web Serial", "an insecure page"])("offers no controls with %s", async (reason) => {
    if (reason === "no Web Serial") Reflect.deleteProperty(navigator, "serial");
    else vi.stubGlobal("isSecureContext", false);
    await show(createSerialServices());
    expect(root.textContent).toContain("desktop Chrome or Edge over HTTPS");
    expect(root.querySelector("button, select, input")).toBeNull();
  });

  it("works with the serial services alone and only reads", async () => {
    const { serial } = await show(createSerialServices());
    expect(status()).toContain("closed");
    expect(status()).toContain("read-only");
    expect(output().getAttribute("aria-live")).toBe("off");
    expect(output().tabIndex).toBe(0);
    await act(() => {
      const select = get<HTMLSelectElement>("select");
      select.value = "9600";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("Open");
    expect(fake.calls[0]).toBe("open 9600");
    expect(status()).toContain("open at 9600 baud");
    expect(get<HTMLSelectElement>("select").disabled).toBe(true);
    await fake.push("boot\nlo");
    expect(lines()).toEqual(["-- Console open at 9600 baud --", "boot", "lo"]);
    expect(status()).toContain("7 bytes received");
    expect(root.querySelector("input, textarea, [contenteditable]")).toBeNull();

    await click("Close");
    expect(fake.calls.at(-1)).toBe("close");
    expect(serial.state.value).toBe("closed");
    expect(status()).toContain("closed");
    expect(lines()).toContain("boot");
    expect(fake.writableTouched()).toBe(false);
  });

  it("does not treat a cancelled chooser as an error, but shows other failures", async () => {
    await show(createSerialServices());
    requestPort.mockRejectedValueOnce(new DOMException("No port selected by the user.", "NotFoundError"));
    await click("Open");
    expect(root.querySelector("[role=alert]")).toBeNull();
    requestPort.mockRejectedValueOnce(new DOMException("Not allowed here.", "SecurityError"));
    await click("Open");
    expect(get("[role=alert]").textContent).toBe("Not allowed here.");
    expect(fake.calls).toEqual([]);
  });

  it("shows invalid bytes escaped and exports the exact bytes and the text", async () => {
    await show(createSerialServices());
    expect(button("Export .bin").disabled).toBe(true);
    await click("Open");
    await fake.push([0x41, 0xff, 0x00, 0x0a, 0x42]);
    expect(lines().slice(1)).toEqual(["A\\xff\\x00", "B"]);
    await click("Export .bin");
    await click("Export .log");
    const [bin, log] = vi.mocked(download).mock.calls;
    expect(bin![0]).toMatch(/^rohi-serial-\d{8}-\d{6}\.bin$/);
    expect([...(bin![1] as Uint8Array)]).toEqual([0x41, 0xff, 0x00, 0x0a, 0x42]);
    expect(log![0]).toMatch(/\.log$/);
    expect(log![1]).toBe("-- Console open at 115200 baud --\nA\\xff\\x00\nB");
  });

  it("freezes only the view while paused", async () => {
    const { serial } = await show(createSerialServices());
    await click("Open");
    await fake.push("one\n");
    await click("Pause");
    const frozen = lines();
    await fake.push("two\n");
    expect(serial.received.value).toBe(8);
    expect(lines()).toEqual(frozen);
    expect(status()).toContain("4 bytes arrived since");
    expect(button("Resume").getAttribute("aria-pressed")).toBe("true");
    await click("Resume");
    expect(lines().slice(1)).toEqual(["one", "two"]);
    expect(status()).not.toContain("paused");

    await click("Pause");
    await click("Clear");
    expect(lines()).toEqual([]);
    await fake.push("abc");
    expect(lines()).toEqual([]);
    expect(status()).toContain("3 bytes arrived since");
  });

  it("resets through RTS and writes nothing", async () => {
    await show(createSerialServices());
    expect(button("Reset").disabled).toBe(true);
    await click("Open");
    const before = fake.calls.length;
    await click("Reset", 150);
    expect(fake.calls.slice(before)).toEqual(["dtr=false rts=true", "dtr=false rts=false"]);
    fake.port.signalError = new Error("Failed to set control signals.");
    await click("Reset", 150);
    expect(lines().at(-1)).toBe("-- Reset failed: Failed to set control signals. --");
    expect(fake.writableTouched()).toBe(false);
  });

  it("says that the device was unplugged and keeps the output", async () => {
    await show(createSerialServices());
    await click("Open");
    await fake.push("last");
    await fake.unplug();
    expect(get("[role=alert]").textContent).toBe("Device disconnected");
    expect(status()).toContain("closed");
    expect(lines()).toContain("last");
    expect(button("Open").disabled).toBe(false);
  });

  it("gives way to the flasher", async () => {
    const { ports, serial } = await show(createSerialServices());
    await click("Open");
    await act(async () => {
      await ports.acquire("flasher", async () => {});
      await settle();
    });
    expect(serial.state.value).toBe("closed");
    expect(button("Open").disabled).toBe(true);
    expect(status()).toContain("Released for the installer");
    expect(status()).toContain("The installer is using the serial port");
  });

  it("scrolls to the end unless auto-scroll is off or the view is paused", async () => {
    await show(createSerialServices());
    await click("Open");
    const box = output();
    Object.defineProperty(box, "scrollHeight", { get: () => 20 * lines().length });
    await fake.push("a\nb\n");
    expect(box.scrollTop).toBe(60);
    await click("Auto-scroll");
    expect(button("Auto-scroll").getAttribute("aria-pressed")).toBe("false");
    await fake.push("c\n");
    expect(box.scrollTop).toBe(60);
    await click("Auto-scroll");
    expect(box.scrollTop).toBe(80);
    await click("Pause");
    box.scrollTop = 10;
    await fake.push("d\n");
    expect(box.scrollTop).toBe(10);
  });

  it("shows the newest 2000 lines and keeps the row of a line that is still shown", async () => {
    await show(createSerialServices());
    await click("Open");
    await fake.push(Array.from({ length: 2100 }, (_, i) => `line ${i}\n`).join(""));
    expect(lines()).toHaveLength(2000);
    expect(status()).toContain("showing the newest 2000 of 2101 lines");
    const row = [...root.querySelectorAll(".serial-line")].find((line) => line.textContent === "line 1000");
    await fake.push("more\nand more\n");
    expect(lines().at(-1)).toBe("and more");
    expect([...root.querySelectorAll(".serial-line")].find((line) => line.textContent === "line 1000")).toBe(row);
  });

  it("is independent of the device session", async () => {
    const firmware = new FakeFirmware(urbanCatalog());
    const services = createServices(firmware.connector());
    await services.session.connect();
    await show(services);
    await click("Open");
    await act(() => firmware.drop());
    expect(services.session.live.value).toBe(false);
    await fake.push("still here");
    expect(services.serial.state.value).toBe("open");
    expect(lines()).toContain("still here");
    expect(services.logs.buffer.entries()).toEqual([]);

    await act(async () => void (await services.session.connect()));
    expect(services.session.live.value).toBe(true);
    await fake.unplug();
    expect(services.serial.state.value).toBe("closed");
    expect(services.session.live.value).toBe(true);
  });
});

describe("shift", () => {
  it.each([
    [["a", "b"], ["a", "bc", "d"], 0],
    [["a", "b", "c"], ["b", "c", "d"], 1],
    [["a", "b", "c"], ["x", "y", "z"], 2],
    [["a", "a", "b", ""], ["a", "b", "c"], 1],
    [[], ["a"], 0],
  ])("%j to %j is %i", (before, after, gone) => {
    expect(shift(before, after)).toBe(gone);
  });
});
