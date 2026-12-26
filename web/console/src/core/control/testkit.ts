import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { RequestSchema, ResponseSchema, type Request, type Response } from "../../gen/rohi/control/v2/control_pb";
import type { Channel } from "./client";

type Answer = Response["response"];

/** A device that answers decoded requests; `handler` returns the answer, or undefined to stay silent. */
export class FakeDevice implements Channel {
  onmessage: ((data: Uint8Array) => void) | null = null;
  onclose: ((reason: string) => void) | null = null;
  readonly requests: Request[] = [];
  closed = false;

  constructor(private readonly handler: (request: Request) => Answer | undefined) {}

  send(data: Uint8Array): void {
    const request = fromBinary(RequestSchema, data);
    this.requests.push(request);
    const answer = this.handler(request);
    if (answer) this.reply(request.requestId, answer);
  }

  reply(requestId: number, response: Answer, protocolVersion = 2): void {
    const message = create(ResponseSchema, { protocolVersion, requestId, response });
    queueMicrotask(() => this.onmessage?.(toBinary(ResponseSchema, message)));
  }

  inject(data: Uint8Array): void {
    this.onmessage?.(data);
  }

  close(): void {
    this.closed = true;
  }

  drop(reason: string): void {
    this.onclose?.(reason);
  }
}
