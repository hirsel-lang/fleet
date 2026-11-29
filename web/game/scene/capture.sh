#!/bin/sh
# Serve web/ on loopback, run capture.js in headless Chromium, save PNGs and numbers to shots/.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
web=$(cd "$here/../.." && pwd)
shots="$here/../shots"
tmp=${TMPDIR:-/tmp}/harbour-capture.$$
mkdir -p "$tmp" "$shots"
python3 -m http.server 8712 --bind 127.0.0.1 --directory "$web" >"$tmp/http.log" 2>&1 &
srv=$!
trap 'kill $srv 2>/dev/null; rm -rf "$tmp"' EXIT
cat >"$tmp/pw.json" <<'JSON'
{"browser":{"browserName":"chromium","launchOptions":{"headless":true,"chromiumSandbox":false,"args":["--ignore-gpu-blocklist","--use-angle=vulkan","--enable-features=Vulkan"]}}}
JSON
s=harbour-capture-$$
playwright-cli -s=$s open --config="$tmp/pw.json" about:blank >/dev/null
playwright-cli -s=$s --raw run-code --filename="$here/capture.js" >"$tmp/out.json"
playwright-cli -s=$s close >/dev/null
python3 - "$tmp/out.json" "$shots" <<'PY'
import base64, json, sys
raw = open(sys.argv[1]).read().strip()
data = json.loads(json.loads(raw) if raw.startswith('"') else raw)
for name, b64 in data.pop('shots').items():
    open(f"{sys.argv[2]}/{name}.png", 'wb').write(base64.b64decode(b64))
open(f"{sys.argv[2]}/capture.json", 'w').write(json.dumps(data, indent=2) + '\n')
print(json.dumps(data, indent=2))
PY
