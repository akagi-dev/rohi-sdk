import { md5 } from "@noble/hashes/legacy.js";
import { describe, expect, it } from "vitest";
import { classifyLayout, parsePartitionTable } from "./layout";
import { parseManifest, type Manifest, type Partition } from "./manifest";
import { plan, type DeviceState } from "./planner";
import { encode, fixture, flip } from "./testkit";

const manifest = (name = "valid-urban-esp32c3.json"): Manifest => parseManifest(encode(fixture(name)));

const device = (m: Manifest, over: Partial<DeviceState> = {}): DeviceState => ({
  chip: m.target.chip,
  flashSize: m.target.flash_size,
  layout: { kind: "blank" },
  restricted: { downloadDisabled: false, secureBoot: false, flashEncryption: false },
  bootloader: "unknown",
  partitionTable: "unknown",
  ...over,
});

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e: any) {
    return e.code;
  }
  return undefined;
};

function table(parts: Partition[]): Uint8Array {
  const sector = new Uint8Array(0x1000).fill(0xff);
  const view = new DataView(sector.buffer);
  parts.forEach((p, i) => {
    const at = i * 32;
    sector.fill(0, at, at + 32);
    view.setUint16(at, 0x50aa, true);
    sector[at + 2] = p.type === "app" ? 0 : 1;
    sector[at + 3] = { factory: 0, ota_0: 0x10, ota_1: 0x11, ota: 0, phy: 1, nvs: 2, undefined: 0x81 }[p.subtype]!;
    view.setUint32(at + 4, p.offset, true);
    view.setUint32(at + 8, p.size, true);
    sector.set(new TextEncoder().encode(p.name), at + 12);
  });
  const end = parts.length * 32;
  sector.fill(0xff, end, end + 32);
  view.setUint16(end, 0xebeb, true);
  sector.set(md5(sector.subarray(0, end)), end + 16);
  return sector;
}

describe("layout", () => {
  it("classifies blank, supported, legacy and unknown tables", () => {
    const m = manifest();
    const legacy = m.legacy_layouts!;
    const classify = (t: Uint8Array) => classifyLayout(parsePartitionTable(t), m.partitions, legacy).kind;
    expect(classify(new Uint8Array(0x1000).fill(0xff))).toBe("blank");
    expect(classify(table(m.partitions))).toBe("supported");
    expect(classify(table(legacy[0]!.partitions))).toBe("legacy");
    expect(classify(table(m.partitions.slice(1)))).toBe("unknown");
  });

  it("rejects a corrupt table or a bad checksum", () => {
    const t = table(manifest().partitions);
    const bad = flip(t, 12);
    expect(code(() => parsePartitionTable(bad))).toBe("device-unsupported");
    const noMd5 = t.slice();
    noMd5[manifest().partitions.length * 32] = 0xff;
    expect(code(() => parsePartitionTable(noMd5))).toBe("device-unsupported");
    const partiallyErased = new Uint8Array(0x1000).fill(0xff);
    partiallyErased[0xfff] = 0;
    expect(code(() => parsePartitionTable(partiallyErased))).toBe("device-unsupported");
    expect(code(() => parsePartitionTable(new Uint8Array(0xfff).fill(0xff)))).toBe("device-unsupported");
  });
});

describe("planner", () => {
  it("plans a fresh install with the bootloader written last", () => {
    const m = manifest();
    const p = plan(m, device(m), "install");
    const writes = p.steps.filter((s) => s.action === "write").map((s) => s.name);
    expect(writes).toEqual(["app", "otadata", "partition-table", "bootloader"]);
    expect(p.steps.filter((s) => s.action === "preserve").map((s) => s.name)).toEqual(m.preserve);
    expect(p.erased).toEqual([]);
    expect(p.steps.find((s) => s.name === "app")!.extraConfirmation).toBe(false);
    expect(p.steps.find((s) => s.name === "bootloader")!.extraConfirmation).toBe(true);
  });

  it("never writes outside the manifest or into a preserved partition", () => {
    for (const name of ["valid-urban-esp32c3.json", "valid-urban-esp32c6.json"]) {
      const m = manifest(name);
      const p = plan(m, device(m), "install");
      const kept = m.partitions.filter((x) => m.preserve.includes(x.name));
      for (const s of p.steps.filter((x) => x.action !== "preserve")) {
        expect(s.offset + s.length).toBeLessThanOrEqual(m.target.flash_size);
        for (const k of kept) expect(s.offset < k.offset + k.size && k.offset < s.offset + s.length).toBe(false);
      }
      expect(p.steps.some((s) => s.length === m.target.flash_size)).toBe(false);
    }
  });

  it("refuses a mismatching chip or flash size", () => {
    const m = manifest();
    expect(code(() => plan(m, device(m, { chip: "esp32c6" }), "install"))).toBe("target-mismatch");
    expect(code(() => plan(m, device(m, { flashSize: 8 << 20 }), "install"))).toBe("target-mismatch");
  });

  it("refuses restricted devices", () => {
    const m = manifest();
    for (const key of ["secureBoot", "flashEncryption", "downloadDisabled"] as const) {
      const restricted = { downloadDisabled: false, secureBoot: false, flashEncryption: false, [key]: true };
      expect(code(() => plan(m, device(m, { restricted }), "install"))).toBe("device-unsupported");
    }
  });

  it("refuses an install on a non-blank device and a recovery on a blank or unknown one", () => {
    const m = manifest();
    for (const layout of [{ kind: "supported" }, { kind: "legacy", id: "x" }, { kind: "unknown", reason: "x" }] as const) {
      expect(code(() => plan(m, device(m, { layout }), "install"))).toBe("plan-refused");
    }
    for (const layout of [{ kind: "blank" }, { kind: "legacy", id: "x" }, { kind: "unknown", reason: "x" }] as const) {
      expect(code(() => plan(m, device(m, { layout }), "recover"))).toBe("plan-refused");
    }
  });

  it("recovers with the minimal rewrite and keeps a matching bootloader and table", () => {
    const m = manifest();
    const p = plan(m, device(m, { layout: { kind: "supported" }, bootloader: "matches", partitionTable: "matches" }), "recover");
    expect(p.steps.filter((s) => s.action === "write").map((s) => s.name)).toEqual(["app", "otadata"]);
    expect(p.steps.find((s) => s.name === "bootloader")!.action).toBe("preserve");
    expect(p.steps.find((s) => s.name === "otadata")!.extraConfirmation).toBe(true);
  });

  it("rewrites a differing bootloader only with an extra confirmation", () => {
    const m = manifest();
    const p = plan(m, device(m, { layout: { kind: "supported" }, bootloader: "differs", partitionTable: "matches" }), "recover");
    const boot = p.steps.find((s) => s.name === "bootloader")!;
    expect([boot.action, boot.extraConfirmation]).toEqual(["write", true]);
  });
});
