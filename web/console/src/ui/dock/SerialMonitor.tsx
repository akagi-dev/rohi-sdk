import { useMemo, useRef, useState } from "preact/hooks";
import { useSerialServices } from "../../app/context";
import { exportName } from "../../core/serial/export";
import { BAUD_RATES, type SerialState } from "../../core/serial/source";
import "../../style/dock-tabs.css";
import { Badge, Button, Empty } from "../components";
import { download } from "../download";
import { useStickToEnd } from "./serial/scroll";
import { MAX_ROWS, useSerialView } from "./serial/view";

const errorText = (error: unknown): string => (error instanceof Error && error.message) || String(error);

const stateText = (state: SerialState, baudRate: number): string =>
  ({ closed: "closed", opening: "opening…", open: `open at ${baudRate} baud`, closing: "closing…" })[state];

/**
 * The raw output of a USB serial port. Read-only: nothing here writes to the port, and Reset is a line signal. It needs
 * no device session, so it also runs on the standalone Flasher page.
 */
export function SerialMonitor() {
  if (!("serial" in navigator) || !window.isSecureContext) {
    return <Empty>The Serial Monitor needs Web Serial: use desktop Chrome or Edge over HTTPS.</Empty>;
  }
  return <Monitor />;
}

function Monitor() {
  const { ports, serial } = useSerialServices();
  const [baudRate, setBaudRate] = useState(() => serial.baudRate.peek());
  const [autoScroll, setAutoScroll] = useState(true);
  const [problem, setProblem] = useState("");
  const view = useSerialView(serial);
  const output = useStickToEnd(() => autoScroll && !view.paused);

  const state = serial.state.value;
  const flashing = ports.owner.value === "flasher";
  const notice = problem || serial.notice.value;
  const { lines, first } = view;
  const rows = useMemo(() => lines.map((line, i) => <div key={first + i} class="serial-line">{line}</div>), [lines, first]);

  // Set at once, not with the next render: a double click must not ask for a port twice and open it twice.
  const choosing = useRef(false);
  const open = async () => {
    if (choosing.current) return;
    choosing.current = true;
    setProblem("");
    try {
      let port: SerialPort;
      try {
        port = await navigator.serial.requestPort();
      } catch (error) {
        // The user closed the chooser without a port.
        if (!(error instanceof Error && error.name === "NotFoundError")) setProblem(errorText(error));
        return;
      }
      // The source keeps the reason of a failure in `notice`.
      await serial.open(port, baudRate).catch(() => undefined);
    } finally {
      choosing.current = false;
    }
  };
  const reset = () => serial.reset().catch((error: unknown) => serial.note(`-- Reset failed: ${errorText(error)} --`));

  return (
    <>
      <div class="toolbar dock-tools">
        <select
          aria-label="Baud rate"
          title="Baud rate. Native USB ports ignore it."
          value={baudRate}
          disabled={state !== "closed"}
          onChange={(event) => setBaudRate(Number(event.currentTarget.value))}
        >
          {BAUD_RATES.map((rate) => (
            <option key={rate} value={rate}>{rate} baud</option>
          ))}
        </select>
        {state === "closed" ? (
          <Button small disabled={flashing} title={flashing ? "The Flasher is using the serial port" : "Choose a USB serial port and show its output"} onClick={() => void open()}>
            Open
          </Button>
        ) : (
          <Button small title="Close the port. The output stays." onClick={() => void serial.close()}>Close</Button>
        )}
        <Button small pressed={view.paused} title="Freezes the view only. The port is still read." onClick={() => view.setPaused(!view.paused)}>
          {view.paused ? "Resume" : "Pause"}
        </Button>
        <Button small pressed={autoScroll} title="Keep the newest line in view" onClick={() => setAutoScroll(!autoScroll)}>Auto-scroll</Button>
        <Button small disabled={state !== "open"} title="Restarts the board by pulsing its EN line through RTS. No data is sent." onClick={() => void reset()}>
          Reset
        </Button>
        <Button small title="Empties the view and the buffer" onClick={() => view.clear()}>Clear</Button>
        <Button
          small
          disabled={view.received === 0}
          title="Save the bytes in the buffer exactly as received"
          onClick={() => download(exportName(new Date(), "bin"), serial.raw())}
        >
          Export .bin
        </Button>
        <Button
          small
          disabled={view.received === 0}
          title="Save the text that the view holds: the newest lines. The .bin export has every byte of the buffer."
          onClick={() => download(exportName(new Date(), "log"), serial.lines().join("\n"), "text/plain;charset=utf-8")}
        >
          Export .log
        </Button>
      </div>
      <div class="dock-status">
        <span role="status">{stateText(state, serial.baudRate.value)}</span>
        <span title="The monitor never writes to the port"><Badge>read-only</Badge></span>
        {flashing && <span class="warn">The Flasher is using the serial port</span>}
        {notice && <span class="warn" role="alert">{notice}</span>}
        <span>{view.received} bytes received</span>
        {view.dropped > 0 && <span class="warn">{view.dropped} bytes dropped from the buffer</span>}
        {view.linesDropped > 0 && <span class="warn">{view.linesDropped} older lines left the text view</span>}
        {view.paused && <span class="warn">paused, {view.waiting} bytes arrived since</span>}
        {view.total > MAX_ROWS && <span>showing the newest {MAX_ROWS} of {view.total} lines</span>}
      </div>
      <div class="dock-output" ref={output} role="log" aria-label="Serial output" aria-live="off" tabIndex={0}>
        {rows.length > 0 ? rows : <span class="dim">{state === "closed" ? "Open a port to see its output." : "Nothing received yet."}</span>}
      </div>
    </>
  );
}
