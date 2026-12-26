// @vitest-environment happy-dom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSerialServices, createServices, ServicesProvider, type Services } from "../../app/services";
import { FakeFirmware, minimalCatalog, scalar, urbanCatalog, type FakeCatalog } from "../../core/control/fake-firmware";
import type { Scalar } from "../../core/control/values";
import { LogsStore } from "../../core/logs/store";
import { DeviceSession } from "../../core/session/session";
import { ValueKind } from "../../gen/rohi/control/v2/control_pb";
import { Configuration } from "./Configuration";

const WIRELESS = 0x1001n;
const LOGGING = 0x1002n;

let root: HTMLDivElement;
let firmware: FakeFirmware;
let services: Services;

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(async () => {
  await act(() => render(null, root));
  await services.session.disconnect();
  root.remove();
});

const wait = (ms = 0) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
async function until(check: () => unknown, what: string) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await wait(5);
  }
  throw new Error(`Timed out waiting for ${what}: ${root.textContent}`);
}
const show = async (...path: string[]) => {
  await act(() => render(<ServicesProvider value={services}><Configuration path={path} /></ServicesProvider>, root));
  await until(() => !text().includes("Reading the"), "the first read");
};

async function open(path: string[], { catalog = urbanCatalog(), prepare, timeoutMs }: { catalog?: FakeCatalog; prepare?: () => void; timeoutMs?: number } = {}) {
  firmware = new FakeFirmware(catalog);
  prepare?.();
  if (timeoutMs === undefined) services = createServices(firmware.connector());
  else {
    const session = new DeviceSession(firmware.connector(), timeoutMs);
    services = { ...createSerialServices(), session, logs: new LogsStore(session) };
  }
  await services.session.connect();
  await show(...path);
}

