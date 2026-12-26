import { createContext } from "preact";
import { useContext } from "preact/hooks";
import { LogsStore } from "../core/logs/store";
import { SerialPorts } from "../core/serial/ports";
import { SerialLogSource } from "../core/serial/source";
import type { Connector } from "../core/session/session";
import { DeviceSession } from "../core/session/session";

/** What the components share, and how they reach it. */

/** The USB side of the application: independent of any device session. */
export interface SerialServices {
  /** Who may open a serial port now: the monitor or the installer, never both. */
  ports: SerialPorts;
  serial: SerialLogSource;
}

/** Everything the workspace shares. Each part has its own state and lifecycle; none depends on another being up. */
export interface Services extends SerialServices {
  session: DeviceSession;
  logs: LogsStore;
}

export function createSerialServices(): SerialServices {
  const ports = new SerialPorts();
  return { ports, serial: new SerialLogSource(ports) };
}

/** The services of the workspace: one device session over `connector`, its log, and the USB side. */
export function createServices(connector: Connector): Services {
  const session = new DeviceSession(connector);
  return { ...createSerialServices(), session, logs: new LogsStore(session) };
}

const Context = createContext<Partial<Services> | null>(null);
export const ServicesProvider = Context.Provider;

function services(): Partial<Services> {
  const value = useContext(Context);
  if (!value) throw new Error("No services: render inside ServicesProvider");
  return value;
}

export function useServices(): Services {
  const value = services();
  if (!value.session || !value.logs) throw new Error("This view needs a device session");
  return value as Services;
}

/** For the views that need the USB side only. */
export function useSerialServices(): SerialServices {
  return services() as SerialServices;
}
