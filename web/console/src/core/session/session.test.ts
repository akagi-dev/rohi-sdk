import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigMutationSchema, EmptySchema, ErrorCode, RequestSchema, ResponseSchema, ResultFormat } from "../../gen/rohi/control/v2/control_pb";
import { ControlError } from "../control/client";
import { FakeFirmware, minimalCatalog, scalar, urbanCatalog } from "../control/fake-firmware";
import { LogBuffer } from "../logs/buffer";
import { ControlLogClient } from "../logs/client";
import { openBle } from "../transport/ble";
import { FakeGatt } from "../transport/ble-testkit";
import { DeviceSession, OutcomeUnknownError, type SessionState } from "./session";

afterEach(() => vi.useRealTimers());

const WIRELESS = 0x1001n;
const set = (fieldId: number, value: ReturnType<typeof scalar.text>) => create(ConfigMutationSchema, { fieldId, operation: value });
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

async function connected(firmware = new FakeFirmware(urbanCatalog()), timeoutMs = 10_000) {
  const session = new DeviceSession(firmware.connector(), timeoutMs);
  await session.connect();
  expect(session.state.value).toBe("ready");
  return { firmware, session };
}

describe("DeviceSession connection", () => {
  it("goes through selecting, connecting and discovering to ready with what the device says it is", async () => {
    const firmware = new FakeFirmware(urbanCatalog());
    const session = new DeviceSession(firmware.connector());
    const seen: SessionState[] = [];
    session.state.subscribe((state) => seen.push(state));
    await session.connect();
    expect(seen).toEqual(["disconnected", "selecting", "connecting", "discovering", "ready"]);
    expect(session.identity.value).toEqual({ name: "ALTRUIST-TEST", firmware: "altruist-urban", board: "urban-esp32c6", build: "urban-esp32c6/0.8.0+5c582f4a.20261122" });
    expect(firmware.requests[0]?.request.case).toBe("getInfo");
    expect(session.summary.state.value.value?.services.map((s) => s.name)).toEqual(["wireless", "sensors", "system", "logging"]);
    expect(session.live.value).toBe(true);
    expect(session.connector.secure).toBe(false);
  });

  it("returns to where it was when the chooser is cancelled", async () => {
    const session = new DeviceSession(new FakeFirmware(urbanCatalog()).connector({ cancel: true }));
    await session.connect();
    expect(session.state.value).toBe("disconnected");
    expect(session.problem.value).toBe("");
  });

  it("explains a link that cannot be opened", async () => {
    const session = new DeviceSession(new FakeFirmware(urbanCatalog()).connector({ openError: "Could not connect. Is the device in range?" }));
    await session.connect();
    expect(session.state.value).toBe("error");
    expect(session.problem.value).toBe("Could not connect. Is the device in range?");
    expect(session.identity.value).toBeNull();
  });

  it("refuses a device that speaks another protocol version", async () => {
    const firmware = new FakeFirmware(urbanCatalog());
    firmware.protocolVersion = 3;
    const connector = firmware.connector();
    const session = new DeviceSession(connector);
    await session.connect();
    expect(session.state.value).toBe("error");
    expect(session.problem.value).toMatch(/protocol version 3/);
    expect(connector.opened[0]?.closed).toBe(true);
  });

  it("reports a device that never answers and lets go of the link", async () => {
    vi.useFakeTimers();
    const firmware = new FakeFirmware(urbanCatalog());
    firmware.silent = true;
    const connector = firmware.connector();
    const session = new DeviceSession(connector, 500);
    const connecting = session.connect();
    await vi.advanceTimersByTimeAsync(501);
    await connecting;
    expect(session.state.value).toBe("error");
    expect(session.problem.value).toMatch(/did not answer/);
    expect(connector.opened[0]?.closed).toBe(true);
  });

  it("keeps the last readings after the link is lost and marks them not live", async () => {
    const { firmware, session } = await connected();
    firmware.drop("The device disconnected");
    expect(session.state.value).toBe("error");
    expect(session.problem.value).toBe("The device disconnected");
    expect(session.live.value).toBe(false);
    expect(session.identity.value?.firmware).toBe("altruist-urban");
    expect(session.summary.state.value.value?.services).toHaveLength(4);
    // Nothing is asked while disconnected, and nothing is lost.
    await session.summary.refresh();
    expect(session.summary.state.value.value?.services).toHaveLength(4);
    await expect(session.patchConfig(WIRELESS, [set(1, scalar.text("x"))], false)).rejects.toMatchObject({ code: "offline" });
  });

  it("fails pending requests on a deliberate disconnect and reports no problem", async () => {
    const { firmware, session } = await connected();
    firmware.silent = true;
    const pending = session.config(WIRELESS).get();
    const failed = pending.catch((error: unknown) => error);
    await session.disconnect();
    expect(await failed).toBeInstanceOf(Error);
    expect(session.state.value).toBe("disconnected");
    expect(session.problem.value).toBe("");
  });

  it("connects to the same device again after a connection attempt was given up", async () => {
    const firmware = new FakeFirmware(urbanCatalog());
    // The real transport over a simulated GATT device that speaks the protocol of the fake firmware.
    const device = new FakeGatt((bytes) => {
      const request = fromBinary(RequestSchema, bytes);
      const response = firmware.answer(request);
      return response && toBinary(ResponseSchema, create(ResponseSchema, { protocolVersion: 2, requestId: request.requestId, response }));
    }, 244);
    device.connectDelayMs = 30;
    const session = new DeviceSession({
      transport: "BLE",
      secure: false,
      choose: async () => ({ name: "ALTRUIST-TEST", open: (signal) => openBle(device, 1000, signal) }),
    });
    const first = session.connect();
    await vi.waitFor(() => expect(session.state.value).toBe("connecting"), { interval: 2 });
    await session.disconnect();
    expect(session.state.value).toBe("disconnected");

    device.connectDelayMs = 0;
    await session.connect();
    await first;
    // The abandoned attempt ends later; it must not take the new link down.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(session.state.value).toBe("ready");
    expect(session.problem.value).toBe("");
    expect(device.gatt.connected).toBe(true);
    expect((await session.summary.get()).services).toHaveLength(4);
  });

  it("forgets what an earlier connection described", async () => {
    const urban = new FakeFirmware(urbanCatalog());
    const bare = new FakeFirmware(minimalCatalog());
    let current = urban;
    const session = new DeviceSession({
      transport: "BLE",
      secure: false,
      choose: () => current.connector().choose(),
    });
    await session.connect();
    const config = session.config(WIRELESS);
    await config.refresh();
    await session.actions.get();
    expect(config.state.value.value?.schema.fields).toHaveLength(6);
    const epoch = session.epoch.value;

    await session.disconnect();
    current = bare;
    await session.connect();
    expect(session.epoch.value).toBe(epoch + 1);
    expect(session.identity.value?.firmware).toBe("bare");
    expect(config.state.value.value).toBeUndefined();
    expect(await session.actions.get()).toEqual([]);
    expect(session.summary.state.value.value?.services).toEqual([]);
  });
});

