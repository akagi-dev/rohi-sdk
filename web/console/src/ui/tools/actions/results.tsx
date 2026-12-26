import { useEffect, useRef } from "preact/hooks";
import type { FeedPage, FieldValue, GetActionSchemaResponse } from "../../../gen/rohi/control/v2/control_pb";
import { enumTable } from "../../../core/control/values";
import { Button, KeyValue, Notice, Progress, StatusLine, Table } from "../../components";
import { download } from "../../download";
import { fieldText } from "./form";
import type { Outcome } from "./run";
import type { OpenStream, StreamPhase } from "./stream";

function Inline({ schema, fields }: { schema: GetActionSchemaResponse; fields: readonly FieldValue[] }) {
  const enums = enumTable(schema.enums);
  return <KeyValue items={schema.results.map((field) => [field.name, fieldText(fields, field, enums)] as const)} />;
}

function Records({ schema, records }: { schema: GetActionSchemaResponse; records: readonly FieldValue[][] }) {
  if (records.length === 0) return null;
  const enums = enumTable(schema.enums);
  return (
    <Table columns={schema.results.map((field) => field.name)} label="Records">
      {records.map((record, index) => (
        <tr key={index}>
          {schema.results.map((field) => (
            <td key={field.id}>{fieldText(record, field, enums)}</td>
          ))}
        </tr>
      ))}
    </Table>
  );
}

function Feed({ page }: { page: FeedPage }) {
  const holds = page.newestSequence > 0n;
  return (
    <>
      {page.reset && <Notice tone="warn">The source started over: earlier entries belong to another session.</Notice>}
      {page.gap > 0n && (
        <Notice tone="warn">
          {String(page.gap)} {page.gap === 1n ? "entry was" : "entries were"} lost before they could be read.
        </Notice>
      )}
      {page.data.length > 0 && (
        <pre class="action-feed mono-wrap" tabIndex={0} role="region" aria-label="Entries">
          {new TextDecoder().decode(page.data)}
        </pre>
      )}
      <KeyValue
        items={[
          ["Session", String(page.session)],
          ["Cursor", String(page.cursor)],
          ["Oldest entry", holds ? String(page.oldestSequence) : "none held"],
          ["Newest entry", holds ? String(page.newestSequence) : "none held"],
        ]}
      />
      <small class="dim">One page per run. To read on, run it again with this session and cursor.</small>
    </>
  );
}

function streamStatus(phase: StreamPhase, stream: OpenStream, live: boolean): string {
  const { files } = stream.info;
  switch (phase.name) {
    case "open":
      return live ? "The device holds the files for a while. Download or release them." : "The connection ended, which released the stream.";
    case "downloading": {
      const file = phase.progress?.file ?? files[0];
      return file ? `Downloading ${file.name} (${files.indexOf(file) + 1} of ${files.length})` : "Downloading";
    }
    case "releasing":
      return "Releasing the stream";
    case "released":
      return "The stream was released without a download.";
    case "saved":
      return `The files were read and the stream was released.${files.length > 1 ? " If the browser saved only some of them, save the others from the list." : ""}`;
    case "stopped":
      return "Stopped. Nothing was saved and the stream was released.";
    case "failed":
      return "";
  }
}

function Stream({ stream, live }: { stream: OpenStream; live: boolean }) {
  const phase = stream.phase.value;
  const open = phase.name === "open";
  const read = phase.name === "saved" ? phase.files : undefined;
  const progress = phase.name === "downloading" ? phase.progress : undefined;
  const release = () => void stream.release();
  const box = useRef<HTMLDivElement>(null);
  // The pressed button is replaced or disabled: keep the keyboard here.
  useEffect(() => {
    if (open || document.activeElement !== document.body) return;
    (box.current?.querySelector<HTMLElement>("button:not(:disabled)") ?? box.current)?.focus();
  }, [phase.name]);
  return (
    <div ref={box} class="section" tabIndex={-1}>
      <Table columns={read ? ["File", "Size", "Save"] : ["File", "Size"]} label="Files">
        {stream.info.files.map((file, index) => (
          <tr key={file.id}>
            <td>{file.name}</td>
            <td>{String(file.sizeBytes)} B</td>
            {read?.[index] && (
              <td>
                <Button small aria-label={`Save ${file.name}`} onClick={() => download(file.name, read[index]!.data)}>
                  Save
                </Button>
              </td>
            )}
          </tr>
        ))}
      </Table>
      {phase.name === "downloading" && <Progress percent={progress ? (progress.done / progress.total) * 100 : 0} label="Download" />}
      <StatusLine message={streamStatus(phase, stream, live)} cursor={phase.name === "downloading"} />
      {phase.name === "failed" && (
        <div role="alert">
          <Notice tone="err" title="Download failed">
            {phase.message}. Nothing was saved. Run the action again for a new download.
          </Notice>
        </div>
      )}
      <div class="toolbar">
        {phase.name === "downloading" ? (
          <Button onClick={release}>Stop</Button>
        ) : (
          <>
            <Button disabled={!open || !live || stream.info.files.length === 0} onClick={() => void stream.download(download)}>
              Download
            </Button>
            <Button disabled={!open || !live} onClick={release}>
              Release
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/** The body of a result, one renderer per format. `Empty` has none: the summary line says it all. */
export function Result({ outcome, schema, live }: { outcome: Outcome; schema: GetActionSchemaResponse; live: boolean }) {
  switch (outcome.kind) {
    case "empty":
      return null;
    case "inline":
      return <Inline schema={schema} fields={outcome.fields} />;
    case "records":
      return <Records schema={schema} records={outcome.records} />;
    case "feed":
      return <Feed page={outcome.page} />;
    case "stream":
      return <Stream stream={outcome.stream} live={live} />;
    case "failure":
      return (
        <div role="alert">
          <Notice tone="err" title={outcome.title}>
            {outcome.message}
          </Notice>
        </div>
      );
  }
}
