import type { Channel } from "../control/client";
import { DEFAULT_WRITE_PAYLOAD, fragment, Reassembler } from "./ble-frame";

/** GATT identifiers of the ROHI Control Service (`crates/control-ble/src/uuid.rs`). */
export const SERVICE_UUID = "726f6869-0001-4d00-8000-636f6e74726f";
/** The browser writes request frames here. */
export const RX_UUID = "726f6869-0002-4d00-8000-636f6e74726f";
/** The device notifies response frames here. */
export const TX_UUID = "726f6869-0003-4d00-8000-636f6e74726f";

/** Largest encoded `Response` (`rohi_control_proto::limits::MAX_RESPONSE_LEN`). */
export const MAX_RESPONSE_LEN = 2048;

export type BleFailure = "unsupported" | "unavailable" | "cancelled" | "denied" | "unreachable" | "no-service" | "timeout";

export class BleError extends Error {
  constructor(
    message: string,
    readonly kind: BleFailure,
  ) {
    super(message);
    this.name = "BleError";
  }
}

// The part of Web Bluetooth the transport uses, so that tests can stand in for a device.
export interface GattCharacteristic {
  readonly value?: DataView | null;
  writeValueWithResponse(value: BufferSource): Promise<void>;
  startNotifications(): Promise<unknown>;
  stopNotifications(): Promise<unknown>;
  addEventListener(type: "characteristicvaluechanged", listener: () => void): void;
  removeEventListener(type: "characteristicvaluechanged", listener: () => void): void;
}
export interface GattService {
  getCharacteristic(uuid: string): Promise<GattCharacteristic>;
}
export interface GattServer {
  readonly connected: boolean;
  connect(): Promise<GattServer>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<GattService>;
}
export interface GattDevice {
  readonly name?: string | null;
  readonly gatt?: GattServer | null;
  addEventListener(type: "gattserverdisconnected", listener: () => void): void;
  removeEventListener(type: "gattserverdisconnected", listener: () => void): void;
}
export interface BluetoothLike {
  getAvailability?(): Promise<boolean>;
  requestDevice(options: { filters: { services: string[] }[] }): Promise<GattDevice>;
}

export type BleSupport = { ok: true; bluetooth: BluetoothLike } | { ok: false; message: string };

/** Whether this page can use Web Bluetooth at all, and why not. */
export function bleSupport(
  env: { isSecureContext?: boolean; navigator?: { bluetooth?: unknown } } = globalThis as never,
): BleSupport {
  if (env.isSecureContext === false) {
    return { ok: false, message: "Bluetooth needs a secure page: open the Console over HTTPS or from localhost." };
  }
  const bluetooth = env.navigator?.bluetooth as BluetoothLike | undefined;
  if (!bluetooth) {
    return {
      ok: false,
      message: "This browser has no Web Bluetooth. Use a current Chrome or Edge on desktop or Android; Firefox and Safari do not support it.",
    };
  }
  return { ok: true, bluetooth };
}

const errorName = (error: unknown): string => (typeof error === "object" && error !== null && "name" in error ? String(error.name) : "");

/**
 * Opens the browser chooser, filtered to devices that advertise the ROHI Control Service. Needs a user gesture: the
 * browser shows the devices and the user picks one; the page never sees the others.
 */
export async function chooseDevice(bluetooth: BluetoothLike): Promise<GattDevice> {
  if (bluetooth.getAvailability && !(await bluetooth.getAvailability().catch(() => true))) {
    throw new BleError("Bluetooth is turned off or this computer has no Bluetooth adapter.", "unavailable");
  }
  try {
    return await bluetooth.requestDevice({ filters: [{ services: [SERVICE_UUID] }] });
  } catch (error) {
    const name = errorName(error);
    if (name === "NotFoundError") throw new BleError("No device was selected.", "cancelled");
    if (name === "SecurityError" || name === "NotAllowedError") {
      throw new BleError("The browser did not allow Bluetooth for this page. Check the site permissions.", "denied");
    }
    throw new BleError(`The device chooser failed: ${error instanceof Error ? error.message : String(error)}`, "unavailable");
  }
}

function within<T>(work: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new BleError("The device did not answer in time. Move closer and try again.", "timeout"));
    }, ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface BleChannel extends Channel {
  /** Advertised name of the device, when the browser reports one. */
  readonly name: string;
}

