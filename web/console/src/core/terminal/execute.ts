import { create } from "@bufbuild/protobuf";
import {
  ActionAccess,
  ActionArgSchema,
  ConfigMutationSchema,
  EmptySchema,
  ResultFormat,
  ServiceHealth,
  ValueKind,
  type ActionArg,
  type ActionInfo,
  type ConfigFieldDescriptor,
  type ConfigMutation,
  type ConfigSectionInfo,
  type EnumDescriptor,
  type FieldDescriptor,
  type GetActionSchemaResponse,
  type GetConfigSchemaResponse,
  type SelectionDescriptor,
} from "../../gen/rohi/control/v2/control_pb";
import { ControlError, type Answer, type CallOptions, type Priority } from "../control/client";
import { parseInput, type Scalar } from "../control/values";
import { LogBuffer } from "../logs/buffer";
import { ControlLogClient } from "../logs/client";
import { formatLine, type LogRecord } from "../logs/line";
import type { Resource } from "../session/resource";
import { downloadStream, readRecords, type DownloadedFile, type Records } from "../session/results";
import type { DeviceSession } from "../session/session";
import type { Catalog } from "./complete";
import {
  actionHelp,
  actionsView,
  appliedView,
  configHelp,
  configView,
  document,
  emptyView,
  escapeText,
  feedView,
  fromSs58,
  infoView,
  inlineView,
  logBody,
  recordsView,
  sectionsView,
  selectionOf,
  serviceActionsView,
  serviceView,
  summaryView,
  toSs58,
  variantsOf,
  type Body,
  type Syntax,
  type View,
} from "./format";
import { COMMANDS, HELP_TOPICS, helpText, isOption, optionsOf, ParseError, type Assignment, type Command, type Option, type Parsed } from "./grammar";
import { tokenize } from "./tokenize";

export type Tone = "out" | "note" | "error" | "warn";

export interface TerminalIo {
  /** One or more lines. */
  print(text: string, tone?: Tone): void;
  clear(): void;
  /** Asks for a value without echoing it. Resolves null when the user cancelled (Ctrl+C / Escape). */
  secret(prompt: string): Promise<string | null>;
  /** Asks a yes/no question; resolves false on anything but yes. */
  confirm(question: string): Promise<boolean>;
  /** Saves a file through the browser. */
  save(name: string, data: Uint8Array): void;
}

export interface Running {
  /** Settles when the command has ended; never rejects, failures are printed. */
  done: Promise<void>;
  /** Ctrl+C: stops waiting or following locally. */
  interrupt(): void;
  /** The line itself holds a secret value and was refused: it must not be kept. Final once `done` settles. */
  readonly secret: boolean;
}

const NOT_CONNECTED = "Not connected. Type `connect` or use the Connect button.";
/** A record as `rohi logs` prints it. Its own escaping keeps it on one line; what could reorder the line is escaped too. */
const logLine = (record: LogRecord): string => escapeText(formatLine(record));
const STOPPED_WAITING = "Stopped waiting. The device may still carry out what was sent.";
const NOTHING_SENT = "Cancelled. Nothing was sent.";
const CANCELLED = "Cancelled. Nothing was changed.";

/** How often `logs -f` asks for new records, as the CLI does. */
const FOLLOW_MS = 1000;
/** Far more pages than a device has records for: a snapshot that never ends cannot run for ever. */
const MAX_RECORD_PAGES = 1000;
/** The longest delay a timer takes; a longer one would fire at once. */
const MAX_DELAY_MS = 2 ** 31 - 1;
const MAX_F32 = 3.4028234663852886e38;
/** More promise turns than a withdrawn request needs to say so through the session. */
const WITHDRAWAL_TURNS = 32;

/** The command ended because the user wanted it to. */
class Stopped extends Error {}

/** The answer to an action with everything that had to be read after it. */
type Result =
  | Exclude<Answer, { case: "recordsPage" | "actionStream" }>
  | { case: "records"; value: Records }
  | { case: "files"; value: DownloadedFile[] };

/** Schemas of actions the terminal has read, for completion: the session keeps them as promises only. */
const schemas = new WeakMap<DeviceSession, { epoch: number; byAction: Map<string, GetActionSchemaResponse> }>();

function knownSchemas(session: DeviceSession): Map<string, GetActionSchemaResponse> {
  const epoch = session.epoch.peek();
  let known = schemas.get(session);
  if (known?.epoch !== epoch) schemas.set(session, (known = { epoch, byAction: new Map() }));
  return known.byAction;
}

const names = (list: readonly { name: string }[], separator = ", "): string => list.map(({ name }) => name).join(separator);
const count = (n: number): string => (n === 1 ? "1 argument" : `${n} arguments`);

/** Runs one parsed line on the session the screens use. */
export function execute(parsed: Parsed, session: DeviceSession, io: TerminalIo): Running {
  const run = new Run(parsed, session, io);
  return {
    done: run.start(),
    interrupt: () => run.interrupt(),
    get secret() {
      return run.secret;
    },
  };
}

class Run {
  secret = false;
  private readonly stop = new AbortController();
  private readonly epoch: number;

  constructor(
    private readonly parsed: Parsed,
    private readonly session: DeviceSession,
    private readonly io: TerminalIo,
  ) {
    this.epoch = session.epoch.peek();
  }

  interrupt(): void {
    this.stop.abort();
  }

  async start(): Promise<void> {
    try {
      // Nothing is awaited before `connect`, which needs the user gesture of the key press.
      await this.dispatch(this.parsed.command);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      this.io.print(text === "Not connected" ? NOT_CONNECTED : escapeText(text), error instanceof Stopped ? "note" : "error");
    }
  }

