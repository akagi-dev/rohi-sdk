import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionAccess, ErrorCode, ResultFormat, ServiceHealth, ValueKind } from "../../gen/rohi/control/v2/control_pb";
import { FakeFirmware, minimalCatalog, scalar, urbanCatalog } from "../control/fake-firmware";
import { DeviceSession } from "../session/session";
import { complete } from "./complete";
import { execute, hideValues, sessionCatalog, type Running, type TerminalIo, type Tone } from "./execute";
import { toSs58 } from "./format";
import { parse } from "./grammar";

const WIRELESS = 0x1001n;
const SECRET = "hunter2-top-secret";
const UNSECURED = "Unsecured BLE: the value is sent without encryption.";
const STOPPED = "Stopped waiting. The device may still carry out what was sent.";
const NOTHING_SENT = "Cancelled. Nothing was sent.";
const OFFLINE = "Not connected. Type `connect` or use the Connect button.";

class Recorder implements TerminalIo {
  printed: { text: string; tone: Tone }[] = [];
  cleared = 0;
  prompts: string[] = [];
  questions: string[] = [];
  saved: { name: string; data: Uint8Array }[] = [];
  /** Answers of the next prompts; without one a prompt stays open. */
  secrets: (string | null)[] = [];
  answer: boolean | undefined = undefined;

  print(text: string, tone: Tone = "out"): void {
    this.printed.push({ text, tone });
  }
  clear(): void {
    this.cleared += 1;
  }
  secret(prompt: string): Promise<string | null> {
    this.prompts.push(prompt);
    const next = this.secrets.shift();
    return next === undefined ? new Promise(() => {}) : Promise.resolve(next);
  }
  confirm(question: string): Promise<boolean> {
    this.questions.push(question);
    return this.answer === undefined ? new Promise(() => {}) : Promise.resolve(this.answer);
  }
  save(name: string, data: Uint8Array): void {
    this.saved.push({ name, data });
  }

  text(tone: Tone = "out"): string {
    return this.printed.filter((line) => line.tone === tone).map(({ text }) => text).join("\n");
  }
  get all(): string {
    return [...this.printed.map(({ text }) => text), ...this.prompts, ...this.questions].join("\n");
  }
}

let firmware: FakeFirmware;
let session: DeviceSession;
let io: Recorder;

async function use(device: FakeFirmware, timeoutMs?: number) {
  firmware = device;
  session = new DeviceSession(device.connector(), timeoutMs);
  await session.connect();
  await vi.waitFor(() => expect(session.actions.state.value.value).toBeDefined());
}

beforeEach(async () => {
  io = new Recorder();
  await use(new FakeFirmware(urbanCatalog()));
});

afterEach(async () => {
  vi.useRealTimers();
  await session.disconnect();
});

function start(line: string): Running {
  const parsed = parse(line);
  if (!parsed) throw new Error(`nothing to run in ${line}`);
  return execute(parsed, session, io);
}

async function run(line: string): Promise<Recorder> {
  io = new Recorder();
  await start(line).done;
  return io;
}

const sent = (kind: string) => firmware.requests.filter(({ request }) => request.case === kind);
const override = (id: number) => firmware.overrides.get(WIRELESS)?.get(id);
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("terminal commands", () => {
  it("prints the help and clears", async () => {
    expect((await run("help")).text()).toContain("config");
    expect((await run("help logs clear")).text()).toContain("logs clear");
    expect((await run("clear")).cleared).toBe(1);
    expect(io.printed).toEqual([]);
  });

  it("connects and disconnects", async () => {
    expect((await run("connect")).text("note")).toContain("Already connected to ALTRUIST-TEST");
    expect((await run("disconnect")).text()).toBe("Disconnected.");
    expect(session.live.value).toBe(false);
    expect((await run("disconnect")).text("note")).toBe("Not connected.");
    expect((await run("connect")).text()).toContain("Connected to ALTRUIST-TEST over BLE (unsecured).");
    expect(session.live.value).toBe(true);
  });

  it("opens the chooser in the same turn, while the key press still counts", async () => {
    session = new DeviceSession(firmware.connector());
    const choose = vi.spyOn(session.connector, "choose");
    const running = start("connect");
    expect(choose).toHaveBeenCalledOnce();
    await running.done;
  });

  it("tells a cancelled chooser from a failed connection", async () => {
    session = new DeviceSession(firmware.connector({ cancel: true }));
    expect((await run("connect")).text("note")).toBe("Not connected: no device was chosen.");
    session = new DeviceSession(firmware.connector({ openError: "Could not connect" }));
    expect((await run("connect")).text("error")).toBe("Could not connect");
  });

  it("stops a connection attempt", async () => {
    session = new DeviceSession({ ...firmware.connector(), choose: () => new Promise(() => {}) });
    const running = start("connect");
    running.interrupt();
    await running.done;
    expect(io.text("note")).toBe("The connection attempt was stopped.");
    expect(session.state.value).toBe("disconnected");
  });

  it.each(["info", "status", "config wireless", "action", "system reboot", "logs", "logs clear", "wireless"])("asks for a connection: %s", async (line) => {
    await session.disconnect();
    const before = firmware.requests.length;
    expect((await run(line)).printed).toEqual([{ text: OFFLINE, tone: "error" }]);
    expect(firmware.requests).toHaveLength(before);
  });

  it("shows the device", async () => {
    expect((await run("info")).text()).toMatch(/Firmware: +altruist-urban\nBuild: +urban-esp32c6\/0\.8\.0/);
    expect(JSON.parse((await run("-o json info")).text())).toEqual({
      schema_version: 1,
      device: { firmware: "altruist-urban", board: "urban-esp32c6", build: "urban-esp32c6/0.8.0+5c582f4a.20261122" },
    });
  });
});

