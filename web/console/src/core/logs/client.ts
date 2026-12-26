import { batch, signal, type ReadonlySignal } from "@preact/signals";
import type { FeedPage } from "../../gen/rohi/control/v2/control_pb";
import type { LogBuffer, LogEntry } from "./buffer";
import { parseLine } from "./line";

/** Pages one call reads at most, so a device that logs faster than it is read cannot keep the call going for ever. */
const MAX_PAGES = 64;

/** One `logging.tail` page: the records after `after` of the boot `session`; the oldest the device holds when both are 0. */
export interface TailSource {
  tail(session: number, after: bigint): Promise<FeedPage>;
}

interface Taken {
  records: number;
  reset: boolean;
  newest: bigint;
}

/**
 * Reads the RAM log of a device into a buffer. The session and the cursor are the only state, and nothing is scheduled
 * here. One read runs at a time: `loadRecent` or `poll` called during either returns the promise of the running read.
 * An error of the source reaches the caller unchanged; the pages before it stay in the buffer and are not read again.
 */
export class ControlLogClient {
  private readonly currentSession = signal(0);
  private readonly currentCursor = signal(0n);
  private running: Promise<number> | null = null;
  private epoch = 0;

  /** The boot of the device the cursor belongs to; 0 before the first page. */
  readonly session: ReadonlySignal<number> = this.currentSession;
  /** The sequence of the last record read. */
  readonly cursor: ReadonlySignal<bigint> = this.currentCursor;

  constructor(
    private readonly source: TailSource,
    private readonly buffer: LogBuffer,
  ) {}

  /**
   * Reads up to the newest record the device held when it was first asked, from the cursor if there is one. Returns the
   * count of records appended.
   */
  loadRecent(): Promise<number> {
    return this.exclusive(async () => {
      let count = 0;
      let newest: bigint | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const taken = await this.take();
        if (!taken) break;
        count += taken.records;
        // After a restart the snapshot is what the device holds now.
        if (newest === null || taken.reset) newest = taken.newest;
        if (taken.records === 0 || this.currentCursor.peek() >= newest) break;
      }
      return count;
    });
  }

  /** Reads what is new since the cursor until nothing is. Returns the count of records appended. */
  poll(): Promise<number> {
    return this.exclusive(async () => {
      let count = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const taken = await this.take();
        if (!taken || taken.records === 0) break;
        count += taken.records;
      }
      return count;
    });
  }

  /**
   * Forgets the session and the cursor (after a disconnect): the next load starts over. A read still running is
   * abandoned: the page it waits for is ignored. The buffer is left as it is.
   */
  reset(): void {
    this.epoch++;
    this.running = null;
    batch(() => {
      this.currentSession.value = 0;
      this.currentCursor.value = 0n;
    });
  }

  private exclusive(read: () => Promise<number>): Promise<number> {
    if (this.running) return this.running;
    const run = read().finally(() => {
      if (this.running === run) this.running = null;
    });
    this.running = run;
    return run;
  }

  /** Requests the next page and appends it; null when `reset` was called meanwhile. */
  private async take(): Promise<Taken | null> {
    const epoch = this.epoch;
    const page = await this.source.tail(this.currentSession.peek(), this.currentCursor.peek());
    if (epoch !== this.epoch) return null;
    const { session, reset, gap } = page;
    const entries: LogEntry[] = [];
    if (reset) entries.push({ kind: "restart", session });
    if (gap > 0n) entries.push({ kind: "gap", session, lost: gap });
    let records = 0;
    // A byte order mark is kept, so that a line carrying one is refused like any other damaged line.
    for (const line of new TextDecoder("utf-8", { ignoreBOM: true }).decode(page.data).split(/\r?\n/)) {
      const record = parseLine(line);
      if (!record) continue;
      entries.push({ kind: "record", session, record });
      records++;
    }
    batch(() => {
      this.currentSession.value = session;
      this.currentCursor.value = page.cursor;
      this.buffer.append(entries);
    });
    return { records, reset, newest: page.newestSequence };
  }
}