  private dispatch(command: Command): Promise<void> | void {
    switch (command.kind) {
      case "help":
        return this.io.print(helpText(command.topic));
      case "clear":
        return this.io.clear();
      case "connect":
        return this.connect();
      case "disconnect":
        return this.disconnect();
    }
    if (!this.session.live.peek()) throw new Error(NOT_CONNECTED);
    const invokes = ["action", "positional", "logsDownload", "logsClear"].includes(command.kind);
    if (this.parsed.globals.timeoutS !== undefined && !invokes) {
      this.io.print("`--timeout` is ignored here: in the browser only the request that runs an action can have its own timeout.", "note");
    }
    switch (command.kind) {
      case "info":
        return this.info();
      case "status":
        return this.status(command);
      case "config":
        return this.config(command);
      case "configReset":
        return this.configReset(command);
      case "action":
        return this.action(command);
      case "positional":
        return this.positional(command);
      case "logs":
        return this.logs(command);
      case "logsDownload":
        return this.logsDownload();
      case "logsClear":
        return this.logsClear(command.yes);
    }
  }

  // -- output and waiting ------------------------------------------------------------------------------------------

  private get json(): boolean {
    return this.parsed.globals.output === "json";
  }

  /** Prints a result. `following`: one of several documents, each on its own line. */
  private emit({ text, body }: View, following = false): void {
    const out = this.json ? document(body, following) : text;
    if (out !== "") this.io.print(out);
  }

  /** What `start` answers, unless the user interrupts first: then `note` is said and the answer is ignored. */
  private wait<T>(start: () => Promise<T>, note = STOPPED_WAITING): Promise<T> {
    const { signal } = this.stop;
    return new Promise((resolve, reject) => {
      const interrupted = () => reject(new Stopped(note));
      if (signal.aborted) return interrupted();
      signal.addEventListener("abort", interrupted, { once: true });
      start()
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", interrupted));
    });
  }

  /** `wait` for something asked of the device the command started on: another one may be connected by now. */
  private async device<T>(ask: () => Promise<T>): Promise<T> {
    if (!this.session.live.peek()) throw new Error(this.session.problem.peek() || NOT_CONNECTED);
    if (this.session.epoch.peek() !== this.epoch) throw new Error("The connection changed while the command was running. Run it again.");
    return this.wait(ask);
  }

  /**
   * `device` for a request that can be withdrawn: the interrupt takes it out of the queue while it waits behind another
   * one, and what is said then is that nothing was sent. `ask` hands the options to that request.
   */
  private async send<T>(ask: (options: CallOptions) => Promise<T>): Promise<T> {
    let withdrawn = true;
    try {
      return await this.device(() => {
        withdrawn = false;
        return ask({ signal: this.stop.signal }).catch((error: unknown) => {
          withdrawn = error instanceof ControlError && error.code === "cancelled";
          throw error;
        });
      });
    } catch (error) {
      if (!(error instanceof Stopped)) throw error;
      // The interrupt gets here first: the withdrawal is still on its way through the promises of the session.
      for (let turn = 0; !withdrawn && turn < WITHDRAWAL_TURNS; turn++) await null;
      throw withdrawn ? new Stopped(NOTHING_SENT) : error;
    }
  }

  /** Reads now, not from the cache; the screens that show the resource get the reading too. */
  private fresh<T>(resource: Resource<T>, priority?: Priority): Promise<T> {
    return this.device(async () => {
      await resource.refresh(priority);
      const { value, error } = resource.state.peek();
      if (error !== undefined || value === undefined) throw new Error(error ?? "Not connected");
      return value;
    });
  }

  /** The lines of `question` are its layout: a name of the device in it is escaped by the caller. */
  private async confirm(question: string): Promise<void> {
    if (!(await this.wait(() => this.io.confirm(question), CANCELLED))) throw new Stopped(CANCELLED);
  }

  private async prompt(name: string): Promise<string> {
    const text = await this.wait(() => this.io.secret(`${escapeText(name)}: `), CANCELLED);
    if (text === null) throw new Stopped(CANCELLED);
    return text;
  }

  private warnUnsecured(): void {
    const { secure, transport } = this.session.connector;
    if (!secure) this.io.print(`Unsecured ${transport}: the value is sent without encryption.`, "warn");
  }

  /** Runs `work` periodically until the user interrupts, it fails or the connection ends. */
  private async follow(intervalMs: number, work: () => Promise<void>): Promise<void> {
    let end = () => {};
    try {
      await this.wait(
        () =>
          new Promise<never>((_, reject) => {
            const stopPolling = this.session.poll(Math.min(Math.max(intervalMs, 1000), MAX_DELAY_MS), () => work().catch(reject));
            const unsubscribe = this.session.live.subscribe((live) => {
              if (!live) reject(new Error(this.session.problem.peek() || NOT_CONNECTED));
            });
            end = () => {
              stopPolling();
              unsubscribe();
            };
          }),
        "Stopped.",
      );
    } finally {
      end();
    }
  }

  // -- connection --------------------------------------------------------------------------------------------------