/**
 * Connects to a chosen device and returns a message channel over its control service.
 *
 * The characteristics are discovered on every connection and notifications are enabled before anything is written.
 * A request is cut into 20-byte frames, each written with response and in order; response frames are reassembled, and
 * a message that answers an earlier, abandoned request is dropped. The link has no pairing and no encryption.
 *
 * `signal` gives the attempt up: the device is disconnected at that moment and never touched by this attempt again,
 * because a later attempt may be using the same device by the time this one notices.
 */
export async function openBle(device: GattDevice, timeoutMs = 15_000, signal?: AbortSignal): Promise<BleChannel> {
  if (!device.gatt) throw new BleError("This device cannot be connected from the browser.", "unreachable");
  const gatt: GattServer = device.gatt;
  const cancelled = () => new BleError("The connection attempt was cancelled.", "cancelled");
  if (signal?.aborted) throw cancelled();
  /** Disconnects, unless the attempt was given up: then the device is no longer this attempt's to disconnect. */
  const drop = (): void => {
    if (!signal?.aborted) gatt.disconnect();
  };
  const abandon = (): void => gatt.disconnect();
  signal?.addEventListener("abort", abandon, { once: true });
  const live = <T,>(value: T): T => {
    if (signal?.aborted) throw cancelled();
    return value;
  };

  let rx: GattCharacteristic;
  let tx: GattCharacteristic;
  try {
    const discovered = await within(
      (async () => {
        const server = live(await gatt.connect());
        const service = live(await server.getPrimaryService(SERVICE_UUID));
        return live(await Promise.all([service.getCharacteristic(RX_UUID), service.getCharacteristic(TX_UUID)]));
      })(),
      timeoutMs,
      drop,
    );
    [rx, tx] = discovered;
  } catch (error) {
    signal?.removeEventListener("abort", abandon);
    drop();
    if (signal?.aborted) throw cancelled();
    if (error instanceof BleError) throw error;
    if (errorName(error) === "NotFoundError") {
      throw new BleError("This device does not offer the ROHI control service. Is it running ROHI firmware?", "no-service");
    }
    throw new BleError("Could not connect. Is the device in range, powered, and not connected to another client?", "unreachable");
  }

  const assembler = new Reassembler(MAX_RESPONSE_LEN);
  let messageId = 0;
  let sent = -1;
  let writes: Promise<void> = Promise.resolve();
  let ended = false;
  // Given up while the notifications were being enabled: the abort disconnected already.
  let abandoned = false;

  const channel: BleChannel = {
    name: device.name ?? "",
    onmessage: null,
    onclose: null,
    send(data) {
      const id = messageId;
      messageId = (messageId + 1) & 0xff;
      // Throws for a message that cannot be framed, before anything is written.
      const frames = fragment(id, data, DEFAULT_WRITE_PAYLOAD);
      sent = id;
      // A partial response of an abandoned request must not be completed by frames of this one.
      assembler.reset();
      writes = writes.then(async () => {
        for (const frame of frames) {
          if (ended) return;
          await rx.writeValueWithResponse(frame as Uint8Array<ArrayBuffer>);
        }
      });
      writes = writes.catch(() => end("Bluetooth write failed: the device is out of range or disconnected"));
    },
    close() {
      end("");
    },
  };

  const receive = (): void => {
    const view = tx.value;
    if (!view || ended) return;
    let message;
    try {
      message = assembler.push(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    } catch {
      // A broken or stray frame is not an answer: the request it belonged to times out.
      return;
    }
    if (message && message.id === sent) channel.onmessage?.(message.bytes);
  };
  const lost = (): void => end("The device disconnected");

  function end(reason: string): void {
    if (ended) return;
    ended = true;
    assembler.reset();
    tx.removeEventListener("characteristicvaluechanged", receive);
    device.removeEventListener("gattserverdisconnected", lost);
    signal?.removeEventListener("abort", abandon);
    if (gatt.connected && !abandoned) {
      void tx.stopNotifications().catch(() => undefined);
      gatt.disconnect();
    }
    channel.onclose?.(reason);
  }

  device.addEventListener("gattserverdisconnected", lost);
  tx.addEventListener("characteristicvaluechanged", receive);
  try {
    await within(tx.startNotifications(), timeoutMs, () => undefined);
  } catch (error) {
    abandoned = signal?.aborted === true;
    end("");
    if (abandoned) throw cancelled();
    if (error instanceof BleError) throw error;
    throw new BleError("The device refused notifications of its control service.", "unreachable");
  }
  if (signal?.aborted) {
    abandoned = true;
    end("");
    throw cancelled();
  }
  if (ended) throw new BleError("The device disconnected while connecting.", "unreachable");
  // From here on the channel owns the link: `close()` ends it.
  signal?.removeEventListener("abort", abandon);
  return channel;
}
