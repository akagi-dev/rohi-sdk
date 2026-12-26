import { batch, computed, signal, type ReadonlySignal } from "@preact/signals";
import type { PortLease, SerialPorts } from "../serial/ports";
import { SupersededError, type SerialLogSource } from "../serial/source";
import type { Connection } from "./esptool";
import { install, InstallError, type Stage } from "./install";
import { NIGHTLY_URL, parseReleaseManifest, ReleaseError, verifyImage, type Artifact, type Chip, type ReleaseManifest } from "./release";

export type FlowState =
  | { kind: "loading-manifest" }
  | { kind: "no-release" }
  | { kind: "choosing" }
  | { kind: "downloading"; artifact: Artifact }
  | { kind: "ready"; artifact: Artifact; bytes: number }
  | { kind: "installing"; stage: "select" | Exclude<Stage, "done">; percent: number }
  /** Written and verified. `restarted` is false when the device could not be restarted from here. */
  | { kind: "done"; restarted: boolean }
  | { kind: "failed"; message: string };

export interface FlowOptions {
  fetch?: typeof fetch;
  /** Asks for a port and enters the ROM bootloader. The default loads esptool-js, which nothing else may do. */
  connect?: () => Promise<Connection>;
}

// The device re-enumerates after the reset, so its port takes a while to come back.
const BOOT_LOG_ATTEMPTS = 8;
const BOOT_LOG_RETRY_MS = 500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown): string => (error instanceof Error && error.message) || String(error);

/**
 * Whether a device build (`<platform>/<version>+<sha8>.<YYYYMMDD>`) was made from `commit`, or `undefined` when the
 * build string does not tell.
 */
export function isBuildOf(build: string, commit: string): boolean | undefined {
  const sha8 = /^[^/\s]+\/[^+\s]+\+([0-9a-f]{8})\.\d{8}$/.exec(build)?.[1];
  return sha8 === undefined ? undefined : commit.startsWith(sha8);
}

/**
 * The Firmware area: choose a release image, verify it, install it over USB. It knows nothing of a device session.
 *
 * `state` is the last thing that happened; `image` is what can be installed and outlives an install, so that a failed
 * one can be repeated.
 */
export class FirmwareFlow {
  private readonly _state = signal<FlowState>({ kind: "loading-manifest" });
  private readonly _manifest = signal<ReleaseManifest | null>(null);
  private readonly _image = signal<{ artifact: Artifact; image: Uint8Array } | null>(null);
  private readonly _firmware = signal("");
  private readonly _chip = signal<Chip | "">("");
  private readonly fetch: typeof fetch;
  private readonly connect: () => Promise<Connection>;
  private loading = false;
  /** Counts selections: a download that ends after a later one is dropped. */
  private selection = 0;

  readonly state: ReadonlySignal<FlowState> = this._state;
  readonly manifest: ReadonlySignal<ReleaseManifest | null> = this._manifest;
  readonly image: ReadonlySignal<{ artifact: Artifact; image: Uint8Array } | null> = this._image;
  readonly firmware: ReadonlySignal<string> = this._firmware;
  readonly chip: ReadonlySignal<Chip | ""> = this._chip;
  /** The user accepted the loss of all data. Given for one install of one image. */
  readonly consent = signal(false);
  /** An install runs, here or elsewhere in the app. */
  readonly busy: ReadonlySignal<boolean>;

  constructor(
    private readonly ports: SerialPorts,
    private readonly serial: SerialLogSource,
    options: FlowOptions = {},
  ) {
    this.fetch = options.fetch ?? ((...args) => fetch(...args));
    this.connect = options.connect ?? (async () => (await import("./esptool")).connect());
    this.busy = computed(() => this._state.value.kind === "installing" || ports.owner.value === "flasher");
  }

  /** Loads the nightly manifest, unless it is there already. */
  async start(): Promise<void> {
    if (this.loading || this._manifest.peek()) return;
    if (!(await this.loadManifest())) return;
    const [first, ...others] = this.firmwares();
    if (first && !others.length) await this.selectFirmware(first);
  }

  /**
   * Loads the manifest again and then the image that was selected. For a release that could not be read and for a
   * download that failed: the site may have published a newer release under the same file names meanwhile.
   */
  async retry(): Promise<void> {
    if (this.loading || this.busy.peek()) return;
    const firmware = this._firmware.peek();
    const chip = this._chip.peek();
    if (!(await this.loadManifest())) return;
    const firmwares = this.firmwares();
    if (!firmwares.includes(firmware)) return this.selectFirmware(firmwares.length === 1 ? firmwares[0]! : "");
    const chips = this.chips();
    await this.selectChip(chip && chips.includes(chip) ? chip : chips.length === 1 ? chips[0]! : "");
  }

  private async loadManifest(): Promise<boolean> {
    this.loading = true;
    this.selection += 1;
    batch(() => {
      this._image.value = null;
      this.consent.value = false;
      this._state.value = { kind: "loading-manifest" };
    });
    try {
      const manifest = parseReleaseManifest(await this.load("manifest.json", "manifest"));
      if (!manifest.artifacts.length) throw new ReleaseError("the release has no supported firmware");
      batch(() => {
        this._manifest.value = manifest;
        this._state.value = { kind: "choosing" };
      });
      return true;
    } catch {
      batch(() => {
        this._manifest.value = null;
        this._state.value = { kind: "no-release" };
      });
      return false;
    } finally {
      this.loading = false;
    }
  }

