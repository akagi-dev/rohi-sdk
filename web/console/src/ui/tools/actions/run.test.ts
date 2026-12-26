import { describe, expect, it, vi } from "vitest";
import { ErrorCode } from "../../../gen/rohi/control/v2/control_pb";
import { FakeFirmware, urbanCatalog } from "../../../core/control/fake-firmware";
import { DeviceSession } from "../../../core/session/session";
import { runAction, summary } from "./run";

async function connected(timeoutMs?: number) {
  const firmware = new FakeFirmware(urbanCatalog());
  const session = new DeviceSession(firmware.connector(), timeoutMs);
  await session.connect();
  const find = async (service: string, name: string) => (await session.findAction(service, name))!;
  return { firmware, session, find };
}

async function opened() {
  const device = await connected();
  const outcome = await runAction(device.session, await device.find("logging", "download"), []);
  if (outcome.kind !== "stream") throw new Error("expected a stream");
  expect(device.firmware.openStreams.size).toBe(1);
  return { ...device, stream: outcome.stream };
}

describe("runAction", () => {
  it("releases the further records of a view that is gone, without reading them", async () => {
    const { firmware, session, find } = await connected();
    await runAction(session, await find("wireless", "wifi_scan"), [], () => false);
    expect(firmware.openPages.size).toBe(0);
    expect(firmware.requests.some((r) => r.request.case === "readResultPage")).toBe(false);
  });

  it("stops reading records when it is aborted, and releases them", async () => {
    const { firmware, session, find } = await connected();
    firmware.catalog.actions!.find((a) => a.name === "wifi_scan")!.records = Array.from({ length: 60 }, () => ({}));
    const reads = () => firmware.requests.filter((r) => r.request.case === "readResultPage").length;
    const abort = new AbortController();
    const answer = firmware.answer.bind(firmware);
    firmware.answer = (request) => {
      const reply = answer(request);
      if (reads() === 2) abort.abort();
      return reply;
    };
    await runAction(session, await find("wireless", "wifi_scan"), [], () => true, abort.signal);
    expect(reads()).toBe(2);
    expect(firmware.openPages.size).toBe(0);
    expect(session.state.value).toBe("ready");
  });

  it("says that the action ran when only its later pages fail", async () => {
    const { firmware, session, find } = await connected();
    const answer = firmware.answer.bind(firmware);
    firmware.answer = (request) => {
      if (request.request.case === "readResultPage") firmware.refuse = ErrorCode.INTERNAL;
      const reply = answer(request);
      firmware.refuse = null;
      return reply;
    };
    const outcome = await runAction(session, await find("wireless", "wifi_scan"), []);
    expect(outcome).toMatchObject({ kind: "failure", title: "Result not read", message: expect.stringMatching(/^The action ran, but/) });
    expect(firmware.openPages.size).toBe(0);
  });

  it("tells busy, refused and unconfirmed apart", async () => {
    const { firmware, session, find } = await connected(30);
    const reconnect = await find("wireless", "wifi_reconnect");
    firmware.refuse = ErrorCode.BUSY;
    expect(await runAction(session, reconnect, [])).toMatchObject({ title: "Device busy", message: "The device is busy, try again" });
    firmware.refuse = ErrorCode.UNAVAILABLE;
    expect(await runAction(session, reconnect, [])).toMatchObject({ title: "The device answered with an error" });
    firmware.refuse = null;
    firmware.silent = true;
    expect(await runAction(session, reconnect, [])).toMatchObject({ title: "Not confirmed", message: expect.stringContaining("Outcome unknown") });
    firmware.drop();
    expect(await runAction(session, reconnect, [])).toMatchObject({ title: "Not sent", message: "Not connected" });
  });

  it("says nothing more than acceptance for an empty result", () => {
    expect(summary({ kind: "empty" })).toBe("Done: the device accepted the action.");
    expect(summary({ kind: "records", records: [], truncated: false })).toBe("No records.");
    expect(summary({ kind: "records", records: [[], []], truncated: true })).toMatch(/^2 records\. The list was cut after 20 pages/);
  });
});

describe("OpenStream", () => {
  it("saves nothing when it is stopped, and closes the stream", async () => {
    const { firmware, stream } = await opened();
    const save = vi.fn();
    const running = stream.download(save);
    stream.phase.subscribe((phase) => {
      if (phase.name === "downloading" && phase.progress) void stream.release();
    });
    await running;
    expect(stream.phase.value).toEqual({ name: "stopped" });
    expect(save).not.toHaveBeenCalled();
    expect(firmware.openStreams.size).toBe(0);
  });

  it("says what failed, saves nothing and closes the stream", async () => {
    const { firmware, stream } = await opened();
    firmware.catalog.actions!.find((a) => a.name === "download")!.files![1]!.data = new Uint8Array(5000);
    const save = vi.fn();
    await stream.download(save);
    expect(stream.phase.value).toMatchObject({ name: "failed", message: expect.stringContaining("rohi2.log") });
    expect(save).not.toHaveBeenCalled();
    expect(firmware.openStreams.size).toBe(0);
  });

  it("is closed once, and never on a later connection", async () => {
    const { firmware, session, stream } = await opened();
    await Promise.all([stream.release(), stream.release()]);
    const closes = () => firmware.requests.filter((r) => r.request.case === "closeStream").length;
    expect(closes()).toBe(1);

    const second = await opened();
    second.firmware.drop();
    await second.session.connect();
    await second.stream.release();
    expect(second.firmware.requests.some((r) => r.request.case === "closeStream")).toBe(false);
    await session.disconnect();
  });
});
