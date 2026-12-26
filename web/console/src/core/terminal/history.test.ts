import { describe, expect, it } from "vitest";
import { parse } from "./grammar";
import { History, isSensitive } from "./history";

const filled = (...lines: string[]): History => {
  const history = new History();
  for (const line of lines) history.push(line);
  return history;
};

describe("History", () => {
  it("ignores empty lines and collapses consecutive duplicates", () => {
    expect(filled("a", "", "  ", "a", "b", "a").entries()).toEqual(["a", "b", "a"]);
  });

  it("drops the oldest lines over the limit", () => {
    const history = new History(2);
    for (const line of ["a", "b", "c"]) history.push(line);
    expect(history.entries()).toEqual(["b", "c"]);
    expect(history.previous("")).toBe("c");
  });

  it("walks back and returns to the line being typed", () => {
    const history = filled("a", "b");
    expect(history.next()).toBeNull();
    expect(history.previous("dra")).toBe("b");
    expect(history.previous("b")).toBe("a");
    expect(history.previous("a")).toBeNull();
    expect(history.next()).toBe("b");
    expect(history.next()).toBe("dra");
    expect(history.next()).toBeNull();
  });

  it("starts at the newest line again after a push or a reset", () => {
    const history = filled("a", "b");
    history.previous("");
    history.previous("");
    history.push("b");
    expect(history.previous("")).toBe("b");
    history.previous("");
    history.resetCursor();
    expect(history.previous("")).toBe("b");
  });

  it("has nothing to show when empty", () => {
    expect(new History().previous("x")).toBeNull();
    expect(new History().next()).toBeNull();
  });
});

describe("isSensitive", () => {
  it.each<[string, boolean]>([
    ["config wireless wifi_ssid=a wifi_password=-", true],
    ["action identity provision secret=-", true],
    ["config wireless wifi_ssid=a wifi_password=none", false],
    ["action identity provision", false],
    ["status", false],
  ])("%s: %s", (line, expected) => {
    const parsed = parse(line);
    expect(parsed && isSensitive(parsed)).toBe(expected);
  });
});