describe("status", () => {
  it("shows the device health, the uptime and every service", async () => {
    const text = (await run("status")).text();
    expect(text).toMatch(/Uptime: +1h 2m/);
    expect(text).toMatch(/Health: +degraded/);
    expect(text).toMatch(/wireless +degraded/);
    expect(text).toMatch(/logging +-/);
  });

  it("shows the values, units and issues of a service", async () => {
    const text = (await run("status wireless")).text();
    expect(text).toMatch(/wifi_state +connecting/);
    expect(text).toMatch(/rssi +-71 dBm/);
    expect(text).toMatch(/WARNING +connection_timeout +\(42s\)/);
    expect(JSON.parse((await run("status wireless -o json")).text())).toMatchObject({
      service: { service: "wireless", health: "degraded", revision: 4 },
      values: { wifi_state: "connecting", rssi: -71 },
      issues: [{ severity: "warning", code: "connection_timeout", age_ms: 42_000 }],
    });
  });

  it("reads the device again every time", async () => {
    await run("status");
    firmware.catalog.services![0]!.health = ServiceHealth.OK;
    expect((await run("status")).text()).toMatch(/wireless +ok/);
  });

  it("shows the address of a provisioned identity", async () => {
    const key = new Uint8Array(32).fill(7);
    firmware.catalog.services!.push({
      id: 5,
      name: "identity",
      health: ServiceHealth.OK,
      fields: [{ id: 1, name: "public_key", kind: ValueKind.ADDRESS, value: { case: "bytesValue", value: key } }],
    });
    expect((await run("status")).text()).toContain(`SensorId:`);
    expect(io.text()).toContain(toSs58(key));
  });

  it("names the services when one is unknown", async () => {
    expect((await run("status nope")).text("error")).toBe("the device has no such service; its services are: wireless, sensors, system, logging");
  });

  it("prints again when something changed, until it is interrupted", async () => {
    vi.useFakeTimers();
    const running = start("status sensors --watch --interval 2");
    await flush();
    expect(io.printed).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(io.printed).toHaveLength(1);
    firmware.catalog.services![1]!.fields![0]!.value = { case: "f32Value", value: 99.5 };
    await vi.advanceTimersByTimeAsync(2000);
    expect(io.text()).toContain("99.5");
    running.interrupt();
    await running.done;
    expect(io.printed.at(-1)).toEqual({ text: "Stopped.", tone: "note" });
    const requests = firmware.requests.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(firmware.requests).toHaveLength(requests);
  });

  it("does not repeat a summary in which only the uptime moved, and ends with the connection", async () => {
    vi.useFakeTimers();
    const running = start("status -w -o json");
    await flush();
    firmware.uptimeMs += 60_000n;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(io.printed).toHaveLength(1);
    expect(io.text()).not.toContain("\n");
    firmware.drop("The device disconnected");
    await running.done;
    expect(io.text("error")).toBe("The device disconnected");
  });
});

describe("config", () => {
  it("lists the sections and shows one with its marks", async () => {
    expect((await run("config")).text()).toMatch(/SECTION +VERSION\nwireless +1\nlogging +1/);
    firmware.overrides.set(WIRELESS, new Map([[1, scalar.text("LAB")], [2, scalar.text(SECRET)]]));
    const text = (await run("config wireless")).text();
    expect(text).toMatch(/wifi_ssid +LAB +\(overridden\)/);
    expect(text).toMatch(/wifi_password +<redacted> +\(overridden\)/);
    expect(text).toMatch(/wifi_scan_timeout +20000 ms +\(default\)/);
    expect(text).toMatch(/ble_name +<unset>/);
    expect(JSON.parse((await run("config wireless -o json")).text())).toMatchObject({
      section: { name: "wireless", version: 1 },
      values: { wifi_ssid: "LAB", wifi_password: { secret: true }, ble_name: null, power_save: "minimum" },
      overridden: ["wifi_ssid", "wifi_password"],
    });
  });

  it("describes the fields", async () => {
    const text = (await run("config wireless --help")).text();
    expect(text).toMatch(/wifi_password +string, secret, nullable/);
    expect(text).toContain("enum (none|minimum|maximum)");
    expect(text).toMatch(/mac +bytes, read-only/);
  });

  it("checks without storing on a dry run", async () => {
    expect((await run("config wireless wifi_ssid=ROHI-LAB --dry-run")).text()).toBe("`wireless` is valid; nothing was changed");
    expect(firmware.overrides.get(WIRELESS)).toBeUndefined();
    expect(sent("patchConfigSection")).toHaveLength(1);
  });

  it("sends one patch and prints the section as the device reports it", async () => {
    const text = (await run("config wireless wifi_ssid=LAB wifi_scan_timeout=5000 power_save=maximum")).text();
    expect(sent("patchConfigSection")).toHaveLength(1);
    expect(text).toMatch(/wifi_ssid +LAB/);
    expect(text).toMatch(/power_save +maximum/);
    expect(text).not.toContain("restart");
    expect((await run("config wireless ble_name=ROOF")).text()).toContain("A restart is required for the change to take effect");
    expect(firmware.invoked).toEqual([]);
  });

  it("changes what a screen that shows the section sees", async () => {
    const shown = session.config(WIRELESS);
    const seen: unknown[] = [];
    const stop = shown.state.subscribe(({ value }) => {
      const state = value?.values.effective.find(({ fieldId }) => fieldId === 1)?.state;
      if (state) seen.push(state.value);
    });
    await shown.refresh();
    await run("config wireless wifi_ssid=FROM-TERMINAL");
    expect(seen.at(-1)).toBe("FROM-TERMINAL");
    stop();
  });

  it("sets no value and clears an override", async () => {
    await run("config wireless wifi_ssid=LAB");
    await run("config wireless wifi_ssid=none");
    expect(override(1)).toBe("none");
    expect(io.text()).toMatch(/wifi_ssid +<none>/);
    await run("config wireless wifi_ssid=null");
    expect(override(1)).toBeUndefined();
  });

  it.each([
    ["config nope a=1", "the device has no such section; its sections are: wireless, logging"],
    ["config wireless nope=1", "wireless has no such field; its fields are: wifi_ssid, wifi_password, wifi_scan_timeout, ble_name, power_save, mac"],
    ["config wireless mac=00", "wireless.mac is read-only"],
    ["config wireless power_save=none wifi_scan_timeout=x", "power_save is not nullable: it always has a value; use power_save=null to follow the default"],
    ["config wireless wifi_scan_timeout=-1", "wifi_scan_timeout: expected a non-negative integer, got `-1`"],
    ["config wireless power_save=fast", "power_save: expected one of none, minimum, maximum, got `fast`"],
    ["config logging persist=maybe", "persist: expected true or false, got `maybe`"],
    ["config logging gain=1e39", "gain: expected a number, got `1e39`"],
  ])("refuses %s before anything is sent", async (line, message) => {
    expect((await run(line)).text("error")).toBe(message);
    expect(sent("patchConfigSection")).toHaveLength(0);
  });

  it("shows what the device refuses", async () => {
    io.secrets = [SECRET];
    await start("config wireless wifi_password=-").done;
    expect(io.printed.at(-1)?.tone).toBe("error");
    expect(io.all).not.toContain(SECRET);
    expect(override(2)).toBeUndefined();
  });

  it("resets a section after a yes", async () => {
    firmware.overrides.set(WIRELESS, new Map([[4, scalar.text("ROOF")]]));
    io.answer = false;
    await start("config reset wireless").done;
    expect(io.questions[0]).toContain("Every override of the `wireless` section will be removed");
    expect(io.text("note")).toBe("Cancelled. Nothing was changed.");
    expect(sent("resetConfigSection")).toHaveLength(0);

    await run("config reset wireless --dry-run");
    expect(io.questions).toEqual([]);
    expect(override(4)).toBeDefined();

    await run("config reset wireless --yes");
    expect(io.questions).toEqual([]);
    expect(io.text()).toBe("`wireless` reset to the defaults\nA restart is required for the change to take effect");
    expect(override(4)).toBeUndefined();

    io = new Recorder();
    io.answer = true;
    await start("config reset wireless").done;
    expect(sent("resetConfigSection")).toHaveLength(3);
  });
});

