import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { FeedPageSchema, type FeedPage } from "../../gen/rohi/control/v2/control_pb";
import { LogBuffer } from "./buffer";
import { ControlLogClient, type TailSource } from "./client";

const lines = (...sequences: number[]) => sequences.map((n) => `${n} 5 - INFO t: m${n}\n`).join("");

const page = (data: string, init: Omit<MessageInitShape<typeof FeedPageSchema>, "data" | "$typeName">): FeedPage =>
  create(FeedPageSchema, { session: 7, ...init, data: new TextEncoder().encode(data) });

/** Answers the calls in order with the scripted pages, and records what was asked. */
class Script implements TailSource {
  readonly asked: [number, bigint][] = [];
  constructor(private readonly answers: (FeedPage | Error | Promise<FeedPage>)[]) {}

  async tail(session: number, after: bigint): Promise<FeedPage> {
    this.asked.push([session, after]);
    const answer = this.answers.shift();
    if (!answer) throw new Error("not scripted");
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

function setup(...answers: (FeedPage | Error | Promise<FeedPage>)[]) {
  const source = new Script(answers);
  const buffer = new LogBuffer();
  const client = new ControlLogClient(source, buffer);
  const shown = () =>
    buffer.entries().map((e) => {
      if (e.kind === "record") return `${e.session}:${e.record.sequence}`;
      return e.kind === "gap" ? `${e.session}:gap ${e.lost}` : `${e.session}:restart`;
    });
  const state = () => [client.session.value, client.cursor.value];
  return { source, buffer, client, shown, state };
}

/** A device that keeps `held` records and answers two per page, like `read_page` of the firmware. */
class Device implements TailSource {
  session = 1;
  newest = 0;
  calls = 0;
  constructor(private readonly held: number) {}

  async tail(session: number, after: bigint): Promise<FeedPage> {
    this.calls++;
    const oldest = Math.max(1, this.newest - this.held + 1);
    const reset = session !== 0 && (session !== this.session || Number(after) > this.newest);
    const fromStart = reset || session === 0 || after === 0n;
    const wanted = fromStart ? oldest : Number(after) + 1;
    const first = Math.max(wanted, oldest);
    const sequences = [first, first + 1].filter((n) => n <= this.newest);
    return page(lines(...sequences), {
      session: this.session,
      cursor: BigInt(sequences.at(-1) ?? (fromStart ? 0 : after)),
      oldestSequence: BigInt(oldest),
      newestSequence: BigInt(this.newest),
      reset,
      gap: BigInt(first - wanted),
    });
  }
}

describe("loadRecent", () => {
  it("reads page by page up to the newest record of the first page", async () => {
    const t = setup(
      page(lines(1, 2), { cursor: 2n, newestSequence: 4n }),
      // A record logged meanwhile does not prolong the snapshot.
      page(lines(3, 4), { cursor: 4n, newestSequence: 5n }),
    );
    expect(await t.client.loadRecent()).toBe(4);
    expect(t.source.asked).toEqual([[0, 0n], [7, 2n]]);
    expect(t.shown()).toEqual(["7:1", "7:2", "7:3", "7:4"]);
    expect(t.state()).toEqual([7, 4n]);
  });

  it("asks once when the device holds nothing", async () => {
    const t = setup(page("", { cursor: 0n, oldestSequence: 1n, newestSequence: 0n }));
    expect(await t.client.loadRecent()).toBe(0);
    expect(t.state()).toEqual([7, 0n]);
    expect(t.buffer.revision.value).toBe(0);
  });

  it("continues from the cursor and repeats nothing", async () => {
    const device = new Device(8);
    const buffer = new LogBuffer();
    const client = new ControlLogClient(device, buffer);
    device.newest = 5;
    expect(await client.loadRecent()).toBe(5);
    expect(await client.loadRecent()).toBe(0);
    device.newest = 8;
    expect(await client.loadRecent()).toBe(3);
    const sequences = buffer.entries().map((e) => (e.kind === "record" ? Number(e.record.sequence) : e.kind));
    expect(sequences).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("marks a restart in the middle and reads the new boot to its newest record", async () => {
    const t = setup(
      page(lines(1, 2), { cursor: 2n, newestSequence: 9n }),
      page(lines(1), { session: 8, cursor: 1n, newestSequence: 2n, reset: true }),
      page(lines(2), { session: 8, cursor: 2n, newestSequence: 2n }),
    );
    expect(await t.client.loadRecent()).toBe(4);
    expect(t.source.asked).toEqual([[0, 0n], [7, 2n], [8, 1n]]);
    expect(t.shown()).toEqual(["7:1", "7:2", "8:restart", "8:1", "8:2"]);
  });

  it("is bounded when the device always has more", async () => {
    let calls = 0;
    const source: TailSource = {
      tail: async (_, after) => {
        calls++;
        return page(lines(Number(after) + 1), { cursor: after + 1n, newestSequence: 1_000_000n });
      },
    };
    const client = new ControlLogClient(source, new LogBuffer());
    expect(await client.loadRecent()).toBe(64);
    expect(await client.poll()).toBe(64);
    expect(calls).toBe(128);
  });
});

describe("poll", () => {
  it("reads until nothing is new", async () => {
    const t = setup(
      page(lines(1), { cursor: 1n, newestSequence: 1n }),
      page(lines(2, 3), { cursor: 3n, newestSequence: 4n }),
      page(lines(4), { cursor: 4n, newestSequence: 4n }),
      page("", { cursor: 4n, newestSequence: 4n }),
    );
    await t.client.loadRecent();
    expect(await t.client.poll()).toBe(3);
    expect(t.source.asked.slice(1)).toEqual([[7, 1n], [7, 3n], [7, 4n]]);
    expect(t.shown()).toEqual(["7:1", "7:2", "7:3", "7:4"]);
  });

  it("marks overwritten records before the records of the page", async () => {
    const device = new Device(4);
    const buffer = new LogBuffer();
    const client = new ControlLogClient(device, buffer);
    device.newest = 2;
    await client.loadRecent();
    device.newest = 10;
    expect(await client.poll()).toBe(4);
    const kinds = buffer.entries().map((e) => (e.kind === "record" ? Number(e.record.sequence) : e));
    expect(kinds).toEqual([1, 2, { kind: "gap", session: 1, lost: 4n }, 7, 8, 9, 10]);
  });

  it("keeps a gap of a page without records", async () => {
    const t = setup(page(lines(1), { cursor: 1n, newestSequence: 1n }), page("", { cursor: 4n, newestSequence: 4n, gap: 3n }));
    await t.client.loadRecent();
    expect(await t.client.poll()).toBe(0);
    expect(t.shown()).toEqual(["7:1", "7:gap 3"]);
    expect(t.state()).toEqual([7, 4n]);
  });

  it("marks a restart once and goes on in the new session", async () => {
    const device = new Device(8);
    const buffer = new LogBuffer();
    const client = new ControlLogClient(device, buffer);
    device.newest = 5;
    await client.loadRecent();
    device.session = 2;
    device.newest = 0;
    expect(await client.poll()).toBe(0);
    expect([client.session.value, client.cursor.value]).toEqual([2, 0n]);
    device.newest = 1;
    expect(await client.poll()).toBe(1);
    const tail = buffer.entries().slice(5);
    expect(tail).toMatchObject([
      { kind: "restart", session: 2 },
      { kind: "record", session: 2, record: { sequence: 1n } },
    ]);
  });

  it("skips lines that are not records", async () => {
    const t = setup(
      page(`garbage\n${lines(1)}2 5 - LOUD t: m\n\n${lines(3)}`, { cursor: 3n, newestSequence: 3n }),
      page("", { cursor: 3n, newestSequence: 3n }),
    );
    expect(await t.client.poll()).toBe(2);
    expect(t.shown()).toEqual(["7:1", "7:3"]);
  });
});

describe("errors, re-entrance and reset", () => {
  it("passes an error on unchanged and resumes after the last good page", async () => {
    const error = new Error("link lost");
    const t = setup(
      page(lines(1, 2), { cursor: 2n, newestSequence: 3n }),
      error,
      page(lines(3), { cursor: 3n, newestSequence: 3n }),
    );
    await expect(t.client.loadRecent()).rejects.toBe(error);
    expect(t.state()).toEqual([7, 2n]);
    expect(t.shown()).toEqual(["7:1", "7:2"]);
    expect(await t.client.loadRecent()).toBe(1);
    expect(t.source.asked.at(-1)).toEqual([7, 2n]);
    expect(t.shown()).toEqual(["7:1", "7:2", "7:3"]);
  });

  it("returns the running read to a second caller", async () => {
    const t = setup(page(lines(1), { cursor: 1n, newestSequence: 1n }), page("", { cursor: 1n, newestSequence: 1n }));
    const first = t.client.loadRecent();
    expect(t.client.loadRecent()).toBe(first);
    expect(t.client.poll()).toBe(first);
    expect(await first).toBe(1);
    expect(t.source.asked.length).toBe(1);
    expect(await t.client.poll()).toBe(0);
  });

  it("starts over after a reset", async () => {
    const t = setup(page(lines(1), { cursor: 1n, newestSequence: 1n }), page(lines(1), { session: 8, cursor: 1n, newestSequence: 1n }));
    await t.client.loadRecent();
    t.client.reset();
    expect(t.state()).toEqual([0, 0n]);
    await t.client.loadRecent();
    expect(t.source.asked).toEqual([[0, 0n], [0, 0n]]);
    expect(t.state()).toEqual([8, 1n]);
  });

  it("ignores the page of a read that was abandoned by a reset", async () => {
    let answer: (page: FeedPage) => void = () => undefined;
    const late = new Promise<FeedPage>((resolve) => (answer = resolve));
    const t = setup(late, page(lines(1), { session: 8, cursor: 1n, newestSequence: 1n }));
    const abandoned = t.client.loadRecent();
    t.client.reset();
    expect(await t.client.loadRecent()).toBe(1);
    answer(page(lines(5), { cursor: 5n, newestSequence: 9n }));
    expect(await abandoned).toBe(0);
    expect(t.shown()).toEqual(["8:1"]);
    expect(t.state()).toEqual([8, 1n]);
  });
});
