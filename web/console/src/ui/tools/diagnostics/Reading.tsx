import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { ResourceState } from "../../../core/session/resource";
import { Button, Stale, StatusLine } from "../../components";
import { clock } from "../../format";

export interface ReadingProps {
  state: ResourceState<unknown>;
  live: boolean;
  refresh: () => Promise<unknown>;
  /** More controls, next to Refresh. */
  children?: ComponentChildren;
}

function describe({ value, loading, error }: ResourceState<unknown>, live: boolean, asked: boolean): string {
  if (asked || (loading && value === undefined)) return "Reading the device…";
  if (error !== undefined) return value === undefined ? `Could not read the device: ${error}` : `The last refresh failed: ${error}`;
  return !live && value === undefined ? "Nothing was read before the device disconnected." : "";
}

/**
 * When a reading was taken, whether it is stale, why the last read failed, and `[ Refresh ]`. A background read shows
 * nothing until it ends, so that polling does not flicker.
 */
export function Reading({ state, live, refresh, children }: ReadingProps) {
  const [asked, setAsked] = useState(false);
  const message = describe(state, live, asked);
  const onRefresh = () => {
    setAsked(true);
    void refresh().finally(() => setAsked(false));
  };
  return (
    <div class="toolbar">
      <Button small disabled={!live} onClick={onRefresh}>
        Refresh
      </Button>
      {children}
      {state.at && <span class="dim">Last updated {clock(state.at)}</span>}
      {!live && <Stale since={state.at} />}
      <StatusLine message={message} tone={!asked && state.error !== undefined ? "error" : "info"} cursor={false} />
    </div>
  );
}
