import { describe, expect, it } from "vitest";
import { ErrorCode } from "../../gen/rohi/control/v2/control_pb";
import { FakeFirmware, sampleLog, urbanCatalog } from "../control/fake-firmware";
import { downloadStream, readRecords, safeFileName } from "./results";
import { DeviceSession } from "./session";

async function connected() {
  const firmware = new FakeFirmware(urbanCatalog());
  const session = new DeviceSession(firmware.connector());
  await session.connect();
  return { firmware, session };
}

describe("readRecords", () => {
  it("reads every page of a collection and leaves nothing open on the device", async () => {
    const { firmware, session } = await connected();
    const scan = (await session.findAction("wireless", "wifi_scan"))!;
    const first = await session.invoke(scan, []);
    if (first.case !== "recordsPage") throw new Error("expected records");
    expect(first.value.records).toHaveLength(2);
    const all = await readRecords(session, scan, first.value);
    expect(all.truncated).toBe(false);
    expect(all.records.map((r) => r[0]?.value.value)).toEqual(["ROHI-LAB", "guest", "office"]);
    // The device holds the snapshot until it is closed, also after its last page was read.
    expect(firmware.requests.at(-1)?.request.case).toBe("closeResultPage");
    expect(firmware.openPages.size).toBe(0);
    expect(session.state.value).toBe("ready");
  });

  it("stops at the page limit, says so and releases the snapshot", async () => {
    const { firmware, session } = await connected();
    const scan = (await session.findAction("wireless", "wifi_scan"))!;
    const first = await session.invoke(scan, []);
    if (first.case !== "recordsPage") throw new Error("expected records");
    const some = await readRecords(session, scan, first.value, 1);
    expect(some).toMatchObject({ truncated: true });
    expect(some.records).toHaveLength(2);
    expect(firmware.openPages.size).toBe(0);
    expect(firmware.requests.at(-1)?.request.case).toBe("closeResultPage");
  });
});

describe("a Records snapshot on the device", () => {
  it("is held after the last page until it is closed, and a repeated read returns the same page", async () => {
    const { firmware, session } = await connected();
    const scan = (await session.findAction("wireless", "wifi_scan"))!;
    const first = await session.invoke(scan, []);
    if (first.case !== "recordsPage") throw new Error("expected records");
    const last = await session.readResultPage(scan, first.value.pageToken);
    expect(last.pageToken).toHaveLength(0);
    expect(firmware.openPages.size).toBe(1);
    expect((await session.readResultPage(scan, first.value.pageToken)).records).toEqual(last.records);
    await session.closeResultPage(scan, first.value.pageToken);
    expect(firmware.openPages.size).toBe(0);
    await expect(session.readResultPage(scan, first.value.pageToken)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it("holds nothing for a collection that fits its first page", async () => {
    const { firmware, session } = await connected();
    firmware.catalog.actions!.find((a) => a.name === "wifi_scan")!.records!.length = 2;
    const scan = (await session.findAction("wireless", "wifi_scan"))!;
    const first = await session.invoke(scan, []);
    if (first.case !== "recordsPage") throw new Error("expected records");
    const before = firmware.requests.length;
    expect(await readRecords(session, scan, first.value)).toMatchObject({ truncated: false });
    expect(firmware.requests).toHaveLength(before);
    expect(firmware.openPages.size).toBe(0);
  });
});

describe("readRecords, stopped", () => {
  it("reads no further page once it is stopped, and releases the snapshot", async () => {
    const { firmware, session } = await connected();
    const scan = (await session.findAction("wireless", "wifi_scan"))!;
    const first = await session.invoke(scan, []);
    if (first.case !== "recordsPage") throw new Error("expected records");
    const stop = new AbortController();
    stop.abort();
    const some = await readRecords(session, scan, first.value, 20, stop.signal);
    expect(some).toMatchObject({ truncated: true });
    expect(firmware.requests.filter((r) => r.request.case === "readResultPage")).toHaveLength(0);
    expect(firmware.openPages.size).toBe(0);
  });
});

describe("downloadStream", () => {
  const start = async () => {
    const { firmware, session } = await connected();
    const download = (await session.findAction("logging", "download"))!;
    const answer = await session.invoke(download, []);
    if (answer.case !== "actionStream") throw new Error("expected a stream");
    return { firmware, session, stream: answer.value };
  };

  it("reads the files in chunks, reports progress and closes the stream", async () => {
    const { firmware, session, stream } = await start();
    const seen: number[] = [];
    const files = await downloadStream(session, stream, (p) => seen.push(p.done));
    const text = `${sampleLog().join("\n")}\n`.repeat(6);
    expect(files.map((f) => f.name)).toEqual(["rohi1.log", "rohi2.log"]);
    expect(new TextDecoder().decode(files[0]!.data)).toBe(text);
    expect(text.length).toBeGreaterThan(512);
    expect(seen.at(-1)).toBe(files[0]!.data.length + files[1]!.data.length);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(firmware.openStreams.size).toBe(0);
    expect(session.state.value).toBe("ready");
  });

  it("closes the stream when a read fails and saves nothing", async () => {
    const { firmware, session, stream } = await start();
    const answer = firmware.answer.bind(firmware);
    let reads = 0;
    firmware.answer = (request) => {
      const reply = answer(request);
      // The second chunk comes back with the wrong offset.
      if (request.request.case === "readStream" && ++reads === 2 && reply?.case === "readStream") reply.value.offset = 0n;
      return reply;
    };
    await expect(downloadStream(session, stream)).rejects.toThrow(/another part of the stream/);
    expect(firmware.openStreams.size).toBe(0);
  });

  it.each([
    [16n * 1024n * 1024n + 1n, 0n],
    [2n ** 64n - 1n, 0n],
    [-1n, 0n],
    [16n * 1024n * 1024n, 1n],
  ])("rejects oversized or invalid streams before reading and releases them", async (first, second) => {
    const { firmware, session, stream } = await start();
    stream.files[0]!.sizeBytes = first;
    stream.files[1]!.sizeBytes = second;
    await expect(downloadStream(session, stream)).rejects.toMatchObject({ code: "too-large" });
    expect(firmware.requests.filter((r) => r.request.case === "readStream")).toHaveLength(0);
    expect(firmware.openStreams.size).toBe(0);
    expect(session.state.value).toBe("ready");
  });

  it("accepts a stream at the size limit", async () => {
    const { firmware, session, stream } = await start();
    stream.files[0]!.sizeBytes = 16n * 1024n * 1024n;
    stream.files[1]!.sizeBytes = 0n;
    const stop = new AbortController();
    stop.abort();
    await expect(downloadStream(session, stream, undefined, stop.signal)).rejects.toThrow(/stopped/);
    expect(firmware.openStreams.size).toBe(0);
  });

  it("stops when asked and still closes the stream", async () => {
    const { firmware, session, stream } = await start();
    const stop = new AbortController();
    const running = downloadStream(session, stream, () => stop.abort(), stop.signal);
    await expect(running).rejects.toThrow(/stopped/);
    expect(firmware.openStreams.size).toBe(0);
  });

  it("accepts only plain file names from the device", () => {
    expect(safeFileName("rohi1.log.lz4")).toBe(true);
    for (const name of ["", ".hidden", "../x", "a/b", "a b", "x".repeat(65)]) expect(safeFileName(name)).toBe(false);
  });
});
