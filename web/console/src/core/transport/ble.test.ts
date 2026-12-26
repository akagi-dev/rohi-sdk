import { describe, expect, it } from "vitest";
import { DEFAULT_WRITE_PAYLOAD, fragment } from "./ble-frame";
import { BleError, bleSupport, chooseDevice, MAX_RESPONSE_LEN, openBle, SERVICE_UUID, type BluetoothLike } from "./ble";
import { FakeGatt } from "./ble-testkit";

const bytes = (len: number, seed = 1): Uint8Array => Uint8Array.from({ length: len }, (_, i) => (i * 5 + seed) & 0xff);
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function failure(work: Promise<unknown>): Promise<BleError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof BleError) return error;
    throw error;
  }
  throw new Error("expected a BleError");
}

describe("openBle", () => {
  it("discovers the characteristics and enables notifications before it writes", async () => {
    const device = new FakeGatt((request) => request);
    const channel = await openBle(device);
    expect(device.events).toEqual(["connect", "service", "rx", "tx", "notify-on"]);
    expect(channel.name).toBe("ALTRUIST-TEST");
    const received: Uint8Array[] = [];
    channel.onmessage = (data) => received.push(data);
    channel.send(bytes(5));
    await tick();
    expect(device.events.indexOf("notify-on")).toBeLessThan(device.events.indexOf("write"));
    expect(received).toEqual([bytes(5)]);
  });

  it("cuts a request into 20-byte frames written one at a time and reassembles the largest response", async () => {
    const answer = bytes(MAX_RESPONSE_LEN, 7);
    const device = new FakeGatt(() => answer);
    const channel = await openBle(device);
    const received: Uint8Array[] = [];
    channel.onmessage = (data) => received.push(data);
    const request = bytes(768);
    channel.send(request);
    await tick(20);
    expect(device.written).toHaveLength(55);
    expect(device.written.every((frame) => frame.length <= DEFAULT_WRITE_PAYLOAD)).toBe(true);
    expect(device.written).toEqual(fragment(0, request, DEFAULT_WRITE_PAYLOAD));
    expect(device.maxConcurrentWrites).toBe(1);
    expect(received).toEqual([answer]);
  });

  it("accepts response frames of a larger negotiated payload", async () => {
    const device = new FakeGatt(() => bytes(600), 244);
    const channel = await openBle(device);
    const received: Uint8Array[] = [];
    channel.onmessage = (data) => received.push(data);
    channel.send(bytes(3));
    await tick();
    expect(received).toEqual([bytes(600)]);
  });

  it("numbers the messages and drops the late answer of an abandoned request", async () => {
    const device = new FakeGatt(() => undefined);
    const channel = await openBle(device);
    const received: Uint8Array[] = [];
    channel.onmessage = (data) => received.push(data);
    channel.send(bytes(4));
    channel.send(bytes(4, 2));
    await tick();
    expect(device.written.map((frame) => frame[1])).toEqual([0, 1]);
    // The answer to message 0 arrives after message 1 was sent.
    for (const frame of fragment(0, bytes(30), 20)) device.notify(frame);
    expect(received).toEqual([]);
    for (const frame of fragment(1, bytes(30, 9), 20)) device.notify(frame);
    expect(received).toEqual([bytes(30, 9)]);
  });

  it("does not complete a partial answer of an abandoned request with frames of the next one", async () => {
    const device = new FakeGatt(() => undefined);
    const channel = await openBle(device);
    const received: Uint8Array[] = [];
    channel.onmessage = (data) => received.push(data);
    channel.send(bytes(4));
    await tick();
    const stale = fragment(0, bytes(40), 20);
    device.notify(stale[0]!);
    channel.send(bytes(4));
    await tick();
    device.notify(stale[1]!);
    device.notify(stale[2]!);
    expect(received).toEqual([]);
    for (const frame of fragment(1, bytes(40, 3), 20)) device.notify(frame);
    expect(received).toEqual([bytes(40, 3)]);
  });

  it("ignores broken frames and still delivers the next whole message", async () => {
    const device = new FakeGatt(() => undefined);
    const channel = await openBle(device);
    const received: Uint8Array[] = [];
    channel.onmessage = (data) => received.push(data);
    channel.send(bytes(4));
    await tick();
    device.notify(Uint8Array.of(1, 2));
    device.notify(Uint8Array.of(9, 0, 0, 1, 1, 0, 5));
    device.notify(fragment(0, bytes(40), 20)[1]!);
    expect(received).toEqual([]);
    for (const frame of fragment(0, bytes(9), 20)) device.notify(frame);
    expect(received).toEqual([bytes(9)]);
  });

  it("reports a lost device once and stops listening", async () => {
    const device = new FakeGatt(() => undefined);
    const channel = await openBle(device);
    const closed: string[] = [];
    const received: Uint8Array[] = [];
    channel.onclose = (reason) => closed.push(reason);
    channel.onmessage = (data) => received.push(data);
    channel.send(bytes(4));
    await tick();
    device.notify(fragment(0, bytes(40), 20)[0]!);
    device.drop();
    device.drop();
    expect(closed).toEqual(["The device disconnected"]);
    expect(device.listening).toBe(false);
    channel.close();
    expect(closed).toHaveLength(1);
  });

  it("disconnects on close and reports no failure", async () => {
    const device = new FakeGatt(() => undefined);
    const channel = await openBle(device);
    const closed: string[] = [];
    channel.onclose = (reason) => closed.push(reason);
    channel.close();
    expect(device.gatt.connected).toBe(false);
    expect(closed).toEqual([""]);
    channel.send(bytes(4));
    await tick();
    expect(device.written).toEqual([]);
  });

  it("closes the channel when a write fails", async () => {
    const device = new FakeGatt(() => undefined);
    const channel = await openBle(device);
    const closed: string[] = [];
    channel.onclose = (reason) => closed.push(reason);
    device.failWrites = true;
    channel.send(bytes(40));
    await tick();
    expect(closed).toEqual(["Bluetooth write failed: the device is out of range or disconnected"]);
    expect(device.gatt.connected).toBe(false);
  });

  it("refuses a message that cannot be framed before writing anything", async () => {
    const device = new FakeGatt(() => undefined);
    const channel = await openBle(device);
    expect(() => channel.send(new Uint8Array())).toThrow("message too large");
    expect(() => channel.send(bytes(255 * 14 + 1))).toThrow("message too large");
    await tick();
    expect(device.written).toEqual([]);
  });

  it("explains a device without the control service and lets go of it", async () => {
    const device = new FakeGatt(() => undefined);
    device.hasService = false;
    const error = await failure(openBle(device));
    expect(error.kind).toBe("no-service");
    expect(device.gatt.connected).toBe(false);
  });

  it("gives up on a device that does not answer", async () => {
    const device = new FakeGatt(() => undefined);
    device.hangConnect = true;
    expect((await failure(openBle(device, 10))).kind).toBe("timeout");
  });

  it("lets go of the device when the attempt is given up, and never touches it again", async () => {
    const device = new FakeGatt((request) => request);
    device.connectDelayMs = 30;
    const stop = new AbortController();
    const abandoned = failure(openBle(device, 1000, stop.signal));
    await tick(5);
    stop.abort();
    // The next attempt uses the same device object, as the browser hands it out again.
    device.connectDelayMs = 0;
    const channel = await openBle(device);
    expect((await abandoned).kind).toBe("cancelled");
    await tick(60);
    // The abandoned attempt did not disconnect the link of the new one.
    expect(device.gatt.connected).toBe(true);
    const received: Uint8Array[] = [];
    channel.onmessage = (data) => received.push(data);
    channel.send(bytes(3));
    await tick();
    expect(received).toEqual([bytes(3)]);
  });

  it("does not start an attempt that was given up already", async () => {
    const device = new FakeGatt(() => undefined);
    const stop = new AbortController();
    stop.abort();
    expect((await failure(openBle(device, 1000, stop.signal))).kind).toBe("cancelled");
    expect(device.events).toEqual([]);
  });

  it("discovers again on every connection", async () => {
    const device = new FakeGatt((request) => request);
    (await openBle(device)).close();
    const channel = await openBle(device);
    expect(device.events.filter((event) => event === "service")).toHaveLength(2);
    const received: Uint8Array[] = [];
    channel.onmessage = (data) => received.push(data);
    channel.send(bytes(3));
    await tick();
    expect(received).toEqual([bytes(3)]);
  });
});

