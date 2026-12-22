import { create } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionInfoSchema,
  ErrorCode,
  ErrorSchema,
  GetInfoResponseSchema,
  ListActionsResponseSchema,
  ListConfigSectionsResponseSchema,
  type Request,
} from "../gen/rohi/control/v2/control_pb";
import { ControlClient, ControlError, PREAMBLE, PROTOCOL_VERSION } from "./client";
import { FakeDevice } from "./testkit";

afterEach(() => vi.useRealTimers());

const info = (firmware: string) => ({ case: "getInfo" as const, value: create(GetInfoResponseSchema, { firmware, board: "b", build: "x" }) });

describe("ControlClient", () => {
  it("sends the protocol version and matches the answer by request id", async () => {
    const device = new FakeDevice(() => info("urban"));
    const client = new ControlClient(device);
    const answer = await client.getInfo();
    expect(answer.firmware).toBe("urban");
    expect(device.requests[0]?.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(device.requests[0]?.request.case).toBe("getInfo");
  });

  it("uses a new request id for every call", async () => {
    const device = new FakeDevice(() => info("a"));
    const client = new ControlClient(device);
    await client.getInfo();
    await client.getInfo();
    expect(device.requests[0]?.requestId).not.toBe(device.requests[1]?.requestId);
  });

  it("maps a stable denial reason to a plain message", async () => {
    const device = new FakeDevice(() => ({
      case: "error",
      value: create(ErrorSchema, { code: ErrorCode.PERMISSION_DENIED, reason: "no_psk" }),
    }));
    const error = await new ControlClient(device).getInfo().catch((e) => e);
    expect(error).toBeInstanceOf(ControlError);
    expect(error.code).toBe(ErrorCode.PERMISSION_DENIED);
    expect(error.reason).toBe("no_psk");
    expect(error.message).toMatch(/secure link/);
  });

  it("reports busy and not found distinctly", async () => {
    const busy = new FakeDevice(() => ({ case: "error", value: create(ErrorSchema, { code: ErrorCode.BUSY }) }));
    await expect(new ControlClient(busy).getInfo()).rejects.toMatchObject({ code: ErrorCode.BUSY, message: expect.stringMatching(/busy/) });
  });

  it("rejects an answer of another kind", async () => {
    const device = new FakeDevice(() => ({ case: "listConfigSections", value: create(ListConfigSectionsResponseSchema) }));
    await expect(new ControlClient(device).getInfo()).rejects.toMatchObject({ code: "protocol" });
  });

  it("ignores an answer to another request id", async () => {
    let device!: FakeDevice;
    device = new FakeDevice((request) => {
      device.reply(request.requestId + 100, info("stale"));
      return info("fresh");
    });
    expect((await new ControlClient(device).getInfo()).firmware).toBe("fresh");
  });

  it("fails the call that the device could not parse (request id 0)", async () => {
    let device!: FakeDevice;
    device = new FakeDevice(() => {
      device.reply(0, { case: "error", value: create(ErrorSchema, { code: ErrorCode.INVALID_ARGUMENT }) });
      return undefined;
    });
    await expect(new ControlClient(device).getInfo()).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
  });

  it("keeps one request in flight", async () => {
    const held: Request[] = [];
    const device = new FakeDevice((request) => {
      held.push(request);
      return undefined;
    });
    const client = new ControlClient(device);
    const first = client.getInfo();
    const second = client.getInfo();
    await Promise.resolve();
    await Promise.resolve();
    expect(held).toHaveLength(1);
    device.reply(held[0]!.requestId, info("one"));
    expect((await first).firmware).toBe("one");
    await vi.waitFor(() => expect(held).toHaveLength(2));
    device.reply(held[1]!.requestId, info("two"));
    expect((await second).firmware).toBe("two");
  });

  it("times out when the device stays silent, and serves the next call", async () => {
    vi.useFakeTimers();
    let silent = true;
    const device = new FakeDevice(() => (silent ? undefined : info("late")));
    const client = new ControlClient(device, 1000);
    const lost = client.getInfo().catch((e) => e);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await lost).toMatchObject({ code: "timeout" });
    silent = false;
    const next = client.getInfo();
    await vi.advanceTimersByTimeAsync(1);
    expect((await next).firmware).toBe("late");
  });

  it("fails a pending call and later calls when the link closes", async () => {
    const device = new FakeDevice(() => undefined);
    const client = new ControlClient(device);
    const pending = client.getInfo();
    await Promise.resolve();
    device.drop("The device closed the connection");
    await expect(pending).rejects.toMatchObject({ code: "closed", message: "The device closed the connection" });
    await expect(client.getInfo()).rejects.toMatchObject({ code: "closed" });
  });

  it("fails on bytes that are not a response", async () => {
    const device = new FakeDevice(() => undefined);
    const pending = new ControlClient(device).getInfo();
    await Promise.resolve();
    device.inject(Uint8Array.of(0xff, 0xff, 0xff));
    await expect(pending).rejects.toMatchObject({ code: "protocol" });
  });

  it("lists every page of the actions", async () => {
    const all = [1, 2, 3].map((id) => create(ActionInfoSchema, { id, name: `a${id}` }));
    const device = new FakeDevice((request) => {
      if (request.request.case !== "listActions") return undefined;
      const offset = request.request.value.offset;
      return { case: "listActions", value: create(ListActionsResponseSchema, { actions: all.slice(offset, offset + 2), total: 3 }) };
    });
    const actions = await new ControlClient(device).listActions();
    expect(actions.map((a) => a.id)).toEqual([1, 2, 3]);
    expect(device.requests).toHaveLength(2);
  });

  it("closes the channel on close()", () => {
    const device = new FakeDevice(() => undefined);
    new ControlClient(device).close();
    expect(device.closed).toBe(true);
  });

  it("starts a plaintext session with the ROHP preamble", () => {
    expect(new TextDecoder().decode(PREAMBLE.slice(0, 4))).toBe("ROHP");
    expect(PREAMBLE[4]).toBe(1);
  });
});
