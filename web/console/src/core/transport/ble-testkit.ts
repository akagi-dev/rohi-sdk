import { fragment, Reassembler } from "./ble-frame";
import { RX_UUID, SERVICE_UUID, TX_UUID, type GattCharacteristic, type GattDevice, type GattServer, type GattService } from "./ble";

type Listener = () => void;

/**
 * A GATT peripheral with the ROHI Control Service: it reassembles the request frames written to RX, hands the message
 * to `handler` and notifies the answer on TX in frames of `payload` bytes, as the firmware does.
 */
export class FakeGatt implements GattDevice {
  name: string | null = "ALTRUIST-TEST";
  /** What happened, in order: connect, service, rx, tx, notify-on, write, disconnect. */
  readonly events: string[] = [];
  readonly written: Uint8Array[] = [];
  hasService = true;
  /** Makes the next write fail, as when the device went out of range. */
  failWrites = false;
  /** Never completes `connect`. */
  hangConnect = false;
  /** How long `connect` takes. As in a browser, a `disconnect` meanwhile makes it fail with an AbortError. */
  connectDelayMs = 0;
  private aborts = 0;
  /** Writes in flight at the same time, at most; 1 when they are serialized. */
  maxConcurrentWrites = 0;

  private connected = false;
  private notifying = false;
  private inFlight = 0;
  private value: DataView | null = null;
  private readonly requests = new Reassembler(768);
  private readonly valueListeners = new Set<Listener>();
  private readonly disconnectListeners = new Set<Listener>();

  constructor(
    private readonly handler: (request: Uint8Array) => Uint8Array | undefined,
    private readonly payload = 20,
  ) {}

  private readonly rx: GattCharacteristic = {
    writeValueWithResponse: async (value) => {
      this.inFlight += 1;
      this.maxConcurrentWrites = Math.max(this.maxConcurrentWrites, this.inFlight);
      await Promise.resolve();
      this.inFlight -= 1;
      if (this.failWrites || !this.connected) throw new DOMException("GATT operation failed", "NetworkError");
      const frame = new Uint8Array(ArrayBuffer.isView(value) ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value);
      this.events.push("write");
      this.written.push(frame);
      const message = this.requests.push(frame);
      if (!message) return;
      const answer = this.handler(message.bytes);
      if (answer) for (const out of fragment(message.id, answer, this.payload)) this.notify(out);
    },
    startNotifications: async () => undefined,
    stopNotifications: async () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };

  private readonly tx: GattCharacteristic = {
    writeValueWithResponse: async () => {
      throw new DOMException("not writable", "NotSupportedError");
    },
    startNotifications: async () => {
      this.events.push("notify-on");
      this.notifying = true;
    },
    stopNotifications: async () => {
      this.notifying = false;
    },
    addEventListener: (_type, listener) => void this.valueListeners.add(listener),
    removeEventListener: (_type, listener) => void this.valueListeners.delete(listener),
  };

  private readonly service: GattService = {
    getCharacteristic: async (uuid) => {
      if (uuid === RX_UUID) return this.events.push("rx"), this.rx;
      if (uuid === TX_UUID) return this.events.push("tx"), this.tx;
      throw new DOMException("no such characteristic", "NotFoundError");
    },
  };

  readonly gatt: GattServer = (() => {
    const device = this;
    return {
      get connected() {
        return device.connected;
      },
      connect: async () => {
        if (this.hangConnect) return new Promise<GattServer>(() => undefined);
        if (this.connectDelayMs > 0) {
          const aborts = this.aborts;
          await new Promise((resolve) => setTimeout(resolve, this.connectDelayMs));
          if (aborts !== this.aborts) throw new DOMException("The connection attempt was aborted.", "AbortError");
        }
        this.events.push("connect");
        this.connected = true;
        return this.gatt;
      },
      disconnect: () => {
        this.aborts += 1;
        if (!this.connected) return;
        this.events.push("disconnect");
        this.connected = false;
        this.notifying = false;
        for (const listener of [...this.disconnectListeners]) listener();
      },
      getPrimaryService: async (uuid: string) => {
        if (uuid !== SERVICE_UUID || !this.hasService) throw new DOMException("no such service", "NotFoundError");
        this.events.push("service");
        return this.service;
      },
    };
  })();

  get listening(): boolean {
    return this.valueListeners.size > 0;
  }

  /** One notification of TX; dropped unless the client enabled notifications. */
  notify(frame: Uint8Array): void {
    if (!this.notifying) return;
    this.value = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    Object.defineProperty(this.tx, "value", { value: this.value, configurable: true });
    for (const listener of [...this.valueListeners]) listener();
  }

  /** The device went away: out of range, reset or powered off. */
  drop(): void {
    this.gatt.disconnect();
  }

  addEventListener(_type: "gattserverdisconnected", listener: Listener): void {
    this.disconnectListeners.add(listener);
  }

  removeEventListener(_type: "gattserverdisconnected", listener: Listener): void {
    this.disconnectListeners.delete(listener);
  }
}
