#!/usr/bin/env bash
# Assembles the unified Pages site from the built parts. Usage: scripts/assemble-site.sh OUT_DIR
#   docs/book         -> OUT/docs/      (mdbook build docs)
#   web/console/dist  -> OUT/           (npm run build in web/console: console/ and its app/ assets)
#   web/site          -> OUT/           (landing page, 404, shared assets)
set -euo pipefail

out="${1:?usage: assemble-site.sh OUT_DIR}"
root="$(cd "$(dirname "$0")/.." && pwd)"

for part in docs/book web/console/dist/console web/site; do
  [ -d "$root/$part" ] || { echo "missing $part: build it first" >&2; exit 1; }
done

rm -rf "$out"
mkdir -p "$out/assets"
cp -r "$root/docs/book/." "$out/docs/"
cp -r "$root/web/console/dist/." "$out/"
cp -r "$root/web/site/." "$out/"
cp "$root/docs/images/logo.svg" "$out/assets/logo.svg"
cp "$root/docs/theme/favicon.svg" "$out/assets/favicon.svg"

# Pages sets a short cache lifetime on every file: hash the shared stylesheet so a change is never served stale.
hash="$(sha256sum "$out/assets/site.css" | cut -c1-10)"
mv "$out/assets/site.css" "$out/assets/site.$hash.css"
sha="${GITHUB_SHA:-$(git -C "$root" rev-parse HEAD)}"
for page in index.html 404.html; do
  sed -i "s|/assets/site.css|/assets/site.$hash.css|; s|@BUILD@|build ${sha:0:7}|" "$out/$page"
done

printf '{"commit":"%s","run":"%s"}\n' "$sha" "${GITHUB_RUN_ID:-local}" > "$out/build-info.json"