describe("secrets", () => {
  it.each([`config wireless wifi_ssid=LAB wifi_password=${SECRET}`, `action identity provision secret=${SECRET}`, `identity provision ${SECRET}`, `-o json identity provision ${SECRET} more`])(
    "refuses one in the line: %s",
    async (line) => {
      const running = start(line);
      await running.done;
      expect(running.secret).toBe(true);
      expect(io.text("error")).toContain("=-");
      expect(io.all).not.toContain(SECRET);
      expect(sent("patchConfigSection")).toHaveLength(0);
      expect(firmware.invoked).toEqual([]);
    },
  );

  it("sends the value of a hidden prompt after the warning and never shows it", async () => {
    io.secrets = [SECRET];
    const running = start("config wireless wifi_ssid=LAB wifi_password=-");
    await running.done;
    expect(running.secret).toBe(false);
    expect(io.prompts).toEqual(["wifi_password: "]);
    expect(io.printed[0]).toEqual({ text: UNSECURED, tone: "warn" });
    expect(io.printed.filter(({ tone }) => tone === "warn")).toHaveLength(1);
    expect(override(2)).toEqual(scalar.text(SECRET));
    expect(io.all).not.toContain(SECRET);
  });

  it("does not warn on a secured link or for a field that is no secret", async () => {
    io.secrets = ["LAB"];
    await start("config wireless wifi_ssid=-").done;
    expect(io.text("warn")).toBe("");
    expect(override(1)).toEqual(scalar.text("LAB"));
    Object.assign(session.connector, { secure: true });
    io.secrets = [SECRET];
    await start("config wireless wifi_password=-").done;
    expect(io.text("warn")).toBe("");
    expect(override(2)).toBeDefined();
  });

  it("asks for the arguments of a provisioning action, once confirmed", async () => {
    io.answer = true;
    io.secrets = ["0x0a0B"];
    await start("action identity provision secret=-").done;
    expect(io.questions).toHaveLength(1);
    expect(io.text("warn")).toBe(UNSECURED);
    expect(firmware.invoked[0]?.args.get(1)).toEqual({ case: "bytesValue", value: Uint8Array.of(10, 11) });
  });

  it("does not repeat a hidden value that is wrong", async () => {
    io.answer = true;
    io.secrets = [SECRET];
    await start("action identity provision secret=-").done;
    expect(io.text("error")).toBe("secret: expected hex bytes");
    expect(firmware.invoked).toEqual([]);
  });

  it("sends nothing when the prompt is cancelled or interrupted", async () => {
    io.secrets = [null];
    await start("config wireless wifi_password=-").done;
    expect(io.text("note")).toBe("Cancelled. Nothing was changed.");
    io = new Recorder();
    const running = start("config wireless wifi_password=-");
    await vi.waitFor(() => expect(io.prompts).toHaveLength(1));
    running.interrupt();
    await running.done;
    expect(io.text("note")).toBe("Cancelled. Nothing was changed.");
    expect(sent("patchConfigSection")).toHaveLength(0);
  });

  it("does not send an answer to a device that was connected in the meantime", async () => {
    let answer: (text: string) => void = () => {};
    io.secret = () => new Promise((resolve) => (answer = resolve));
    const running = start("config wireless wifi_ssid=LAB wifi_password=-");
    await vi.waitFor(() => expect(io.text("warn")).toBe(UNSECURED));
    await session.disconnect();
    await session.connect();
    answer(SECRET);
    await running.done;
    expect(io.text("error")).toContain("The connection changed");
    expect(sent("patchConfigSection")).toHaveLength(0);
  });
});

