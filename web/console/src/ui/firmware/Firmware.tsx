import { useEffect } from "preact/hooks";
import "../../style/firmware.css";
import { useOptionalSession, useSerialServices, type SerialServices } from "../../app/context";
import { FirmwareFlow, isBuildOf, type FlowState } from "../../core/firmware/flow";
import { CHIP_LABEL, FIRMWARE_TITLE, type Chip } from "../../core/firmware/release";
import type { DeviceSession } from "../../core/session/session";
import { Button, Empty, Field, KeyValue, Notice, Panel, Progress, Stale, StatusLine } from "../components";

// Not in `esptool.ts`: importing that module loads esptool-js.
const webSerialSupported = (): boolean => isSecureContext && "serial" in navigator;

const flows = new WeakMap<SerialServices["ports"], FirmwareFlow>();

/** One flow per page, not per mount: an install goes on while the user looks at another area. */
function flowOf({ ports, serial }: SerialServices): FirmwareFlow {
  let flow = flows.get(ports);
  if (!flow) flows.set(ports, (flow = new FirmwareFlow(ports, serial)));
  return flow;
}

const STAGES: Record<Extract<FlowState, { kind: "installing" }>["stage"], string> = {
  select: "Select the device in the browser dialog…",
  inspect: "Checking the device…",
  write: "Writing firmware…",
  reset: "Restarting the device…",
};

function statusText(state: FlowState): string {
  switch (state.kind) {
    case "downloading":
      return `Downloading ${state.artifact.filename}…`;
    case "ready": {
      const { firmware, target } = state.artifact;
      return `${FIRMWARE_TITLE[firmware]} for ${CHIP_LABEL[target]} is verified and ready (${(state.bytes / 1048576).toFixed(1)} MiB).`;
    }
    case "installing":
      return STAGES[state.stage];
    case "done":
      return state.restarted
        ? "Installation complete. The device was restarted with the new firmware.\nThe boot log is in the Serial tab of the dock."
        : "The firmware was written and verified, but the device could not be restarted from here.\nPress its RESET button, or plug it in again.";
    default:
      return "";
  }
}

/** Install firmware over USB. The workspace and the standalone Flasher page show the same; only the workspace knows a device. */
export function Firmware() {
  const flow = flowOf(useSerialServices());
  const session = useOptionalSession();
  useEffect(() => void flow.start(), [flow]);

  return (
    <>
      {session && <Installed session={session} commit={flow.manifest.value?.commit} />}
      <Releases flow={flow} />
      <UsbInstall flow={flow} bluetooth={session?.live.value ?? false} />
      <Panel title="Update over Bluetooth">
        <p>This firmware does not support updates over Bluetooth yet. Use USB.</p>
      </Panel>
    </>
  );
}

function Installed({ session, commit }: { session: DeviceSession; commit?: string }) {
  const identity = session.identity.value;
  if (!identity) {
    return (
      <Panel title="Installed firmware">
        <Empty>No device connected. Installing over USB does not need one.</Empty>
      </Panel>
    );
  }
  const same = commit === undefined ? undefined : isBuildOf(identity.build, commit);
  return (
    <Panel title="Installed firmware">
      {!session.live.value && (
        <p>
          <Stale since={session.lastAnswer.value ?? undefined} />
        </p>
      )}
      <KeyValue
        items={[
          ["Firmware", identity.firmware],
          ["Board", identity.board],
          ["Build", identity.build],
        ]}
      />
      {same !== undefined && (
        <p>
          {same ? "The device runs this nightly build." : "The device runs another build."}{" "}
          <small class="dim">Compared by this browser with the commit of the nightly release, not reported by the device.</small>
        </p>
      )}
    </Panel>
  );
}

