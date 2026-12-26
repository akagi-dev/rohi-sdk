/** Wrong syntax; the message is shown to the user. */
export class ParseError extends Error {
  override name = "ParseError";
}

interface Lexed {
  words: { text: string; start: number }[];
  /** The quote that is still open at the end of the line. */
  quote?: "'" | '"';
  /** The line ends in a backslash that escapes nothing. */
  dangling: boolean;
  /** The first unquoted character that only a shell understands. */
  shell?: string;
}

function lex(line: string): Lexed {
  const out: Lexed = { words: [], dangling: false };
  let word: { text: string; start: number } | undefined;
  for (let i = 0; i < line.length; i++) {
    const char = line.charAt(i);
    if (out.quote === undefined && /\s/.test(char)) {
      word = undefined;
      continue;
    }
    if (!word) out.words.push((word = { text: "", start: i }));
    if (out.quote !== undefined) {
      const next = line.charAt(i + 1);
      if (char === out.quote) out.quote = undefined;
      else if (out.quote === '"' && char === "\\" && (next === '"' || next === "\\")) word.text += line.charAt(++i);
      else word.text += char;
    } else if (char === "'" || char === '"') {
      out.quote = char;
    } else if (char === "\\") {
      if (i + 1 === line.length) out.dangling = true;
      else word.text += line.charAt(++i);
    } else {
      if ("|<>;&".includes(char)) out.shell ??= char;
      word.text += char;
    }
  }
  return out;
}

/** Splits a line into words with POSIX-like quoting and nothing else of a shell: no expansion, pipes or redirections. */
export function tokenize(line: string): string[] {
  const { words, quote, dangling, shell } = lex(line);
  if (shell !== undefined) {
    throw new ParseError(`\`${shell}\` does nothing here: this terminal is not a shell. Quote it if it is part of a value`);
  }
  if (quote !== undefined) throw new ParseError(`the quote ${quote} is not closed`);
  if (dangling) throw new ParseError("the backslash at the end of the line escapes nothing");
  return words.map((word) => word.text);
}

export interface PartialLine {
  /** The words so far; the last one is still being typed unless `newWord`. */
  words: string[];
  /** The cursor is after whitespace (or at the start), where a new word begins. */
  newWord: boolean;
  /** Where the word being typed starts in the line, with its opening quote. */
  from: number;
}

/** Like `tokenize` for a line that is still being typed: never throws. */
export function tokenizeForCompletion(line: string): PartialLine {
  const { words } = lex(line);
  // A sentinel tells whether one more character would extend the last word or start another.
  const newWord = lex(`${line}x`).words.length > words.length;
  return { words: words.map((word) => word.text), newWord, from: newWord ? line.length : (words.at(-1)?.start ?? 0) };
}
