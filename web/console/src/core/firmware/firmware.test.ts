import { describe, expect, it } from "vitest";
import { install, InstallError, type DeviceSession } from "./install";
import { inspectImage, parseReleaseManifest, ReleaseError, verifyImage } from "./release";
import { artifactOf, fakeRom, image } from "./testkit";

const manifestBytes = (patch: (m: any) => void = () => {}) => {
  const m: any = {
    commit: "7ea7a40312e1966d0eb23b112accb7e8c818d291",
    built_at: "2026-12-22T05:26:46.314Z",
    workflow_run: "https://github.com/akagi-dev/rohi-sdk/actions/runs/1",
    artifacts: [
      { firmware: "altruist-urban", target: "esp32c3", filename: "altruist-urban-esp32c3.bin", size: 1694976, sha256: "a".repeat(64) },
      { firmware: "altruist-insight", target: "esp32c6", filename: "altruist-insight-esp32c6.bin", size: 2799168, sha256: "b".repeat(64) },
      { firmware: "other", target: "esp32c3", filename: "x", size: 1, sha256: "c" },
    ],
  };
  patch(m);
  return new TextEncoder().encode(JSON.stringify(m));
};

describe("release manifest", () => {
  it("parses the published layout and ignores unknown firmware", () => {
    const m = parseReleaseManifest(manifestBytes());
    expect(m.artifacts.map((a) => a.filename)).toEqual(["altruist-urban-esp32c3.bin", "altruist-insight-esp32c6.bin"]);
  });

  it.each<[string, (m: any) => void]>([
    ["bad commit", (m) => (m.commit = "nightly")],
    ["foreign workflow run", (m) => (m.workflow_run = "https://example.com/run")],
    ["path in file name", (m) => (m.artifacts[0].filename = "../x.bin")],
    ["bad digest", (m) => (m.artifacts[0].sha256 = "zz")],
    ["duplicate artifact", (m) => m.artifacts.push({ ...m.artifacts[0] })],
    ["tiny size", (m) => (m.artifacts[0].size = 10)],
  ])("rejects %s", (_name, patch) => {
    expect(() => parseReleaseManifest(manifestBytes(patch))).toThrow(ReleaseError);
  });
});

describe("image checks", () => {
  it("reads chip and flash size from the header", () => {
    expect(inspectImage(image("esp32c3", 4))).toEqual({ chip: "esp32c3", flashBytes: 4 << 20 });
    expect(inspectImage(image("esp32c6", 8))).toEqual({ chip: "esp32c6", flashBytes: 8 << 20 });
  });

  it("rejects non-images and unknown chips", () => {
    expect(() => inspectImage(new Uint8Array(64))).toThrow(ReleaseError);
    const other = image("esp32c3", 4);
    other[12] = 9;
    expect(() => inspectImage(other)).toThrow(ReleaseError);
  });

  it("verifies size, digest and chip", () => {
    const data = image("esp32c3", 4);
    expect(verifyImage(artifactOf(data, "esp32c3"), data).chip).toBe("esp32c3");
    expect(() => verifyImage(artifactOf(data, "esp32c6"), data)).toThrow(/another chip/);
    const damaged = data.slice();
    damaged[100] = damaged[100]! ^ 1;
    expect(() => verifyImage(artifactOf(data, "esp32c3"), damaged)).toThrow(/digest/);
    expect(() => verifyImage(artifactOf(data, "esp32c3"), data.slice(1))).toThrow(/size/);
  });
});

describe("install", () => {
  const data = image("esp32c3", 4);
  const artifact = artifactOf(data, "esp32c3");
  const run = (d: DeviceSession, a = artifact, bytes = data) => install(d, a, bytes, () => {});

  it("writes then resets a matching device", async () => {
    const { session, calls } = fakeRom();
    const stages: string[] = [];
    await install(session, artifact, data, (s) => stages.push(s));
    expect(calls).toEqual([`write ${data.length}`, "reset"]);
    expect(stages).toEqual(["inspect", "write", "write", "reset", "done"]);
  });

  it.each([
    ["another chip", { chip: "ESP32-C6" }],
    ["unreadable security state", { security: undefined }],
    ["secure boot", { security: { secureBoot: true, flashEncryption: false, secureDownload: false } }],
    ["flash encryption", { security: { secureBoot: false, flashEncryption: true, secureDownload: false } }],
    ["secure download", { security: { secureBoot: false, flashEncryption: false, secureDownload: true } }],
    ["unknown flash size", { flash: undefined }],
    ["too little flash", { flash: 2 << 20 }],
  ])("refuses %s before any write", async (_name, over) => {
    const { session, calls } = fakeRom(over);
    await expect(run(session)).rejects.toThrow(InstallError);
    expect(calls).toEqual([]);
  });

  it("refuses a damaged image before touching the device", async () => {
    const { session, calls } = fakeRom();
    const damaged = data.slice();
    damaged[50] = damaged[50]! ^ 1;
    await expect(run(session, artifact, damaged)).rejects.toThrow(ReleaseError);
    expect(calls).toEqual([]);
  });
});