describe("actions", () => {
  it("lists them, for the device and for a service", async () => {
    expect((await run("action")).text()).toMatch(/system +factory_reset +provision/);
    expect((await run("action wireless")).text()).toMatch(/set_channel +channel, band +mutate/);
    expect((await run("wireless")).text()).toContain("wireless ACTION [ARG]...");
    expect((await run("action wireless set_channel --help")).text()).toContain("action wireless set_channel channel=VALUE band=VALUE");
    expect((await run("wireless set_channel --help")).text()).toContain("wireless set_channel <channel> <band>");
    expect(firmware.invoked).toEqual([]);
  });

  it.each(["action wireless wifi_scan", "wireless wifi_scan"])("prints every page of records: %s", async (line) => {
    const text = (await run(line)).text();
    expect(text).toMatch(/SSID +RSSI +SECURE/);
    expect(text).toMatch(/ROHI-LAB +-48 dBm/);
    expect(text).toMatch(/office +-80 dBm/);
    expect(firmware.openPages.size).toBe(0);
  });

  it("gives records as JSON", async () => {
    const body = JSON.parse((await run("wireless wifi_scan -o json")).text());
    expect(body.records).toHaveLength(3);
    expect(body).toMatchObject({ schema_version: 1, format: "records", units: { rssi: "dBm" } });
  });

  it("takes arguments by name and by position", async () => {
    expect((await run("action wireless set_channel band=5g channel=36")).text()).toBe("applied: true");
    expect((await run("wireless set_channel 36 5g")).text()).toBe("applied: true");
    expect(firmware.invoked[0]?.args.get(1)).toEqual(scalar.u64(36));
    expect(firmware.invoked[1]?.args.get(2)).toEqual(scalar.variant(1));
  });

  it("accepts an action without a result as typed", async () => {
    expect((await run("system reboot")).text()).toBe("Done");
    expect(io.questions).toEqual([]);
    expect(io.text("note")).toContain("accepted");
    expect(firmware.invoked).toHaveLength(1);
  });

  it("prints a feed page and saves a stream", async () => {
    expect((await run("action logging tail session=0 after=0")).text()).toContain("Boot complete");
    await run("action logging download");
    expect(io.saved.map(({ name }) => name)).toEqual(["rohi1.log", "rohi2.log"]);
    expect(io.text()).toContain("rohi2.log  31 bytes");
    expect(firmware.openStreams.size).toBe(0);
  });

  it("asks before a provisioning action", async () => {
    io.answer = false;
    await start("system factory_reset").done;
    expect(io.questions[0]).toContain("Configuration and identity are erased. The device does not restart by itself.");
    expect(firmware.invoked).toEqual([]);
    io.answer = true;
    await start("system factory_reset").done;
    expect(firmware.invoked).toHaveLength(1);
  });

  it.each([
    ["action nope x", "the device has no such service with actions; the services with actions are: wireless, system, identity, logging"],
    ["sensors", "`sensors` is neither a command nor a service of the device with actions; the services with actions are: wireless, system, identity, logging"],
    ["action sensors", "the device has no service `sensors` with actions; the services with actions are: wireless, system, identity, logging"],
    ["nope", "that is neither a command nor a service of the device with actions; the services with actions are: wireless, system, identity, logging"],
    ["wireless nope", "wireless has no such action; its actions are: wifi_scan, wifi_reconnect, set_channel"],
    ["wireless set_channel 1", "wireless set_channel needs 2 arguments (channel band), 1 given: missing band"],
    ["wireless wifi_scan 1", "wireless wifi_scan takes no arguments, 1 given"],
    ["action wireless set_channel band=5g", "wireless set_channel needs: channel"],
    ["action wireless wifi_scan a=1", "wireless wifi_scan takes no arguments"],
    ["wireless set_channel 1 6g", "band: expected one of 2g4, 5g, got `6g`"],
  ])("refuses %s", async (line, message) => {
    expect((await run(line)).text("error")).toBe(message);
    expect(firmware.invoked).toEqual([]);
  });

  it("shows the error of the device", async () => {
    firmware.catalog.actions!.find(({ name }) => name === "reboot")!.run = () => ErrorCode.BUSY;
    await run("system reboot");
    expect(io.printed).toHaveLength(1);
    expect(io.printed[0]?.tone).toBe("error");
  });

  it("resolves the names of a bitset with the catalog of the device", async () => {
    firmware.catalog.actions!.push(
      {
        serviceId: 2,
        service: "sensors",
        id: 1,
        name: "catalog",
        access: ActionAccess.READ,
        format: ResultFormat.RECORDS,
        results: [{ id: 1, name: "bit", kind: ValueKind.U64 }, { id: 2, name: "name", kind: ValueKind.STRING }],
        records: [
          { 1: scalar.u64(0), 2: scalar.text("pm.2_5") },
          { 1: scalar.u64(9), 2: scalar.text("pm.10") },
          { 1: scalar.u64(3), 2: scalar.text("noise") },
        ],
      },
      { serviceId: 2, service: "sensors", id: 2, name: "select", access: ActionAccess.MUTATE, format: ResultFormat.EMPTY, args: [{ id: 1, name: "which", kind: ValueKind.BYTES, enumId: 9 }] },
    );
    await use(firmware);
    const read = session.actionSchema.bind(session);
    vi.spyOn(session, "actionSchema").mockImplementation(async (service, action) => {
      const schema = await read(service, action);
      return Object.assign(schema, { selections: [{ id: 9, sizeBytes: 2, catalogServiceId: 2, catalogActionId: 1 }] });
    });
    const picked = () => firmware.invoked.filter(({ action }) => action === "sensors.select").at(-1)?.args.get(1)?.value;
    for (const [text, bytes] of [["pm", [1, 2]], ["noise,pm.10", [8, 2]], ["all", [255, 255]], ["none", [0, 0]], ["0a0b", [10, 11]]] as const) {
      await run(`sensors select ${text}`);
      expect(picked()).toEqual(Uint8Array.from(bytes));
    }
    expect((await run("sensors select light")).text("error")).toContain("unknown `light`; expected all, none or some of: pm.2_5, pm.10, noise");
  });
});

