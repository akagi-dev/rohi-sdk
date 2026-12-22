import { ESPLoader, Transport } from "esptool-js";
import { md5 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { DeviceSession } from "./install";

const FLASH_BAUD = 460800;
const SIZES: Record<string, number> = { "1MB": 1, "2MB": 2, "4MB": 4, "8MB": 8, "16MB": 16 };

export interface Connection {
  session: DeviceSession;
  port: SerialPort;
  close(): Promise<void>;
}

export const webSerialSupported = (): boolean => isSecureContext && "serial" in navigator;

const popcountOdd = (n: number) => {
  let bits = 0;
  for (let v = n; v; v >>= 1) bits += v & 1;
  return bits % 2 === 1;
};

/** Asks the user to pick a port (needs a user gesture) and enters the ROM bootloader. */
export async function connect(): Promise<Connection> {
  const port = await navigator.serial.requestPort();
  const transport = new Transport(port, false);
  const loader = new ESPLoader({ transport, baudrate: FLASH_BAUD, romBaudrate: 115200 });
  try {
    await loader.main();
  } catch (error) {
    await transport.disconnect().catch(() => undefined);
    throw error;
  }
  const session: DeviceSession = {
    chipName: () => loader.chip.CHIP_NAME,
    async flashBytes() {
      const size = await loader.detectFlashSize();
      const mb = size ? SIZES[size] : undefined;
      return mb ? mb << 20 : undefined;
    },
    async security() {
      try {
        const info = await loader.getSecurityInfo();
        return {
          secureBoot: info.parsedFlags.SECURE_BOOT_EN,
          secureDownload: info.parsedFlags.SECURE_DOWNLOAD_ENABLE,
          flashEncryption: popcountOdd(info.flashCryptCnt),
        };
      } catch {
        return undefined;
      }
    },
    async write(image, progress) {
      await loader.writeFlash({
        fileArray: [{ data: image, address: 0 }],
        flashMode: "keep",
        flashFreq: "keep",
        flashSize: "keep",
        eraseAll: false,
        compress: true,
        reportProgress: (_index, written, total) => progress(total ? Math.floor((written / total) * 100) : 0),
        calculateMD5Hash: (data) => bytesToHex(md5(data)),
      });
    },
    reset: () => loader.after("hard_reset"),
  };
  return { session, port, close: () => transport.disconnect() };
}