  private async connect(): Promise<void> {
    const { session } = this;
    const state = session.state.peek();
    const name = () => escapeText(session.identity.peek()?.name || session.identity.peek()?.firmware || "the device");
    if (session.live.peek()) return this.io.print(`Already connected to ${name()}. Type \`disconnect\` first to choose another device.`, "note");
    if (state !== "disconnected" && state !== "error") return this.io.print("A connection is already being made or closed.", "note");
    try {
      await this.wait(() => session.connect(), "The connection attempt was stopped.");
    } catch (error) {
      if (error instanceof Stopped) await session.disconnect();
      throw error;
    }
    const identity = session.identity.peek();
    if (session.live.peek() && identity) {
      const { transport, secure } = session.connector;
      const text = `Connected to ${name()} over ${transport}${secure ? "" : " (unsecured)"}.\n${infoView(identity).text}`;
      return this.emit({ text, body: { connected: true, ...infoView(identity).body } });
    }
    if (session.problem.peek()) throw new Error(session.problem.peek());
    this.io.print("Not connected: no device was chosen.", "note");
  }

  private async disconnect(): Promise<void> {
    const state = this.session.state.peek();
    if (state === "disconnected" || state === "error") return this.io.print("Not connected.", "note");
    await this.session.disconnect();
    this.emit({ text: "Disconnected.", body: { connected: false } });
  }

  // -- info and status ---------------------------------------------------------------------------------------------

  private identity() {
    const identity = this.session.identity.peek();
    if (!identity) throw new Error(NOT_CONNECTED);
    return identity;
  }

  private info(): void {
    this.emit(infoView(this.identity()));
  }

  private async status({ service, watch, intervalS }: Extract<Command, { kind: "status" }>): Promise<void> {
    const id = service === undefined ? undefined : await this.serviceId(service);
    let previous: string | undefined;
    const show = async (priority: Priority) => {
      const { key, view } = await (id === undefined ? this.readSummary(priority) : this.readService(id, priority));
      if (key === previous) return;
      const shown = await view();
      if (previous !== undefined && !this.json) this.io.print("");
      this.emit(shown, watch);
      previous = key;
    };
    await show("user");
    if (watch) await this.follow(intervalS * 1000, () => show("background"));
  }

  private async serviceId(name: string): Promise<number> {
    const { services } = await this.device(() => this.session.summary.get());
    const found = services.find((service) => service.name === name);
    if (!found) throw new ParseError(`the device has no such service; its services are: ${names(services)}`);
    return found.serviceId;
  }

  /** The uptime moves all the time: a watch compares the device health and the revision of every service. */
  private async readSummary(priority: Priority) {
    const status = await this.fresh(this.session.summary, priority);
    const key = [status.health, ...status.services.map((service) => `${service.serviceId}:${service.revision}`)].join("|");
    return { key, view: async () => summaryView(this.identity(), status, await this.sensorId(priority)) };
  }

  /** A watch compares everything but the ages of the issues. */
  private async readService(id: number, priority: Priority) {
    const view = serviceView(await this.fresh(this.session.service(id), priority));
    return { key: JSON.stringify(view.body, (name, value: unknown) => (name === "age_ms" ? undefined : value)), view: async () => view };
  }

  /** The address of the device identity; `null` without an identity service or a provisioned identity. */
  private async sensorId(priority: Priority): Promise<string | null> {
    const service = this.session.summary.state.peek().value?.services.find(({ name }) => name === "identity");
    if (service?.health !== ServiceHealth.OK) return null;
    const resource = this.session.service(service.serviceId);
    let view = await this.device(() => resource.get(priority));
    if (view.summary.revision !== service.revision) view = await this.fresh(resource, priority);
    const field = view.schema.fields.find(({ name }) => name === "public_key");
    const value = view.status.fields.find(({ fieldId }) => fieldId === field?.id)?.value;
    return value?.case === "bytesValue" && value.value.length === 32 ? toSs58(value.value) : null;
  }

  // -- configuration -----------------------------------------------------------------------------------------------

  private async section(name: string): Promise<ConfigSectionInfo> {
    const sections = await this.device(() => this.session.sections.get());
    const found = sections.find((section) => section.name === name);
    if (!found) throw new ParseError(`the device has no such section; its sections are: ${names(sections)}`);
    return found;
  }

