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
  ReadStreamRequestSchema,
  RequestSchema,
  ResetConfigSectionRequestSchema,
  ResponseSchema,
  type ActionArg,
  type ActionInfo,
  type ConfigMutation,
  type Request,
  type Response,
} from "../../gen/rohi/control/v2/control_pb";

export const PROTOCOL_VERSION = 2;
/** Largest encoded `Request` a device accepts (`rohi_control_proto::limits::MAX_REQUEST_LEN`). */
export const MAX_REQUEST_LEN = 768;
/** Most mutations of one config patch (`limits::MAX_MUTATIONS`). */
export const MAX_MUTATIONS = 8;

/** One ordered, message-framed link to a device. The control layer does not know what carries it. */
export interface Channel {
  send(data: Uint8Array): void;
  close(): void;
  onmessage: ((data: Uint8Array) => void) | null;
  onclose: ((reason: string) => void) | null;
}

const REASONS: Record<string, string> = {
  no_psk: "The device is restricted and has no key provisioned",
  encryption_required: "This request needs an encrypted link, which Bluetooth does not provide",
  pairing_required: "This request needs a paired link, which the Console cannot provide",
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
    /**
     * A code of the device, or what happened on this side: `timeout` and `closed` for a request that was sent and
     * not answered, `offline` for one that was never sent because there is no link, `cancelled` for one that was
     * withdrawn before it was sent.
     */
    readonly code: ErrorCode | "closed" | "timeout" | "offline" | "cancelled" | "protocol" | "too-large" | "invalid",
    readonly reason?: string,
  ) {
    super(message);
    this.name = "ControlError";
  }

  /**
   * The request was sent and the device did not say what became of it: no answer in time, the link lost, or an answer
   * that cannot be used (not a response, another protocol version, another kind). Nobody knows whether it was carried
   * out.
   */
  get unanswered(): boolean {
    return this.code === "timeout" || this.code === "closed" || this.code === "protocol";
  }
}

const describe = (code: ErrorCode, reason: string | undefined): string => {
  if (reason && REASONS[reason]) return REASONS[reason];
  const base = CODES[code] ?? "The device reported an error";
  return reason ? `${base} (${reason})` : base;
};

export type Answer = NonNullable<Response["response"]>;
type Question = NonNullable<Request["request"]>;
type AnswerOf<C extends Answer["case"]> = Extract<Answer, { case: C }>["value"];

/** `background` requests (polling) wait while any `user` request is queued. */
export type Priority = "user" | "background";

export interface CallOptions {
  priority?: Priority;
  /** How long to wait for the answer once the request is sent. */
  timeoutMs?: number;
  /**
   * Withdraws the request while it still waits behind another one: it is then never sent and fails as `cancelled`.
   * A request that was already sent is not affected: the device has it, and only its answer can tell what became of it.
   */
  signal?: AbortSignal;
}

interface Job {
  question: Question;
  options: CallOptions;
  resolve: (r: Answer) => void;
  reject: (e: ControlError) => void;
}

interface Pending extends Job {
  id: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Typed requests over one channel. A device serves one request per connection at a time, so calls are queued and
 * every answer is matched by its request id. A timeout does not cancel anything on the device: the late answer is
 * dropped, and nothing is ever sent twice.
 */
export class ControlClient {
  private nextId = 1;
  private pending: Pending | null = null;
  private readonly queue: Job[] = [];
  private closed = false;
  private closeReason = "Not connected";
  /** Called once when the link is gone, whoever closed it; `reason` is empty for a local close. */
  onclose: ((reason: string) => void) | null = null;

