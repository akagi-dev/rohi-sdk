import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeFirmware, minimalCatalog, urbanCatalog } from "../control/fake-firmware";
import { DeviceSession } from "../session/session";
import { LogsStore } from "./store";

afterEach(() => vi.useRealTimers());

async function connected(catalog = urbanCatalog()) {
  const firmware = new FakeFirmware(catalog);
  const session = new DeviceSession(firmware.connector());
  await session.connect();
  return { firmware, session, logs: new LogsStore(session, 50) };
}

const sequences = (logs: LogsStore) => logs.buffer.entries().map((e) => (e.kind === "record" ? Number(e.record.sequence) : e.kind));
const tails = (firmware: FakeFirmware) => firmware.invoked.filter((i) => i.action === "logging.tail").length;

describe("LogsStore", () => {
  it("loads what the device holds, and only what is new the next time", async () => {
    const { firmware, logs } = await connected();
    await logs.load();
    expect(sequences(logs)).toEqual([1, 2, 3, 4, 5]);
    expect(logs.available.value).toBe(true);
    firmware.catalog.actions!.find((a) => a.name === "tail")!.feed!.push("6 9000 - INFO system: Later");
    await logs.load();
    expect(sequences(logs)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("uses one reader when Load and Follow overlap while the feed is still being found", async () => {
    const { session, logs } = await connected();
    // Discovery of the feed is slower than a poll tick.
    const logTail = session.logTail.bind(session);
    let lookups = 0;
    session.logTail = async () => {
      lookups += 1;
      await new Promise((resolve) => setTimeout(resolve, 120));
      return logTail();
    };
    logs.follow(true);
    void logs.load();
    await new Promise((resolve) => setTimeout(resolve, 400));
    logs.follow(false);
    expect(lookups).toBe(1);
    expect(sequences(logs)).toEqual([1, 2, 3, 4, 5]);
  });

  it("follows new records and stops when the device goes away", async () => {
    const { firmware, logs } = await connected();
    logs.follow(true);
    await vi.waitFor(() => expect(sequences(logs)).toHaveLength(5));
    firmware.catalog.actions!.find((a) => a.name === "tail")!.feed!.push("6 9000 - WARN wifi: Later");
    await vi.waitFor(() => expect(sequences(logs)).toEqual([1, 2, 3, 4, 5, 6]));
    firmware.drop();
    expect(logs.following.value).toBe(false);
    const asked = tails(firmware);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(tails(firmware)).toBe(asked);
    // What was read stays on screen.
    expect(sequences(logs)).toHaveLength(6);
  });

  it("says that a firmware has no log service and does not follow it", async () => {
    const { logs } = await connected(minimalCatalog());
    logs.follow(true);
    await vi.waitFor(() => expect(logs.available.value).toBe(false));
    await vi.waitFor(() => expect(logs.following.value).toBe(false));
    logs.follow(true);
    expect(logs.following.value).toBe(false);
  });

  it("starts with an empty view on the next connection", async () => {
    const { session, logs } = await connected();
    await logs.load();
    await session.disconnect();
    expect(sequences(logs)).toHaveLength(5);
    await session.connect();
    expect(sequences(logs)).toEqual([]);
    expect(logs.available.value).toBeNull();
    await logs.load();
    expect(sequences(logs)).toEqual([1, 2, 3, 4, 5]);
  });

  it("reports a failed read and clears the report after a good one", async () => {
    const { firmware, logs } = await connected();
    await logs.load();
    firmware.refuse = 5;
    await logs.load();
    expect(logs.error.value).not.toBe("");
    firmware.refuse = null;
    await logs.load();
    expect(logs.error.value).toBe("");
  });

  it("clears the view only", async () => {
    const { firmware, logs } = await connected();
    await logs.load();
    const before = firmware.requests.length;
    logs.clear();
    expect(sequences(logs)).toEqual([]);
    expect(firmware.requests).toHaveLength(before);
  });
});
