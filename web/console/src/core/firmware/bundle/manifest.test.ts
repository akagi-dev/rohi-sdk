import Ajv2020 from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FlasherError } from "./errors";
import { parseManifest } from "./manifest";
import { encode, fixture, setPath } from "./testkit";

const cases: { name: string; base: string; set: Record<string, unknown>; error: string }[] = fixture("invalid-cases.json") as never;

describe("manifest", () => {
  it.each(["valid-urban-esp32c3.json", "valid-urban-esp32c6.json"])("accepts %s", (name) => {
    expect(parseManifest(encode(fixture(name))).target.product).toBe("altruist-urban");
  });

  it.each(cases)("rejects: $name", ({ base, set, error }) => {
    const manifest = fixture(base);
    for (const [path, value] of Object.entries(set)) setPath(manifest, path, value);
    expect(() => parseManifest(encode(manifest))).toThrowError(
      expect.objectContaining({ name: "FlasherError", code: error }),
    );
  });

  it("rejects non-JSON and non-UTF-8 input", () => {
    expect(() => parseManifest(new TextEncoder().encode("{"))).toThrow(FlasherError);
    expect(() => parseManifest(new Uint8Array([0xff, 0xfe]))).toThrow(FlasherError);
  });

  it("agrees with the JSON schema on the shared fixtures", () => {
    const schema = JSON.parse(readFileSync(new URL("../../../../schema/install-manifest.schema.json", import.meta.url), "utf8"));
    const validate = new Ajv2020({ strict: true }).compile(schema);
    for (const name of ["valid-urban-esp32c3.json", "valid-urban-esp32c6.json"]) expect(validate(fixture(name))).toBe(true);
    for (const c of cases.filter((x) => x.error === "manifest-malformed")) {
      const manifest = fixture(c.base);
      for (const [path, value] of Object.entries(c.set)) setPath(manifest, path, value);
      expect(validate(manifest), c.name).toBe(false);
    }
  });
});