describe("DeviceSession configuration", () => {
  it("validates with a dry run that stores nothing", async () => {
    const { firmware, session } = await connected();
    await session.patchConfig(WIRELESS, [set(1, scalar.text("ROHI-LAB"))], true);
    expect(firmware.overrides.get(WIRELESS)).toBeUndefined();
    await expect(session.patchConfig(WIRELESS, [set(2, scalar.text("hunter2hunter2"))], true)).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
  });

  it("reads the section back from the device after a patch, for everyone who shows it", async () => {
    const { firmware, session } = await connected();
    const config = session.config(WIRELESS);
    const unwatch = config.watch();
    await flush();
    expect(config.state.value.value?.values.overridden).toEqual([]);

    // A change made elsewhere (the terminal) through the same session.
    const result = await session.patchConfig(WIRELESS, [set(1, scalar.text("ROHI-LAB")), set(4, scalar.text("LAB-1"))], false);
    expect(result.restartRequired).toBe(true);
    await flush();
    const view = config.state.value.value!;
    expect(view.values.overridden).toEqual([1, 4]);
    expect(view.values.effective.find((e) => e.fieldId === 1)?.state).toEqual({ case: "stringValue", value: "ROHI-LAB" });
    // The schema is asked once per connection, the values after every change.
    expect(firmware.requests.filter((r) => r.request.case === "getConfigSchema")).toHaveLength(1);
    expect(firmware.requests.filter((r) => r.request.case === "getConfigSection")).toHaveLength(2);
    unwatch();
  });

  it("never shows a secret and tells set from unset", async () => {
    const { session } = await connected();
    await session.patchConfig(WIRELESS, [set(1, scalar.text("lab")), set(2, scalar.text("hunter2hunter2"))], false);
    const view = await session.config(WIRELESS).get();
    expect(view.values.effective.find((e) => e.fieldId === 2)?.state.case).toBe("redacted");
    expect(JSON.stringify(view.values, (_, v) => (typeof v === "bigint" ? String(v) : v))).not.toContain("hunter2");
  });

  it("keeps none, a value and a removed override apart", async () => {
    const { firmware, session } = await connected();
    const none = create(ConfigMutationSchema, { fieldId: 1, operation: { case: "none", value: create(EmptySchema) } });
    const clear = create(ConfigMutationSchema, { fieldId: 3, operation: { case: "clear", value: create(EmptySchema) } });
    await session.patchConfig(WIRELESS, [set(3, scalar.u64(5000))], false);
    await session.patchConfig(WIRELESS, [none, clear], false);
    expect(firmware.overrides.get(WIRELESS)).toEqual(new Map([[1, "none"]]));
    const view = await session.config(WIRELESS).get();
    expect(view.values.overridden).toEqual([1]);
    expect(view.values.effective.find((e) => e.fieldId === 3)?.state).toEqual({ case: "u64Value", value: 20000n });
  });

  it("resets a section and reads it back", async () => {
    const { firmware, session } = await connected();
    await session.patchConfig(WIRELESS, [set(4, scalar.text("LAB-1"))], false);
    expect((await session.resetConfig(WIRELESS, true)).restartRequired).toBe(true);
    expect(firmware.overrides.get(WIRELESS)?.size).toBe(1);
    await session.resetConfig(WIRELESS);
    expect(firmware.overrides.get(WIRELESS)).toBeUndefined();
    expect((await session.config(WIRELESS).get()).values.overridden).toEqual([]);
  });

  it("reports an unknown outcome when a change is not confirmed, and sends it only once", async () => {
    vi.useFakeTimers();
    const { firmware, session } = await connected(undefined, 500);
    firmware.silent = true;
    const failed = session.patchConfig(WIRELESS, [set(1, scalar.text("lab"))], false).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(501);
    const error = await failed;
    expect(error).toBeInstanceOf(OutcomeUnknownError);
    expect((error as Error).message).toMatch(/Outcome unknown.*Read the status before trying again/);
    await vi.advanceTimersByTimeAsync(5000);
    expect(firmware.requests.filter((r) => r.request.case === "patchConfigSection")).toHaveLength(1);
    expect(session.state.value).toBe("ready");
  });

  it("reports an unknown outcome, and reads back, when the answer to a change cannot be used", async () => {
    const { firmware, session } = await connected();
    const config = session.config(WIRELESS);
    const unwatch = config.watch();
    await flush();
    // The device stores the change and answers with a protocol version the Console does not speak.
    const answer = firmware.answer.bind(firmware);
    firmware.answer = (request) => {
      const reply = answer(request);
      if (request.request.case === "patchConfigSection") {
        firmware.protocolVersion = 3;
        queueMicrotask(() => (firmware.protocolVersion = 2));
      }
      return reply;
    };
    const error = await session.patchConfig(WIRELESS, [set(1, scalar.text("lab"))], false).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OutcomeUnknownError);
    expect(firmware.overrides.get(WIRELESS)?.has(1)).toBe(true);
    await flush();
    // What is shown is what the device holds now.
    expect(config.state.value.value?.values.overridden).toEqual([1]);
    expect(firmware.requests.filter((r) => r.request.case === "patchConfigSection")).toHaveLength(1);
    unwatch();
  });

  it("does not hand out a section that is out of date while the device cannot be asked", async () => {
    const { firmware, session } = await connected();
    const config = session.config(WIRELESS);
    await config.get();
    await session.patchConfig(WIRELESS, [set(1, scalar.text("lab"))], false);
    firmware.drop();
    await expect(config.get()).rejects.toThrow("Not connected");
    // The last reading stays on screen, as stale.
    expect(config.state.value.value?.values.overridden).toEqual([]);
    expect(session.live.value).toBe(false);
  });

  it("refuses a patch the device cannot take, before sending it", async () => {
    const { firmware, session } = await connected();
    const many = Array.from({ length: 9 }, () => set(1, scalar.text("x")));
    await expect(session.patchConfig(WIRELESS, many, false)).rejects.toMatchObject({ code: "too-large" });
    const huge = [set(1, scalar.text("x".repeat(800)))];
    await expect(session.patchConfig(WIRELESS, huge, false)).rejects.toMatchObject({ code: "too-large" });
    expect(firmware.requests.some((r) => r.request.case === "patchConfigSection")).toBe(false);
  });
});

