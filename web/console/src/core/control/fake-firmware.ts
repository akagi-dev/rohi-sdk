import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  ActionAccess,
  ActionInfoSchema,
  ActionRecordSchema,
  CloseResultPageResponseSchema,
  CloseStreamResponseSchema,
  ConfigEntrySchema,
  ConfigFieldDescriptorSchema,
  ConfigSectionInfoSchema,
  DeviceHealth,
  EmptySchema,
  EnumDescriptorSchema,
  ErrorCode,
  ErrorSchema,
  FeedPageSchema,
  FieldDescriptorSchema,
  FieldValueSchema,
  GetActionSchemaResponseSchema,
  GetConfigSchemaResponseSchema,
  GetConfigSectionResponseSchema,
  GetInfoResponseSchema,
  GetServiceSchemaResponseSchema,
  GetServiceStatusResponseSchema,
  GetServicesStatusResponseSchema,
  InlineResultSchema,
  IssueDescriptorSchema,
  IssueSeverity,
  ListActionsResponseSchema,
  ListConfigSectionsResponseSchema,
  PatchConfigSectionResponseSchema,
  ReadStreamResponseSchema,
  RecordsPageSchema,
  RequestSchema,
  ResetConfigSectionResponseSchema,
  ResponseSchema,
  ResultFormat,
  ServiceHealth,
  ServiceIssueSchema,
  ServiceStatusSummarySchema,
  StreamFileSchema,
  StreamInfoSchema,
  Unit,
  ValueKind,
  type ConfigMutation,
  type Request,
  type Response,
} from "../../gen/rohi/control/v2/control_pb";
import type { Channel } from "./client";
import type { Scalar } from "./values";
import type { Candidate, Connector } from "../session/session";

/**
 * A device for tests, driven by a catalog instead of code: config sections with defaults and overrides, services with
 * status, and actions of every result format. It answers the control protocol as the firmware does, so the session,
 * the screens and the terminal can be tried against several synthetic firmwares.
 */

type Reply = NonNullable<Response["response"]>;

export interface FakeEnum {
  id: number;
  variants: readonly (readonly [number, string])[];
}

export interface FakeField {
  id: number;
  name: string;
  kind: ValueKind;
  unit?: Unit;
  enumId?: number;
}

export interface FakeConfigField extends FakeField {
  /** Firmware default; without one an optional field is "none". */
  default?: Scalar;
  /** Default true. */
  writable?: boolean;
  secret?: boolean;
  optional?: boolean;
  /** A change of this field reports `restart_required`. */
  restart?: boolean;
}

export interface FakeSection {
  id: bigint;
  name: string;
  version?: number;
  fields: FakeConfigField[];
  enums?: FakeEnum[];
  /** Whole-section validation of the effective values; false refuses the patch. */
  valid?: (effective: ReadonlyMap<number, Scalar>) => boolean;
}

export interface FakeIssue {
  code: number;
  name: string;
  severity: IssueSeverity;
  ageMs: number;
}

export interface FakeService {
  id: number;
  name: string;
  health: ServiceHealth;
  revision?: number;
  fields?: (FakeField & { value?: Scalar })[];
  enums?: FakeEnum[];
  issues?: FakeIssue[];
}

export interface FakeFile {
  id: number;
  name: string;
  data: Uint8Array;
}

export interface FakeAction {
  serviceId: number;
  service: string;
  id: number;
  name: string;
  access: ActionAccess;
  format: ResultFormat;
  secretArgs?: boolean;
  args?: FakeField[];
  results?: FakeField[];
  enums?: FakeEnum[];
  /** `Inline`: the one record. `Records`: every record, served `pageSize` at a time. Values by result field id. */
  records?: Record<number, Scalar>[];
  /** `Stream`: the files of the snapshot. */
  files?: FakeFile[];
  /** `Feed`: the text lines the source holds, the first one has sequence `feedFirst` (default 1). */
  feed?: string[];
  feedFirst?: number;
  /** Called on every invocation; an `ErrorCode` refuses it. */
  run?: (args: ReadonlyMap<number, Scalar>, firmware: FakeFirmware) => ErrorCode | void;
}

