import { describe, expect, it } from "vitest";
import { LineBuffer, openConsole } from "./console";

describe("LineBuffer", () => {
  it("splits lines across chunks and keeps the partial line", () => {
    const b = new LineBuffer();
    b.push("one\ntw");
    expect(b.text()).toBe("one\ntw");
    b.push("o\nthree");
    expect(b.text()).toBe("one\ntwo\nthree");
  });

  it("treats CRLF as one line break, also when split between chunks", () => {
    const b = new LineBuffer();
    b.push("a\r");
    b.push("\nb\r\nc");
    expect(b.text()).toBe("a\nb\nc");
  });

  it("strips colour codes and control characters", () => {
    const b = new LineBuffer();
    b.push("\x1b[0;32mI (12) wifi: up\x1b[0m\x07\n");
    b.push("cut\x1b[0;3");
    expect(b.text()).toBe("I (12) wifi: up\ncut");
  });

  it("keeps only the newest lines and truncates long ones", () => {
    const b = new LineBuffer();
    for (let i = 0; i < 1500; i++) b.push(`line ${i}\n`);
    const lines = b.text().split("\n");
    expect(lines).toHaveLength(1001);
    expect(lines[0]).toBe("line 500");
    b.clear();
    b.push(`${"x".repeat(5000)}\n`);
    expect(b.text().split("\n")[0]).toHaveLength(513);
  });

  it("completes the current line on request", () => {
    const b = new LineBuffer();
    b.push("par");
    b.endLine();
    b.push("-- note --\n");
    expect(b.text()).toBe("par\n-- note --\n");
  });

  it("clears", () => {
    const b = new LineBuffer();
    b.push("x\ny");
    b.clear();
    expect(b.text()).toBe("");
  });
});

function fakePort(chunks: string[]) {
  const calls: string[] = [];
  const encoder = new TextEncoder();
  let fail: ((e: unknown) => void) | undefined;
  const port = {
    readable: null as ReadableStream<Uint8Array> | null,
    async open(o: { baudRate: number }) {
      calls.push(`open ${o.baudRate}`);
      this.readable = new ReadableStream({
        start(c) {
          for (const chunk of chunks) c.enqueue(encoder.encode(chunk));
          fail = (e) => c.error(e);
        },
      });
    },
    async setSignals(s: { dataTerminalReady?: boolean; requestToSend?: boolean }) {
      calls.push(`dtr=${s.dataTerminalReady} rts=${s.requestToSend}`);
    },
    async close() {
      calls.push("close");
    },
  };
  return { port: port as unknown as SerialPort, calls, unplug: () => fail?.(new Error("lost")) };
}

describe("openConsole", () => {
  it("releases DTR and RTS after opening, streams text and closes", async () => {
    const f = fakePort(["boot ", "log\n"]);
    let text = "";
    const ended: unknown[] = [];
    const handle = await openConsole(f.port, (t) => (text += t), (e) => ended.push(e));
    await new Promise((r) => setTimeout(r, 20));
    expect(text).toBe("boot log\n");
    expect(f.calls.slice(0, 2)).toEqual(["open 115200", "dtr=false rts=false"]);
    await handle.close();
    expect(f.calls.at(-1)).toBe("close");
    expect(ended).toEqual([undefined]);
  });

  it("pulses EN through RTS with the boot strap released on reset", async () => {
    const f = fakePort([]);
    const handle = await openConsole(f.port, () => {}, () => {});
    await handle.reset();
    expect(f.calls.slice(2)).toEqual(["dtr=false rts=true", "dtr=false rts=false"]);
    await handle.close();
  });

  it("reports a device that disappears", async () => {
    const f = fakePort([]);
    const ended: unknown[] = [];
    await openConsole(f.port, () => {}, (e) => ended.push(e));
    f.unplug();
    await new Promise((r) => setTimeout(r, 20));
    expect(ended).toHaveLength(1);
    expect(ended[0]).toBeInstanceOf(Error);
  });
});
