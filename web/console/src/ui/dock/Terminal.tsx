import { useSignal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { useServices } from "../../app/services";
import { complete } from "../../core/terminal/complete";
import { execute, HIDDEN, hideValues, sessionCatalog, type Running, type TerminalIo, type Tone } from "../../core/terminal/execute";
import { escapeText } from "../../core/terminal/format";
import { parse } from "../../core/terminal/grammar";
import { History } from "../../core/terminal/history";
import "../../style/terminal.css";
import { Button } from "../components";
import { download } from "../download";
import { useStickToEnd } from "./serial/scroll";

const PROMPT = "rohi $";
/** Lines kept in the scrollback. */
const MAX_LINES = 2000;
/** How far from the end, in pixels, still counts as being at the end. */
const END_SLACK = 8;

const TONES: Record<Tone | "echo", string> = { out: "", note: "dim", warn: "warn", error: "error", echo: "hi" };

interface Line {
  id: number;
  text: string;
  tone: Tone | "echo";
}

/** What the running command asks in place of the command prompt. */
interface Question {
  id: number;
  text: string;
  masked: boolean;
  /** `null` cancels. */
  answer(value: string | null): void;
}

let nextId = 0;
const linesOf = (text: string, tone: Line["tone"]): Line[] => text.split("\n").map((line) => ({ id: nextId++, text: line, tone }));

const BANNER = [
  "ROHI terminal. Not a shell: it runs rohi commands against the connected device.",
  "It shares the device session with the screens above. Type `help` for the commands.",
].join("\n");

/** The command line of the Console. What is printed and typed stays in memory, for as long as the page is open. */
export function Terminal() {
  const { session } = useServices();
  const lines = useSignal<Line[]>(linesOf(BANNER, "note"));
  const question = useSignal<Question | null>(null);
  const running = useSignal<Running | null>(null);
  const history = useRef<History>(null);
  history.current ??= new History();
  const past = history.current;

  const area = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const atEnd = useRef(true);
  const output = useStickToEnd(() => atEnd.current);
  /** The command line that is being typed, while a question takes its place. */
  const draft = useRef("");
  /** The input is replaced for a question: the new one takes the focus if the terminal had it. */
  const refocus = useRef(false);
  /** The line and the cursor that the last Tab left. */
  const tabbed = useRef("");

  const add = (added: Line[]) => (lines.value = [...lines.peek(), ...added].slice(-MAX_LINES));
  const print = (text: string, tone: Line["tone"] = "out") => void add(linesOf(text, tone));

  const show = (next: Question | null) => {
    if (question.peek() === next) return;
    if (!question.peek()) draft.current = input.current?.value ?? "";
    refocus.current = area.current?.contains(document.activeElement) ?? false;
    question.value = next;
  };
  const asked = question.value;
  const busy = running.value !== null;
  useLayoutEffect(() => {
    if (!input.current) return;
    input.current.value = asked ? "" : draft.current;
    if (refocus.current) input.current.focus();
  }, [asked]);

  const ask = (text: string, masked: boolean): Promise<string | null> =>
    new Promise((resolve) => {
      const answer = (value: string | null) => {
        show(null);
        // Only a yes or a no is repeated: anything else typed at the question may have been meant for another box.
        const shown = masked || !/^\s*(y|yes|n|no)?\s*$/i.test(value ?? "") ? HIDDEN : (value ?? "").trim();
        if (value !== null) print(`${text.trimEnd()} ${shown}`, "echo");
        resolve(value);
      };
      atEnd.current = true;
      show({ id: nextId++, text: text.trimEnd(), masked, answer });
    });

  const io: TerminalIo = {
    print,
    clear: () => void (lines.value = []),
    secret: (prompt) => ask(prompt, true),
    confirm: async (text) => {
      const all = text.split("\n");
      const last = all.pop() ?? "";
      if (all.length > 0) print(all.join("\n"), "warn");
      return /^y(es)?$/i.test((await ask(`${last} [y/N]`, false))?.trim() ?? "");
    },
    save: download,
  };

  const run = async (line: string) => {
    atEnd.current = true;
    past.resetCursor();
    const epoch = session.epoch.peek();
    // The echo is announced at once, so what is not known to be harmless is never in it, not even for a moment.
    let hidden = hideValues(line, sessionCatalog(session));
    const echo = linesOf(`${PROMPT} ${hidden?.line ?? line}`, "echo");
    add(echo);
    let secret = false;
    try {
      const parsed = parse(line);
      if (!parsed) return;
      const command = execute(parsed, session, io);
      running.value = command;
      await command.done;
      secret = command.secret;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      print(hidden?.hide(text) ?? text, "error");
    } finally {
      show(null);
      running.value = null;
    }

    // The command may have read the schema that tells what of the line is harmless.
    if (hidden && session.epoch.peek() === epoch) {
      const known = hideValues(line, sessionCatalog(session));
      if (known || !secret) hidden = known;
      const text = `${PROMPT} ${hidden?.line ?? line}`;
      lines.value = lines.peek().map((shown) => (shown.id === echo[0]?.id ? { ...shown, text } : shown));
    }
    if (!hidden && !secret) return past.push(line);
    print("The line is not kept in the history: it may hold a secret.", "note");
  };

  const interrupt = () => {
    const pending = question.peek();
    running.peek()?.interrupt();
    pending?.answer(null);
  };
  useEffect(() => () => running.peek()?.interrupt(), []);

  const edit = (box: HTMLInputElement, value: string, cursor = value.length) => {
    box.value = value;
    box.setSelectionRange(cursor, cursor);
  };

  /** Returns whether there was something to complete; otherwise Tab moves the focus as everywhere. */
  const completeAt = (box: HTMLInputElement): boolean => {
    const { value } = box;
    const cursor = box.selectionEnd ?? value.length;
    if (value.trim() === "") return false;
    const { from, candidates, common } = complete(value, cursor, sessionCatalog(session));
    if (candidates.length === 0) return false;
    const again = tabbed.current === `${cursor} ${value}`;
    const rest = value.slice(cursor);
    const only = candidates.length === 1;
    const text = only && !common.endsWith("=") && !rest.startsWith(" ") ? `${common} ` : common;
    const completed = value.slice(0, from) + text + rest;
    if (only && completed === value && from + text.length === cursor) return false;
    if (only || from + text.length > cursor) edit(box, completed, from + text.length);
    else if (again) {
      atEnd.current = true;
      print(candidates.map(escapeText).join("  "), "note");
    }
    tabbed.current = `${box.selectionEnd ?? 0} ${box.value}`;
    return true;
  };

  const onInputKey = (event: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
    const box = event.currentTarget;
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    const pending = question.peek();
    if (event.key === "Enter") {
      event.preventDefault();
      if (!pending && running.peek()) return;
      const { value } = box;
      box.value = "";
      if (pending) pending.answer(value);
      else void run(value);
    } else if (pending) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      pending.answer(null);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const line = event.key === "ArrowUp" ? past.previous(box.value) : past.next();
      if (line !== null) edit(box, line);
    } else if (event.key === "Tab" && !event.shiftKey && completeAt(box)) {
      event.preventDefault();
    }
  };

  const onKey = (event: KeyboardEvent) => {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === "l") {
      event.preventDefault();
      lines.value = [];
    } else if (key === "c") {
      const box = input.current;
      const inInput = box !== null && event.target === box;
      const selected = inInput ? !question.peek()?.masked && box.selectionStart !== box.selectionEnd : String(document.getSelection() ?? "") !== "";
      if (selected) return;
      event.preventDefault();
      if (running.peek()) interrupt();
      else if (box) box.value = "";
    }
  };

  const onClick = (event: MouseEvent) => {
    if ((event.target as Element).closest("button, input") || String(document.getSelection() ?? "") !== "") return;
    input.current?.focus();
  };

  const common = { ref: input, autocomplete: "off", autocapitalize: "off" as const, spellcheck: false, onKeyDown: onInputKey };
  return (
    <section class="terminal" ref={area} aria-label="Terminal" onClick={onClick} onKeyDown={onKey}>
      <div
        ref={output}
        class="dock-output"
        role="log"
        aria-live="polite"
        aria-label="Terminal output"
        tabIndex={0}
        onScroll={({ currentTarget: box }) => {
          // A hidden box reports no size: what it was showing is still what counts.
          if (box.clientHeight > 0) atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight <= END_SLACK;
        }}
      >
        {lines.value.map(({ id, text, tone }) => (
          <div key={id} class={`terminal-line ${TONES[tone]}`.trimEnd()}>{text}</div>
        ))}
      </div>
      <div class="terminal-input">
        <span class="terminal-prompt">{asked?.text ?? PROMPT}</span>
        {/* The key gives every question an element of its own, so a hidden value goes away with it. */}
        {asked?.masked ? (
          <input key={asked.id} type="password" aria-label={asked.text} {...common} />
        ) : (
          <input key={asked?.id ?? "command"} type="text" aria-label={asked?.text ?? "rohi command"} {...common} />
        )}
        {busy && <Button small onClick={interrupt} title="Ctrl+C">Stop</Button>}
      </div>
    </section>
  );
}