const text = () => root.textContent ?? "";
const row = (name: string): HTMLTableRowElement => {
  const found = [...root.querySelectorAll<HTMLTableRowElement>("tbody tr")].find((r) => r.querySelector("th")?.firstChild?.textContent === name);
  if (!found) throw new Error(`no field ${name}: ${text()}`);
  return found;
};
const cells = (name: string) => [...row(name).querySelectorAll("td")].map((c) => c.textContent);
const tags = (name: string) => [...row(name).querySelectorAll("th .badge")].map((b) => b.textContent);
const input = (name: string) => row(name).querySelector<HTMLInputElement | HTMLSelectElement>("input, select")!;
const button = (label: string, within: Element = root): HTMLButtonElement => {
  const found = [...within.querySelectorAll("button")].find((b) => b.textContent === `[ ${label} ]`);
  if (!found) throw new Error(`no button ${label}: ${text()}`);
  return found;
};
const click = (label: string, within?: Element) => act(() => button(label, within).click());
const type = (name: string, value: string) =>
  act(() => {
    const control = input(name);
    control.value = value;
    control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
const patches = () =>
  firmware.requests.flatMap((r) => (r.request.case === "patchConfigSection" ? [r.request.value] : [])).map((p) => ({ dryRun: p.dryRun, fields: p.mutations.map((m) => [m.fieldId, m.operation.case, m.operation.value]) }));
const resets = () => firmware.requests.flatMap((r) => (r.request.case === "resetConfigSection" ? [r.request.value.dryRun] : []));

describe("sections and fields", () => {
  it("lists what the device has and hints without a selection", async () => {
    await open([]);
    expect([...root.querySelectorAll(".list a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["wireless", "#/control/config/wireless"],
      ["logging", "#/control/config/logging"],
    ]);
    expect(text()).toContain("Choose a section");
    expect(firmware.requests.some((r) => r.request.case === "getConfigSchema")).toBe(false);
  });

  it("shows every field of a section with type, unit, tags and value", async () => {
    await open(["wireless"], { prepare: () => firmware.overrides.set(WIRELESS, new Map<number, Scalar | "none">([[1, scalar.text("lab")], [2, scalar.text("hunter2")], [4, "none"]])) });
    expect(root.querySelector('[aria-current="true"]')?.textContent).toBe("wireless");
    expect([...root.querySelectorAll("dl.kv dt")].map((d) => d.textContent)).toEqual(["Schema version", "Config version", "Read at"]);
    expect([...root.querySelectorAll("tbody th")].map((h) => h.firstChild?.textContent)).toEqual(["wifi_ssid", "wifi_password", "wifi_scan_timeout", "ble_name", "power_save", "mac"]);
    expect(cells("wifi_ssid").slice(0, 2)).toEqual(["text", "lab"]);
    expect(tags("wifi_ssid")).toEqual(["overridden", "optional"]);
    expect(cells("wifi_password").slice(0, 2)).toEqual(["text", "set (hidden)"]);
    expect(tags("wifi_password")).toEqual(["overridden", "optional", "secret"]);
    expect(cells("wifi_scan_timeout").slice(0, 2)).toEqual(["unsigned (ms)", "20000 ms"]);
    expect(tags("wifi_scan_timeout")).toEqual(["default"]);
    expect(cells("ble_name").slice(0, 2)).toEqual(["text", "none"]);
    expect(tags("ble_name")).toEqual(["overridden", "optional"]);
    expect(cells("power_save").slice(0, 2)).toEqual(["choice", "minimum"]);
    expect(cells("mac")).toEqual(["hex bytes", "246f28001234", ""]);
    expect(tags("mac")).toEqual(["default", "read-only"]);
    expect(input("wifi_scan_timeout").getAttribute("aria-label")).toBe("New value of wifi_scan_timeout");
  });

  it("shows the other section, an unset secret and an empty text", async () => {
    await open(["logging"], { prepare: () => firmware.overrides.set(WIRELESS, new Map([[1, scalar.text("")]])) });
    expect(["level", "persist", "offset", "gain"].map((n) => cells(n).slice(0, 2))).toEqual([
      ["choice", "info"],
      ["bool", "true"],
      ["integer", "-5"],
      ["float", "1.5"],
    ]);
    await show("wireless");
    expect(cells("wifi_password")[1]).toBe("not set");
    expect(cells("wifi_ssid")[1]).toBe("(empty)");
  });

  it("says when there are no sections or not this one", async () => {
    await open(["wifi"]);
    expect(text()).toContain('The section "wifi" is not on this device.');
    await act(() => render(null, root));
    await open([], { catalog: minimalCatalog() });
    expect(text()).toBe("This device has no configuration sections.");
  });

  it("offers a retry after a failed read", async () => {
    await open([]);
    firmware.refuse = 4;
    await show("wireless");
    await until(() => root.querySelector("[role=alert]"), "the error");
    expect(root.querySelector("[role=alert]")?.textContent).toContain("Could not read the section");
    firmware.refuse = null;
    await click("Retry");
    await until(() => text().includes("wifi_ssid"), "the fields");
    expect(root.querySelector("[role=alert]")).toBeNull();
  });
});

describe("draft", () => {
  it("sends nothing while editing and can be undone and discarded", async () => {
    await open(["wireless"]);
    const before = firmware.requests.length;
    expect(["Validate", "Apply", "Discard", "Reset section"].map((l) => button(l).disabled)).toEqual([true, true, true, true]);
    await type("wifi_scan_timeout", "5000");
    expect(row("wifi_scan_timeout").textContent).toContain("will be set to 5000 ms");
    expect(cells("wifi_scan_timeout")[1]).toBe("20000 ms");
    expect(root.querySelector('[aria-current="true"]')?.textContent).toContain("unsaved edits: 1");
    expect(button("Apply").disabled).toBe(false);

    await click("Undo", row("wifi_scan_timeout"));
    expect(input("wifi_scan_timeout").value).toBe("20000");
    expect(document.activeElement).toBe(input("wifi_scan_timeout"));
    expect(button("Apply").disabled).toBe(true);

    await type("power_save", "2");
    expect(row("power_save").textContent).toContain("will be set to maximum");
    await click("Discard");
    expect(input("power_save").value).toBe("1");
    expect(firmware.requests.length).toBe(before);
  });

  it("keeps the draft of a section that was left, and drops it with the connection", async () => {
    await open(["wireless"]);
    await type("wifi_ssid", "lab");
    await show("logging");
    expect(root.querySelector(".list")?.textContent).toContain("wirelessunsaved edits: 1");
    await show("wireless");
    expect(input("wifi_ssid").value).toBe("lab");

    firmware.drop();
    await wait();
    expect(input("wifi_ssid").value).toBe("lab");
    await act(() => services.session.connect());
    await until(() => root.querySelector("tbody tr"), "the fields");
    expect(input("wifi_ssid").value).toBe("");
    expect(text()).not.toContain("unsaved edits");
  });

  it("shows a parse error at the field and sends nothing", async () => {
    await open(["wireless"], { prepare: () => firmware.overrides.set(WIRELESS, new Map([[3, scalar.u64(7)]])) });
    const before = firmware.requests.length;
    await type("wifi_scan_timeout", "soon");
    expect(row("wifi_scan_timeout").querySelector("[role=alert]")?.textContent).toBe("Enter a whole number, zero or more");
    expect([button("Validate").disabled, button("Apply").disabled, button("Discard").disabled]).toEqual([true, true, false]);
    await click("Apply");
    expect(firmware.requests.length).toBe(before);

    // Another request while the text is wrong must not break the view.
    await click("Reset section");
    await click("Reset");
    await until(() => text().includes("Reset: the values shown"), "the reset");
    expect(input("wifi_scan_timeout").value).toBe("soon");
  });

  it("does not split more than 8 edits", async () => {
    const catalog = urbanCatalog();
    for (let id = 10; id < 19; id++) catalog.sections![1]!.fields.push({ id, name: `extra${id}`, kind: ValueKind.U64, default: scalar.u64(0) });
    await open(["logging"], { catalog });
    for (let id = 10; id < 18; id++) await type(`extra${id}`, "1");
    expect(button("Apply").disabled).toBe(false);
    await type("extra18", "1");
    expect([button("Validate").disabled, button("Apply").disabled]).toEqual([true, true]);
    expect(text()).toContain("at most 8 changes at once and this draft has 9");
    expect(patches()).toEqual([]);
  });
});

describe("validate and apply", () => {
  it("validates without storing", async () => {
    await open(["wireless"]);
    await type("ble_name", "kitchen");
    await click("Validate");
    await until(() => text().includes("Valid: nothing was stored"), "the answer");
    expect(patches()).toEqual([{ dryRun: true, fields: [[4, "stringValue", "kitchen"]] }]);
    expect(firmware.overrides.size).toBe(0);
    expect(input("ble_name").value).toBe("kitchen");
    expect(document.activeElement).toBe(button("Validate"));
  });

  it("shows the refusal of the device and keeps the draft", async () => {
    await open(["wireless"]);
    await type("wifi_password", "hunter2");
    await type("wifi_scan_timeout", "5000");
    await click("Validate");
    await until(() => root.querySelector("p[role=alert]"), "the refusal");
    expect(root.querySelector("p[role=alert]")?.textContent).toContain("The device refused the value");
    expect(firmware.overrides.size).toBe(0);
    expect(input("wifi_scan_timeout").value).toBe("5000");
  });

  it("applies exactly the edited fields in one request and shows what the device reports", async () => {
    await open(["wireless"]);
    await type("wifi_ssid", "lab");
    await type("wifi_scan_timeout", "5000");
    const reads = firmware.requests.filter((r) => r.request.case === "getConfigSection").length;
    // The device rounds: its own value has to win over the draft.
    const effective = firmware.effective.bind(firmware);
    vi.spyOn(firmware, "effective").mockImplementation((section, own) => {
      const values = effective(section, own);
      if (values.get(3)?.value === 5000n) values.set(3, scalar.u64(5120));
      return values;
    });
    await click("Apply");
    await until(() => text().includes("Applied"), "the read-back");
    expect(patches()).toEqual([{ dryRun: false, fields: [[1, "stringValue", "lab"], [3, "u64Value", 5000n]] }]);
    expect(firmware.requests.filter((r) => r.request.case === "getConfigSection").length).toBe(reads + 1);
    expect(cells("wifi_ssid")[1]).toBe("lab");
    expect(tags("wifi_ssid")).toContain("overridden");
    expect(cells("wifi_scan_timeout")[1]).toBe("5120 ms");
    expect(input("wifi_scan_timeout").value).toBe("5120");
    expect(text()).not.toContain("will be set");
    expect(button("Apply").disabled).toBe(true);
    expect(document.activeElement?.textContent).toContain("Applied");
    expect(text()).not.toContain("after a restart");
  });

  it("sends none, default and a value as different operations", async () => {
    await open(["wireless"], { prepare: () => firmware.overrides.set(WIRELESS, new Map([[1, scalar.text("lab")], [3, scalar.u64(7)]])) });
    expect([...row("power_save").querySelectorAll("button")]).toEqual([]);
    expect([...row("ble_name").querySelectorAll("button")].map((b) => b.textContent)).toEqual(["[ None ]"]);
    await click("None", row("wifi_ssid"));
    await click("Default", row("wifi_scan_timeout"));
    await type("power_save", "0");
    expect(row("wifi_ssid").textContent).toContain("will be set to none");
    expect(row("wifi_scan_timeout").textContent).toContain("will follow the firmware default");
    await click("Apply");
    await until(() => text().includes("Applied"), "the read-back");
    expect(patches()[0]?.fields.map((f) => f.slice(0, 2))).toEqual([[1, "none"], [3, "clear"], [5, "enumValue"]]);
    expect(firmware.overrides.get(WIRELESS)).toEqual(new Map<number, unknown>([[1, "none"], [5, expect.objectContaining({ value: 0 })]]));
    expect(cells("wifi_ssid")[1]).toBe("none");
    expect(tags("wifi_scan_timeout")).toEqual(["default"]);
  });

  it("notes a needed restart until the section is left, and restarts nothing", async () => {
    await open(["wireless"]);
    await type("ble_name", "kitchen");
    await click("Apply");
    await until(() => text().includes("The change takes effect after a restart"), "the note");
    expect(root.querySelector('a[href="#/control/actions"]')).toBeTruthy();
    await until(() => text().includes("Applied"), "the read-back");
    await type("wifi_ssid", "lab");
    expect(text()).toContain("The change takes effect after a restart");
    expect(firmware.invoked).toEqual([]);
    await show("logging");
    await show("wireless");
    expect(text()).not.toContain("The change takes effect after a restart");
  });
});

describe("reset", () => {
  const prepare = () => firmware.overrides.set(WIRELESS, new Map([[1, scalar.text("lab")], [4, scalar.text("kitchen")]]));

  it("asks first; cancel changes nothing", async () => {
    await open(["wireless"], { prepare });
    await click("Reset section");
    await until(() => text().includes("A restart will be needed."), "the dry run");
    expect(text()).toContain("Removes every override of wireless: the firmware defaults apply again. 2 fields are overridden now.");
    expect(document.activeElement).toBe(button("Cancel"));
    await click("Cancel");
    expect(resets()).toEqual([true]);
    expect(firmware.overrides.get(WIRELESS)?.size).toBe(2);
    expect(document.activeElement).toBe(button("Reset section"));
  });

  it("resets after the confirmation and shows the defaults", async () => {
    await open(["wireless"], { prepare });
    await click("Reset section");
    await wait(5);
    await click("Reset");
    await until(() => text().includes("Reset: the values shown"), "the read-back");
    expect(resets()).toEqual([true, false]);
    expect(firmware.overrides.has(WIRELESS)).toBe(false);
    expect(cells("wifi_ssid")[1]).toBe("none");
    expect(tags("wifi_ssid")).toEqual(["default", "optional"]);
    expect(button("Reset section").disabled).toBe(true);
    expect(document.activeElement?.textContent).toContain("Reset: the values shown");
    expect(firmware.invoked).toEqual([]);
  });
});

describe("secrets", () => {
  const SECRET = "correct-horse-battery";
  const leaked = () => document.body.textContent?.includes(SECRET) || document.body.innerHTML.includes(SECRET);

  it("takes a secret masked and forgets it once it was sent", async () => {
    const logged = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    await open(["wireless"], { prepare: () => firmware.overrides.set(WIRELESS, new Map([[1, scalar.text("lab")], [2, scalar.text("old")]])) });
    expect(input("wifi_password").getAttribute("type")).toBe("password");
    expect(input("wifi_password").value).toBe("");
    expect(text()).not.toContain("Unsecured BLE");
    await type("wifi_password", SECRET);
    expect(text()).toContain("Unsecured BLE");
    expect(row("wifi_password").textContent).toContain("will be replaced");
    expect(document.body.textContent).not.toContain(SECRET);
    await click("Apply");
    await until(() => text().includes("Applied"), "the read-back");
    expect(firmware.overrides.get(WIRELESS)?.get(2)).toMatchObject({ value: SECRET });
    expect(cells("wifi_password")[1]).toBe("set (hidden)");
    expect(input("wifi_password").value).toBe("");
    expect(leaked()).toBe(false);
    expect(logged.flatMap((spy) => spy.mock.calls)).toEqual([]);
    logged.forEach((spy) => spy.mockRestore());
  });

  it("forgets it after a refusal too, and does not go on without it", async () => {
    await open(["wireless"]);
    await type("wifi_password", SECRET);
    await click("Apply");
    await until(() => root.querySelector("p[role=alert]"), "the refusal");
    expect(input("wifi_password").value).toBe("");
    expect(leaked()).toBe(false);
    expect(row("wifi_password").querySelector("[role=alert]")?.textContent).toBe("Type the value again, or undo the edit");
    await type("wifi_ssid", "lab");
    expect(button("Apply").disabled).toBe(true);
  });

  describe("typed and not sent", () => {
    const TYPED = "hunter2hunter2";
    const gone = () => {
      expect([...document.querySelectorAll<HTMLInputElement>("input, select")].filter((c) => c.value.includes(TYPED))).toEqual([]);
      expect(document.body.innerHTML).not.toContain(TYPED);
    };
    const askedAgain = () => {
      gone();
      expect(input("wifi_password").value).toBe("");
      expect(row("wifi_password").querySelector("[role=alert]")?.textContent).toBe("Type the value again, or undo the edit");
      expect(input("wifi_ssid").value).toBe("lab");
    };

    async function edited() {
      await open(["wireless"]);
      await type("wifi_ssid", "lab");
      await type("wifi_password", TYPED);
      expect(input("wifi_password").value).toBe(TYPED);
    }

    it("is forgotten when the section is left, and the other edits stay", async () => {
      await edited();
      await show("logging");
      gone();
      expect(root.querySelector(".list")?.textContent).toContain("wirelessunsaved edits: 2");
      await show("wireless");
      askedAgain();
      expect([button("Validate").disabled, button("Apply").disabled]).toEqual([true, true]);
      await click("Apply");
      expect(patches()).toEqual([]);
    });

    it("is forgotten when the whole area is left", async () => {
      await edited();
      await act(() => render(null, root));
      await show("wireless");
      askedAgain();
    });

    it("is forgotten also by a return before the next paint", async () => {
      await edited();
      await act(() => {
        render(null, root);
        render(<ServicesProvider value={services}><Configuration path={["wireless"]} /></ServicesProvider>, root);
        expect(input("wifi_password").value).toBe("");
      });
      askedAgain();
    });

    it("stays between Validate and Apply, and is forgotten when the section is left after a Validate", async () => {
      await edited();
      await click("Validate");
      await until(() => text().includes("Valid: nothing was stored"), "the answer");
      expect(input("wifi_password").value).toBe(TYPED);
      expect(button("Apply").disabled).toBe(false);
      expect(document.body.innerHTML).not.toContain(TYPED);
      await show("logging");
      await show("wireless");
      askedAgain();
    });

    it.each(["before", "after"])("is forgotten when the section is left during a Validate that ends %s the return", async (end) => {
      await edited();
      let finish = () => {};
      const patchConfig = services.session.patchConfig.bind(services.session);
      vi.spyOn(services.session, "patchConfig").mockImplementation(async (...args) => {
        await new Promise<void>((resolve) => (finish = resolve));
        return patchConfig(...args);
      });
      await click("Validate");
      expect(root.querySelector("[role=status]")?.textContent).toBe("Validating");
      await show("logging");
      if (end === "before") {
        await act(() => finish());
        await wait(5);
      }
      await show("wireless");
      gone();
      expect(input("wifi_password").value).toBe("");
      if (end === "after") await act(() => finish());
      await until(() => text().includes("Valid: nothing was stored"), "the answer");
      askedAgain();
      expect(patches()).toEqual([{ dryRun: true, fields: [[1, "stringValue", "lab"], [2, "stringValue", TYPED]] }]);
    });

    it("is forgotten when the device goes away", async () => {
      await edited();
      await act(() => firmware.drop());
      await wait();
      askedAgain();
    });
  });

  it("types a secret bool or choice masked, and lists the accepted texts", async () => {
    const catalog = urbanCatalog();
    catalog.sections![1]!.fields.push(
      { id: 10, name: "hidden_flag", kind: ValueKind.BOOL, secret: true },
      { id: 11, name: "hidden_level", kind: ValueKind.ENUM, enumId: 1, secret: true },
    );
    await open(["logging"], { catalog });
    const hint = (name: string) => document.getElementById(input(name).getAttribute("aria-describedby")!.split(" ").at(-1)!)?.textContent;
    for (const name of ["hidden_flag", "hidden_level"]) {
      expect(row(name).querySelector("select")).toBeNull();
      expect(input(name).getAttribute("type")).toBe("password");
    }
    expect(hint("hidden_flag")).toBe("Type true or false.");
    expect(hint("hidden_level")).toBe("Type a number: 0 = error, 1 = warn, 2 = info, 3 = debug.");
    expect(row("level").querySelector("select")).toBeTruthy();

    await type("hidden_level", "loud");
    expect(row("hidden_level").querySelector("[role=alert]")).toBeTruthy();
    expect(hint("hidden_level")).toContain("0 = error");
    await type("hidden_flag", "false");
    await type("hidden_level", "3");
    expect(row("hidden_level").textContent).toContain("will be replaced");
    await click("Apply");
    await until(() => text().includes("Applied"), "the read-back");
    expect(patches()[0]?.fields).toEqual([[10, "boolValue", false], [11, "enumValue", 3]]);
  });
});

describe("a device that does not answer", () => {
  it("keeps the last values and the draft after a disconnect, with everything disabled", async () => {
    await open(["wireless"], { prepare: () => firmware.overrides.set(WIRELESS, new Map([[1, scalar.text("lab")]])) });
    await type("wifi_scan_timeout", "5000");
    await click("Reset section");
    await act(() => firmware.drop());
    await wait();
    expect(text()).toContain("STALE");
    expect(cells("wifi_ssid")[1]).toBe("lab");
    expect(input("wifi_scan_timeout").value).toBe("5000");
    expect([...root.querySelectorAll<HTMLButtonElement>("button, input, select")].filter((c) => !c.disabled)).toEqual([]);
  });

  it("sends an unanswered patch once, says so and reads the section when the device is back", async () => {
    await open(["logging"], { timeoutMs: 100 });
    await type("offset", "9");
    firmware.silent = true;
    await click("Apply");
    expect(button("Apply").disabled).toBe(true);
    expect(root.querySelector("[role=status]")?.textContent).toBe("Applying");
    await until(() => text().includes("Outcome unknown"), "the outcome");
    await until(() => text().includes("Could not read the section"), "the failed read-back");
    expect(input("offset").value).toBe("9");
    // The device did store it, and answers something again.
    firmware.overrides.set(LOGGING, new Map([[3, scalar.i64(9)]]));
    firmware.silent = false;
    await act(() => services.session.summary.refresh());
    await until(() => cells("offset")[1] === "9", "the read-back");
    expect(text()).toContain("Outcome unknown");
    expect(input("offset").value).toBe("9");
    expect(patches().length).toBe(1);
  });

  it("says when a stored change could not be read back", async () => {
    await open(["logging"], { timeoutMs: 100 });
    await type("offset", "9");
    const answer = firmware.answer.bind(firmware);
    vi.spyOn(firmware, "answer").mockImplementation((request) => {
      const reply = answer(request);
      if (request.request.case === "patchConfigSection") firmware.silent = true;
      return reply;
    });
    await click("Apply");
    await until(() => text().includes("Applied, but the section could not be read back"), "the outcome");
    expect(cells("offset")[1]).toBe("-5");
    expect(text()).toContain("STALE");
  });
});
