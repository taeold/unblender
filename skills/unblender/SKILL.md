---
name: unblender
description: >-
  Build, light, inspect, and render 3D scenes in unblender.unoci.dev (headless
  Blender 4.3 in WebAssembly with a live Three.js WebGL2 viewport) over WebMCP.
  Use when asked to create or edit a 3D scene in unblender.
---

# unblender workflow

`unblender` runs full **Blender 4.3 `bpy`** in the browser (1 emulated ARM64 CPU, `2 GiB` RAM + `1 GiB` zram) paired with an instant **Three.js WebGL2** preview (`AgX` tone mapping, PBR maps, vertex colors, live lights, HDRI, world background).

## 1. Connect

Every VM-backed tool waits automatically for boot to finish. Two ways to connect:

- **`agent-browser` CLI (easiest for shell-capable agents - WebMCP is on by default, no MCP config needed):**
  ```bash
  agent-browser --headed open https://unblender.unoci.dev/
  agent-browser webmcp list run_bpy --json
  agent-browser webmcp invoke run_bpy --params @scene.json --timeout 60000
  ```
  - Pass multiline `bpy` scripts via `--params @scene.json` instead of shell-escaping JSON.
  - Use `--detach` + `agent-browser webmcp result <id>` for slow Cycles renders.
  - In CLI mode, `snapshot_view` and `read_image` return base64 JSON to stdout. To avoid dumping base64 into context: either call `snapshot_view` with `{"cut": "Hero", "return_image": false}` (or `focus`/`view`) followed by `agent-browser screenshot view.png`, or pipe a contact sheet / Cycles `read_image` straight to a file:
    ```bash
    agent-browser webmcp invoke read_image '{"path":"/work/out/render.png"}' --json \
      | python3 -c 'import sys,json,base64; d=json.load(sys.stdin); open("render.jpg","wb").write(base64.b64decode(d["data"]["output"]["content"][0]["data"]))'
    ```
  - If running via MCP instead of CLI (`agent-browser mcp --tools core,webmcp`), images render natively.

- **`chrome-devtools-mcp`:**
  Open `https://unblender.unoci.dev/` in a visible browser with experimental WebMCP enabled (`npx -y -p chrome-devtools-mcp chrome-devtools start --categoryExperimentalWebmcp --headless=false`). No `--enable-features=WebMCP` Chrome flag is needed on `unblender.unoci.dev`.

## 2. Work in stages (blockout -> light -> detail -> inspect)

1. **Search real assets before hand-modeling props:**
   - Call `search_assets` with `type: "models"`, `"textures"` (876+ Poly Haven CC0 PBR materials), or `"hdris"`. It returns `count: 0` when nothing matches; model dimensions are in meters (`dims_m`).
   - Assets are **two-step**: call `import_asset(id)` first (stages files into `/work/assets/<id>/`), then call `ub.import_asset(...)`, `ub.import_texture(...)`, or `ub.set_hdri(...)` inside `run_bpy`.
   - Prefer `max_dim` alongside `target_height` so wide/low assets (like coffee tables) do not balloon sideways (e.g. `ub.import_asset("WoodenTable_01", name="Desk", target_height=0.75, max_dim=1.5)`).
2. **Block out composition, hero camera, and lighting first:**
   - Set a hero cut with `ub.add_cut("Hero", location, target, lens_mm=38)`.
   - Set an HDRI (`ub.set_hdri("brown_photostudio_01", exposure=0.6)`) or a `bpy.context.scene.world` background color, then add explicit `ub.add_light(...)` (`POINT`, `SPOT`, `SUN`, `AREA`). Adding any scene light replaces the default key rig so your mood owns the frame.
   - Note: `ub.add_box` generates world-scaled box UVs automatically, so `ub.import_texture(...)` works immediately on floors, walls, and desks in both the viewport and Cycles.
3. **Iterate quickly with `export: false` and contact sheets:**
   - Pass `export: false` for camera, cut, HDRI, or light tweaks (`~10 ms`, zero mesh re-export).
   - Unchanged PBR textures are cached in the browser across `run_bpy` updates automatically.
   - Inspect details in one call using `snapshot_view` with `focus` and `views`:
     `{"focus": "Mug", "views": ["hero", "front", "left", "top"]}`
     (returns a compact labeled 2x2 JPEG and preserves the active camera).
   - Use `ub.measure("ObjA", "ObjB")` to check exact mesh overlap (`BVHTree`) and bounding-box gap in meters instead of eyeballing contact.
4. **Add craft, not bloat:**
   - Use `bmesh`, bevels, smooth shading, and vertex colors (`color_attributes` wired to `Base Color` via `ShaderNodeVertexColor`) for custom parts like mugs, handles, and stylized character eyes.
   - Keep `SUBSURF` levels modest (`<= 2`) on 1 emulated CPU.
   - Realistic human faces from primitive spheres rarely look good; prefer stylized silhouettes, Poly Haven props/textures, or user-uploaded `.blend`/`.glb` meshes.
   - Before a risky edit, checkpoint with `bpy.ops.wm.save_as_mainfile("/work/ckpt_v1.blend", compress=False)`. (`undo` rolls back the last `run_bpy` call.)

## 3. Viewport vs Cycles parity

- **Shown live in WebGL2 (`snapshot_view`):** Principled BSDF scalars + PBR maps (`Base Color`, `Roughness`, `Metallic`/ARM, `Normal`, UV tiling), vertex colors/color attributes, `POINT`/`SPOT`/`SUN`/`AREA` lights (up to 4 shadow casters), HDRI, and solid world background, tone-mapped with `AgX`.
- **Cycles-only (flagged in `viewport_warnings`):** Procedural shader nodes (`TEX_NOISE`, `TEX_VORONOI`, `TEX_CHECKER`, etc.), multi-bounce global illumination, emissive meshes acting as area lights (pair glowing fixtures with a real `POINT`/`SPOT` light so the viewport lights nearby surfaces too), and subsurface scattering.
- **No EEVEE/GPU inside the guest.** For a final Cycles CPU still, keep resolution/samples modest (e.g. `640x360` or `960x540`, `16-32` samples with denoising), pass `export: false`, write to `/work/out/render.png` (`bpy.ops.render.render(write_still=True)`), and retrieve it in one call with `read_image("/work/out/render.png")` (this also reveals a **Render** button in the app UI so the user can view and download it). Never chunk base64 through `stdout` (capped at 4,000 chars).

## 4. `ub` helper reference (all units in meters)

- `ub.reset()`
- `ub.import_asset(asset_id, name=None, location=(0,0,0), rotation_deg=(0,0,0), target_height=None, target_width=None, target_depth=None, max_dim=None, scale=1.0)`
- `ub.import_texture(asset_id, name=None, scale=(1,1), rough_scale=1.0, normal_strength=1.0, color_tint=None)`
- `ub.make_material(name, color=(0.8,0.8,0.8), rough=0.45, metal=0.0, emit_col=None, emit_str=0.0, roughness=None, metallic=None)`
- `ub.add_box(name, size, location, rotation_deg=(0,0,0), bevel=0.005, material=None)`
- `ub.add_light(name, type='POINT', location=(0,0,2), target=None, color=(1,1,1), energy=50.0, spot_deg=45.0, spot_blend=0.3, size=0.25)`
- `ub.add_cut(name, location, target, lens_mm=35, start_frame=1, end_frame=48)`
- `ub.set_hdri(asset_id, exposure=1.0, bg_blur=0.04)`
- `ub.measure(name_a, name_b)`
