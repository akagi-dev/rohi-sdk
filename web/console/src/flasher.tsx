import { render } from "preact";
import "./style/index.css";
import { createSerialServices, ServicesProvider, type SerialServices } from "./app/context";
import { SerialMonitor } from "./ui/dock/SerialMonitor";
import { Firmware } from "./ui/firmware/Firmware";
import { Dock } from "./ui/shell/Dock";
import { TitleBar } from "./ui/shell/TitleBar";

/** The standalone installer: USB only, for a device that may have no working firmware. */
function FlasherPage({ services }: { services: SerialServices }) {
  const serial = services.serial.state.value;
  return (
    <ServicesProvider value={services}>
      <TitleBar
        title="ROHI FIRMWARE INSTALLER"
        links={[
          ["Home", "/"],
          ["Console", "/console/"],
          ["Docs", "/docs/"],
          ["Releases", "https://github.com/akagi-dev/rohi-sdk/releases"],
        ]}
      />
      <div class="scroll">
        <main class="workspace">
          <h1>Install ROHI firmware over USB</h1>
          <p class="dim">
            Connect the device with a USB cable, choose the firmware and the chip, then press Connect and install. Needs desktop
            Chrome or Edge.
          </p>
          <ol class="steps">
            <li><b>[1]</b> Choose the firmware</li>
            <li><b>[2]</b> Choose the chip</li>
            <li><b>[3]</b> Connect and install</li>
          </ol>
          <Firmware />
        </main>
      </div>
      <Dock
        label="Dock"
        tabs={[{ id: "serial", label: "Serial", status: serial === "closed" ? undefined : serial, render: () => <SerialMonitor /> }]}
      />
    </ServicesProvider>
  );
}

const root = document.getElementById("app");
if (root) render(<FlasherPage services={createSerialServices()} />, root);