  private async config({ section, assignments, dryRun, help }: Extract<Command, { kind: "config" }>): Promise<void> {
    if (section === undefined) return this.emit(sectionsView(await this.device(() => this.session.sections.get())));
    const info = await this.section(section);
    const resource = this.session.config(info.id);
    if (assignments.length === 0 && !help) return this.emit(configView(info, await this.fresh(resource)));

    const { schema } = await this.device(() => resource.get());
    if (help) return this.emit(configHelp(info, schema));

    const mutations = await this.mutations(info, schema, assignments);
    const { restartRequired } = await this.send((options) => this.session.patchConfig(info.id, mutations, dryRun, options));
    if (dryRun) return this.emit(appliedView(section, restartRequired, true, ""));
    try {
      // The first answer may belong to a read that began before the change; the second is then a new read.
      await this.device(() => resource.get());
      this.emit(configView(info, await this.device(() => resource.get()), restartRequired));
    } catch (error) {
      if (error instanceof Stopped) throw new Stopped("Stopped waiting. The change was stored.");
      throw new Error(`The change was stored, but \`${section}\` could not be read again: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Checks every assignment against the schema first, then asks for the hidden values. A name the schema does not have
   * is not repeated: it can be a part of a secret.
   */
  private async mutations(info: ConfigSectionInfo, schema: GetConfigSchemaResponse, assignments: readonly Assignment[]): Promise<ConfigMutation[]> {
    const find = (name: string) => schema.fields.find(({ field }) => field?.name === name);
    for (const { field: name, op } of assignments) {
      if (op !== "set" || !find(name)?.secret) continue;
      this.secret = true;
      throw new ParseError(`${name} is a secret: do not put it on the command line, use ${name}=- to be asked for it`);
    }
    const checked = assignments.map((assignment) => {
      const name = assignment.field;
      const config = find(name);
      if (!config?.field) throw new ParseError(`${info.name} has no such field; its fields are: ${names(schema.fields.flatMap(({ field }) => field ?? []))}`);
      if (!config.writable) throw new ParseError(`${info.name}.${name} is read-only`);
      if (assignment.op === "none" && !config.optional) {
        throw new ParseError(`${name} is not nullable: it always has a value; use ${name}=null to follow the default`);
      }
      const value = assignment.op === "set" ? parseField(config.field, assignment.value, schema.enums) : undefined;
      return { assignment, config, field: config.field, value };
    });
    if (checked.some(({ assignment, config }) => assignment.op === "prompt" && config.secret)) this.warnUnsecured();

    const mutations: ConfigMutation[] = [];
    for (const { assignment, field, value } of checked) {
      const operation = await this.operation(assignment, field, value, schema);
      mutations.push(create(ConfigMutationSchema, { fieldId: field.id, operation }));
    }
    return mutations;
  }

  private async operation(
    { op }: Assignment,
    field: FieldDescriptor,
    value: Scalar | undefined,
    schema: GetConfigSchemaResponse,
  ): Promise<ConfigMutation["operation"]> {
    if (op === "none") return { case: "none", value: create(EmptySchema) };
    if (op === "null") return { case: "clear", value: create(EmptySchema) };
    return value ?? parseField(field, await this.prompt(field.name), schema.enums, false);
  }

  private async configReset({ section, yes, dryRun }: Extract<Command, { kind: "configReset" }>): Promise<void> {
    const info = await this.section(section);
    if (!dryRun && !yes) {
      await this.confirm(`Every override of the \`${escapeText(section)}\` section will be removed: it will follow the defaults again.\nContinue?`);
    }
    const { restartRequired } = await this.send((options) => this.session.resetConfig(info.id, dryRun, options));
    this.emit(appliedView(section, restartRequired, dryRun, "reset to the defaults"));
  }

  // -- actions -----------------------------------------------------------------------------------------------------

  private async schemaOf(info: ActionInfo): Promise<GetActionSchemaResponse> {
    const schema = await this.device(() => this.session.actionSchema(info.serviceId, info.id));
    knownSchemas(this.session).set(`${info.service} ${info.name}`, schema);
    return schema;
  }

  private async listActions(service: string, syntax: Syntax): Promise<void> {
    const listed = [];
    for (const info of await this.actionsOf(service, syntax)) listed.push({ info, schema: await this.schemaOf(info) });
    this.emit(serviceActionsView(service, listed, syntax));
  }

  private async actionsOf(service: string, syntax: Syntax): Promise<ActionInfo[]> {
    const actions = await this.device(() => this.session.actions.get());
    const own = actions.filter((info) => info.service === service);
    if (own.length > 0) return own;
    const services = [...new Set(actions.map((info) => info.service))].join(", ");
    // A word the device does not know can be a secret in the wrong place.
    const known = sessionCatalog(this.session).services().includes(service);
    if (syntax === "named") throw new ParseError(`the device has no ${known ? `service \`${service}\`` : "such service"} with actions${services && `; the services with actions are: ${services}`}`);
    const what = known ? `\`${service}\`` : "that";
    throw new ParseError(
      services
        ? `${what} is neither a command nor a service of the device with actions; the services with actions are: ${services}`
        : `${what} is not a command, and the device offers no actions`,
    );
  }

  private async findAction(service: string, action: string, syntax: Syntax): Promise<ActionInfo> {
    const own = await this.actionsOf(service, syntax);
    const found = own.find((info) => info.name === action);
    if (!found) throw new ParseError(`${service} has no such action; its actions are: ${names(own)}`);
    return found;
  }

  /** The names come from the schema, not from the line: what stands before a `=` there can be a part of the secret. */
  private refuseSecret(info: ActionInfo, { args }: GetActionSchemaResponse): never {
    const asked = args.map(({ name }) => `${name}=-`).join(" ");
    throw new ParseError(
      `${info.service} ${info.name} takes secrets: do not put ${names(args) || "them"} on the command line, \`action ${info.service} ${info.name} ${asked}\` asks for the values`,
    );
  }

  private async action({ service, action, args, help }: Extract<Command, { kind: "action" }>): Promise<void> {
    if (service === undefined) return this.emit(actionsView(await this.device(() => this.session.actions.get())));
    if (action === undefined) return this.listActions(service, "named");
    const info = await this.findAction(service, action, "named");
    this.secret = info.secretArgs && args.some(({ op }) => op === "set");
    const schema = await this.schemaOf(info);
    if (this.secret) this.refuseSecret(info, schema);
    if (help) return this.emit(actionHelp(info, schema, "named"));

    const given = args.map((assignment) => {
      const field = schema.args.find(({ name }) => name === assignment.field);
      if (!field) {
        throw new ParseError(
          schema.args.length === 0
            ? `${service} ${action} takes no arguments`
            : `${service} ${action} has no such field; its fields are: ${names(schema.args)}`,
        );
      }
      return { field, text: assignment.op === "set" ? assignment.value : undefined };
    });
    const missing = schema.args.filter((field) => !given.some((other) => other.field === field));
    if (missing.length > 0) throw new ParseError(`${service} ${action} needs: ${names(missing)}`);
    await this.invoke(info, schema, given);
  }

