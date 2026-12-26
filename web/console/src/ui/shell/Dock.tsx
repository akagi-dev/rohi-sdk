import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Tabs } from "../components";

export interface DockTab {
  id: string;
  label: string;
  /** Short state shown next to the label, for example `open` or `following`. */
  status?: string;
  render: () => ComponentChildren;
}

const MIN_REM = 8;
const RESERVED_REM = 16;
const STEP_PX = 24;
const KEY = "rohi.dock.height";

const stored = (): number | null => {
  try {
    const value = Number(localStorage.getItem(KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
};

/**
 * The bottom dock of every screen: collapsed by default, expandable, resizable by dragging its top edge or with the
 * arrow keys on it. On a narrow screen it opens as a bottom sheet over the page. The tabs stay mounted while the dock
 * is collapsed, so their output and their connections are kept.
 */
export function Dock({ tabs, label, initial }: { tabs: readonly DockTab[]; label: string; /** Opens on this tab. */ initial?: string }) {
  const [open, setOpen] = useState(tabs.some((tab) => tab.id === initial));
  const [active, setActive] = useState(tabs.find((tab) => tab.id === initial)?.id ?? tabs[0]?.id ?? "");
  const [height, setHeight] = useState<number | null>(stored);
  const body = useRef<HTMLDivElement>(null);
  const grip = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const opened = useRef(open);
  opened.current = open;

  /** Shows or hides the dock. What is hidden cannot keep the focus: it goes to the toggle, which stays. */
  const show = (next: boolean) => {
    const focused = document.activeElement;
    if (!next && focused && (body.current?.contains(focused) || grip.current === focused)) toggle.current?.focus();
    setOpen(next);
  };
  const drag = useRef<{ y: number; height: number } | null>(null);

  const clamp = (value: number): number => {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    // As the stylesheet: the bars above and a strip of the page keep their room.
    return Math.round(Math.max(MIN_REM * rem, Math.min(value, innerHeight - RESERVED_REM * rem)));
  };
  const resize = (value: number) => {
    const next = clamp(value);
    setHeight(next);
    try {
      localStorage.setItem(KEY, String(next));
    } catch {
      // Private mode: the size is kept for this page only.
    }
  };
  const currentHeight = () => body.current?.getBoundingClientRect().height ?? 0;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === "`") {
        event.preventDefault();
        // A held key repeats: one press is one change.
        if (!event.repeat) show(!opened.current);
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  const select = (id: string) => {
    setActive(id);
    show(true);
  };

  return (
    <footer class={`dock${open ? " open" : ""}`} aria-label={label}>
      <div
        class="dock-grip"
        ref={grip}
        role="separator"
        aria-orientation="horizontal"
        aria-label={`Resize the ${label.toLowerCase()}`}
        aria-valuenow={Math.round(height ?? 0)}
        tabIndex={open ? 0 : -1}
        hidden={!open}
        onPointerDown={(event) => {
          drag.current = { y: event.clientY, height: currentHeight() };
          (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (drag.current) resize(drag.current.height + drag.current.y - event.clientY);
        }}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
        onKeyDown={(event) => {
          const step = event.key === "ArrowUp" ? STEP_PX : event.key === "ArrowDown" ? -STEP_PX : 0;
          if (!step) return;
          event.preventDefault();
          resize(currentHeight() + step);
        }}
      />
      <div class="dock-bar">
        <button
          type="button"
          class="dock-toggle"
          ref={toggle}
          aria-expanded={open}
          aria-controls="dock-body"
          title="Ctrl+` opens and closes the dock"
          onClick={() => show(!open)}
        >
          <span aria-hidden="true">{open ? "\u25BC" : "\u25B2"}</span> {open ? "Hide" : "Show"}
        </button>
        <Tabs
          label={label}
          active={open ? active : ""}
          onSelect={select}
          tabs={tabs.map((tab) => ({ id: tab.id, label: tab.label, badge: tab.status }))}
        />
      </div>
      <div id="dock-body" class="dock-body" ref={body} hidden={!open} style={height ? { height: `${height}px` } : undefined}>
        {tabs.map((tab) => (
          <div key={tab.id} id={`panel-${tab.id}`} class="dock-panel" role="tabpanel" aria-labelledby={`tab-${tab.id}`} hidden={tab.id !== active}>
            {tab.render()}
          </div>
        ))}
      </div>
    </footer>
  );
}
