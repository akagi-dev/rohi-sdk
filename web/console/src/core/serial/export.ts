/** File name of an exported serial log, `rohi-serial-YYYYMMDD-HHMMSS.<ext>` in UTC. */
export function exportName(now: Date, extension: "log" | "bin"): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return `rohi-serial-${stamp}.${extension}`;
}
