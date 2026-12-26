const PULSE_MS = 100;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Restarts the chip into the application: EN is pulsed through RTS while the boot strap (DTR) stays released.
 *
 * Not `ESPLoader.after("hard_reset")`: in esptool-js 0.7.1 that only lowers RTS, which is low already after the
 * connect sequence, so the chip would stay in the ROM bootloader.
 *
 * Rejects when the pulse could not be started. A failure to end it is not one: a chip with native USB leaves the bus
 * as it restarts, and the port goes away with it.
 */
export async function pulseReset(port: Pick<SerialPort, "setSignals">): Promise<void> {
  await port.setSignals({ dataTerminalReady: false, requestToSend: true });
  await sleep(PULSE_MS);
  await port.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => undefined);
}
