import "./style.css";
import { autoMemoryMiB, createKernel, decodeSnapshot, type KernelHandle } from "unkernel/web";
import { createActivityPanel } from "./activity";
import { UnblenderViewport, type SceneMeta } from "./viewport";
import { registerUnblenderWebMcp } from "./webmcp";
import pinnedSnapshot from "./snapshot.json";

const DISTRO_URL = (import.meta.env.VITE_DISTRO_URL as string | undefined) || pinnedSnapshot.bootUrl;
const SNAP_URL = (import.meta.env.VITE_SNAPSHOT_URL as string | undefined) || "/blender-warm.snap";
const SNAP_MEM_MIB = pinnedSnapshot.memoryMiB;
const SNAP_KEY = pinnedSnapshot.snapKey;
const SNAP_ETAG = pinnedSnapshot.etag;
const POPOVER_KEY = "unblender.popoverDismissed";

const SAMPLE_META: SceneMeta = {
  frame_range: [1, 120],
  fps: 24,
  cuts: [
    { name: "Wide", location: [2.1, -4.3, 1.85], target: [0, 0, 0.62], lens_mm: 38, start_frame: 1, end_frame: 60 },
    { name: "Close-up", location: [0.95, -2.85, 1.25], target: [0, 0, 0.82], lens_mm: 52, start_frame: 61, end_frame: 120 },
  ],
};

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const statusDot = document.getElementById("status-dot") as HTMLElement;
const statusText = document.getElementById("status-text") as HTMLElement;
const cutSelect = document.getElementById("cut-select") as HTMLSelectElement;
const btnPlay = document.getElementById("btn-play") as HTMLButtonElement;
const btnRender = document.getElementById("btn-render") as HTMLButtonElement;
const renderModal = document.getElementById("render-modal") as HTMLElement;
const renderName = document.getElementById("render-name") as HTMLElement;
const renderStage = document.getElementById("render-stage") as HTMLElement;
const btnRenderDl = document.getElementById("btn-render-dl") as HTMLAnchorElement;
const btnRenderClose = document.getElementById("btn-render-close") as HTMLButtonElement;
const btnSample = document.getElementById("btn-sample") as HTMLButtonElement;
const btnOpen = document.getElementById("btn-open") as HTMLButtonElement;
const downloadWrap = document.getElementById("download-wrap") as HTMLElement;
const btnDownload = document.getElementById("btn-download") as HTMLButtonElement;
const downloadMenu = document.getElementById("download-menu") as HTMLElement;
const btnDlGlb = document.getElementById("btn-dl-glb") as HTMLButtonElement;
const btnDlBlend = document.getElementById("btn-dl-blend") as HTMLButtonElement;
const btnReset = document.getElementById("btn-reset") as HTMLButtonElement;
const fileInput = document.getElementById("file-input") as HTMLInputElement;

const agentPopover = document.getElementById("agent-popover") as HTMLElement;
const btnPopoverClose = document.getElementById("btn-popover-close") as HTMLButtonElement;
const agentPromptText = document.getElementById("agent-prompt-text") as HTMLElement;
const btnCopyPrompt = document.getElementById("btn-copy-prompt") as HTMLButtonElement;
const copyLabel = document.getElementById("copy-label") as HTMLElement;
const btnAgentInfo = document.getElementById("btn-agent-info") as HTMLButtonElement;

const overlay = document.getElementById("overlay") as HTMLElement;
const hudTop = document.querySelector(".hud-top") as HTMLElement | null;
const activityPanelEl = document.getElementById("activity-panel") as HTMLElement;
const activityPanel = createActivityPanel({
  panel: activityPanelEl,
  toggle: document.getElementById("activity-toggle") as HTMLButtonElement,
  headIcon: document.getElementById("activity-head-icon") as HTMLElement,
  count: document.getElementById("activity-count") as HTMLElement,
  list: document.getElementById("activity-list") as HTMLOListElement,
});
if (hudTop && typeof ResizeObserver === "function") {
  new ResizeObserver(() => {
    const rect = hudTop.getBoundingClientRect();
    if (rect.height > 0) activityPanelEl.style.setProperty("--activity-top", `${Math.ceil(rect.bottom + 8)}px`);
  }).observe(hudTop);
}
const overlayTitle = document.getElementById("overlay-title") as HTMLElement;
const overlayText = document.getElementById("overlay-text") as HTMLElement;
const progressTrack = document.getElementById("progress-track") as HTMLElement;
const btnRetry = document.getElementById("btn-retry") as HTMLButtonElement;