describe("chooseDevice", () => {
  const chooser = (requestDevice: BluetoothLike["requestDevice"], available = true): BluetoothLike => ({
    getAvailability: async () => available,
    requestDevice,
  });

  it("asks the browser for devices of the ROHI control service only", async () => {
    const device = new FakeGatt(() => undefined);
    let asked: unknown;
    const chosen = await chooseDevice(
      chooser(async (options) => {
        asked = options;
        return device;
      }),
    );
    expect(chosen).toBe(device);
    expect(asked).toEqual({ filters: [{ services: [SERVICE_UUID] }] });
  });

  it("tells a cancelled chooser, a refusal and a missing adapter apart", async () => {
    const rejecting = (name: string) => chooser(() => Promise.reject(new DOMException("x", name)));
    expect((await failure(chooseDevice(rejecting("NotFoundError")))).kind).toBe("cancelled");
    expect((await failure(chooseDevice(rejecting("SecurityError")))).kind).toBe("denied");
    expect((await failure(chooseDevice(chooser(() => Promise.reject(new Error("never asked")), false)))).kind).toBe("unavailable");
  });
});

describe("bleSupport", () => {
  it("needs a secure context and the Web Bluetooth API", () => {
    expect(bleSupport({ isSecureContext: false, navigator: { bluetooth: {} } }).ok).toBe(false);
    expect(bleSupport({ isSecureContext: true, navigator: {} }).ok).toBe(false);
    expect(bleSupport({ isSecureContext: true, navigator: { bluetooth: { requestDevice: async () => new FakeGatt(() => undefined) } } }).ok).toBe(true);
  });
});
