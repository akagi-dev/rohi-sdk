import { render } from "preact";
import "./style/index.css";
import { createServices } from "./app/services";
import { bleConnector } from "./core/session/ble-connector";
import type { Connector } from "./core/session/session";
import { App } from "./ui/shell/App";

/**
 * Development only (`npm run dev`), never part of a build: `?fake=urban` or `?fake=bare` replaces Bluetooth with a
 * simulated device, `&connect=1` connects to it at once and `&dock=terminal|logs|serial` opens the dock.
 */
async function development(): Promise<{ connector?: Connector; connect?: boolean; dock?: string }> {
  if (!import.meta.env.DEV) return {};
  const query = new URLSearchParams(location.search);
  const fake = query.get("fake");
  const dock = query.get("dock") ?? undefined;
  if (!fake) return { dock };
  const { FakeFirmware, minimalCatalog, urbanCatalog } = await import("./core/control/fake-firmware");
  const firmware = new FakeFirmware(fake === "bare" ? minimalCatalog() : urbanCatalog());
  return { connector: firmware.connector({ name: "SIMULATED" }), connect: query.has("connect"), dock };
}

const root = document.getElementById("app");
if (root) {
  const dev = await development();
  const services = createServices(dev.connector ?? bleConnector());
  render(<App services={services} dock={dev.dock} />, root);
  if (dev.connect) void services.session.connect();
}