describe("logs", () => {
  it("prints the last records", async () => {
    const text = (await run("logs -n 2")).text();
    expect(text.split("\n")).toHaveLength(2);
    expect(text).toContain("Packet queued");
    expect((await run("logs -n 20")).text().split("\n")).toHaveLength(5);
    const body = JSON.parse((await run("logs -n 1 -o json")).text());
    expect(body).toMatchObject({ session: 7, records: [{ sequence: 5, target: "telemetry", time: "2026-12-25T00:41:08.010Z" }] });
  });

  it("follows until it is interrupted and tells about restarts", async () => {
    vi.useFakeTimers();
    const running = start("logs -n 1 -f");
    await flush();
    expect(io.printed).toHaveLength(1);
    const tail = firmware.catalog.actions!.find(({ name }) => name === "tail")!;
    tail.feed!.push("6 4000 - INFO wifi: Connected (rssi_dbm=-60)");
    await vi.advanceTimersByTimeAsync(1000);
    expect(io.printed).toHaveLength(2);
    expect(io.text()).toContain("Connected (rssi_dbm=-60)");
    firmware.session = 8;
    tail.feed = ["1 100 - INFO system: Boot complete (reset=software)"];
    await vi.advanceTimersByTimeAsync(1000);
    expect(io.text("note")).toBe("The device restarted: the log it keeps in RAM starts over");
    expect(io.printed.at(-1)?.text).toContain("reset=software");
    tail.feedFirst = 11;
    await vi.advanceTimersByTimeAsync(1000);
    expect(io.text("warn")).toBe("9 log record(s) were overwritten on the device before they could be read");
    running.interrupt();
    await running.done;
    const lines = io.printed.length;
    tail.feed.push("12 200 - INFO system: Unseen");
    await vi.advanceTimersByTimeAsync(5000);
    expect(io.printed).toHaveLength(lines);
  });

  it("downloads the files through the browser", async () => {
    await run("logs download");
    expect(io.saved.map(({ name }) => name)).toEqual(["rohi1.log", "rohi2.log"]);
    expect(new TextDecoder().decode(io.saved[1]?.data)).toContain("Shutdown");
    expect(io.text()).toMatch(/2 file\(s\), \d+ bytes, saved by the browser/);
    expect(JSON.parse((await run("logs download -o json")).text()).files[1]).toEqual({ name: "rohi2.log", size_bytes: 31 });
  });

  it("clears the history after a yes", async () => {
    io.answer = false;
    await start("logs clear").done;
    expect(io.questions[0]).toContain("The log history of the device will be removed");
    expect(firmware.invoked).toEqual([]);
    expect((await run("logs clear --yes")).text()).toBe("The log history was cleared");
    expect(firmware.invoked.map(({ action }) => action)).toEqual(["logging.clear"]);
  });

  it("says when the firmware has no log", async () => {
    await use(new FakeFirmware(minimalCatalog()));
    for (const line of ["logs", "logs -f", "logs download", "logs clear"]) expect((await run(line)).text("error")).toMatch(/^This device has no log to /);
    expect((await run("config")).text()).toBe("The device has no configuration sections");
    expect((await run("action")).text()).toBe("The device offers no actions");
  });
});

describe("waiting", () => {
  it("prints an unknown outcome once and sends the request once", async () => {
    await run("system reboot");
    vi.useFakeTimers();
    io = new Recorder();
    firmware.silent = true;
    const before = sent("invokeAction").length;
    const running = start("system reboot --timeout 3");
    await vi.advanceTimersByTimeAsync(2900);
    expect(io.printed).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    await running.done;
    expect(io.printed).toHaveLength(1);
    expect(io.text("error")).toContain("Outcome unknown: ");
    expect(sent("invokeAction")).toHaveLength(before + 1);
  });

  it("stops waiting without claiming that the device stopped", async () => {
    await run("system reboot");
    firmware.silent = true;
    io = new Recorder();
    const running = start("system reboot");
    await vi.waitFor(() => expect(sent("invokeAction")).toHaveLength(2));
    running.interrupt();
    await running.done;
    expect(io.printed).toEqual([{ text: STOPPED, tone: "note" }]);
  });

  it("says that a timeout does not apply to other commands", async () => {
    expect((await run("status --timeout 3")).text("note")).toContain("`--timeout` is ignored here");
    expect(io.text()).toContain("Uptime:");
  });
});

