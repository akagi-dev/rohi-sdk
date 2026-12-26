import { batch, signal, type ReadonlySignal } from "@preact/signals";
import { SerialDisplay } from "./display";
import type { PortLease, SerialPorts } from "./ports";

export type SerialState = "closed" | "opening" | "open" | "closing";
export const BAUD_RATES = [9600, 19200, 38400, 57600, 74880, 115200, 230400, 460800, 921600] as const;
export const DEFAULT_BAUD = 115200;

const DEFAULT_MAX_BYTES = 4 << 20;
const RESET_MS = 100;
const SUPERSEDED = "Closed before the port was open";

/** An `open` that did not fail: `close`, a newer `open` or a hand-over to the installer came before the port was open. */
export class SupersededError extends Error {
  override readonly name = "SupersededError";
}
// Web Serial errors that end the stream but not the port, which then offers a new stream. A wrong baud rate causes them.
const LINE_ERRORS = new Set(["BreakError", "BufferOverrunError", "FramingError", "ParityError"]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown): string => (error instanceof Error && error.message) || String(error);

/** The newest `capacity` bytes of a stream. */
class ByteRing {
  private readonly buffer: Uint8Array;
  private start = 0;
  size = 0;

  constructor(capacity: number) {
    this.buffer = new Uint8Array(capacity);
  }

  push(bytes: Uint8Array): void {
    const capacity = this.buffer.length;
    const kept = bytes.subarray(Math.max(0, bytes.length - capacity));
    const end = (this.start + this.size) % capacity;
    const head = kept.subarray(0, capacity - end);
    this.buffer.set(head, end);
    this.buffer.set(kept.subarray(head.length), 0);
    const excess = Math.max(0, this.size + kept.length - capacity);
    this.start = (this.start + excess) % capacity;
    this.size += kept.length - excess;
  }

  clear(): void {
    this.start = 0;
    this.size = 0;
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(this.size);
    const head = this.buffer.subarray(this.start, this.start + this.size);
    out.set(head);
    out.set(this.buffer.subarray(0, this.size - head.length), head.length);
    return out;
  }
}

/** One use of a port, from `open` until the port is closed and the lease released. */
interface Session {
  readonly port: SerialPort;
  lease?: PortLease;
  /** The port itself was opened, so it has to be closed. */
  opened: boolean;
  /** Set once the stream is readable. */
  stream?: ReadableStream<Uint8Array>;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  /** Set by `close`, with the notice to show. */
  stop?: { notice: string };
  /** The reset pulse in progress. */
  pulse?: Promise<void>;
  readonly ended: Promise<void>;
  readonly finish: () => void;
}

/**
 * The raw log of a serial port. Read-only: it never touches `port.writable`; its only effect on the device is the RTS
 * pulse of `reset`. The buffers outlive the connection and are emptied only by `clear`.
 *
 * It always keeps receiving: pause and auto-scroll belong to the view, which decides when to re-read the buffers.
 */
export class SerialLogSource {
  private readonly _state = signal<SerialState>("closed");
  private readonly _baudRate = signal<number>(DEFAULT_BAUD);
  private readonly _notice = signal("");
  private readonly _revision = signal(0);
  private readonly _received = signal(0);
  private readonly _dropped = signal(0);
  private readonly _linesDropped = signal(0);
  private readonly ring: ByteRing;
  private readonly display: SerialDisplay;
  private session: Session | undefined;
  /** Counts `open` and `close` calls: an `open` waiting for the previous connection gives way to a later call. */
  private request = 0;

  readonly state: ReadonlySignal<SerialState> = this._state;
  /** The rate of the current or last connection. */
  readonly baudRate: ReadonlySignal<number> = this._baudRate;
  /** Why the stream ended or could not be opened; empty when the user closed it. */
  readonly notice: ReadonlySignal<string> = this._notice;
  /** Bumped on every change of the buffers, so a view can re-read them (throttled by the view). */
  readonly revision: ReadonlySignal<number> = this._revision;
  /** Total bytes received since the last clear. */
  readonly received: ReadonlySignal<number> = this._received;
  /** How many of the received bytes are no longer retained. */
  readonly dropped: ReadonlySignal<number> = this._dropped;
  /**
   * Display lines that are no longer retained. The text view keeps fewer lines than the raw buffer keeps bytes, so
   * `lines()` can be missing its start while `raw()` is still complete.
   */
  readonly linesDropped: ReadonlySignal<number> = this._linesDropped;

