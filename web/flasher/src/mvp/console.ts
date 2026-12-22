const MAX_LINES = 1000;
const MAX_LINE = 512;
// CSI sequences (colours of the firmware log), including one cut off at the end of a chunk.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]?|\x1b$/g;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

const clean = (line: string): string => {
  const text = line.replace(ANSI, "").replace(CONTROL, "");
  return text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}…` : text;
};

/** Keeps the newest lines of a serial stream; memory is bounded and nothing leaves the browser. */
export class LineBuffer {
  private lines: string[] = [];
  private partial = "";
  private afterCR = false;

  push(text: string): void {
    for (const ch of text) {
      if (ch === "\n" && this.afterCR) {
        this.afterCR = false;
        continue;
      }
      this.afterCR = ch === "\r";
      if (ch === "\n" || ch === "\r") {
        this.lines.push(clean(this.partial));
        this.partial = "";
      } else if (this.partial.length < 4 * MAX_LINE) {
        this.partial += ch;
      }
    }
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
  }

  /** Completes the line being received, so that a notice does not land in the middle of it. */
  endLine(): void {
    if (this.partial) this.push("\n");
  }

  clear(): void {
    this.lines = [];
    this.partial = "";
    this.afterCR = false;
  }

  /** The completed lines followed by the line being received. */
  text(): string {
    return [...this.lines, clean(this.partial)].join("\n");
  }
}

export interface Console {
  /** Restarts the device by pulsing EN through RTS, with the boot strap (DTR) released, so the app boots. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const RESET_MS = 100;

/**
 * Opens a port read-only (the log of a USB serial chip or bridge) at 115200 baud and calls `onText` for every chunk. `onEnd` is called once when the stream
 * ends, either after `close()` (no error) or because the device went away (with the error).
 */
export async function openConsole(
  port: SerialPort,
  onText: (text: string) => void,
  onEnd: (error?: unknown) => void,
): Promise<Console> {
  await port.open({ baudRate: 115200 });
  // Opening a port asserts DTR and RTS, which can hold the chip in reset or select the download mode.
  await port.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => undefined);
  const readable = port.readable;
  if (!readable) {
    await port.close();
    throw new Error("the port is not readable");
  }
  const reader = readable.getReader();
  const decoder = new TextDecoder("utf-8");
  let closing = false;
  const done = (async () => {
    let failure: unknown;
    try {
      for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        if (value) onText(decoder.decode(value, { stream: true }));
      }
    } catch (error) {
      if (!closing) failure = error;
    } finally {
      reader.releaseLock();
      await port.close().catch(() => undefined);
      onEnd(failure);
    }
  })();
  return {
    async reset() {
      await port.setSignals({ dataTerminalReady: false, requestToSend: true });
      await sleep(RESET_MS);
      await port.setSignals({ dataTerminalReady: false, requestToSend: false });
    },
    async close() {
      closing = true;
      await reader.cancel().catch(() => undefined);
      await done;
    },
  };
}