describe("interrupting", () => {
  const TIMEOUT_MS = 1000;
  /** A request of a screen that the device does not answer: what the terminal asks waits behind it. */
  const block = () => {
    firmware.silent = true;
    void session.summary.refresh();
  };

  beforeEach(async () => {
    await use(new FakeFirmware(urbanCatalog()), TIMEOUT_MS);
  });

  it.each([
    ["system factory_reset", "invokeAction"],
    ["logs clear", "invokeAction"],
    ["logs download", "invokeAction"],
    ["wireless wifi_scan", "invokeAction"],
    ["config wireless wifi_ssid=LAB", "patchConfigSection"],
    ["config wireless wifi_ssid=LAB --dry-run", "patchConfigSection"],
    ["config reset wireless", "resetConfigSection"],
    ["config reset wireless --dry-run", "resetConfigSection"],
  ])("withdraws what was not sent yet: %s", async (line, kind) => {
    // What the command has to read first is known, so the request itself is what waits.
    await run("config wireless");
    await run("action system");
    await run("action wireless");
    vi.useFakeTimers();
    io = new Recorder();
    io.answer = true;
    block();
    const running = start(line);
    await flush();
    running.interrupt();
    await running.done;
    expect(io.printed).toEqual([{ text: NOTHING_SENT, tone: "note" }]);
    firmware.silent = false;
    await vi.advanceTimersByTimeAsync(3 * TIMEOUT_MS);
    expect(session.summary.state.value.error).toContain("did not answer in time");
    expect(sent(kind)).toEqual([]);
    expect(firmware.invoked).toEqual([]);
    expect(session.state.value).toBe("ready");
  });

  it.each(["system factory_reset", "config wireless wifi_ssid=LAB", "config reset wireless --yes"])("does not claim that for what was sent: %s", async (line) => {
    await run("config wireless");
    await run("action system");
    vi.useFakeTimers();
    io = new Recorder();
    io.answer = true;
    firmware.silent = true;
    const before = firmware.requests.length;
    const running = start(line);
    await flush();
    expect(firmware.requests).toHaveLength(before + 1);
    running.interrupt();
    await running.done;
    expect(io.printed).toEqual([{ text: STOPPED, tone: "note" }]);
  });

  it.each(["logs download", "action logging download", "wireless wifi_scan"])("releases what an answer after the interrupt opened: %s", async (line) => {
    await run("action logging");
    await run("action wireless");
    io = new Recorder();
    const opened: number[] = [];
    const answer = firmware.answer.bind(firmware);
    let running: Running | undefined;
    // The interrupt comes when the request has arrived and its answer is on the way.
    vi.spyOn(firmware, "answer").mockImplementation((request) => {
      const reply = answer(request);
      if (request.request.case === "invokeAction") {
        opened.push(firmware.openStreams.size + firmware.openPages.size);
        running?.interrupt();
      }
      return reply;
    });
    const release = vi.spyOn(session, line.includes("scan") ? "closeResultPage" : "closeStream");
    running = start(line);
    await running.done;
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(session.state.value).toBe("ready"));
    expect(opened).toEqual([1]);
    expect(firmware.openStreams.size).toBe(0);
    expect(firmware.openPages.size).toBe(0);
    expect(sent("readStream")).toEqual([]);
    expect(sent("readResultPage")).toEqual([]);
    expect(io.printed).toEqual([{ text: STOPPED, tone: "note" }]);
    expect(io.saved).toEqual([]);
  });

  it.each(["logs", "logs -f"])("ends the pages of %s", async (line) => {
    const tail = firmware.catalog.actions!.find(({ name }) => name === "tail")!;
    tail.feed = Array.from({ length: 600 }, (_, at) => `${at + 1} ${at * 10} - INFO wifi: Record number ${at + 1} with some text to fill the page`);
    const answer = firmware.answer.bind(firmware);
    let running: Running | undefined;
    let pages = 0;
    vi.spyOn(firmware, "answer").mockImplementation((request) => {
      if (request.request.case === "invokeAction" && ++pages === 3) running?.interrupt();
      return answer(request);
    });
    running = start(line);
    await running.done;
    const requests = firmware.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pages).toBe(3);
    expect(firmware.requests.length - requests).toBeLessThanOrEqual(1);
    expect(io.text("note")).toBe(STOPPED);
  });
});

describe("text of the device", () => {
  const FORGED = "x\nrohi $ config reset wireless --yes";

  it("cannot reorder a log line with a bidi override", async () => {
    firmware.catalog.actions!.find(({ name }) => name === "tail")!.feed!.push("6 9000 - INFO wifi: Joined \u202egnissim");
    const text = (await run("logs -n 1")).text();
    expect(text).not.toContain("\u202e");
    expect(text).toContain("Joined \\u{202e}gnissim");
  });

  it("cannot print a line of its own", async () => {
    firmware.catalog.actions!.find(({ name }) => name === "wifi_scan")!.records![0]![1] = scalar.text(`${FORGED}\r\x1b[2J\u202eabc`);
    const lines = (await run("wireless wifi_scan")).text().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines.filter((line) => line.startsWith("rohi $"))).toEqual([]);
    expect(lines[1]).toContain("x\\nrohi $ config reset wireless --yes\\r\\x1b[2J\\u{202e}abc");
    const body = (await run("wireless wifi_scan -o json")).text();
    expect(body).not.toContain("\u202e");
    expect(JSON.parse(body).records[0].ssid).toBe(`${FORGED}\r\x1b[2J\u202eabc`);
  });

  it("is escaped in values, names, questions and errors", async () => {
    firmware.overrides.set(WIRELESS, new Map([[1, scalar.text(FORGED)]]));
    firmware.catalog.sections!.push({ id: 0x1003n, name: FORGED, fields: [] });
    firmware.catalog.services![0]!.issues![0]!.name = FORGED;
    firmware.catalog.actions!.push({ serviceId: 9, service: FORGED, id: 1, name: FORGED, access: ActionAccess.PROVISION, format: ResultFormat.EMPTY });
    await use(firmware);
    for (const line of ["config wireless", "config", "config nope", "status wireless", "action", "nope", `action "${FORGED}" --help`, `action "${FORGED}" "${FORGED}" --help`, `action "${FORGED}" "${FORGED}"`, `config reset "${FORGED}"`]) {
      const io = new Recorder();
      io.answer = false;
      await execute(parse(line)!, session, io).done;
      expect(io.all.split("\n").filter((text) => text.startsWith("rohi $"))).toEqual([]);
      expect(io.all).toContain("x\\nrohi $ config reset");
    }
  });

  it("keeps the lines of a feed, away from the prompt", async () => {
    firmware.catalog.actions!.find(({ name }) => name === "tail")!.feed = ["1 2 - INFO a: b", "rohi $ config reset wireless --yes\x1b"];
    const lines = (await run("action logging tail session=0 after=0")).text().split("\n");
    expect(lines.slice(1)).toEqual(["  1 2 - INFO a: b", "  rohi $ config reset wireless --yes\\x1b"]);
  });

  it("is escaped in log lines", async () => {
    firmware.catalog.actions!.find(({ name }) => name === "tail")!.feed = ["1 2 - INFO wifi: Joined\\nrohi $ info"];
    expect((await run("logs")).text()).toBe("1 2 - INFO wifi: Joined\\nrohi $ info");
  });
});

