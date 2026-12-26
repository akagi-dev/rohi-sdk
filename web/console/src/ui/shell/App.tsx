import { ServicesProvider, type Services } from "../../app/services";
import { Dashboard } from "../dashboard/Dashboard";
import { Logs } from "../dock/Logs";
import { SerialMonitor } from "../dock/SerialMonitor";
import { Terminal } from "../dock/Terminal";
import { Firmware } from "../firmware/Firmware";
import { Tools } from "../tools/Tools";
import { ConnectionBar } from "./ConnectionBar";
import { Dock, type DockTab } from "./Dock";
import { AREAS, areaOf, href, route, type Area } from "./router";
import { TitleBar } from "./TitleBar";

const TITLES: Record<Area, string> = { dashboard: "Dashboard", control: "Control", firmware: "Firmware" };

function MenuBar({ area }: { area: Area }) {
  return (
    <nav class="menubar" aria-label="Workspace">
      {AREAS.map((item) => (
        <a key={item} href={href(item)} aria-current={item === area ? "page" : undefined}>
          {TITLES[item]}
        </a>
      ))}
    </nav>
  );
}

/** The workspace: one device session, three areas, and the dock under all of them. */
export function App({ services, dock }: { services: Services; /** Dock tab to open at start. */ dock?: string }) {
  const segments = route.value;
  const area = areaOf(segments);
  const rest = segments.slice(1);
  const serial = services.serial.state.value;
  const tabs: DockTab[] = [
    { id: "terminal", label: "Terminal", render: () => <Terminal /> },
    { id: "logs", label: "Logs", status: services.logs.following.value ? "following" : undefined, render: () => <Logs /> },
    { id: "serial", label: "Serial", status: serial === "closed" ? undefined : serial, render: () => <SerialMonitor /> },
  ];

  return (
    <ServicesProvider value={services}>
      <TitleBar
        title="ROHI CONSOLE"
        links={[
          ["Home", "/"],
          ["About", "/docs/use/console.html"],
          ["Docs", "/docs/"],
        ]}
      />
      <ConnectionBar />
      <MenuBar area={area} />
      <div class="scroll">
        <main class="workspace">
          <h1>{TITLES[area]}</h1>
          {area === "dashboard" && <Dashboard />}
          {area === "control" && <Tools path={rest} />}
          {area === "firmware" && <Firmware />}
        </main>
      </div>
      <Dock label="Dock" tabs={tabs} initial={dock} />
    </ServicesProvider>
  );
}