describe("DeviceSession status and actions", () => {
  it("pairs the detailed status with the compact one by revision", async () => {
    const { firmware, session } = await connected();
    const wireless = firmware.catalog.services![0]!;
    // The service changed after the compact status was read.
    wireless.revision = 5;
    const view = await session.service(1).get();
    expect(view.summary.revision).toBe(5);
    expect(view.status.revision).toBe(5);
    expect(view.status.issues[0]?.code).toBe(300);
    expect(view.schema.issues[0]?.name).toBe("connection_timeout");
  });

  it("runs a read action without touching anything else", async () => {
    const { firmware, session } = await connected();
    const scan = (await session.findAction("wireless", "wifi_scan"))!;
    const before = firmware.requests.length;
    const answer = await session.invoke(scan, []);
    expect(answer.case).toBe("recordsPage");
    await flush();
    expect(firmware.requests.slice(before).map((r) => r.request.case)).toEqual(["invokeAction"]);
  });

  it("reads the status again after an action that changes the device", async () => {
    const { firmware, session } = await connected();
    const unwatch = session.summary.watch();
    const reconnect = (await session.findAction("wireless", "wifi_reconnect"))!;
    const before = firmware.requests.length;
    expect((await session.invoke(reconnect, [])).case).toBe("actionEmpty");
    await flush();
    expect(firmware.requests.slice(before).map((r) => r.request.case)).toEqual(["invokeAction", "getServicesStatus"]);
    unwatch();
  });

  it("does not repeat an action whose outcome is unknown", async () => {
    vi.useFakeTimers();
    const { firmware, session } = await connected(undefined, 500);
    const reboot = (await session.findAction("system", "reboot"))!;
    firmware.silent = true;
    const failed = session.invoke(reboot, []).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(501);
    expect(await failed).toBeInstanceOf(OutcomeUnknownError);
    await vi.advanceTimersByTimeAsync(3000);
    expect(firmware.requests.filter((r) => r.request.case === "invokeAction")).toHaveLength(1);
  });

  it("does not send a change that was withdrawn while it waited, and does not call its outcome unknown", async () => {
    const { firmware, session } = await connected();
    const reset = (await session.findAction("system", "factory_reset"))!;
    // A read of the screens is in flight and the device is slow.
    firmware.silent = true;
    void session.summary.refresh();
    const stop = new AbortController();
    const withdrawn = session.invoke(reset, [], { signal: stop.signal }).catch((e: unknown) => e);
    await flush();
    stop.abort();
    const error = await withdrawn;
    expect(error).toMatchObject({ code: "cancelled" });
    expect(error).not.toBeInstanceOf(OutcomeUnknownError);
    firmware.silent = false;
    await flush();
    expect(firmware.invoked).toEqual([]);
    expect(session.state.value).toBe("ready");
  });

  it("passes a refusal of the device through as it is", async () => {
    const { firmware, session } = await connected();
    const reboot = (await session.findAction("system", "reboot"))!;
    firmware.refuse = ErrorCode.PERMISSION_DENIED;
    const error = await session.invoke(reboot, []).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ControlError);
    expect(error).not.toBeInstanceOf(OutcomeUnknownError);
  });

  it("asks an action schema once per connection", async () => {
    const { firmware, session } = await connected();
    const [a, b] = await Promise.all([session.actionSchema(1, 3), session.actionSchema(1, 3)]);
    expect(a).toBe(b);
    expect(a.args.map((arg) => arg.name)).toEqual(["channel", "band"]);
    expect(firmware.requests.filter((r) => r.request.case === "getActionSchema")).toHaveLength(1);
  });

  it("feeds the structured log from the tail of the device", async () => {
    const { session } = await connected();
    const tail = (await session.logTail())!;
    const buffer = new LogBuffer();
    const client = new ControlLogClient({ tail }, buffer);
    expect(await client.loadRecent()).toBe(5);
    expect(buffer.entries().map((e) => (e.kind === "record" ? `${e.record.level} ${e.record.target}` : e.kind))).toEqual([
      "info system",
      "info wifi",
      "warn wifi",
      "error sensor.sds011",
      "debug telemetry",
    ]);
    expect(client.session.value).toBe(7);
  });

  it("has no log feed on a firmware without one", async () => {
    const { session } = await connected(new FakeFirmware(minimalCatalog()));
    expect(await session.logTail()).toBeNull();
    const other = urbanCatalog();
    other.actions!.find((a) => a.name === "tail")!.format = ResultFormat.EMPTY;
    expect(await (await connected(new FakeFirmware(other))).session.logTail()).toBeNull();
  });
});