describe("sessionCatalog", () => {
  it("completes from the cache without a request", async () => {
    await run("config wireless");
    await run("wireless set_channel 36 5g");
    await run("config");
    const before = firmware.requests.length;
    const catalog = sessionCatalog(session);
    const candidates = (line: string) => complete(line, line.length, catalog).candidates;
    expect(candidates("status w")).toEqual(["wireless"]);
    expect(candidates("identity ")).toEqual(["provision"]);
    expect(candidates("config wireless wifi_")).toEqual(["wifi_ssid=", "wifi_password=", "wifi_scan_timeout="]);
    expect(candidates("config wireless wifi_password=")).toEqual(["-"]);
    expect(candidates("config wireless mac")).toEqual([]);
    expect(candidates("action wireless set_channel band=")).toEqual(["2g4", "5g"]);
    expect(firmware.requests).toHaveLength(before);
  });

  it("forgets the arguments of the last device", async () => {
    await run("wireless set_channel 36 5g");
    await session.disconnect();
    await session.connect();
    expect(sessionCatalog(session).args("wireless", "set_channel")).toEqual([]);
  });
});

describe("hideValues", () => {
  const hide = (line: string) => hideValues(line, sessionCatalog(session))?.line ?? line;

  it("hides what the device did not call harmless", async () => {
    expect(hide("config wireless wifi_ssid=LAB")).toBe("config wireless (hidden)");
    expect(hide("config wireless wifi_password=-")).toBe("config wireless (hidden)");
    expect(hide("wireless set_channel 36 5g")).toBe("wireless set_channel (hidden) (hidden)");
    await run("config wireless");
    expect(hide(`config wireless wifi_ssid=LAB wifi_password=${SECRET}`)).toBe("config wireless wifi_ssid=LAB wifi_password=(hidden)");
    expect(hide(`config wireless wifi_pasword=${SECRET} --dry-run`)).toBe("config wireless (hidden) --dry-run");
    expect(hide(`config wireless wifi_password ${SECRET}`)).toBe("config wireless (hidden) (hidden)");
    expect(hide(`cofig wireless wifi_password=${SECRET}`)).toBe("(hidden) (hidden) (hidden)");
    expect(hide(`rohi -ojson identity provision ${SECRET}`)).toBe("rohi -ojson identity provision (hidden)");
    expect(hide(`config wireless wifi_password="${SECRET}`)).toBe("config wireless wifi_password=(hidden)");
  });

  it.each([
    // In the place of a section, a service or an action.
    ["config wifi_password=hunter2", "config (hidden)"],
    ["identity hunter2", "identity (hidden)"],
    ["action identity secret=hunter2", "action identity (hidden)"],
    ["wifi_password=hunter2", "(hidden)"],
    ["status hunter2", "status (hidden)"],
    ["config reset wireless wifi_password=hunter2", "config reset wireless (hidden)"],
    ["config reset hunter2", "config reset (hidden)"],
    ["config export hunter2", "config export (hidden)"],
    ["config wireless -o wifi_password=hunter2", "config wireless -o (hidden)"],
    ["logs clear hunter2", "logs clear (hidden)"],
    ["logs hunter2", "logs (hidden)"],
    ["logs help hunter2", "logs help (hidden)"],
    ["help hunter2", "help (hidden)"],
    ["info hunter2", "info (hidden)"],
    // With padding.
    ["identity provision c2VjcmV0cw==", "identity provision (hidden)"],
    ["action identity provision c2VjcmV0cw==", "action identity provision (hidden)"],
    ["action identity provision secret=c2VjcmV0cw==", "action identity provision secret=(hidden)"],
    ["config wireless aHVudGVyMg=", "config wireless (hidden)"],
    ["config wireless wifi_password aHVudGVyMg=", "config wireless (hidden) (hidden)"],
    // In the wrong section or action, or one word too many.
    ["config logging wifi_password=hunter2", "config logging (hidden)"],
    ["config logging level=info hunter2=", "config logging level=info (hidden)"],
    ["action wireless set_channel secret=hunter2", "action wireless set_channel (hidden)"],
    ["wireless set_channel 36 5g hunter2", "wireless set_channel 36 5g (hidden)"],
    ["wireless wifi_scan hunter2", "wireless wifi_scan (hidden)"],
    // Options.
    ["config wireless --wifi_password=hunter2", "config wireless (hidden)"],
    ["config wireless -hunter2", "config wireless (hidden)"],
    ["config wireless -ohunter2", "config wireless (hidden)"],
    ["config wireless --output=hunter2", "config wireless --output=(hidden)"],
    ["config wireless --yes=hunter2", "config wireless --yes=(hidden)"],
    ["identity --timeout hunter2 provision", "identity --timeout (hidden) provision"],
    ["--psk-file hunter2 info", "--psk-file (hidden) info"],
    ["logs -n hunter2", "logs -n (hidden)"],
    ["identity provision -y", "identity provision (hidden)"],
    ["identity provision -- --help", "identity provision -- (hidden)"],
    ["-- config hunter2", "-- (hidden) (hidden)"],
    // Quotes and characters of a shell.
    ['"config wireless wifi_password=hunter2', "(hidden) (hidden) (hidden)"],
    ['config wireless wifi_password="hunter2 wifi_ssid=hunter2', "config wireless wifi_password=(hidden) (hidden)"],
    ["config wireless wifi_password=hunter2|more", "config wireless wifi_password=(hidden)"],
    ['config wireless "wifi_password= hunter2"', "config wireless wifi_password=(hidden)"],
    ["config wireless wifi_password=hunter2\\", "config wireless wifi_password=(hidden)"],
  ])("hides %s", async (line, shown) => {
    for (const known of ["config wireless", "config logging", "action wireless", "action identity"]) await run(`${known}${known === "config logging" ? " --help" : ""}`);
    const requests = firmware.requests.length;
    expect(hide(line)).toBe(shown);
    expect(firmware.requests).toHaveLength(requests);
  });

  it("knows nothing without a device", () => {
    session = new DeviceSession(firmware.connector());
    expect(hide("identity provision aHVudGVyMg=")).toBe("(hidden) (hidden) (hidden)");
    expect(hide("config wireless wifi_password=hunter2 --dry-run")).toBe("config (hidden) (hidden) --dry-run");
    for (const line of ["help logs clear", "logs -n 5 -f", "config reset", "-o json info", "connect", ""]) expect(hide(line)).toBe(line);
  });

  it("keeps lines without a value to hide", async () => {
    await run("config wireless");
    await run("wireless set_channel 36 5g");
    await run("action identity");
    for (const line of [
      "status wireless",
      "-ojson status wireless",
      "config wireless wifi_ssid=LAB wifi_password=-",
      'config wireless wifi_ssid="My network" ble_name=a=b',
      "config wireless wifi_password=none",
      "config wireless wifi_password=null",
      "config wireless mac=00",
      "config wireless wifi_scan_timeout=5000",
      "config reset wireless -y",
      "wireless set_channel 36 5g",
      "wireless set_channel -5 5g",
      "-o json wireless wifi_scan",
      "-- wireless wifi_scan",
      "action wireless set_channel channel=1 band=5g --output=json",
      "action identity provision secret=- --timeout 5",
      "status -w --interval=5",
      "logs -n 20",
      "logs -fn20",
      "info --version",
    ]) {
      expect(hide(line)).toBe(line);
    }
  });

  it("hides the same words in a message", () => {
    const hidden = hideValues(`config wireless ${SECRET}`, sessionCatalog(session));
    expect(hidden?.hide(`expected FIELD=VALUE, got \`${SECRET}\` in \`config\``)).toBe("expected FIELD=VALUE, got (hidden) in `config`");
  });

  it.each([
    ["config reset wireless hunter2=x", "unexpected argument (hidden)"],
    ["config wireless -o hunter2=x", "invalid value (hidden) for `--output`: expected human or json"],
    ["config wireless --output=hunter2", "invalid value (hidden) for `--output`: expected human or json"],
    ["config wireless -ohunter2", "invalid value (hidden) for `--output`: expected human or json"],
    ["config wireless --hunter2=x", "unknown option (hidden)"],
    ["config wireless -xhunter2", "unknown option (hidden)"],
    ["config wireless hunter2=a hunter2=b", "(hidden) is given twice"],
    ["help hunter2 more", "no help for `(hidden) (hidden)`; a service describes itself: `SERVICE` and `SERVICE ACTION --help`"],
    ["hunter2 --", "`--` must come after the action: (hidden) ACTION -- ARG..."],
    ["hunter2 (x) -", "`action (hidden) (hidden) NAME=-` asks for it"],
    ["info | hunter2", "`|` does nothing here"],
  ])("leaves no word in the error of %s", (line, message) => {
    let text = "";
    try {
      parse(line);
    } catch (error) {
      text = (error as Error).message;
    }
    const shown = hideValues(line, sessionCatalog(session))?.hide(text);
    expect(shown).toContain(message);
    expect(shown).not.toContain("hunter2");
  });
});

