import { computed, signal, type ReadonlySignal } from "@preact/signals";
import { create } from "@bufbuild/protobuf";
import {
  ActionAccess,
  ActionArgSchema,
  ResultFormat,
  type ActionArg,
  type ActionInfo,
  type ConfigMutation,
  type ConfigSectionInfo,
  type FeedPage,
  type GetActionSchemaResponse,
  type GetConfigSchemaResponse,
  type GetConfigSectionResponse,
  type GetServiceSchemaResponse,
  type GetServiceStatusResponse,
  type GetServicesStatusResponse,
  type ServiceStatusSummary,
} from "../../gen/rohi/control/v2/control_pb";
import { ControlClient, ControlError, type Answer, type CallOptions, type Channel, type Priority } from "../control/client";
import { Resource } from "./resource";

/** The explicit states of the one device connection. */
export type SessionState = "disconnected" | "selecting" | "connecting" | "discovering" | "ready" | "busy" | "disconnecting" | "error";

export interface Identity {
  /** Advertised name, when the browser reports one. */
  name: string;
  firmware: string;
  board: string;
  build: string;
}

/** A device the user picked, not yet connected. */
export interface Candidate {
  name: string;
  /** Opens the link. `signal` gives the attempt up: the link is then let go of and `open` rejects. */
  open(signal: AbortSignal): Promise<Channel>;
}

/** How a device is chosen and reached: Web Bluetooth in the application, a fake in tests. */
export interface Connector {
  /** Label of the control transport, for example `BLE`. */
  readonly transport: string;
  /** Whether the link is encrypted and authenticated. BLE of the current firmware is neither. */
  readonly secure: boolean;
  /** Lets the user pick a device; needs a user gesture. Resolves `null` when the user cancelled. */
  choose(): Promise<Candidate | null>;
}

export interface ConfigView {
  schema: GetConfigSchemaResponse;
  values: GetConfigSectionResponse;
}

export interface ServiceView {
  schema: GetServiceSchemaResponse;
  /** The compact status the detail was paired with by revision. */
  summary: ServiceStatusSummary;
  status: GetServiceStatusResponse;
}

/**
 * A change was sent and the link gave no answer (a timeout or a disconnect). The device may have carried it out, so
 * it is never sent again by itself: read the state back first.
 */
export class OutcomeUnknownError extends Error {
  constructor(what: string, cause: ControlError) {
    super(`Outcome unknown: ${what} was sent, but the device did not confirm it (${cause.message}). Read the status before trying again.`);
    this.name = "OutcomeUnknownError";
  }
}

// How often a detailed status is read again when the service changed between the two requests (as `rohi` does).
const STATUS_ATTEMPTS = 3;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The one device connection of the application. The screens and the terminal share it: one request queue, one cache
 * of what the device described, one permission context.
 *
 * - The device is the source of truth: a `Resource` only ever holds what the device answered. After a write the
 *   affected resources are invalidated and read again.
 * - What was discovered belongs to a connection and is forgotten on the next one (it may be another device or another
 *   firmware). After a disconnect the last readings stay, and `live` tells that they are stale.
 * - Background reads (polling) run behind every user request and stop while something holds the device.
 */
export class DeviceSession {
  private client: ControlClient | null = null;
  private readonly base = signal<Exclude<SessionState, "busy">>("disconnected");
  private readonly holds = signal(0);
  private readonly configs = new Map<bigint, Resource<ConfigView>>();
  private readonly services = new Map<number, Resource<ServiceView>>();
  private readonly actionSchemas = new Map<string, Promise<GetActionSchemaResponse>>();
  private attempt = 0;
  /** Gives up the link that is being opened. */
  private opening: AbortController | null = null;

  readonly state: ReadonlySignal<SessionState> = computed(() =>
    this.base.value === "ready" && this.holds.value > 0 ? "busy" : this.base.value,
  );
  /** The device answers requests now. When false, everything on screen is the last known state. */
  readonly live: ReadonlySignal<boolean> = computed(() => this.base.value === "ready");
  /** Why the last connection failed or ended, for the user. Empty after a clean disconnect. */
  readonly problem = signal("");
  /** What the device said it is. Kept after a disconnect. */
  readonly identity = signal<Identity | null>(null);
  /** The last time the device answered anything. */
  readonly lastAnswer = signal<Date | null>(null);
  /** Counts connections: a view that kept something of its own drops it when this changes. */
  readonly epoch = signal(0);

