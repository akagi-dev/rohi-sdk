import { fail } from "./errors";
import type { LayoutClass } from "./layout";
import type { Chip, Component, Manifest, Role } from "./manifest";

export type Workflow = "install" | "recover";
export type Action = "write" | "preserve" | "erase";
export type Match = "matches" | "differs" | "unknown";

export interface DeviceState {
  chip: Chip;
  flashSize: number;
  layout: LayoutClass;
  /** Download-mode restrictions and security features observed on the chip. */
  restricted: { downloadDisabled: boolean; secureBoot: boolean; flashEncryption: boolean };
  /** Comparison of the flashed bootloader and partition table with the signed bundle (recovery only). */
  bootloader: Match;
  partitionTable: Match;
}

export interface Step {
  name: string;
  offset: number;
  length: number;
  action: Action;
  reason: string;
  component?: Component;
  /** Rewriting boot-critical or state regions needs a separate explicit confirmation. */
  extraConfirmation: boolean;
}

export interface Plan {
  workflow: Workflow;
  steps: Step[];
  /** Names of partitions whose content is lost. */
  erased: string[];
}

const BOOT_CRITICAL: Role[] = ["bootloader", "partition-table", "otadata"];
// The bootloader is written last: until then a blank device keeps the ROM download mode.
const ORDER: Role[] = ["app", "otadata", "partition-table", "bootloader"];

function refuse(message: string): never {
  return fail("plan-refused", message);
}

/** Builds the bounded write plan from the verified manifest and the live device findings. */
export function plan(manifest: Manifest, device: DeviceState, workflow: Workflow): Plan {
  if (device.chip !== manifest.target.chip) fail("target-mismatch", "the device chip does not match the release");
  if (device.flashSize !== manifest.target.flash_size) fail("target-mismatch", "the flash size does not match the release");
  const { restricted } = device;
  if (restricted.secureBoot || restricted.flashEncryption || restricted.downloadDisabled) {
    fail("device-unsupported", "Secure Boot, Flash Encryption or a disabled download mode prevents browser installation");
  }
  const layout = device.layout;
  if (workflow === "install" && layout.kind !== "blank") {
    refuse(layout.kind === "supported" ? "the device already has the ROHI layout: use Reinstall / Recover"
      : layout.kind === "legacy" ? "migration of a legacy layout is not available yet"
      : "the existing layout is not recognized; the device is inspect-only");
  }
  if (workflow === "recover" && layout.kind !== "supported") {
    refuse(layout.kind === "blank" ? "the device is blank: use Install"
      : layout.kind === "legacy" ? "migration of a legacy layout is not available yet"
      : "the existing layout is not recognized; the device is inspect-only");
  }

  const partition = (name: string) => manifest.partitions.find((p) => p.name === name);
  const steps: Step[] = [];
  for (const role of ORDER) {
    const c = manifest.components.find((x) => x.role === role);
    if (!c) continue;
    const unchanged =
      workflow === "recover" &&
      ((role === "bootloader" && device.bootloader === "matches") || (role === "partition-table" && device.partitionTable === "matches"));
    steps.push({
      name: role,
      offset: c.offset,
      length: c.size,
      action: unchanged ? "preserve" : "write",
      reason: unchanged ? "already matches the release" : "from the signed bundle",
      component: unchanged ? undefined : c,
      extraConfirmation: !unchanged && BOOT_CRITICAL.includes(role),
    });
  }
  const erased: string[] = [];
  for (const name of manifest.erase) {
    const p = partition(name);
    // An otadata image from the bundle replaces the erase.
    if (!p || steps.some((s) => s.name === name && s.action === "write")) continue;
    erased.push(name);
    steps.push({ name, offset: p.offset, length: p.size, action: "erase", reason: "reset by the release", extraConfirmation: true });
  }
  for (const name of manifest.preserve) {
    const p = partition(name);
    if (p) steps.push({ name, offset: p.offset, length: p.size, action: "preserve", reason: "user data is kept", extraConfirmation: false });
  }

  const kept = steps.filter((s) => s.action === "preserve" && manifest.preserve.includes(s.name));
  for (const s of steps.filter((x) => x.action !== "preserve")) {
    if (kept.some((k) => s.offset < k.offset + k.length && k.offset < s.offset + s.length)) {
      fail("plan-refused", `${s.name} overlaps a preserved partition`);
    }
    if (s.offset + s.length > manifest.target.flash_size) fail("plan-refused", `${s.name} exceeds the flash`);
  }
  return { workflow, steps, erased };
}
