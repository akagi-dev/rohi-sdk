import { describe, expect, it } from "vitest";
import { DEFAULT_WRITE_PAYLOAD, fragment, FrameError, HEADER_LEN, MAX_FRAGMENTS, Reassembler, type Message } from "./ble-frame";

// The cases and the byte pattern of `crates/control-ble/src/tests.rs`.
const MAX_BLE_PAYLOAD = 244;
const MAX_REQUEST_LEN = 768;
const MAX_RESPONSE_LEN = 2048;

const pattern = (len: number): Uint8Array => Uint8Array.from({ length: len }, (_, i) => (i * 7 + 3) & 0xff);

function reassemble(capacity: number, frames: Uint8Array[]): Message | null {
  const reassembler = new Reassembler(capacity);
  let result: Message | null = null;
  for (const frame of frames) result = reassembler.push(frame) ?? result;
  return result;
}

const kind = (work: () => unknown): string | undefined => {
  try {
    work();
  } catch (error) {
    return error instanceof FrameError ? error.kind : String(error);
  }
  return undefined;
};

describe("BLE framing", () => {
  it("writes the header of the frame format", () => {
    const frames = fragment(9, pattern(300), DEFAULT_WRITE_PAYLOAD);
    expect(frames).toHaveLength(Math.ceil(300 / 14));
    // version, msg id, index, count, total length little-endian (300 = 0x012c), then 14 bytes of the message.
    expect([...frames[0]!]).toEqual([1, 9, 0, 22, 0x2c, 0x01, ...pattern(14)]);
    expect([...frames[21]!.subarray(0, HEADER_LEN)]).toEqual([1, 9, 21, 22, 0x2c, 0x01]);
    expect(frames[21]!.length).toBe(HEADER_LEN + 300 - 21 * 14);
    expect(frames.every((f) => f.length <= DEFAULT_WRITE_PAYLOAD)).toBe(true);
  });

  it("carries a single fragment", () => {
    const frames = fragment(5, pattern(10), 20);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.length).toBe(HEADER_LEN + 10);
    expect(reassemble(64, frames)).toEqual({ id: 5, bytes: pattern(10) });
  });

  it("carries multiple fragments", () => {
    const frames = fragment(9, pattern(100), 20);
    expect(frames).toHaveLength(Math.ceil(100 / (20 - HEADER_LEN)));
    expect(frames.every((f) => f[1] === 9)).toBe(true);
    expect(reassemble(128, frames)).toEqual({ id: 9, bytes: pattern(100) });
  });

  it("round-trips every length and payload size", () => {
    for (const maxPayload of [HEADER_LEN + 1, 20, 23, 100, MAX_BLE_PAYLOAD]) {
      for (const len of [1, 2, 13, 14, 15, 28, 255, 256]) {
        if (Math.ceil(len / (maxPayload - HEADER_LEN)) > MAX_FRAGMENTS) continue;
        expect(reassemble(MAX_REQUEST_LEN, fragment(1, pattern(len), maxPayload)), `payload ${maxPayload}, length ${len}`).toEqual({
          id: 1,
          bytes: pattern(len),
        });
      }
    }
  });

  it("accepts a message of the capacity and rejects one byte more", () => {
    expect(reassemble(MAX_REQUEST_LEN, fragment(1, pattern(MAX_REQUEST_LEN), MAX_BLE_PAYLOAD))?.bytes).toEqual(pattern(MAX_REQUEST_LEN));
    expect(kind(() => reassemble(MAX_REQUEST_LEN, fragment(1, pattern(MAX_REQUEST_LEN + 1), MAX_BLE_PAYLOAD)))).toBe("too-large");
  });

  it("rejects truncated frames", () => {
    const reassembler = new Reassembler(64);
    expect(kind(() => reassembler.push(new Uint8Array()))).toBe("truncated");
    expect(kind(() => reassembler.push(Uint8Array.of(1, 0, 0, 1, 1)))).toBe("truncated");
    // A header without payload.
    expect(kind(() => reassembler.push(Uint8Array.of(1, 0, 0, 1, 1, 0)))).toBe("truncated");
  });

  it("reports a shorter last fragment than announced as a length mismatch", () => {
    const frames = fragment(1, pattern(30), 20);
    frames[frames.length - 1] = frames[frames.length - 1]!.slice(0, -1);
    expect(kind(() => reassemble(64, frames))).toBe("length-mismatch");
  });

  it("rejects an unknown version", () => {
    const frame = fragment(1, pattern(4), 20)[0]!;
    frame[0] = 2;
    expect(kind(() => new Reassembler(64).push(frame))).toBe("version");
  });

  it("rejects an invalid fragment index", () => {
    expect(kind(() => new Reassembler(64).push(Uint8Array.of(1, 0, 0, 0, 1, 0, 9)))).toBe("invalid-index");
    expect(kind(() => new Reassembler(64).push(Uint8Array.of(1, 0, 2, 2, 1, 0, 9)))).toBe("invalid-index");
  });

  it("rejects a duplicate fragment once and skips the rest of that message", () => {
    const frames = fragment(3, pattern(60), 20);
    expect(frames.length).toBeGreaterThanOrEqual(4);
    const reassembler = new Reassembler(64);
    expect(reassembler.push(frames[0]!)).toBeNull();
    expect(reassembler.push(frames[1]!)).toBeNull();
    expect(kind(() => reassembler.push(frames[1]!))).toBe("out-of-order");
    for (const frame of frames.slice(2)) expect(reassembler.push(frame)).toBeNull();
    expect(reassembler.push(fragment(4, pattern(5), 20)[0]!)).toEqual({ id: 4, bytes: pattern(5) });
  });

  it("rejects a missing fragment", () => {
    const frames = fragment(1, pattern(60), 20);
    const reassembler = new Reassembler(64);
    expect(reassembler.push(frames[0]!)).toBeNull();
    expect(kind(() => reassembler.push(frames[2]!))).toBe("out-of-order");
  });

  it("rejects a header that changes in the middle of a message", () => {
    for (const [offset, name] of [[3, "count"], [4, "total"], [1, "id"]] as const) {
      const frames = fragment(1, pattern(60), 20);
      const reassembler = new Reassembler(64);
      expect(reassembler.push(frames[0]!)).toBeNull();
      const changed = frames[1]!.slice();
      changed[offset] = changed[offset]! + 1;
      expect(kind(() => reassembler.push(changed)), name).toBe("inconsistent");
    }
  });

  it("rejects a continuation without a first fragment", () => {
    expect(kind(() => new Reassembler(64).push(fragment(1, pattern(60), 20)[1]!))).toBe("out-of-order");
  });

  it("lets a new first fragment replace a partial message", () => {
    const reassembler = new Reassembler(64);
    expect(reassembler.push(fragment(1, pattern(60), 20)[0]!)).toBeNull();
    expect(reassembler.receiving).toBe(true);
    expect(reassembler.push(fragment(2, pattern(8), 20)[0]!)).toEqual({ id: 2, bytes: pattern(8) });
  });

  it("drops the partial message on reset", () => {
    const frames = fragment(1, pattern(60), 20);
    const reassembler = new Reassembler(64);
    expect(reassembler.push(frames[0]!)).toBeNull();
    reassembler.reset();
    expect(reassembler.receiving).toBe(false);
    expect(kind(() => reassembler.push(frames[1]!))).toBe("out-of-order");
  });

  it("enforces the limits of the fragmenter", () => {
    expect(kind(() => fragment(0, Uint8Array.of(1), HEADER_LEN))).toBe("payload-too-small");
    expect(kind(() => fragment(0, new Uint8Array(), 20))).toBe("too-large");
    // 256 fragments of one byte each do not fit the count field.
    expect(kind(() => fragment(0, pattern(256), HEADER_LEN + 1))).toBe("too-large");
    expect(fragment(0, pattern(255), HEADER_LEN + 1)).toHaveLength(255);
  });

  it("fits the largest response and the largest request into the default payload", () => {
    expect(fragment(0, pattern(MAX_RESPONSE_LEN), DEFAULT_WRITE_PAYLOAD).length).toBeLessThanOrEqual(MAX_FRAGMENTS);
    expect(fragment(0, pattern(MAX_REQUEST_LEN), DEFAULT_WRITE_PAYLOAD)).toHaveLength(55);
  });

  it("returns a copy, so a later message does not change an earlier one", () => {
    const reassembler = new Reassembler(64);
    const first = reassembler.push(fragment(1, pattern(8), 20)[0]!)!;
    reassembler.push(fragment(2, Uint8Array.of(9, 9, 9, 9, 9, 9, 9, 9), 20)[0]!);
    expect(first.bytes).toEqual(pattern(8));
  });
});