  /** The words are given in the order of the schema. The errors do not repeat them: they can be secrets. */
  private async positional({ service, action, args, help }: Extract<Command, { kind: "positional" }>): Promise<void> {
    if (action === undefined) return this.listActions(service, "positional");
    const info = await this.findAction(service, action, "positional");
    this.secret = info.secretArgs && !help && args.length > 0;
    const schema = await this.schemaOf(info);
    if (help) return this.emit(actionHelp(info, schema, "positional"));
    if (this.secret) this.refuseSecret(info, schema);

    const wanted = schema.args.length;
    const asked = `\`action ${service} ${action} ${schema.args.map(({ name }) => `${name}=-`).join(" ")}\` asks for the values`;
    if (args.length < wanted) {
      throw new ParseError(
        `${service} ${action} needs ${count(wanted)} (${names(schema.args, " ")}), ${args.length} given: missing ${names(schema.args.slice(args.length), " ")}${info.secretArgs ? `; ${asked}` : ""}`,
      );
    }
    if (args.length > wanted) {
      const takes = wanted === 0 ? "takes no arguments" : `takes ${count(wanted)} (${names(schema.args, " ")})`;
      throw new ParseError(`${service} ${action} ${takes}, ${args.length} given`);
    }
    await this.invoke(info, schema, schema.args.map((field, at) => ({ field, text: args[at] })));
  }

  /** Converts the arguments, asks what has to be asked and runs the action once. A missing `text` is prompted for. */
  private async invoke(info: ActionInfo, schema: GetActionSchemaResponse, given: readonly { field: FieldDescriptor; text?: string }[]): Promise<void> {
    const values: { fieldId: number; field: FieldDescriptor; value?: Scalar }[] = [];
    for (const { field, text } of given) {
      const selection = selectionOf(field, schema.selections);
      let value: Scalar | undefined;
      if (text !== undefined) value = selection ? await this.selection(field, text, selection) : parseField(field, text, schema.enums);
      values.push({ fieldId: field.id, field, value });
    }
    if (info.access === ActionAccess.PROVISION) {
      const effect = info.name === "factory_reset" ? "\nConfiguration and identity are erased. The device does not restart by itself." : "";
      await this.confirm(`\`${escapeText(`${info.service} ${info.name}`)}\` changes what identifies or provisions the device.${effect}\nRun it?`);
    }
    if (info.secretArgs && values.some(({ value }) => value === undefined)) this.warnUnsecured();
    const args: ActionArg[] = [];
    for (const { fieldId, field, value } of values) {
      args.push(create(ActionArgSchema, { fieldId, value: value ?? parseField(field, await this.prompt(field.name), schema.enums, false) }));
    }
    await this.result(info, schema, args);
  }

  /**
   * Runs an action and reads the rest of its result. Both are one step: the device holds a stream or a snapshot from
   * its first answer on, and an answer that comes after an interrupt still has to release it.
   */
  private run(info: ActionInfo, args: ActionArg[] = []): Promise<Result> {
    const { timeoutS } = this.parsed.globals;
    const { signal } = this.stop;
    return this.send(async (options): Promise<Result> => {
      const timeoutMs = timeoutS === undefined ? undefined : Math.min(timeoutS * 1000, MAX_DELAY_MS);
      const answer = await this.session.invoke(info, args, { ...options, timeoutMs });
      if (answer.case === "recordsPage") {
        return { case: "records", value: await readRecords(this.session, info, answer.value, MAX_RECORD_PAGES, signal) };
      }
      if (answer.case !== "actionStream") return answer;
      const { files } = answer.value;
      const total = files.reduce((sum, file) => sum + Number(file.sizeBytes), 0);
      if (total > 0 && !signal.aborted) this.io.print(`Reading ${files.length} file(s), ${total} bytes`, "note");
      return { case: "files", value: await downloadStream(this.session, answer.value, undefined, signal) };
    });
  }

  private async result(info: ActionInfo, schema: GetActionSchemaResponse, args: ActionArg[]): Promise<void> {
    const result = await this.run(info, args);
    switch (result.case) {
      case "actionEmpty":
        this.emit(emptyView);
        if (info.access !== ActionAccess.READ) this.io.print("The device accepted the action. `status` shows what comes of it.", "note");
        return;
      case "actionInline":
        return this.emit(inlineView(result.value.fields, schema));
      case "records":
        this.emit(recordsView(result.value.records, schema));
        if (result.value.truncated) this.io.print("The device has more records than were read.", "warn");
        return;
      case "feedPage":
        return this.emit(feedView(result.value));
      case "files":
        return this.saveFiles(result.value, { format: "stream" });
      default:
        throw new Error("The device answered with a result the terminal does not know");
    }
  }

  /** The files go to the browser: the CLI writes them to stdout or into a directory. */
  private saveFiles(files: readonly DownloadedFile[], head: Body, none = "The stream has no files"): void {
    const total = files.reduce((sum, { data }) => sum + data.length, 0);
    for (const { name, data } of files) this.io.save(name, data);
    const lines = files.map(({ name, data }) => `${escapeText(name)}  ${data.length} bytes`);
    this.emit({
      text: files.length === 0 ? none : [...lines, `${files.length} file(s), ${total} bytes, saved by the browser`].join("\n"),
      body: { ...head, files: files.map(({ name, data }) => ({ name, size_bytes: data.length })) },
    });
  }

