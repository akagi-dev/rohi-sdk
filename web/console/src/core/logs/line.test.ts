import { describe, expect, it } from "vitest";
import { formatLine, LEVELS, levelRank, parseLine, type LogRecord } from "./line";

const record = (over: Partial<LogRecord> = {}): LogRecord => ({
  sequence: 42n,
  monotonicMs: 12_345n,
  wallTime: null,
  level: "warn",
  truncated: false,
  target: "wifi",
  message: "connected to home",
  ...over,
});

// The fixtures are those of crates/logging/src/segment/text_tests.rs.
describe("a line of the device log", () => {
  it("is readable text", () => {
    const known = record({ wallTime: new Date(1_767_225_600_000 + 3_723_004) });
    expect(formatLine(known)).toBe("42 12345 2026-01-01T01:02:03.004Z WARN wifi: connected to home");
    expect(parseLine("42 12345 2026-01-01T01:02:03.004Z WARN wifi: connected to home")).toEqual(known);
    const cut = record({ level: "error", truncated: true, target: "storage", message: "x" });
    expect(formatLine(cut)).toBe("42 12345 - ERROR* storage: x");
    expect(parseLine("42 12345 - ERROR* storage: x")).toEqual(cut);
  });

  it("has every level of the device", () => {
    for (const level of LEVELS) expect(parseLine(`1 2 - ${level.toUpperCase()} t: m`)?.level).toBe(level);
    expect(LEVELS.map(levelRank)).toEqual([0, 1, 2, 3]);
  });

  it("carries dates of the Gregorian calendar", () => {
    for (const [secs, text] of [
      [0, "1970-01-01T00:00:00.000Z"],
      [951_782_400, "2000-02-29T00:00:00.000Z"],
      [1_709_164_800, "2024-02-29T00:00:00.000Z"],
      [1_709_251_199, "2024-02-29T23:59:59.000Z"],
      [4_102_444_800, "2100-01-01T00:00:00.000Z"],
      [253_402_300_799, "9999-12-31T23:59:59.000Z"],
    ] as const) {
      const line = formatLine(record({ wallTime: new Date(secs * 1000) }));
      expect(line).toContain(` ${text} `);
      expect(parseLine(line)?.wallTime?.getTime()).toBe(secs * 1000);
    }
    expect(formatLine(record({ wallTime: new Date(253_402_300_800_000) }))).toContain(" - WARN ");
    expect(parseLine("1 2 2026-+1-+2T+3:+4:+5.+06Z WARN t: m")?.wallTime?.toISOString()).toBe("2026-01-02T03:04:05.006Z");
  });

  it("reads back as written", () => {
    const messages = [
      "plain",
      "",
      "with  spaces and: colons",
      "back\\slash",
      "two\nlines\r\nand\ttabs",
      "bell\x07 and \x1b[31mred",
      "ünïcödé — 日本語",
      "trailing space ",
      "literal \\x41 and c1 \x85",
    ];
    for (const target of ["wifi", "a::b", "has space", "", "tab\there", "ünï"]) {
      for (const message of messages) {
        for (const wallTime of [null, new Date(1_800_000_123_456)]) {
          const original = record({ target, message, wallTime });
          const line = formatLine(original);
          expect(line).not.toMatch(/[\r\n]/);
          expect(parseLine(line)).toEqual(original);
        }
      }
    }
  });

  it("escapes what would break it", () => {
    expect(formatLine(record({ target: "a b", message: "\\ \n\r\t\x01\x7f" }))).toBe(
      "42 12345 - WARN a\\x20b: \\\\ \\n\\r\\t\\x01\\x7f",
    );
    expect(parseLine("1 2 - WARN t: \\x1B\\x1b")?.message).toBe("\x1b\x1b");
  });

  it("may have no message", () => {
    expect(parseLine("1 2 - WARN t:")?.message).toBe("");
    expect(parseLine("1 2 - WARN t: ")?.message).toBe("");
  });

  it("holds the full range of the numbers and no more", () => {
    const max = record({ sequence: 2n ** 64n - 1n, monotonicMs: 2n ** 64n - 1n });
    expect(parseLine(formatLine(max))).toEqual(max);
    expect(parseLine(`${2n ** 64n} 1 - WARN t: m`)).toBeNull();
    expect(parseLine(`1 ${2n ** 64n} - WARN t: m`)).toBeNull();
  });

  it("holds at most the bytes the device keeps", () => {
    expect(parseLine(`1 2 - WARN* t: ${"é".repeat(60)}`)?.message).toBe("é".repeat(60));
    expect(parseLine(`1 2 - WARN* t: ${"é".repeat(61)}`)).toBeNull();
    expect(parseLine(`1 2 - WARN ${"\\x02".repeat(24)}: m`)?.target).toBe("\x02".repeat(24));
    expect(parseLine(`1 2 - WARN ${"t".repeat(25)}: m`)).toBeNull();
  });

  it.each([
    "",
    "hello",
    "x 1 - WARN t: m",
    "1 x - WARN t: m",
    "-1 2 - WARN t: m",
    "1 2 - LOUD t: m",
    "1 2 - warn t: m",
    "1 2 - WARN** t: m",
    "1 2 - WARN t m",
    "1 2 - WARN",
    " 1 2 - WARN t: m",
    "1  2 - WARN t: m",
    "1 2 2026-13-01T00:00:00.000Z WARN t: m",
    "1 2 2026-00-01T00:00:00.000Z WARN t: m",
    "1 2 2026-01-32T00:00:00.000Z WARN t: m",
    "1 2 2026-02-29T00:00:00.000Z WARN t: m",
    "1 2 2024-04-31T00:00:00.000Z WARN t: m",
    "1 2 2026-01-01T24:00:00.000Z WARN t: m",
    "1 2 2026-01-01T00:60:00.000Z WARN t: m",
    "1 2 2026-01-01T00:00:60.000Z WARN t: m",
    "1 2 1969-12-31T23:59:59.999Z WARN t: m",
    "1 2 2026-01-01T00:00:00Z WARN t: m",
    "1 2 2026-01-01 00:00:00.000Z WARN t: m",
    "1 2 - WARN t: bad\\q",
    "1 2 - WARN t: bad\\x4",
    "1 2 - WARN t: trailing\\",
    "1 2 - WARN bad\\q: m",
    "1 2 - OFF t: m",
    "1 2 - TRACE t: m",
  ])("is not %j", (line) => {
    expect(parseLine(line)).toBeNull();
  });
});
