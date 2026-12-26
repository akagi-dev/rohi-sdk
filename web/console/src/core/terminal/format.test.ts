import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { FeedPageSchema } from "../../gen/rohi/control/v2/control_pb";
import { toHex } from "../control/values";
import { document, duration, escapeText, feedView, fromSs58, table, toSs58 } from "./format";

const KEY = "d43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d";
const ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));

describe("text", () => {
  it("aligns the columns of a table without trailing spaces", () => {
    expect(table(["NAME", "B"], [["long name", "1"], ["x", ""]])).toBe("NAME       B\nlong name  1\nx");
  });

  it("shows the two largest units of a duration", () => {
    expect(duration(42_000)).toBe("42s");
    expect(duration(3_723_000n)).toBe("1h 2m");
    expect(duration(90_000_000)).toBe("1d 1h");
  });
});

describe("document", () => {
  it("carries the schema version and fits one line when following", () => {
    expect(JSON.parse(document({ a: 1 }, false))).toEqual({ schema_version: 1, a: 1 });
    expect(document({ a: [1, 2] }, true)).not.toContain("\n");
  });

  it("writes a 64-bit number as a number while that is exact, then as text", () => {
    const page = create(FeedPageSchema, { session: 1, cursor: 9_007_199_254_740_991n, newestSequence: 18_446_744_073_709_551_615n });
    expect(feedView(page).body).toMatchObject({ cursor: 9_007_199_254_740_991, newest_sequence: "18446744073709551615" });
  });
});

describe("text of the device", () => {
  it("is one line without characters that act on the terminal or on the direction", () => {
    expect(escapeText("a\nb\rc\td")).toBe("a\\nb\\rc\\td");
    expect(escapeText("\0\x1b[2J\x7f\x85\x9b")).toBe("\\x00\\x1b[2J\\x7f\\x85\\x9b");
    expect(escapeText("\u2028\u202a\u202e\u2066\u2069")).toBe("\\u{2028}\\u{202a}\\u{202e}\\u{2066}\\u{2069}");
    expect(escapeText("Café ☕ 網絡 °C µg/m³")).toBe("Café ☕ 網絡 °C µg/m³");
  });

  it("keeps a table aligned and a document valid", () => {
    expect(table(["A", "B"], [["x\ny", "1"]])).toBe("A     B\nx\\ny  1");
    const text = document({ a: "x\n\u202e\x9b" });
    expect(text).toContain('"a": "x\\n\\u202e\\u009b"');
    expect(JSON.parse(text).a).toBe("x\n\u202e\x9b");
  });

  it("keeps the lines of a feed, indented", () => {
    const page = create(FeedPageSchema, { data: new TextEncoder().encode("one\r\nrohi $ info\n") });
    expect(feedView(page).text.split("\n").slice(1)).toEqual(["  one\\r", "  rohi $ info"]);
  });
});

describe("SS58", () => {
  it("encodes and decodes an address of any format", () => {
    expect(toSs58(bytes(KEY), 42)).toBe(ALICE);
    expect(toHex(fromSs58(ALICE)!)).toBe(KEY);
    expect(toHex(fromSs58(toSs58(bytes(KEY)))!)).toBe(KEY);
  });

  it.each(["", "5Grwva", `${ALICE.slice(0, -1)}Z`, ALICE.replace("G", "0"), `${ALICE}1`, "1".repeat(50)])("refuses %j", (text) => {
    expect(fromSs58(text)).toBeNull();
  });
});
