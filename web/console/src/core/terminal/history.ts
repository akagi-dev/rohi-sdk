import type { Parsed } from "./grammar";

/**
 * The lines typed at the prompt, in memory only. A value entered at a masked prompt (`FIELD=-`) is never part of a
 * command line, so it never gets here. A secret typed in the line itself does: only the schema of the device tells that
 * a field is one, so the executor that refuses such a line has to keep it out.
 */
export class History {
  private readonly lines: string[] = [];
  /** Index of the entry shown; `lines.length` is the line being typed. */
  private cursor = 0;
  private draft = "";

  constructor(private readonly limit = 200) {}

  push(line: string): void {
    if (line.trim() !== "" && line !== this.lines.at(-1)) this.lines.push(line);
    if (this.lines.length > this.limit) this.lines.shift();
    this.resetCursor();
  }

  /** The entry before the one shown; `null` at the oldest. `current` is kept for the way back. */
  previous(current: string): string | null {
    if (this.cursor === 0) return null;
    if (this.cursor === this.lines.length) this.draft = current;
    this.cursor -= 1;
    return this.lines[this.cursor] ?? null;
  }

  /** The entry after the one shown, then the line that was being typed; `null` when that is already shown. */
  next(): string | null {
    if (this.cursor === this.lines.length) return null;
    this.cursor += 1;
    return this.lines[this.cursor] ?? this.draft;
  }

  resetCursor(): void {
    this.cursor = this.lines.length;
    this.draft = "";
  }

  entries(): readonly string[] {
    return [...this.lines];
  }
}

/** Whether the command asks for a value with a masked prompt. The line itself holds no secret and may be stored. */
export function isSensitive({ command }: Parsed): boolean {
  const given = command.kind === "config" ? command.assignments : command.kind === "action" ? command.args : [];
  return given.some((assignment) => assignment.op === "prompt");
}