let viewportInst: UnblenderViewport | null = null;
function ensureViewport(): UnblenderViewport {
  return (viewportInst ??= new UnblenderViewport(canvas));
}
// Defer WebGL2 context + RoomEnvironment PMREM shader compilation past initial load
// so DOMContentLoaded/window.load fire immediately (especially on software WebGL).
const viewport = new Proxy({} as UnblenderViewport, {
  get(_t, prop) {
    const inst = ensureViewport();
    const val = (inst as any)[prop];
    return typeof val === "function" ? val.bind(inst) : val;
  },
});
let vm: KernelHandle | null = null;
let bootPromise: Promise<void> = Promise.resolve();
let hasScene = false;
let hasAnimations = false;
let sceneLabel = "Ready";
let activeMemMiB = SNAP_MEM_MIB;
let agentActive = false;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const pageUrl = `${window.location.origin}${window.location.pathname}`;
const promptString = `Open ${pageUrl} in a visible browser with Chrome DevTools MCP (experimental WebMCP enabled; if not installed, use npx -y -p chrome-devtools-mcp chrome-devtools) and use its WebMCP tools to build a cozy desk with a lamp and coffee mug.`;
agentPromptText.textContent = promptString;

function showPopover(visible: boolean) {
  agentPopover.hidden = !visible;
  btnAgentInfo.hidden = visible;
  try {
    if (visible) sessionStorage.removeItem(POPOVER_KEY);
    else sessionStorage.setItem(POPOVER_KEY, "1");
  } catch {}
}

function revealPopoverAfterBoot() {
  let dismissed = agentActive || Boolean(navigator.webdriver);
  if (!dismissed) {
    try {
      dismissed = sessionStorage.getItem(POPOVER_KEY) === "1";
    } catch {}
  }
  showPopover(!dismissed);
}

btnPopoverClose.addEventListener("click", () => showPopover(false));
btnAgentInfo.addEventListener("click", () => showPopover(true));
btnCopyPrompt.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(promptString);
    btnCopyPrompt.classList.add("copied");
    copyLabel.textContent = "Copied";
    setTimeout(() => {
      btnCopyPrompt.classList.remove("copied");
      copyLabel.textContent = "Copy prompt for your agent";
    }, 1800);
  } catch {
    copyLabel.textContent = "Select and copy prompt above";
    setTimeout(() => {
      copyLabel.textContent = "Copy prompt for your agent";
    }, 2000);
  }
});

function setStatus(state: "ready" | "busy" | "err", text: string) {
  statusDot.className = `dot ${state}`;
  statusText.textContent = text;
}

function setDownloadMenuOpen(open: boolean) {
  downloadMenu.hidden = !open;
  btnDownload.setAttribute("aria-expanded", String(open));
}

function setControls(ready: boolean) {
  btnSample.disabled = !ready;
  btnOpen.disabled = !ready;
  const showSceneActions = ready && hasScene;
  downloadWrap.hidden = !showSceneActions;
  if (!showSceneActions) setDownloadMenuOpen(false);
  btnReset.hidden = !showSceneActions;
}

function syncCutSelect(activeCut: string | null) {
  if (cutSelect.hidden) return;
  cutSelect.value =
    activeCut && Array.from(cutSelect.options).some((o) => o.value === activeCut)
      ? activeCut
      : "__orbit__";
}

function updateCutsUi(meta: SceneMeta, sceneLoaded: boolean, label?: string) {
  hasScene = sceneLoaded;
  hasAnimations = Boolean(meta.has_animations);
  if (label !== undefined) sceneLabel = label;
  else if (!sceneLoaded) sceneLabel = "Ready";
  else if (sceneLabel === "Ready") sceneLabel = "Scene";
  setControls(Boolean(vm));

  const cuts = meta.cuts || [];
  if (cuts.length > 0) {
    cutSelect.replaceChildren();
    const orbitOpt = document.createElement("option");
    orbitOpt.value = "__orbit__";
    orbitOpt.textContent = "Free orbit";
    cutSelect.appendChild(orbitOpt);
    for (const c of cuts) {
      const opt = document.createElement("option");
      opt.value = c.name;
      opt.textContent = c.name;
      cutSelect.appendChild(opt);
    }
    cutSelect.value = cuts[0].name;
    cutSelect.hidden = false;
    btnPlay.hidden = !hasAnimations && cuts.length < 2;
  } else {
    cutSelect.hidden = true;
    btnPlay.hidden = !hasAnimations;
  }
}

