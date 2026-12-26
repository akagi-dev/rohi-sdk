import { describe, expect, it } from "vitest";
import { complete, type Catalog } from "./complete";

const catalog: Catalog = {
  services: () => ["wireless", "system", "status"],
  sections: () => ["wireless", "connectivity"],
  actions: (service) => (service === "wireless" ? ["wifi_scan", "wifi_reconnect", "join"] : []),
  fields: (section) =>
    section === "wireless"
      ? [
          { name: "wifi_ssid", nullable: true },
          { name: "wifi_password", nullable: true, secret: true },
          { name: "mode", variants: ["station", "standby", "off"] },
        ]
      : [],
  args: (service, action) =>
    service === "wireless" && action === "join" ? [{ name: "band", variants: ["2g", "5g"] }, { name: "key", secret: true }] : [],
};
const empty: Catalog = { services: () => [], sections: () => [], actions: () => [], fields: () => [], args: () => [] };

/** Completes at `|`, or at the end of the line. */
const at = (line: string, known = catalog) => {
  const cursor = line.indexOf("|");
  return complete(line.replace("|", ""), cursor < 0 ? line.length : cursor, known);
};

describe("complete", () => {
  it.each<[string, number, string[], string]>([
    ["st", 0, ["status"], "status"],
    ["con", 0, ["connect", "config"], "con"],
    ["  sys", 2, ["system"], "system"],
    ["rohi inf", 5, ["info"], "info"],
    ["-- st", 3, ["status"], "status"],
    ["zzz", 0, [], ""],
    // After a leading `--` the parser looks for no option of the tool behind the service, only for --help.
    ["-- wireless wifi_scan --", 22, ["--help"], "--help"],
    // Services and sections.
    ["status w", 7, ["wireless"], "wireless"],
    ["status --watch w", 15, ["wireless"], "wireless"],
    ["status wireless ", 16, [], ""],
    ["action ", 7, ["wireless", "system", "status"], ""],
    ["config ", 7, ["wireless", "connectivity", "reset"], ""],
    ["config reset ", 13, ["wireless", "connectivity"], ""],
    ["logs ", 5, ["download", "clear"], ""],
    ["logs -f ", 8, [], ""],
    ["help lo", 5, ["logs"], "logs"],
    ["help logs ", 10, ["download", "clear"], ""],
    // Actions, in both forms.
    ["action wireless wifi", 16, ["wifi_scan", "wifi_reconnect"], "wifi_"],
    ["wireless wifi_s", 9, ["wifi_scan"], "wifi_scan"],
    ["-o json wireless j", 17, ["join"], "join"],
    ["wireless -o json j", 17, ["join"], "join"],
    ["wireless join ", 14, [], ""],
    // Fields and values.
    ["config wireless ", 16, ["wifi_ssid=", "wifi_password=", "mode="], ""],
    ["config wireless mode=off wifi", 25, ["wifi_ssid=", "wifi_password="], "wifi_"],
    ["config wireless w| wifi_ssid=a", 16, ["wifi_password="], "wifi_password="],
    ["config wireless mode=sta", 21, ["station", "standby"], "sta"],
    ["config wireless mode=", 21, ["station", "standby", "off", "null"], ""],
    ["config wireless wifi_ssid=", 26, ["none", "null"], "n"],
    ["config wireless wifi_password=", 30, ["-"], "-"],
    ["config wireless wifi_password=n", 30, [], ""],
    ["config wireless other=", 16, [], ""],
    ["action wireless join ", 21, ["band=", "key="], ""],
    ["action wireless join band=", 26, ["2g", "5g"], ""],
    ["action wireless join key=", 25, ["-"], "-"],
    // Options.
    ["status -", 7, ["--watch", "--interval", "--output", "--timeout", "--help"], "--"],
    ["status -w --", 10, ["--interval", "--output", "--timeout", "--help"], "--"],
    ["config reset x --d", 15, ["--dry-run"], "--dry-run"],
    ["-o ", 3, ["human", "json"], ""],
    ["info --output=j", 14, ["json"], "json"],
    ["status --watch --interval ", 26, [], ""],
    ["config wireless -- -", 19, [], ""],
    // Quotes.
    ["status 'wir", 7, ["wireless"], "wireless"],
    ["config wireless mode='st", 21, ["station", "standby"], "sta"],
    ["config wireless 'mode=st", 16, [], ""],
  ])("%s", (line, from, candidates, common) => {
    expect(at(line)).toEqual({ from, candidates, common });
  });

  it("offers the supported commands, and each name once", () => {
    const { candidates } = at("");
    expect(candidates).toContain("clear");
    expect(candidates).not.toContain("scan");
    expect(candidates.filter((name) => name === "status")).toHaveLength(1);
  });

  it("works without anything known about a device", () => {
    expect(at("config ", empty).candidates).toEqual(["reset"]);
    expect(at("wireless ", empty)).toEqual({ from: 9, candidates: [], common: "" });
    expect(at("config wireless x=", empty).candidates).toEqual([]);
  });
});