export interface FakeCatalog {
  firmware: string;
  board: string;
  build: string;
  health?: DeviceHealth;
  sections?: FakeSection[];
  services?: FakeService[];
  actions?: FakeAction[];
}

const descriptor = (f: FakeField) => create(FieldDescriptorSchema, { id: f.id, name: f.name, kind: f.kind, unit: f.unit ?? Unit.NONE, enumId: f.enumId ?? 0 });
const enums = (list: FakeEnum[] | undefined) =>
  (list ?? []).map((e) => create(EnumDescriptorSchema, { id: e.id, variants: e.variants.map(([value, name]) => ({ value, name })) }));
const fail = (code: ErrorCode, reason?: string): Reply => ({ case: "error", value: create(ErrorSchema, { code, reason }) });

const RECORDS_PER_PAGE = 2;
const STREAM_CHUNK = 512;
const FEED_CHUNK = 512;

export class FakeFirmware {
  /** Explicit overrides per section: a value, or `"none"` for an optional field overridden with no value. */
  readonly overrides = new Map<bigint, Map<number, Scalar | "none">>();
  /** Every request received, in order. */
  readonly requests: Request[] = [];
  /** Arguments of every invocation, by `service.action`. */
  readonly invoked: { action: string; args: Map<number, Scalar> }[] = [];
  uptimeMs = 3_723_000n;
  /** Boot session of the feeds. */
  session = 7;
  /** Does not answer at all: requests time out. */
  silent = false;
  /** Answers every request with this error. */
  refuse: ErrorCode | null = null;
  /** Answers with this protocol version. */
  protocolVersion = 2;
  /** Open snapshots and streams, to check that a client releases them. */
  readonly openPages = new Set<string>();
  readonly openStreams = new Set<number>();
  private nextHandle = 1;
  private links = new Set<FakeLink>();

  constructor(readonly catalog: FakeCatalog) {}

  /** A new link to this device, as a connection would give. */
  link(): FakeLink {
    const link = new FakeLink(this);
    this.links.add(link);
    return link;
  }

  /** A connector for `DeviceSession`: the "chooser" picks this device, or nothing when `cancel` is set. */
  connector(options: { cancel?: boolean; openError?: string; name?: string } = {}): Connector & { opened: FakeLink[] } {
    const opened: FakeLink[] = [];
    return {
      transport: "BLE",
      secure: false,
      opened,
      choose: async (): Promise<Candidate | null> => {
        if (options.cancel) return null;
        return {
          name: options.name ?? "ALTRUIST-TEST",
          open: async () => {
            if (options.openError) throw new Error(options.openError);
            const link = this.link();
            opened.push(link);
            return link;
          },
        };
      },
    };
  }

  /** Every link is lost, as when the device resets or goes out of range. */
  drop(reason = "The device disconnected"): void {
    for (const link of [...this.links]) link.drop(reason);
  }

  forget(link: FakeLink): void {
    this.links.delete(link);
    // A disconnect releases what the connection held.
    this.openPages.clear();
    this.openStreams.clear();
  }

  private section(id: bigint): FakeSection | undefined {
    return this.catalog.sections?.find((s) => s.id === id);
  }

  /** The effective value of every field that has one. */
  effective(section: FakeSection, overrides = this.overrides.get(section.id)): Map<number, Scalar> {
    const out = new Map<number, Scalar>();
    for (const field of section.fields) {
      const override = overrides?.get(field.id);
      if (override === "none") continue;
      const value = override ?? field.default;
      if (value) out.set(field.id, value);
    }
    return out;
  }

