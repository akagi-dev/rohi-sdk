import type { ServiceStatusSummary } from "../../../gen/rohi/control/v2/control_pb";
import { Badge } from "../../components";
import { serviceHealth } from "../../format";
import { href } from "../../shell/router";

/** Services as the device listed them, each a link to its detail in Diagnostics. */
export function ServiceList({ services, selected }: { services: readonly ServiceStatusSummary[]; selected?: string }) {
  return (
    <ul class="list" aria-label="Services">
      {services.map((service) => {
        const [label, tone] = serviceHealth(service.health);
        return (
          <li key={service.serviceId}>
            <a href={href("control", "diagnostics", service.name)} aria-current={service.name === selected ? "true" : undefined}>
              <span>{service.name}</span>
              <Badge tone={tone}>{label}</Badge>
            </a>
          </li>
        );
      })}
    </ul>
  );
}
