import { describe, expect, it } from "vitest";
import { checkUrl } from "./websocket";

describe("checkUrl", () => {
  it("accepts ws and wss", () => {
    expect(checkUrl("ws://192.168.1.50:9300/", "http:")).toMatchObject({ ok: true });
    expect(checkUrl(" wss://rohi.example/ws ", "https:")).toMatchObject({ ok: true });
  });

  it("refuses other schemes and text that is no address", () => {
    expect(checkUrl("http://x", "http:")).toMatchObject({ ok: false });
    expect(checkUrl("not a url", "http:")).toMatchObject({ ok: false });
  });

  it("explains mixed content on an HTTPS page, except for the local machine", () => {
    const blocked = checkUrl("ws://192.168.1.50:9300/", "https:");
    expect(blocked).toMatchObject({ ok: false });
    expect(blocked.ok === false && blocked.message).toMatch(/mixed content/);
    expect(checkUrl("ws://localhost:9300/", "https:")).toMatchObject({ ok: true });
    expect(checkUrl("ws://127.0.0.1:9300/", "https:")).toMatchObject({ ok: true });
    expect(checkUrl("ws://[::1]:9300/", "https:")).toMatchObject({ ok: true });
  });
});
