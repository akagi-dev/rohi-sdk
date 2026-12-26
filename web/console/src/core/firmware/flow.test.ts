import { effect } from "@preact/signals";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PortBusyError, SerialPorts } from "../serial/ports";
import { SerialLogSource } from "../serial/source";
import type { Connection } from "./esptool";
import { FirmwareFlow, isBuildOf } from "./flow";
import { COMMIT, fakeRelease, fakeRom, image } from "./testkit";

const c3 = image("esp32c3", 4);
const c6 = image("esp32c6", 8);

/** One physical port, used by the monitor and by the Flasher; `calls` is what happened to it, in order. */
function fakePort(calls: string[], openErrors = 0) {
  const port = {
    readable: null as ReadableStream<Uint8Array> | null,
    async open(o: { baudRate: number }) {
      calls.push(`open ${o.baudRate}`);
      if (openErrors-- > 0) throw new Error("Failed to open serial port.");
      this.readable = new ReadableStream<Uint8Array>();
    },
    async setSignals(s: { requestToSend?: boolean }) {
      if (s.requestToSend) calls.push("pulse reset");
    },
    async close() {
      if (this.readable?.locked) throw new Error("the stream is locked");
      await new Promise((r) => setTimeout(r, 5));
      this.readable = null;
      calls.push("close");
    },
  };
  return port as unknown as SerialPort;
}

interface SetupOptions {
  rom?: Parameters<typeof fakeRom>[0];
  release?: ReturnType<typeof fakeRelease>;
  openErrors?: number;
  connect?: () => Promise<Connection>;
}

function setup(options: SetupOptions = {}) {
  const calls: string[] = [];
  const port = fakePort(calls, options.openErrors);
  const ports = new SerialPorts();
  const serial = new SerialLogSource(ports);
  const release = options.release ?? fakeRelease([c3, c6]);
  const { session } = fakeRom(options.rom, calls);
  const connect = vi.fn(async (): Promise<Connection> => {
    calls.push("connect");
    return { session, port, close: async () => void calls.push(`disconnect (${ports.owner.value})`) };
  });
  const flow = new FirmwareFlow(ports, serial, { fetch: release.fetch, connect: options.connect ?? connect });
  const states: string[] = [];
  effect(() => {
    const state = flow.state.value;
    const text = state.kind === "installing" ? `${state.stage} ${state.percent}` : state.kind;
    if (states.at(-1) !== text) states.push(text);
  });
  return { calls, port, ports, serial, release, session, connect, flow, states };
}

async function ready(options?: SetupOptions) {
  const s = setup(options);
  await s.flow.start();
  await s.flow.selectChip("esp32c3");
  expect(s.flow.state.value.kind).toBe("ready");
  s.flow.consent.value = true;
  return s;
}

const failure = (flow: FirmwareFlow) => {
  const state = flow.state.value;
  if (state.kind !== "failed") throw new Error(`state is ${state.kind}`);
  return state.message;
};

afterEach(() => void vi.useRealTimers());

