import { LogsStore } from "../core/logs/store";
import type { Connector } from "../core/session/session";
import { DeviceSession } from "../core/session/session";
import { createSerialServices, type Services } from "./context";

export * from "./context";

/** The services of the workspace: one device session over `connector`, its log, and the USB side. */
export function createServices(connector: Connector): Services {
  const session = new DeviceSession(connector);
  return { ...createSerialServices(), session, logs: new LogsStore(session) };
}
