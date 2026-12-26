import { Fragment } from "preact";
import type { ComponentChildren } from "preact";

export interface PanelProps {
  title?: string;
  /** Accessible name; defaults to the title. */
  label?: string;
  class?: string;
  children?: ComponentChildren;
}

/** A top-level region. Panels are not nested. */
export function Panel({ title, label = title, class: extra, children }: PanelProps) {
  return (
    <section class={extra ? `panel ${extra}` : "panel"} aria-label={label}>
      {title && <h2>{title}</h2>}
      {children}
    </section>
  );
}

export interface TableProps {
  columns: readonly string[];
  label?: string;
  children?: ComponentChildren;
}

/** A table that scrolls sideways on narrow screens; the children are the `<tr>` rows of the body. */
export function Table({ columns, label, children }: TableProps) {
  return (
    <div class="table-wrap">
      <table class="table" aria-label={label}>
        <thead>
          <tr>
            {columns.map((column, index) => (
              <th key={index} scope="col">{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export interface KeyValueProps {
  items: readonly (readonly [string, ComponentChildren])[];
}

export function KeyValue({ items }: KeyValueProps) {
  return (
    <dl class="kv">
      {items.map(([name, value]) => (
        <Fragment key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** Placeholder of an empty or unavailable state. */
export function Empty({ children }: { children?: ComponentChildren }) {
  return <p class="empty">{children}</p>;
}
