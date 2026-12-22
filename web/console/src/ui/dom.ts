type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | boolean | number | ((e: Event) => void) | undefined>;

/** Creates an element; `on*` attributes are event listeners and `false`/`undefined` attributes are omitted. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (typeof value === "function") el.addEventListener(name.slice(2).toLowerCase(), value);
    else if (name === "class") el.className = String(value);
    else if (value === true) el.setAttribute(name, "");
    else el.setAttribute(name, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return el;
}

export const clear = (el: Element): void => el.replaceChildren();

export type Notify = (message: string, kind?: "info" | "error") => void;

/** Runs `work`, reports a failure through `notify` and always re-enables the buttons. */
export async function guarded(buttons: HTMLButtonElement[], notify: Notify, work: () => Promise<void>): Promise<void> {
  for (const b of buttons) b.disabled = true;
  try {
    await work();
  } catch (e) {
    notify(e instanceof Error ? e.message : String(e), "error");
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

export function button(label: string, onclick: (e: Event) => void, extra: Attrs = {}): HTMLButtonElement {
  return h("button", { type: "button", class: "btn small", onclick, ...extra }, `[ ${label} ]`);
}
