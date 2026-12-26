import { describe, expect, it } from "vitest";
import { SerialDisplay } from "./display";
import { exportName } from "./export";

const utf8 = (text: string) => new TextEncoder().encode(text);

function show(...chunks: (string | number[])[]): readonly string[] {
  const d = new SerialDisplay();
  for (const c of chunks) d.push(typeof c === "string" ? utf8(c) : Uint8Array.from(c));
  return d.lines();
}

describe("SerialDisplay", () => {
  it("ends lines on LF, CRLF and a lone CR, also when CRLF is split", () => {
    expect(show("a\nb\r\nc\rd")).toEqual(["a", "b", "c", "d"]);
    expect(show("a\r", "\nb")).toEqual(["a", "b"]);
    expect(show("a\r\r\n\nb")).toEqual(["a", "", "", "b"]);
    expect(show("a\n")).toEqual(["a", ""]);
  });

  it("decodes UTF-8 cut at any byte", () => {
    const text = "é€😀\u{10ffff}ж";
    const bytes = utf8(text);
    for (let i = 0; i <= bytes.length; i++) {
      expect(show([...bytes.subarray(0, i)], [...bytes.subarray(i)])).toEqual([text]);
    }
    expect(show(...[...bytes].map((b) => [b]))).toEqual([text]);
  });

  it("agrees with a strict TextDecoder on every 1 to 3 byte prefix class", () => {
    const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const edges = [0x41, 0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf, 0xc0, 0xc1, 0xc2, 0xdf, 0xe0, 0xed, 0xef, 0xf0, 0xf4, 0xf5, 0xff];
    for (const a of edges) for (const b of edges) for (const c of edges) for (const d of [0x41, 0x80, 0xbf]) {
      const bytes = [a, b, c, d];
      let valid = true;
      try {
        strict.decode(Uint8Array.from(bytes));
      } catch {
        valid = false;
      }
      const line = show(bytes)[0] ?? "";
      expect(/\\x(?!7f)/.test(line), bytes.join()).toBe(!valid);
    }
  });

  it("shows every invalid byte and goes on with the next one", () => {
    expect(show([0x41, 0x80, 0xff, 0x42])).toEqual(["A\\x80\\xffB"]);
    expect(show([0xe2, 0x82, 0x41])).toEqual(["\\xe2\\x82A"]);
    expect(show([0xe2, 0xc3, 0xa9])).toEqual(["\\xe2é"]);
    expect(show([0xc0, 0xaf, 0xed, 0xa0, 0x80])).toEqual(["\\xc0\\xaf\\xed\\xa0\\x80"]);
    expect(show([0x41, 0xf0, 0x9f])).toEqual(["A\\xf0\\x9f"]);
  });

  it("keeps tabs and shows other control characters", () => {
    expect(show([0x00, 0x09, 0x07, 0x7f])).toEqual(["\\x00\t\\x07\\x7f"]);
  });

  it("removes ANSI CSI sequences cut at any byte", () => {
    const text = "\x1b[0;32mI (12) up\x1b[0m!";
    for (let i = 0; i <= text.length; i++) expect(show(text.slice(0, i), text.slice(i))).toEqual(["I (12) up!"]);
    expect(show("cut\x1b[0;3")).toEqual(["cut"]);
  });

  it("shows an escape that is not a complete CSI sequence", () => {
    expect(show("\x1bM")).toEqual(["\\x1bM"]);
    expect(show("\x1b[1\nx")).toEqual(["\\x1b[1", "x"]);
    expect(show(`\x1b[${"1".repeat(100)}`)).toEqual([`\\x1b[${"1".repeat(100)}`]);
  });

  it("shows unfinished sequences when the stream ends, and starts the next one afresh", () => {
    const d = new SerialDisplay();
    d.push(Uint8Array.from([0xe2, 0x82]));
    d.end();
    d.push(Uint8Array.from([0xac]));
    d.push(utf8("\x1b[3"));
    d.end();
    d.push(utf8("m\r"));
    d.end();
    d.push(utf8("\nx"));
    expect(d.lines()).toEqual(["\\xe2\\x82\\xac\\x1b[3m", "", "x"]);
  });

  it("puts a note on its own line without breaking a split character", () => {
    const d = new SerialDisplay();
    d.push(utf8("par"));
    d.push(Uint8Array.from([0xc3]));
    d.note("-- note --");
    d.push(Uint8Array.from([0xa9, 0x21]));
    expect(d.lines()).toEqual(["par", "-- note --", "é!"]);
  });

  it("wraps long lines without losing or splitting anything", () => {
    const exact = show(`${"x".repeat(1024)}\ny`);
    expect(exact.map((l) => l.length)).toEqual([1024, 1]);
    const long = show(`${"x".repeat(1023)}😀${"y".repeat(2000)}`);
    expect(long.map((l) => l.length)).toEqual([1023, 1024, 978]);
    expect(long.join("")).toBe(`${"x".repeat(1023)}😀${"y".repeat(2000)}`);
    expect(show("x".repeat(1022), [0xff])).toEqual(["x".repeat(1022), "\\xff"]);
  });

  it("keeps the newest lines", () => {
    const d = new SerialDisplay(10);
    for (let i = 0; i < 100; i++) d.push(utf8(`line ${i}\n`));
    expect(d.lines()).toHaveLength(10);
    expect(d.lines()[0]).toBe("line 91");
    for (let i = 0; i < 20; i++) d.note(`note ${i}`);
    expect(d.lines()).toHaveLength(10);
    d.clear();
    expect(d.lines()).toEqual([""]);
  });
});

describe("exportName", () => {
  it("is the UTC time", () => {
    const now = new Date("2026-03-04T05:06:07.890Z");
    expect(exportName(now, "log")).toBe("rohi-serial-20260304-050607.log");
    expect(exportName(now, "bin")).toBe("rohi-serial-20260304-050607.bin");
  });
});