  private patch(section: FakeSection, mutations: ConfigMutation[], dryRun: boolean): Reply {
    const next = new Map(this.overrides.get(section.id));
    let restart = false;
    for (const mutation of mutations) {
      const field = section.fields.find((f) => f.id === mutation.fieldId);
      if (!field || field.writable === false) return fail(ErrorCode.INVALID_ARGUMENT);
      const op = mutation.operation;
      if (op.case === undefined) return fail(ErrorCode.INVALID_ARGUMENT);
      if (op.case === "clear") next.delete(field.id);
      else if (op.case === "none") {
        if (!field.optional) return fail(ErrorCode.INVALID_ARGUMENT);
        next.set(field.id, "none");
      } else {
        const kinds: Record<string, ValueKind[]> = {
          boolValue: [ValueKind.BOOL],
          i64Value: [ValueKind.I64],
          u64Value: [ValueKind.U64],
          f32Value: [ValueKind.F32],
          stringValue: [ValueKind.STRING],
          bytesValue: [ValueKind.BYTES, ValueKind.ADDRESS],
          enumValue: [ValueKind.ENUM],
        };
        if (!kinds[op.case]?.includes(field.kind)) return fail(ErrorCode.INVALID_ARGUMENT);
        next.set(field.id, op as Scalar);
      }
      restart ||= field.restart === true;
    }
    if (section.valid && !section.valid(this.effective(section, next))) return fail(ErrorCode.INVALID_ARGUMENT);
    if (!dryRun) this.overrides.set(section.id, next);
    return { case: "patchConfigSection", value: create(PatchConfigSectionResponseSchema, { restartRequired: restart }) };
  }

  private info(a: FakeAction) {
    return create(ActionInfoSchema, {
      serviceId: a.serviceId,
      id: a.id,
      name: a.name,
      service: a.service,
      secretArgs: a.secretArgs ?? false,
      access: a.access,
      resultFormat: a.format,
    });
  }

  private record(action: FakeAction, values: Record<number, Scalar>) {
    return (action.results ?? []).flatMap((f) => {
      const value = values[f.id];
      return value ? [create(FieldValueSchema, { fieldId: f.id, value })] : [];
    });
  }

  private page(action: FakeAction, from: number, handle?: number): Reply {
    const all = action.records ?? [];
    const records = all.slice(from, from + RECORDS_PER_PAGE).map((r) => create(ActionRecordSchema, { fields: this.record(action, r) }));
    const next = from + RECORDS_PER_PAGE;
    let pageToken = new Uint8Array();
    if (next < all.length) {
      // One snapshot per invocation, held until it is closed, also after its last page was read.
      handle ??= this.nextHandle++ & 0xff;
      pageToken = Uint8Array.of(handle, next);
      this.openPages.add(`${action.serviceId}:${action.id}:${handle}`);
    }
    return { case: "recordsPage", value: create(RecordsPageSchema, { records, pageToken }) };
  }

  private feed(action: FakeAction, args: ReadonlyMap<number, Scalar>): Reply {
    const number = (name: string): bigint => {
      const id = action.args?.find((a) => a.name === name)?.id;
      const value = id === undefined ? undefined : args.get(id);
      return value?.case === "u64Value" ? value.value : 0n;
    };
    const lines = action.feed ?? [];
    const first = BigInt(action.feedFirst ?? 1);
    const newest = lines.length ? first + BigInt(lines.length) - 1n : 0n;
    const reset = number("session") !== 0n && Number(number("session")) !== this.session;
    let after = reset ? 0n : number("after");
    if (after > newest) after = 0n;
    const gap = after !== 0n && after + 1n < first ? first - after - 1n : 0n;
    let index = after < first ? 0 : Number(after - first) + 1;
    let data = "";
    let cursor = after;
    for (; index < lines.length; index++) {
      const line = `${lines[index]}\n`;
      if (data.length + line.length > FEED_CHUNK) break;
      data += line;
      cursor = first + BigInt(index);
    }
    return {
      case: "feedPage",
      value: create(FeedPageSchema, {
        session: this.session,
        cursor,
        oldestSequence: lines.length ? first : 1n,
        newestSequence: newest,
        reset,
        gap,
        data: new TextEncoder().encode(data),
      }),
    };
  }

  private invoke(action: FakeAction, args: Map<number, Scalar>): Reply {
    if ((action.args ?? []).some((a) => !args.has(a.id)) || args.size !== (action.args ?? []).length) return fail(ErrorCode.INVALID_ARGUMENT);
    this.invoked.push({ action: `${action.service}.${action.name}`, args });
    const refused = action.run?.(args, this);
    if (typeof refused === "number") return fail(refused);
    switch (action.format) {
      case ResultFormat.EMPTY:
        return { case: "actionEmpty", value: create(EmptySchema) };
      case ResultFormat.INLINE:
        return { case: "actionInline", value: create(InlineResultSchema, { fields: this.record(action, action.records?.[0] ?? {}) }) };
      case ResultFormat.RECORDS:
        return this.page(action, 0);
      case ResultFormat.FEED:
        return this.feed(action, args);
      case ResultFormat.STREAM: {
        const id = this.nextHandle++;
        this.openStreams.add(id);
        const files = (action.files ?? []).map((f) => create(StreamFileSchema, { id: f.id, name: f.name, sizeBytes: BigInt(f.data.length) }));
        return { case: "actionStream", value: create(StreamInfoSchema, { serviceId: action.serviceId, id, files }) };
      }
      default:
        return fail(ErrorCode.INTERNAL);
    }
  }

