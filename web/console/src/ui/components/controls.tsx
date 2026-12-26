import type { ButtonHTMLAttributes, ComponentChildren } from "preact";
import { useEffect, useId, useRef } from "preact/hooks";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "class" | "className"> {
  small?: boolean;
  danger?: boolean;
  type?: "button" | "submit";
  /** State of a toggle button (`aria-pressed`). */
  pressed?: boolean;
  children?: ComponentChildren;
}

/** A `[ Label ]` button; every other prop, `ref` included, goes to the `<button>`. */
export function Button({ small, danger, type = "button", pressed, children, ...rest }: ButtonProps) {
  return (
    <button {...rest} type={type} class={`btn${small ? " small" : ""}${danger ? " danger" : ""}`} aria-pressed={pressed}>
      [ {children} ]
    </button>
  );
}

export interface FieldProps {
  label: string;
  hint?: string;
  error?: string;
  /** The one form control that the label names. */
  children?: ComponentChildren;
}

export function Field({ label, hint, error, children }: FieldProps) {
  return (
    <label>
      {label}
      {children}
      {hint && <small class="dim">{hint}</small>}
      {error && <small class="error" role="alert">{error}</small>}
    </label>
  );
}

export interface InlineConfirmProps {
  message: ComponentChildren;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** An inline question instead of a modal dialog: it takes the focus on Cancel, and Escape cancels. */
export function InlineConfirm({ message, confirmLabel, cancelLabel = "Cancel", danger, onConfirm, onCancel }: InlineConfirmProps) {
  const cancel = useRef<HTMLButtonElement>(null);
  const messageId = useId();
  useEffect(() => cancel.current?.focus(), []);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    onCancel();
  };

  return (
    <div class="confirm" role="group" aria-label={`Confirm: ${confirmLabel}`} aria-describedby={messageId} onKeyDown={onKeyDown}>
      <span id={messageId} class="confirm-message">{message}</span>
      <Button danger={danger} onClick={() => onConfirm()}>{confirmLabel}</Button>
      <Button ref={cancel} onClick={() => onCancel()}>{cancelLabel}</Button>
    </div>
  );
}

export interface TabsProps {
  tabs: readonly { id: string; label: string; badge?: string }[];
  active: string;
  onSelect: (id: string) => void;
  label: string;
}

/** The tab strip only: the caller renders `<div id="panel-ID" role="tabpanel" aria-labelledby="tab-ID">`. */
export function Tabs({ tabs, active, onSelect, label }: TabsProps) {
  // An unknown `active` still leaves one tab reachable with the keyboard.
  const current = Math.max(0, tabs.findIndex((tab) => tab.id === active));

  const onKeyDown = (event: KeyboardEvent & { currentTarget: HTMLElement }) => {
    // Alt+Left is "back" in browsers.
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const targets: Record<string, number> = {
      ArrowLeft: (current - 1 + tabs.length) % tabs.length,
      ArrowRight: (current + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    const index = targets[event.key];
    const next = index === undefined ? undefined : tabs[index];
    if (index === undefined || !next) return;
    event.preventDefault();
    event.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")[index]?.focus();
    onSelect(next.id);
  };

  return (
    <div class="tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map((tab, index) => (
        <button
          key={tab.id}
          id={`tab-${tab.id}`}
          type="button"
          class="tab"
          role="tab"
          aria-selected={tab.id === active}
          // Only the panel of the selected tab is sure to exist.
          aria-controls={tab.id === active ? `panel-${tab.id}` : undefined}
          tabIndex={index === current ? 0 : -1}
          onClick={() => onSelect(tab.id)}
        >
          {tab.label}
          {tab.badge && <> <span class="badge">{tab.badge}</span></>}
        </button>
      ))}
    </div>
  );
}
