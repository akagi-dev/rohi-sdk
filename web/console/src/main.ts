import "./style.css";
import { ControlClient } from "./protocol/client";
import { checkUrl, openWebSocket } from "./protocol/websocket";
import { renderActions } from "./ui/actions";
import { renderConfig } from "./ui/config";
import { clear, type Notify } from "./ui/dom";
import { renderStatus } from "./ui/status";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const status = $<HTMLParagraphElement>("status");
const notify: Notify = (message, kind = "info") => {
  status.textContent = message;
  status.className = kind === "error" ? "error" : "";
};

const views = {
  config: { tab: $("tab-config"), panel: $("view-config"), render: renderConfig },
  status: { tab: $("tab-status"), panel: $("view-status"), render: renderStatus },
  actions: { tab: $("tab-actions"), panel: $("view-actions"), render: renderActions },
} as const;
type View = keyof typeof views;

let client: ControlClient | null = null;

async function select(name: View): Promise<void> {
  for (const [key, v] of Object.entries(views)) {
    const on = key === name;
    v.tab.setAttribute("aria-selected", String(on));
    v.tab.tabIndex = on ? 0 : -1;
    v.panel.hidden = !on;
  }
  if (!client) return;
  try {
    await views[name].render(views[name].panel, client, notify);
  } catch (e) {
    notify(e instanceof Error ? e.message : String(e), "error");
  }
}

const order: View[] = ["config", "status", "actions"];
for (const name of order) {
  views[name].tab.addEventListener("click", () => void select(name));
  views[name].tab.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    const next = order[(order.indexOf(name) + step + order.length) % order.length]!;
    views[next].tab.focus();
    void select(next);
  });
}

const connectBtn = $<HTMLButtonElement>("connect-btn");
const disconnectBtn = $<HTMLButtonElement>("disconnect-btn");
const urlInput = $<HTMLInputElement>("url");

function disconnected(message: string, kind: "info" | "error" = "info"): void {
  client = null;
  $("device").hidden = true;
  for (const v of Object.values(views)) clear(v.panel);
  connectBtn.hidden = false;
  connectBtn.disabled = false;
  disconnectBtn.hidden = true;
  urlInput.disabled = false;
  if (message) notify(message, kind);
}

$("connect").addEventListener("submit", async (event) => {
  event.preventDefault();
  const check = checkUrl(urlInput.value, location.protocol);
  if (!check.ok) return notify(check.message, "error");
  connectBtn.disabled = true;
  urlInput.disabled = true;
  notify("Connecting…");
  try {
    const channel = await openWebSocket(check.url);
    const session = new ControlClient(channel);
    client = session;
    const original = channel.onclose;
    channel.onclose = (reason) => {
      original?.(reason);
      if (client === session) disconnected(reason || "Disconnected", "error");
    };
    const info = await session.getInfo();
    client = session;
    $("info").textContent = `${info.firmware} on ${info.board}, build ${info.build}`;
    $("device").hidden = false;
    connectBtn.hidden = true;
    disconnectBtn.hidden = false;
    notify("Connected.");
    await select("config");
  } catch (e) {
    client?.close();
    disconnected(e instanceof Error ? e.message : String(e), "error");
  }
});

disconnectBtn.addEventListener("click", () => {
  const session = client;
  client = null;
  session?.close();
  disconnected("Disconnected.");
});
