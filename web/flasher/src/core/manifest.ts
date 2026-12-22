import { fail } from "./errors";

export type Chip = "esp32c3" | "esp32c6";
export type Role = "bootloader" | "partition-table" | "otadata" | "app";

export interface Partition {
  name: string;
  type: "app" | "data";
  subtype: string;
  offset: number;
  size: number;
}

export interface Component {
  role: Role;
  file: string;
  size: number;
  sha256: string;
  offset: number;
}

export interface Manifest {
  format: "rohi-install-manifest";
  version: 1;
  release: { channel: "stable" | "nightly"; tag: string; commit: string; built_at: string };
  target: { product: string; chip: Chip; flash_size: number; layout_version: number };
  bootloader: { id: string; ota_rollback: true };
  partitions: Partition[];
  components: Component[];
  firmware: { component: "app"; signature: { file: string; sha256: string } };
  preserve: string[];
  erase: string[];
  legacy_layouts?: { id: string; partitions: Partition[] }[];
}

export const SECTOR = 0x1000;
export const APP_ALIGN = 0x10000;
export const PARTITION_TABLE_OFFSET = 0x8000;
export const PARTITION_TABLE_MAX = SECTOR;
// ROM and bootloader constants of the supported chips, not firmware layout.
export const BOOTLOADER_OFFSET: Record<Chip, number> = { esp32c3: 0x0, esp32c6: 0x0 };
const CHIPS = new Set<string>(["esp32c3", "esp32c6"]);
const ROLES: Role[] = ["bootloader", "partition-table", "otadata", "app"];
const HEX64 = /^[0-9a-f]{64}$/;
const FILE = /^[a-z0-9][a-z0-9.-]{0,95}$/;
const NAME = /^[A-Za-z0-9_-]{1,15}$/;
const TAG = /^[A-Za-z0-9._-]{1,64}$/;

type Obj = Record<string, unknown>;

function obj(value: unknown, what: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail("manifest-malformed", `${what} must be an object`);
  }
  return value as Obj;
}

function exact(value: Obj, keys: string[], what: string, optional: string[] = []): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key) && !optional.includes(key)) fail("manifest-malformed", `${what}: unknown field ${key}`);
  }
  for (const key of keys) if (!(key in value)) fail("manifest-malformed", `${what}: missing field ${key}`);
}

function str(value: unknown, what: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) fail("manifest-malformed", `${what} is invalid`);
  return value;
}

function int(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    fail("manifest-malformed", `${what} is invalid`);
  }
  return value;
}

function list(value: unknown, what: string, max: number, min = 0): unknown[] {
  if (!Array.isArray(value) || value.length > max || value.length < min) fail("manifest-malformed", `${what} is invalid`);
  return value;
}

function partition(value: unknown, what: string, flash: number): Partition {
  const p = obj(value, what);
  exact(p, ["name", "type", "subtype", "offset", "size"], what);
  if (p.type !== "app" && p.type !== "data") fail("manifest-malformed", `${what}.type is invalid`);
  return {
    name: str(p.name, `${what}.name`, NAME),
    type: p.type,
    subtype: str(p.subtype, `${what}.subtype`, /^[a-z0-9_]{1,16}$/),
    offset: int(p.offset, `${what}.offset`, 0, flash),
    size: int(p.size, `${what}.size`, SECTOR, flash),
  };
}

function checkPartitions(parts: Partition[], flash: number, what: string): void {
  const sorted = [...parts].sort((a, b) => a.offset - b.offset);
  const names = new Set<string>();
  let previousEnd = 0;
  for (const p of sorted) {
    if (names.has(p.name)) fail("layout-invalid", `${what}: duplicate partition ${p.name}`);
    names.add(p.name);
    const align = p.type === "app" ? APP_ALIGN : SECTOR;
    if (p.offset % align || p.size % SECTOR) fail("layout-invalid", `${what}: ${p.name} is not aligned`);
    if (p.offset + p.size > flash) fail("layout-invalid", `${what}: ${p.name} exceeds the flash`);
    if (p.offset < PARTITION_TABLE_OFFSET + PARTITION_TABLE_MAX) {
      fail("layout-invalid", `${what}: ${p.name} overlaps the bootloader or partition table area`);
    }
    if (p.offset < previousEnd) fail("layout-invalid", `${what}: ${p.name} overlaps another partition`);
    previousEnd = p.offset + p.size;
  }
}