  firmwares(): string[] {
    return [...new Set(this._manifest.value?.artifacts.map((a) => a.firmware))];
  }

  /** The chips the selected firmware is published for. */
  chips(): Chip[] {
    return (this._manifest.value?.artifacts ?? []).filter((a) => a.firmware === this._firmware.value).map((a) => a.target);
  }

  selectFirmware(firmware: string): Promise<void> {
    if (this.busy.peek()) return Promise.resolve();
    this._firmware.value = firmware;
    const [first, ...others] = this.chips();
    return this.selectChip(first && !others.length ? first : "");
  }

  /** Downloads the image of the selected firmware for `chip` and verifies it. */
  async selectChip(chip: Chip | ""): Promise<void> {
    if (this.busy.peek()) return;
    const mine = ++this.selection;
    const manifest = this._manifest.peek();
    const artifact = manifest?.artifacts.find((a) => a.firmware === this._firmware.peek() && a.target === chip);
    batch(() => {
      this._chip.value = chip;
      this._image.value = null;
      this.consent.value = false;
      this._state.value = artifact ? { kind: "downloading", artifact } : { kind: "choosing" };
    });
    if (!manifest || !artifact) return;
    try {
      const image = await this.load(artifact.filename, manifest.commit);
      if (mine !== this.selection) return;
      verifyImage(artifact, image);
      batch(() => {
        this._image.value = { artifact, image };
        this._state.value = { kind: "ready", artifact, bytes: image.length };
      });
    } catch (error) {
      if (mine !== this.selection) return;
      this._state.value = { kind: "failed", message: `The firmware could not be loaded: ${errorText(error)}` };
    }
  }

  /**
   * Installs the verified image. Needs a user gesture, for the port dialog. The serial port goes from the monitor to the
   * installer before the device is opened, and back to the monitor, for the boot log, only after a successful install.
   */
  async install(): Promise<void> {
    const ready = this._image.peek();
    if (!ready || !this.consent.peek() || this.busy.peek()) return;
    this._state.value = { kind: "installing", stage: "select", percent: 0 };
    let lease: PortLease | undefined;
    let connection: Connection | undefined;
    let writing = false;
    // The write ended and the flash was compared with the image: only the restart is left.
    let verified = false;
    let result: FlowState;
    try {
      lease = await this.ports.acquire("flasher", async () => {});
      connection = await this.connect();
      await install(connection.session, ready.artifact, ready.image, (stage, percent = 0) => {
        if (stage === "done") return;
        if (stage === "write") writing = true;
        if (stage === "reset") verified = true;
        this._state.value = { kind: "installing", stage, percent: stage === "reset" ? 100 : percent };
      });
      result = { kind: "done", restarted: true };
    } catch (error) {
      result = verified ? { kind: "done", restarted: false } : { kind: "failed", message: failure(error, writing, connection !== undefined) };
    }
    // It fails when the device is gone, and then there is nothing left to close.
    await connection?.close().catch(() => undefined);
    lease?.release();
    batch(() => {
      this.consent.value = false;
      this._state.value = result;
    });
    if (connection && result.kind === "done") await this.showBootLog(connection.port);
  }

  private async showBootLog(port: SerialPort): Promise<void> {
    for (let attempt = 1; attempt <= BOOT_LOG_ATTEMPTS; attempt++) {
      // Another install, or the user opened the monitor meanwhile: leave the port alone.
      if (this.ports.owner.peek() === "flasher" || this.serial.state.peek() !== "closed") return;
      try {
        await this.serial.open(port);
      } catch (error) {
        // The user closed the monitor, or something else took the port: that is not "the port is not back yet".
        if (error instanceof SupersededError) return;
        if (attempt < BOOT_LOG_ATTEMPTS) await sleep(BOOT_LOG_RETRY_MS);
        continue;
      }
      try {
        await this.serial.reset();
        this.serial.note("-- Device reset --");
      } catch {
        this.serial.note("-- The device could not be reset from here. Press its RESET button. --");
      }
      return;
    }
    this.serial.note("-- The port could not be opened. Is another program using it? Press Open to retry. --");
  }

  private async load(file: string, version: string): Promise<Uint8Array> {
    const response = await this.fetch(`${NIGHTLY_URL}${file}?v=${version}`, { cache: "no-cache" });
    if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

function failure(error: unknown, writing: boolean, connected: boolean): string {
  if (writing) return `Installation failed: ${errorText(error)}\nThe device may not start until you install again.`;
  // The device was left in the ROM bootloader.
  if (connected) {
    const reason = error instanceof InstallError || error instanceof ReleaseError ? error.message : `Installation failed: ${errorText(error)}`;
    return `${reason}\nNothing was written. Press RESET or plug the device in again to restart it.`;
  }
  const name = error instanceof Error ? error.name : "";
  if (name === "NotFoundError") return "No device was selected.";
  // Loading the installer took longer than the browser lets a click open the dialog.
  if (name === "SecurityError") return "The browser did not open the device dialog. Press Connect and install again.";
  return `Installation failed: ${errorText(error)}\nNothing was written to the device.`;
}