  constructor(
    private readonly channel: Channel,
    private readonly timeoutMs = 10_000,
  ) {
    channel.onmessage = (data) => this.receive(data);
    channel.onclose = (reason) => this.ended(reason);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Requests sent or waiting to be sent. */
  get backlog(): number {
    return this.queue.length + (this.pending ? 1 : 0);
  }

  close(): void {
    if (this.closed) return;
    this.channel.close();
    this.ended("");
  }

  private ended(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason || "Connection closed";
    this.settle()?.reject(new ControlError(this.closeReason, "closed"));
    for (const job of this.queue.splice(0)) job.reject(new ControlError(this.closeReason, "offline"));
    this.onclose?.(reason);
  }

  /** Takes the request in flight, if any, and lets the next one start. */
  private settle(): Pending | null {
    const p = this.pending;
    if (!p) return null;
    this.pending = null;
    clearTimeout(p.timer);
    queueMicrotask(() => this.pump());
    return p;
  }

  private receive(data: Uint8Array): void {
    const p = this.pending;
    if (!p) return;
    let response: Response;
    try {
      response = fromBinary(ResponseSchema, data);
    } catch {
      this.settle()?.reject(new ControlError("The device sent a message that is not a ROHI response", "protocol"));
      return;
    }
    // Id 0 answers a request the device could not parse.
    if (response.requestId !== p.id && response.requestId !== 0) return;
    this.settle();
    if (response.protocolVersion !== PROTOCOL_VERSION) {
      return p.reject(
        new ControlError(`The device speaks protocol version ${response.protocolVersion}; the Console needs ${PROTOCOL_VERSION}`, "protocol"),
      );
    }
    const answer = response.response;
    if (answer.case === undefined) return p.reject(new ControlError("Empty response", "protocol"));
    if (answer.case === "error") {
      const { code, reason } = answer.value;
      return p.reject(new ControlError(describe(code, reason), code, reason));
    }
    p.resolve(answer);
  }

  private pump(): void {
    if (this.pending || this.closed) return;
    const at = this.queue.findIndex((job) => job.options.priority !== "background");
    const job = this.queue.splice(at < 0 ? 0 : at, 1)[0];
    if (!job) return;
    const id = this.nextId;
    this.nextId = this.nextId >= 0xffff_ffff ? 1 : this.nextId + 1;
    let bytes: Uint8Array;
    try {
      bytes = toBinary(RequestSchema, create(RequestSchema, { protocolVersion: PROTOCOL_VERSION, requestId: id, request: job.question }));
    } catch {
      // The encoder names the value in its message, and the value may be a secret.
      job.reject(new ControlError("A value of the request does not fit its type", "invalid"));
      queueMicrotask(() => this.pump());
      return;
    }
    if (bytes.length > MAX_REQUEST_LEN) {
      job.reject(new ControlError(`The request is too large for the device (${bytes.length} of ${MAX_REQUEST_LEN} bytes)`, "too-large"));
      queueMicrotask(() => this.pump());
      return;
    }
    const timer = setTimeout(() => {
      if (this.pending?.id === id) this.settle()?.reject(new ControlError("The device did not answer in time", "timeout"));
    }, job.options.timeoutMs ?? this.timeoutMs);
    this.pending = { ...job, id, timer };
    try {
      this.channel.send(bytes);
    } catch (e) {
      this.settle()?.reject(new ControlError(e instanceof Error ? e.message : "Send failed", "closed"));
    }
  }

  private exchange(question: Question, options: CallOptions = {}): Promise<Answer> {
    return new Promise<Answer>((resolve, reject) => {
      if (this.closed) return reject(new ControlError(this.closeReason, "offline"));
      const { signal } = options;
      const cancelled = () => new ControlError("Cancelled: nothing was sent", "cancelled");
      if (signal?.aborted) return reject(cancelled());
      const job: Job = { question, options, resolve, reject };
      if (signal) {
        const withdraw = () => {
          const at = this.queue.indexOf(job);
          // Not in the queue any more: it was sent, or it ended.
          if (at < 0) return;
          this.queue.splice(at, 1);
          reject(cancelled());
        };
        signal.addEventListener("abort", withdraw, { once: true });
        const settled = () => signal.removeEventListener("abort", withdraw);
        job.resolve = (answer) => (settled(), resolve(answer));
        job.reject = (error) => (settled(), reject(error));
      }
      this.queue.push(job);
      this.pump();
    });
  }

  private async ask<C extends Answer["case"]>(question: Question, expected: C, options?: CallOptions): Promise<AnswerOf<C>> {
    const answer = await this.exchange(question, options);
    if (answer.case !== expected) {
      throw new ControlError(`Unexpected response (${String(answer.case)}) to ${question.case}`, "protocol");
    }
    return answer.value as AnswerOf<C>;
  }

  getInfo(options?: CallOptions) {
    return this.ask({ case: "getInfo", value: create(GetInfoRequestSchema) }, "getInfo", options);
  }

  listConfigSections(options?: CallOptions) {
    return this.ask({ case: "listConfigSections", value: create(ListConfigSectionsRequestSchema) }, "listConfigSections", options);
  }

  getConfigSchema(sectionId: bigint, options?: CallOptions) {
    return this.ask({ case: "getConfigSchema", value: create(GetConfigSchemaRequestSchema, { sectionId }) }, "getConfigSchema", options);
  }

  getConfigSection(sectionId: bigint, options?: CallOptions) {
    return this.ask({ case: "getConfigSection", value: create(GetConfigSectionRequestSchema, { sectionId }) }, "getConfigSection", options);
  }

  /** One atomic patch: either every mutation is stored or none is. */
  patchConfigSection(sectionId: bigint, mutations: ConfigMutation[], dryRun = false, options?: CallOptions) {
    if (mutations.length > MAX_MUTATIONS) {
      return Promise.reject(
        new ControlError(`A section takes at most ${MAX_MUTATIONS} changes at once; this one has ${mutations.length}`, "too-large"),
      );
    }
    return this.ask(
      { case: "patchConfigSection", value: create(PatchConfigSectionRequestSchema, { sectionId, mutations, dryRun }) },
      "patchConfigSection",
      options,
    );
  }

  /** Removes every override of the section; with `dryRun` it only reports what that would need. */
  resetConfigSection(sectionId: bigint, dryRun = false, options?: CallOptions) {
    return this.ask(
      { case: "resetConfigSection", value: create(ResetConfigSectionRequestSchema, { sectionId, dryRun }) },
      "resetConfigSection",
      options,
    );
  }

  getServicesStatus(options?: CallOptions) {
    return this.ask({ case: "getServicesStatus", value: create(GetServicesStatusRequestSchema) }, "getServicesStatus", options);
  }

  getServiceSchema(serviceId: number, options?: CallOptions) {
    return this.ask({ case: "getServiceSchema", value: create(GetServiceSchemaRequestSchema, { serviceId }) }, "getServiceSchema", options);
  }

  getServiceStatus(serviceId: number, options?: CallOptions) {
    return this.ask({ case: "getServiceStatus", value: create(GetServiceStatusRequestSchema, { serviceId }) }, "getServiceStatus", options);
  }

  /** Every action of the device: pages are requested until `total` is reached. */
  async listActions(options?: CallOptions): Promise<ActionInfo[]> {
    const all: ActionInfo[] = [];
    for (;;) {
      const page = await this.ask({ case: "listActions", value: create(ListActionsRequestSchema, { offset: all.length }) }, "listActions", options);
      all.push(...page.actions);
      if (page.actions.length === 0 || all.length >= page.total) return all;
    }
  }

  getActionSchema(serviceId: number, actionId: number, options?: CallOptions) {
    return this.ask({ case: "getActionSchema", value: create(GetActionSchemaRequestSchema, { serviceId, actionId }) }, "getActionSchema", options);
  }

  /** The answer has the case of the result format of the action. */
  invokeAction(serviceId: number, actionId: number, args: ActionArg[], options?: CallOptions): Promise<Answer> {
    return this.exchange({ case: "invokeAction", value: create(InvokeActionRequestSchema, { serviceId, actionId, args }) }, options);
  }

  readResultPage(serviceId: number, actionId: number, pageToken: Uint8Array, options?: CallOptions) {
    return this.ask(
      { case: "readResultPage", value: create(ReadResultPageRequestSchema, { serviceId, actionId, pageToken }) },
      "recordsPage",
      options,
    );
  }

  async closeResultPage(serviceId: number, actionId: number, pageToken: Uint8Array, options?: CallOptions): Promise<void> {
    await this.ask(
      { case: "closeResultPage", value: create(CloseResultPageRequestSchema, { serviceId, actionId, pageToken }) },
      "closeResultPage",
      options,
    );
  }

  readStream(serviceId: number, streamId: number, fileId: number, offset: bigint, options?: CallOptions) {
    return this.ask({ case: "readStream", value: create(ReadStreamRequestSchema, { serviceId, streamId, fileId, offset }) }, "readStream", options);
  }

  async closeStream(serviceId: number, streamId: number, options?: CallOptions): Promise<void> {
    await this.ask({ case: "closeStream", value: create(CloseStreamRequestSchema, { serviceId, streamId }) }, "closeStream", options);
  }
}
