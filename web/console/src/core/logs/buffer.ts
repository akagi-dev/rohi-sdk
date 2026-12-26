import { batch, signal, type ReadonlySignal } from "@preact/signals";
import { levelRank, type LogLevel, type LogRecord } from "./line";

export type LogEntry =
  | { kind: "record"; session: number; record: LogRecord }
  /** Records overwritten on the device before they could be read. */
  | { kind: "gap"; session: number; lost: bigint }
  /** The device restarted: the log it keeps in RAM starts over in `session`. */
  | { kind: "restart"; session: number };

export interface LogFilter {
  /** The least severe level shown. */
  minLevel?: LogLevel;
  /** Full targets or target groups; an empty set does not restrict. */
  targets?: ReadonlySet<string>;
  /** Case-insensitive, searched in the target and in the message. */
  text?: string;
}

const DEFAULT_CAPACITY = 2000;

/** The part of a target before the first dot: `sensor` of `sensor.scd4x`. */
export const targetGroup = (target: string): string => target.split(".", 1)[0] ?? target;

/** Keeps the newest entries of the device log. Read `revision` to follow changes: the methods do not subscribe. */
export class LogBuffer {
  private held: readonly LogEntry[] = [];
  private seen = new Set<string>();
  private readonly changes = signal(0);
  private readonly lost = signal(0);

  /** Bumped on every change. */
  readonly revision: ReadonlySignal<number> = this.changes;
  /** Entries the buffer dropped to stay within its capacity since the last `clear`. */
  readonly dropped: ReadonlySignal<number> = this.lost;

  constructor(private readonly capacity = DEFAULT_CAPACITY) {}

  append(entries: readonly LogEntry[]): void {
    if (entries.length === 0) return;
    const all = [...this.held, ...entries];
    const excess = Math.max(0, all.length - this.capacity);
    this.held = excess > 0 ? all.slice(excess) : all;
    this.remember(entries);
    // The device chooses the targets, so what is remembered is bounded too.
    if (this.seen.size > this.capacity) {
      this.seen.clear();
      this.remember(this.held);
    }
    this.changed(this.lost.peek() + excess);
  }

  /** Empties the local view and its counters; never touches the device. */
  clear(): void {
    this.held = [];
    this.seen.clear();
    this.changed(0);
  }

  /** Oldest first. The array is a snapshot that later changes do not touch. */
  entries(): readonly LogEntry[] {
    return this.held;
  }

  /** Entries that pass the filter. Gap and restart markers always pass, so a filtered view never hides lost data. */
  filtered(filter: LogFilter): LogEntry[] {
    const { minLevel, targets } = filter;
    const maxRank = minLevel === undefined ? Infinity : levelRank(minLevel);
    const text = filter.text?.toLowerCase() ?? "";
    return this.held.filter((entry) => {
      if (entry.kind !== "record") return true;
      const { level, target, message } = entry.record;
      if (levelRank(level) > maxRank) return false;
      if (targets && targets.size > 0 && !targets.has(target) && !targets.has(targetGroup(target))) return false;
      return target.toLowerCase().includes(text) || message.toLowerCase().includes(text);
    });
  }

  /** Every target seen since the last `clear`, sorted, for the filter control. */
  targets(): string[] {
    return [...this.seen].sort();
  }

  private remember(entries: readonly LogEntry[]): void {
    for (const entry of entries) if (entry.kind === "record") this.seen.add(entry.record.target);
  }

  private changed(dropped: number): void {
    batch(() => {
      this.lost.value = dropped;
      this.changes.value = this.changes.peek() + 1;
    });
  }
}
