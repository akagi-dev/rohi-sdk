import { useEffect, useState } from "preact/hooks";
import { useServices } from "../../../app/services";
import type { Priority } from "../../../core/control/client";
import { enumTable, formatValue } from "../../../core/control/values";
import type { ServiceView } from "../../../core/session/session";
import type { ServiceStatusSummary } from "../../../gen/rohi/control/v2/control_pb";
import { Badge, Button, Empty, KeyValue, Panel, Table } from "../../components";
import { duration, issueSeverity, serviceHealth } from "../../format";
import { useResource } from "../../shell/hooks";
import { kindLabel } from "../ValueInput";
import { issueName } from "./issues";
import { Reading } from "./Reading";

const AUTO_REFRESH_MS = 5000;

function Fields({ schema, status }: ServiceView) {
  if (schema.fields.length === 0) return <Empty>This service has no status fields.</Empty>;
  const enums = enumTable(schema.enums);
  const values = new Map(status.fields.map((field) => [field.fieldId, field.value]));
  return (
    <Table label="Status fields" columns={["Field", "Value", "Type"]}>
      {schema.fields.map((field) => {
        const value = values.get(field.id);
        return (
          <tr key={field.id}>
            <th scope="row">{field.name}</th>
            <td class="mono-wrap">
              {value?.case === undefined ? (
                <span class="dim" title="No current value">—</span>
              ) : (
                formatValue(value, field, enums) || <span class="dim">(empty)</span>
              )}
            </td>
            <td class="dim">{kindLabel(field)}</td>
          </tr>
        );
      })}
    </Table>
  );
}

function Issues({ schema, status }: ServiceView) {
  if (status.issues.length === 0) return <Empty>No active issues.</Empty>;
  return (
    <Table label="Active issues" columns={["Severity", "Issue", "Code", "Age"]}>
      {status.issues.map((issue) => {
        const [label, tone] = issueSeverity(issue.severity);
        return (
          <tr key={issue.code}>
            <td><Badge tone={tone}>{label}</Badge></td>
            <th scope="row">{issueName(schema, issue.code)}</th>
            <td>{issue.code}</td>
            <td>{duration(issue.ageMs)}</td>
          </tr>
        );
      })}
    </Table>
  );
}

/** Everything one service reports, drawn from its schema. Give it the service id as `key`. */
export function ServiceDetail({ service }: { service: ServiceStatusSummary }) {
  const { session } = useServices();
  const resource = session.service(service.serviceId);
  const state = useResource(resource);
  const live = session.live.value;
  const [auto, setAuto] = useState(false);
  const view = state.value;

  // The summary too: it carries the health, here and in the list.
  const refresh = async (priority: Priority) => {
    await session.summary.refresh(priority);
    await resource.refresh(priority);
  };

  // Status values change without anything invalidating them: a reading kept from an earlier visit is taken again.
  useEffect(() => {
    if (resource.state.peek().value) void refresh("user");
  }, [resource]);
  useEffect(() => (auto ? session.poll(AUTO_REFRESH_MS, () => refresh("background")) : undefined), [auto, resource]);

  const health = view && serviceHealth(view.summary.health);
  return (
    <Panel title={service.name}>
      <Reading state={state} live={live} refresh={() => refresh("user")}>
        <Button small pressed={auto} disabled={!live} onClick={() => setAuto(!auto)}>
          Auto-refresh
        </Button>
      </Reading>
      {view && health && (
        <>
          <KeyValue
            items={[
              ["Health", <Badge tone={health[1]}>{health[0]}</Badge>],
              ["Status revision", view.status.revision],
              ["Schema version", view.schema.version],
            ]}
          />
          <h3>Active issues</h3>
          <Issues {...view} />
          <h3>Status fields</h3>
          <Fields {...view} />
        </>
      )}
    </Panel>
  );
}