  /** Device health, uptime and every service with its health: one compact request. */
  readonly summary: Resource<GetServicesStatusResponse>;
  readonly sections: Resource<ConfigSectionInfo[]>;
  readonly actions: Resource<ActionInfo[]>;

  constructor(
    readonly connector: Connector,
    private readonly timeoutMs = 10_000,
  ) {
    const live = () => this.base.peek() === "ready";
    this.summary = new Resource((priority) => this.call((c) => c.getServicesStatus({ priority })), live);
    this.sections = new Resource(async (priority) => (await this.call((c) => c.listConfigSections({ priority }))).sections, live);
    this.actions = new Resource((priority) => this.call((c) => c.listActions({ priority })), live);
  }

  // -- connection ------------------------------------------------------------------------------------------------

  /** Chooser, link, `GetInfo`, compact status: then `ready`. Must be called from a user gesture. */
  async connect(): Promise<void> {
    const state = this.base.peek();
    if (state !== "disconnected" && state !== "error") return;
    const attempt = ++this.attempt;
    const current = () => attempt === this.attempt;
    this.problem.value = "";
    this.base.value = "selecting";
    let client: ControlClient | null = null;
    try {
      const candidate = await this.connector.choose();
      if (!current()) return;
      if (!candidate) {
        this.base.value = state;
        return;
      }
      this.base.value = "connecting";
      const opening = (this.opening = new AbortController());
      const channel = await candidate.open(opening.signal).finally(() => {
        if (this.opening === opening) this.opening = null;
      });
      if (!current()) return channel.close();
      client = new ControlClient(channel, this.timeoutMs);
      this.client = client;
      client.onclose = (reason) => this.lost(client!, reason);

      this.base.value = "discovering";
      this.forget();
      const info = await client.getInfo();
      if (!current()) return;
      this.identity.value = { name: candidate.name, firmware: info.firmware, board: info.board, build: info.build };
      this.lastAnswer.value = new Date();
      this.epoch.value += 1;
      this.base.value = "ready";
      await this.summary.refresh();
      if (!current()) return;
      // What the terminal completes from; behind anything the user asks for.
      void this.sections.refresh("background");
      void this.actions.refresh("background");
      for (const resource of [...this.configs.values(), ...this.services.values()]) resource.wake();
    } catch (error) {
      if (!current()) return;
      this.client = null;
      client?.close();
      this.problem.value = message(error);
      this.base.value = "error";
    }
  }

  /** Ends the session on purpose. Pending requests fail; nothing is retried. */
  async disconnect(): Promise<void> {
    this.attempt += 1;
    this.opening?.abort();
    this.opening = null;
    const client = this.client;
    this.client = null;
    this.problem.value = "";
    if (client) {
      this.base.value = "disconnecting";
      client.onclose = null;
      client.close();
    }
    this.holds.value = 0;
    this.base.value = "disconnected";
  }

  private lost(client: ControlClient, reason: string): void {
    if (this.client !== client) return;
    this.client = null;
    this.attempt += 1;
    this.holds.value = 0;
    this.problem.value = reason || "The connection was closed";
    this.base.value = "error";
  }

  /** Drops what an earlier connection described. */
  private forget(): void {
    this.actionSchemas.clear();
    this.summary.clear();
    this.sections.clear();
    this.actions.clear();
    for (const resource of this.configs.values()) resource.clear();
    for (const resource of this.services.values()) resource.clear();
  }

  private async call<T>(work: (client: ControlClient) => Promise<T>): Promise<T> {
    const client = this.client;
    if (!client || this.base.peek() !== "ready") throw new ControlError("Not connected", "offline");
    const value = await work(client);
    this.lastAnswer.value = new Date();
    return value;
  }

  // -- holding the device ----------------------------------------------------------------------------------------

