import "./style.css";
import { LineBuffer, openConsole, type Console } from "./mvp/console";
import { install, InstallError, type Stage } from "./mvp/install";
import {
  CHIP_LABEL,
  FIRMWARE_TITLE,
  parseReleaseManifest,
  ReleaseError,
  verifyImage,
  type Artifact,
  type ReleaseManifest,
} from "./mvp/release";
import { connect, webSerialSupported } from "./mvp/serial";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};
const firmware = $<HTMLSelectElement>("firmware");
const channel = $<HTMLSelectElement>("channel");
const chip = $<HTMLSelectElement>("chip");
const consent = $<HTMLInputElement>("consent");
const button = $<HTMLButtonElement>("install");
const progress = $<HTMLElement>("progress");
const status = $<HTMLElement>("status");
const build = $<HTMLElement>("build");
const consoleOpen = $<HTMLButtonElement>("console-open");
const consoleClear = $<HTMLButtonElement>("console-clear");
const consoleReset = $<HTMLButtonElement>("console-reset");
const consoleLog = $<HTMLElement>("console-log");
const dockToggle = $<HTMLButtonElement>("dock-toggle");
const dockBody = $<HTMLElement>("dock-body");
const dockArrow = $<HTMLElement>("dock-arrow");
const dockState = $<HTMLElement>("dock-state");

const BASE = `${import.meta.env.BASE_URL}firmware/nightly/`;
let manifest: ReleaseManifest | undefined;
let ready: { artifact: Artifact; image: Uint8Array } | undefined;
let busy = false;
let selection = 0;
let serial: Console | undefined;
const lines = new LineBuffer();
let drawing = false;

const CELLS = 30;

/** Text-mode progress bar: [██████░░░░░░] 42% */
function setProgress(percent: number): void {
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((value * CELLS) / 100);
  const fill = document.createElement("span");
  fill.className = "fill";
  fill.textContent = "\u2588".repeat(filled);
  const rest = document.createElement("span");
  rest.className = "rest";
  rest.textContent = "\u2591".repeat(CELLS - filled);
  progress.replaceChildren("[", fill, rest, `] ${String(value).padStart(3)}%`);
  progress.setAttribute("aria-valuenow", String(value));
}

function say(message: string, error = false): void {
  status.textContent = message;
  status.classList.toggle("error", error);
}

function refresh(): void {
  button.disabled = busy || !!serial || !ready || !consent.checked || !webSerialSupported();
  consoleOpen.disabled = busy || !webSerialSupported();
  consoleOpen.textContent = serial ? "[ Close ]" : "[ Open ]";
  dockState.textContent = serial ? "open" : "closed";
  consoleReset.disabled = !serial;
  consoleClear.disabled = !lines.text();
  firmware.disabled = chip.disabled = busy || !manifest;
  consent.disabled = busy || !ready;
}

function expand(open: boolean): void {
  dockBody.hidden = !open;
  dockToggle.setAttribute("aria-expanded", String(open));
  dockArrow.textContent = open ? "\u25BC" : "\u25B2";
  document.body.classList.toggle("dock-open", open);
  if (open) consoleLog.scrollTop = consoleLog.scrollHeight;
}

function draw(): void {
  if (drawing) return;
  drawing = true;
  requestAnimationFrame(() => {
    drawing = false;
    const follow = consoleLog.scrollHeight - consoleLog.scrollTop - consoleLog.clientHeight < 24;
    consoleLog.textContent = lines.text();
    if (follow) consoleLog.scrollTop = consoleLog.scrollHeight;
    consoleClear.disabled = !lines.text();
  });
}

function note(message: string): void {
  lines.endLine();
  lines.push(`-- ${message} --\n`);
  draw();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Attaches the log view to a port; `attempts` > 1 waits for a device that is re-enumerating after a reset. */
async function startConsole(port: SerialPort, restart = false, attempts = 1): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      serial = await openConsole(
        port,
        (text) => {
          lines.push(text);
          draw();
        },
        (error) => {
          serial = undefined;
          note(error ? "Device disconnected" : "Console closed");
          refresh();
        },
      );
      note("Console open at 115200 baud");
      expand(true);
      refresh();
      if (restart) await resetDevice();
      return;
    } catch {
      if (attempt < attempts) await sleep(500);
    }
  }
  note("The port could not be opened. Is another program using it? Press Open to retry.");
  refresh();
}

async function resetDevice(): Promise<void> {
  if (!serial) return;
  try {
    await serial.reset();
    note("Device reset");
  } catch {
    note("The device could not be reset from here. Press its RESET button.");
  }
}