describe("releases", () => {
  it.each<[string, Parameters<typeof fakeRelease>]>([
    ["missing", [[c3], { files: { "manifest.json": null } }]],
    ["malformed", [[c3], { files: { "manifest.json": "<!doctype html>" } }]],
    ["empty", [[]]],
  ])("a %s manifest is no release", async (_name, args) => {
    const { flow, states } = setup({ release: fakeRelease(...args) });
    await flow.start();
    expect(states).toEqual(["loading-manifest", "no-release"]);
    expect(flow.manifest.value).toBeNull();
    expect(flow.firmwares()).toEqual([]);
  });

  it("tries again after a failed load, and loads a good manifest once", async () => {
    const release = fakeRelease([c3, c6]);
    let online = false;
    const { flow } = setup({
      release: { ...release, fetch: async (url) => (online ? release.fetch(url) : Promise.reject(new TypeError("Failed to fetch"))) },
    });
    await flow.start();
    expect(flow.state.value.kind).toBe("no-release");
    online = true;
    await Promise.all([flow.start(), flow.start()]);
    await flow.start();
    expect(flow.state.value.kind).toBe("choosing");
    expect(release.requests).toEqual(["/flasher/firmware/nightly/manifest.json?v=manifest"]);
  });

  it("retries a release that could not be read", async () => {
    const release = fakeRelease([c3, c6]);
    let online = false;
    const { flow } = setup({
      release: { ...release, fetch: async (url) => (online ? release.fetch(url) : Promise.reject(new TypeError("Failed to fetch"))) },
    });
    await flow.start();
    expect(flow.state.value.kind).toBe("no-release");
    online = true;
    await flow.retry();
    expect(flow.state.value.kind).toBe("choosing");
    expect(flow.manifest.value?.commit).toBe(COMMIT);
  });

  it("retries a failed download against the release that is published now", async () => {
    // The page holds the manifest of an older release; the site serves a newer one under the same file names.
    const old = fakeRelease([c3, c6]);
    const newer = fakeRelease([image("esp32c3", 8), c6], { commit: "1".repeat(40) });
    let current = old;
    const { flow } = setup({ release: { ...old, fetch: (url) => current.fetch(url) } });
    await flow.start();
    current = newer;
    await flow.selectChip("esp32c3");
    expect(flow.state.value).toMatchObject({ kind: "failed" });
    expect(flow.image.value).toBeNull();
    // Choosing again does not help: the manifest is the old one.
    await flow.selectChip("esp32c3");
    expect(flow.state.value.kind).toBe("failed");

    flow.consent.value = true;
    await flow.retry();
    expect(flow.manifest.value?.commit).toBe("1".repeat(40));
    expect(flow.chip.value).toBe("esp32c3");
    expect(flow.state.value.kind).toBe("ready");
    expect(flow.image.value?.image).toEqual(image("esp32c3", 8));
    expect(flow.consent.value).toBe(false);
  });

  it("does not retry during an install", async () => {
    const s = await ready();
    const run = s.flow.install();
    const before = s.release.requests.length;
    await s.flow.retry();
    expect(s.release.requests).toHaveLength(before);
    await run;
    await s.serial.close();
  });

  it("selects the only firmware, then downloads and verifies the chosen chip", async () => {
    const { flow, release, states } = setup();
    await flow.start();
    expect(flow.firmware.value).toBe("altruist-urban");
    expect(flow.chips()).toEqual(["esp32c3", "esp32c6"]);
    expect(flow.chip.value).toBe("");
    await flow.selectChip("esp32c6");
    expect(states).toEqual(["loading-manifest", "choosing", "downloading", "ready"]);
    expect(release.requests.at(-1)).toBe(`/flasher/firmware/nightly/altruist-urban-esp32c6.bin?v=${COMMIT}`);
    expect(flow.image.value?.artifact.target).toBe("esp32c6");
  });

  it("downloads at once when there is one firmware for one chip", async () => {
    const { flow } = setup({ release: fakeRelease([c3]) });
    await flow.start();
    expect(flow.chip.value).toBe("esp32c3");
    expect(flow.state.value.kind).toBe("ready");
  });

  it.each<[string, BodyInit | null, RegExp]>([
    ["a wrong digest", c3.slice().fill(1, 100, 200), /could not be loaded: .*does not match the release digest/],
    ["a missing file", null, /could not be loaded: .*HTTP 404/],
  ])("fails on %s and offers nothing to install", async (_name, body, message) => {
    const { flow, connect } = setup({ release: fakeRelease([c3, c6], { files: { "altruist-urban-esp32c3.bin": body } }) });
    await flow.start();
    await flow.selectChip("esp32c3");
    expect(failure(flow)).toMatch(message);
    expect(flow.image.value).toBeNull();
    flow.consent.value = true;
    await flow.install();
    expect(connect).not.toHaveBeenCalled();
  });

  it("keeps the last selection when an earlier download ends later, and drops the consent", async () => {
    const release = fakeRelease([c3, c6]);
    let deliver = () => {};
    const held = new Promise<void>((resolve) => (deliver = resolve));
    const { flow } = setup({
      release: { ...release, fetch: async (url) => (String(url).includes("esp32c3") && (await held), release.fetch(url)) },
    });
    await flow.start();
    const slow = flow.selectChip("esp32c3");
    flow.consent.value = true;
    await flow.selectChip("esp32c6");
    deliver();
    await slow;
    expect(flow.image.value?.artifact.target).toBe("esp32c6");
    expect(flow.consent.value).toBe(false);
  });
});

