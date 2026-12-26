// @vitest-environment happy-dom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServices, ServicesProvider, type Services } from "../../app/services";
import { FakeFirmware, scalar, urbanCatalog } from "../../core/control/fake-firmware";
import { ValueKind } from "../../gen/rohi/control/v2/control_pb";
import { download } from "../download";
import { Terminal } from "./Terminal";

vi.mock("../download", () => ({ download: vi.fn() }));

const SECRET = "hunter2-top-secret";

let root: HTMLDivElement;
let firmware: FakeFirmware;
let services: Services;

beforeEach(async () => {
  root = document.createElement("div");
  document.body.append(root);
  firmware = new FakeFirmware(urbanCatalog());
  services = createServices(firmware.connector());
  await services.session.connect();
  await vi.waitFor(() => expect(services.session.actions.state.value.value).toBeDefined());
  await act(() => render(<ServicesProvider value={services}><Terminal /></ServicesProvider>, root));
  input().focus();
});

afterEach(async () => {
  await act(() => render(null, root));
  root.remove();
  await services.session.disconnect();
});

const input = () => root.querySelector("input")!;
const prompt = () => root.querySelector(".terminal-prompt")!.textContent;
const lines = () => [...root.querySelectorAll(".terminal-line")].map((line) => line.textContent);
const output = () => lines().join("\n");
const stop = () => root.querySelector("button");

/** Returns whether the key was left to the browser. */
async function press(key: string, init: KeyboardEventInit = {}, target: Element = input()): Promise<boolean> {
  let passed = false;
  await act(() => void (passed = target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }))));
  return passed;
}

function type(text: string): void {
  input().value = text;
  input().setSelectionRange(text.length, text.length);
}

/** Types a line, runs it and waits until it ends or asks something. */
async function enter(text: string): Promise<void> {
  type(text);
  await press("Enter");
  await vi.waitFor(() => expect(stop() === null || prompt() !== "rohi $").toBe(true));
}