cutSelect.addEventListener("change", () => {
  viewport.setPlaying(false);
  btnPlay.textContent = "Play";
  if (cutSelect.value === "__orbit__") {
    viewport.setView({ view: "hero" });
  } else {
    viewport.setView({ cut: cutSelect.value });
  }
});

btnPlay.addEventListener("click", async () => {
  const next = !viewport.isPlaying();
  if (next && hasAnimations && !viewport.hasMixer()) {
    try {
      setStatus("busy", "Loading animation…");
      const res = await rpc({ op: "export_glb" });
      if (!res.ok || !(res.glb_bytes > 0)) {
        console.error("[unblender] animation export failed:", res.error);
        setStatus("err", "Couldn't load animation.");
        return;
      }
      const glb = await readGuestFile("/work/out/scene.glb");
      await viewport.loadGlb(glb, res.scene || {});
      setStatus("ready", sceneLabel);
    } catch (err) {
      console.error("[unblender] animation load error:", err);
      setStatus("err", "Couldn't load animation.");
      return;
    }
  }
  viewport.setPlaying(next);
  btnPlay.textContent = next ? "Pause" : "Play";
});

function showFatalOverlay(message: string) {
  setControls(false);
  agentPopover.hidden = true;
  btnAgentInfo.hidden = true;
  overlayTitle.textContent = "Blender in browser";
  overlayText.textContent = message;
  progressTrack.hidden = true;
  btnRetry.hidden = false;
  overlay.classList.remove("hidden");
  setStatus("err", message);
}

async function writeGuestFile(guestPath: string, bytes: Uint8Array): Promise<void> {
  if (!vm) throw new Error("VM not booted");
  const dir = guestPath.slice(0, guestPath.lastIndexOf("/")) || "/";
  await vm.exec("sh", ["-c", 'mkdir -p "$1" && cat > "$2"', "_", dir, guestPath], { user: "root", input: bytes });
}

async function readGuestFile(guestPath: string): Promise<Uint8Array> {
  if (!vm) throw new Error("VM not booted");
  const res = await vm.exec("cat", [guestPath], {
    user: "root",
    encoding: "buffer",
    maxBuffer: 192 * 1024 * 1024,
  });
  const out = new Uint8Array(res.stdout.byteLength);
  out.set(res.stdout);
  return out;
}

async function startDaemon(timeoutSec = 180): Promise<string> {
  if (!vm) throw new Error("VM not booted");
  await vm.exec(
    "sh",
    ["-c", "rm -f /tmp/unblender.ready /tmp/unblender.sock && nohup setsid /usr/local/bin/unblender-start </dev/null >/tmp/daemon.log 2>&1 &"],
    { user: "root" }
  );
  for (let i = 0; i < timeoutSec; i++) {
    const chk = await vm.exec("sh", ["-c", "[ -f /tmp/unblender.ready ] && cat /tmp/unblender.ready || true"], { user: "root" });
    if (chk.stdout.trim()) return chk.stdout.trim();
    await sleep(1000);
  }
  const log = await vm.exec("sh", ["-c", "tail -n 20 /tmp/daemon.log 2>/dev/null || true"], { user: "root" });
  throw new Error(`Blender daemon timed out. ${log.stdout.trim()}`);
}

async function diagnoseDaemonCrash(): Promise<{ isOom: boolean; detail: string }> {
  if (!vm) return { isOom: false, detail: "VM stopped" };
  try {
    const diag = await vm.exec(
      "sh",
      ["-c", "dmesg 2>/dev/null | grep -iE 'oom|killed process|out of memory' | tail -n 3; echo '---'; tail -n 8 /tmp/daemon.log 2>/dev/null || true"],
      { user: "root" }
    );
    const out = diag.stdout.trim();
    const isOom = /oom|killed process|out of memory/i.test(out);
    return {
      isOom,
      detail: isOom ? `OOM (${activeMemMiB} MiB + zram)` : out.replace(/\s+/g, " ").slice(0, 140) || "daemon crashed",
    };
  } catch {
    return { isOom: false, detail: "daemon disconnected" };
  }
}

