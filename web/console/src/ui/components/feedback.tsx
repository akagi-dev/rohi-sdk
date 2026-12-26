import type { ComponentChildren } from "preact";

const CELLS = 30;

export interface BadgeProps {
  tone?: "ok" | "warn" | "err" | "dim";
  children?: ComponentChildren;
}

export function Badge({ tone = "dim", children }: BadgeProps) {
  return <span class={`badge ${tone}`}>{children}</span>;
}

export interface ProgressProps {
  percent: number;
  label: string;
}

/** The text-mode bar: `[████░░░░] 42%`. */
export function Progress({ percent, label }: ProgressProps) {
  // `|| 0` covers the NaN of a 0/0 total.
  const value = Math.min(100, Math.max(0, Math.round(percent) || 0));
  const filled = Math.round((value / 100) * CELLS);
  return (
    <div class="progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
      [<span class="fill">{"\u2588".repeat(filled)}</span>
      <span class="rest">{"\u2591".repeat(CELLS - filled)}</span>] {value}%
    </div>
  );
}

export interface StatusLineProps {
  message: string;
  tone?: "info" | "error";
  /** The blinking block after the text; on by default. */
  cursor?: boolean;
}

/** Keep it mounted and change `message`: screen readers announce changes of an existing live region only. */
export function StatusLine({ message, tone = "info", cursor = true }: StatusLineProps) {
  return (
    <p class={`statusline${cursor ? " cursor" : ""}${tone === "error" ? " error" : ""}`} role="status" aria-live="polite">
      {message}
    </p>
  );
}

export interface NoticeProps {
  tone?: "warn" | "err" | "info";
  title?: string;
  children?: ComponentChildren;
}

export function Notice({ tone = "info", title, children }: NoticeProps) {
  return (
    <div class={tone === "info" ? "notice" : `notice ${tone}`} role="note">
      {title && <strong>{title}</strong>}
      {children}
    </div>
  );
}

/** Marks data that stays on screen after a disconnect. */
export function Stale({ since }: { since?: Date }) {
  return (
    <span class="badge warn" title={since ? `Last read at ${since.toLocaleString()}` : "Read before the device disconnected"}>
      STALE
    </span>
  );
}