async function toggleConsole(): Promise<void> {
  if (serial) {
    await serial.close();
    return;
  }
  try {
    await startConsole(await navigator.serial.requestPort());
  } catch {
    // No port was selected.
  }
  refresh();
}

async function load(file: string): Promise<Uint8Array> {
  const response = await fetch(`${BASE}${file}?v=${manifest?.commit ?? "manifest"}`, { cache: "no-cache" });
  if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

function offerChips(): void {
  const options = (manifest?.artifacts ?? []).filter((a) => a.firmware === firmware.value);
  chip.replaceChildren(new Option("Select chip", "", false, false));
  for (const a of options) chip.append(new Option(CHIP_LABEL[a.target], a.target));
  if (options.length === 1) chip.value = options[0]!.target;
  chip.options[0]!.disabled = true;
}

async function choose(): Promise<void> {
  const mine = ++selection;
  ready = undefined;
  consent.checked = false;
  const artifact = manifest?.artifacts.find((a) => a.firmware === firmware.value && a.target === chip.value);
  if (!artifact) return refresh();
  say(`Downloading ${artifact.filename}…`);
  refresh();
  try {
    const image = await load(artifact.filename);
    verifyImage(artifact, image);
    if (mine !== selection) return;
    ready = { artifact, image };
    say(`${FIRMWARE_TITLE[artifact.firmware]} for ${CHIP_LABEL[artifact.target]} is verified and ready (${(image.length / 1048576).toFixed(1)} MiB).`);
  } catch (error) {
    if (mine !== selection) return;
    say(`The firmware could not be loaded: ${error instanceof Error ? error.message : String(error)}`, true);
  }
  refresh();
}

const STAGES: Record<Stage, string> = {
  inspect: "Checking the device…",
  write: "Writing firmware…",
  reset: "Restarting the device…",
  done: "Done.",
};

async function run(): Promise<void> {
  if (!ready) return;
  const { artifact, image } = ready;
  busy = true;
  progress.hidden = false;
  setProgress(0);
  refresh();
  let connection: Awaited<ReturnType<typeof connect>> | undefined;
  let attach: SerialPort | undefined;
  try {
    say("Select the device in the browser dialog…");
    connection = await connect();
    await install(connection.session, artifact, image, (stage, percent) => {
      say(STAGES[stage]);
      if (percent !== undefined) setProgress(percent);
    });
    say("Installation complete. The device restarted with the new firmware.");
    attach = connection.port;
  } catch (error) {
    const name = error instanceof DOMException ? error.name : "";
    say(
      name === "NotFoundError" ? "No device was selected."
        : error instanceof InstallError || error instanceof ReleaseError ? error.message
        : `Installation failed: ${error instanceof Error ? error.message : String(error)}\nThe device may not start until you install again.`,
      true,
    );
  } finally {
    await connection?.close().catch(() => undefined);
    busy = false;
    progress.hidden = true;
    consent.checked = false;
    refresh();
  }
  // Show the boot log of the new firmware; the device re-enumerates after the reset, so retry for a while.
  if (attach) await startConsole(attach, true, 8);
}

async function start(): Promise<void> {
  $("unsupported").hidden = webSerialSupported();
  try {
    manifest = parseReleaseManifest(await load("manifest.json"));
  } catch {
    manifest = undefined;
  }
  const titles = [...new Set((manifest?.artifacts ?? []).map((a) => a.firmware))];
  firmware.replaceChildren(new Option(titles.length ? "Select firmware" : "No supported releases available", ""));
  firmware.options[0]!.disabled = true;
  firmware.options[0]!.selected = true;
  for (const id of titles) firmware.append(new Option(FIRMWARE_TITLE[id] ?? id, id));
  if (titles.length === 1) firmware.value = titles[0]!;
  channel.disabled = true;
  if (manifest) {
    build.hidden = false;
    build.textContent = `Nightly build of commit ${manifest.commit.slice(0, 12)}, built ${manifest.built_at}.`;
    const link = document.createElement("a");
    link.href = manifest.workflow_run;
    link.textContent = " Build log";
    build.append(link);
  }
  offerChips();
  refresh();
  await choose();
}

firmware.addEventListener("change", () => {
  offerChips();
  void choose();
});
chip.addEventListener("change", () => void choose());
consent.addEventListener("change", refresh);
button.addEventListener("click", () => void run());
dockToggle.addEventListener("click", () => expand(dockToggle.getAttribute("aria-expanded") !== "true"));
consoleOpen.addEventListener("click", () => void toggleConsole());
consoleReset.addEventListener("click", () => void resetDevice());
consoleClear.addEventListener("click", () => {
  lines.clear();
  draw();
});
void start();
