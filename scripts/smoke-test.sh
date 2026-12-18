#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
URL="${1:-}"
OUT_PNG="${SMOKE_OUT:-/tmp/unblender-smoke.png}"
SHEET_JPG="${SMOKE_SHEET:-/tmp/unblender-smoke-sheet.jpg}"
PORT="${SMOKE_PORT:-4186}"
PREVIEW_PID=""
TMP_DIR="$(mktemp -d /tmp/unblender-smoke.XXXXXX)"

if [ -n "${AGENT_BROWSER_BIN:-}" ]; then
  AB=("$AGENT_BROWSER_BIN")
elif command -v agent-browser >/dev/null 2>&1; then
  AB=(agent-browser)
else
  AB=(npx -y agent-browser)
fi

cleanup() {
  "${AB[@]}" close >/dev/null 2>&1 || true
  if [ -n "$PREVIEW_PID" ]; then
    kill "$PREVIEW_PID" >/dev/null 2>&1 || true
    wait "$PREVIEW_PID" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

if [ -z "$URL" ]; then
  if [ ! -d "$ROOT/dist" ]; then
    echo "dist/ missing; run 'bun run build' first." >&2
    exit 1
  fi
  URL="http://127.0.0.1:${PORT}/"
  (cd "$ROOT" && ./node_modules/.bin/vite preview --host 127.0.0.1 --port "$PORT" --strictPort >"$TMP_DIR/preview.log" 2>&1) &
  PREVIEW_PID=$!
  for _ in $(seq 1 40); do
    if curl -fsS "$URL" >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done
  if ! curl -fsS "$URL" >/dev/null 2>&1; then
    echo "Preview server failed to start:" >&2
    cat "$TMP_DIR/preview.log" >&2 || true
    exit 1
  fi
fi

echo "[1/6] Opening $URL via agent-browser..."
OPEN_OUT=$("${AB[@]}" open "$URL")
echo "$OPEN_OUT" | head -n 16

echo "[2/6] Verifying 7 WebMCP tools..."
LIST_JSON=$("${AB[@]}" webmcp list --json)
python3 - "$LIST_JSON" <<'PY'
import json, sys
data = json.loads(sys.argv[1])
tools = data.get("data", {}).get("tools", [])
names = sorted(t["name"] for t in tools)
expected = ["import_asset", "inspect", "read_image", "run_bpy", "search_assets", "snapshot_view", "undo"]
assert names == expected, f"Expected {expected}, got {names}"
print("  tools OK:", ", ".join(names))
PY

echo "[3/6] Running run_bpy via --params @scene.json..."
cat > "$TMP_DIR/scene.json" <<'JSON'
{
  "code": "ub.reset()\nmat = ub.make_material('Cobalt', color=(0.18, 0.42, 0.78), rough=0.25, metal=0.1)\nwood = ub.make_material('Oak', color=(0.35, 0.21, 0.11), rough=0.45)\nub.add_box('Pedestal', (0.30, 0.30, 0.04), (0, 0, 0.02), bevel=0.006, material=wood)\nbpy.ops.mesh.primitive_ico_sphere_add(subdivisions=3, radius=0.09, location=(0, 0, 0.13))\nobj = bpy.context.active_object\nobj.name = 'Gem'\nobj.data.materials.append(mat)\nbpy.ops.object.shade_smooth()\nub.add_light('Key', type='SPOT', location=(0.45, -0.45, 0.65), target=(0, 0, 0.10), color=(1.0, 0.94, 0.84), energy=28.0, spot_deg=45)\nub.add_light('Rim', type='POINT', location=(-0.38, 0.32, 0.35), color=(0.55, 0.78, 1.0), energy=10.0)\nub.add_cut('Hero', location=(0.38, -0.42, 0.28), target=(0, 0, 0.10), lens_mm=45)\nprint('SMOKE_OK')\n"
}
JSON
RUN_JSON=$("${AB[@]}" webmcp invoke run_bpy --params "@$TMP_DIR/scene.json" --timeout 90000 --json)
python3 - "$RUN_JSON" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
res = d["data"]["output"]
payload = json.loads(res["content"][0]["text"])
assert payload["ok"] is True, payload
assert "SMOKE_OK" in payload.get("stdout", ""), payload
print(f"  run_bpy OK: exec={payload['exec_s']}s export={payload['export_s']}s meshes={payload['mesh_count']}")
PY

echo "[4/6] Testing snapshot_view camera-only mode (return_image: false)..."
FRAME_JSON=$("${AB[@]}" webmcp invoke snapshot_view '{"cut":"Hero","return_image":false}' --timeout 20000 --json)
python3 - "$FRAME_JSON" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
res = d["data"]["output"]
assert res["content"][0]["type"] == "text", res
payload = json.loads(res["content"][0]["text"])
assert payload["ok"] is True and payload.get("active_cut") == "Hero", payload
assert "dataUrl" not in payload, "return_image:false should not return image bytes"
print("  frame-only OK:", payload)
PY

echo "[5/6] Testing snapshot_view contact sheet decode + browser screenshot..."
"${AB[@]}" webmcp invoke snapshot_view '{"views":["hero","front"],"return_image":true}' --timeout 20000 --json \
  | python3 -c 'import sys,json,base64; d=json.load(sys.stdin); b=base64.b64decode(d["data"]["output"]["content"][0]["data"]); assert b[:2]==b"\xff\xd8", "not JPEG"; open(sys.argv[1],"wb").write(b); print(f"  contact sheet OK: {len(b)} bytes -> {sys.argv[1]}")' "$SHEET_JPG"

"${AB[@]}" screenshot "$OUT_PNG"
echo "  screenshot OK: $OUT_PNG"

echo "[6/6] Checking browser errors..."
ERR_OUT=$("${AB[@]}" errors || true)
if [ -n "$(echo "$ERR_OUT" | tr -d '[:space:]')" ] && ! echo "$ERR_OUT" | grep -qi "no errors"; then
  echo "Page errors detected:" >&2
  echo "$ERR_OUT" >&2
  exit 1
fi
echo "Smoke test PASSED."
