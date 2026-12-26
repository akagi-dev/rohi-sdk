import { effect } from "@preact/signals";
import { describe, expect, it } from "vitest";
import { PortBusyError, SerialPorts } from "./ports";
import { SerialLogSource } from "./source";

interface FakeOptions {
  openError?: Error;
  unreadable?: boolean;
  /** Runs inside `port.open`, before it resolves. */
  onOpen?: () => void | Promise<void>;
}

function fakePort(options: FakeOptions = {}) {
  const calls: string[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let writableTouched = false;
  const newStream = () => new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  const port = {
    readable: null as ReadableStream<Uint8Array> | null,
    get writable(): never {
      writableTouched = true;
      throw new Error("the monitor must not write");
    },
    async open(o: { baudRate: number }) {
      calls.push(`open ${o.baudRate}`);
      await options.onOpen?.();
      if (options.openError) throw options.openError;
      if (!options.unreadable) this.readable = newStream();
    },
    async setSignals(s: { dataTerminalReady?: boolean; requestToSend?: boolean }) {
      calls.push(`dtr=${s.dataTerminalReady} rts=${s.requestToSend}`);
    },
    async close() {
      if (this.readable?.locked) throw new Error("the stream is locked");
      await settle();
      this.readable = null;
      calls.push("close");
    },
  };
  return {
    port: port as unknown as SerialPort,
    calls,
    push: async (bytes: ArrayLike<number> | string) => {
      controller?.enqueue(typeof bytes === "string" ? new TextEncoder().encode(bytes) : Uint8Array.from(bytes));
      await settle();
    },
    end: () => controller?.close(),
    unplug: () => controller?.error(new Error("The device has been lost.")),
    /** A line error: the current stream fails and the port offers a new one. */
    lineError: async (name: string) => {
      const old = controller;
      port.readable = newStream();
      old?.error(Object.assign(new Error(name), { name }));
      await settle();
    },
    writableTouched: () => writableTouched,
  };
}

const settle = () => new Promise<void>((r) => setTimeout(r, 5));

function setup(options?: FakeOptions, limits?: { maxBytes?: number; maxLines?: number }) {
  const ports = new SerialPorts();
  const source = new SerialLogSource(ports, limits);
  const states: string[] = [];
  effect(() => void states.push(source.state.value));
  return { ports, source, states, fake: fakePort(options) };
}

describe("lines that left the text view", () => {
  it("are counted, while the raw buffer still has their bytes", async () => {
    const ports = new SerialPorts();
    const source = new SerialLogSource(ports, { maxLines: 4 });
    const text = "one\ntwo\nthree\nfour\nfive\nsix\n";
    // The display is fed as the reader loop feeds it.
    (source as unknown as { append(bytes: Uint8Array): void }).append(new TextEncoder().encode(text));
    expect(source.lines()).toEqual(["four", "five", "six", ""]);
    expect(source.linesDropped.value).toBe(3);
    expect(source.dropped.value).toBe(0);
    expect(new TextDecoder().decode(source.raw())).toBe(text);
    source.clear();
    expect(source.linesDropped.value).toBe(0);
  });
});

describe("SerialLogSource", () => {
  it("takes the lease, opens the port, releases DTR and RTS and receives", async () => {
    const owners: unknown[] = [];
    const { ports, source, states, fake } = setup({ onOpen: () => void owners.push(ports.owner.value) });
    await source.open(fake.port, 9600);
    expect(owners).toEqual(["monitor"]);
    expect(fake.calls).toEqual(["open 9600", "dtr=false rts=false"]);
    expect(source.baudRate.value).toBe(9600);
    const before = source.revision.value;
    await fake.push("boot\nlo");
    expect(source.revision.value).toBeGreaterThan(before);
    expect(source.lines()).toEqual(["-- Console open at 9600 baud --", "boot", "lo"]);
    await source.close();
    expect(states).toEqual(["closed", "opening", "open", "closing", "closed"]);
    expect(fake.calls.at(-1)).toBe("close");
    expect(ports.owner.value).toBeNull();
    expect(source.notice.value).toBe("");
    expect(new TextDecoder().decode(source.raw())).toBe("boot\nlo");
    expect(fake.writableTouched()).toBe(false);
  });

  it("cleans up when the port does not open", async () => {
    const { ports, source, fake } = setup({ openError: new Error("Failed to open serial port.") });
    await expect(source.open(fake.port)).rejects.toThrow("Failed to open");
    expect(fake.calls).toEqual(["open 115200"]);
    expect(source.state.value).toBe("closed");
    expect(source.notice.value).toBe("Failed to open serial port.");
    expect(ports.owner.value).toBeNull();
  });

  it("closes a port that is not readable", async () => {
    const { ports, source, fake } = setup({ unreadable: true });
    await expect(source.open(fake.port)).rejects.toThrow("not readable");
    expect(fake.calls.at(-1)).toBe("close");
    expect(source.state.value).toBe("closed");
    expect(ports.owner.value).toBeNull();
  });

  it("keeps binary data unchanged and shows invalid bytes", async () => {
    const { source, fake } = setup();
    await source.open(fake.port);
    const all = Array.from({ length: 256 }, (_, i) => i);
    const tail = [0x0a, 0x00, 0xff, 0x80, 0x41, 0xe2, 0x82];
    await fake.push(all);
    await fake.push(tail);
    expect([...source.raw()]).toEqual([...all, ...tail]);
    expect(source.lines().at(-1)).toBe("\\x00\\xff\\x80A\\xe2\\x82");
    await source.close();
    expect([...source.raw()]).toEqual([...all, ...tail]);
    expect(source.lines().slice(-3)).toEqual(["\\x00\\xff\\x80A\\xe2\\x82", "-- Console closed --", ""]);
    expect(fake.writableTouched()).toBe(false);
  });

  it("completes characters, line breaks and colours split between chunks", async () => {
    const { source, fake } = setup();
    await source.open(fake.port);
    for (const chunk of [[0xc3], [0xa9, 0x0d], [0x0a, 0x1b], [0x5b, 0x33], [0x31, 0x6d, 0x21]]) await fake.push(chunk);
    expect(source.lines().slice(1)).toEqual(["é", "!"]);
    await source.close();
  });

  it("retains the newest bytes and counts the dropped ones", async () => {
    const { source, fake } = setup(undefined, { maxBytes: 10 });
    await source.open(fake.port);
    const sent: number[] = [];
    for (const size of [4, 6, 3, 1, 10, 7, 25, 2]) {
      const chunk = Array.from({ length: size }, (_, i) => sent.length + i);
      sent.push(...chunk);
      await fake.push(chunk);
      expect([...source.raw()]).toEqual(sent.slice(-10));
      expect(source.received.value).toBe(sent.length);
      expect(source.dropped.value).toBe(Math.max(0, sent.length - 10));
    }
    await source.close();
  });

  it.each(["unplug", "end"] as const)("closes the port and frees the lease on %s", async (how) => {
    const { ports, source, fake } = setup();
    await source.open(fake.port);
    await fake.push("last");
    fake[how]();
    await settle();
    await settle();
    expect(source.state.value).toBe("closed");
    expect(source.notice.value).toBe("Device disconnected");
    expect(source.lines().slice(1)).toEqual(["last", "-- Device disconnected --", ""]);
    expect(fake.calls.at(-1)).toBe("close");
    expect(ports.owner.value).toBeNull();

    const next = fakePort();
    await source.open(next.port);
    expect(source.notice.value).toBe("");
    expect(new TextDecoder().decode(source.raw())).toBe("last");
    await source.close();
  });

  it("goes on after a line error that leaves the port open", async () => {
    const { source, fake } = setup();
    await source.open(fake.port);
    await fake.push("a");
    await fake.lineError("FramingError");
    await fake.push("b");
    expect(source.state.value).toBe("open");
    expect(source.lines().slice(1)).toEqual(["a", "-- Receive error: FramingError --", "b"]);
    await source.close();
    expect(fake.calls.filter((c) => c === "close")).toHaveLength(1);
  });

  it("pulses EN through RTS with the boot strap released, only while open", async () => {
    const { source, fake } = setup();
    await expect(source.reset()).rejects.toThrow("not open");
    await source.open(fake.port);
    await Promise.all([source.reset(), source.reset()]);
    expect(fake.calls.slice(2)).toEqual(["dtr=false rts=true", "dtr=false rts=false"]);
    const pulse = source.reset();
    await source.close();
    await pulse;
    expect(fake.calls.slice(4)).toEqual(["dtr=false rts=true", "dtr=false rts=false", "close"]);
    await expect(source.reset()).rejects.toThrow("not open");
    expect(fake.writableTouched()).toBe(false);
  });

  it("closes the port before the flasher gets the lease", async () => {
    const { ports, source, fake } = setup();
    await source.open(fake.port);
    const lease = await ports.acquire("flasher", async () => {});
    expect(fake.calls.at(-1)).toBe("close");
    expect(ports.owner.value).toBe("flasher");
    expect(source.state.value).toBe("closed");
    expect(source.notice.value).toBe("Released for the installer");

    const other = fakePort();
    await expect(source.open(other.port)).rejects.toBeInstanceOf(PortBusyError);
    expect(other.calls).toEqual([]);
    expect(source.state.value).toBe("closed");
    expect(source.notice.value).toContain("installer");
    expect(ports.owner.value).toBe("flasher");
    lease.release();
    await source.open(other.port);
    await source.close();
  });

  it("gives the port up while it is still being opened", async () => {
    let opened = () => {};
    const { ports, source, fake } = setup({ onOpen: () => new Promise((r) => (opened = r)) });
    const opening = source.open(fake.port);
    const failed = expect(opening).rejects.toThrow("Released for the installer");
    await settle();
    const flasher = ports.acquire("flasher", async () => {});
    await settle();
    expect(ports.owner.value).toBe("monitor");
    opened();
    await flasher;
    await failed;
    expect(fake.calls).toEqual(["open 115200", "close"]);
    expect(source.notice.value).toBe("Released for the installer");
  });

  it("closes the open connection when another one is opened; the last call wins", async () => {
    const { source, fake } = setup();
    await source.open(fake.port);
    const [b, c] = [fakePort(), fakePort()];
    const results = await Promise.allSettled([source.open(b.port, 9600), source.open(c.port, 19200)]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    expect(fake.calls.at(-1)).toBe("close");
    expect(source.state.value).toBe("open");
    expect(source.baudRate.value).toBe(19200);
    expect(b.calls).toEqual([]);
    await source.close();
  });

  it("does not open a port after a close that was called later", async () => {
    const { source, fake } = setup();
    await source.open(fake.port);
    const other = fakePort();
    const switching = expect(source.open(other.port)).rejects.toThrow("Closed before");
    await source.close();
    await switching;
    await settle();
    expect(other.calls).toEqual([]);
    expect(source.state.value).toBe("closed");
  });

  it("clears the buffers and the counters and stays open", async () => {
    const { source, fake } = setup(undefined, { maxBytes: 2 });
    await source.open(fake.port);
    await fake.push("abc");
    expect(source.dropped.value).toBe(1);
    const before = source.revision.value;
    source.clear();
    expect(source.revision.value).toBeGreaterThan(before);
    expect(source.raw()).toHaveLength(0);
    expect(source.lines()).toEqual([""]);
    expect([source.received.value, source.dropped.value]).toEqual([0, 0]);
    await fake.push("d");
    source.note("-- note --");
    expect(source.lines()).toEqual(["d", "-- note --", ""]);
    expect([...source.raw()]).toEqual([0x64]);
    await source.close();
    await source.close();
  });
});
