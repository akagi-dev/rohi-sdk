// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { render } from "preact";
import type { ComponentChildren } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Badge, Button, Empty, Field, InlineConfirm, KeyValue, Notice, Panel, Progress, Stale, StatusLine, Table, Tabs } from "./index";

let root: HTMLDivElement;

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
});

const show = (node: ComponentChildren) => act(() => render(node, root));

function get(selector: string): HTMLElement {
  const element = root.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`no ${selector} in ${root.innerHTML}`);
  return element;
}

const press = (element: HTMLElement, key: string, init: KeyboardEventInit = {}) =>
  act(() => void element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));

describe("Button", () => {
  it("renders the label in brackets and passes other props through", async () => {
    const onClick = vi.fn();
    await show(<Button id="go" aria-expanded={false} onClick={onClick}>Scan</Button>);
    const button = get("button");
    expect(button.textContent).toBe("[ Scan ]");
    expect(button.className).toBe("btn");
    expect(button.id).toBe("go");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.hasAttribute("aria-pressed")).toBe(false);
    button.click();
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("honours disabled, danger, small, pressed and submit", async () => {
    const onClick = vi.fn();
    await show(<Button disabled danger small pressed={false} type="submit" onClick={onClick}>Erase</Button>);
    const button = get("button");
    expect([...button.classList]).toEqual(["btn", "small", "danger"]);
    expect(button.getAttribute("type")).toBe("submit");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    button.click();
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe("Progress", () => {
  it.each([
    [-5, 0, 0],
    [Number.NaN, 0, 0],
    [41.6, 42, 13],
    [50, 50, 15],
    [250, 100, 30],
  ])("shows %s as %s%% with %s filled cells", async (percent, value, filled) => {
    await show(<Progress percent={percent} label="Installation" />);
    const bar = get("[role=progressbar]");
    expect(bar.textContent).toBe(`[${"\u2588".repeat(filled)}${"\u2591".repeat(30 - filled)}] ${value}%`);
    expect(get(".fill").textContent).toHaveLength(filled);
    expect(bar.getAttribute("aria-valuenow")).toBe(String(value));
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    expect(bar.getAttribute("aria-label")).toBe("Installation");
  });
});

describe("Tabs", () => {
  const tabs = [{ id: "a", label: "A" }, { id: "b", label: "B", badge: "2" }, { id: "c", label: "C" }];
  const roving = () => [...root.querySelectorAll("[role=tab]")].map((tab) => tab.getAttribute("tabindex"));

  it("moves, selects and wraps with the keyboard", async () => {
    const selected: string[] = [];
    const draw = (active: string) => render(<Tabs tabs={tabs} active={active} label="Sections" onSelect={select} />, root);
    const select = (id: string) => {
      selected.push(id);
      draw(id);
    };
    await act(() => draw("a"));
    expect(roving()).toEqual(["0", "-1", "-1"]);

    for (const key of ["ArrowLeft", "ArrowRight", "ArrowRight", "End", "Home"]) {
      await press(get("[aria-selected=true]"), key);
      expect(document.activeElement).toBe(get("[aria-selected=true]"));
    }
    expect(selected).toEqual(["c", "a", "b", "c", "a"]);

    await act(() => get("#tab-b").click());
    expect(roving()).toEqual(["-1", "0", "-1"]);
    expect(get("#tab-b").getAttribute("aria-controls")).toBe("panel-b");
    // Only the panel of the selected tab is sure to exist.
    expect(get("#tab-a").hasAttribute("aria-controls")).toBe(false);
    expect(get("#tab-b").textContent).toBe("B 2");
  });

  it("leaves browser shortcuts and other keys alone", async () => {
    const onSelect = vi.fn();
    await show(<Tabs tabs={tabs} active="b" label="Sections" onSelect={onSelect} />);
    await press(get("#tab-b"), "ArrowLeft", { altKey: true });
    await press(get("#tab-b"), "x");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("keeps one tab reachable when the active one is unknown", async () => {
    await show(<Tabs tabs={tabs} active="gone" label="Sections" onSelect={() => {}} />);
    expect(roving()).toEqual(["0", "-1", "-1"]);
    expect(root.querySelector("[aria-selected=true]")).toBeNull();
  });
});

describe("InlineConfirm", () => {
  it("focuses Cancel, cancels on Escape and confirms", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const outer = vi.fn();
    root.parentElement?.addEventListener("keydown", outer, { once: true });
    await show(<InlineConfirm message="Erase all data?" confirmLabel="Erase" danger onConfirm={onConfirm} onCancel={onCancel} />);
    const [confirm, cancel] = root.querySelectorAll("button");
    if (!confirm || !cancel) throw new Error("two buttons expected");
    expect(document.activeElement).toBe(cancel);
    expect(cancel.textContent).toBe("[ Cancel ]");
    expect(confirm.classList.contains("danger")).toBe(true);
    const description = get("[role=group]").getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(description)?.textContent).toBe("Erase all data?");

    await press(cancel, "Escape");
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(outer).not.toHaveBeenCalled();

    cancel.click();
    expect(onCancel).toHaveBeenCalledTimes(2);
    confirm.click();
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});

describe("Field", () => {
  it("labels the control and shows the hint and the error", async () => {
    await show(<Field label="Address" hint="ws://host:9300/"><input /></Field>);
    expect(get("label input")).toBeTruthy();
    expect(get("small.dim").textContent).toBe("ws://host:9300/");
    expect(root.querySelector("[role=alert]")).toBeNull();

    await show(<Field label="Address" error="Not a ws:// address"><input /></Field>);
    expect(get("[role=alert]").textContent).toBe("Not a ws:// address");
    expect(get("[role=alert]").className).toBe("error");
  });
});

describe("StatusLine", () => {
  it("is a polite live region with a tone and a cursor", async () => {
    await show(<StatusLine message="Ready" />);
    const line = get("[role=status]");
    expect(line.className).toBe("statusline cursor");
    expect(line.getAttribute("aria-live")).toBe("polite");

    await show(<StatusLine message="Failed" tone="error" cursor={false} />);
    expect(get("[role=status]")).toBe(line);
    expect(line.className).toBe("statusline error");
    expect(line.textContent).toBe("Failed");
  });
});

describe("stylesheets", () => {
  it("have a rule for every class the components emit", async () => {
    const css = ["base.css", "components.css"].map((name) => readFileSync(`src/style/${name}`, "utf8")).join("\n");
    await show(
      <Panel title="Device">
        <Badge /><Badge tone="ok" /><Badge tone="warn" /><Badge tone="err" /><Stale since={new Date(0)} />
        <Button small danger>X</Button>
        <Field label="L" hint="h" error="e" />
        <Table columns={["Name"]} label="T"><tr><td>1</td></tr></Table>
        <KeyValue items={[["Chip", "ESP32-C6"]]} />
        <Progress percent={1} label="P" />
        <StatusLine message="m" tone="error" />
        <Notice title="N" /><Notice tone="warn" /><Notice tone="err" />
        <InlineConfirm message="?" confirmLabel="Yes" onConfirm={() => {}} onCancel={() => {}} />
        <Tabs tabs={[{ id: "a", label: "A", badge: "1" }]} active="a" label="S" onSelect={() => {}} />
        <Empty>none</Empty>
      </Panel>,
    );
    const classes = new Set([...root.querySelectorAll("[class]")].flatMap((element) => [...element.classList]));
    expect(classes).toContain("panel");
    expect([...classes].filter((name) => !new RegExp(`\\.${name}(?![\\w-])`).test(css))).toEqual([]);
  });
});