  /**
   * The bitset of `all`, `none`, or comma-separated names of the catalog action the field refers to. A name that is the
   * prefix of dotted names selects all of them. The bytes in hex are accepted too.
   */
  private async selection(field: FieldDescriptor, text: string, { sizeBytes, catalogServiceId, catalogActionId }: SelectionDescriptor): Promise<Scalar> {
    const entries = await this.catalogOf(catalogServiceId, catalogActionId);
    const wanted = text.trim();
    const bytes = new Uint8Array(sizeBytes);
    if (wanted === "all") return { case: "bytesValue", value: bytes.fill(0xff) };
    if (wanted === "none") return { case: "bytesValue", value: bytes };
    if (wanted.length === 2 * sizeBytes && /^[0-9a-f]+$/i.test(wanted) && !entries.some(({ name }) => name === wanted)) return parseField(field, wanted, []);
    for (const name of wanted.split(",").map((part) => part.trim())) {
      const matching = entries.filter((entry) => entry.name === name || entry.name.startsWith(`${name}.`));
      if (matching.length === 0) throw new ParseError(`${field.name}: unknown \`${name}\`; expected all, none or some of: ${names(entries)}`);
      for (const entry of matching) {
        const index = Math.floor(entry.bit / 8);
        if (index >= sizeBytes) throw new ParseError(`${field.name}: \`${entry.name}\` does not fit the bitset`);
        bytes[index] = (bytes[index] ?? 0) | (1 << (entry.bit % 8));
      }
    }
    return { case: "bytesValue", value: bytes };
  }

  /** The records of a catalog action carry the bit (field 1) and the name (field 2). */
  private async catalogOf(serviceId: number, actionId: number): Promise<{ bit: number; name: string }[]> {
    const info = (await this.device(() => this.session.actions.get())).find((action) => action.serviceId === serviceId && action.id === actionId);
    // It runs by itself, so it must be harmless whatever the device says.
    if (info?.access !== ActionAccess.READ || info.resultFormat !== ResultFormat.RECORDS) {
      throw new Error("The device names no readable catalog for the names of this argument");
    }
    const result = await this.run(info);
    if (result.case !== "records") throw new Error("The catalog of the device is not a collection");
    return result.value.records.map((record) => {
      const bit = record.find(({ fieldId }) => fieldId === 1)?.value;
      const name = record.find(({ fieldId }) => fieldId === 2)?.value;
      if (bit?.case !== "u64Value" || name?.case !== "stringValue") throw new Error("The device sent a catalog record without a bit and a name");
      return { bit: Number(bit.value), name: name.value };
    });
  }

  // -- log ---------------------------------------------------------------------------------------------------------

  private async logs({ lines, follow }: Extract<Command, { kind: "logs" }>): Promise<void> {
    const tail = await this.device(() => this.session.logTail());
    if (!tail) throw new Error("This device has no log to read: its firmware has no `logging tail` action.");
    // A buffer of its own: the Logs tab keeps what it shows.
    const buffer = new LogBuffer();
    const client = new ControlLogClient({ tail }, buffer);
    // A read goes on for many pages and does not know about the interrupt: this ends it after the page it waits for.
    this.stop.signal.addEventListener("abort", () => client.reset(), { once: true });
    await this.device(() => client.loadRecent());
    const entries = buffer.entries();
    // After a restart during the read, what the device holds now is the snapshot.
    const start = entries.map(({ kind }) => kind).lastIndexOf("restart") + 1;
    const records = entries.slice(start).flatMap((entry) => (entry.kind === "record" ? [entry.record] : []));
    const latest = records.slice(Math.max(0, records.length - lines));
    if (!follow) {
      if (latest.length === 0) this.io.print("No log records", "note");
      return this.emit({ text: latest.map(logLine).join("\n"), body: logBody(client.session.peek(), latest) });
    }
    for (const record of latest) this.logLine(client.session.peek(), record);
    buffer.clear();
    await this.follow(FOLLOW_MS, async () => {
      await this.device(() => client.poll());
      for (const entry of buffer.entries()) {
        if (entry.kind === "record") this.logLine(entry.session, entry.record);
        else if (entry.kind === "restart") this.io.print("The device restarted: the log it keeps in RAM starts over", "note");
        else this.io.print(`${entry.lost} log record(s) were overwritten on the device before they could be read`, "warn");
      }
      buffer.clear();
    });
  }

  private logLine(session: number, record: LogRecord): void {
    this.emit({ text: logLine(record), body: logBody(session, [record]) }, true);
  }

  private async loggingAction(name: string, what: string): Promise<ActionInfo> {
    const info = await this.device(() => this.session.findAction("logging", name));
    if (!info) throw new Error(`This device has no log to ${what}: its firmware has no \`logging ${name}\` action.`);
    return info;
  }

  private async logsDownload(): Promise<void> {
    const result = await this.run(await this.loggingAction("download", "download"));
    if (result.case !== "files") throw new Error("`logging download` returned no files");
    this.saveFiles(result.value, {}, "The device has no log files");
  }

  private async logsClear(yes: boolean): Promise<void> {
    const info = await this.loggingAction("clear", "clear");
    if (!yes) {
      await this.confirm(
        "The log history of the device will be removed:\n  every retained record of the active log storage;\n  the configuration and other storage are not touched.\nContinue?",
      );
    }
    await this.run(info);
    this.emit({ text: "The log history was cleared", body: { cleared: true } });
  }
}

// -- values --------------------------------------------------------------------------------------------------------