/** Parses and structurally validates manifest bytes. The bytes must already be signature-verified. */
export function parseManifest(bytes: Uint8Array): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("manifest-malformed", "the manifest is not valid UTF-8 JSON");
  }
  const m = obj(raw, "manifest");
  exact(m, ["format", "version", "release", "target", "bootloader", "partitions", "components", "firmware", "preserve", "erase"], "manifest", ["legacy_layouts"]);
  if (m.format !== "rohi-install-manifest" || m.version !== 1) fail("manifest-malformed", "unsupported manifest format or version");

  const r = obj(m.release, "release");
  exact(r, ["channel", "tag", "commit", "built_at"], "release");
  if (r.channel !== "stable" && r.channel !== "nightly") fail("manifest-malformed", "release.channel is invalid");

  const t = obj(m.target, "target");
  exact(t, ["product", "chip", "flash_size", "layout_version"], "target");
  if (typeof t.chip !== "string" || !CHIPS.has(t.chip)) fail("manifest-malformed", "target.chip is unsupported");
  const flash = int(t.flash_size, "target.flash_size", 0x100000, 0x1000000);
  if (flash % SECTOR) fail("manifest-malformed", "target.flash_size is not sector aligned");

  const b = obj(m.bootloader, "bootloader");
  exact(b, ["id", "ota_rollback"], "bootloader");
  if (b.ota_rollback !== true) fail("target-mismatch", "the bootloader does not declare OTA rollback support");

  const partitions = list(m.partitions, "partitions", 16, 1).map((p, i) => partition(p, `partitions[${i}]`, flash));
  checkPartitions(partitions, flash, "partitions");

  const components = list(m.components, "components", 8, 3).map((value, i): Component => {
    const c = obj(value, `components[${i}]`);
    exact(c, ["role", "file", "size", "sha256", "offset"], `components[${i}]`);
    if (typeof c.role !== "string" || !ROLES.includes(c.role as Role)) fail("manifest-malformed", `components[${i}].role is invalid`);
    return {
      role: c.role as Role,
      file: str(c.file, `components[${i}].file`, FILE),
      size: int(c.size, `components[${i}].size`, 1, flash),
      sha256: str(c.sha256, `components[${i}].sha256`, HEX64),
      offset: int(c.offset, `components[${i}].offset`, 0, flash),
    };
  });

  const f = obj(m.firmware, "firmware");
  exact(f, ["component", "signature"], "firmware");
  if (f.component !== "app") fail("manifest-malformed", "firmware.component must be app");
  const sig = obj(f.signature, "firmware.signature");
  exact(sig, ["file", "sha256"], "firmware.signature");

  const names = (value: unknown, what: string): string[] =>
    list(value, what, 16).map((n, i) => str(n, `${what}[${i}]`, NAME));

  const manifest: Manifest = {
    format: "rohi-install-manifest",
    version: 1,
    release: {
      channel: r.channel,
      tag: str(r.tag, "release.tag", TAG),
      commit: str(r.commit, "release.commit", /^[0-9a-f]{40}$/),
      built_at: str(r.built_at, "release.built_at", /^.{1,40}$/),
    },
    target: {
      product: str(t.product, "target.product", /^[a-z0-9][a-z0-9-]{0,31}$/),
      chip: t.chip as Chip,
      flash_size: flash,
      layout_version: int(t.layout_version, "target.layout_version", 1, 0xffff),
    },
    bootloader: { id: str(b.id, "bootloader.id", /^.{1,64}$/), ota_rollback: true },
    partitions,
    components,
    firmware: {
      component: "app",
      signature: { file: str(sig.file, "firmware.signature.file", FILE), sha256: str(sig.sha256, "firmware.signature.sha256", HEX64) },
    },
    preserve: names(m.preserve, "preserve"),
    erase: names(m.erase, "erase"),
  };
  if (m.legacy_layouts !== undefined) {
    manifest.legacy_layouts = list(m.legacy_layouts, "legacy_layouts", 8).map((value, i) => {
      const l = obj(value, `legacy_layouts[${i}]`);
      exact(l, ["id", "partitions"], `legacy_layouts[${i}]`);
      const parts = list(l.partitions, `legacy_layouts[${i}].partitions`, 16, 1).map((p, j) =>
        partition(p, `legacy_layouts[${i}].partitions[${j}]`, flash));
      checkPartitions(parts, flash, `legacy_layouts[${i}]`);
      return { id: str(l.id, "legacy id", /^[a-z0-9][a-z0-9-]{0,31}$/), partitions: parts };
    });
  }
  checkSemantics(manifest);
  return manifest;
}

