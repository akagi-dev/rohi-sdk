import { md5 } from "@noble/hashes/legacy.js";
import { fail } from "./errors";
import type { Partition } from "./manifest";

export type LayoutClass =
  | { kind: "blank" }
  | { kind: "supported" }
  | { kind: "legacy"; id: string }
  | { kind: "unknown"; reason: string };

const ENTRY = 32;
const TABLE_MAX = 0x1000;
const TYPES: Record<number, "app" | "data"> = { 0: "app", 1: "data" };
const APP_SUBTYPES: Record<number, string> = { 0: "factory", 0x10: "ota_0", 0x11: "ota_1" };
const DATA_SUBTYPES: Record<number, string> = { 0: "ota", 1: "phy", 2: "nvs", 0x81: "undefined" };

export type Table = { blank: true } | { blank: false; partitions: Partition[] };

/** Parses the 4 KiB partition table sector. Anything not exactly understood is an error. */
export function parsePartitionTable(sector: Uint8Array): Table {
  if (sector.length < TABLE_MAX) fail("device-unsupported", "the partition table sector is truncated");
  if (sector.subarray(0, TABLE_MAX).every((b) => b === 0xff)) return { blank: true };
  const view = new DataView(sector.buffer, sector.byteOffset, sector.byteLength);
  const partitions: Partition[] = [];
  for (let at = 0; at + ENTRY <= Math.min(sector.length, TABLE_MAX); at += ENTRY) {
    const magic = view.getUint16(at, true);
    if (magic === 0xebeb) {
      const expected = md5(sector.subarray(0, at));
      if (!expected.every((b, i) => b === sector[at + 16 + i])) fail("device-unsupported", "the partition table checksum is invalid");
      return { blank: false, partitions };
    }
    if (magic !== 0x50aa) fail("device-unsupported", "the partition table is corrupt or has no checksum entry");
    const type = TYPES[sector[at + 2]!];
    const subtype = type === "app" ? APP_SUBTYPES[sector[at + 3]!] : DATA_SUBTYPES[sector[at + 3]!];
    if (!type || !subtype) {
      partitions.push(unknown(at, sector, view));
      continue;
    }
    const raw = sector.subarray(at + 12, at + 28);
    const end = raw.indexOf(0);
    partitions.push({
      name: new TextDecoder().decode(end < 0 ? raw : raw.subarray(0, end)),
      type,
      subtype,
      offset: view.getUint32(at + 4, true),
      size: view.getUint32(at + 8, true),
    });
  }
  fail("device-unsupported", "the partition table has no terminator");
}

function unknown(at: number, sector: Uint8Array, view: DataView): Partition {
  return { name: "?", type: "data", subtype: `${sector[at + 2]}:${sector[at + 3]}`, offset: view.getUint32(at + 4, true), size: view.getUint32(at + 8, true) };
}

const key = (p: Partition) => `${p.name}/${p.type}/${p.subtype}/${p.offset}/${p.size}`;
const same = (a: Partition[], b: Partition[]) =>
  a.length === b.length && [...a.map(key)].sort().join("|") === [...b.map(key)].sort().join("|");

/** Classifies the device layout against layouts named by the signed manifest only. */
export function classifyLayout(
  table: Table,
  supported: Partition[],
  legacy: { id: string; partitions: Partition[] }[],
): LayoutClass {
  if (table.blank) return { kind: "blank" };
  if (same(table.partitions, supported)) return { kind: "supported" };
  const known = legacy.find((l) => same(table.partitions, l.partitions));
  if (known) return { kind: "legacy", id: known.id };
  return { kind: "unknown", reason: "the partition table is not a layout named by the signed manifest" };
}
