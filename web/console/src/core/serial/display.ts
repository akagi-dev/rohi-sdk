const MAX_LINE = 1024;
// Longer than any real sequence; a runaway one is shown as text instead of swallowing the stream.
const MAX_CSI = 64;

const ESC = 0x1b;
const LF = 0x0a;
const CR = 0x0d;
const TAB = 0x09;

const hex = (byte: number): string => `\\x${byte.toString(16).padStart(2, "0")}`;

/** Length of the UTF-8 sequence started by `lead`, or 0 if no sequence starts with it. */
const sequenceLength = (lead: number): number => {
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
};

/** Whether `byte` may follow `lead`; excludes overlong forms, surrogates and code points above U+10FFFF. */
const isSecondByte = (lead: number, byte: number): boolean => {
  const min = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
  const max = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
  return byte >= min && byte <= max;
};

/**
 * Turns a serial byte stream into display lines without hiding anything but colours: bytes that are not valid UTF-8 and
 * control characters are shown as `\xNN`, ANSI CSI sequences are removed, and long lines are wrapped. Keeps the newest
 * `maxLines` lines, including the one being received.
 */
export class SerialDisplay {
  private done: string[] = [];
  /** UTF-16 code units of the line being received. */
  private line: number[] = [];
  /** Bytes of an unfinished UTF-8 sequence. */
  private char: number[] = [];
  /** Text of an unfinished escape sequence. */
  private csi = "";
  private afterCR = false;
  private gone = 0;

  constructor(private readonly maxLines = 5000) {}

  /** Lines that are no longer kept, since the last `clear`. Their bytes may still be in the raw buffer. */
  get trimmed(): number {
    return this.gone;
  }

  push(bytes: Uint8Array): void {
    for (const byte of bytes) this.feed(byte);
    this.trim();
  }

  /** Adds a marker on its own line. A sequence cut by it is still completed by the next chunk. */
  note(text: string): void {
    if (this.line.length) this.endLine();
    this.done.push(text);
    this.trim();
  }

  /** The stream is over: shows an unfinished sequence as it is, so that the next stream does not complete it. */
  end(): void {
    this.flushEscape();
    this.flushChar();
    this.afterCR = false;
    this.trim();
  }

  clear(): void {
    this.gone = 0;
    this.done = [];
    this.line = [];
    this.char = [];
    this.csi = "";
    this.afterCR = false;
  }

  /**
   * The display lines, oldest first; the last one is the line being received (empty after a line break). An unfinished
   * UTF-8 sequence is shown as `\xNN` until it is completed; an unfinished escape sequence is not shown yet.
   */
  lines(): readonly string[] {
    return [...this.done, String.fromCharCode(...this.line) + this.char.map(hex).join("")];
  }

  private feed(byte: number): void {
    if (this.csi) {
      const more = this.csi.length === 1 ? byte === 0x5b : byte >= 0x20 && byte <= 0x3f;
      if (more && this.csi.length < MAX_CSI) {
        this.csi += String.fromCharCode(byte);
        return;
      }
      if (this.csi.length > 1 && byte >= 0x40 && byte <= 0x7e) {
        this.csi = "";
        return;
      }
      this.flushEscape();
    }

    const lead = this.char[0];
    if (lead !== undefined) {
      if (this.char.length === 1 ? isSecondByte(lead, byte) : byte >= 0x80 && byte <= 0xbf) {
        this.char.push(byte);
        const size = sequenceLength(lead);
        if (this.char.length === size) {
          const code = this.char.slice(1).reduce((acc, b) => (acc << 6) | (b & 0x3f), lead & (0x7f >> size));
          this.char = [];
          this.append(String.fromCodePoint(code));
        }
        return;
      }
      this.flushChar();
    }

    const crlf = byte === LF && this.afterCR;
    this.afterCR = byte === CR;
    if (crlf) return;
    if (byte === LF || byte === CR) this.endLine();
    else if (byte === ESC) this.csi = "\x1b";
    else if (byte === TAB || (byte >= 0x20 && byte < 0x7f)) this.append(String.fromCharCode(byte));
    else if (sequenceLength(byte)) this.char.push(byte);
    else this.append(hex(byte));
  }

  /** Adds a character or a whole `\xNN`, which is never split by the wrap. */
  private append(text: string): void {
    if (this.line.length + text.length > MAX_LINE) this.endLine();
    for (let i = 0; i < text.length; i++) this.line.push(text.charCodeAt(i));
  }

  private endLine(): void {
    this.done.push(String.fromCharCode(...this.line));
    this.line = [];
  }

  private flushEscape(): void {
    if (!this.csi) return;
    this.append(hex(ESC));
    for (const ch of this.csi.slice(1)) this.append(ch);
    this.csi = "";
  }

  private flushChar(): void {
    for (const byte of this.char) this.append(hex(byte));
    this.char = [];
  }

  private trim(): void {
    const excess = this.done.length - (this.maxLines - 1);
    if (excess <= 0) return;
    this.done.splice(0, excess);
    this.gone += excess;
  }
}
