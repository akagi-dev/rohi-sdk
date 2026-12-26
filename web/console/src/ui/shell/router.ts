import { signal, type ReadonlySignal } from "@preact/signals";

export const AREAS = ["dashboard", "control", "firmware"] as const;
export type Area = (typeof AREAS)[number];

const parse = (hash: string): string[] =>
  hash
    .replace(/^#\/?/, "")
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });

const current = signal<string[]>(typeof location === "undefined" ? [] : parse(location.hash));
if (typeof addEventListener !== "undefined") addEventListener("hashchange", () => (current.value = parse(location.hash)));

/** The segments of the route: `#/control/config/wireless` is `["control", "config", "wireless"]`. */
export const route: ReadonlySignal<string[]> = current;

/** The area a route belongs to; an unknown or empty route is the Dashboard. */
export const areaOf = (segments: readonly string[]): Area => AREAS.find((area) => area === segments[0]) ?? "dashboard";

/** A link target for a route, for `href`. */
export const href = (...segments: string[]): string => `#/${segments.map(encodeURIComponent).join("/")}`;

export function navigate(...segments: string[]): void {
  location.hash = href(...segments);
}