/** Parses the text given for `field`. With `echo` false the text is a hidden one and no error repeats it. */
function parseField(field: FieldDescriptor, text: string, enums: readonly EnumDescriptor[], echo = true): Scalar {
  const bad = (expected: string) => new ParseError(`${field.name}: expected ${expected}${echo ? `, got \`${text}\`` : ""}`);
  switch (field.kind) {
    case ValueKind.ENUM: {
      const value = enums.find(({ id }) => id === field.enumId)?.variants.find(({ name }) => name === text)?.value;
      if (value === undefined) throw bad(`one of ${variantsOf(field, enums).join(", ")}`);
      return { case: "enumValue", value };
    }
    case ValueKind.ADDRESS: {
      const key = /^(0x)?[0-9a-f]{64}$/i.test(text) ? parseInput(text.replace(/^0x/i, ""), field) : fromSs58(text);
      if (key === null) throw bad("an address: 32 bytes of hex or an SS58 address");
      return key instanceof Uint8Array ? { case: "bytesValue", value: key } : key;
    }
  }
  const EXPECTED: Partial<Record<ValueKind, string>> = {
    [ValueKind.BOOL]: "true or false",
    [ValueKind.I64]: "an integer",
    [ValueKind.U64]: "a non-negative integer",
    [ValueKind.F32]: "a number",
    [ValueKind.BYTES]: "hex bytes",
  };
  const expected = EXPECTED[field.kind];
  if (expected === undefined && field.kind !== ValueKind.STRING) throw new ParseError(`${field.name}: the terminal does not know the type of the field`);
  let value: Scalar;
  try {
    value = parseInput(field.kind === ValueKind.BYTES ? text.replace(/^0x/, "") : text, field);
  } catch {
    throw bad(expected ?? "text");
  }
  if (value.case === "f32Value" && Math.abs(value.value) > MAX_F32) throw bad("a number");
  return value;
}

// -- completion and secrets in a line --------------------------------------------------------------------------------

/** What tells a harmless word of a line from one that may be a secret. */
export interface LineCatalog extends Catalog {
  /** Names of the fields of a section that are no secret and cannot be written: not completed, but harmless. */
  readOnly(section: string): string[];
}

/** Completion from what the session has already read; it never asks the device. */
export function sessionCatalog(session: DeviceSession): LineCatalog {
  const actions = () => session.actions.state.peek().value ?? [];
  const schemaOf = (section: string) => {
    const info = session.sections.state.peek().value?.find(({ name }) => name === section);
    return info && session.config(info.id).state.peek().value?.schema;
  };
  return {
    services: () => [...new Set([...(session.summary.state.peek().value?.services ?? []).map(({ name }) => name), ...actions().map(({ service }) => service)])],
    sections: () => (session.sections.state.peek().value ?? []).map(({ name }) => name),
    actions: (service) => actions().filter((info) => info.service === service).map(({ name }) => name),
    fields: (section) => {
      const schema = schemaOf(section);
      return (schema?.fields ?? []).flatMap(({ field, optional: nullable, secret, writable }: ConfigFieldDescriptor) =>
        field && writable ? [{ name: field.name, variants: completions(field, schema?.enums ?? []), nullable, secret }] : [],
      );
    },
    readOnly: (section) => (schemaOf(section)?.fields ?? []).flatMap(({ field, secret, writable }) => (field && !writable && !secret ? [field.name] : [])),
    args: (service, action) => {
      const secret = actions().find((info) => info.service === service && info.name === action)?.secretArgs ?? true;
      const schema = knownSchemas(session).get(`${service} ${action}`);
      return (schema?.args ?? []).map((field) => ({ name: field.name, variants: completions(field, schema?.enums ?? []), secret }));
    },
  };
}

const completions = (field: FieldDescriptor, enums: readonly EnumDescriptor[]): string[] =>
  field.kind === ValueKind.BOOL ? ["true", "false"] : variantsOf(field, enums);

export const HIDDEN = "(hidden)";

/** Every option of the grammar: a known one is harmless wherever it stands. */
const OPTIONS: readonly Option[] = [
  { long: "version", short: "V" },
  ...["", "status", "config", "config reset", "logs", "logs download", "logs clear"].flatMap(optionsOf),
];
/** The words after `help` and those after `config` that name a sub-command, also one the browser refuses. */
const HELP_WORDS: ReadonlySet<string> = new Set([...COMMANDS, ...HELP_TOPICS.flatMap((topic) => topic.split(" "))]);
const FILE_COMMANDS: readonly string[] = ["export", "diff", "apply"];

/** Whether `value` is one that the option can have and that says nothing: a number or an output format. */
const harmlessValue = ({ long }: Option, value: string): boolean =>
  long === "output" ? value === "human" || value === "json" : ["timeout", "scan-timeout", "interval", "lines"].includes(long) && /^\+?\d+$/.test(value);

interface ShownOption {
  /** The word as it may be shown. */
  shown: string;
  /** The option whose value is the next word. */
  pending?: Option;
  /** The value inside the word when it is hidden. */
  value?: string;
}

function showOption(word: string, known: readonly Option[]): ShownOption {
  if (word.startsWith("--")) {
    const equals = word.indexOf("=");
    const name = word.slice(2, equals < 0 ? undefined : equals);
    const option = known.find(({ long }) => long === name);
    if (!option) return { shown: HIDDEN };
    if (equals < 0) return { shown: word, pending: option.value === undefined ? undefined : option };
    const value = word.slice(equals + 1);
    return harmlessValue(option, value) ? { shown: word } : { shown: `--${name}=${HIDDEN}`, value };
  }
  for (let at = 1; at < word.length; at++) {
    const option = known.find(({ short }) => short === word.charAt(at));
    if (!option) return { shown: HIDDEN };
    if (option.value === undefined) continue;
    const value = word.slice(at + 1).replace(/^=/, "");
    if (at + 1 === word.length) return { shown: word, pending: option };
    return harmlessValue(option, value) ? { shown: word } : { shown: HIDDEN, value };
  }
  return { shown: word };
}

/** `NAME=VALUE` where the name decides; a word whose name is not known is never split. */
function showAssignment(word: string, fields: readonly { name: string; secret?: boolean }[], keywords: readonly string[]): string {
  const equals = word.indexOf("=");
  const field = equals < 0 ? undefined : fields.find(({ name }) => name === word.slice(0, equals));
  if (!field) return HIDDEN;
  return !field.secret || keywords.includes(word.slice(equals + 1)) ? word : `${field.name}=${HIDDEN}`;
}

/** How the word after `operands` may be shown; the first operand is the command, or `service` for the positional form. */
function showOperand(word: string, [command = "", first, second, ...rest]: readonly string[], catalog: LineCatalog): string {
  const oneOf = (known: readonly string[]) => (known.includes(word) ? word : HIDDEN);
  switch (command) {
    case "help":
      return HELP_WORDS.has(word) || FILE_COMMANDS.includes(word) ? word : oneOf(catalog.services());
    case "status":
      return first === undefined ? oneOf(catalog.services()) : HIDDEN;
    case "logs":
      return first === undefined ? oneOf(["download", "clear", "help"]) : HIDDEN;
    case "config":
      if (first === undefined) return oneOf(["reset", ...FILE_COMMANDS, ...catalog.sections()]);
      if (first === "reset") return second === undefined ? oneOf(catalog.sections()) : HIDDEN;
      return showAssignment(word, [...catalog.fields(first), ...catalog.readOnly(first).map((name) => ({ name }))], ["-", "none", "null"]);
    case "action":
    case "service": {
      if (first === undefined) return oneOf(catalog.services());
      if (second === undefined) return oneOf(catalog.actions(first));
      const args = catalog.args(first, second);
      if (command === "action") return showAssignment(word, args, ["-"]);
      return word === "-" || (rest.length < args.length && !args.some(({ secret }) => secret)) ? word : HIDDEN;
    }
    default:
      return HIDDEN;
  }
}

/** The words of a line; those between spaces, with their quotes, when the line cannot be split properly. */
function wordsOf(line: string): { words: string[]; broken: boolean } {
  try {
    return { words: tokenize(line), broken: false };
  } catch {
    return { words: line.split(/\s+/).filter(Boolean), broken: true };
  }
}

/**
 * What of a typed line may be shown and kept: `null` when all of it may. A word is hidden unless it is known to be
 * harmless: a word or an option of the grammar, a name the device listed, a number or a format given to an option, or
 * the value of a field or an argument that the device said is no secret. So a mistyped name, a value in the wrong place,
 * a line that does not parse or a missing connection cannot let a secret through. `hide` removes the hidden words from a
 * message of the parser about the line.
 */
export function hideValues(line: string, catalog: LineCatalog): { line: string; hide(message: string): string } | null {
  const { words, broken } = wordsOf(line);
  const operands: string[] = [];
  const hidden = new Set<string>();
  let options = true;
  let pending: Option | undefined;

  const show = (word: string, index: number): string => {
    if (index === 0 && word === "rohi") return word;
    // Where a quote is not closed or a character is not quoted, what follows can belong to the hidden value.
    if (broken && hidden.size > 0) return HIDDEN;
    if (pending && !isOption(word)) {
      const harmless = harmlessValue(pending, word);
      pending = undefined;
      return harmless ? word : HIDDEN;
    }
    pending = undefined;
    const service = operands[0] === "service";
    if (options && word === "--") {
      options = false;
      return word;
    }
    // A negative number is an argument of an action, not an option.
    if (options && isOption(word) && !(service && /^-[.\d]/.test(word))) {
      const option = showOption(word, service ? optionsOf("") : OPTIONS);
      pending = option.pending;
      if (option.value !== undefined) hidden.add(option.value);
      return option.shown;
    }
    if (operands.length === 0) {
      if (options && COMMANDS.includes(word)) {
        operands.push(word);
        return word;
      }
      // After `--` even the name of a command is a service, and the words behind it have options again.
      operands.push("service");
      options = true;
    }
    const shown = showOperand(word, operands, catalog);
    // `logs help` is the help of `logs`.
    if (operands.length === 1 && operands[0] === "logs" && word === "help") operands[0] = "help";
    else operands.push(word);
    return shown;
  };

  const shown = words.map((word, index) => {
    const text = show(word, index);
    if (text !== word) {
      const equals = word.indexOf("=");
      hidden.add(word);
      if (equals >= 0) hidden.add(word.slice(equals + 1));
      if (equals >= 0 && text === HIDDEN) hidden.add(word.slice(0, equals));
      // The parser names a short option by its letter.
      if (/^-[^-]/.test(word)) for (const letter of word.slice(1)) hidden.add(`-${letter}`);
    }
    return text;
  });
  if (shown.every((text, index) => text === words[index])) return null;
  // The parser repeats no word of a line that it cannot split.
  return { line: shown.join(" "), hide: (message) => (broken ? message : hideWords(message, hidden)) };
}

/** Replaces the hidden words where a message quotes them: between spaces, backticks or its ends. */
function hideWords(message: string, hidden: ReadonlySet<string>): string {
  const longestFirst = [...hidden].filter(Boolean).sort((a, b) => b.length - a.length);
  const pattern = longestFirst.map((word) => word.replace(/[$()*+.?[\\\]^{|}/]/g, "\\$&")).join("|");
  return message.replace(new RegExp(`(?<![^\\s\`])(?:${pattern})(?![^\\s\`])`, "gu"), HIDDEN).replaceAll(`\`${HIDDEN}\``, HIDDEN);
}
