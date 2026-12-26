/** The levels a device record can have, most severe first. `trace` is never recorded. */
export const LEVELS = ["error", "warn", "info", "debug"] as const;
export type LogLevel = (typeof LEVELS)[number];

/** 0 for the most severe level. */
export const levelRank = (level: LogLevel): number => LEVELS.indexOf(level);

export interface LogRecord {
  sequence: bigint;
  /** Milliseconds since boot. */
  monotonicMs: bigint;
  /** Null while the device did not know the time. */
  wallTime: Date | null;
  level: LogLevel;
  /** The device cut the target or the message. */
  truncated: boolean;
  target: string;
  message: string;
}

// The capacities of a record on the device, in UTF-8 bytes. A longer field was not written by it.
const MAX_TARGET_BYTES = 24;
const MAX_MESSAGE_BYTES = 120;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;
/** 9999-12-31T23:59:59.999Z: a later time has no four-digit year and is written as unknown. */
const MAX_WALL_MS = 253_402_300_799_999;

// Like the integer parser of the device, a number may start with "+".
const LINE = /^\+?(\d+) \+?(\d+) ([^ ]+) (ERROR|WARN|INFO|DEBUG)(\*?) ([^ ]*):(?: (.*))?$/s;
const WALL = /^([\d+]\d{3})-([\d+]\d)-([\d+]\d)T([\d+]\d):([\d+]\d):([\d+]\d)\.([\d+]\d{2})Z$/;
const ESCAPE = /\\(?:([\\nrt])|x([0-9a-fA-F]{2}))|\\/g;
const SPECIAL = /[\\\x00-\x1f\x7f-\x9f]/g;
const SPECIAL_IN_TARGET = /[ \\\x00-\x1f\x7f-\x9f]/g;

const DECODED: Record<string, string> = { "\\": "\\", n: "\n", r: "\r", t: "\t" };
const ENCODED: Record<string, string> = { "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" };

const utf8 = new TextEncoder();

const escape = (text: string, special: RegExp): string =>
  text.replace(special, (c) => ENCODED[c] ?? `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

function unescape(text: string, maxBytes: number): string | null {
  let valid = true;
  const out = text.replace(ESCAPE, (_, short?: string, hex?: string) => {
    if (short !== undefined) return DECODED[short] ?? "";
    if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
    valid = false;
    return "";
  });
  return valid && utf8.encode(out).length <= maxBytes ? out : null;
}

function parseU64(digits: string): bigint | null {
  const value = BigInt(digits);
  return value <= MAX_U64 ? value : null;
}

/** `undefined` when the text is not a time. */
function parseWall(text: string): Date | null | undefined {
  if (text === "-") return null;
  const match = WALL.exec(text);
  if (!match) return undefined;
  const [year = NaN, month = NaN, day = NaN, hour = NaN, minute = NaN, second = NaN, milli = NaN] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, milli));
  return date.getTime() >= 0 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second && date.getUTCMilliseconds() === milli ? date : undefined;
}

/** The wall-clock time as the device writes it; null when it is unknown or cannot be written. */
export function wallText(time: Date | null): string | null {
  const ms = time?.getTime() ?? NaN;
  return ms >= 0 && ms <= MAX_WALL_MS ? new Date(ms).toISOString() : null;
}

/** Reads one line of the device log, without its newline. Null for anything else: such a line is skipped, never trusted. */
export function parseLine(line: string): LogRecord | null {
  const match = LINE.exec(line);
  if (!match) return null;
  const [, seq = "", uptime = "", wall = "", level = "", cut = "", rawTarget = "", rawMessage = ""] = match;
  const sequence = parseU64(seq);
  const monotonicMs = parseU64(uptime);
  const wallTime = parseWall(wall);
  const target = unescape(rawTarget, MAX_TARGET_BYTES);
  const message = unescape(rawMessage, MAX_MESSAGE_BYTES);
  if (sequence === null || monotonicMs === null || wallTime === undefined || target === null || message === null) return null;
  return { sequence, monotonicMs, wallTime, level: level.toLowerCase() as LogLevel, truncated: cut !== "", target, message };
}

/** The line of a record as the device and the CLI write it, without the newline. */
export function formatLine(record: LogRecord): string {
  const level = `${record.level.toUpperCase()}${record.truncated ? "*" : ""}`;
  const target = escape(record.target, SPECIAL_IN_TARGET);
  const message = escape(record.message, SPECIAL);
  return `${record.sequence} ${record.monotonicMs} ${wallText(record.wallTime) ?? "-"} ${level} ${target}: ${message}`;
}
