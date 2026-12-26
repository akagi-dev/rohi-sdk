import { signal } from "@preact/signals";
import type { ConfigFieldDescriptor } from "../../../gen/rohi/control/v2/control_pb";
import { ControlError } from "../../../core/control/client";
import { OutcomeUnknownError, type DeviceSession } from "../../../core/session/session";
import { plan, withoutSecrets, type Draft, type Edit } from "./draft";

export interface Outcome {
  error: boolean;
  text: string;
  /** A change was sent and not confirmed: the section has to be read before anything else is believed. */
  unconfirmed?: boolean;
}

const EMPTY: Draft = new Map();

function failure(error: unknown): Outcome {
  if (error instanceof OutcomeUnknownError) return { error: true, text: error.message, unconfirmed: true };
  // Any other message may quote what was being sent.
  return { error: true, text: error instanceof ControlError ? error.message : "The request could not be sent" };
}

/**
 * The draft of one section and the request running for it. It outlives the view: leaving a section keeps every edit,
 * but the typed text of a secret is forgotten and has to be typed again.
 */
export class SectionWork {
  readonly draft = signal<Draft>(EMPTY);
  /** What is happening now; empty when idle. */
  readonly busy = signal("");
  readonly outcome = signal<Outcome | null>(null);
  readonly restart = signal(false);
  /** The secret fields that were edited, by id: no secret gets into the draft without being known here. */
  private readonly secrets = new Map<number, ConfigFieldDescriptor>();

  constructor(
    private readonly session: DeviceSession,
    private readonly id: bigint,
  ) {}

  /** Replaces the edit of a field; without `edit` the field is untouched again. */
  edit(config: ConfigFieldDescriptor, edit?: Edit): void {
    if (!config.field) return;
    const { id } = config.field;
    if (config.secret) this.secrets.set(id, config);
    const next = new Map(this.draft.peek());
    if (edit) next.set(id, edit);
    else next.delete(id);
    this.draft.value = next;
    this.outcome.value = null;
  }

  discard(): void {
    this.draft.value = EMPTY;
    this.outcome.value = { error: false, text: "The edits were discarded" };
  }

  /** Forgets the typed text of every secret; the edits stay and ask for it again. A running request has its own copy. */
  forgetSecrets(): void {
    if (this.secrets.size > 0) this.draft.value = withoutSecrets(this.draft.peek(), [...this.secrets.values()]);
  }

  /**
   * The section is no longer shown: typed secrets are forgotten at once, also while a request runs. The result of that
   * request waits for the next visit.
   */
  leave(): void {
    this.forgetSecrets();
    if (this.busy.peek()) return;
    this.outcome.value = null;
    this.restart.value = false;
  }

  /**
   * A dry run of the draft. It is the one request that sends a typed secret and keeps it, so that Apply can send the
   * same patch; only while the section stays on screen, see `leave`.
   */
  validate(fields: readonly ConfigFieldDescriptor[]): Promise<void> {
    const { mutations } = plan(this.draft.peek(), fields);
    return this.run("Validating", async () => {
      const answer = await this.session.patchConfig(this.id, mutations, true);
      return { error: false, text: `Valid: nothing was stored${answer.restartRequired ? ". Applying it will need a restart" : ""}` };
    });
  }

  apply(fields: readonly ConfigFieldDescriptor[]): Promise<void> {
    const { mutations } = plan(this.draft.peek(), fields);
    return this.run("Applying", async () => {
      const outcome = await this.change("Applied", () => {
        const sent = this.session.patchConfig(this.id, mutations, false);
        this.draft.value = withoutSecrets(this.draft.peek(), fields);
        return sent;
      });
      this.draft.value = EMPTY;
      return outcome;
    });
  }

  reset(): Promise<void> {
    return this.run("Resetting the section", () => this.change("Reset", () => this.session.resetConfig(this.id)));
  }

  /** Sends one change and waits until the device's own values are on screen. */
  private async change(done: string, send: () => Promise<{ restartRequired: boolean }>): Promise<Outcome> {
    const resource = this.session.config(this.id);
    // A read that started before the change must not pass for the read-back.
    if (resource.state.peek().loading) await resource.refresh();
    const before = resource.state.peek().at;
    if ((await send()).restartRequired) this.restart.value = true;
    this.busy.value = "Reading the section back";
    await resource.get().catch(() => undefined);
    // `get()` also returns the old reading when the link is gone.
    if (resource.state.peek().at !== before) return { error: false, text: `${done}: the values shown were read back from the device` };
    return { error: true, text: `${done}, but the section could not be read back: the values shown are older than the change` };
  }

  private async run(doing: string, work: () => Promise<Outcome>): Promise<void> {
    if (this.busy.peek()) return;
    this.outcome.value = null;
    this.busy.value = doing;
    try {
      this.outcome.value = await work();
    } catch (error) {
      this.outcome.value = failure(error);
    } finally {
      this.busy.value = "";
    }
  }
}

const works = new WeakMap<DeviceSession, { epoch: number; sections: Map<bigint, SectionWork> }>();

/** The work on a section, kept for the lifetime of the connection: the next one may be another device. */
export function sectionWork(session: DeviceSession, id: bigint): SectionWork {
  const epoch = session.epoch.value;
  let own = works.get(session);
  if (own?.epoch !== epoch) works.set(session, (own = { epoch, sections: new Map() }));
  let work = own.sections.get(id);
  if (!work) own.sections.set(id, (work = new SectionWork(session, id)));
  return work;
}
