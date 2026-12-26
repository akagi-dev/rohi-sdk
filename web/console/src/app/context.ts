import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type { LogsStore } from "../core/logs/store";
import { SerialPorts } from "../core/serial/ports";
import { SerialLogSource } from "../core/serial/source";
import type { DeviceSession } from "../core/session/session";

/**
 * What the components share, and how they reach it. This module loads no device-session code (types only), so the
 * standalone Flasher page, which imports it, carries no Bluetooth or control-protocol code. The workspace is put
 * together in `services.ts`.
 */

/** The USB side of the application: independent of any device session, and all the standalone Flasher page has. */
export interface SerialServices {
  /** Who may open a serial port now: the monitor or the Flasher, never both. */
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

const Context = createContext<Partial<Services> | null>(null);
export const ServicesProvider = Context.Provider;

function services(): Partial<Services> {
  const value = useContext(Context);
  if (!value) throw new Error("No services: render inside ServicesProvider");
  return value;
}

/** The workspace services. Only inside the Console, never on the standalone Flasher page. */
export function useServices(): Services {
  const value = services();
  if (!value.session || !value.logs) throw new Error("This view needs a device session");
  return value as Services;
}

export function useSerialServices(): SerialServices {
  return services() as SerialServices;
}

/** The device session where there is one: the Firmware area also runs on the Flasher page, without it. */
export function useOptionalSession(): DeviceSession | null {
  return services().session ?? null;
}
