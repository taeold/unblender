import type { AgentToolEvent } from "./activity";
import { fetchAssetFiles, searchAssets } from "./assets";
import type { SceneMeta, UnblenderViewport } from "./viewport";

const MAX_READ_IMAGE_BYTES = 16 * 1024 * 1024;
const INLINE_REENCODE_BYTES = 512 * 1024;

function detectImageMime(bytes: Uint8Array, path: string): string | null {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return null;
}

function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:${mimeType};base64,${btoa(bin)}`;
}

export interface UnblenderBridge {
  waitReady: () => Promise<void>;
  rpc: (payload: Record<string, unknown>) => Promise<any>;
  writeGuestFile: (guestPath: string, bytes: Uint8Array) => Promise<void>;
  readGuestFile: (guestPath: string) => Promise<Uint8Array>;
  viewport: UnblenderViewport;
  onSceneUpdated: (meta: SceneMeta, hasScene: boolean, label?: string) => void;
  onViewChanged: (activeCut: string | null) => void;
  onAgentActivity: () => void;
  onToolEvent?: (ev: AgentToolEvent) => void;
  onImageRead: (img: { path: string; dataUrl: string; mimeType: string }) => void;
  setStatus: (state: "ready" | "busy" | "err", text: string) => void;
  getIdleLabel: () => string;
}

export function registerUnblenderWebMcp(bridge: UnblenderBridge) {
  const imported = new Set<string>();
  let nextEventId = 1;

  async function applySceneResult(res: any, label?: string): Promise<void> {
    if (res.ubm_bytes > 0) {
      const ubm = await bridge.readGuestFile("/work/out/scene.ubm");
      await bridge.viewport.loadUbm(ubm, res.scene || {});
      bridge.onSceneUpdated(res.scene || {}, true, label);
    } else if (res.glb_bytes > 0) {
      const glb = await bridge.readGuestFile("/work/out/scene.glb");
      await bridge.viewport.loadGlb(glb, res.scene || {});
      bridge.onSceneUpdated(res.scene || {}, true, label);
    } else if (res.scene) {
      await bridge.viewport.updateMeta(res.scene);
      bridge.onSceneUpdated(res.scene, bridge.viewport.hasLoadedScene(), label);
    }
  }

  const tools = [
    {
      name: "inspect",
      description: "Inspect the current Blender scene graph (objects, world bounds, sizes, cuts, and staged assets).",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        await bridge.waitReady();
        const res = await bridge.rpc({ op: "inspect" });
        return { ...res, imported_assets: [...imported] };
      },
    },
    {
      name: "search_assets",
      description:
        "Search Poly Haven CC0 3D models, PBR textures/materials (876+), and HDRIs. Returns count: 0 when nothing matches; model dimensions are in meters (dims_m).",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords, e.g. 'desk', 'lamp', 'oak', 'fabric', 'studio'" },
          type: { type: "string", enum: ["all", "models", "textures", "hdris"] },
          limit: { type: "number" },
        },
        required: ["query"],
      },
      execute: async (args: { query: string; type?: "all" | "models" | "textures" | "hdris"; limit?: number }) => {
        const results = await searchAssets(args.query, args.type || "all", args.limit || 12);
        return { ok: true, count: results.length, results };
      },
    },
    {
      name: "import_asset",
      description:
        "Stage a Poly Haven 1k model, PBR texture, or HDRI into Blender before calling ub.import_asset, ub.import_texture, or ub.set_hdri in run_bpy.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      execute: async (args: { id: string }) => {
        await bridge.waitReady();
        bridge.setStatus("busy", "Importing…");
        try {
          const asset = await fetchAssetFiles(args.id);
          if (!imported.has(args.id)) {
            if (!/^[A-Za-z0-9._-]+$/.test(args.id) || args.id.includes("..")) {
              throw new Error(`Invalid asset id: ${args.id}`);
            }
            for (const f of asset.files) {
              const rel = String(f.relPath || "");
              if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.split("/").some((seg) => seg === "..") || rel.includes("\0")) {
                throw new Error(`Unsafe asset file path: ${rel}`);
              }
              await bridge.writeGuestFile(`/work/assets/${args.id}/${rel}`, f.bytes);
            }
            imported.add(args.id);
          }
          bridge.setStatus("ready", bridge.getIdleLabel());
          const usage =
            asset.type === "hdri"
              ? `ub.set_hdri("${asset.id}", exposure=1.0)`
              : asset.type === "texture"
                ? `mat = ub.import_texture("${asset.id}", scale=(1,1))`
                : `ub.import_asset("${asset.id}", location=(0,0,0))`;
          return {
            ok: true,
            id: asset.id,
            type: asset.type,
            files: asset.files.map((f) => f.relPath),
            usage,
          };
        } catch (err) {
          console.error("[unblender] import_asset failed:", args.id, err);
          bridge.setStatus("err", "Couldn't import asset.");
          throw err;
        }
      },
    },
    {
      name: "run_bpy",
      description:
        "Execute Python in full Blender 4.3 bpy (Geometry Nodes, bmesh, modifiers, PBR, Cycles CPU). Preloaded: bpy, bmesh, np, ub. Inspect full schema for ub.* helpers. Runs in WASM (1 CPU, 2 GiB RAM + 1 GiB zram): supports vertex colors, rigging, keyframes, and glTF/OBJ import. Viewport preview (snapshot_view) is instant WebGL2 with AgX tone mapping, Principled BSDF PBR maps (base color, roughness, metallic, normal, UV tiling), vertex colors/color attributes, HDRI/world background, and live bpy.data.lights (POINT/SPOT/SUN/AREA with shadows; adding any scene light replaces the default key rig). Emissive meshes glow but don't bounce light in WebGL2; procedural shader nodes only render in Cycles (viewport_warnings flags them). No EEVEE/GPU inside the guest; Cycles CPU (bpy.ops.render.render(write_still=True)) works for low-res/low-sample final stills (ub.set_hdri also wires the Blender world shader) - save to /work/out/*.png with export: false and retrieve via read_image (stdout is capped at 4,000 chars). Two-step assets: call import_asset(id) first, then ub.import_asset(...), ub.import_texture(...), or ub.set_hdri(...). Helpers (meters): ub.reset(), ub.import_asset(asset_id, name=None, location=(0,0,0), rotation_deg=(0,0,0), target_height=None, target_width=None, target_depth=None, max_dim=None, scale=1.0), ub.import_texture(asset_id, name=None, scale=(1,1), rough_scale=1.0, normal_strength=1.0, color_tint=None), ub.add_light(name, type='POINT', location=(0,0,2), target=None, color=(1,1,1), energy=50.0, spot_deg=45.0, spot_blend=0.3, size=0.25), ub.add_cut(name, location, target, lens_mm=35, start_frame=1, end_frame=48), ub.set_hdri(asset_id, exposure=1.0, bg_blur=0.04), ub.make_material(name, color=(0.8,0.8,0.8), rough=0.45, metal=0.0, emit_col=None, emit_str=0.0, roughness=None, metallic=None), ub.add_box(name, size, location, rotation_deg=(0,0,0), bevel=0.005, material=None), ub.measure(name_a, name_b).",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string", description: "Python bpy script to execute" },
          export: { type: "boolean", description: "Refresh viewport mesh preview (default true; set false for camera/cut/HDRI/light tweaks or Cycles renders)" },
        },
        required: ["code"],
      },
      execute: async (args: { code: string; export?: boolean }) => {
        await bridge.waitReady();
        bridge.setStatus("busy", "Updating…");
        try {
          const res = await bridge.rpc({ op: "run_bpy", code: args.code, export: args.export !== false });
          if (!res.ok) {
            console.error("[unblender] run_bpy failed:\n" + String(res.error || ""));
            bridge.setStatus("err", "Couldn't update scene.");
            return res;
          }
          const nextLabel = /\bub\.reset\s*\(/.test(args.code) || bridge.getIdleLabel() === "Sample" ? "Scene" : undefined;
          await applySceneResult(res, nextLabel);
          console.log("[unblender] run_bpy:", { exec_s: res.exec_s, export_s: res.export_s, ubm_bytes: res.ubm_bytes });
          bridge.setStatus("ready", bridge.getIdleLabel());
          return res;
        } catch (err) {
          console.error("[unblender] run_bpy exception:", err);
          bridge.setStatus("err", "Couldn't update scene.");
          throw err;
        }
      },
    },
    {
      name: "snapshot_view",
      description:
        "Frame a cut/angle/`focus` object and return a compact JPEG (or multi-view `views` sheet). Set `return_image: false` to only aim the viewport for screenshots.",
      inputSchema: {
        type: "object",
        properties: {
          cut: { type: "string" },
          view: { type: "string", enum: ["hero", "front", "back", "left", "right", "top"] },
          focus: { type: "string", description: "Optional object or imported-asset name to frame tightly" },
          views: {
            type: "array",
            items: { type: "string" },
            description: "Optional list of up to 6 preset angles or cut names rendered as a labeled contact sheet (preserves active camera)",
          },
          frame: { type: "number" },
          return_image: {
            type: "boolean",
            description: "Return inline JPEG bytes (default true). Set false to only aim the viewport camera before taking a browser screenshot.",
          },
        },
      },
      execute: async (args: {
        cut?: string;
        view?: "hero" | "front" | "back" | "left" | "right" | "top";
        focus?: string;
        views?: string[];
        frame?: number;
        return_image?: boolean;
      }) => {
        if (args?.return_image !== false && Array.isArray(args?.views) && args.views.length > 0) {
          const { dataUrl, focusFound } = bridge.viewport.snapshotContactSheet(args.views, {
            focus: args.focus,
            frame: args.frame,
            maxWidth: 960,
            quality: 0.82,
          });
          return {
            ok: true,
            mimeType: "image/jpeg",
            dataUrl,
            ...(args.focus && !focusFound ? { warning: `Focus object '${args.focus}' not found; framed full scene.` } : {}),
          };
        }
        const { focusFound } = bridge.viewport.setView(args || {});
        const activeCut = bridge.viewport.getActiveCut();
        bridge.onViewChanged(activeCut);
        if (args?.return_image === false) {
          return {
            ok: true,
            active_cut: activeCut,
            ...(args?.focus && !focusFound ? { warning: `Focus object '${args.focus}' not found; framed full scene.` } : {}),
          };
        }
        const dataUrl = bridge.viewport.snapshotDataUrl({ maxWidth: 960, quality: 0.82 });
        return {
          ok: true,
          mimeType: "image/jpeg",
          dataUrl,
          ...(args?.focus && !focusFound ? { warning: `Focus object '${args.focus}' not found; framed full scene.` } : {}),
        };
      },
    },
    {
      name: "read_image",
      description:
        "Read a PNG/JPEG/WebP written in Blender (e.g. /work/out/render.png) as an image (no stdout base64 chunking). Resizes >max_width or >512 KB to JPEG.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute guest path under /work/ or /tmp/ (e.g. '/work/out/render.png')" },
          max_width: { type: "number", description: "Optional max width in pixels (default 1280)" },
        },
        required: ["path"],
      },
      execute: async (args: { path: string; max_width?: number }) => {
        const p = String(args.path || "").trim();
        if ((!p.startsWith("/work/") && !p.startsWith("/tmp/")) || p.includes("..") || p.includes("\0")) {
          throw new Error("Path must be under /work/ or /tmp/ without '..'.");
        }
        await bridge.waitReady();
        const bytes = await bridge.readGuestFile(p);
        if (bytes.byteLength === 0) throw new Error(`File is empty or missing: ${p}`);
        if (bytes.byteLength > MAX_READ_IMAGE_BYTES) {
          throw new Error(`Image exceeds ${MAX_READ_IMAGE_BYTES / (1024 * 1024)} MiB limit (${bytes.byteLength} bytes).`);
        }
        const mime = detectImageMime(bytes, p);
        if (!mime) throw new Error(`Unsupported image format (expected PNG, JPEG, or WebP): ${p}`);
        const maxW = args.max_width && args.max_width > 0 ? Math.round(args.max_width) : 1280;
        const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mime });
        let out: { ok: true; path: string; mimeType: string; width?: number; height?: number; dataUrl: string };
        if (typeof createImageBitmap === "function") {
          const bmp = await createImageBitmap(blob);
          try {
            const { width, height } = bmp;
            if (width > maxW || bytes.byteLength > INLINE_REENCODE_BYTES) {
              const scale = width > maxW ? maxW / width : 1;
              const tmp = document.createElement("canvas");
              tmp.width = Math.max(1, Math.round(width * scale));
              tmp.height = Math.max(1, Math.round(height * scale));
              const ctx = tmp.getContext("2d");
              if (ctx) {
                ctx.drawImage(bmp, 0, 0, tmp.width, tmp.height);
                out = { ok: true, path: p, mimeType: "image/jpeg", width: tmp.width, height: tmp.height, dataUrl: tmp.toDataURL("image/jpeg", 0.88) };
              } else {
                out = { ok: true, path: p, mimeType: mime, width, height, dataUrl: bytesToDataUrl(bytes, mime) };
              }
            } else {
              out = { ok: true, path: p, mimeType: mime, width, height, dataUrl: bytesToDataUrl(bytes, mime) };
            }
          } finally {
            bmp.close();
          }
        } else {
          out = { ok: true, path: p, mimeType: mime, dataUrl: bytesToDataUrl(bytes, mime) };
        }
        bridge.onImageRead({ path: p, dataUrl: out.dataUrl, mimeType: out.mimeType });
        return out;
      },
    },
    {
      name: "undo",
      description: "Undo the previous run_bpy call and reload the previous scene.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        await bridge.waitReady();
        const res = await bridge.rpc({ op: "undo" });
        if (res.ok) await applySceneResult(res);
        return res;
      },
    },
  ];

  // Register on Chrome's WebMCP API (document.modelContext; fallback to navigator.modelContext)
  const mc = (document as any).modelContext ?? (navigator as any).modelContext;
  if (mc && typeof mc.registerTool === "function") {
    for (const t of tools) {
      try {
        mc.registerTool({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          execute: async (input: any) => {
            const args = input && typeof input === "object" ? input : {};
            const id = nextEventId++;
            const t0 = performance.now();
            bridge.onAgentActivity();
            bridge.onToolEvent?.({ phase: "start", id, tool: t.name, args });
            let out: any;
            try {
              out = await t.execute(args);
            } catch (err) {
              bridge.onToolEvent?.({
                phase: "end",
                id,
                tool: t.name,
                args,
                ok: false,
                durationMs: performance.now() - t0,
                error: err instanceof Error ? err.message : String(err),
              });
              throw err;
            }
            const ok = !(out && typeof out === "object" && out.ok === false);
            bridge.onToolEvent?.({
              phase: "end",
              id,
              tool: t.name,
              args,
              ok,
              durationMs: performance.now() - t0,
              result: out,
              error: ok ? undefined : String(out?.error || "Failed"),
            });
            if ((t.name === "snapshot_view" || t.name === "read_image") && typeof out?.dataUrl === "string") {
              const base64 = out.dataUrl.replace(/^data:image\/[a-z0-9.+-]+;base64,/, "");
              const content: Array<Record<string, string>> = [
                { type: "image", data: base64, mimeType: out.mimeType || "image/jpeg" },
              ];
              if (typeof out.warning === "string") content.push({ type: "text", text: out.warning });
              return { content };
            }
            return { content: [{ type: "text", text: JSON.stringify(out) }] };
          },
        });
      } catch (e) {
        console.warn("[webmcp] registerTool failed:", t.name, e);
      }
    }
    console.log(`[webmcp] registered ${tools.length} tools on modelContext`);
  }

  // Expose cleanly on window.__unblender for automated testing
  const api: Record<string, (args?: any) => Promise<any>> = {};
  for (const t of tools) api[t.name] = (a) => t.execute(a || {});
  (window as any).__unblender = api;
  return api;
}