describe("DeviceSession scheduling", () => {
  it("is busy while something holds the device, and polling waits", async () => {
    vi.useFakeTimers();
    const { session } = await connected();
    let polls = 0;
    let hidden = false;
    const stop = session.poll(1000, async () => void polls++, () => hidden);
    await vi.advanceTimersByTimeAsync(2100);
    expect(polls).toBe(2);

    const release = session.hold();
    expect(session.state.value).toBe("busy");
    expect(session.live.value).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(polls).toBe(2);
    release();
    release();
    expect(session.state.value).toBe("ready");

    hidden = true;
    await vi.advanceTimersByTimeAsync(3000);
    expect(polls).toBe(2);
    hidden = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(polls).toBe(3);

    stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(polls).toBe(3);
  });

  it("serves what the user asked for before background reads", async () => {
    const { firmware, session } = await connected();
    await flush();
    const before = firmware.requests.length;
    const background = session.summary.refresh("background");
    const sections = session.sections.refresh("background");
    const user = session.service(2).refresh("user");
    await Promise.all([background, sections, user]);
    const order = firmware.requests.slice(before).map((r) => r.request.case);
    // The first request was already on the wire; the user's request overtakes the queued background one.
    expect(order.slice(0, 3)).toEqual(["getServicesStatus", "getServiceSchema", "listConfigSections"]);
  });
});