async function rpc(payload: Record<string, unknown>): Promise<any> {
  if (!vm) throw new Error("VM not booted");
  const op = payload.op;
  const cached =
    viewportInst && (op === "run_bpy" || op === "export_ubm" || op === "undo")
      ? viewportInst.getCachedTextureKeys()
      : undefined;
  const reqBody = cached && cached.length > 0 ? { ...payload, cached_textures: cached } : payload;
  const res = await vm.exec("/usr/local/bin/unblender-rpc", [], {
    user: "root",
    input: JSON.stringify(reqBody) + "\n",
    maxBuffer: 16 * 1024 * 1024,
  });
  const txt = (res.stdout || "").trim();
  if (!txt) {
    const { isOom, detail } = await diagnoseDaemonCrash();
    console.error("[unblender] Empty RPC reply:", { exitCode: res.exitCode, stderr: res.stderr, detail });
    setControls(false);
    setStatus("busy", isOom ? "Out of memory. Restarting…" : "Restarting…");
    void startDaemon()
      .then((ver) => {
        console.log("[unblender] Daemon restarted:", ver);
        viewport.resetToStarter();
        updateCutsUi({}, false, "Ready");
        setStatus("ready", "Ready");
      })
      .catch((e) => {
        console.error("[unblender] Daemon restart failed:", e);
        showFatalOverlay("Blender stopped.");
      });
    throw new Error(detail);
  }
  return JSON.parse(txt);
}

async function openBlendBytes(
  displayName: string,
  safeName: string,
  bytes: Uint8Array,
  busyText: string,
  errText: string,
  metaOverride?: SceneMeta
) {
  if (!vm) return;
  const t0 = performance.now();
  try {
    setControls(false);
    setStatus("busy", busyText);
    viewport.setPlaying(false);
    btnPlay.textContent = "Play";
    const guestPath = `/work/uploads/${safeName}`;
    await vm.exec("sh", ["-c", "rm -rf /work/uploads/* && mkdir -p /work/uploads"], { user: "root" });
    await writeGuestFile(guestPath, bytes);
    const openRes = await rpc({ op: "open_blend", filepath: guestPath });
    if (!openRes.ok) throw new Error(openRes.error || "open failed");
    const expRes = await rpc({ op: "export_ubm", include_objects: false });
    if (!expRes.ok) throw new Error(expRes.error || "preview failed");
    if (!(expRes.ubm_bytes > 0)) {
      setControls(true);
      setStatus("err", "No 3D meshes found in file.");
      return;
    }
    const ubm = await readGuestFile("/work/out/scene.ubm");
    const meta = metaOverride || expRes.scene || {};
    await viewport.loadUbm(ubm, meta);
    updateCutsUi(meta, true, displayName);
    console.log("[unblender] opened .blend:", {
      file: displayName,
      totalMs: Math.round(performance.now() - t0),
      open_s: openRes.exec_s,
      extract_s: expRes.export_s,
      ubmMB: Number((expRes.ubm_bytes / 1048576).toFixed(2)),
      meshes: expRes.mesh_count,
      verts: expRes.verts,
      tris: expRes.tris,
    });
    setStatus("ready", displayName);
  } catch (err) {
    console.error("[unblender] open error:", err);
    if (!statusText.textContent?.includes("Restarting")) {
      setControls(true);
      setStatus("err", errText);
    }
  }
}

async function downloadExport(op: "export_glb" | "save_blend", guestPath: string, filename: string, busyText: string, errText: string) {
  if (!vm || !hasScene) return;
  try {
    setStatus("busy", busyText);
    const res = await rpc({ op });
    if (!res.ok) throw new Error(res.error || "export failed");
    const bytes = await readGuestFile(guestPath);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    console.log(`[unblender] ${op}:`, { bytes: bytes.byteLength, res });
    setStatus("ready", sceneLabel);
  } catch (err) {
    console.error(`[unblender] ${op} error:`, err);
    if (!statusText.textContent?.includes("Restarting")) setStatus("err", errText);
  }
}

