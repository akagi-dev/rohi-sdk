import { describe, expect, it } from "vitest";
import { pulseReset } from "./reset";

function recorder(fail?: (call: number) => boolean) {
  const signals: SerialOutputSignals[] = [];
  return {
    signals,
    port: {
      async setSignals(next: SerialOutputSignals) {
        signals.push(next);
        if (fail?.(signals.length)) throw new DOMException("The device has been lost.", "NetworkError");
      },
    },
  };
}

describe("pulseReset", () => {
  it("pulses EN through RTS with the boot strap released", async () => {
    const { port, signals } = recorder();
    await pulseReset(port);
    expect(signals).toEqual([
      { dataTerminalReady: false, requestToSend: true },
      { dataTerminalReady: false, requestToSend: false },
    ]);
  });

  it("fails when the pulse cannot be started", async () => {
    const { port } = recorder((call) => call === 1);
    await expect(pulseReset(port)).rejects.toThrow("lost");
  });

  it("takes a port that goes away during the pulse as a restart", async () => {
    const { port, signals } = recorder((call) => call === 2);
    await pulseReset(port);
    expect(signals).toHaveLength(2);
  });
});