function checkSemantics(m: Manifest): void {
  const { chip, product } = m.target;
  const byName = new Map(m.partitions.map((p) => [p.name, p]));
  const roles = new Set<Role>();
  const files = new Set<string>();
  for (const c of m.components) {
    if (roles.has(c.role)) fail("layout-invalid", `duplicate component ${c.role}`);
    roles.add(c.role);
    for (const file of [c.file]) {
      if (!file.startsWith(`${product}-${chip}-`)) fail("layout-invalid", `${file} does not belong to ${product} ${chip}`);
      if (files.has(file)) fail("layout-invalid", `${file} is used twice`);
      files.add(file);
    }
  }
  const sigFile = m.firmware.signature.file;
  if (!sigFile.startsWith(`${product}-${chip}-`) || files.has(sigFile)) fail("layout-invalid", `${sigFile} is not a distinct target asset`);

  for (const role of ["bootloader", "partition-table", "app"] as const) {
    if (!roles.has(role)) fail("layout-invalid", `missing component ${role}`);
  }
  if (!roles.has("otadata") && !m.erase.includes("otadata")) fail("layout-invalid", "the otadata policy is missing");

  for (const name of [...m.preserve, ...m.erase]) {
    if (!byName.has(name)) fail("layout-invalid", `${name} is not a partition of the layout`);
  }
  for (const name of m.erase) if (m.preserve.includes(name)) fail("layout-invalid", `${name} is both preserved and erased`);

  const comp = (role: Role) => m.components.find((c) => c.role === role);
  const boot = comp("bootloader");
  const table = comp("partition-table");
  if (boot) {
    if (boot.offset !== BOOTLOADER_OFFSET[chip]) fail("layout-invalid", "the bootloader offset does not match the chip");
    if (boot.offset + boot.size > PARTITION_TABLE_OFFSET) fail("layout-invalid", "the bootloader overlaps the partition table");
  }
  if (table) {
    if (table.offset !== PARTITION_TABLE_OFFSET) fail("layout-invalid", "the partition table offset is invalid");
    if (table.size > PARTITION_TABLE_MAX) fail("layout-invalid", "the partition table image is too large");
  }
  // Every other write must lie inside a named partition of the layout.
  for (const role of ["otadata", "app"] as const) {
    const c = comp(role);
    if (!c) continue;
    const inside = m.partitions.filter((p) => c.offset >= p.offset && c.offset + c.size <= p.offset + p.size);
    const home = inside[0];
    if (!home) fail("layout-invalid", `${role} is outside every partition`);
    if (m.preserve.includes(home.name)) fail("layout-invalid", `${role} writes into the preserved partition ${home.name}`);
    if (role === "app" && !(home.type === "app" && home.subtype === "ota_0" && c.offset === home.offset)) {
      fail("layout-invalid", "the application must start at ota_0");
    }
    if (role === "otadata" && !(home.type === "data" && home.subtype === "ota" && c.offset === home.offset)) {
      fail("layout-invalid", "otadata must start at the ota partition");
    }
  }
  if (!m.partitions.some((p) => p.type === "app" && p.subtype === "ota_1")) fail("layout-invalid", "the layout has no ota_1");
  if (m.partitions.some((p) => p.type === "app" && p.subtype === "factory")) fail("layout-invalid", "the layout has a factory app");
}