btnSample.addEventListener("click", async () => {
  try {
    setControls(false);
    setStatus("busy", "Loading sample…");
    const resp = await fetch("/sample.blend");
    if (!resp.ok) throw new Error(`Sample HTTP ${resp.status}`);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    await openBlendBytes("Sample", "sample.blend", bytes, "Loading sample…", "Couldn't load sample.", SAMPLE_META);
  } catch (err) {
    console.error("[unblender] sample fetch error:", err);
    setControls(true);
    setStatus("err", "Couldn't load sample.");
  }
});

btnDownload.addEventListener("click", (e) => {
  e.stopPropagation();
  setDownloadMenuOpen(downloadMenu.hidden);
});
document.addEventListener("click", (e) => {
  if (!downloadMenu.hidden && !downloadWrap.contains(e.target as Node)) {
    setDownloadMenuOpen(false);
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!downloadMenu.hidden) setDownloadMenuOpen(false);
    if (!renderModal.hidden) renderModal.hidden = true;
  }
});
btnRender.addEventListener("click", () => { renderModal.hidden = false; });
btnRenderClose.addEventListener("click", () => { renderModal.hidden = true; });
renderModal.addEventListener("click", (e) => {
  if (e.target === renderModal) renderModal.hidden = true;
});
btnDlGlb.addEventListener("click", () => {
  setDownloadMenuOpen(false);
  void downloadExport("export_glb", "/work/out/scene.glb", "scene.glb", "Exporting…", "Couldn't export file.");
});
btnDlBlend.addEventListener("click", () => {
  setDownloadMenuOpen(false);
  void downloadExport("save_blend", "/work/out/scene.blend", "scene.blend", "Saving…", "Couldn't save file.");
});

btnOpen.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", async () => {
  const f = fileInput.files?.[0];
  fileInput.value = "";
  if (!f || !vm) return;
  const safe = f.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const lower = safe.toLowerCase();
  if (lower.endsWith(".zip")) {
    setStatus("err", "Unzip first, then open the .blend file.");
    return;
  }
  if (!lower.endsWith(".blend") && !lower.endsWith(".glb") && !lower.endsWith(".gltf")) {
    setStatus("err", "Choose a .blend or .glb file.");
    return;
  }
  const bytes = new Uint8Array(await f.arrayBuffer());
  if (lower.endsWith(".blend")) {
    await openBlendBytes(f.name, safe, bytes, "Opening…", "Couldn't open file.");
    return;
  }
  try {
    setControls(false);
    setStatus("busy", "Opening…");
    const guestPath = `/work/uploads/${safe}`;
    await vm.exec("sh", ["-c", "rm -rf /work/uploads/* && mkdir -p /work/uploads"], { user: "root" });
    await writeGuestFile(guestPath, bytes);
    const res = await webmcp.run_bpy({ code: `ub.reset()\nbpy.ops.import_scene.gltf(filepath="${guestPath}")` });
    if (res?.ok) {
      sceneLabel = f.name;
      setStatus("ready", f.name);
    }
    setControls(true);
  } catch (err) {
    console.error("[unblender] gltf open error:", err);
    if (!statusText.textContent?.includes("Restarting")) {
      setControls(true);
      setStatus("err", "Couldn't open file.");
    }
  }
});

btnReset.addEventListener("click", async () => {
  if (!vm) return;
  try {
    setControls(false);
    setStatus("busy", "Resetting…");
    viewport.setPlaying(false);
    btnPlay.textContent = "Play";
    await vm.exec("sh", ["-c", "rm -rf /work/uploads/* /work/out/* /tmp/ub_undo/*"], { user: "root" });
    await rpc({ op: "run_bpy", code: "ub.reset()", export: false, undo: false });
    viewport.resetToStarter();
    btnRender.hidden = true;
    renderModal.hidden = true;
    renderStage.replaceChildren();
    activityPanel.clear();
    updateCutsUi({}, false, "Ready");
    setStatus("ready", "Ready");
  } catch (err) {
    console.error("[unblender] reset error:", err);
    if (!statusText.textContent?.includes("Restarting")) {
      setControls(true);
      setStatus("err", "Couldn't reset scene.");
    }
  }
});

