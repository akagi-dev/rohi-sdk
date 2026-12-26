import { CHIP_LABEL, ReleaseError, verifyImage, type Artifact, type Chip } from "./release";

/** What the installer needs from a connected ROM bootloader; implemented over esptool-js in `serial.ts`. */
export interface DeviceSession {
  /** Chip name as reported by the ROM, for example `ESP32-C3`. */
  chipName(): string;
  /** Detected flash size in bytes, if it could be read. */
  flashBytes(): Promise<number | undefined>;
  /** Secure Boot / Flash Encryption / secure download state, or `undefined` when it could not be read. */
  security(): Promise<{ secureBoot: boolean; flashEncryption: boolean; secureDownload: boolean } | undefined>;
  /** Writes the image at offset 0 and verifies the flash MD5. */
  write(image: Uint8Array, progress: (percent: number) => void): Promise<void>;
  reset(): Promise<void>;
}

export class InstallError extends Error {}

export type Stage = "inspect" | "write" | "reset" | "done";

const CHIP_BY_NAME: Record<string, Chip> = { "ESP32-C3": "esp32c3", "ESP32-C6": "esp32c6" };

/**
 * Installs one verified merged image at offset 0. Every check runs before the first write.
 * The write replaces the whole layout (bootloader, partition table, configuration, identity, logs).
 */
export async function install(
  device: DeviceSession,
  artifact: Artifact,
  image: Uint8Array,
  report: (stage: Stage, percent?: number) => void,
): Promise<void> {
  report("inspect");
  const info = verifyImage(artifact, image);
  const chip = CHIP_BY_NAME[device.chipName()];
  if (chip !== artifact.target) {
    throw new InstallError(`This device is ${device.chipName()}, but the selected firmware is for ${CHIP_LABEL[artifact.target]}.`);
  }
  const security = await device.security();
  if (!security) throw new InstallError("The chip security state could not be read, so the installation was not started.");
  if (security.secureBoot || security.flashEncryption || security.secureDownload) {
    throw new InstallError("Secure Boot, Flash Encryption or secure download mode is enabled; this chip cannot be installed from the browser.");
  }
  const flash = await device.flashBytes();
  if (flash === undefined) throw new InstallError("The flash size could not be detected, so the installation was not started.");
  if (flash < info.flashBytes) {
    throw new InstallError(`The device has ${flash >> 20} MB of flash; this firmware needs ${info.flashBytes >> 20} MB.`);
  }
  report("write", 0);
  await device.write(image, (percent) => report("write", percent));
  report("reset");
  await device.reset();
  report("done");
}

export { ReleaseError };
