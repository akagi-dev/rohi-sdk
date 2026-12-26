import { useEffect } from "preact/hooks";
import { useServices } from "../../app/services";
import type { Priority } from "../../core/control/client";
import type { ResourceState } from "../../core/session/resource";
import type { DeviceSession, Identity } from "../../core/session/session";
import "../../style/status.css";
import { Badge, Empty, KeyValue, Notice, Panel } from "../components";
import { deviceHealth, duration } from "../format";
import { useResource } from "../shell/hooks";
import { href } from "../shell/router";
import { Reading } from "../tools/diagnostics/Reading";
import { ServiceList } from "../tools/diagnostics/ServiceList";
import { Attention, troubled } from "./Attention";
import { Connect } from "./Connect";

const POLL_MS = 5000;

/** The compact status, then the details it shows to be out of date; a user's refresh reads all of them again. */
async function refresh(session: DeviceSession, priority: Priority): Promise<void> {
  await session.summary.refresh(priority);
  for (const service of troubled(session.summary.state.peek().value)) {
    const resource = session.service(service.serviceId);
    const { value, error } = resource.state.peek();
    if (priority === "user" || error !== undefined || value?.status.revision !== service.revision) await resource.refresh(priority);
  }
  if (priority !== "user") return;
  if (session.sections.state.peek().error !== undefined) await session.sections.refresh();
  if (session.actions.state.peek().error !== undefined) await session.actions.refresh();
}

/** A category of Control with what the device listed; without a link when it listed nothing. */
function ToolLink({ id, title, noun, list }: { id: string; title: string; noun: string; list: ResourceState<readonly unknown[]> }) {
  const count = list.value?.length;
  if (count === 0) return <li class="dim list-none">{title}: none on this device</li>;
  return (
    <li>
      <a href={href("control", id)}>
        <span>{title}</span>
        {count !== undefined && <Badge>{count} {count === 1 ? noun : `${noun}s`}</Badge>}
      </a>
      {list.error !== undefined && <p class="error list-none">Could not list them: {list.error}</p>}
    </li>
  );
}

function Device({ identity }: { identity: Identity }) {
  const { session } = useServices();
  const summary = useResource(session.summary);
  const sections = useResource(session.sections);
  const actions = useResource(session.actions);
  const live = session.live.value;
  const state = session.state.value;
  const { transport, secure } = session.connector;
  const status = summary.value;
  const health = status && deviceHealth(status.health);

  useEffect(() => {
    void refresh(session, "background");
    return session.poll(POLL_MS, () => refresh(session, "background"));
  }, [session]);

  return (
    <>
      <Reading state={summary} live={live} refresh={() => refresh(session, "user")} />
      {!live && <Notice tone="warn">The device is not connected. This is what it last reported, not its current state.</Notice>}
      <div class="overview">
        <Panel title="Device">
          <KeyValue
            items={[
              ["Health", health ? <Badge tone={health[1]}>{health[0]}</Badge> : "—"],
              ["Session", <Badge tone={live ? (state === "busy" ? "warn" : "ok") : state === "error" ? "err" : "dim"}>{state}</Badge>],
              ["Uptime", status ? duration(status.uptimeMs) : "—"],
              ["Name", identity.name || "—"],
              ["Firmware", identity.firmware || "—"],
              ["Board", identity.board || "—"],
              ["Build", identity.build || "—"],
              ["Transport", <Badge tone={secure ? "ok" : "warn"}>{secure ? `Secured ${transport}` : `Unsecured ${transport}`}</Badge>],
            ]}
          />
        </Panel>
        <Panel title="Needs attention">{status ? <Attention summary={status} at={summary.at} /> : <Empty>Not known yet.</Empty>}</Panel>
        <Panel title="Services">
          {!status && <Empty>Not known yet.</Empty>}
          {status && (status.services.length > 0 ? <ServiceList services={status.services} /> : <Empty>The device reports no services.</Empty>)}
        </Panel>
        <Panel title="Quick actions">
          <ul class="list">
            <ToolLink id="config" title="Configuration" noun="section" list={sections} />
            <ToolLink id="actions" title="Actions" noun="action" list={actions} />
            <ToolLink id="diagnostics" title="Diagnostics" noun="service" list={{ value: status?.services, loading: summary.loading }} />
            <li>
              <a href={href("firmware")}>Firmware</a>
            </li>
          </ul>
        </Panel>
      </div>
    </>
  );
}

/** Whether the device is healthy and what needs attention, as the device reports it; before any device, how to connect one. */
export function Dashboard() {
  const { session } = useServices();
  const identity = session.identity.value;
  return identity ? <Device identity={identity} /> : <Connect />;
}