const webmcp = registerUnblenderWebMcp({
  waitReady: async () => {
    await bootPromise;
    if (!vm) throw new Error("Blender failed to start");
  },
  rpc,
  writeGuestFile,
  readGuestFile,
  viewport,
  onSceneUpdated: updateCutsUi,
  onViewChanged: syncCutSelect,
  onAgentActivity: () => {
    agentActive = true;
    showPopover(false);
  },
  onToolEvent: (ev) => activityPanel.handleEvent(ev),
  onImageRead: ({ path, dataUrl, mimeType }) => {
    const base = path.split("/").pop() || "render.png";
    const ext = mimeType === "image/jpeg" ? ".jpg" : mimeType === "image/webp" ? ".webp" : ".png";
    const filename = /\.(png|jpe?g|webp)$/i.test(base) ? base.replace(/\.(png|jpe?g|webp)$/i, ext) : `${base}${ext}`;
    renderName.textContent = filename;
    const img = document.createElement("img");
    img.className = "render-img";
    img.alt = filename;
    img.src = dataUrl;
    renderStage.replaceChildren(img);
    btnRenderDl.href = dataUrl;
    btnRenderDl.download = filename;
    btnRender.hidden = false;
  },
  setStatus,
  getIdleLabel: () => sceneLabel,
});

async function fetchSnapshotRaw(forceReload = false) {
  const t0 = performance.now();
  const url = !SNAP_URL.includes("?") ? `${SNAP_URL}?v=${encodeURIComponent(SNAP_KEY)}` : SNAP_URL;
  const res = await fetch(url, forceReload ? { cache: "reload" } : undefined);
  if (!res.ok) throw new Error(`Snapshot HTTP ${res.status}`);
  const raw = new Uint8Array(await res.arrayBuffer());
  return {
    raw,
    wireBytes: Number(res.headers.get("content-length") || "0"),
    encoding: res.headers.get("content-encoding") || "identity",
    fetchMs: Math.round(performance.now() - t0),
  };
}

function isMobileDevice(): boolean {
  const coarseOnly =
    typeof matchMedia === "function" &&
    matchMedia("(pointer: coarse)").matches &&
    matchMedia("(hover: none)").matches;
  return coarseOnly || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent ?? "");
}

function isMemoryError(err: unknown): boolean {
  const name = (err as any)?.name || "";
  const msg = String((err as any)?.message || err || "");
  return name === "RangeError" || /out of memory|cannot allocate|array buffer allocation|memory|wasm/i.test(msg);
}

async function bootColdFallback(preferredMiB: number, reason: string, tTotal0: number): Promise<void> {
  console.log("[unblender] Cold boot fallback:", { preferredMiB, reason });
  const startMiB = Math.max(512, Math.min(preferredMiB, 2048));
  let reportedMiB = startMiB;
  vm = await createKernel({
    distro: { kind: "http", url: DISTRO_URL },
    memoryMiB: startMiB,
    memoryFallbackMiB: [1536, 1024, 768, 512, 384].filter((m) => m < startMiB),
    cpus: 1,
    zram: true,
    worker: true,
    onProgress: (p: any) => {
      if (p?.stage === "memory" && typeof p.mib === "number") reportedMiB = p.mib;
    },
  });
  activeMemMiB = reportedMiB;
  const ver = await startDaemon();
  ensureViewport();
  overlay.classList.add("hidden");
  sceneLabel = "Ready";
  setStatus("ready", "Ready");
  setControls(true);
  revealPopoverAfterBoot();
  const metrics = {
    mode: "cold-fallback",
    fallbackReason: reason,
    distro: DISTRO_URL,
    memoryMiB: reportedMiB,
    zram: true,
    totalColdStartMs: Math.round(performance.now() - tTotal0),
    blender: ver,
  };
  (window as any).__BOOT_METRICS = metrics;
  console.log("[unblender] READY (fallback):", metrics);
}

