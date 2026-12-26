import { useEffect, useRef, useState } from "preact/hooks";
import type { SerialLogSource } from "../../../core/serial/source";

/** Lines in the DOM at most. */
export const MAX_ROWS = 2000;
const FRAME_MS = 100;

export interface SerialView {
  /** The newest lines, without the empty one after a line break. */
  lines: readonly string[];
  /** Number of `lines[0]`. A line keeps its number while it is shown, so its row and the scroll position stay. */
  first: number;
  /** Lines the source holds. */
  total: number;
}

/** How many lines left the start of `before` to give `after`. The last line of `before` may have grown since. */
export function shift(before: readonly string[], after: readonly string[]): number {
  const complete = Math.max(0, before.length - 1);
  for (let gone = 0; gone < complete; gone++) {
    const kept = complete - gone;
    if (kept > after.length) continue;
    let same = 0;
    while (same < kept && before[gone + same] === after[same]) same++;
    if (same === kept) return gone;
  }
  return complete;
}

function read(serial: SerialLogSource, before?: SerialView): SerialView {
  const held = serial.lines();
  const total = held.at(-1) === "" ? held.length - 1 : held.length;
  const lines = held.slice(Math.max(0, total - MAX_ROWS), total);
  return { lines, first: before ? before.first + shift(before.lines, lines) : 0, total };
}

const counters = (serial: SerialLogSource) => ({
  received: serial.received.peek(),
  dropped: serial.dropped.peek(),
  linesDropped: serial.linesDropped.peek(),
});

const hasFrames = typeof requestAnimationFrame === "function";
const later = (work: () => void): number => (hasFrames ? requestAnimationFrame(work) : Number(setTimeout(work, FRAME_MS)));
const cancel = (id: number): void => (hasFrames ? cancelAnimationFrame(id) : clearTimeout(id));

/**
 * What the monitor shows of `serial`, read again at most once per frame. A pause freezes the lines only: the source keeps
 * receiving and the counters go on.
 */
export function useSerialView(serial: SerialLogSource) {
  const [view, setView] = useState(() => read(serial));
  const [counts, setCounts] = useState(() => counters(serial));
  /** Bytes received when the view was paused; null while it runs. */
  const [pausedAt, setPausedAt] = useState<number | null>(null);
  const paused = useRef(false);

  const refresh = () => {
    setView((before) => read(serial, before));
    setCounts(counters(serial));
  };

  useEffect(() => {
    let pending: number | null = null;
    const stop = serial.revision.subscribe(() => {
      pending ??= later(() => {
        pending = null;
        if (paused.current) setCounts(counters(serial));
        else refresh();
      });
    });
    return () => {
      stop();
      if (pending !== null) cancel(pending);
    };
  }, [serial]);

  return {
    ...view,
    ...counts,
    paused: pausedAt !== null,
    /** Bytes that arrived since the pause. */
    waiting: pausedAt === null ? 0 : counts.received - pausedAt,
    setPaused(on: boolean): void {
      paused.current = on;
      refresh();
      setPausedAt(on ? serial.received.peek() : null);
    },
    /** Empties the buffers and the view, also a paused one. */
    clear(): void {
      serial.clear();
      refresh();
      if (paused.current) setPausedAt(0);
    },
  };
}
