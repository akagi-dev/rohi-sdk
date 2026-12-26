import { describe, expect, it } from "vitest";
import { PortBusyError, SerialPorts } from "./ports";

const nothing = async () => {};
const tick = () => new Promise<void>((r) => setTimeout(r, 5));

describe("SerialPorts", () => {
  it("grants a free lease and releases it once", async () => {
    const ports = new SerialPorts();
    expect(ports.owner.value).toBeNull();
    const lease = await ports.acquire("monitor", nothing);
    expect(lease.owner).toBe("monitor");
    expect(ports.owner.value).toBe("monitor");
    lease.release();
    lease.release();
    expect(ports.owner.value).toBeNull();
  });

  it("waits for the monitor to yield before the flasher gets the lease", async () => {
    const ports = new SerialPorts();
    let closed = () => {};
    const old = await ports.acquire("monitor", () => new Promise((r) => (closed = r)));
    let granted = false;
    const pending = ports.acquire("flasher", nothing).then((lease) => ((granted = true), lease));
    await tick();
    expect(granted).toBe(false);
    expect(ports.owner.value).toBe("monitor");
    closed();
    await pending;
    expect(ports.owner.value).toBe("flasher");
    old.release();
    expect(ports.owner.value).toBe("flasher");
  });

  it("never interrupts the flasher for the monitor", async () => {
    const ports = new SerialPorts();
    let yielded = false;
    const lease = await ports.acquire("flasher", async () => void (yielded = true));
    await expect(ports.acquire("monitor", nothing)).rejects.toBeInstanceOf(PortBusyError);
    expect(yielded).toBe(false);
    expect(ports.owner.value).toBe("flasher");
    lease.release();
    await ports.acquire("monitor", nothing);
    expect(ports.owner.value).toBe("monitor");
  });

  it("rejects a monitor request made during a hand-over to the flasher", async () => {
    const ports = new SerialPorts();
    await ports.acquire("monitor", tick);
    const flasher = ports.acquire("flasher", nothing);
    await expect(ports.acquire("monitor", nothing)).rejects.toBeInstanceOf(PortBusyError);
    await flasher;
    expect(ports.owner.value).toBe("flasher");
  });

  it("never lets two concurrent flasher requests hold the lease together", async () => {
    const ports = new SerialPorts();
    const holding = new Set<string>();
    let most = 0;
    const take = async (name: string) => {
      const lease = await ports.acquire("flasher", async () => {
        await tick();
        holding.delete(name);
      });
      holding.add(name);
      most = Math.max(most, holding.size);
      return lease;
    };
    await ports.acquire("monitor", tick);
    const [first] = await Promise.all([take("a"), take("b")]);
    expect(most).toBe(1);
    expect([...holding]).toEqual(["b"]);
    first.release();
    expect(ports.owner.value).toBe("flasher");
  });

  it("gives up on a holder that never yields, and leaves it the lease", async () => {
    const ports = new SerialPorts(20);
    const monitor = await ports.acquire("monitor", () => new Promise(() => undefined));
    await expect(ports.acquire("flasher", async () => {})).rejects.toBeInstanceOf(PortBusyError);
    expect(ports.owner.value).toBe("monitor");
    // The queue is not stuck behind it.
    monitor.release();
    expect((await ports.acquire("flasher", async () => {})).owner).toBe("flasher");
  });

  it("keeps the holder when it fails to yield, and serves later requests", async () => {
    const ports = new SerialPorts();
    let stuck = true;
    await ports.acquire("monitor", async () => {
      if (stuck) throw new Error("still open");
    });
    await expect(ports.acquire("flasher", nothing)).rejects.toBeInstanceOf(PortBusyError);
    expect(ports.owner.value).toBe("monitor");
    stuck = false;
    await ports.acquire("flasher", nothing);
    expect(ports.owner.value).toBe("flasher");
  });
});
