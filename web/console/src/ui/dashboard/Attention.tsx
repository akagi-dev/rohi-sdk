import { useServices } from "../../app/services";
import { DeviceHealth, ServiceHealth, type GetServicesStatusResponse, type ServiceStatusSummary } from "../../gen/rohi/control/v2/control_pb";
import { Badge, Empty, Table } from "../components";
import { deviceHealth, duration, issueSeverity, serviceHealth } from "../format";
import { useResource } from "../shell/hooks";
import { href } from "../shell/router";
import { issueName } from "../tools/diagnostics/issues";

/** The services that report a problem. `unknown` is not one. */
export const troubled = (summary: GetServicesStatusResponse | undefined): ServiceStatusSummary[] =>
  (summary?.services ?? []).filter((s) => s.health === ServiceHealth.DEGRADED || s.health === ServiceHealth.ERROR);

/** The rows of one service: its active issues, or why there are none to show. */
function ServiceIssues({ service, at }: { service: ServiceStatusSummary; at?: Date }) {
  const { session } = useServices();
  const { value: view, at: readAt, error } = useResource(session.service(service.serviceId));
  const live = session.live.value;
  const link = <a href={href("control", "diagnostics", service.name)}>{service.name}</a>;
  const [health, tone] = serviceHealth(service.health);

  // The issues do not change while the revision stays, so an issue is older by the time since its detail was read.
  const since = view && at && readAt && view.status.revision === service.revision ? Math.max(0, at.getTime() - readAt.getTime()) : 0;

  let note = "";
  if (error !== undefined) note = `Could not read the issues: ${error}`;
  else if (!view) note = live ? "Reading the issues…" : "The issues were not read before the device disconnected.";
  else if (view.status.issues.length === 0) note = "The service names no active issue.";

  return (
    <>
      {note && (
        <tr>
          <td><Badge tone={tone}>{health}</Badge></td>
          <th scope="row">{link}</th>
          <td colSpan={2} class={error === undefined ? "dim" : "error"}>{note}</td>
        </tr>
      )}
      {view?.status.issues.map((issue) => {
        const [label, severity] = issueSeverity(issue.severity);
        return (
          <tr key={issue.code}>
            <td><Badge tone={severity}>{label}</Badge></td>
            <th scope="row">{link}</th>
            <td class="mono-wrap">{issueName(view.schema, issue.code)}</td>
            <td>{duration(issue.ageMs + since)}</td>
          </tr>
        );
      })}
    </>
  );
}

/** The active issues of the services that report a problem. */
export function Attention({ summary, at }: { summary: GetServicesStatusResponse; at?: Date }) {
  const { session } = useServices();
  const services = troubled(summary);
  if (services.length > 0) {
    return (
      <Table label="Needs attention" columns={["Severity", "Service", "Issue", "Age"]}>
        {services.map((service) => (
          <ServiceIssues key={service.serviceId} service={service} at={at} />
        ))}
      </Table>
    );
  }
  if (summary.health === DeviceHealth.DEGRADED || summary.health === DeviceHealth.ERROR) {
    return <p class="warn">The device reports its health as {deviceHealth(summary.health)[0]}, but no service reports a problem.</p>;
  }
  return <Empty>{session.live.value ? "Nothing needs attention." : "Nothing needed attention at the last reading."}</Empty>;
}
