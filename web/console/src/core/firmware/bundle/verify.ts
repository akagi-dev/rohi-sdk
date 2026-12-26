import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { fail } from "./errors";
import { parseManifest, type Manifest } from "./manifest";

const enc = new TextEncoder();
const MANIFEST_DOMAIN = enc.encode("ROHI-INSTALL-MANIFEST-V1");
const FIRMWARE_DOMAIN = enc.encode("ROHI-FIRMWARE-SHA256-V1");
const SIGNATURE_LEN = 64;

function message(domain: Uint8Array, data: Uint8Array): Uint8Array {
  const digest = sha256(data);
  const out = new Uint8Array(domain.length + digest.length);
  out.set(domain);
  out.set(digest, domain.length);
  return out;
}

export const manifestMessage = (manifest: Uint8Array) => message(MANIFEST_DOMAIN, manifest);
export const firmwareMessage = (firmware: Uint8Array) => message(FIRMWARE_DOMAIN, firmware);

function verifyEd25519(signature: Uint8Array, msg: Uint8Array, key: Uint8Array): boolean {
  if (signature.length !== SIGNATURE_LEN || key.length !== 32) return false;
  try {
    return ed25519.verify(signature, msg, key);
  } catch {
    return false;
  }
}

/** Verifies the signature over the exact downloaded bytes before anything is parsed. */
export function verifySignedManifest(bytes: Uint8Array, signature: Uint8Array | undefined, publicKey: Uint8Array): Manifest {
  if (!signature) fail("manifest-unsigned", "the install manifest has no signature");
  if (!verifyEd25519(signature, manifestMessage(bytes), publicKey)) {
    fail("manifest-signature", "the install manifest signature is invalid");
  }
  return parseManifest(bytes);
}

/** Every asset file named by the manifest, keyed by file name. */
export type Assets = ReadonlyMap<string, Uint8Array>;

export function requiredFiles(manifest: Manifest): string[] {
  return [...manifest.components.map((c) => c.file), manifest.firmware.signature.file];
}

/** Checks sizes and digests of all assets, then the independent OTA firmware signature. */
export function verifyBundle(manifest: Manifest, assets: Assets, publicKey: Uint8Array): void {
  const get = (file: string) => assets.get(file) ?? fail("asset-mismatch", `${file} is missing`);
  for (const c of manifest.components) {
    const data = get(c.file);
    if (data.length !== c.size) fail("asset-mismatch", `${c.file} has the wrong size`);
    if (bytesToHex(sha256(data)) !== c.sha256) fail("asset-mismatch", `${c.file} does not match its digest`);
  }
  const sigFile = manifest.firmware.signature;
  const sig = get(sigFile.file);
  if (sig.length !== SIGNATURE_LEN) fail("asset-mismatch", `${sigFile.file} has the wrong size`);
  if (bytesToHex(sha256(sig)) !== sigFile.sha256) fail("asset-mismatch", `${sigFile.file} does not match its digest`);

  const app = manifest.components.find((c) => c.role === "app");
  if (!app) fail("layout-invalid", "missing app component");
  if (!verifyEd25519(sig, firmwareMessage(get(app.file)), publicKey)) {
    fail("firmware-signature", "the firmware signature is invalid");
  }
  const slot = manifest.partitions.find((p) => p.offset === app.offset);
  if (!slot || app.size > slot.size) fail("layout-invalid", "the application does not fit its slot");
}
