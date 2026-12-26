/**
 * Request/response framing over BLE chunks: a port of `crates/control-ble/src/frame.rs`, which both the firmware and
 * the `rohi` tool use.
 *
 * ```text
 * | version u8 | msg id u8 | index u8 | count u8 | total len u16 LE | payload chunk ...
 * ```
 *
 * `msg id` is chosen by the requester and echoed on every response frame; `index` runs from 0 to `count - 1` and
 * frames arrive strictly in order; `count` and `total len` are repeated in every frame and must not change.
 */

export const FRAME_VERSION = 1;
export const HEADER_LEN = 6;
/** Most fragments a message may have (the `count` field is a byte). */
export const MAX_FRAGMENTS = 255;
/** Chunk size that fits the default ATT MTU of 23 bytes. Web Bluetooth does not report the negotiated MTU. */
export const DEFAULT_WRITE_PAYLOAD = 20;

export type FrameErrorKind =
  | "truncated"
  | "version"
  | "invalid-index"
  | "too-large"
  | "out-of-order"
  | "inconsistent"
  | "length-mismatch"
  | "payload-too-small";

const TEXT: Record<FrameErrorKind, string> = {
  truncated: "truncated frame",
  version: "unsupported frame version",
  "invalid-index": "invalid fragment index",
  "too-large": "message too large",
  "out-of-order": "fragment out of order",
  inconsistent: "inconsistent fragment header",
  "length-mismatch": "fragments do not match the message length",
  "payload-too-small": "BLE payload too small for a frame",
};

export class FrameError extends Error {
  constructor(readonly kind: FrameErrorKind) {
    super(TEXT[kind]);
    this.name = "FrameError";
  }
}

/** Splits `message` into frames of at most `maxPayload` bytes each, header included. */
export function fragment(id: number, message: Uint8Array, maxPayload: number): Uint8Array[] {
  const chunk = maxPayload - HEADER_LEN;
  if (chunk <= 0) throw new FrameError("payload-too-small");
  if (message.length === 0 || message.length > 0xffff) throw new FrameError("too-large");
  const count = Math.ceil(message.length / chunk);
  if (count > MAX_FRAGMENTS) throw new FrameError("too-large");
  const frames: Uint8Array[] = [];
  for (let index = 0; index < count; index++) {
    const payload = message.subarray(index * chunk, Math.min((index + 1) * chunk, message.length));
    const frame = new Uint8Array(HEADER_LEN + payload.length);
    frame.set([FRAME_VERSION, id & 0xff, index, count, message.length & 0xff, message.length >> 8]);
    frame.set(payload, HEADER_LEN);
    frames.push(frame);
  }
  return frames;
}

export interface Message {
  /** Message id of the requester. */
  id: number;
  /** Exact bytes the sender fragmented. */
  bytes: Uint8Array;
}

type State = "idle" | "receiving" | "discarding";

const isContinuation = (frame: Uint8Array): boolean =>
  frame.length >= HEADER_LEN && frame[0] === FRAME_VERSION && frame[2] !== 0;

/** Reassembles frames into one message of at most `capacity` bytes. */
export class Reassembler {
  private readonly buf: Uint8Array;
  private state: State = "idle";
  private messageId = 0;
  private count = 0;
  private total = 0;
  private next = 0;
  private filled = 0;

  constructor(readonly capacity: number) {
    this.buf = new Uint8Array(capacity);
  }

  /** Drops any partial message. Call on every disconnect. */
  reset(): void {
    this.state = "idle";
    this.next = 0;
    this.filled = 0;
    this.count = 0;
    this.total = 0;
  }

  get receiving(): boolean {
    return this.state === "receiving";
  }

  /**
   * Feeds one frame; returns the message when this frame completed it.
   *
   * The first rejected frame throws a `FrameError`; the partial message is dropped and the continuation frames of
   * that message that follow return `null`, so one failure is reported once.
   */
  push(frame: Uint8Array): Message | null {
    try {
      if (!this.accept(frame)) return null;
      this.state = "idle";
      return { id: this.messageId, bytes: this.buf.slice(0, this.filled) };
    } catch (error) {
      const silent = this.state === "discarding" && isContinuation(frame);
      this.state = "discarding";
      this.next = 0;
      this.filled = 0;
      if (silent) return null;
      throw error;
    }
  }

  /** True when the message is complete. */
  private accept(frame: Uint8Array): boolean {
    if (frame.length < HEADER_LEN) throw new FrameError("truncated");
    if (frame[0] !== FRAME_VERSION) throw new FrameError("version");
    const id = frame[1]!;
    const index = frame[2]!;
    const count = frame[3]!;
    const total = frame[4]! | (frame[5]! << 8);
    const payload = frame.subarray(HEADER_LEN);

    if (count === 0 || index >= count) throw new FrameError("invalid-index");
    if (payload.length === 0) throw new FrameError("truncated");

    if (index === 0) {
      // A new message always wins over a partial or discarded one.
      this.state = "receiving";
      this.messageId = id;
      this.count = count;
      this.total = total;
      this.next = 0;
      this.filled = 0;
      if (total > this.capacity) throw new FrameError("too-large");
      if (total === 0) throw new FrameError("length-mismatch");
    } else {
      if (this.state !== "receiving") throw new FrameError("out-of-order");
      if (count !== this.count || total !== this.total || id !== this.messageId) throw new FrameError("inconsistent");
      if (index !== this.next) throw new FrameError("out-of-order");
    }

    const end = this.filled + payload.length;
    if (end > this.total) throw new FrameError("length-mismatch");
    this.buf.set(payload, this.filled);
    this.filled = end;
    this.next = index + 1;

    if (this.next === this.count) {
      if (this.filled !== this.total) throw new FrameError("length-mismatch");
      return true;
    }
    return false;
  }
}
