import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import "../../style/actions.css";
import { useServices } from "../../app/services";
import { ActionAccess, type ActionArg, type ActionInfo, type GetActionSchemaResponse } from "../../gen/rohi/control/v2/control_pb";
import { enumTable } from "../../core/control/values";
import { Badge, Button, Empty, Field, InlineConfirm, KeyValue, Notice, Panel, Stale, StatusLine } from "../components";
import { useResource } from "../shell/hooks";
import { href } from "../shell/router";
import { accessText, actionName, buildArgs, confirmationText, formatText, groupActions, selectionHint, selectionOf } from "./actions/form";
import { Result } from "./actions/results";
import { runAction, summary, type Outcome } from "./actions/run";
import { SecretWarning } from "./SecretWarning";
import { ValueInput, kindLabel, secretHint } from "./ValueInput";

/** Every action the device declares, and the selected one with its form. No action is known by name. */
export function Actions({ path }: { path: readonly string[] }) {
  const { session } = useServices();
  const list = useResource(session.actions);
  const live = session.live.value;
  const actions = list.value;
  const failed = list.error !== undefined && !list.loading && (
    <div class="section" role="alert">
      <Notice tone="err" title="The actions could not be read">{list.error}</Notice>
      <Button disabled={!live} onClick={() => void session.actions.refresh()}>Retry</Button>
    </div>
  );

  if (!actions) {
    if (failed) return failed;
    const ended = session.state.value === "disconnected" || session.state.value === "error";
    return <Empty>{ended ? "Not connected. The actions of this device were not read." : "Reading the actions…"}</Empty>;
  }
  if (actions.length === 0) return <Empty>This device has no actions.</Empty>;

  const [service, name] = path;
  const selected = actions.find((a) => a.service === service && a.name === name);
  return (
    <>
      {failed}
      <div class="split">
        <ActionList actions={actions} selected={selected} stale={!live} at={list.at} />
        {selected ? (
          // Another action or another connection starts from nothing: no typed value and no result survives. The names
          // are part of it for a device that gives two actions the same ids.
          <Detail key={[session.epoch.value, selected.serviceId, selected.id, selected.service, selected.name].join(":")} info={selected} />
        ) : (
          <Empty>{unselected(actions, service, name)}</Empty>
        )}
      </div>
    </>
  );
}

function unselected(actions: readonly ActionInfo[], service: string | undefined, name: string | undefined): string {
  if (service === undefined) return "Choose an action.";
  if (name !== undefined) return `${service}.${name} is not on this device.`;
  return actions.some((a) => a.service === service) ? `Choose an action of ${service}.` : `${service} is not on this device, or it has no actions.`;
}

