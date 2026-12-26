import type { LogEntry } from "../../../core/logs/buffer";
import { wallText, type LogLevel, type LogRecord } from "../../../core/logs/line";

const LEVEL_CLASS: Record<LogLevel, string> = { error: "error", warn: "warn", info: "", debug: "dim" };

const pad = (value: number, digits = 2): string => String(value).padStart(digits, "0");

/** `HH:MM:SS.mmm` in local time, or `+12.345s` since boot when the device did not know the time. */
export function timeText({ wallTime, monotonicMs }: LogRecord): string {
  if (!wallTime || wallText(wallTime) === null) return `+${monotonicMs / 1000n}.${pad(Number(monotonicMs % 1000n), 3)}s`;
  return `${pad(wallTime.getHours())}:${pad(wallTime.getMinutes())}:${pad(wallTime.getSeconds())}.${pad(wallTime.getMilliseconds(), 3)}`;
}

function markerText(entry: Exclude<LogEntry, { kind: "record" }>): string {
  if (entry.kind === "restart") return `The device restarted: its log starts over (session ${entry.session})`;
  const records = entry.lost === 1n ? "1 record was" : `${entry.lost} records were`;
  return `${records} overwritten on the device before they could be read`;
}

/** One entry of the device log. The spaces between the columns are for copied text and screen readers. */
export function LogRow({ entry }: { entry: LogEntry }) {
  if (entry.kind !== "record") return <div class="log-marker">{markerText(entry)}</div>;
  const { record } = entry;
  const { level, target, message, truncated, monotonicMs, wallTime } = record;
  return (
    <div class="log-row">
      <span class="dim" title={`${wallText(wallTime) ?? "Time unknown"}, ${monotonicMs} ms since boot`}>{timeText(record)}</span>{" "}
      <span class={LEVEL_CLASS[level]}>{level}</span>{" "}
      <span class="log-target">{target}</span>{" "}
      <span class="log-message">
        {message}
        {truncated && <span class="dim" title="The device cut this record"> (truncated)</span>}
      </span>
    </div>
  );
}