describe("install", () => {
  it("needs the consent", async () => {
    const { flow, connect } = await ready();
    flow.consent.value = false;
    await flow.install();
    expect(connect).not.toHaveBeenCalled();
  });

  it("inspects, writes, resets and only then is done", async () => {
    const { flow, states, session } = await ready();
    states.length = 0;
    let finish = () => {};
    session.reset = () => new Promise((resolve) => (finish = resolve));
    const run = flow.install();
    await vi.waitFor(() => expect(states.at(-1)).toBe("reset 100"));
    expect(states).toEqual(["select 0", "inspect 0", "write 0", "write 100", "reset 100"]);
    finish();
    await run;
    expect(states.at(-1)).toBe("done");
    expect(flow.consent.value).toBe(false);
    expect(flow.image.value).not.toBeNull();
  });

  it.each([
    ["another chip", { chip: "ESP32-C6" }, /This device is ESP32-C6/],
    ["secure boot", { security: { secureBoot: true, flashEncryption: false, secureDownload: false } }, /Secure Boot/],
    ["too little flash", { flash: 2 << 20 }, /2 MB of flash/],
  ])("refuses %s before any write", async (_name, rom, message) => {
    const { flow, calls } = await ready({ rom });
    await flow.install();
    expect(failure(flow)).toMatch(message);
    expect(failure(flow)).toContain("Nothing was written");
    expect(calls).toEqual(["connect", "disconnect (flasher)"]);
  });

  it("is done, and says that the device was not restarted, when only the reset fails", async () => {
    const s = await ready();
    s.session.reset = async () => Promise.reject(new Error("The device has been lost."));
    await s.flow.install();
    // Written and compared with the image: not a failed install, and not a claim that the device restarted.
    expect(s.flow.state.value).toEqual({ kind: "done", restarted: false });
    expect(s.ports.owner.value).not.toBe("flasher");
    expect(s.calls).toContain("disconnect (flasher)");
    await s.serial.close();
  });

  it("says the device may not start when the write fails", async () => {
    const { flow, session, serial, ports } = await ready();
    session.write = async () => Promise.reject(new Error("The device has been lost."));
    await flow.install();
    expect(failure(flow)).toBe("Installation failed: The device has been lost.\nThe device may not start until you install again.");
    expect(ports.owner.value).toBeNull();
    expect(serial.state.value).toBe("closed");
    expect(flow.image.value).not.toBeNull();
  });

  it.each([
    ["NotFoundError", "No device was selected."],
    ["SecurityError", "The browser did not open the device dialog. Press Connect and install again."],
    ["NetworkError", "Installation failed: x\nNothing was written to the device."],
  ])("explains a %s of the connection", async (name, message) => {
    const { flow, ports } = await ready({ connect: async () => Promise.reject(new DOMException("x", name)) });
    await flow.install();
    expect(failure(flow)).toBe(message);
    expect(ports.owner.value).toBeNull();
  });
});