async function boot(): Promise<void> {
  const tTotal0 = performance.now();
  hasScene = false;
  hasAnimations = false;
  sceneLabel = "Ready";
  setControls(false);
  agentPopover.hidden = true;
  btnAgentInfo.hidden = true;
  activityPanel.clear();
  overlay.classList.remove("hidden");
  progressTrack.hidden = false;
  btnRetry.hidden = true;
  overlayTitle.textContent = "Blender in browser";
  overlayText.textContent = "Loading…";
  setStatus("busy", "Loading…");

  if (vm) {
    try {
      await vm.stop();
    } catch {}
    vm = null;
  }

  try {
    const autoMem = autoMemoryMiB();
    const mobile = isMobileDevice();
    const devMem = (navigator as any).deviceMemory as number | undefined;
    if (mobile || (typeof devMem === "number" && devMem <= 2)) {
      await bootColdFallback(Math.max(autoMem.mib, 512), mobile ? "mobile device" : `device reports ${devMem} GB`, tTotal0);
      return;
    }

    const tryRestore = async (forceReload: boolean) => {
      const snapPromise = fetchSnapshotRaw(forceReload);
      // Let window.load and the loading overlay flush, then overlap WebGL init with the download.
      setTimeout(ensureViewport, 50);
      const snapData = await snapPromise;
      const tDec0 = performance.now();
      const rawBytes = snapData.raw.byteLength;
      const snap = decodeSnapshot(snapData.raw);
      (snapData as any).raw = null; // allow GC of ~330 MiB encoded buffer before restore
      const decodeMs = Math.round(performance.now() - tDec0);

      const savedEtag = (snap.disks?.[0]?.stamp || "").match(/"[^"]+"$/)?.[0] || "";
      if (savedEtag && SNAP_ETAG && savedEtag !== SNAP_ETAG) {
        throw new Error("stale snapshot (ETag mismatch)");
      }

      const tRes0 = performance.now();
      vm = await createKernel({
        distro: { kind: "http", url: DISTRO_URL },
        memoryMiB: SNAP_MEM_MIB,
        cpus: 1,
        worker: true,
        restore: snap,
      });
      return {
        encoding: snapData.encoding,
        wireBytes: snapData.wireBytes,
        fetchMs: snapData.fetchMs,
        rawBytes,
        decodeMs,
        restoreMs: Math.round(performance.now() - tRes0),
      };
    };

    try {
      let restored;
      try {
        restored = await tryRestore(false);
      } catch (firstErr) {
        if (!isMemoryError(firstErr)) {
          console.warn("[unblender] Snapshot restore failed, retrying fresh fetch:", firstErr);
          restored = await tryRestore(true);
        } else {
          throw firstErr;
        }
      }

      const { encoding, wireBytes, fetchMs, rawBytes, decodeMs, restoreMs } = restored;
      activeMemMiB = SNAP_MEM_MIB;
      ensureViewport();
      overlay.classList.add("hidden");
      sceneLabel = "Ready";
      setStatus("ready", "Ready");
      setControls(true);
      revealPopoverAfterBoot();

      const metrics: Record<string, unknown> = {
        mode: "snapshot",
        distro: DISTRO_URL,
        memoryMiB: SNAP_MEM_MIB,
        zram: true,
        encoding,
        snapWireMB: Number((wireBytes / 1048576).toFixed(1)),
        snapRawMB: Number((rawBytes / 1048576).toFixed(1)),
        fetchDecompressMs: fetchMs,
        decodeMs,
        restoreMs,
        totalColdStartMs: Math.round(performance.now() - tTotal0),
      };
      (window as any).__BOOT_METRICS = metrics;
      console.log("[unblender] READY:", metrics);

      const tPing0 = performance.now();
      void rpc({ op: "ping" })
        .then((ping) => {
          metrics.bgPingMs = Math.round(performance.now() - tPing0);
          metrics.blender = ping.blender;
          console.log("[unblender] BG_PING:", { bgPingMs: metrics.bgPingMs, blender: ping.blender });
        })
        .catch((err) => console.warn("[unblender] bg ping failed:", err));
    } catch (snapErr: any) {
      const memErr = isMemoryError(snapErr);
      const reason = String(snapErr?.message || snapErr || "snapshot error").slice(0, 80);
      console.warn("[unblender] Snapshot restore failed, falling back to cold boot:", { memErr, reason, snapErr });
      await bootColdFallback(memErr ? 1024 : SNAP_MEM_MIB, reason, tTotal0);
    }
  } catch (err) {
    console.error("[unblender] boot failed:", err);
    showFatalOverlay("Couldn't start Blender.");
  }
}

function startBoot() {
  // Assign synchronously so eager WebMCP calls await the real boot, while deferring
  // the 62 MiB snapshot fetch past window.load so navigation tools don't time out.
  bootPromise = new Promise<void>((resolve, reject) => {
    const kick = () => {
      void boot().then(resolve, reject);
    };
    if (document.readyState === "complete") setTimeout(kick, 0);
    else window.addEventListener("load", () => setTimeout(kick, 0), { once: true });
  });
}

btnRetry.addEventListener("click", startBoot);
startBoot();
