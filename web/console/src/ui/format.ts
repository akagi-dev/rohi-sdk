import { DeviceHealth, IssueSeverity, ServiceHealth } from "../gen/rohi/control/v2/control_pb";

export type Tone = "ok" | "warn" | "err" | "dim";

/** `1d 2h 3m 4s`, without the leading zero parts. */
export function duration(ms: number | bigint): string {
  let s = Math.floor(Number(ms) / 1000);
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  return [d ? `${d}d` : "", d || h ? `${h}h` : "", d || h || m ? `${m}m` : "", `${s}s`].filter(Boolean).join(" ");
}

/** `12:34:56` in the local time of the browser. */
export const clock = (at: Date): string => at.toLocaleTimeString([], { hour12: false });

const SERVICE: Record<number, readonly [string, Tone]> = {
  [ServiceHealth.UNKNOWN]: ["unknown", "dim"],
  [ServiceHealth.OK]: ["ok", "ok"],
  [ServiceHealth.DEGRADED]: ["degraded", "warn"],
  [ServiceHealth.ERROR]: ["error", "err"],
};
const DEVICE: Record<number, readonly [string, Tone]> = {
  [DeviceHealth.OK]: ["ok", "ok"],
  [DeviceHealth.DEGRADED]: ["degraded", "warn"],
  [DeviceHealth.ERROR]: ["error", "err"],
};
const SEVERITY: Record<number, readonly [string, Tone]> = {
  [IssueSeverity.INFO]: ["info", "dim"],
  [IssueSeverity.WARNING]: ["warning", "warn"],
  [IssueSeverity.ERROR]: ["error", "err"],
  [IssueSeverity.CRITICAL]: ["critical", "err"],
};

const UNKNOWN = ["unknown", "dim"] as const;
/** Label and colour of a health as the firmware reports it. Unknown is not an error. */
export const serviceHealth = (health: ServiceHealth) => SERVICE[health] ?? UNKNOWN;
export const deviceHealth = (health: DeviceHealth) => DEVICE[health] ?? UNKNOWN;
export const issueSeverity = (severity: IssueSeverity) => SEVERITY[severity] ?? UNKNOWN;
