// @vitest-environment happy-dom
import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServicesProvider, createSerialServices, type Services } from "../../app/services";
import { FakeFirmware, minimalCatalog, sampleLog, urbanCatalog, type FakeCatalog } from "../../core/control/fake-firmware";
import { LogsStore } from "../../core/logs/store";
import { DeviceSession } from "../../core/session/session";
import { ActionAccess, ErrorCode, ResultFormat, ValueKind } from "../../gen/rohi/control/v2/control_pb";
import { download } from "../download";
import { Actions } from "./Actions";

vi.mock("../download", () => ({ download: vi.fn() }));

let root: HTMLDivElement;
let firmware: FakeFirmware;
let services: Services;

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  vi.mocked(download).mockClear();
});

afterEach(async () => {
  render(null, root);
  root.remove();
  await services.session.disconnect();
});

const show = (...path: string[]) =>
  render(
    <ServicesProvider value={services}>
      <Actions path={path} />
    </ServicesProvider>,
    root,
  );

async function start(path: string[], catalog: FakeCatalog = urbanCatalog(), timeoutMs?: number) {
  firmware = new FakeFirmware(catalog);
  const session = new DeviceSession(firmware.connector(), timeoutMs);
  services = { ...createSerialServices(), session, logs: new LogsStore(session) };
  await session.connect();
  show(...path);
}

const until = (check: () => void) => vi.waitFor(check, { timeout: 2000, interval: 5 });
const shows = (text: string | RegExp) => until(() => expect(root.textContent).toMatch(text));
const all = (selector: string) => [...root.querySelectorAll<HTMLElement>(selector)];
const button = (label: string) => all("button").find((b) => b.textContent === `[ ${label} ]`) as HTMLButtonElement | undefined;

async function click(label: string) {
  await until(() => expect(button(label)?.disabled).toBe(false));
  button(label)!.click();
}