function ActionList({ actions, selected, stale, at }: { actions: readonly ActionInfo[]; selected?: ActionInfo; stale: boolean; at?: Date }) {
  const [query, setQuery] = useState("");
  const groups = groupActions(actions, query);
  return (
    <nav class="section" aria-label="Actions">
      {stale && <div><Stale since={at} /></div>}
      <Field label="Search">
        <input type="search" autocomplete="off" spellcheck={false} value={query} onInput={(event) => setQuery(event.currentTarget.value)} />
      </Field>
      <div class="action-list section">
        {groups.map((group) => (
          <section key={group.service} aria-label={group.service}>
            <h3>{group.service}</h3>
            <ul class="list">
              {group.actions.map((info) => {
                const access = accessText(info.access);
                return (
                  <li key={info.id}>
                    <a href={href("control", "actions", info.service, info.name)} aria-current={info === selected ? "true" : undefined}>
                      <span class="mono-wrap">{info.name}</span>
                      <span title={access.phrase}><Badge tone={access.tone}>{access.word}</Badge></span>
                    </a>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        {groups.length === 0 && <Empty>No action matches.</Empty>}
      </div>
    </nav>
  );
}

function Detail({ info }: { info: ActionInfo }) {
  const { session } = useServices();
  const [schema, setSchema] = useState<GetActionSchemaResponse>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const access = accessText(info.access);

  useEffect(() => {
    let shown = true;
    setError("");
    session.actionSchema(info.serviceId, info.id).then(
      (value) => shown && setSchema(value),
      (cause: unknown) => shown && setError(cause instanceof Error ? cause.message : String(cause)),
    );
    return () => {
      shown = false;
    };
  }, [attempt]);

  return (
    <Panel title={actionName(info)}>
      <KeyValue
        items={[
          ["Access", <><Badge tone={access.tone}>{access.word}</Badge> {access.phrase}</>],
          ["Result", formatText(info.resultFormat)],
        ]}
      />
      {schema && <Runner info={info} schema={schema} />}
      {!schema && !error && <Empty>Reading the arguments…</Empty>}
      {!schema && error && (
        <div class="section" role="alert">
          <Notice tone="err" title="The arguments could not be read">{error}</Notice>
          <Button disabled={!session.live.value} onClick={() => setAttempt(attempt + 1)}>Retry</Button>
        </div>
      )}
    </Panel>
  );
}

function Runner({ info, schema }: { info: ActionInfo; schema: GetActionSchemaResponse }) {
  const { session } = useServices();
  const [texts, setTexts] = useState<ReadonlyMap<number, string>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<number, string>>(new Map());
  /** The arguments waiting for the confirmation: what it shows is what is sent. */
  const [asking, setAsking] = useState<ActionArg[] | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<{ outcome: Outcome; at: Date } | null>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  /** Aborted when this view is left: its requests stop and nothing is shown any more. */
  const [left] = useState(() => new AbortController());
  const sending = useRef(false);
  const last = useRef<Outcome | null>(null);

  const live = session.live.value;
  const busy = session.state.value === "busy";
  const enums = enumTable(schema.enums);
  const locked = running || asking !== null;
  const disabled = locked || !live || busy;

  const releaseLast = async () => {
    const outcome = last.current;
    last.current = null;
    if (outcome?.kind === "stream") await outcome.stream.release();
  };

  // A layout effect: the cleanup of a passive one waits for the next paint, and pages would be read until then.
  useLayoutEffect(
    () => () => {
      left.abort();
      void releaseLast();
    },
    [],
  );
  // A question about a device that is gone has no answer, and a secret typed for it is not kept for the next one.
  useEffect(() => {
    if (live) return;
    setAsking(null);
    if (info.secretArgs) setTexts(new Map());
  }, [live]);
  // Disabling Run and closing the confirmation drop the focus: back to Run once it is enabled, unless the user went elsewhere.
  useEffect(() => {
    if (!refocus.current || disabled) return;
    refocus.current = false;
    if (document.activeElement === null || document.activeElement === document.body) runButton.current?.focus();
  });

  const send = async (args: ActionArg[]) => {
    if (sending.current) return;
    sending.current = true;
    refocus.current = true;
    setAsking(null);
    setRunning(true);
    setResult(null);
    if (info.secretArgs) setTexts(new Map());
    await releaseLast();
    const outcome = await runAction(session, info, args, () => !left.signal.aborted, left.signal);
    last.current = outcome;
    sending.current = false;
    if (left.signal.aborted) return releaseLast();
    setResult({ outcome, at: new Date() });
    setRunning(false);
  };

  const submit = (event: Event) => {
    event.preventDefault();
    if (disabled) return;
    const built = buildArgs(schema, texts, info.secretArgs);
    setErrors(built.errors);
    if (built.errors.size > 0) return;
    if (info.access === ActionAccess.READ) void send(built.args);
    else setAsking(built.args);
  };

  const edit = (id: number, text: string) => {
    setTexts(new Map(texts).set(id, text));
    const rest = new Map(errors);
    rest.delete(id);
    setErrors(rest);
  };

  return (
    <>
      <form class="section" autocomplete="off" noValidate onSubmit={submit}>
        {info.secretArgs && <SecretWarning what="The arguments of this action" />}
        {schema.args.length === 0 && <Empty>No arguments.</Empty>}
        {schema.args.length > 0 && (
          <div class="row">
            {schema.args.map((field) => {
              const selection = selectionOf(field, schema);
              const more = selection ? selectionHint(selection, session.actions.state.value.value ?? []) : info.secretArgs ? secretHint(field, enums) : "";
              const hint = kindLabel(field) + (more && `. ${more}`);
              return (
                <Field key={field.id} label={field.name} hint={hint} error={errors.get(field.id)}>
                  <ValueInput
                    field={field}
                    enums={enums}
                    value={texts.get(field.id) ?? ""}
                    onInput={(text) => edit(field.id, text)}
                    secret={info.secretArgs}
                    disabled={locked}
                    invalid={errors.has(field.id)}
                  />
                </Field>
              );
            })}
          </div>
        )}
        <div class="toolbar">
          <Button ref={runButton} type="submit" disabled={disabled}>Run</Button>
          {!live && <span class="dim">Not connected.</span>}
          {busy && !running && <span class="dim">The device is busy.</span>}
        </div>
      </form>
      {asking && live && (
        <InlineConfirm
          message={confirmationText(info, schema, asking)}
          confirmLabel={`Run ${info.name}`}
          danger={info.access !== ActionAccess.MUTATE}
          onConfirm={() => void send(asking)}
          onCancel={() => {
            refocus.current = true;
            setAsking(null);
          }}
        />
      )}
      <div class="section">
        {result && (
          <h3>
            Result {!live && result.outcome.kind !== "failure" && <Stale since={result.at} />}
          </h3>
        )}
        <StatusLine message={running ? "Running…" : result ? summary(result.outcome) : ""} cursor={running} />
        {result && <Result outcome={result.outcome} schema={schema} live={live} />}
      </div>
    </>
  );
}