describe("port hand-over", () => {
  it("closes the monitor before it connects and gives the port back for the boot log", async () => {
    const { flow, serial, ports, port, calls } = await ready();
    await serial.open(port);
    await flow.install();
    expect(calls).toEqual([
      "open 115200", "close", // the monitor
      "connect", `write ${c3.length}`, "reset", "disconnect (flasher)",
      "open 115200", "pulse reset", // the boot log
    ]);
    expect(serial.state.value).toBe("open");
    expect(ports.owner.value).toBe("monitor");
    expect(serial.lines()).toContain("-- Released for the Flasher --");
    expect(serial.lines()).toContain("-- Device reset --");
    await serial.close();
  });

  it("keeps the monitor and a second install out while it runs", async () => {
    const { flow, serial, ports, port, session, connect, calls } = await ready();
    await serial.open(port);
    let fail = (_: Error) => {};
    session.write = () => new Promise((_, reject) => (fail = reject));
    const run = flow.install();
    await vi.waitFor(() => expect(flow.state.value).toMatchObject({ stage: "write" }));
    expect(serial.notice.value).toBe("Released for the Flasher");
    expect(flow.busy.value).toBe(true);
    await expect(serial.open(port)).rejects.toBeInstanceOf(PortBusyError);
    flow.consent.value = true;
    await flow.install();
    await flow.selectChip("esp32c6");
    expect(connect).toHaveBeenCalledOnce();
    expect(flow.chip.value).toBe("esp32c3");
    fail(new Error("x"));
    await run;
    expect(ports.owner.value).toBeNull();
    expect(flow.busy.value).toBe(false);
    expect(calls.filter((c) => c.startsWith("open"))).toHaveLength(1);
  });

  it("does not start while the Flasher lease is held elsewhere", async () => {
    const { flow, ports, connect } = await ready();
    const lease = await ports.acquire("flasher", async () => {});
    expect(flow.busy.value).toBe(true);
    await flow.install();
    expect(connect).not.toHaveBeenCalled();
    lease.release();
    expect(flow.busy.value).toBe(false);
  });

  it("waits for the device to come back", async () => {
    const s = await ready({ openErrors: 3 });
    vi.useFakeTimers();
    const run = s.flow.install();
    await vi.advanceTimersByTimeAsync(5000);
    await run;
    expect(s.calls.filter((c) => c.startsWith("open"))).toHaveLength(4);
    expect(s.serial.state.value).toBe("open");
    expect(s.flow.state.value.kind).toBe("done");
  });

  it("leaves the monitor closed when the user closes it during the hand-over", async () => {
    const s = await ready();
    const open = s.port.open.bind(s.port);
    // The port takes a while to open, and the user presses Close meanwhile.
    s.port.open = async (options) => {
      await new Promise((r) => setTimeout(r, 200));
      return open(options);
    };
    const run = s.flow.install();
    await vi.waitFor(() => expect(s.serial.state.value).toBe("opening"), { interval: 5 });
    await s.serial.close();
    await run;
    await new Promise((r) => setTimeout(r, 700));
    expect(s.serial.state.value).toBe("closed");
    expect(s.calls.filter((c) => c.startsWith("open"))).toHaveLength(1);
    expect(s.calls).not.toContain("pulse reset");
    expect(s.flow.state.value.kind).toBe("done");
  });

  it("stays done when the boot log cannot be shown", async () => {
    const s = await ready({ openErrors: 100 });
    vi.useFakeTimers();
    const run = s.flow.install();
    await vi.advanceTimersByTimeAsync(10_000);
    await run;
    expect(s.calls.filter((c) => c.startsWith("open"))).toHaveLength(8);
    expect(s.serial.lines().join()).toContain("The port could not be opened");
    expect(s.flow.state.value.kind).toBe("done");
  });
});

describe("isBuildOf", () => {
  it.each([
    ["urban-esp32c6/0.8.0+7ea7a403.20261122", true],
    ["urban-esp32c6/0.8.0+5c582f4a.20261122", false],
    ["urban-esp32c6/0.8.0", undefined],
    ["urban-esp32c6/0.8.0+7ea7a4.20261122", undefined],
    ["", undefined],
  ])("%s", (build, expected) => expect(isBuildOf(build, COMMIT)).toBe(expected));
});
