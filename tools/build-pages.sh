#!/bin/sh
# Assemble the static demo site (no build step: plain files) into $1.
# Usage: tools/build-pages.sh _site
set -eu
out=${1:?output directory}
root=$(cd "$(dirname "$0")/.." && pwd)
rm -rf "$out"
mkdir -p "$out/engine" "$out/demo"
cp "$root/index.js" "$out/"
cp "$root"/engine/*.js "$root/engine/decoder.wasm" "$out/engine/"
cp "$root/engine/COPYING.LGPLv2.1" "$root/engine/NOTICE.emscripten.txt" "$root/engine/BUILD.txt" "$out/engine/"
cp -R "$root/demo/." "$out/demo/"
mkdir -p "$out/docs"
cp "$root/LICENSE" "$root/THIRD_PARTY_NOTICES.md" "$out/"
cp "$root/docs/licenses.md" "$out/docs/"
cat > "$out/index.html" <<'HTML'
<!doctype html>
<meta charset="utf-8">
<title>LoTSumi</title>
<meta http-equiv="refresh" content="0; url=./demo/">
<a href="./demo/">LoTSumi デモ</a>
HTML
touch "$out/.nojekyll"
