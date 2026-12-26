import { effect } from "@preact/signals";
import { describe, expect, it } from "vitest";
import { LogBuffer, targetGroup, type LogEntry } from "./buffer";
import { exportJsonLines, exportName, exportText } from "./export";
import type { LogRecord } from "./line";

const entry = (sequence: number, over: Partial<LogRecord> = {}): LogEntry => ({
  kind: "record",
  session: 1,
  record: {
    sequence: BigInt(sequence),
    monotonicMs: 5n,
    wallTime: null,
    level: "info",
    truncated: false,
    target: "wifi",
    message: `m${sequence}`,
    ...over,
  },
});
const gap: LogEntry = { kind: "gap", session: 1, lost: 4n };
const restart: LogEntry = { kind: "restart", session: 2 };

const shown = (entries: readonly LogEntry[]) => entries.map((e) => (e.kind === "record" ? Number(e.record.sequence) : e.kind));

describe("LogBuffer", () => {
  it("drops the oldest entries over its capacity and counts them", () => {
    const buffer = new LogBuffer(3);
    buffer.append([entry(1), entry(2)]);
    expect([shown(buffer.entries()), buffer.dropped.value]).toEqual([[1, 2], 0]);
    buffer.append([entry(3), entry(4)]);
    expect([shown(buffer.entries()), buffer.dropped.value]).toEqual([[2, 3, 4], 1]);
    buffer.append([5, 6, 7, 8, 9].map((n) => entry(n)));
    expect([shown(buffer.entries()), buffer.dropped.value]).toEqual([[7, 8, 9], 6]);
  });

  it("keeps 2000 entries by default", () => {
    const buffer = new LogBuffer();
    buffer.append(Array.from({ length: 2001 }, (_, n) => entry(n)));
    expect([buffer.entries().length, buffer.dropped.value]).toEqual([2000, 1]);
  });

  it("bumps the revision once per change", () => {
    const buffer = new LogBuffer(1);
    const seen: [number, number][] = [];
    const stop = effect(() => {
      seen.push([buffer.revision.value, buffer.dropped.value]);
    });
    buffer.append([]);
    buffer.append([entry(1), entry(2)]);
    buffer.clear();
    stop();
    expect(seen).toEqual([[0, 0], [1, 1], [2, 0]]);
  });

  it("clears the local view", () => {
    const buffer = new LogBuffer(1);
    buffer.append([entry(1), entry(2)]);
    const before = buffer.entries();
    buffer.clear();
    expect([buffer.entries(), buffer.targets(), buffer.dropped.value]).toEqual([[], [], 0]);
    expect(shown(before)).toEqual([2]);
  });

  it("lists every target seen, sorted, also of dropped entries", () => {
    const buffer = new LogBuffer(2);
    buffer.append([entry(1, { target: "wifi" }), gap, entry(2, { target: "ble" }), entry(3, { target: "ble" })]);
    expect(buffer.targets()).toEqual(["ble", "wifi"]);
  });

  it("does not remember targets without a bound", () => {
    const buffer = new LogBuffer(2);
    for (let n = 0; n < 50; n++) buffer.append([entry(n, { target: `t${n}` })]);
    expect(buffer.targets().length).toBeLessThanOrEqual(2);
    expect(buffer.targets()).toContain("t49");
  });
});

describe("filters", () => {
  const buffer = new LogBuffer();
  buffer.append([
    entry(1, { level: "error", target: "wifi", message: "Connection lost" }),
    gap,
    entry(2, { level: "warn", target: "sensor.scd4x", message: "No answer" }),
    entry(3, { level: "info", target: "sensor.sps30", message: "Started" }),
    restart,
    entry(4, { level: "debug", target: "sensors", message: "Tick" }),
  ]);
  const filtered = (filter: Parameters<LogBuffer["filtered"]>[0]) => shown(buffer.filtered(filter));

  it("shows everything without a condition", () => {
    const all = [1, "gap", 2, 3, "restart", 4];
    expect(filtered({})).toEqual(all);
    expect(filtered({ minLevel: "debug", targets: new Set(), text: "" })).toEqual(all);
  });

  it("shows a level and what is more severe", () => {
    expect(filtered({ minLevel: "error" })).toEqual([1, "gap", "restart"]);
    expect(filtered({ minLevel: "warn" })).toEqual([1, "gap", 2, "restart"]);
  });

  it("matches a target or its group", () => {
    expect(filtered({ targets: new Set(["sensor.scd4x"]) })).toEqual(["gap", 2, "restart"]);
    expect(filtered({ targets: new Set(["sensor"]) })).toEqual(["gap", 2, 3, "restart"]);
    expect(filtered({ targets: new Set(["wifi", "sensors"]) })).toEqual([1, "gap", "restart", 4]);
    expect(["wifi", "sensor.scd4x", "a.b.c", ""].map(targetGroup)).toEqual(["wifi", "sensor", "a", ""]);
  });

  it("searches the target and the message in any case", () => {
    expect(filtered({ text: "LOST" })).toEqual([1, "gap", "restart"]);
    expect(filtered({ text: "Scd4X" })).toEqual(["gap", 2, "restart"]);
  });

  it("combines the conditions, and markers always pass", () => {
    expect(filtered({ minLevel: "warn", targets: new Set(["sensor"]), text: "answer" })).toEqual(["gap", 2, "restart"]);
    expect(filtered({ text: "nothing has this" })).toEqual(["gap", "restart"]);
  });
});

describe("exports", () => {
  const entries = [
    entry(1, { wallTime: new Date("2026-01-01T01:02:03.004Z"), message: "two\nlines", truncated: true }),
    gap,
    restart,
    entry(1),
  ];

  it("writes the lines of the CLI with markers as comments", () => {
    expect(exportText(entries)).toBe(
      "1 5 2026-01-01T01:02:03.004Z INFO* wifi: two\\nlines\n" +
        "# 4 log record(s) were overwritten on the device before they could be read\n" +
        "# The device restarted: the log it keeps in RAM starts over\n" +
        "1 5 - INFO wifi: m1\n",
    );
    expect(exportText([])).toBe("");
  });

  it("writes one JSON object per line with the field names of the CLI", () => {
    const lines = exportJsonLines(entries).split("\n");
    expect(lines.pop()).toBe("");
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        session: 1,
        sequence: 1,
        uptime_ms: 5,
        time: "2026-01-01T01:02:03.004Z",
        level: "info",
        target: "wifi",
        message: "two\nlines",
        truncated: true,
      },
      { event: "gap", session: 1, lost: 4 },
      { event: "restart", session: 2 },
      { session: 1, sequence: 1, uptime_ms: 5, time: null, level: "info", target: "wifi", message: "m1", truncated: false },
    ]);
  });

  it("writes a number only when it keeps every digit", () => {
    const safe = 2n ** 53n - 1n;
    const json = exportJsonLines([entry(0, { sequence: safe, monotonicMs: safe + 1n })]);
    expect(JSON.parse(json)).toMatchObject({ sequence: Number.MAX_SAFE_INTEGER, uptime_ms: "9007199254740992" });
  });

  it("names the file by the UTC time", () => {
    const now = new Date("2026-03-04T05:06:07.890Z");
    expect(exportName(now, "log")).toBe("rohi-logs-20260304-050607.log");
    expect(exportName(now, "jsonl")).toBe("rohi-logs-20260304-050607.jsonl");
  });
});
