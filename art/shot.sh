#!/usr/bin/env bash
# Screenshot art/viewer.html in headless Chrome (software WebGL). Needs the repo root served on 127.0.0.1:8123.
# Usage: art/shot.sh <out.png> <width> <height> '<query string>'
set -euo pipefail
google-chrome --headless=new --use-angle=swiftshader --enable-unsafe-swiftshader --hide-scrollbars \
  --user-data-dir="$(mktemp -d)" --window-size="$2,$3" --virtual-time-budget=15000 \
  --screenshot="$1" "http://127.0.0.1:8123/art/viewer.html?$4" 2>/dev/null
