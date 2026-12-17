import { fetchAssetFiles, searchAssets } from "./assets";
import type { SceneMeta, UnblenderViewport } from "./viewport";

export interface UnblenderBridge {
  rpc: (payload: Record<string, unknown>) => Promise<any>;
  writeGuestFile: (guestPath: string, bytes: Uint8Array) => Promise<void>;
  readGuestFile: (guestPath: string) => Promise<Uint8Array>;
  viewport: UnblenderViewport;
  onSceneUpdated: (meta: SceneMeta, hasScene: boolean) => void;
  setStatus: (state: "ready" | "busy" | "err", text: string, detail?: string) => void;
}

export function registerUnblenderWebMcp(bridge: UnblenderBridge) {
  const imported = new Set<string>();

  const tools = [
    {
      name: "inspect",
      description: "Inspect the current Blender scene graph (objects, world bounds, sizes, cameras, cuts, rigged armatures, and staged assets).",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        const res = await bridge.rpc({ op: "inspect" });
        return { ...res, imported_assets: [...imported] };
      },
    },
    {
      name: "search_assets",
      description: "Search 522 Poly Haven CC0 3D models, 1,004 HDRIs, and rigged Mixamo humanoids.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords, e.g. 'office desk', 'lamp', 'human', 'room'" },
          type: { type: "string", enum: ["all", "models", "hdris", "humans"] },
          limit: { type: "number" },
        },
        required: ["query"],
      },
      execute: async (args: { query: string; type?: "all" | "models" | "hdris" | "humans"; limit?: number }) => {
        const results = await searchAssets(args.query, args.type || "all", args.limit || 12);
        return { ok: true, count: results.length, results };
      },
    },
    {
      name: "import_asset",
      description: "Download a Poly Haven 1k PBR model, HDRI, or rigged humanoid directly into /work/assets/<id>/ inside Blender.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      execute: async (args: { id: string }) => {
        bridge.setStatus("busy", `Importing ${args.id}…`);
        try {
          const asset = await fetchAssetFiles(args.id);
          if (!imported.has(args.id)) {
            for (const f of asset.files) {
              await bridge.writeGuestFile(`/work/assets/${args.id}/${f.relPath}`, f.bytes);
            }
            imported.add(args.id);
          }
          bridge.setStatus("ready", "Blender 4.3 · Ready");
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
          bridge.setStatus("ready", "Blender 4.3 · Ready");
          throw err;
        }
      },
    },
    {
      name: "run_bpy",
      description:
        "Execute Python bpy code inside the live warm Blender 4.3 daemon (with preloaded bpy, bmesh, np, ub helpers: ub.reset, ub.import_asset, ub.list_bones, ub.clear_animations, ub.pose_bone, ub.aim_bone, ub.add_cut, ub.set_hdri, ub.make_material, ub.add_box). Auto-exports scene.glb and hot-reloads the 60fps WebGL viewport.",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string", description: "Python bpy script to execute" },
          export: { type: "boolean", description: "Re-export .glb and refresh viewport (default true; set false for camera/cut-only tweaks)" },
        },
        required: ["code"],
      },
      execute: async (args: { code: string; export?: boolean }) => {
        bridge.setStatus("busy", "Running bpy…");
        try {
          const res = await bridge.rpc({ op: "run_bpy", code: args.code, export: args.export !== false });
          if (!res.ok) {
            const msg = String(res.error || "bpy execution failed").trim();
            const short = msg.split("\n").pop()?.slice(0, 72) || "bpy error";
            console.error("[unblender] run_bpy failed:\n" + msg);
            bridge.setStatus("err", short, msg);
            return res;
          }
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
          const totalS = Number(((res.exec_s ?? 0) + (res.export_s ?? 0)).toFixed(2));
          bridge.setStatus("ready", `Blender 4.3 · ${totalS}s`);
          return res;
        } catch (err: any) {
          const msg = String(err?.message || err || "bpy error");
          console.error("[unblender] run_bpy exception:", err);
          bridge.setStatus("err", msg.slice(0, 72), String(err?.stack || msg));
          throw err;
        }
      },
    },
    {
      name: "snapshot_view",
      description: "Capture an instant WebGL2 PBR screenshot of the live 3D viewport from any named cut or preset angle.",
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
        const dataUrl = bridge.viewport.snapshotDataUrl();
        return { ok: true, mimeType: "image/png", dataUrl };
      },
    },
    {
      name: "undo",
      description: "Undo the previous run_bpy call and reload the previous scene.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        const res = await bridge.rpc({ op: "undo" });
        if (res.ok && res.ubm_bytes > 0) {
          const ubm = await bridge.readGuestFile("/work/out/scene.ubm");
          await bridge.viewport.loadUbm(ubm, res.scene || {});
          bridge.onSceneUpdated(res.scene || {}, true);
        } else if (res.ok && res.glb_bytes > 0) {
          const glb = await bridge.readGuestFile("/work/out/scene.glb");
          await bridge.viewport.loadGlb(glb, res.scene || {});
          bridge.onSceneUpdated(res.scene || {}, true);
        }
        return res;
      },
    },
  ];

  // Register silently on Chrome WebMCP (document.modelContext) if present
  const mc = (navigator as any).modelContext || (document as any).modelContext;
  if (mc && typeof mc.registerTool === "function") {
    for (const t of tools) {
      try {
        mc.registerTool({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          execute: async (input: any) => {
            const out = await t.execute(input || {});
            return { content: [{ type: "text", text: JSON.stringify(out) }] };
          },
        });
      } catch (e) {
        console.warn("[webmcp] registerTool failed:", t.name, e);
      }
    }
  }

  // Also expose cleanly on window.__unblender for local testing & benchmarking
  const api: Record<string, (args?: any) => Promise<any>> = {};
  for (const t of tools) api[t.name] = (a) => t.execute(a || {});
  (window as any).__unblender = api;
  return api;
}