  /** The answer to one request; `undefined` stays silent. */
  answer(request: Request): Reply | undefined {
    this.requests.push(request);
    if (this.silent) return undefined;
    if (this.refuse !== null) return fail(this.refuse);
    const c = this.catalog;
    const q = request.request;
    const action = (serviceId: number, id: number) => c.actions?.find((a) => a.serviceId === serviceId && a.id === id);
    switch (q.case) {
      case "getInfo":
        return { case: "getInfo", value: create(GetInfoResponseSchema, { firmware: c.firmware, board: c.board, build: c.build }) };
      case "listConfigSections":
        return {
          case: "listConfigSections",
          value: create(ListConfigSectionsResponseSchema, {
            sections: (c.sections ?? []).map((s) => create(ConfigSectionInfoSchema, { id: s.id, name: s.name, version: s.version ?? 1 })),
          }),
        };
      case "getConfigSchema": {
        const s = this.section(q.value.sectionId);
        if (!s) return fail(ErrorCode.NOT_FOUND);
        return {
          case: "getConfigSchema",
          value: create(GetConfigSchemaResponseSchema, {
            section: create(ConfigSectionInfoSchema, { id: s.id, name: s.name, version: s.version ?? 1 }),
            fields: s.fields.map((f) =>
              create(ConfigFieldDescriptorSchema, { field: descriptor(f), writable: f.writable !== false, secret: f.secret ?? false, optional: f.optional ?? false }),
            ),
            enums: enums(s.enums),
          }),
        };
      }
      case "getConfigSection": {
        const s = this.section(q.value.sectionId);
        if (!s) return fail(ErrorCode.NOT_FOUND);
        const effective = [...this.effective(s)].map(([fieldId, value]) => {
          const secret = s.fields.find((f) => f.id === fieldId)?.secret;
          return create(ConfigEntrySchema, { fieldId, state: secret ? { case: "redacted", value: create(EmptySchema) } : value });
        });
        return {
          case: "getConfigSection",
          value: create(GetConfigSectionResponseSchema, {
            sectionId: s.id,
            version: s.version ?? 1,
            effective,
            overridden: [...(this.overrides.get(s.id)?.keys() ?? [])],
          }),
        };
      }
      case "patchConfigSection": {
        const s = this.section(q.value.sectionId);
        return s ? this.patch(s, q.value.mutations, q.value.dryRun) : fail(ErrorCode.NOT_FOUND);
      }
      case "resetConfigSection": {
        const s = this.section(q.value.sectionId);
        if (!s) return fail(ErrorCode.NOT_FOUND);
        const restart = s.fields.some((f) => f.restart && this.overrides.get(s.id)?.has(f.id));
        if (!q.value.dryRun) this.overrides.delete(s.id);
        return { case: "resetConfigSection", value: create(ResetConfigSectionResponseSchema, { restartRequired: restart }) };
      }
      case "getServicesStatus":
        return {
          case: "getServicesStatus",
          value: create(GetServicesStatusResponseSchema, {
            uptimeMs: this.uptimeMs,
            health: c.health ?? DeviceHealth.OK,
            services: (c.services ?? []).map((s) =>
              create(ServiceStatusSummarySchema, { serviceId: s.id, name: s.name, version: 1, health: s.health, revision: s.revision ?? 1 }),
            ),
          }),
        };
      case "getServiceSchema": {
        const s = c.services?.find((x) => x.id === q.value.serviceId);
        if (!s) return fail(ErrorCode.NOT_FOUND);
        return {
          case: "getServiceSchema",
          value: create(GetServiceSchemaResponseSchema, {
            serviceId: s.id,
            name: s.name,
            version: 1,
            fields: (s.fields ?? []).map(descriptor),
            enums: enums(s.enums),
            issues: (s.issues ?? []).map((i) => create(IssueDescriptorSchema, { code: i.code, name: i.name })),
          }),
        };
      }
      case "getServiceStatus": {
        const s = c.services?.find((x) => x.id === q.value.serviceId);
        if (!s) return fail(ErrorCode.NOT_FOUND);
        return {
          case: "getServiceStatus",
          value: create(GetServiceStatusResponseSchema, {
            serviceId: s.id,
            revision: s.revision ?? 1,
            fields: (s.fields ?? []).flatMap((f) => (f.value ? [create(FieldValueSchema, { fieldId: f.id, value: f.value })] : [])),
            issues: (s.issues ?? []).map((i) => create(ServiceIssueSchema, { code: i.code, severity: i.severity, ageMs: i.ageMs })),
          }),
        };
      }
      case "listActions": {
        const all = c.actions ?? [];
        return {
          case: "listActions",
          value: create(ListActionsResponseSchema, { actions: all.slice(q.value.offset, q.value.offset + 12).map((a) => this.info(a)), total: all.length }),
        };
      }
      case "getActionSchema": {
        const a = action(q.value.serviceId, q.value.actionId);
        if (!a) return fail(ErrorCode.NOT_FOUND);
        return {
          case: "getActionSchema",
          value: create(GetActionSchemaResponseSchema, {
            action: this.info(a),
            args: (a.args ?? []).map(descriptor),
            results: (a.results ?? []).map(descriptor),
            enums: enums(a.enums),
          }),
        };
      }
      case "invokeAction": {
        const a = action(q.value.serviceId, q.value.actionId);
        if (!a) return fail(ErrorCode.NOT_FOUND);
        return this.invoke(a, new Map(q.value.args.map((arg) => [arg.fieldId, arg.value as Scalar])));
      }
      case "readResultPage": {
        const a = action(q.value.serviceId, q.value.actionId);
        const [handle, from] = q.value.pageToken;
        if (!a || handle === undefined || from === undefined || !this.openPages.has(`${a.serviceId}:${a.id}:${handle}`)) return fail(ErrorCode.NOT_FOUND);
        return this.page(a, from, handle);
      }
      case "closeResultPage": {
        const handle = q.value.pageToken[0];
        if (!this.openPages.delete(`${q.value.serviceId}:${q.value.actionId}:${handle}`)) return fail(ErrorCode.NOT_FOUND);
        return { case: "closeResultPage", value: create(CloseResultPageResponseSchema) };
      }
      case "readStream": {
        const file = c.actions?.flatMap((a) => (a.serviceId === q.value.serviceId ? (a.files ?? []) : [])).find((f) => f.id === q.value.fileId);
        if (!this.openStreams.has(q.value.streamId) || !file) return fail(ErrorCode.NOT_FOUND);
        const offset = Number(q.value.offset);
        const data = file.data.slice(offset, offset + STREAM_CHUNK);
        return {
          case: "readStream",
          value: create(ReadStreamResponseSchema, {
            streamId: q.value.streamId,
            fileId: file.id,
            offset: q.value.offset,
            data,
            eof: offset + data.length >= file.data.length,
          }),
        };
      }
      case "closeStream":
        if (!this.openStreams.delete(q.value.streamId)) return fail(ErrorCode.NOT_FOUND);
        return { case: "closeStream", value: create(CloseStreamResponseSchema) };
      default:
        return fail(ErrorCode.NOT_SUPPORTED);
    }
  }
}

