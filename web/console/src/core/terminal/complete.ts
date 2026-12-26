import { COMMANDS, HELP_TOPICS, isOption, optionsOf, type Option } from "./grammar";
import { tokenizeForCompletion } from "./tokenize";

/** What the device session knows; every method answers from the discovery cache without a request, possibly with nothing. */
export interface Catalog {
  /** Names of the services that have a status or actions. */
  services(): string[];
  /** Names of the config sections. */
  sections(): string[];
  /** Names of the actions of a service. */
  actions(service: string): string[];
  fields(section: string): { name: string; variants?: string[]; nullable?: boolean; secret?: boolean }[];
  args(service: string, action: string): { name: string; variants?: string[]; secret?: boolean }[];
}

export interface Completion {
  /** Start offset in the line of the text that a candidate replaces, up to the cursor. */
  from: number;
  candidates: string[];
  /** Longest common prefix of the candidates, for a single Tab. */
  common: string;
}

/** The supported sub-commands: what the browser refuses is not suggested. */
const SUBCOMMANDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["config", ["reset"]],
  ["logs", ["download", "clear"]],
]);

/** Where the cursor is in the grammar. */
interface Place {
  /** The command with its sub-command, `service` for the positional form; undefined before the first word. */
  path?: string;
  /** The words of the command that are not options; the first one is the service in the positional form. */
  operands: string[];
  /** The option whose value comes next. */
  pending?: Option;
  /** Options given so far. */
  given: Set<string>;
  /** False after `--`. */
  options: boolean;
  /** The line began with `--`: the options of the tool are not looked for after the service, only `--help` is. */
  forced?: boolean;
  /** The previous word is the command, so a sub-command can follow. */
  fresh: boolean;
}

/** The option that `word` leaves without its value, noting all it gives. */
function readOption(word: string, known: readonly Option[], given: Set<string>): Option | undefined {
  if (word.startsWith("--")) {
    const [name, attached] = word.slice(2).split("=", 2);
    given.add(name ?? "");
    return attached === undefined ? known.find((option) => option.long === name && option.value !== undefined) : undefined;
  }
  const letters = [...word.slice(1)];
  for (const [at, letter] of letters.entries()) {
    const option = known.find((candidate) => candidate.short === letter);
    if (option) given.add(option.long);
    if (option?.value !== undefined) return at === letters.length - 1 ? option : undefined;
  }
  return undefined;
}

function locate(words: readonly string[]): Place {
  const place: Place = { operands: [], given: new Set(), options: true, fresh: false };
  for (const word of words) {
    const fresh = place.fresh;
    place.fresh = false;
    if (place.pending) {
      place.pending = undefined;
    } else if (place.options && word === "--") {
      place.options = false;
    } else if (place.options && isOption(word) && !(place.path === "service" && /^-[.\d]/.test(word))) {
      place.pending = readOption(word, optionsOf(place.path ?? ""), place.given);
    } else if (place.path === undefined) {
      if (place.options && COMMANDS.includes(word)) {
        place.path = word;
        place.fresh = true;
      } else {
        place.path = "service";
        place.forced = !place.options;
        place.operands.push(word);
        // The words after a leading `-- SERVICE` have options again.
        place.options = true;
      }
    } else if (fresh && SUBCOMMANDS.get(place.path)?.includes(word)) {
      place.path = `${place.path} ${word}`;
    } else {
      place.operands.push(word);
    }
  }
  return place;
}

interface Named {
  name: string;
  variants?: string[];
  nullable?: boolean;
  secret?: boolean;
}

/** The candidates for the text from `skip` characters into the word on. */
interface Suggestion {
  skip: number;
  candidates: readonly string[];
}

const whole = (candidates: readonly string[]): Suggestion => ({ skip: 0, candidates });

/** `NAME=` of the names not assigned yet, or the values after it. */
function suggestAssignment(word: string, names: readonly Named[], assigned: ReadonlySet<string>, keywords: boolean): Suggestion {
  const equals = word.indexOf("=");
  if (equals < 0) return whole(names.filter(({ name }) => !assigned.has(name)).map(({ name }) => `${name}=`));
  const field = names.find(({ name }) => name === word.slice(0, equals));
  if (!field) return whole([]);
  if (field.secret) return { skip: equals + 1, candidates: ["-"] };
  const candidates = [...(field.variants ?? [])];
  if (keywords && field.nullable) candidates.push("none");
  if (keywords) candidates.push("null");
  return { skip: equals + 1, candidates };
}

function suggest(place: Place, word: string, assigned: ReadonlySet<string>, catalog: Catalog): Suggestion {
  const formats = ["human", "json"];
  if (place.pending) return whole(place.pending.long === "output" ? formats : []);
  if (place.options && word.startsWith("-")) {
    if (word.startsWith("--output=")) return { skip: "--output=".length, candidates: formats };
    return whole(
      optionsOf(place.path ?? "")
        .filter((option) => option.unsupported === undefined && !place.given.has(option.long) && (!place.forced || option.long === "help"))
        .map((option) => `--${option.long}`),
    );
  }
  const [first, second] = place.operands;
  const count = place.operands.length;
  switch (place.path) {
    case undefined:
      return whole([...(place.options ? COMMANDS.filter((name) => name !== "scan") : []), ...catalog.services()]);
    case "help": {
      const prefix = place.operands.map((operand) => `${operand} `).join("");
      const next = HELP_TOPICS.filter((topic) => topic.startsWith(prefix)).map((topic) => topic.slice(prefix.length));
      return whole(next.filter((topic) => !topic.includes(" ")));
    }
    case "status":
      return whole(count === 0 ? catalog.services() : []);
    case "config":
      if (first === undefined) return whole([...catalog.sections(), ...(place.fresh ? ["reset"] : [])]);
      return suggestAssignment(word, catalog.fields(first), assigned, true);
    case "config reset":
      return whole(count === 0 ? catalog.sections() : []);
    case "logs":
      return whole(place.fresh ? ["download", "clear"] : []);
    case "action":
      if (first === undefined) return whole(catalog.services());
      if (second === undefined) return whole(catalog.actions(first));
      return suggestAssignment(word, catalog.args(first, second), assigned, false);
    case "service":
      return whole(count === 1 && first !== undefined && place.options ? catalog.actions(first) : []);
    default:
      return whole([]);
  }
}

function commonPrefix(words: readonly string[]): string {
  const [first = "", ...rest] = words;
  let length = first.length;
  for (const word of rest) {
    while (!word.startsWith(first.slice(0, length))) length -= 1;
  }
  return first.slice(0, length);
}

const assignedIn = (words: readonly string[]): string[] =>
  words.filter((word) => word.includes("=")).map((word) => word.slice(0, word.indexOf("=")));

/** The candidates for the word that ends at `cursor`. */
export function complete(line: string, cursor: number, catalog: Catalog): Completion {
  const { words, newWord, from } = tokenizeForCompletion(line.slice(0, cursor));
  const word = newWord ? "" : (words.pop() ?? "");
  if (words[0] === "rohi") words.shift();
  const assigned = new Set([...assignedIn(words), ...assignedIn(tokenizeForCompletion(line.slice(cursor)).words)]);

  const { skip, candidates: all } = suggest(locate(words), word, assigned, catalog);
  // Only a part of the word is replaced: impossible when the part before it is quoted or escaped.
  const kept = word.slice(0, skip);
  if (!line.startsWith(kept, from)) return { from, candidates: [], common: "" };
  const candidates = [...new Set(all)].filter((candidate) => candidate.startsWith(word.slice(skip)));
  return { from: from + skip, candidates, common: commonPrefix(candidates) };
}