  /**
   * Marks an operation that needs the device to itself for a while (an action, a download, a config write): the state
   * reads `busy` and polling stops until the returned function is called.
   */
  hold(): () => void {
    this.holds.value += 1;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.holds.value = Math.max(0, this.holds.peek() - 1);
    };
  }

  private async holding<T>(work: () => Promise<T>): Promise<T> {
    const release = this.hold();
    try {
      return await work();
    } finally {
      release();
    }
  }

  /**
   * Runs `work` every `intervalMs` while the device is `ready` (not `busy`), the page is visible and the previous run
   * has finished. Returns the stop. `work` uses `background` priority for its requests.
   */
  poll(intervalMs: number, work: () => Promise<unknown>, hidden: () => boolean = () => typeof document !== "undefined" && document.hidden): () => void {
    let running = false;
    const tick = () => {
      if (running || hidden() || this.state.peek() !== "ready") return;
      running = true;
      void work()
        .catch(() => undefined)
        .finally(() => {
          running = false;
        });
    };
    const timer = setInterval(tick, intervalMs);
    return () => clearInterval(timer);
  }

  // -- configuration ---------------------------------------------------------------------------------------------

  /** Schema and effective values of a section. */
  config(sectionId: bigint): Resource<ConfigView> {
    let resource = this.configs.get(sectionId);
    if (!resource) {
      let schema: GetConfigSchemaResponse | undefined;
      let epoch = -1;
      resource = new Resource<ConfigView>(
        async (priority) => {
          if (epoch !== this.epoch.peek()) schema = undefined;
          epoch = this.epoch.peek();
          schema ??= await this.call((c) => c.getConfigSchema(sectionId, { priority }));
          return { schema, values: await this.call((c) => c.getConfigSection(sectionId, { priority })) };
        },
        () => this.base.peek() === "ready",
      );
      this.configs.set(sectionId, resource);
    }
    return resource;
  }

  /**
   * One atomic patch of a section. A dry run stores nothing. After a real patch the section is read back from the
   * device; the answer of the patch is not taken as the new state.
   */
  async patchConfig(sectionId: bigint, mutations: ConfigMutation[], dryRun: boolean, options?: CallOptions) {
    if (dryRun) return this.call((c) => c.patchConfigSection(sectionId, mutations, true, options));
    return this.change("the configuration change", () => this.call((c) => c.patchConfigSection(sectionId, mutations, false, options)), () => {
      this.config(sectionId).invalidate();
      this.summary.invalidate();
    });
  }

  /** Removes every override of a section, or only checks what that would do (`dryRun`). */
  async resetConfig(sectionId: bigint, dryRun = false, options?: CallOptions) {
    if (dryRun) return this.call((c) => c.resetConfigSection(sectionId, true, options));
    return this.change("the section reset", () => this.call((c) => c.resetConfigSection(sectionId, false, options)), () => {
      this.config(sectionId).invalidate();
      this.summary.invalidate();
    });
  }

  private async change<T>(what: string, work: () => Promise<T>, changed: () => void): Promise<T> {
    return this.holding(async () => {
      try {
        const value = await work();
        changed();
        return value;
      } catch (error) {
        if (error instanceof ControlError && error.unanswered) {
          // It may have been applied: whatever is shown must be read again once the device answers.
          changed();
          throw new OutcomeUnknownError(what, error);
        }
        throw error;
      }
    });
  }

  // -- status ----------------------------------------------------------------------------------------------------

  /** Schema, values and active issues of a service, paired with its compact status by revision. */
  service(serviceId: number): Resource<ServiceView> {
    let resource = this.services.get(serviceId);
    if (!resource) {
      let schema: GetServiceSchemaResponse | undefined;
      let epoch = -1;
      resource = new Resource<ServiceView>(
        async (priority) => {
          if (epoch !== this.epoch.peek()) schema = undefined;
          epoch = this.epoch.peek();
          schema ??= await this.call((c) => c.getServiceSchema(serviceId, { priority }));
          let known = this.summary.state.peek().value?.services.find((s) => s.serviceId === serviceId);
          for (let attempt = 0; attempt < STATUS_ATTEMPTS; attempt++) {
            if (!known) {
              await this.summary.refresh(priority);
              known = this.summary.state.peek().value?.services.find((s) => s.serviceId === serviceId);
              if (!known) throw new ControlError("The device no longer lists this service", "protocol");
            }
            const status = await this.call((c) => c.getServiceStatus(serviceId, { priority }));
            if (status.revision === known.revision) return { schema, summary: known, status };
            known = undefined;
          }
          throw new ControlError("The service kept changing while it was read. Try again.", "protocol");
        },
        () => this.base.peek() === "ready",
      );
      this.services.set(serviceId, resource);
    }
    return resource;
  }

  // -- actions ---------------------------------------------------------------------------------------------------

  /** Arguments and results of an action; asked once per connection. */
  actionSchema(serviceId: number, actionId: number): Promise<GetActionSchemaResponse> {
    const key = `${serviceId}:${actionId}`;
    let schema = this.actionSchemas.get(key);
    if (!schema) {
      schema = this.call((c) => c.getActionSchema(serviceId, actionId));
      this.actionSchemas.set(key, schema);
      schema.catch(() => {
        if (this.actionSchemas.get(key) === schema) this.actionSchemas.delete(key);
      });
    }
    return schema;
  }

  /**
   * Runs an action once. An action that changes the device and gets no answer fails with `OutcomeUnknownError` and is
   * never sent again; after it, everything it may have touched is read again.
   */
  async invoke(info: ActionInfo, args: ActionArg[], options?: CallOptions): Promise<Answer> {
    const run = () => this.call((c) => c.invokeAction(info.serviceId, info.id, args, options));
    if (info.access === ActionAccess.READ) return options?.priority === "background" ? run() : this.holding(run);
    return this.change(`${info.service}.${info.name}`, run, () => this.touched());
  }

  /** A mutating action may change any status and any configuration. */
  private touched(): void {
    this.summary.invalidate();
    for (const resource of this.services.values()) resource.invalidate();
    for (const resource of this.configs.values()) resource.invalidate();
  }

  readResultPage(info: ActionInfo, pageToken: Uint8Array) {
    return this.call((c) => c.readResultPage(info.serviceId, info.id, pageToken));
  }

  /** Releases the snapshot of a `Records` result early; best effort, the device also times it out. */
  async closeResultPage(info: ActionInfo, pageToken: Uint8Array): Promise<void> {
    await this.call((c) => c.closeResultPage(info.serviceId, info.id, pageToken)).catch(() => undefined);
  }

  readStream(serviceId: number, streamId: number, fileId: number, offset: bigint) {
    return this.call((c) => c.readStream(serviceId, streamId, fileId, offset));
  }

  /** Releases a stream; best effort, a disconnect releases it too. */
  async closeStream(serviceId: number, streamId: number): Promise<void> {
    await this.call((c) => c.closeStream(serviceId, streamId)).catch(() => undefined);
  }

  /** The action `service.name` of the device, if it has one. */
  async findAction(service: string, name: string, priority: Priority = "user"): Promise<ActionInfo | undefined> {
    return (await this.actions.get(priority)).find((a) => a.service === service && a.name === name);
  }

  /**
   * The cursor feed of the device log (`logging.tail`), or `null` when this firmware has none. Found by name and
   * format, the one convenience that is not discovered generically.
   */
  async logTail(): Promise<((session: number, after: bigint) => Promise<FeedPage>) | null> {
    const info = await this.findAction("logging", "tail", "background");
    if (!info || info.resultFormat !== ResultFormat.FEED) return null;
    const schema = await this.actionSchema(info.serviceId, info.id);
    const id = (name: string) => schema.args.find((a) => a.name === name)?.id;
    const [session, after] = [id("session"), id("after")];
    if (session === undefined || after === undefined) return null;
    return async (boot, cursor) => {
      const args = [
        create(ActionArgSchema, { fieldId: session, value: { case: "u64Value", value: BigInt(boot) } }),
        create(ActionArgSchema, { fieldId: after, value: { case: "u64Value", value: cursor } }),
      ];
      const answer = await this.invoke(info, args, { priority: "background" });
      if (answer.case !== "feedPage") throw new ControlError("The device log did not answer with a feed page", "protocol");
      return answer.value;
    };
  }
}
