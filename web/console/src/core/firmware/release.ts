import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/**
 * MVP source: the unsigned development images of the `nightly` release (`manifest.json` written by
 * `.github/scripts/nightly.js`). The digests only detect a damaged or mismatched download; they do not
 * authenticate the build. Signed bundles are the later, authenticated path (see `./bundle`).
 */
export type Chip = "esp32c3" | "esp32c6";

export interface Artifact {
  firmware: string;
  target: Chip;
  filename: string;
  size: number;
  sha256: string;
}

export interface ReleaseManifest {
  commit: string;
  built_at: string;
  workflow_run: string;
  artifacts: Artifact[];
}

export interface ImageInfo {
  chip: Chip;
  flashBytes: number;
}

/** Where the site build stages the nightly images (`scripts/fetch-nightly.mjs`): the same origin, so no CORS. */
export const NIGHTLY_URL = "/flasher/firmware/nightly/";

export const CHIP_LABEL: Record<Chip, string> = { esp32c3: "ESP32-C3", esp32c6: "ESP32-C6" };
export const FIRMWARE_TITLE: Record<string, string> = {
  "altruist-urban": "Altruist Urban",
  "altruist-insight": "Altruist Insight",
};
// ESP image extended header chip ids.
const CHIP_ID: Record<number, Chip> = { 5: "esp32c3", 13: "esp32c6" };
const FLASH_CODE: Record<number, number> = { 0: 1, 1: 2, 2: 4, 3: 8, 4: 16 };
const MAX_IMAGE = 16 << 20;

export class ReleaseError extends Error {}

function fail(message: string): never {
  throw new ReleaseError(message);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${what} must be an object`);
  return value as Record<string, unknown>;
}

/** Parses the release `manifest.json`; artifacts of unknown firmware or chips are ignored. */
export function parseReleaseManifest(bytes: Uint8Array): ReleaseManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("the release manifest is not valid JSON");
  }
  const m = record(raw, "manifest");
  if (typeof m.commit !== "string" || !/^[0-9a-f]{40}$/.test(m.commit)) fail("the release manifest has no valid commit");
  if (typeof m.built_at !== "string" || m.built_at.length > 40) fail("the release manifest has no build time");
  if (typeof m.workflow_run !== "string" || !m.workflow_run.startsWith("https://github.com/akagi-dev/rohi-sdk/actions/runs/")) {
    fail("the release manifest has no valid workflow run");
  }
  if (!Array.isArray(m.artifacts)) fail("the release manifest has no artifacts");
  const artifacts: Artifact[] = [];
  const seen = new Set<string>();
  for (const item of m.artifacts) {
    const a = record(item, "artifact");
    if (typeof a.firmware !== "string" || !(a.firmware in FIRMWARE_TITLE)) continue;
    if (a.target !== "esp32c3" && a.target !== "esp32c6") continue;
    const name = `${a.firmware}-${a.target}.bin`;
    if (a.filename !== name) fail(`unexpected artifact file name ${String(a.filename)}`);
    if (typeof a.size !== "number" || !Number.isSafeInteger(a.size) || a.size < 0x10000 || a.size > MAX_IMAGE) fail(`${name} has an invalid size`);
    if (typeof a.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.sha256)) fail(`${name} has an invalid digest`);
    if (seen.has(name)) fail(`${name} is listed twice`);
    seen.add(name);
    artifacts.push({ firmware: a.firmware, target: a.target, filename: name, size: a.size, sha256: a.sha256 });
  }
  return { commit: m.commit, built_at: m.built_at, workflow_run: m.workflow_run, artifacts };
}

/** Reads the chip and the flash size the merged image was built for from its bootloader header. */
export function inspectImage(image: Uint8Array): ImageInfo {
  if (image.length < 24 || image[0] !== 0xe9) fail("the file is not an ESP flash image");
  const chip = CHIP_ID[image[12]! | (image[13]! << 8)];
  if (!chip) fail("the image is built for an unsupported chip");
  const flash = FLASH_CODE[image[3]! >> 4];
  if (!flash) fail("the image has an unsupported flash size");
  return { chip, flashBytes: flash << 20 };
}

/** Checks a downloaded image against its manifest entry and its own header. */
export function verifyImage(artifact: Artifact, image: Uint8Array): ImageInfo {
  if (image.length !== artifact.size) fail(`${artifact.filename} has the wrong size`);
  if (bytesToHex(sha256(image)) !== artifact.sha256) fail(`${artifact.filename} does not match the release digest`);
  const info = inspectImage(image);
  if (info.chip !== artifact.target) fail(`${artifact.filename} is built for another chip`);
  if (image.length > info.flashBytes) fail(`${artifact.filename} is larger than its flash size`);
  return info;
}