async function type(name: string, value: string) {
  const control = await vi.waitFor(() => {
    const label = all("label").find((l) => l.textContent?.startsWith(name));
    const found = label?.querySelector<HTMLInputElement | HTMLSelectElement>("input, select");
    if (!found) throw new Error(`no field ${name}`);
    return found;
  });
  control.value = value;
  control.dispatchEvent(new Event(control.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  return control;
}

const names = () => all(".list a").map((a) => a.textContent);

describe("the list", () => {
  it("groups the actions by service with their access", async () => {
    await start([]);
    await until(() => expect(names()).toHaveLength(9));
    expect(all("h3").map((h) => h.textContent)).toEqual(["wireless", "system", "identity", "logging"]);
    expect(names()).toContain("wifi_scanread");
    expect(names()).toContain("rebootmutate");
    expect(names()).toContain("factory_resetprovision");
    expect(all(".list .badge").map((b) => b.className)).toEqual(expect.arrayContaining(["badge ok", "badge warn", "badge err"]));
    expect(root.textContent).toContain("Choose an action.");
  });

  it("searches by service and action", async () => {
    await start([]);
    await type("Search", "logging cl");
    await until(() => expect(names()).toEqual(["clearmutate"]));
    await type("Search", "zzz");
    await shows("No action matches.");
  });

  it("marks the selected action and says what is not on the device", async () => {
    await start(["system", "reboot"]);
    await until(() => expect(all("[aria-current=true]").map((a) => a.getAttribute("href"))).toEqual(["#/control/actions/system/reboot"]));
    await shows("changes the device");
    show("system", "nope");
    await shows("system.nope is not on this device.");
    show("nope");
    await shows("nope is not on this device");
  });

  it("is empty for a firmware without actions", async () => {
    await start([], minimalCatalog());
    await shows("This device has no actions.");
  });

  it("offers a retry when the list or the schema cannot be read", async () => {
    await start([], minimalCatalog());
    await shows("no actions");
    render(null, root);
    firmware = new FakeFirmware(urbanCatalog());
    const session = new DeviceSession(firmware.connector());
    services = { ...createSerialServices(), session, logs: new LogsStore(session) };
    const answer = firmware.answer.bind(firmware);
    let failing: string | undefined = "listActions";
    firmware.answer = (request) => {
      firmware.refuse = request.request.case === failing ? ErrorCode.INTERNAL : null;
      return answer(request);
    };
    await session.connect();
    show("system", "reboot");
    await shows("The actions could not be read");
    failing = "getActionSchema";
    await click("Retry");
    await shows("The arguments could not be read");
    failing = undefined;
    await click("Retry");
    await until(() => expect(button("Run")).toBeTruthy());
  });
});

describe("running", () => {
  it("runs a read action at once and shows every record", async () => {
    await start(["wireless", "wifi_scan"]);
    await until(() => expect(button("Run")).toBeTruthy());
    button("Run")!.focus();
    await click("Run");
    await shows("3 records.");
    await until(() => expect(document.activeElement).toBe(button("Run")));
    expect(all("tbody tr").map((r) => [...r.children].map((c) => c.textContent))).toEqual([
      ["ROHI-LAB", "-48 dBm", "true"],
      ["guest", "-67 dBm", "false"],
      ["office", "-80 dBm", "true"],
    ]);
    expect(all("thead th").map((h) => h.textContent)).toEqual(["ssid", "rssi", "secure"]);
    expect(firmware.openPages.size).toBe(0);
    expect(firmware.invoked).toHaveLength(1);
  });

  it("asks before a mutating action; Cancel sends nothing, Confirm sends once", async () => {
    await start(["wireless", "wifi_reconnect"]);
    await click("Run");
    await shows("wireless.wifi_reconnect changes the runtime or the stored configuration of the device.");
    expect(button("Run")!.disabled).toBe(true);
    await click("Cancel");
    await until(() => expect(document.activeElement).toBe(button("Run")));
    expect(firmware.invoked).toEqual([]);

    await click("Run");
    await until(() => expect(button("Run wifi_reconnect")).toBeTruthy());
    const confirm = button("Run wifi_reconnect")!;
    confirm.click();
    confirm.click();
    await shows("Done: the device accepted the action.");
    expect(firmware.invoked).toHaveLength(1);
    await until(() => expect(document.activeElement).toBe(button("Run")));
  });

  it("says what a factory reset erases", async () => {
    await start(["system", "factory_reset"]);
    await click("Run");
    await shows("Configuration and identity are erased. The device does not restart by itself.");
    expect(firmware.invoked).toEqual([]);
  });

  it("sends typed arguments and shows the inline record", async () => {
    await start(["wireless", "set_channel"]);
    await type("channel", "eleven");
    await click("Run");
    await until(() => expect(all("[role=alert]").map((e) => e.textContent)).toEqual(["Enter a whole number, zero or more", "Choose a value"]));
    expect(button("Run set_channel")).toBeUndefined();

    await type("channel", "11");
    await type("band", "1");
    await click("Run");
    await shows("Arguments: channel = 11, band = 5g.");
    expect(firmware.invoked).toEqual([]);
    await click("Run set_channel");
    await until(() => expect(all("dl").at(-1)?.textContent).toBe("appliedtrue"));
    expect([...firmware.invoked[0]!.args].map(([id, arg]) => [id, arg.case, arg.value])).toEqual([[1, "u64Value", 11n], [2, "enumValue", 1]]);
  });

  it("shows a dash for an inline field the device left out", async () => {
    const catalog = urbanCatalog();
    catalog.actions!.find((a) => a.name === "set_channel")!.records = [{}];
    await start(["wireless", "set_channel"], catalog);
    await type("channel", "1");
    await type("band", "0");
    await click("Run");
    await click("Run set_channel");
    await until(() => expect(all("dl").at(-1)?.textContent).toBe("applied-"));
  });

  it("shows one page of a feed with its position", async () => {
    await start(["logging", "tail"]);
    await type("session", "3");
    await type("after", "0");
    await click("Run");
    await until(() => expect(all("pre")[0]?.textContent).toBe(`${sampleLog().join("\n")}\n`));
    expect(all("dl").at(-1)?.textContent).toBe("Session7Cursor5Oldest entry1Newest entry5");
    expect(root.textContent).toContain("The source started over");
    await type("session", "7");
    await type("after", "5");
    await click("Run");
    await shows("Nothing newer.");
    expect(all("pre")).toEqual([]);
    expect(firmware.invoked).toHaveLength(2);
  });

  it("shows how many feed entries were lost", async () => {
    const catalog = urbanCatalog();
    catalog.actions!.find((a) => a.name === "tail")!.feedFirst = 10;
    await start(["logging", "tail"], catalog);
    await type("session", "7");
    await type("after", "4");
    await click("Run");
    await shows("5 entries were lost before they could be read.");
  });
});

describe("many records", () => {
  it.each(["another action", "another area"])("are not read on after leaving for %s", async (where) => {
    const catalog = urbanCatalog();
    catalog.actions!.find((a) => a.name === "wifi_scan")!.records = Array.from({ length: 60 }, () => ({}));
    await start(["wireless", "wifi_scan"], catalog);
    const cases = () => firmware.requests.map((r) => r.request.case);
    const reads = () => cases().filter((c) => c === "readResultPage").length;
    const answer = firmware.answer.bind(firmware);
    firmware.answer = (request) => {
      const reply = answer(request);
      if (request.request.case === "readResultPage" && reads() === 2) {
        if (where === "another action") show("system", "reboot");
        else render(null, root);
      }
      return reply;
    };
    await click("Run");
    await until(() => expect(cases()).toContain("closeResultPage"));
    await until(() => expect(services.session.state.value).toBe("ready"));
    expect(reads()).toBeLessThanOrEqual(3);
    expect(cases().lastIndexOf("readResultPage")).toBeLessThan(cases().indexOf("closeResultPage"));
    expect(firmware.openPages.size).toBe(0);
  });
});

it("does not show the result of one action under another with the same ids", async () => {
  const catalog = urbanCatalog();
  const scan = catalog.actions!.find((a) => a.name === "wifi_scan")!;
  catalog.actions!.push({ ...scan, name: "wifi_rescan" });
  await start(["wireless", "wifi_scan"], catalog);
  await click("Run");
  await shows("3 records.");
  show("wireless", "wifi_rescan");
  await shows("wireless.wifi_rescan");
  expect(root.textContent).not.toContain("3 records.");
});

describe("a stream", () => {
  const open = async () => {
    await start(["logging", "download"]);
    await click("Run");
    await until(() => expect(all("tbody td").map((c) => c.textContent)).toContain("rohi2.log"));
    expect(firmware.openStreams.size).toBe(1);
  };

  it("downloads every file and closes", async () => {
    await open();
    button("Download")!.focus();
    await click("Download");
    await shows("The files were read and the stream was released.");
    const files = firmware.catalog.actions!.find((a) => a.name === "download")!.files!;
    expect(vi.mocked(download).mock.calls).toEqual(files.map((f) => [f.name, f.data]));
    expect(firmware.openStreams.size).toBe(0);
    // A browser may have blocked the second one: it can still be saved by itself.
    root.querySelector<HTMLButtonElement>("[aria-label='Save rohi2.log']")!.click();
    expect(vi.mocked(download)).toHaveBeenLastCalledWith("rohi2.log", files[1]!.data);
  });

  it("releases without saving", async () => {
    await open();
    await click("Release");
    await shows("The stream was released without a download.");
    expect(firmware.openStreams.size).toBe(0);
    expect(download).not.toHaveBeenCalled();
    expect(button("Download")!.disabled).toBe(true);
  });

  it("is closed when another action is chosen, on unmount and before the next run", async () => {
    await open();
    await click("Run");
    await until(() => expect(firmware.invoked).toHaveLength(2));
    expect(firmware.openStreams.size).toBe(1);
    show("system", "reboot");
    await until(() => expect(firmware.openStreams.size).toBe(0));
    show("logging", "download");
    await click("Run");
    await shows("The device prepared 2 files.");
    render(null, root);
    await until(() => expect(firmware.openStreams.size).toBe(0));
    expect(download).not.toHaveBeenCalled();
  });

  it("is closed when its answer comes after the view was left", async () => {
    await start(["logging", "download"]);
    await click("Run");
    render(null, root);
    await until(() => expect(firmware.requests.at(-1)?.request.case).toBe("closeStream"));
    expect(firmware.openStreams.size).toBe(0);
  });
});

describe("secrets", () => {
  const SECRET = "c0ffee00c0ffee00";

  it.each([undefined, ErrorCode.REJECTED])("are masked, sent once and forgotten (refusal: %s)", async (refusal) => {
    const logged = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const catalog = urbanCatalog();
    catalog.actions!.find((a) => a.name === "provision")!.run = () => refusal;
    await start(["identity", "provision"], catalog);
    const input = (await type("secret", SECRET)) as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(root.textContent).toContain("Unsecured BLE");
    expect(root.textContent).toContain("The arguments of this action will be sent");
    await click("Run");
    await shows("changes what identifies or provisions the device");
    expect(document.body.innerHTML).not.toContain(SECRET);
    await click("Run provision");
    await until(() => expect(input.value).toBe(""));
    await shows(refusal === undefined ? "Done: the device accepted the action." : "The device refused the action");
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(input.value).toBe("");
    expect(firmware.invoked).toHaveLength(1);
    expect(firmware.invoked[0]!.args.get(1)).toMatchObject({ case: "bytesValue", value: Uint8Array.from([0xc0, 0xff, 0xee, 0, 0xc0, 0xff, 0xee, 0]) });
    for (const spy of logged) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it("do not survive the loss of the device", async () => {
    await start(["identity", "provision"]);
    const input = (await type("secret", SECRET)) as HTMLInputElement;
    firmware.drop();
    await until(() => expect(input.value).toBe(""));
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it("do not survive leaving the action", async () => {
    await start(["identity", "provision"]);
    await type("secret", SECRET);
    show("system", "reboot");
    await shows("No arguments.");
    show("identity", "provision");
    await until(() => expect(root.querySelector<HTMLInputElement>("input[type=password]")?.value).toBe(""));
  });
});

describe("an action with several secret arguments", () => {
  const TYPED = "hunter2hunter2";

  function secretCatalog(run?: () => ErrorCode | void): FakeCatalog {
    const catalog = urbanCatalog();
    catalog.actions!.push({
      serviceId: 5,
      service: "identity",
      id: 2,
      name: "enroll",
      access: ActionAccess.PROVISION,
      format: ResultFormat.EMPTY,
      secretArgs: true,
      args: [
        { id: 1, name: "account", kind: ValueKind.STRING },
        { id: 2, name: "token", kind: ValueKind.STRING },
        { id: 3, name: "lock", kind: ValueKind.BOOL },
        { id: 4, name: "region", kind: ValueKind.ENUM, enumId: 1 },
      ],
      enums: [{ id: 1, variants: [[0, "north"], [7, "south"]] }],
      run,
    });
    return catalog;
  }
  const alerts = () => all("form [role=alert]").map((e) => e.textContent);

  it("asks for every value again instead of sending empty ones", async () => {
    let answer: ErrorCode | undefined = ErrorCode.BUSY;
    await start(["identity", "enroll"], secretCatalog(() => answer));
    await type("account", TYPED);
    await type("lock", "true");
    await type("region", "7");
    await click("Run");
    await until(() => expect(alerts()).toEqual(["Type the value"]));
    expect(button("Run enroll")).toBeUndefined();
    expect(firmware.invoked).toEqual([]);

    await type("token", TYPED);
    await click("Run");
    await click("Run enroll");
    await shows("Device busy");
    answer = undefined;
    // Only the two texts are missing: an empty one would be a valid value.
    await type("lock", "true");
    await type("region", "7");
    await click("Run");
    await until(() => expect(alerts()).toEqual(["Type the value", "Type the value"]));
    expect(button("Run enroll")).toBeUndefined();
    expect(firmware.invoked).toHaveLength(1);
    expect(document.body.innerHTML).not.toContain(TYPED);

    await type("account", TYPED);
    await type("token", TYPED);
    await click("Run");
    await click("Run enroll");
    await shows("Done: the device accepted the action.");
    expect(firmware.invoked).toHaveLength(2);
    expect([...firmware.invoked[1]!.args.values()].map((v) => v.value)).toEqual([TYPED, TYPED, true, 7]);
  });

  it("masks a bool and a choice, and lists the accepted texts", async () => {
    await start(["identity", "enroll"], secretCatalog());
    const lock = await type("lock", "true");
    const region = await type("region", "7");
    expect([lock, region].map((c) => c.getAttribute("type"))).toEqual(["password", "password"]);
    expect(all("form select")).toEqual([]);
    expect(lock.closest("label")?.textContent).toContain("bool. Type true or false.");
    expect(region.closest("label")?.textContent).toContain("choice. Type a number: 0 = north, 7 = south.");
  });
});

describe("failures", () => {
  it("does not repeat an action that was not confirmed", async () => {
    await start(["system", "reboot"], urbanCatalog(), 100);
    await click("Run");
    await until(() => expect(button("Run reboot")).toBeTruthy());
    firmware.silent = true;
    await click("Run reboot");
    await shows("Running…");
    await shows(/Outcome unknown: system\.reboot was sent.*Read the status before trying again\./);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(firmware.requests.filter((r) => r.request.case === "invokeAction")).toHaveLength(1);
    expect(button("Run")!.disabled).toBe(false);
  });

  it("shows why the device refused", async () => {
    await start(["wireless", "wifi_scan"]);
    await until(() => expect(button("Run")).toBeTruthy());
    firmware.refuse = ErrorCode.PERMISSION_DENIED;
    await click("Run");
    await shows("Not allowed on this link");
    expect(all("[role=alert]")).toHaveLength(1);
  });

  it("keeps the list and the result as stale after a disconnect", async () => {
    await start(["wireless", "wifi_scan"]);
    await click("Run");
    await shows("3 records.");
    firmware.drop();
    await until(() => expect(button("Run")!.disabled).toBe(true));
    expect(names()).toHaveLength(9);
    expect(all(".badge").filter((b) => b.textContent === "STALE")).toHaveLength(2);
    expect(root.textContent).toContain("Not connected.");
    expect(root.textContent).toContain("ROHI-LAB");
  });

  it("drops the question when the device goes away, and starts clean on the next connection", async () => {
    await start(["system", "reboot"]);
    await click("Run");
    await until(() => expect(button("Run reboot")).toBeTruthy());
    firmware.drop();
    await until(() => expect(button("Run reboot")).toBeUndefined());
    await services.session.connect();
    await until(() => expect(button("Run")?.disabled).toBe(false));
    expect(button("Run reboot")).toBeUndefined();
    expect(firmware.invoked).toEqual([]);
  });

  it("does not run while something else holds the device", async () => {
    await start(["wireless", "wifi_scan"]);
    await until(() => expect(button("Run")?.disabled).toBe(false));
    const release = services.session.hold();
    await shows("The device is busy.");
    expect(button("Run")!.disabled).toBe(true);
    release();
    await until(() => expect(button("Run")!.disabled).toBe(false));
  });
});
