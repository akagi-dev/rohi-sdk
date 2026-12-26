import type { ComponentChildren } from "preact";
import { useServices } from "../../app/services";
import type { DeviceSession } from "../../core/session/session";
import { Empty, Tabs } from "../components";
import { navigate } from "../shell/router";
import { Actions } from "./Actions";
import { Configuration } from "./Configuration";
import { Diagnostics } from "./Diagnostics";

/**
 * A kind of capability a device can describe about itself. Nothing here names a service, a section or an action:
 * each category asks the device what it has. A capability added to the protocol later is one more entry.
 */
export interface ToolCategory {
  id: string;
  title: string;
  /** How many items the device listed, when that is known. */
  count: (session: DeviceSession) => number | undefined;
  render: (path: readonly string[]) => ComponentChildren;
}

export const CATEGORIES: readonly ToolCategory[] = [
  {
    id: "config",
    title: "Configuration",
    count: (session) => session.sections.state.value.value?.length,
    render: (path) => <Configuration path={path} />,
  },
  {
    id: "actions",
    title: "Actions",
    count: (session) => session.actions.state.value.value?.length,
    render: (path) => <Actions path={path} />,
  },
  {
    id: "diagnostics",
    title: "Diagnostics",
    count: (session) => session.summary.state.value.value?.services.length,
    render: (path) => <Diagnostics path={path} />,
  },
];

/** Everything the connected device lets a client do, grouped by kind. `path` is the route after `tools`. */
export function Tools({ path }: { path: readonly string[] }) {
  const { session } = useServices();
  const category = CATEGORIES.find((c) => c.id === path[0]) ?? CATEGORIES[0]!;

  if (!session.identity.value) {
    return <Empty>No device yet. Connect one over Bluetooth to see its configuration, actions and diagnostics.</Empty>;
  }
  return (
    <>
      <Tabs
        label="Control"
        active={category.id}
        onSelect={(id) => navigate("control", id)}
        tabs={CATEGORIES.map((c) => {
          const count = c.count(session);
          return { id: c.id, label: c.title, badge: count === undefined ? undefined : String(count) };
        })}
      />
      <div id={`panel-${category.id}`} class="section" role="tabpanel" aria-labelledby={`tab-${category.id}`}>
        {category.render(path.slice(1))}
      </div>
    </>
  );
}
