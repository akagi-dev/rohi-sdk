#!/usr/bin/env bash
# Assembles the unified Pages site from the built parts. Usage: scripts/assemble-site.sh OUT_DIR
#   docs/book         -> OUT/docs/      (mdbook build docs)
#   web/flasher/dist  -> OUT/flasher/   (npm run build in web/flasher)
#   web/console/dist  -> OUT/console/   (npm run build in web/console)
#   web/site          -> OUT/           (landing page, 404, shared assets)
set -euo pipefail

out="${1:?usage: assemble-site.sh OUT_DIR}"
root="$(cd "$(dirname "$0")/.." && pwd)"

for part in docs/book web/flasher/dist web/console/dist web/site; do
  [ -d "$root/$part" ] || { echo "missing $part: build it first" >&2; exit 1; }
done

rm -rf "$out"
mkdir -p "$out/assets"
cp -r "$root/docs/book/." "$out/docs/"
mkdir -p "$out/flasher" "$out/console"
cp -r "$root/web/flasher/dist/." "$out/flasher/"
cp -r "$root/web/console/dist/." "$out/console/"
cp -r "$root/web/site/." "$out/"
cp "$root/docs/images/robo-hw-logo-white.png" "$out/assets/logo.png"

# Pages sets a short cache lifetime on every file: hash the shared stylesheet so a change is never served stale.
hash="$(sha256sum "$out/assets/site.css" | cut -c1-10)"
mv "$out/assets/site.css" "$out/assets/site.$hash.css"
sha="${GITHUB_SHA:-$(git -C "$root" rev-parse HEAD)}"
for page in index.html 404.html; do
  sed -i "s|/assets/site.css|/assets/site.$hash.css|; s|@BUILD@|build ${sha:0:7}|" "$out/$page"
done

printf '{"commit":"%s","run":"%s"}\n' "$sha" "${GITHUB_RUN_ID:-local}" > "$out/build-info.json"
