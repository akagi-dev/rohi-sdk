import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { useServices } from "../../app/services";
import { targetGroup, type LogEntry } from "../../core/logs/buffer";
import { exportJsonLines, exportName, exportText } from "../../core/logs/export";
import { LEVELS, type LogLevel } from "../../core/logs/line";
import "../../style/dock-tabs.css";
import { Button } from "../components";
import { download } from "../download";
import { LogRow } from "./logs/LogRow";
import { useStickToEnd } from "./serial/scroll";

/** Rows in the DOM at most. */
const MAX_ROWS = 500;
/** How far from the end, in pixels, still counts as being at the end. */
const END_SLACK = 8;

let nextKey = 0;
const keys = new WeakMap<LogEntry, number>();
/** Entries have no unique field: the device may send a sequence again. */
function keyOf(entry: LogEntry): number {
  let key = keys.get(entry);
  if (key === undefined) keys.set(entry, (key = nextKey++));
  return key;
}

/** Groups, then the full targets that are not a group themselves. `selected` stays listed after its records are gone. */
function categories(targets: readonly string[], selected: string): { groups: string[]; full: string[] } {
  const all = [...new Set(selected ? [...targets, selected] : targets)].filter(Boolean).sort();
  return { groups: [...new Set(all.map(targetGroup))].filter(Boolean).sort(), full: all.filter((target) => target !== targetGroup(target)) };
}

/** The structured log of the device, read through the control protocol. It has nothing to do with the serial port. */
export function Logs() {
  const { session, logs } = useServices();
  const { buffer } = logs;
  const [minLevel, setMinLevel] = useState<LogLevel | "">("");
  const [category, setCategory] = useState("");
  const [text, setText] = useState("");
  const [exported, setExported] = useState("");
  const atEnd = useRef(true);
  const output = useStickToEnd(() => atEnd.current);
  // No scroll event tells that the content went away or shrank until it fits: then there is nothing above the end.
  useLayoutEffect(() => {
    const box = output.current;
    if (box && box.clientHeight > 0 && box.scrollHeight <= box.clientHeight) atEnd.current = true;
  });

  const revision = buffer.revision.value;
  const live = session.live.value;
  const available = logs.available.value;
  const following = logs.following.value;
  const dropped = buffer.dropped.value;
  const entries = buffer.entries();
  const matching = useMemo(
    () => buffer.filtered({ minLevel: minLevel || undefined, targets: category ? new Set([category]) : undefined, text }),
    [buffer, revision, minLevel, category, text],
  );
  const { groups, full } = useMemo(() => categories(buffer.targets(), category), [buffer, revision, category]);
  const rows = useMemo(() => matching.slice(-MAX_ROWS).map((entry) => <LogRow key={keyOf(entry)} entry={entry} />), [matching]);

  // Without a log service there is nothing to ask for again.
  useEffect(() => {
    if (available === false) logs.follow(false);
  }, [logs, available]);

  const missing = live && available === false;
  const usable = live && !missing;
  const state = !live
    ? "not connected"
    : missing
      ? "no log service on this device"
      : logs.loading.value
        ? "loading…"
        : following
          ? "following"
          : "ready";

  const hint = (): string => {
    if (entries.length > 0) return "No record passes the filter.";
    if (!live) return "Not connected. Connect a device, then press Load.";
    if (missing) return "This firmware has no log service.";
    if (available === null) return "Press Load to read what the device holds now.";
    return "No records here. Press Load to read what the device logged since the last read.";
  };

  const save = (extension: "log" | "jsonl") => {
    const all = buffer.entries();
    const name = exportName(new Date(), extension);
    if (extension === "log") download(name, exportText(all), "text/plain;charset=utf-8");
    else download(name, exportJsonLines(all), "application/x-ndjson");
    setExported(`exported ${all.length} entries to ${name}`);
  };
  const exportTitle = `Save all ${entries.length} entries read so far, also those the filter hides`;

  return (
    <>
      <div class="toolbar dock-tools">
        <Button small disabled={!usable} title="Read what the device holds now" onClick={() => void logs.load()}>Load</Button>
        <Button small pressed={following} disabled={!usable} title="Keep asking the device for new records" onClick={() => logs.follow(!following)}>
          Follow
        </Button>
        <select
          aria-label="Minimum level"
          title="The least severe level shown"
          value={minLevel}
          onChange={(event) => setMinLevel(event.currentTarget.value as LogLevel | "")}
        >
          <option value="">all levels</option>
          {LEVELS.map((level) => <option key={level} value={level}>{level}</option>)}
        </select>
        <select aria-label="Category" title="Show one group or one target" value={category} onChange={(event) => setCategory(event.currentTarget.value)}>
          <option value="">all categories</option>
          {groups.length > 0 && <optgroup label="Groups">{groups.map((name) => <option key={name} value={name}>{name}</option>)}</optgroup>}
          {full.length > 0 && <optgroup label="Targets">{full.map((name) => <option key={name} value={name}>{name}</option>)}</optgroup>}
        </select>
        <input
          type="search"
          aria-label="Search the log"
          title="Searches the target and the message"
          placeholder="Search"
          value={text}
          onInput={(event) => setText(event.currentTarget.value)}
        />
        <Button
          small
          title="Clears this view only. The log on the device is untouched, and records already read are not read again."
          onClick={() => {
            logs.clear();
            setExported("");
          }}
        >
          Clear
        </Button>
        <Button small disabled={entries.length === 0} title={exportTitle} onClick={() => save("log")}>Export .log</Button>
        <Button small disabled={entries.length === 0} title={exportTitle} onClick={() => save("jsonl")}>Export .jsonl</Button>
      </div>
      <div class="dock-status">
        <span role="status">{state}</span>
        <span>{matching.length} / {entries.length} entries</span>
        {matching.length > MAX_ROWS && <span>showing the newest {MAX_ROWS} of {matching.length}</span>}
        {dropped > 0 && <span class="warn">{dropped} dropped from the local buffer</span>}
        {logs.error.value && <span class="error" role="alert">{logs.error.value}</span>}
        {exported && <span role="status">{exported}</span>}
      </div>
      <div
        class="dock-output"
        ref={output}
        role="log"
        aria-label="Device log"
        tabIndex={0}
        onScroll={({ currentTarget: box }) => {
          // A hidden tab has no size and says nothing about where the user was.
          if (box.clientHeight > 0) atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight <= END_SLACK;
        }}
      >
        {rows.length > 0 ? rows : <span class="dim">{hint()}</span>}
      </div>
    </>
  );
}
