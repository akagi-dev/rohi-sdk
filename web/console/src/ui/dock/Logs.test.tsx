// @vitest-environment happy-dom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServices, ServicesProvider, type Services } from "../../app/services";
import { FakeFirmware, minimalCatalog, sampleLog, urbanCatalog, type FakeCatalog } from "../../core/control/fake-firmware";
import type { LogEntry } from "../../core/logs/buffer";
import { ErrorCode } from "../../gen/rohi/control/v2/control_pb";
import { download } from "../download";
import { Logs } from "./Logs";

vi.mock("../download", () => ({ download: vi.fn() }));

let root: HTMLDivElement;
let firmware: FakeFirmware;
let services: Services;

beforeEach(() => {
  vi.mocked(download).mockClear();
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(async () => {
  await act(() => services.logs.follow(false));
  render(null, root);
  root.remove();
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

async function setup({ catalog = urbanCatalog(), connect = true }: { catalog?: FakeCatalog; connect?: boolean } = {}) {
  firmware = new FakeFirmware(catalog);
  services = createServices(firmware.connector());
  if (connect) await services.session.connect();
  await act(() => render(<ServicesProvider value={services}><Logs /></ServicesProvider>, root));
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

const click = (label: string) =>
  act(async () => {
    button(label).click();
    await settle();
  });

const change = (selector: string, value: string, event: "change" | "input" = "change") =>
  act(() => {
    const control = get<HTMLInputElement | HTMLSelectElement>(selector);
    control.value = value;
    control.dispatchEvent(new Event(event, { bubbles: true }));
  });

const setLevel = (value: string) => change("select[aria-label='Minimum level']", value);
const setCategory = (value: string) => change("select[aria-label='Category']", value);
const search = (value: string) => change("input[type=search]", value, "input");

const list = () => get("[role=log]");
const rows = () => [...root.querySelectorAll<HTMLElement>(".log-row")];
const messages = () => rows().map((row) => row.querySelector(".log-message")?.textContent);
const markers = () => [...root.querySelectorAll(".log-marker")].map((row) => row.textContent);
const status = () => get(".dock-status").textContent ?? "";
const actions = () => firmware.requests.filter((r) => r.request.case === "invokeAction").length;

const record = (n: number, more: object = {}): LogEntry => ({
  kind: "record",
  session: 7,
  record: { sequence: BigInt(n), monotonicMs: BigInt(n), wallTime: null, level: "info", truncated: false, target: "test", message: `m${n}`, ...more },
});
const MARKERS: LogEntry[] = [
  { kind: "gap", session: 7, lost: 12n },
  { kind: "restart", session: 8 },
];
const append = (...entries: LogEntry[]) => act(() => services.logs.buffer.append(entries));

describe("Logs", () => {
  it("asks the device for nothing until the user does", async () => {
    await setup();
    await act(settle);
    expect(actions()).toBe(0);
    expect(status()).toContain("ready");
    expect(list().textContent).toContain("Press Load");
    expect(list().getAttribute("aria-label")).toBe("Device log");
    expect(list().tabIndex).toBe(0);
    for (const control of root.querySelectorAll("select, input")) expect(control.getAttribute("aria-label")).toBeTruthy();
  });

  it("loads the records into columns", async () => {
    await setup();
    await click("Load");
    expect(rows()).toHaveLength(5);
    const cells = (index: number) => [...rows()[index]!.children].map((cell) => cell.textContent);
    expect(cells(0)).toEqual(["+0.120s", "info", "system", "Boot complete (reset=power_on)"]);
    const at = new Date("2026-12-25T00:41:07.860Z");
    const two = (n: number) => String(n).padStart(2, "0");
    expect(cells(3)).toEqual([`${two(at.getHours())}:${two(at.getMinutes())}:07.860`, "error", "sensor.sds011", "Read failed (attempt=3)"]);
    expect(rows()[3]!.children[0]!.getAttribute("title")).toBe("2026-12-25T00:41:07.860Z, 2950 ms since boot");
    expect(rows().every((row) => row.className === "log-row")).toBe(true);
    expect(rows().map((row) => row.children[1]!.className)).toEqual(["", "", "warn", "error", "dim"]);
    expect(status()).toContain("ready");
    expect(status()).toContain("5 / 5 entries");
  });

  it("filters by level, category and text", async () => {
    await setup();
    await click("Load");
    await setLevel("warn");
    expect(messages()).toEqual(["Connection lost (reason=beacon_timeout)", "Read failed (attempt=3)"]);
    expect(status()).toContain("2 / 5 entries");
    await setLevel("");

    const names = [...root.querySelectorAll("select[aria-label='Category'] option")].map((option) => option.textContent);
    expect(names).toEqual(["all categories", "sensor", "system", "telemetry", "wifi", "sensor.sds011"]);
    await setCategory("sensor");
    expect(messages()).toEqual(["Read failed (attempt=3)"]);
    await setCategory("wifi");
    expect(rows()).toHaveLength(2);
    await search("LOST");
    expect(messages()).toEqual(["Connection lost (reason=beacon_timeout)"]);
    await setCategory("");
    await search("Telemetry");
    expect(messages()).toEqual(["Packet queued (size_b=96)"]);
    await search("nothing like this");
    expect(list().textContent).toBe("No record passes the filter.");
  });

  it("keeps the chosen category listed after its records are gone", async () => {
    await setup();
    await click("Load");
    await setCategory("sensor.sds011");
    await click("Clear");
    expect(get<HTMLSelectElement>("select[aria-label='Category']").value).toBe("sensor.sds011");
  });

  it("shows gaps and restarts whatever the filter", async () => {
    await setup();
    await click("Load");
    await append(...MARKERS, { kind: "gap", session: 8, lost: 1n });
    await setLevel("error");
    await setCategory("system");
    await search("nothing like this");
    expect(rows()).toHaveLength(0);
    expect(markers()).toEqual([
      "12 records were overwritten on the device before they could be read",
      "The device restarted: its log starts over (session 8)",
      "1 record was overwritten on the device before they could be read",
    ]);
  });

  it("marks truncated records and renders device text as text", async () => {
    await setup();
    await append(record(1, { truncated: true, message: "<img src=x>", target: "<b>x</b>" }));
    expect(messages()).toEqual(["<img src=x> (truncated)"]);
    expect(list().querySelector("img, b")).toBeNull();
  });

  it("shows the newest 500 rows and counts what the buffer dropped", async () => {
    await setup();
    await append(...Array.from({ length: 2003 }, (_, i) => record(i)));
    expect(rows()).toHaveLength(500);
    expect(messages().at(-1)).toBe("m2002");
    expect(status()).toContain("showing the newest 500 of 2000");
    expect(status()).toContain("3 dropped from the local buffer");
  });

  it("clears the view only", async () => {
    await setup();
    await click("Load");
    const before = firmware.requests.length;
    await click("Clear");
    expect(rows()).toHaveLength(0);
    expect(firmware.requests).toHaveLength(before);
    expect(button("Clear").title).toContain("this view only");
  });

  it("exports the whole buffer, not the filtered view", async () => {
    await setup();
    expect(button("Export .log").disabled).toBe(true);
    await click("Load");
    await append(...MARKERS);
    await setLevel("error");
    expect(button("Export .log").title).toContain("all 7 entries");
    await click("Export .log");
    await click("Export .jsonl");
    const [text, json] = vi.mocked(download).mock.calls;
    expect(text![0]).toMatch(/^rohi-logs-\d{8}-\d{6}\.log$/);
    expect(String(text![1]).split("\n").slice(0, 5)).toEqual(sampleLog());
    expect(String(text![1]).trimEnd().split("\n")).toHaveLength(7);
    expect(json![0]).toMatch(/\.jsonl$/);
    expect(String(json![1]).trimEnd().split("\n").map((line) => JSON.parse(line).message ?? "marker")).toHaveLength(7);
    expect(status()).toContain("exported 7 entries to rohi-logs-");
  });

  it.each(["Load", "Follow"])("says when the firmware has no log service (%s)", async (action) => {
    await setup({ catalog: minimalCatalog() });
    await click(action);
    expect(list().textContent).toBe("This firmware has no log service.");
    expect(status()).toContain("no log service on this device");
    expect(button("Load").disabled).toBe(true);
    expect(button("Follow").disabled).toBe(true);
    expect(services.logs.following.value).toBe(false);
  });

  it("follows on request and stops when the device goes away, keeping the records", async () => {
    await setup();
    await click("Follow");
    expect(services.logs.following.value).toBe(true);
    expect(button("Follow").getAttribute("aria-pressed")).toBe("true");
    expect(status()).toContain("following");
    expect(rows()).toHaveLength(5);
    await click("Follow");
    expect(services.logs.following.value).toBe(false);
    expect(button("Follow").getAttribute("aria-pressed")).toBe("false");

    await click("Follow");
    await act(() => firmware.drop());
    expect(services.logs.following.value).toBe(false);
    expect(rows()).toHaveLength(5);
    expect(button("Load").disabled).toBe(true);
    expect(button("Follow").disabled).toBe(true);
    expect(button("Export .log").disabled).toBe(false);
    expect(status()).toContain("not connected");
  });

  it("is idle before any connection", async () => {
    await setup({ connect: false });
    expect(button("Load").disabled).toBe(true);
    expect(status()).toContain("not connected");
    expect(list().textContent).toContain("Connect a device");
  });

  it("shows why a read failed", async () => {
    await setup();
    await click("Load");
    firmware.refuse = ErrorCode.INTERNAL;
    await click("Load");
    expect(get(".dock-status .error").textContent).toBe(services.logs.error.value);
    expect(services.logs.error.value).not.toBe("");
    expect(rows()).toHaveLength(5);
  });

  it("stays at the end only while the user is there", async () => {
    await setup();
    const box = list();
    Object.defineProperties(box, { clientHeight: { value: 100 }, scrollHeight: { get: () => 100 + 20 * rows().length } });
    const scrollTo = (top: number) =>
      act(() => {
        box.scrollTop = top;
        box.dispatchEvent(new Event("scroll"));
      });
    await append(...Array.from({ length: 10 }, (_, i) => record(i)));
    expect(box.scrollTop).toBe(300);
    await scrollTo(40);
    await append(record(10));
    expect(box.scrollTop).toBe(40);
    await scrollTo(220);
    await append(record(11));
    expect(box.scrollTop).toBe(340);
  });

  it("follows again after the view was emptied while the user was at its top", async () => {
    await setup();
    const box = list();
    Object.defineProperties(box, { clientHeight: { value: 100 }, scrollHeight: { get: () => Math.max(100, 20 * rows().length) } });
    await append(...Array.from({ length: 10 }, (_, i) => record(i)));
    await act(() => {
      box.scrollTop = 0;
      box.dispatchEvent(new Event("scroll"));
    });
    await append(record(10));
    expect(box.scrollTop).toBe(0);
    // Emptying the view moves nothing, so no scroll event says that the user is at the end again.
    await act(() => services.logs.clear());
    await append(...Array.from({ length: 12 }, (_, i) => record(20 + i)));
    expect(box.scrollTop).toBe(240);
  });
});
