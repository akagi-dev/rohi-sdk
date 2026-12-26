import { useServices } from "../../app/services";
import { bleSupport } from "../../core/transport/ble";
import { Button, Notice, Panel, StatusLine } from "../components";
import { PROGRESS } from "../shell/ConnectionBar";
import { href } from "../shell/router";

/** The Dashboard before any device was connected. It shows nothing that could be taken for a reading. */
export function Connect() {
  const { session } = useServices();
  const state = session.state.value;
  const support = bleSupport();
  const failed = state === "error";
  return (
    <>
      <Panel title="Connect a device">
        <p>
          The Console shows the health of a ROHI device, changes its configuration, runs its actions and reads its log. It
          talks to the device over Bluetooth, directly from this browser.
        </p>
        {support.ok ? (
          <p class="dim">This browser supports Web Bluetooth.</p>
        ) : (
          <Notice tone="err" title="Bluetooth is not available here">
            {support.message}
          </Notice>
        )}
        <div class="toolbar">
          <Button disabled={!support.ok || !(state === "disconnected" || failed)} onClick={() => void session.connect()}>
            Connect via Bluetooth
          </Button>
          <StatusLine message={failed ? session.problem.value : (PROGRESS[state] ?? "")} tone={failed ? "error" : "info"} cursor={!failed && state in PROGRESS} />
        </div>
        <Notice tone="warn" title="The Bluetooth link is not secured">
          The current firmware uses no pairing and no encryption. HTTPS protects this page, not the radio link: anyone in
          range can read what is sent.
        </Notice>
      </Panel>
      <Panel title="No working device">
        <p>
          <a href={href("firmware")}>Install or recover firmware</a> over USB. That needs no Bluetooth and no running
          firmware.
        </p>
      </Panel>
    </>
  );
}
