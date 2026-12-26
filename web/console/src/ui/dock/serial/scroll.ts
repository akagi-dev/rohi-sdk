import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";

/**
 * Keeps a scrollable element at its end while `stick` returns true: after every render, and when the element changes
 * size. A hidden element cannot scroll, so the second case also catches up when the dock or the tab is shown again.
 */
export function useStickToEnd(stick: () => boolean): RefObject<HTMLDivElement | null> {
  const element = useRef<HTMLDivElement>(null);
  const latest = useRef(stick);
  latest.current = stick;

  const scroll = () => {
    const box = element.current;
    if (box && latest.current()) box.scrollTop = box.scrollHeight;
  };
  useLayoutEffect(scroll);
  useEffect(() => {
    if (!element.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(scroll);
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  return element;
}
