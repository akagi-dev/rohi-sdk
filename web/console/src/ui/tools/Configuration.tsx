import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ConfigFieldDescriptor, ConfigSectionInfo, FieldDescriptor } from "../../gen/rohi/control/v2/control_pb";
import { useServices } from "../../app/services";
import { editText, enumTable, formatValue, type EnumTable, type MaybeScalar } from "../../core/control/values";
import type { ConfigView } from "../../core/session/session";
import "../../style/config.css";
import { Badge, Button, Empty, InlineConfirm, KeyValue, Panel, Stale, StatusLine, Table } from "../components";
import { clock } from "../format";
import { useResource } from "../shell/hooks";
import { href } from "../shell/router";
import { describeEdit, plan, type Edit } from "./config/draft";
import { sectionWork, type SectionWork } from "./config/work";
import { SecretWarning } from "./SecretWarning";
import { kindLabel, secretHint, ValueInput } from "./ValueInput";

/** The persistent configuration of the device, section by section, as its schema describes it. `path[0]` is a section name. */
export function Configuration({ path }: { path: readonly string[] }) {
  const { session } = useServices();
  const { value: sections, error } = useResource(session.sections);
  const live = session.live.value;
  const name = path[0];

  if (!sections) {
    if (error) return <ReadError what="the list of sections" error={error} disabled={!live} onRetry={() => void session.sections.refresh()} />;
    return live ? <StatusLine message="Reading the list of sections" /> : <Empty>Not connected. The configuration was not read yet.</Empty>;
  }
  if (sections.length === 0) return <Empty>This device has no configuration sections.</Empty>;

  const selected = sections.find((s) => s.name === name);
  return (
    <div class="split">
      <Panel title="Sections">
        <ul class="list config-list">
          {sections.map((s) => {
            const edits = sectionWork(session, s.id).draft.value.size;
            return (
              <li key={String(s.id)}>
                <a href={href("control", "config", s.name)} aria-current={s === selected ? "true" : undefined}>
                  <span>{s.name}</span>
                  {edits > 0 && <span>unsaved edits: {edits}</span>}
                </a>
              </li>
            );
          })}
        </ul>
      </Panel>
      {selected ? (
        <Section key={`${session.epoch.value}:${selected.id}`} info={selected} />
      ) : (
        <Panel label="Section">
          {!live && <p><Stale since={session.sections.state.value.at} /></p>}
          <Empty>{name === undefined ? "Choose a section to see its fields and change them." : `The section "${name}" is not on this device.`}</Empty>
        </Panel>
      )}
    </div>
  );
}

function ReadError({ what, error, disabled, onRetry }: { what: string; error: string; disabled: boolean; onRetry: () => void }) {
  return (
    <div class="toolbar">
      <span class="error" role="alert">Could not read {what}: {error}</span>
      <Button small disabled={disabled} onClick={onRetry}>Retry</Button>
    </div>
  );
}

function Section({ info }: { info: ConfigSectionInfo }) {
  const { session } = useServices();
  const work = sectionWork(session, info.id);
  const resource = session.config(info.id);
  const { value: view, at, loading, error } = useResource(resource);
  const live = session.live.value;
  const answered = session.lastAnswer.value;
  const unconfirmed = work.outcome.value?.unconfirmed;

  // A layout effect: the cleanup of a passive one waits for the next paint, and a quick return would show the secret.
  useLayoutEffect(() => () => work.leave(), [work]);
  // Nothing can be sent any more: a typed secret must not wait for another connection.
  useEffect(() => {
    if (!live) work.forgetSecrets();
  }, [live, work]);
  // After an unconfirmed change the read-back may fail too: it is tried again once the device answers anything.
  useEffect(() => {
    if (unconfirmed && error) void resource.refresh("background");
  }, [answered]);

  return (
    <Panel title={info.name}>
      {error && <ReadError what="the section" error={error} disabled={!live || loading} onRetry={() => void resource.refresh()} />}
      {view ? (
        <>
          <KeyValue
            items={[
              ["Schema version", view.schema.section?.version ?? info.version],
              ["Config version", view.values.version],
              [
                "Read at",
                <>
                  {at && clock(at)}
                  {loading && <span class="dim"> reading again</span>} {(!live || error) && <Stale since={at} />}
                </>,
              ],
            ]}
          />
          <SectionEditor name={info.name} view={view} work={work} live={live} check={() => session.resetConfig(info.id, true)} />
        </>
      ) : live ? (
        !error && <StatusLine message="Reading the section" />
      ) : (
        <Empty>Not connected. This section was not read yet.</Empty>
      )}
    </Panel>
  );
}

