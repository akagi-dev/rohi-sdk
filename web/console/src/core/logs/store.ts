import { signal } from "@preact/signals";
import type { DeviceSession } from "../session/session";
import { LogBuffer } from "./buffer";
import { ControlLogClient } from "./client";

/**
 * The structured device log of the current connection: the buffer the Logs tab shows and the reads that fill it.
 * It has nothing to do with the serial monitor: other source, other buffer, other lifecycle.
 */
export class LogsStore {
  readonly buffer = new LogBuffer();
  /** Whether this firmware has a log feed; `null` until a device was asked. */
  readonly available = signal<boolean | null>(null);
  readonly following = signal(false);
  readonly loading = signal(false);
  /** Why the last read failed. */
  readonly error = signal("");
  private client: ControlLogClient | null = null;
  private finding: Promise<ControlLogClient | null> | null = null;
  private stop: (() => void) | null = null;

  constructor(
    private readonly session: DeviceSession,
    private readonly intervalMs = 2000,
  ) {
    // A new connection may be another device or another boot: its log starts in an empty view.
    session.epoch.subscribe(() => {
      this.client = null;
      this.finding = null;
      this.available.value = null;
      this.error.value = "";
      this.buffer.clear();
    });
    session.live.subscribe((live) => {
      if (!live) this.follow(false);
    });
  }

  /** One reader per connection, also while it is being found: two would each start at the oldest record. */
  private reader(): Promise<ControlLogClient | null> {
    if (this.client) return Promise.resolve(this.client);
    if (this.finding) return this.finding;
    const epoch = this.session.epoch.peek();
    const finding = this.session
      .logTail()
      .then((tail) => {
        if (epoch !== this.session.epoch.peek()) return null;
        this.available.value = tail !== null;
        if (tail) this.client = new ControlLogClient({ tail }, this.buffer);
        return this.client;
      })
      .finally(() => {
        if (this.finding === finding) this.finding = null;
      });
    this.finding = finding;
    return finding;
  }

  private async read(work: (client: ControlLogClient) => Promise<unknown>): Promise<void> {
    try {
      const client = await this.reader();
      if (client) await work(client);
      this.error.value = "";
    } catch (error) {
      this.error.value = error instanceof Error ? error.message : String(error);
    }
  }

  /** Reads what the device holds now; later calls add only what is new. */
  async load(): Promise<void> {
    if (!this.session.live.peek() || this.loading.peek()) return;
    this.loading.value = true;
    await this.read((client) => client.loadRecent());
    this.loading.value = false;
  }

  /** Keeps asking for new records, behind every other request, while the page is visible and the device is free. */
  follow(on: boolean): void {
    if (on === this.following.peek()) return;
    this.stop?.();
    this.stop = null;
    // Not on a firmware that is known to have no log service.
    this.following.value = on && this.session.live.peek() && this.available.peek() !== false;
    if (!this.following.peek()) return;
    void this.load().then(() => {
      if (this.available.peek() === false) this.follow(false);
    });
    this.stop = this.session.poll(this.intervalMs, () => this.read((client) => client.poll()));
  }

  /** Empties the view only; the log of the device is untouched. */
  clear(): void {
    this.buffer.clear();
  }
}
