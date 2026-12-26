import { signal, type ReadonlySignal } from "@preact/signals";

export type PortOwner = "monitor" | "flasher";

/** The serial side is held by someone who does not give it up, or who failed to. */
export class PortBusyError extends Error {
  override readonly name = "PortBusyError";
}

export interface PortLease {
  readonly owner: PortOwner;
  /** Call it only when the port is closed. Idempotent; does nothing once another lease was granted. */
  release(): void;
}

/**
 * Lets one part of the app at a time use a serial port. There is one lease for all ports, not one per port: the browser
 * gives no way to tell that two `SerialPort` objects are the same device.
 */
export class SerialPorts {
  /** How long a holder may take to give its port up, before the request fails with `PortBusyError`. */
  constructor(private readonly yieldTimeoutMs = 5000) {}

  private readonly _owner = signal<PortOwner | null>(null);
  private holder: { lease: PortLease; yield_: () => Promise<void> } | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  /** Who holds the serial side of the app now. During a hand-over it is the old owner until its port is closed. */
  readonly owner: ReadonlySignal<PortOwner | null> = this._owner;

  /**
   * Grants the lease to `owner`. `yield_` is how this owner gives its port up when asked: it closes the port and
   * resolves when the port is really closed. It must not call `acquire`, which would wait for itself.
   *
   * - Nobody holds it: granted.
   * - The monitor holds it and the flasher asks: the monitor yields first.
   * - The flasher holds it and the monitor asks: rejects with `PortBusyError`; an install is never interrupted.
   * - The same owner asks again: its previous lease is yielded first.
   *
   * Requests are served one at a time in call order, and each is judged by the holder at its turn. If `yield_` rejects
   * or does not settle in time (a browser call that hangs), the port may still be open, so the holder keeps the lease
   * and the request rejects with `PortBusyError`.
   */
  acquire(owner: PortOwner, yield_: () => Promise<void>): Promise<PortLease> {
    const granted = this.queue.then(() => this.grant(owner, yield_));
    this.queue = granted.catch(() => undefined);
    return granted;
  }

  private async grant(owner: PortOwner, yield_: () => Promise<void>): Promise<PortLease> {
    const holder = this.holder;
    if (holder) {
      if (holder.lease.owner === "flasher" && owner === "monitor") {
        throw new PortBusyError("The serial port is in use by the installer");
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          holder.yield_(),
          new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), this.yieldTimeoutMs))),
        ]);
      } catch (cause) {
        throw new PortBusyError(`The serial port could not be released by the ${holder.lease.owner}`, { cause });
      } finally {
        clearTimeout(timer);
      }
      holder.lease.release();
    }
    const lease: PortLease = {
      owner,
      release: () => {
        if (this.holder?.lease !== lease) return;
        this.holder = null;
        this._owner.value = null;
      },
    };
    this.holder = { lease, yield_ };
    this._owner.value = owner;
    return lease;
  }
}