interface SectionEditorProps {
  name: string;
  view: ConfigView;
  work: SectionWork;
  live: boolean;
  /** Asks the device what a reset would need, without storing anything. */
  check: () => Promise<{ restartRequired: boolean }>;
}

function SectionEditor({ name, view, work, live, check }: SectionEditorProps) {
  const { fields } = view.schema;
  const { overridden } = view.values;
  const enums = enumTable(view.schema.enums);
  const draft = work.draft.value;
  const busy = work.busy.value;
  const outcome = work.outcome.value;
  const { errors, blocked } = plan(draft, fields);
  const [confirming, setConfirming] = useState(false);
  const result = useRef<HTMLDivElement>(null);
  const pressed = useRef<HTMLButtonElement | null>(null);

  // A button that was disabled, or a confirmation that closed, takes the focus with it: put it back.
  useEffect(() => {
    const button = pressed.current;
    if (busy || confirming || !button) return;
    pressed.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== button) return;
    (button.disabled ? result.current : button)?.focus();
  });

  const idle = live && !busy;
  const sendable = idle && draft.size > 0 && !blocked;
  const press = (run: () => unknown) => (event: { currentTarget: HTMLButtonElement }) => {
    pressed.current = event.currentTarget;
    setConfirming(false);
    void run();
  };

  return (
    <>
      <Table label={`Fields of ${name}`} columns={["Field", "Type", "Current value", "Change"]}>
        {fields.map((config) =>
          config.field ? (
            <FieldRow
              key={config.field.id}
              id={`config-${view.values.sectionId}-${config.field.id}`}
              config={config}
              field={config.field}
              enums={enums}
              view={view}
              edit={draft.get(config.field.id)}
              // While a patch runs its secret is already forgotten; that is no mistake of the user yet.
              error={busy && config.secret ? undefined : errors.get(config.field.id)}
              disabled={!idle}
              onEdit={(edit) => work.edit(config, edit)}
            />
          ) : null,
        )}
      </Table>
      {fields.some((f) => f.secret && f.field && draft.get(f.field.id)?.op === "set") && <SecretWarning what="This value" />}
      <div class="toolbar">
        <Button disabled={!sendable} onClick={press(() => work.validate(fields))}>Validate</Button>
        <Button disabled={!sendable} onClick={press(() => work.apply(fields))}>Apply</Button>
        <Button disabled={!idle || draft.size === 0} onClick={press(() => work.discard())}>Discard</Button>
        <Button
          danger
          disabled={!idle || confirming || overridden.length === 0}
          onClick={(event) => {
            pressed.current = event.currentTarget;
            setConfirming(true);
          }}
        >
          Reset section
        </Button>
      </div>
      {confirming && idle && (
        <ResetConfirm
          name={name}
          count={overridden.length}
          check={check}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void work.reset();
          }}
        />
      )}
      <div class="section" ref={result} tabIndex={-1}>
        {blocked && !busy && <p class="warn">{blocked}</p>}
        <StatusLine message={busy || (outcome && !outcome.error ? outcome.text : "")} cursor={busy !== ""} />
        {outcome?.error && <p class="error mono-wrap" role="alert">{outcome.text}</p>}
        {work.restart.value && (
          <p class="warn" role="status">
            The change takes effect after a restart. Open <a href={href("control", "actions")}>Control &gt; Actions</a> to restart the device.
          </p>
        )}
      </div>
    </>
  );
}

interface FieldRowProps {
  id: string;
  config: ConfigFieldDescriptor;
  field: FieldDescriptor;
  enums: EnumTable;
  view: ConfigView;
  edit?: Edit;
  error?: string;
  disabled: boolean;
  onEdit: (edit?: Edit) => void;
}

