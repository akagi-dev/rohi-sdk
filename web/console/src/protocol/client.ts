import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  ErrorCode,
  GetActionSchemaRequestSchema,
  GetConfigSchemaRequestSchema,
  GetConfigSectionRequestSchema,
  GetInfoRequestSchema,
  GetServiceSchemaRequestSchema,
  GetServiceStatusRequestSchema,
  GetServicesStatusRequestSchema,
  InvokeActionRequestSchema,
  ListActionsRequestSchema,
  ListConfigSectionsRequestSchema,
  PatchConfigSectionRequestSchema,
  CloseResultPageRequestSchema,
  CloseStreamRequestSchema,
  ReadResultPageRequestSchema,
  RequestSchema,
  ResetConfigSectionRequestSchema,
  ResponseSchema,
  type ActionArg,
  type ActionInfo,
  type ConfigMutation,
  type Request,
  type Response,
} from "../gen/rohi/control/v2/control_pb";

export const PROTOCOL_VERSION = 2;
/** First binary message of a plaintext WebSocket session: "ROHP" and version 1. */
export const PREAMBLE = Uint8Array.of(0x52, 0x4f, 0x48, 0x50, 0x01);

/** One ordered, message-framed link to a device. The control layer does not know what carries it. */
export interface Channel {
  send(data: Uint8Array): void;
  close(): void;
  onmessage: ((data: Uint8Array) => void) | null;
  onclose: ((reason: string) => void) | null;
}

const REASONS: Record<string, string> = {
  no_psk: "The device is restricted and has no key provisioned. The Console cannot use the secure link yet.",
  encryption_required: "This request needs an encrypted link. The Console cannot use the secure link yet.",
  pairing_required: "This request needs an encrypted link, which the Console cannot provide.",
};

const CODES: Record<number, string> = {
  [ErrorCode.INVALID_ARGUMENT]: "The device refused the value, or it is not valid together with the other settings",
  [ErrorCode.NOT_FOUND]: "Not found on the device",
  [ErrorCode.NOT_SUPPORTED]: "Not supported by this device",
  [ErrorCode.BUSY]: "The device is busy, try again",
  [ErrorCode.UNAVAILABLE]: "The service is unavailable",
  [ErrorCode.PERMISSION_DENIED]: "Not allowed on this link",
  [ErrorCode.INTERNAL]: "Device error",
  [ErrorCode.REJECTED]: "The device refused the action",
};

export class ControlError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode | "closed" | "timeout" | "protocol",
    readonly reason?: string,
  ) {
    super(message);
    this.name = "ControlError";
  }
}

const describe = (code: ErrorCode, reason: string | undefined): string => {
  if (reason && REASONS[reason]) return REASONS[reason];
  const base = CODES[code] ?? "The device reported an error";
  return reason ? `${base} (${reason})` : base;
};

type Answer = NonNullable<Response["response"]>;
type Question = NonNullable<Request["request"]>;
type AnswerOf<C extends Answer["case"]> = Extract<Answer, { case: C }>["value"];

interface Pending {
  id: number;
  resolve: (r: Answer) => void;
  reject: (e: ControlError) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Typed requests over one channel. A device serves one request per connection at a time, so calls are queued and
 * every answer is matched by its request id.
 */
export class ControlClient {
  private nextId = 1;
  private pending: Pending | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly channel: Channel,
    private readonly timeoutMs = 10_000,
  ) {
    channel.onmessage = (data) => this.receive(data);
    channel.onclose = (reason) => {
      this.closed = true;
      this.fail(new ControlError(reason || "Connection closed", "closed"));
    };
  }

  close(): void {
    this.closed = true;
    this.channel.close();
    this.fail(new ControlError("Connection closed", "closed"));
  }