function Releases({ flow }: { flow: FirmwareFlow }) {
  const manifest = flow.manifest.value;
  const locked = flow.busy.value || !manifest;
  const missing = flow.state.value.kind === "no-release";
  return (
    <Panel title="Releases">
      <div class="row">
        {!missing && (
          <Field label="Firmware">
            <select disabled={locked} value={flow.firmware.value} onChange={(event) => void flow.selectFirmware(event.currentTarget.value)}>
              <option value="" disabled selected={!flow.firmware.value}>{manifest ? "Select firmware" : "Loading…"}</option>
              {flow.firmwares().map((id) => (
                <option key={id} value={id}>{FIRMWARE_TITLE[id]}</option>
              ))}
            </select>
          </Field>
        )}
        <Field label="Channel">
          <select disabled={flow.busy.value} value="nightly">
            <option value="nightly">Nightly (development)</option>
            <option value="stable" disabled>Stable (not published yet)</option>
          </select>
        </Field>
        {!missing && (
          <Field label="Chip">
            <select
              disabled={locked || !flow.firmware.value}
              value={flow.chip.value}
              onChange={(event) => void flow.selectChip(event.currentTarget.value as Chip)}
            >
              <option value="" disabled selected={!flow.chip.value}>Select chip</option>
              {flow.chips().map((chip) => (
                <option key={chip} value={chip}>{CHIP_LABEL[chip]}</option>
              ))}
            </select>
          </Field>
        )}
      </div>
      {missing && (
        <>
          <Empty>No supported releases available</Empty>
          <Button small onClick={() => void flow.retry()}>Retry</Button>
        </>
      )}
      {manifest && (
        <p class="dim">
          Nightly build of commit <span title={manifest.commit}>{manifest.commit.slice(0, 12)}</span>, built {manifest.built_at}.{" "}
          <a href={manifest.workflow_run} target="_blank" rel="noreferrer">Build log</a>
        </p>
      )}
    </Panel>
  );
}

function UsbInstall({ flow, bluetooth }: { flow: FirmwareFlow; bluetooth: boolean }) {
  const state = flow.state.value;
  const supported = webSerialSupported();
  const locked = flow.busy.value || !flow.image.value;
  return (
    <Panel title="Install over USB">
      <p>
        Reinstalling, and recovering a device that does not boot, work the same way: hold BOOT while plugging it in to enter
        download mode. Keep the cable connected and this page open until the installation is complete.
      </p>
      {bluetooth && <p>The device restarts during an install, so its Bluetooth session will drop by itself.</p>}
      <Notice tone="warn" title="WARNING: development build, not signed.">
        The image is checked against the digest of its release, which detects a damaged download but does not prove who built
        it. Installing replaces everything on the device: configuration, identity and stored logs.
      </Notice>
      <label class="check">
        <input
          type="checkbox"
          disabled={locked}
          checked={flow.consent.value}
          onChange={(event) => (flow.consent.value = event.currentTarget.checked)}
        />
        I understand that this erases all data on the device.
      </label>
      <Button disabled={locked || !flow.consent.value || !supported} onClick={() => void flow.install()}>
        Connect and install
      </Button>
      {!supported && (
        <p class="error">This browser cannot install firmware over USB. Use a current desktop Chrome or Edge over HTTPS.</p>
      )}
      {state.kind === "installing" && <Progress percent={state.percent} label="Installation progress" />}
      {state.kind === "failed" && (
        <p class="statusline error" role="alert">
          {state.message}
        </p>
      )}
      {/* Without an image the failure was the download: the release may have changed under an older manifest. */}
      {state.kind === "failed" && !flow.image.value && (
        <Button small disabled={flow.busy.value} onClick={() => void flow.retry()}>Retry</Button>
      )}
      <StatusLine message={statusText(state)} />
      <details class="help">
        <summary>Device not found?</summary>
        <ul>
          <li>Use a USB cable that carries data, and connect the board directly to the computer.</li>
          <li>Hold the BOOT button while plugging in the board, or while pressing RESET, to enter download mode.</li>
          <li>Close other programs that use the serial port (serial monitors, espflash, IDEs).</li>
          <li>
            On Linux, add your user to the <code>dialout</code> group; on Windows, install the USB serial driver of your board.
          </li>
        </ul>
      </details>
    </Panel>
  );
}
