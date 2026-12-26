import { useEffect, useState } from "preact/hooks";
import { useServices } from "../../app/services";
import "../../style/status.css";
import { Empty, Field, Panel } from "../components";
import { clock, serviceHealth } from "../format";
import { useResource } from "../shell/hooks";
import { Reading } from "./diagnostics/Reading";
import { ServiceDetail } from "./diagnostics/ServiceDetail";
import { ServiceList } from "./diagnostics/ServiceList";

/** A shorter list is read at a glance. */
const FILTER_FROM = 7;
const HEALTHS = ["ok", "degraded", "error", "unknown"];

/** The status of every service the device lists, and the detail of the one in the route (`path[0]` is its name). */
export function Diagnostics({ path }: { path: readonly string[] }) {
  const { session } = useServices();
  const summary = useResource(session.summary);
  const live = session.live.value;
  const [name, setName] = useState("");
  const [health, setHealth] = useState("");
  // Health changes without anything invalidating it: the list of an earlier visit is taken again.
  useEffect(() => void session.summary.refresh(), [session]);

  const services = summary.value?.services ?? [];
  const selected = path[0];
  const service = services.find((s) => s.name === selected);
  const reading = <Reading state={summary} live={live} refresh={() => session.summary.refresh()} />;

  if (services.length === 0) {
    return (
      <Panel title="Services">
        {reading}
        {summary.value && <Empty>The device reports no services.</Empty>}
        {summary.value && selected && <p class="warn">{selected} is not on this device.</p>}
      </Panel>
    );
  }

  const filtering = services.length >= FILTER_FROM;
  const shown = filtering
    ? services.filter((s) => s.name.toLowerCase().includes(name.trim().toLowerCase()) && (!health || serviceHealth(s.health)[0] === health))
    : services;

  return (
    <div class="split">
      <div class="section">
        <h2>Services</h2>
        {filtering && (
          <>
            <Field label="Name">
              <input type="search" autocomplete="off" spellcheck={false} value={name} onInput={(event) => setName(event.currentTarget.value)} />
            </Field>
            <Field label="Health">
              <select value={health} onChange={(event) => setHealth(event.currentTarget.value)}>
                <option value="">any</option>
                {HEALTHS.map((label) => (
                  <option key={label} value={label}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
          </>
        )}
        {shown.length > 0 ? <ServiceList services={shown} selected={selected} /> : <Empty>No service matches the filter.</Empty>}
        {/* The detail shows the time of its own reading; this is the one of the list. */}
        {service && summary.at && <small class="dim">List read at {clock(summary.at)}</small>}
      </div>
      {service ? (
        <ServiceDetail key={service.serviceId} service={service} />
      ) : (
        <Panel label="Service detail">
          {reading}
          {selected && <p class="warn">{selected} is not on this device.</p>}
          <Empty>Select a service to see its status fields and active issues.</Empty>
        </Panel>
      )}
    </div>
  );
}