  constructor(
    private readonly ports: SerialPorts,
    options: { maxBytes?: number; maxLines?: number } = {},
  ) {
    this.ring = new ByteRing(options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.display = new SerialDisplay(options.maxLines);
  }

  /**
   * Opens `port` and starts receiving. A connection that is open or being opened is closed first, so this also switches
   * the port or the baud rate. Rejects with `PortBusyError` while the installer holds the serial side, and with an error
   * if `close` or another `open` is called before the port is open: the last call wins.
   */
  async open(port: SerialPort, baudRate: number = DEFAULT_BAUD): Promise<void> {
    const request = ++this.request;
    if (this.session) {
      await this.stop("");
      if (request !== this.request) throw new SupersededError(SUPERSEDED);
    }
    let finish = () => {};
    const ended = new Promise<void>((resolve) => (finish = resolve));
    const session: Session = { port, opened: false, ended, finish };
    this.session = session;
    batch(() => {
      this._state.value = "opening";
      this._baudRate.value = baudRate;
      this._notice.value = "";
    });
    try {
      await this.connect(session, baudRate);
    } catch (error) {
      await this.finish(session, session.stop?.notice ?? errorText(error));
      throw error;
    }
    void this.receive(session);
  }

  /**
   * Closes the connection, also one that is still being opened, and resolves when the port is closed and the lease
   * released. If it is already ending, the first reason is kept.
   */
  close(notice = ""): Promise<void> {
    this.request++;
    return this.stop(notice);
  }

  private async stop(notice: string): Promise<void> {
    const session = this.session;
    if (!session) return;
    if (!session.stop) {
      session.stop = { notice };
      this._state.value = "closing";
      await session.reader?.cancel().catch(() => undefined);
    }
    await session.ended;
  }

  /**
   * Restarts the device by pulsing EN through RTS, with the boot strap (DTR) released, so the app boots. The port is not
   * closed in the middle of a pulse; a call during a pulse joins it.
   */
  async reset(): Promise<void> {
    const session = this.session;
    if (!session || this._state.peek() !== "open") throw new Error("The serial port is not open");
    session.pulse ??= this.pulse(session.port).finally(() => (session.pulse = undefined));
    await session.pulse;
  }

  /** Empties both buffers and the counters. */
  clear(): void {
    this.ring.clear();
    this.display.clear();
    batch(() => {
      this._received.value = 0;
      this._dropped.value = 0;
      this.changed();
    });
  }

  /** The retained bytes exactly as received, oldest first. */
  raw(): Uint8Array {
    return this.ring.bytes();
  }

  /** The display lines, oldest first; the last one is the line being received. */
  lines(): readonly string[] {
    return this.display.lines();
  }

  /** A marker line in the display only (never in `raw()`), for example "-- Console open at 115200 baud --". */
  note(message: string): void {
    this.display.note(message);
    this.changed();
  }

  private async connect(session: Session, baudRate: number): Promise<void> {
    const { port } = session;
    const checkStop = () => {
      if (session.stop) throw new SupersededError(session.stop.notice || SUPERSEDED);
    };
    session.lease = await this.ports.acquire("monitor", () => this.close("Released for the installer"));
    checkStop();
    await port.open({ baudRate });
    session.opened = true;
    checkStop();
    // Opening a port asserts DTR and RTS, which can hold the chip in reset or select the download mode.
    await port.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => undefined);
    checkStop();
    if (!port.readable) throw new Error("The port is not readable");
    session.stream = port.readable;
    session.reader = session.stream.getReader();
    batch(() => {
      this._state.value = "open";
      this.note(`-- Console open at ${baudRate} baud --`);
    });
  }

  private async receive(session: Session): Promise<void> {
    while (session.reader) {
      const failure = await this.drain(session.reader);
      session.reader.releaseLock();
      session.reader = undefined;
      const name = failure instanceof Error || failure instanceof DOMException ? failure.name : "";
      if (session.stop || !LINE_ERRORS.has(name)) break;
      const next = session.port.readable;
      if (!next || next === session.stream) break;
      session.stream = next;
      session.reader = next.getReader();
      this.display.end();
      this.note(`-- Receive error: ${name} --`);
    }
    await this.finish(session, session.stop?.notice ?? "Device disconnected");
  }

  /** Reads until the stream ends; returns the error that ended it, if any. */
  private async drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<unknown> {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return undefined;
        this.append(value);
      }
    } catch (error) {
      return error;
    }
  }

  private append(bytes: Uint8Array): void {
    this.ring.push(bytes);
    this.display.push(bytes);
    batch(() => {
      this._received.value = this._received.peek() + bytes.length;
      this._dropped.value = this._received.peek() - this.ring.size;
      this.changed();
    });
  }

  private async finish(session: Session, notice: string): Promise<void> {
    if (session.opened) {
      this._state.value = "closing";
      await session.pulse?.catch(() => undefined);
      // It fails when the device is gone, and then there is nothing left to close.
      await session.port.close().catch(() => undefined);
    }
    session.lease?.release();
    this.session = undefined;
    // First, so that a failing subscriber of the signals cannot leave a hand-over waiting.
    session.finish();
    batch(() => {
      this._state.value = "closed";
      this._notice.value = notice;
      if (session.stream) {
        this.display.end();
        this.note(`-- ${notice || "Console closed"} --`);
      }
    });
  }

  private async pulse(port: SerialPort): Promise<void> {
    await port.setSignals({ dataTerminalReady: false, requestToSend: true });
    await sleep(RESET_MS);
    await port.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => undefined);
  }

  private changed(): void {
    this._linesDropped.value = this.display.trimmed;
    this._revision.value = this._revision.peek() + 1;
  }
}