function FieldRow({ id, config, field, enums, view, edit, error, disabled, onEdit }: FieldRowProps) {
  const state = view.values.effective.find((e) => e.fieldId === field.id)?.state;
  const hidden = config.secret || state?.case === "redacted";
  const current: MaybeScalar = !state || state.case === "redacted" || config.secret ? { case: undefined } : state;
  const overridden = view.values.overridden.includes(field.id);

  const shown = hidden ? (state ? "set (hidden)" : "not set") : current.case === undefined ? "none" : formatValue(current, field, enums);
  const text = edit ? (edit.op === "set" ? edit.text : "") : hidden ? "" : editText(current, field, enums);
  const placeholder = edit?.op === "default" ? "firmware default" : config.secret && edit?.op !== "none" ? undefined : "none";
  const hint = config.secret ? secretHint(field, enums) : "";
  const describedBy = [error !== undefined && `${id}-error`, hint && `${id}-hint`].filter(Boolean).join(" ") || undefined;

  return (
    <tr>
      <th scope="row">
        {field.name}
        <div class="toolbar config-tags">
          {overridden ? <Badge tone="ok">overridden</Badge> : <Badge>default</Badge>}
          {config.optional && <Badge>optional</Badge>}
          {!config.writable && <Badge>read-only</Badge>}
          {config.secret && <Badge tone="warn">secret</Badge>}
        </div>
      </th>
      <td class="config-type">{kindLabel(field)}</td>
      <td class="config-value">
        {current.case === undefined ? <span class="dim">{shown}</span> : shown || <span class="dim">(empty)</span>}
      </td>
      <td class="config-change">
        {config.writable && (
          <>
            <ValueInput
              id={id}
              label={`New value of ${field.name}`}
              field={field}
              enums={enums}
              value={text}
              secret={config.secret}
              disabled={disabled}
              placeholder={placeholder}
              invalid={error !== undefined}
              describedBy={describedBy}
              onInput={(value) => onEdit({ op: "set", text: value })}
            />
            {hint && <small id={`${id}-hint`} class="dim">{hint}</small>}
            {(config.optional || overridden || edit) && (
              <div class="toolbar">
                {config.optional && (
                  <Button small disabled={disabled} pressed={edit?.op === "none"} aria-label={`Set ${field.name} to none`} onClick={() => onEdit({ op: "none" })}>
                    None
                  </Button>
                )}
                {(overridden || edit?.op === "default") && (
                  <Button
                    small
                    disabled={disabled}
                    pressed={edit?.op === "default"}
                    aria-label={`Return ${field.name} to the firmware default`}
                    onClick={() => onEdit({ op: "default" })}
                  >
                    Default
                  </Button>
                )}
                {edit && (
                  <Button
                    small
                    disabled={disabled}
                    aria-label={`Undo the edit of ${field.name}`}
                    onClick={() => {
                      // The button goes away with the edit.
                      document.getElementById(id)?.focus();
                      onEdit();
                    }}
                  >
                    Undo
                  </Button>
                )}
              </div>
            )}
            {error ? (
              <small id={`${id}-error`} class="error" role="alert">{error}</small>
            ) : (
              edit && <small class="hi mono-wrap" aria-live="polite">{describeEdit(edit, config, enums)}</small>
            )}
          </>
        )}
      </td>
    </tr>
  );
}

function ResetConfirm({ name, count, check, onConfirm, onCancel }: Pick<SectionEditorProps, "name" | "check"> & { count: number; onConfirm: () => void; onCancel: () => void }) {
  const [restart, setRestart] = useState("Checking whether a restart will be needed.");
  useEffect(() => {
    let shown = true;
    check().then(
      (answer) => shown && setRestart(answer.restartRequired ? "A restart will be needed." : "No restart will be needed."),
      () => shown && setRestart("The device did not say whether a restart will be needed."),
    );
    return () => {
      shown = false;
    };
  }, []);
  return (
    <InlineConfirm
      danger
      confirmLabel="Reset"
      message={
        <>
          Removes every override of {name}: the firmware defaults apply again. {count === 1 ? "1 field is" : `${count} fields are`} overridden now.{" "}
          <span aria-live="polite">{restart}</span>
        </>
      }
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
