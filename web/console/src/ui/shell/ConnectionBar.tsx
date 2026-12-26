import { useEffect } from "preact/hooks";
import { useServices } from "../../app/services";
import { bleSupport } from "../../core/transport/ble";
import type { SessionState } from "../../core/session/session";
import { Badge, Button, Stale } from "../components";
import { clock, deviceHealth } from "../format";
import { useResource } from "./hooks";

/** What the session is doing on its way in or out, for the user. */
export const PROGRESS: Partial<Record<SessionState, string>> = {
  selecting: "Choose the device in the browser dialog…",
  connecting: "Connecting…",
  discovering: "Reading the device…",
  disconnecting: "Disconnecting…",
};

/** How often the health in the bar is read on screens that do not read it themselves. */
const HEALTH_POLL_MS = 15_000;
/** A reading older than this shows its time: it is no longer "now". */
const AGED_MS = 2 * HEALTH_POLL_MS;

/** The device, the transport and its security, the state of the session, and the way in and out. On every screen. */
export function ConnectionBar() {
  const { session } = useServices();
  const state = session.state.value;
  const identity = session.identity.value;
  const live = session.live.value;
  // Watched, so that a change made anywhere (a config patch, an action) is followed by a new reading here.
  const summary = useResource(session.summary);
  useEffect(() => session.poll(HEALTH_POLL_MS, () => session.summary.refresh("background")), [session]);
  const support = bleSupport();
  const offline = state === "disconnected" || state === "error";
  const health = summary.value ? deviceHealth(summary.value.health) : undefined;
  const aged = summary.at !== undefined && Date.now() - summary.at.getTime() > AGED_MS;

  // One button for the way in and out: it stays in place, and keeps the focus, while its meaning changes.
  const [label, act] = offline
    ? (["Connect via Bluetooth", () => void session.connect()] as const)
    : state === "ready" || state === "busy"
      ? (["Disconnect", () => void session.disconnect()] as const)
      : state === "connecting" || state === "discovering"
        ? (["Cancel", () => void session.disconnect()] as const)
        : (["Connect via Bluetooth", undefined] as const);
  const unavailable = act === undefined || (offline && !support.ok);

  return (
    <section class="connection" aria-label="Device connection">
      <div class="connection-device">
        {identity ? (
          <>
            <span class="hi">{identity.name || identity.firmware}</span>
            <span class="dim connection-build">{identity.build}</span>
            {!live && <Stale since={session.lastAnswer.value ?? undefined} />}
          </>
        ) : (
          <span class="dim">No device</span>
        )}
        {live && (
          <>
            <Badge tone={session.connector.secure ? "ok" : "warn"}>{session.connector.secure ? session.connector.transport : `Unsecured ${session.connector.transport}`}</Badge>
            <Badge tone={state === "busy" ? "warn" : "ok"}>{state}</Badge>
            {health && <Badge tone={health[1]}>health {health[0]}</Badge>}
            {health && aged && summary.at && <span class="dim">read at {clock(summary.at)}</span>}
          </>
        )}
      </div>
      <div class="toolbar">
        {/* Always there, so that a change of its text is announced. */}
        <span role="status">{PROGRESS[state] ?? ""}</span>
        {offline && !support.ok && <span class="dim" title={support.message}>Bluetooth is not available in this browser</span>}
        <Button
          small
          aria-disabled={unavailable || undefined}
          title={offline && !support.ok ? support.message : undefined}
          onClick={() => {
            if (!unavailable) act();
          }}
        >
          {label}
        </Button>
      </div>
      {state === "error" && session.problem.value && (
        <p class="error connection-problem" role="alert">
          {session.problem.value}
        </p>
      )}
    </section>
  );
}