/** One connection to a `FakeFirmware`. */
export class FakeLink implements Channel {
  onmessage: ((data: Uint8Array) => void) | null = null;
  onclose: ((reason: string) => void) | null = null;
  closed = false;

  constructor(private readonly firmware: FakeFirmware) {}

  send(data: Uint8Array): void {
    if (this.closed) throw new Error("link closed");
    const request = fromBinary(RequestSchema, data);
    const response = this.firmware.answer(request);
    if (!response) return;
    const message = create(ResponseSchema, { protocolVersion: this.firmware.protocolVersion, requestId: request.requestId, response });
    queueMicrotask(() => {
      if (!this.closed) this.onmessage?.(toBinary(ResponseSchema, message));
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.firmware.forget(this);
    this.onclose?.("");
  }

  drop(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.firmware.forget(this);
    this.onclose?.(reason);
  }
}

const text = (value: string): Scalar => ({ case: "stringValue", value });
const u64 = (value: number | bigint): Scalar => ({ case: "u64Value", value: BigInt(value) });
const i64 = (value: number | bigint): Scalar => ({ case: "i64Value", value: BigInt(value) });
const bool = (value: boolean): Scalar => ({ case: "boolValue", value });
const variant = (value: number): Scalar => ({ case: "enumValue", value });
export const scalar = { text, u64, i64, bool, variant };

/** A firmware with nothing to show: no sections, no services, no actions. */
export const minimalCatalog = (): FakeCatalog => ({ firmware: "bare", board: "bare-esp32c3", build: "bare-esp32c3/0.1.0+00000000.20260101" });

/** Log lines in the format of `rohi-logging` (`sequence monotonic_ms wall level target: message`). */
export const sampleLog = (): string[] => [
  "1 120 - INFO system: Boot complete (reset=power_on)",
  "2 450 - INFO wifi: Connecting (ssid_len=6)",
  "3 2210 2026-12-25T00:41:07.120Z WARN wifi: Connection lost (reason=beacon_timeout)",
  "4 2950 2026-12-25T00:41:07.860Z ERROR sensor.sds011: Read failed (attempt=3)",
  "5 3100 2026-12-25T00:41:08.010Z DEBUG telemetry: Packet queued (size_b=96)",
];

/** A firmware in the shape of the Altruist Urban: every kind of field, every access level, every result format. */
export function urbanCatalog(): FakeCatalog {
  const WIRELESS = 1;
  const SENSORS = 2;
  const SYSTEM = 3;
  const LOGGING = 4;
  const IDENTITY = 5;
  return {
    firmware: "altruist-urban",
    board: "urban-esp32c6",
    build: "urban-esp32c6/0.8.0+5c582f4a.20261122",
    health: DeviceHealth.DEGRADED,
    sections: [
      {
        id: 0x1001n,
        name: "wireless",
        fields: [
          { id: 1, name: "wifi_ssid", kind: ValueKind.STRING, optional: true },
          { id: 2, name: "wifi_password", kind: ValueKind.STRING, optional: true, secret: true },
          { id: 3, name: "wifi_scan_timeout", kind: ValueKind.U64, unit: Unit.MS, default: u64(20000) },
          { id: 4, name: "ble_name", kind: ValueKind.STRING, optional: true, restart: true },
          { id: 5, name: "power_save", kind: ValueKind.ENUM, enumId: 1, default: variant(1) },
          { id: 6, name: "mac", kind: ValueKind.BYTES, writable: false, default: { case: "bytesValue", value: Uint8Array.of(0x24, 0x6f, 0x28, 0, 0x12, 0x34) } },
        ],
        enums: [{ id: 1, variants: [[0, "none"], [1, "minimum"], [2, "maximum"]] }],
        // A password without a network name makes no sense.
        valid: (e) => !(e.has(2) && !e.has(1)),
      },
      {
        id: 0x1002n,
        name: "logging",
        fields: [
          { id: 1, name: "level", kind: ValueKind.ENUM, enumId: 1, default: variant(2) },
          { id: 2, name: "persist", kind: ValueKind.BOOL, default: bool(true) },
          { id: 3, name: "offset", kind: ValueKind.I64, default: i64(-5) },
          { id: 4, name: "gain", kind: ValueKind.F32, default: { case: "f32Value", value: 1.5 } },
        ],
        enums: [{ id: 1, variants: [[0, "error"], [1, "warn"], [2, "info"], [3, "debug"]] }],
      },
    ],
    services: [
      {
        id: WIRELESS,
        name: "wireless",
        health: ServiceHealth.DEGRADED,
        revision: 4,
        fields: [
          { id: 1, name: "wifi_state", kind: ValueKind.ENUM, enumId: 1, value: variant(1) },
          { id: 2, name: "rssi", kind: ValueKind.I64, unit: Unit.DBM, value: i64(-71) },
          { id: 3, name: "ip", kind: ValueKind.STRING },
        ],
        enums: [{ id: 1, variants: [[0, "idle"], [1, "connecting"], [2, "connected"]] }],
        issues: [{ code: 300, name: "connection_timeout", severity: IssueSeverity.WARNING, ageMs: 42_000 }],
      },
      {
        id: SENSORS,
        name: "sensors",
        health: ServiceHealth.OK,
        fields: [
          { id: 1, name: "pm2_5", kind: ValueKind.F32, unit: Unit.MICROGRAMS_PER_CUBIC_METER, value: { case: "f32Value", value: 7.25 } },
          { id: 2, name: "temperature", kind: ValueKind.F32, unit: Unit.CELSIUS, value: { case: "f32Value", value: 21.5 } },
        ],
      },
      { id: SYSTEM, name: "system", health: ServiceHealth.OK, fields: [{ id: 1, name: "free_heap", kind: ValueKind.U64, unit: Unit.BYTES, value: u64(81234) }] },
      { id: LOGGING, name: "logging", health: ServiceHealth.UNKNOWN },
    ],
    actions: [
      {
        serviceId: WIRELESS,
        service: "wireless",
        id: 1,
        name: "wifi_scan",
        access: ActionAccess.READ,
        format: ResultFormat.RECORDS,
        results: [
          { id: 1, name: "ssid", kind: ValueKind.STRING },
          { id: 2, name: "rssi", kind: ValueKind.I64, unit: Unit.DBM },
          { id: 3, name: "secure", kind: ValueKind.BOOL },
        ],
        records: [
          { 1: text("ROHI-LAB"), 2: i64(-48), 3: bool(true) },
          { 1: text("guest"), 2: i64(-67), 3: bool(false) },
          { 1: text("office"), 2: i64(-80), 3: bool(true) },
        ],
      },
      { serviceId: WIRELESS, service: "wireless", id: 2, name: "wifi_reconnect", access: ActionAccess.MUTATE, format: ResultFormat.EMPTY },
      {
        serviceId: WIRELESS,
        service: "wireless",
        id: 3,
        name: "set_channel",
        access: ActionAccess.MUTATE,
        format: ResultFormat.INLINE,
        args: [
          { id: 1, name: "channel", kind: ValueKind.U64 },
          { id: 2, name: "band", kind: ValueKind.ENUM, enumId: 1 },
        ],
        results: [{ id: 1, name: "applied", kind: ValueKind.BOOL }],
        enums: [{ id: 1, variants: [[0, "2g4"], [1, "5g"]] }],
        records: [{ 1: bool(true) }],
      },
      { serviceId: SYSTEM, service: "system", id: 1, name: "reboot", access: ActionAccess.MUTATE, format: ResultFormat.EMPTY },
      { serviceId: SYSTEM, service: "system", id: 2, name: "factory_reset", access: ActionAccess.PROVISION, format: ResultFormat.EMPTY },
      {
        serviceId: IDENTITY,
        service: "identity",
        id: 1,
        name: "provision",
        access: ActionAccess.PROVISION,
        format: ResultFormat.EMPTY,
        secretArgs: true,
        args: [{ id: 1, name: "secret", kind: ValueKind.BYTES }],
      },
      {
        serviceId: LOGGING,
        service: "logging",
        id: 4,
        name: "tail",
        access: ActionAccess.READ,
        format: ResultFormat.FEED,
        args: [
          { id: 1, name: "session", kind: ValueKind.U64 },
          { id: 2, name: "after", kind: ValueKind.U64 },
        ],
        feed: sampleLog(),
      },
      {
        serviceId: LOGGING,
        service: "logging",
        id: 1,
        name: "download",
        access: ActionAccess.READ,
        format: ResultFormat.STREAM,
        files: [
          { id: 1, name: "rohi1.log", data: new TextEncoder().encode(`${sampleLog().join("\n")}\n`.repeat(6)) },
          { id: 2, name: "rohi2.log", data: new TextEncoder().encode("6 9000 - INFO system: Shutdown\n") },
        ],
      },
      { serviceId: LOGGING, service: "logging", id: 2, name: "clear", access: ActionAccess.MUTATE, format: ResultFormat.EMPTY },
    ],
  };
}
