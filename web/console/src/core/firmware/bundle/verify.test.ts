import { describe, expect, it } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { bundle, flip, otherKey, publicKey, resign } from "./testkit";
import { verifyBundle, verifySignedManifest } from "./verify";

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e: any) {
    return e.code;
  }
  return undefined;
};

describe("signed manifest", () => {
  it("accepts a valid signature", () => {
    const b = bundle();
    expect(verifySignedManifest(b.bytes, b.signature, publicKey).release.commit).toHaveLength(40);
  });

  it("fails closed on a missing, wrong or tampered signature", () => {
    const b = bundle();
    expect(code(() => verifySignedManifest(b.bytes, undefined, publicKey))).toBe("manifest-unsigned");
    expect(code(() => verifySignedManifest(b.bytes, b.signature, otherKey))).toBe("manifest-signature");
    expect(code(() => verifySignedManifest(b.bytes, b.signature.slice(1), publicKey))).toBe("manifest-signature");
    const tampered = flip(b.bytes, b.bytes.length - 3);
    expect(code(() => verifySignedManifest(tampered, b.signature, publicKey))).toBe("manifest-signature");
  });

  it("does not accept a firmware signature as a manifest signature", () => {
    const b = bundle();
    const fw = b.assets.get(b.manifest.firmware.signature.file)!;
    expect(code(() => verifySignedManifest(b.bytes, fw, publicKey))).toBe("manifest-signature");
  });
});

describe("bundle", () => {
  const verified = (b = bundle()) => verifySignedManifest(b.bytes, b.signature, publicKey);

  it("accepts a complete bundle", () => {
    const b = bundle();
    expect(() => verifyBundle(verified(b), b.assets, publicKey)).not.toThrow();
  });

  it("rejects a missing, resized or modified asset", () => {
    for (const mutate of [
      (a: Map<string, Uint8Array>, f: string) => a.delete(f),
      (a: Map<string, Uint8Array>, f: string) => a.set(f, a.get(f)!.slice(1)),
      (a: Map<string, Uint8Array>, f: string) => a.set(f, flip(a.get(f)!, 0)),
    ]) {
      const b = bundle();
      mutate(b.assets, b.manifest.components[0].file);
      expect(code(() => verifyBundle(verified(b), b.assets, publicKey))).toBe("asset-mismatch");
    }
  });

  it("rejects a firmware signed by another key even with a matching digest", () => {
    const b = bundle();
    expect(code(() => verifyBundle(verified(b), b.assets, otherKey))).toBe("firmware-signature");
  });

  it("rejects an image whose digest the manifest vouches for but the firmware signature does not cover", () => {
    const b = bundle();
    const app = b.manifest.components.find((c: any) => c.role === "app");
    const image = flip(b.assets.get(app.file)!, 10);
    b.assets.set(app.file, image);
    app.sha256 = bytesToHex(sha256(image));
    const signed = resign(b.manifest);
    const manifest = verifySignedManifest(signed.bytes, signed.signature, publicKey);
    expect(code(() => verifyBundle(manifest, b.assets, publicKey))).toBe("firmware-signature");
  });
});
