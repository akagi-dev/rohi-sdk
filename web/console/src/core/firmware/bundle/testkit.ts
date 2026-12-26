import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { readFileSync } from "node:fs";
import { firmwareMessage, manifestMessage, type Assets } from "./verify";

export const fixture = (name: string): Record<string, any> =>
  JSON.parse(readFileSync(new URL(`../../../../fixtures/${name}`, import.meta.url), "utf8"));

// A fixed key for tests only; it signs nothing real.
export const secret = new Uint8Array(32).map((_, i) => i + 1);
export const publicKey = ed25519.getPublicKey(secret);
export const otherKey = ed25519.getPublicKey(new Uint8Array(32).map((_, i) => 100 + i));

export const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

export function setPath(root: any, path: string, value: unknown): void {
  const parts = path.split(".");
  let at = root;
  for (const part of parts.slice(0, -1)) at = at[part];
  at[parts[parts.length - 1]!] = value;
}

/** A complete signed bundle for a fixture manifest: asset bytes follow the manifest sizes. */
export function bundle(name = "valid-urban-esp32c3.json") {
  const manifest = fixture(name);
  const assets = new Map<string, Uint8Array>();
  for (const c of manifest.components) {
    const data = new Uint8Array(c.size).map((_, i) => (i * 7 + c.offset) & 0xff);
    assets.set(c.file, data);
    c.sha256 = bytesToHex(sha256(data));
    if (c.role === "app") {
      const sig = ed25519.sign(firmwareMessage(data), secret);
      assets.set(manifest.firmware.signature.file, sig);
      manifest.firmware.signature.sha256 = bytesToHex(sha256(sig));
    }
  }
  const bytes = encode(manifest);
  const signature = ed25519.sign(manifestMessage(bytes), secret);
  return { manifest, bytes, signature, assets: assets as Assets & Map<string, Uint8Array> };
}

export function resign(manifest: unknown) {
  const bytes = encode(manifest);
  return { bytes, signature: ed25519.sign(manifestMessage(bytes), secret) };
}

/** Returns a copy with one bit of the byte at `index` flipped. */
export function flip(data: Uint8Array, index: number): Uint8Array {
  const copy = data.slice();
  copy[index] = copy[index]! ^ 1;
  return copy;
}