describe("Terminal", () => {
  it("has the exact prompt, a banner and an accessible input and output", () => {
    expect(prompt()).toBe("rohi $");
    expect(output()).toContain("Not a shell: it runs rohi commands against the connected device");
    expect(output()).toContain("`help`");
    expect(input().getAttribute("aria-label")).toBe("rohi command");
    expect(input().getAttribute("autocomplete")).toBe("off");
    expect(input().getAttribute("autocapitalize")).toBe("off");
    expect(String(input().spellcheck)).not.toBe("true");
    const log = root.querySelector(".dock-output")!;
    expect([log.getAttribute("role"), log.getAttribute("aria-live"), log.getAttribute("aria-label"), log.getAttribute("tabindex")]).toEqual([
      "log",
      "polite",
      "Terminal output",
      "0",
    ]);
  });

  it("echoes the line, runs it and empties the input", async () => {
    await enter("info");
    expect(lines()).toContain("rohi $ info");
    expect(output()).toMatch(/Firmware: +altruist-urban/);
    expect(input().value).toBe("");
    await enter("info | grep");
    expect(root.querySelector(".terminal-line.error")?.textContent).toContain("not a shell");
    await enter("");
    expect(lines().at(-1)).toBe("rohi $ ");
  });

  it("shows device text as text", async () => {
    firmware.overrides.set(0x1001n, new Map([[1, scalar.text("<img src=x>")]]));
    await enter("config wireless");
    expect(output()).toContain("<img src=x>");
    expect(root.querySelector("img")).toBeNull();
  });

  it("goes through the history and back to the draft", async () => {
    await enter("info");
    await enter("config");
    type("dra");
    await press("ArrowUp");
    expect(input().value).toBe("config");
    await press("ArrowUp");
    expect(input().value).toBe("info");
    await press("ArrowDown");
    await press("ArrowDown");
    expect(input().value).toBe("dra");
  });

  it("completes with Tab and leaves the focus alone when there is nothing to complete", async () => {
    expect(await press("Tab")).toBe(true);
    type("inf");
    expect(await press("Tab")).toBe(false);
    expect(input().value).toBe("info ");
    expect(await press("Tab")).toBe(true);
    type("sta");
    expect(await press("Tab", { shiftKey: true })).toBe(true);
    expect(input().value).toBe("sta");
  });

  it("completes the common prefix first and lists the candidates on the second Tab", async () => {
    type("wireless w");
    await press("Tab");
    expect(input().value).toBe("wireless wifi_");
    const before = lines().length;
    await press("Tab");
    expect(lines().slice(before)).toEqual(["wifi_scan  wifi_reconnect"]);
    type("wireless wifi_s");
    await press("Tab");
    expect(input().value).toBe("wireless wifi_scan ");
  });

  it("completes in the middle of a line", async () => {
    type("conf wireless");
    input().setSelectionRange(4, 4);
    await press("Tab");
    expect(input().value).toBe("config wireless");
    expect(input().selectionStart).toBe(6);
  });

  it("leaves Tab to the browser on a word that is complete", async () => {
    type("config wireless");
    input().setSelectionRange(6, 6);
    for (let times = 0; times < 3; times++) expect(await press("Tab")).toBe(true);
    expect(input().value).toBe("config wireless");
    expect(input().selectionStart).toBe(6);
  });

  it("clears with Ctrl+L", async () => {
    await enter("info");
    expect(await press("l", { ctrlKey: true })).toBe(false);
    expect(lines()).toEqual([]);
  });

  it("does not take a second line while a command runs, and interrupts it with Ctrl+C", async () => {
    type("status --watch");
    await press("Enter");
    await vi.waitFor(() => expect(output()).toContain("Uptime:"));
    expect(stop()?.textContent).toBe("[ Stop ]");
    type("info");
    await press("Enter");
    expect(input().value).toBe("info");
    expect(lines()).not.toContain("rohi $ info");

    input().setSelectionRange(0, 4);
    expect(await press("c", { ctrlKey: true })).toBe(true);
    expect(stop()).not.toBeNull();
    input().setSelectionRange(4, 4);
    expect(await press("c", { ctrlKey: true })).toBe(false);
    await vi.waitFor(() => expect(stop()).toBeNull());
    expect(lines().at(-1)).toBe("Stopped.");
    expect(input().value).toBe("info");
    await press("c", { ctrlKey: true });
    expect(input().value).toBe("");
  });

  it("asks for a secret in a masked input and keeps it nowhere", async () => {
    await enter("config wireless wifi_ssid=LAB wifi_password=-");
    const masked = input();
    expect(masked.type).toBe("password");
    expect(prompt()).toBe("wifi_password:");
    expect(document.activeElement).toBe(masked);
    expect(output()).toContain("Unsecured BLE: the value is sent without encryption.");
    type(SECRET);
    await press("Enter");
    await vi.waitFor(() => expect(stop()).toBeNull());

    expect(firmware.overrides.get(0x1001n)?.get(2)).toEqual(scalar.text(SECRET));
    expect(input().type).toBe("text");
    expect(input()).not.toBe(masked);
    expect(document.activeElement).toBe(input());
    expect(masked.value).toBe("");
    expect(prompt()).toBe("rohi $");
    expect(lines()).toContain("wifi_password: (hidden)");
    expect(document.body.innerHTML).not.toContain(SECRET);
    await press("ArrowUp");
    expect(input().value).toBe("config wireless wifi_ssid=LAB wifi_password=-");
    await press("ArrowUp");
    expect(input().value).toBe("config wireless wifi_ssid=LAB wifi_password=-");
  });

  it.each([["Escape", {}], ["c", { ctrlKey: true }]] as const)("cancels a masked prompt with %s", async (key, init) => {
    await enter("config wireless wifi_password=-");
    type(SECRET);
    await press(key, init);
    await vi.waitFor(() => expect(stop()).toBeNull());
    expect(lines().at(-1)).toBe("Cancelled. Nothing was changed.");
    expect(input().type).toBe("text");
    expect(input().value).toBe("");
    expect(firmware.overrides.size).toBe(0);
  });

  it("does not offer a line with a secret value again", async () => {
    await enter("info");
    for (const line of [`config wireless wifi_password=${SECRET}`, `identity provision ${SECRET}`, `cofig wireless wifi_password=${SECRET}`, `config wireless ${SECRET}`]) {
      await enter(line);
      expect(document.body.innerHTML).not.toContain(SECRET);
      expect(lines().at(-1)).toContain("not kept in the history");
      await press("ArrowUp");
      expect(input().value).toBe("info");
      type("");
    }
    expect(lines()).toContain("rohi $ config wireless wifi_password=(hidden)");
  });

  const refused = () => firmware.requests.filter(({ request }) => ["patchConfigSection", "resetConfigSection", "invokeAction"].includes(request.case ?? ""));
  const MISPLACED = [
    ["config wifi_password=hunter2", "config (hidden)"],
    ["identity hunter2", "identity (hidden)"],
    ["action identity secret=hunter2", "action identity (hidden)"],
    ["wifi_password=hunter2", "(hidden)"],
    ["config reset wireless wifi_password=hunter2", "config reset wireless (hidden)"],
    ["config wireless -o wifi_password=hunter2", "config wireless -o (hidden)"],
    ['"config wireless wifi_password=hunter2', "(hidden) (hidden) (hidden)"],
    ["identity provision hunter2c2VjcmV0cw==", "identity provision (hidden)"],
    ["action identity provision hunter2c2VjcmV0cw==", "action identity provision (hidden)"],
    ["config wireless hunter2aHVudGVyMg=", "config wireless (hidden)"],
    ["config wireless wifi_password hunter2aHVudGVyMg=", "config wireless (hidden) (hidden)"],
    ["config logging wifi_password=hunter2", "config logging (hidden)"],
    ["action wireless set_channel secret=hunter2", "action wireless set_channel (hidden)"],
  ] as const;

  it.each(MISPLACED)("neither shows, keeps nor sends the secret of: %s", async (line, shown) => {
    await enter("info");
    for (const connected of [true, false]) {
      if (!connected) await act(() => services.session.disconnect());
      await enter(line);
      expect(document.body.innerHTML).not.toContain("hunter2");
      expect(lines()).toContain(`rohi $ ${shown}`);
      expect(lines().at(-1)).toBe("The line is not kept in the history: it may hold a secret.");
      await press("ArrowUp");
      expect(input().value).toBe("info");
      type("");
      await press("l", { ctrlKey: true });
    }
    expect(refused()).toEqual([]);
  });

  it("never shows a secret while the device does not answer", async () => {
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(document.body.innerHTML));
    observer.observe(root, { childList: true, characterData: true, subtree: true });
    firmware.silent = true;
    type("config wireless wifi_password=hunter2");
    await press("Enter");
    expect(stop()).not.toBeNull();
    expect(lines().at(-1)).toBe("rohi $ config wireless (hidden)");
    expect(document.body.innerHTML).not.toContain("hunter2");
    await press("c", { ctrlKey: true });
    await vi.waitFor(() => expect(stop()).toBeNull());
    expect(document.body.innerHTML).not.toContain("hunter2");
    await press("ArrowUp");
    expect(input().value).toBe("");
    observer.disconnect();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join()).not.toContain("hunter2");
  });

  it("shows and keeps a harmless line, at the latest when the schema was read", async () => {
    const line = "config wireless wifi_scan_timeout=5000";
    await enter(line);
    expect(lines()).toContain(`rohi $ ${line}`);
    expect(output()).not.toContain("not kept");
    await press("ArrowUp");
    expect(input().value).toBe(line);

    firmware.silent = true;
    await press("Enter");
    expect(lines().at(-1)).toBe(`rohi $ ${line}`);
    await press("c", { ctrlKey: true });
    await vi.waitFor(() => expect(stop()).toBeNull());
    await press("ArrowUp");
    expect(input().value).toBe(line);
  });

  it("does not send a confirmed action after Ctrl+C", async () => {
    await enter("action system");
    firmware.silent = true;
    const blocking = services.session.summary.refresh();
    await enter("system factory_reset");
    type("yes");
    await press("Enter");
    await press("c", { ctrlKey: true });
    await vi.waitFor(() => expect(stop()).toBeNull());
    expect(lines().at(-1)).toBe("Cancelled. Nothing was sent.");
    await services.session.disconnect();
    await blocking;
    expect(refused()).toEqual([]);
    expect(firmware.invoked).toEqual([]);
  });

  it("lists no candidate of the device as a line of its own", async () => {
    firmware.catalog.sections!.push({ id: 0x1003n, name: "wire\nrohi $ info", fields: [] });
    await services.session.sections.refresh();
    type("config w");
    await press("Tab");
    await press("Tab");
    expect(lines().at(-1)).toBe("wireless  wire\\nrohi $ info");
  });

  it("asks yes or no and takes only a yes", async () => {
    await enter("logs clear");
    expect(prompt()).toBe("Continue? [y/N]");
    expect(output()).toContain("The log history of the device will be removed");
    await press("Enter");
    await vi.waitFor(() => expect(stop()).toBeNull());
    expect(firmware.invoked).toEqual([]);
    await enter("logs clear");
    type("y");
    await press("Enter");
    await vi.waitFor(() => expect(output()).toContain("The log history was cleared"));
    expect(lines()).toContain("Continue? [y/N] y");
  });

  it("keeps what was typed ahead out of the answer", async () => {
    type("logs clear");
    await press("Enter");
    type("y");
    await vi.waitFor(() => expect(prompt()).toBe("Continue? [y/N]"));
    expect(input().value).toBe("");
    await press("Escape");
    await vi.waitFor(() => expect(stop()).toBeNull());
    expect(input().value).toBe("y");
    expect(firmware.invoked).toEqual([]);
  });

  it("saves downloads through the browser", async () => {
    await enter("logs download");
    expect(vi.mocked(download).mock.calls.map(([name]) => name)).toEqual(["rohi1.log", "rohi2.log"]);
  });

  it("bounds the scrollback", async () => {
    firmware.catalog.sections!.push({ id: 0x1003n, name: "long", fields: Array.from({ length: 2100 }, (_, at) => ({ id: at + 1, name: `field${at}`, kind: ValueKind.BOOL })) });
    await services.session.sections.refresh();
    await enter("config long");
    expect(lines()).toHaveLength(2000);
    expect(output()).not.toContain("Not a shell: it runs");
  });

  it("focuses the input on a click and stores nothing", async () => {
    input().blur();
    await act(() => root.querySelector<HTMLElement>(".dock-output")!.click());
    expect(document.activeElement).toBe(input());
    await enter("info");
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it("stops the running command when it is removed", async () => {
    type("logs -f");
    await press("Enter");
    await vi.waitFor(() => expect(output()).toContain("Boot complete"));
    await act(() => render(null, root));
    const requests = firmware.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(firmware.requests).toHaveLength(requests);
  });
});