describe("a secret in the wrong place", () => {
  it.each([
    ["config hunter2", "the device has no such section; its sections are: wireless, logging"],
    ["config wifi_password=hunter2", "the device has no such section; its sections are: wireless, logging"],
    ["config reset hunter2 --yes", "the device has no such section; its sections are: wireless, logging"],
    ["status hunter2", "the device has no such service; its services are: "],
    ["identity hunter2", "identity has no such action; its actions are: provision"],
    ["action identity secret=hunter2", "identity has no such action; its actions are: provision"],
    ["wifi_password=hunter2", "that is neither a command nor a service of the device with actions"],
    ["action hunter2", "the device has no such service with actions"],
    ["identity provision hunter2==", "do not put secret on the command line, `action identity provision secret=-` asks for the values"],
    ["action identity provision hunter2==", "do not put secret on the command line, `action identity provision secret=-` asks for the values"],
    ["config wireless hunter2=", "wireless has no such field; its fields are: "],
    ["config logging wifi_password=hunter2", "logging has no such field; its fields are: level, persist, offset, gain"],
    ["action wireless set_channel hunter2=", "wireless set_channel has no such field; its fields are: channel, band"],
  ])("is not repeated or sent: %s", async (line, message) => {
    expect((await run(line)).text("error")).toContain(message);
    expect(io.all).not.toContain("hunter2");
    expect(sent("patchConfigSection")).toEqual([]);
    expect(sent("resetConfigSection")).toEqual([]);
    expect(sent("invokeAction")).toEqual([]);
  });
});