  private fail(error: ControlError): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    p.reject(error);
  }

  private receive(data: Uint8Array): void {
    const p = this.pending;
    if (!p) return;
    let response: Response;
    try {
      response = fromBinary(ResponseSchema, data);
      if (response.protocolVersion !== PROTOCOL_VERSION) return this.fail(new ControlError("The device uses an unsupported protocol version", "protocol"));
    } catch {
      return this.fail(new ControlError("The device sent a message that is not a ROHI response", "protocol"));
    }
    // Id 0 answers a request the device could not parse.
    if (response.requestId !== p.id && response.requestId !== 0) return;
    const answer = response.response;
    this.pending = null;
    clearTimeout(p.timer);
    if (answer.case === undefined) return p.reject(new ControlError("Empty response", "protocol"));
    if (answer.case === "error") {
      const { code, reason } = answer.value;
      return p.reject(new ControlError(describe(code, reason), code, reason));
    }
    p.resolve(answer);
  }

  private exchange(question: Question): Promise<Answer> {
    const run = () =>
      new Promise<Answer>((resolve, reject) => {
        if (this.closed) return reject(new ControlError("Not connected", "closed"));
        const id = this.nextId;
        this.nextId = this.nextId >= 0xffff_ffff ? 1 : this.nextId + 1;
        const timer = setTimeout(
          () => this.fail(new ControlError("The device did not answer in time", "timeout")),
          this.timeoutMs,
        );
        this.pending = { id, resolve, reject, timer };
        const request = create(RequestSchema, { protocolVersion: PROTOCOL_VERSION, requestId: id, request: question });
        try {
          this.channel.send(toBinary(RequestSchema, request));
        } catch (e) {
          this.fail(new ControlError(e instanceof Error ? e.message : "Send failed", "closed"));
        }
      });
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async ask<C extends Answer["case"]>(question: Question, expected: C): Promise<AnswerOf<C>> {
    const answer = await this.exchange(question);
    if (answer.case !== expected) {
      throw new ControlError(`Unexpected response (${String(answer.case)}) to ${question.case}`, "protocol");
    }
    return answer.value as AnswerOf<C>;
  }

  getInfo() {
    return this.ask({ case: "getInfo", value: create(GetInfoRequestSchema) }, "getInfo");
  }

  listConfigSections() {
    return this.ask({ case: "listConfigSections", value: create(ListConfigSectionsRequestSchema) }, "listConfigSections");
  }

  getConfigSchema(sectionId: bigint) {
    return this.ask({ case: "getConfigSchema", value: create(GetConfigSchemaRequestSchema, { sectionId }) }, "getConfigSchema");
  }

  getConfigSection(sectionId: bigint) {
    return this.ask({ case: "getConfigSection", value: create(GetConfigSectionRequestSchema, { sectionId }) }, "getConfigSection");
  }

  patchConfigSection(sectionId: bigint, mutations: ConfigMutation[], dryRun = false) {
    return this.ask(
      { case: "patchConfigSection", value: create(PatchConfigSectionRequestSchema, { sectionId, mutations, dryRun }) },
      "patchConfigSection",
    );
  }

  resetConfigSection(sectionId: bigint) {
    return this.ask({ case: "resetConfigSection", value: create(ResetConfigSectionRequestSchema, { sectionId }) }, "resetConfigSection");
  }

  getServicesStatus() {
    return this.ask({ case: "getServicesStatus", value: create(GetServicesStatusRequestSchema) }, "getServicesStatus");
  }

  getServiceSchema(serviceId: number) {
    return this.ask({ case: "getServiceSchema", value: create(GetServiceSchemaRequestSchema, { serviceId }) }, "getServiceSchema");
  }

  getServiceStatus(serviceId: number) {
    return this.ask({ case: "getServiceStatus", value: create(GetServiceStatusRequestSchema, { serviceId }) }, "getServiceStatus");
  }

  /** Every action of the device: pages are requested until `total` is reached. */
  async listActions(): Promise<ActionInfo[]> {
    const all: ActionInfo[] = [];
    for (;;) {
      const page = await this.ask({ case: "listActions", value: create(ListActionsRequestSchema, { offset: all.length }) }, "listActions");
      all.push(...page.actions);
      if (page.actions.length === 0 || all.length >= page.total) return all;
    }
  }

  getActionSchema(serviceId: number, actionId: number) {
    return this.ask({ case: "getActionSchema", value: create(GetActionSchemaRequestSchema, { serviceId, actionId }) }, "getActionSchema");
  }

  /** The answer has the case of the result format of the action. */
  invokeAction(serviceId: number, actionId: number, args: ActionArg[]): Promise<Answer> {
    return this.exchange({ case: "invokeAction", value: create(InvokeActionRequestSchema, { serviceId, actionId, args }) });
  }

  readResultPage(serviceId: number, actionId: number, pageToken: Uint8Array) {
    return this.ask(
      { case: "readResultPage", value: create(ReadResultPageRequestSchema, { serviceId, actionId, pageToken }) },
      "recordsPage",
    );
  }

  async closeResultPage(serviceId: number, actionId: number, pageToken: Uint8Array): Promise<void> {
    await this.ask(
      { case: "closeResultPage", value: create(CloseResultPageRequestSchema, { serviceId, actionId, pageToken }) },
      "closeResultPage",
    );
  }

  async closeStream(serviceId: number, streamId: number): Promise<void> {
    await this.ask({ case: "closeStream", value: create(CloseStreamRequestSchema, { serviceId, streamId }) }, "closeStream");
  }
}
