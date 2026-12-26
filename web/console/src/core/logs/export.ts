import type { LogEntry } from "./buffer";
import { formatLine, wallText } from "./line";

const textOf = (entry: LogEntry): string => {
  switch (entry.kind) {
    case "record":
      return formatLine(entry.record);
    case "gap":
      return `# ${entry.lost} log record(s) were overwritten on the device before they could be read`;
    case "restart":
      return "# The device restarted: the log it keeps in RAM starts over";
  }
};

/** A string when a JSON number would lose digits. */
const integer = (value: bigint): number | string => (value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString());

const jsonOf = (entry: LogEntry): object => {
  const { session } = entry;
  switch (entry.kind) {
    case "record": {
      const { sequence, monotonicMs, wallTime, level, target, message, truncated } = entry.record;
      return {
        session,
        sequence: integer(sequence),
        uptime_ms: integer(monotonicMs),
        time: wallText(wallTime),
        level,
        target,
        message,
        truncated,
      };
    }
    case "gap":
      return { event: "gap", session, lost: integer(entry.lost) };
    case "restart":
      return { event: "restart", session };
  }
};

/** The lines of the CLI; gaps and restarts are comments. */
export const exportText = (entries: readonly LogEntry[]): string => entries.map((entry) => `${textOf(entry)}\n`).join("");

/** One JSON object per line, with the field names of the CLI. */
export const exportJsonLines = (entries: readonly LogEntry[]): string =>
  entries.map((entry) => `${JSON.stringify(jsonOf(entry))}\n`).join("");

/** `rohi-logs-YYYYMMDD-HHMMSS.<extension>`, in UTC. */
export function exportName(now: Date, extension: "log" | "jsonl"): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return `rohi-logs-${stamp}.${extension}`;
}
