import { fetchAssetFiles, searchAssets } from "./assets";
import type { SceneMeta, UnblenderViewport } from "./viewport";

export interface UnblenderBridge {
  waitReady: () => Promise<void>;
  rpc: (payload: Record<string, unknown>) => Promise<any>;
  writeGuestFile: (guestPath: string, bytes: Uint8Array) => Promise<void>;
  readGuestFile: (guestPath: string) => Promise<Uint8Array>;
  viewport: UnblenderViewport;
  onSceneUpdated: (meta: SceneMeta, hasScene: boolean, label?: string) => void;
  onViewChanged: (activeCut: string | null) => void;
  onAgentActivity: () => void;
  setStatus: (state: "ready" | "busy" | "err", text: string) => void;
  getIdleLabel: () => string;
}

export function registerUnblenderWebMcp(bridge: UnblenderBridge) {
  const imported = new Set<string>();

  async function applySceneResult(res: any): Promise<void> {
    if (res.ubm_bytes > 0) {
      const ubm = await bridge.readGuestFile("/work/out/scene.ubm");
      await bridge.viewport.loadUbm(ubm, res.scene || {});
      bridge.onSceneUpdated(res.scene || {}, true);
    } else if (res.glb_bytes > 0) {
      const glb = await bridge.readGuestFile("/work/out/scene.glb");
      await bridge.viewport.loadGlb(glb, res.scene || {});
      bridge.onSceneUpdated(res.scene || {}, true);
    } else if (res.scene) {
      await bridge.viewport.updateMeta(res.scene);
      bridge.onSceneUpdated(res.scene, bridge.viewport.hasLoadedScene());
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
      description: "Search Poly Haven CC0 3D models and HDRIs. Returns count: 0 when nothing matches; model dimensions are in meters (dims_m).",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords, e.g. 'desk', 'lamp', 'mug', 'studio'" },
          type: { type: "string", enum: ["all", "models", "hdris"] },
          limit: { type: "number" },
        },
        required: ["query"],
      },
      execute: async (args: { query: string; type?: "all" | "models" | "hdris"; limit?: number }) => {
        const results = await searchAssets(args.query, args.type || "all", args.limit || 12);
        return { ok: true, count: results.length, results };
      },
    },
    {
      name: "import_asset",
      description:
        "Stage a Poly Haven 1k PBR model or HDRI into Blender (required BEFORE calling ub.import_asset(id) or ub.set_hdri(id) inside run_bpy).",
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
            for (const f of asset.files) {
              await bridge.writeGuestFile(`/work/assets/${args.id}/${f.relPath}`, f.bytes);
            }
            imported.add(args.id);
          }
          bridge.setStatus("ready", bridge.getIdleLabel());
          return {
            ok: true,
            id: asset.id,
            type: asset.type,
            files: asset.files.map((f) => f.relPath),
            usage:
              asset.type === "hdri"
                ? `ub.set_hdri("${asset.id}", exposure=1.0)`
                : `ub.import_asset("${asset.id}", location=(0,0,0))`,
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
        "Execute Python bpy code in the warm Blender 4.3 daemon (preloaded: bpy, bmesh, np, ub). Two-step assets: call import_asset(id) first, then ub.import_asset(...) or ub.set_hdri(...). Helpers (meters): ub.reset(), ub.import_asset(asset_id, name=None, location=(0,0,0), rotation_deg=(0,0,0), target_height=None, scale=1.0), ub.add_cut(name, location, target, lens_mm=35, start_frame=1, end_frame=48), ub.set_hdri(asset_id, exposure=1.0, bg_blur=0.04), ub.make_material(name, color=(0.8,0.8,0.8), rough=0.45, metal=0.0, emit_col=None, emit_str=0.0), ub.add_box(name, size, location, rotation_deg=(0,0,0), bevel=0.005, material=None). Streams a binary mesh preview to the viewport automatically.",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string", description: "Python bpy script to execute" },
          export: { type: "boolean", description: "Refresh mesh preview (default true; set false for camera/cut/HDRI-only tweaks)" },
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
          await applySceneResult(res);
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
        "Move the viewport camera to a named cut or preset angle and return a compact JPEG preview (max 960px wide). Use take_screenshot instead if you need a full-resolution PNG saved to a file.",
      inputSchema: {
        type: "object",
        properties: {
          cut: { type: "string" },
          view: { type: "string", enum: ["hero", "front", "back", "left", "right", "top"] },
          frame: { type: "number" },
        },
      },
      execute: async (args: { cut?: string; view?: "hero" | "front" | "back" | "left" | "right" | "top"; frame?: number }) => {
        bridge.viewport.setView(args || {});
        bridge.onViewChanged(bridge.viewport.getActiveCut());
        const dataUrl = bridge.viewport.snapshotDataUrl({ maxWidth: 960, quality: 0.82 });
        return { ok: true, mimeType: "image/jpeg", dataUrl };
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
            bridge.onAgentActivity();
            const out: any = await t.execute(input || {});
            if (t.name === "snapshot_view" && typeof out?.dataUrl === "string") {
              const base64 = out.dataUrl.replace(/^data:image\/[a-z]+;base64,/, "");
              return { content: [{ type: "image", data: base64, mimeType: out.mimeType || "image/jpeg" }] };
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
