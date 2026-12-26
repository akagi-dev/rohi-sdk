// Stages the images of the published `nightly` release for the Flasher (same origin, so no CORS).
//   node scripts/fetch-nightly.mjs <outdir>
// GitHub release downloads send no CORS headers, so the browser cannot fetch them directly. The site build copies
// the verified assets instead. A missing or incomplete release stages nothing; a damaged one fails the build.
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseReleaseManifest, verifyImage } from "../src/core/firmware/release.ts";

const repo = process.env.GITHUB_REPOSITORY || "akagi-dev/rohi-sdk";
const out = resolve(process.argv[2] ?? "dist/flasher/firmware/nightly");
const headers = { "user-agent": "rohi-flasher-build", "x-github-api-version": "2022-11-28" };
if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

const api = async (url, accept = "application/vnd.github+json") => {
  const response = await fetch(url, { headers: { ...headers, accept } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
};

const release = await (await api(`https://api.github.com/repos/${repo}/releases/tags/nightly`))?.json();
if (!release || release.draft || !release.prerelease || !(release.body || "").includes("<!-- nightly-publication:")) {
  console.warn("No complete nightly release: the Flasher will show no builds");
  process.exit(0);
}

const asset = (name) => release.assets.find((a) => a.name === name && a.state === "uploaded");
const download = async (name) => {
  const meta = asset(name);
  if (!meta) throw new Error(`The nightly release has no ${name}`);
  const data = new Uint8Array(await (await api(meta.url, "application/octet-stream")).arrayBuffer());
  const digest = createHash("sha256").update(data).digest("hex");
  if (meta.digest && meta.digest !== `sha256:${digest}`) throw new Error(`${name} does not match the GitHub asset digest`);
  return data;
};

const manifestBytes = await download("manifest.json");
const manifest = parseReleaseManifest(manifestBytes);
if (!manifest.artifacts.length) throw new Error("The nightly manifest lists no supported firmware");

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const artifact of manifest.artifacts) {
  const image = await download(artifact.filename);
  verifyImage(artifact, image);
  await writeFile(join(out, artifact.filename), image);
  console.log(`staged ${artifact.filename} (${image.length} bytes)`);
}
await writeFile(join(out, "manifest.json"), manifestBytes);
console.log(`nightly ${manifest.commit.slice(0, 12)} staged in ${out}`);
