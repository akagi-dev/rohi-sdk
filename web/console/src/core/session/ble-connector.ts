import { BleError, bleSupport, chooseDevice, openBle } from "../transport/ble";
import type { Connector } from "./session";

/** The control transport of the application: Web Bluetooth, open (no pairing, no encryption) in the current firmware. */
export function bleConnector(): Connector {
  return {
    transport: "BLE",
    secure: false,
    async choose() {
      const support = bleSupport();
      if (!support.ok) throw new BleError(support.message, "unsupported");
      try {
        const device = await chooseDevice(support.bluetooth);
        return { name: device.name ?? "", open: (signal) => openBle(device, undefined, signal) };
      } catch (error) {
        if (error instanceof BleError && error.kind === "cancelled") return null;
        throw error;
      }
    },
  };
}
