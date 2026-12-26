import { signal, type ReadonlySignal } from "@preact/signals";
import type { Priority } from "../control/client";

export interface ResourceState<T> {
  /** The last value the device reported. It stays after a disconnect, when it is stale. */
  value?: T;
  /** When `value` was read. */
  at?: Date;
  loading: boolean;
  /** Why the last read failed; `value` may still hold an older reading. */
  error?: string;
}

/**
 * Something read from the device and shown in more than one place: every view and the terminal read the same copy, a
 * write marks it dirty, and whoever watches it gets the device's answer again. Only a read from the device changes
 * `value`: nothing a user typed is ever put here.
 */
export class Resource<T> {
  private readonly cell = signal<ResourceState<T>>({ loading: false });
  private watchers = 0;
  private dirty = true;
  private running: Promise<void> | null = null;
  /** Bumped by `clear()`, so that a read of an earlier connection cannot land in a later one. */
  private generation = 0;

  constructor(
    private readonly read: (priority: Priority) => Promise<T>,
    /** Whether the device can be asked now. */
    private readonly live: () => boolean,
  ) {}

  get state(): ReadonlySignal<ResourceState<T>> {
    return this.cell;
  }

  /** A view is showing this: it is read now if needed, and again whenever it is invalidated. Returns the unwatch. */
  watch(): () => void {
    this.watchers += 1;
    if (this.dirty) void this.refresh();
    let watching = true;
    return () => {
      if (!watching) return;
      watching = false;
      this.watchers -= 1;
    };
  }

  /** Reads from the device; a read already running is shared. Never rejects: a failure lands in `state.error`. */
  refresh(priority: Priority = "user"): Promise<void> {
    if (!this.live()) return Promise.resolve();
    if (this.running) return this.running;
    const generation = this.generation;
    this.dirty = false;
    this.cell.value = { ...this.cell.peek(), loading: true };
    const run = this.read(priority)
      .then(
        (value) => {
          if (generation === this.generation) this.cell.value = { value, at: new Date(), loading: false };
        },
        (error: unknown) => {
          if (generation !== this.generation) return;
          this.dirty = true;
          this.cell.value = { ...this.cell.peek(), loading: false, error: error instanceof Error ? error.message : String(error) };
        },
      )
      .finally(() => {
        if (this.running === run) this.running = null;
      });
    this.running = run;
    return run;
  }

  /** The current value: the cached one when nothing changed since it was read, otherwise a fresh read. Rejects on failure. */
  async get(priority: Priority = "user"): Promise<T> {
    const cached = this.cell.peek();
    if (!this.dirty && cached.value !== undefined && !this.running) return cached.value;
    if (!this.live()) throw new Error("Not connected");
    await this.refresh(priority);
    const now = this.cell.peek();
    if (now.error !== undefined || now.value === undefined) throw new Error(now.error ?? "Not connected");
    return now.value;
  }

  /** The device changed, or may have: watchers read again now, everyone else on their next use. */
  invalidate(): void {
    this.dirty = true;
    if (this.watchers === 0) return;
    // A read already running may have been answered before the change.
    void (this.running ?? Promise.resolve()).then(() => {
      if (this.dirty) void this.refresh("background");
    });
  }

  /** Forgets everything: the next connection may be another device. */
  clear(): void {
    this.generation += 1;
    this.running = null;
    this.dirty = true;
    this.cell.value = { loading: false };
  }

  /** The device can be asked again: what is on screen and out of date is read now. */
  wake(): void {
    if (this.watchers > 0 && this.dirty) void this.refresh();
  }
}
