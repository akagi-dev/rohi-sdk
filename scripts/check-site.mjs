#!/usr/bin/env node
// Checks the assembled Pages site (scripts/assemble-site.sh): required files, internal links and assets, asset
// prefixes of the sub-applications, and the routes through a server that behaves like GitHub Pages.
// Usage: node scripts/check-site.mjs SITE_DIR
import { createServer } from "node:http";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { extname, join, posix, resolve } from "node:path";

const root = resolve(process.argv[2] ?? "site");
const errors = [];
const fail = (message) => errors.push(message);

const REQUIRED = [
  "index.html",
  "404.html",
  "build-info.json",
  "flasher/index.html",
  "console/index.html",
  "docs/index.html",
  "docs/print.html",
  "docs/use/flasher.html",
  "docs/use/console.html",
];
for (const file of REQUIRED) if (!existsSync(join(root, file))) fail(`missing ${file}`);
if (errors.length) done();

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* walk(path);
    else yield path;
  }
}

const pages = [...walk(root)].filter((p) => p.endsWith(".html")).map((p) => "/" + p.slice(root.length + 1).split("\\").join("/"));
const read = (url) => readFileSync(join(root, url), "utf8");
const attrs = (html) => [...html.matchAll(/\b(href|src)\s*=\s*"([^"]*)"/g)].map((m) => ({ name: m[1], value: m[2] }));
const ids = new Map();
const idsOf = (url) => {
  if (!ids.has(url)) ids.set(url, new Set([...read(url).matchAll(/\b(?:id|name)="([^"]+)"/g)].map((m) => m[1])));
  return ids.get(url);
};

// What a Pages server returns for a path: the file, or the index of a directory.
function lookup(path) {
  const clean = posix.normalize(decodeURIComponent(path));
  if (clean.split("/").includes("..")) return null;
  const file = join(root, clean);
  if (existsSync(file) && statSync(file).isFile()) return clean;
  if (existsSync(file) && statSync(file).isDirectory() && clean.endsWith("/") && existsSync(join(file, "index.html"))) {
    return posix.join(clean, "index.html");
  }
  return null;
}

const external = /^([a-z][a-z0-9+.-]*:|\/\/)/i;
// The two pages of the web application (web/console) share one set of hashed assets.
const APPS = ["/flasher/", "/console/"];
const APP_ASSETS = "/app/";

for (const page of pages) {
  const html = read(page);
  const app = APPS.some((p) => page.startsWith(p));
  for (const { name, value } of attrs(html)) {
    if (value === "" || value.startsWith("#") || external.test(value)) continue;
    const [target, fragment] = value.split("#");
    const path = (target ?? "").split("?")[0] ?? "";
    const url = path.startsWith("/") ? path : posix.join(posix.dirname(page), path);
    const found = lookup(url);
    if (!found) {
      fail(`${page}: ${name}="${value}" does not exist`);
      continue;
    }
    if (fragment && found.endsWith(".html") && !idsOf(found).has(fragment)) fail(`${page}: ${value} has no anchor #${fragment}`);
    // The application loads its scripts and styles from its own asset directory only.
    if (app && /\.(js|css)$/.test(path) && !url.startsWith(APP_ASSETS)) {
      fail(`${page}: asset ${value} is outside ${APP_ASSETS}`);
    }
  }
}

// The 404 page is served for any missing path at any depth, so it may only use absolute paths.
for (const { name, value } of attrs(read("/404.html"))) {
  if (value && !value.startsWith("/") && !value.startsWith("#") && !external.test(value)) fail(`/404.html: ${name}="${value}" is relative`);
}

const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".png": "image/png" };
const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  const found = lookup(path);
  if (found) {
    res.writeHead(200, { "content-type": TYPES[extname(found)] ?? "application/octet-stream" }).end(readFileSync(join(root, found)));
  } else if (!path.endsWith("/") && lookup(path + "/")) {
    res.writeHead(301, { location: path + "/" }).end();
  } else {
    res.writeHead(404, { "content-type": "text/html" }).end(read("/404.html"));
  }
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${server.address().port}`;

const get = (path, init) => fetch(base + path, { redirect: "manual", ...init });

// Direct links and refreshes: every route answers by itself, and so does every asset it loads.
const routes = [["/", "ROHI"], ["/flasher/", "ROHI Firmware Installer"], ["/console/", "ROHI Console"], ["/docs/", "ROHI SDK"]];
for (const [route, text] of routes) {
  for (const attempt of ["first load", "refresh"]) {
    const res = await get(route);
    const body = await res.text();
    if (res.status !== 200 || !body.includes(text)) fail(`${route} (${attempt}): status ${res.status}, expected "${text}"`);
  }
}
for (const route of ["/flasher", "/console", "/docs"]) {
  const res = await get(route);
  if (res.status !== 301 || res.headers.get("location") !== route + "/") fail(`${route} does not redirect to ${route}/ (status ${res.status})`);
}
const assetsOf = (html) => [...html.matchAll(/<(?:link|script)\b[^>]*?\b(?:href|src)="([^"]+)"/g)].map((m) => m[1] ?? "");
for (const app of ["/", "/flasher/", "/console/", "/docs/"]) {
  for (const value of assetsOf(await (await get(app)).text())) {
    if (external.test(value) || value.startsWith("data:")) continue;
    const res = await get(value.startsWith("/") ? value : posix.join(app, value));
    if (res.status !== 200) fail(`${app}: asset ${value} answered ${res.status}`);
  }
}
// The Flasher must work with no Bluetooth and no running firmware: what its page loads at start holds neither the
// control transport (the UUID of the BLE control service) nor the installer library, which is fetched on install.
for (const value of assetsOf(await (await get("/flasher/")).text())) {
  if (!/\.js$/.test(value)) continue;
  const script = await (await get(value)).text();
  if (script.includes("726f6869-0001-4d00-8000-636f6e74726f")) fail(`/flasher/: ${value} carries the Bluetooth control transport`);
  if (/ESP_FLASH_BEGIN|Detecting chip type/.test(script)) fail(`/flasher/: ${value} carries the installer library, which must load on demand`);
}
const missing = await get("/no/such/page.html");
if (missing.status !== 404 || !(await missing.text()).includes("Page not found")) fail("a missing path does not show the 404 page");
server.close();
done();

function done() {
  if (errors.length) {
    console.error(`${errors.length} problem(s) in ${root}:\n` + errors.map((e) => `  ${e}`).join("\n"));
    process.exit(1);
  }
  console.log(`site ok: ${pages.length} pages checked in ${root}`);
  process.exit(0);
}
