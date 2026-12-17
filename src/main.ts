import "./style.css";
import { createKernel, decodeSnapshot, type KernelHandle } from "unkernel/web";
import { UnblenderViewport, type SceneMeta } from "./viewport";
import { registerUnblenderWebMcp } from "./webmcp";

const DISTRO_URL = "/unblender.erofs";
const EROFS_SHA256 = "7565af45de29b4ce2b39e16d40496c479c685773f3e841f2bfcb9e8e764bbd24";
const SNAP_URL = "/blender-warm.snap";
const MEM_MIB = 640;

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const subtitleEl = document.getElementById("subtitle") as HTMLElement;
const statusDot = document.getElementById("status-dot") as HTMLElement;
const statusText = document.getElementById("status-text") as HTMLElement;
const cutSelect = document.getElementById("cut-select") as HTMLSelectElement;
const btnPlay = document.getElementById("btn-play") as HTMLButtonElement;
const btnOpen = document.getElementById("btn-open") as HTMLButtonElement;
const btnDlGlb = document.getElementById("btn-dl-glb") as HTMLButtonElement;
const btnDlBlend = document.getElementById("btn-dl-blend") as HTMLButtonElement;
const btnReset = document.getElementById("btn-reset") as HTMLButtonElement;
const fileInput = document.getElementById("file-input") as HTMLInputElement;

const overlay = document.getElementById("overlay") as HTMLElement;
const overlayTitle = document.getElementById("overlay-title") as HTMLElement;
const overlayText = document.getElementById("overlay-text") as HTMLElement;
const progressBar = document.getElementById("progress-bar") as HTMLElement;
const btnRetry = document.getElementById("btn-retry") as HTMLButtonElement;
const errorLog = document.getElementById("error-log") as HTMLPreElement;

const viewport = new UnblenderViewport(canvas, subtitleEl);
let vm: KernelHandle | null = null;
let cachedSnapRaw: Uint8Array | null = null;
let hasScene = false;

function setStatus(state: "ready" | "busy" | "err", text: string) {
  statusDot.className = `dot ${state}`;
  statusText.textContent = text;
}

function setProgress(pct: number | "indeterminate") {
  if (pct === "indeterminate") {
    progressBar.classList.add("indeterminate");
    progressBar.style.width = "";
  } else {
    progressBar.classList.remove("indeterminate");
    progressBar.style.width = `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;
  }
}

function setControls(ready: boolean) {
  btnOpen.disabled = !ready;
  btnReset.disabled = !ready;
  btnDlGlb.disabled = !(ready && hasScene);
  btnDlBlend.disabled = !(ready && hasScene);
}

function updateCutsUi(meta: SceneMeta, sceneLoaded: boolean) {
  hasScene = sceneLoaded;
  setControls(Boolean(vm));
  const cuts = meta.cuts || [];
  if (cuts.length > 0) {
    cutSelect.innerHTML = `<option value="__orbit__">Free Orbit</option>` +
      cuts.map((c) => `<option value="${c.name}">${c.name} (${c.lens_mm}mm)</option>`).join("");
    cutSelect.value = cuts[0].name;
    cutSelect.hidden = false;
    btnPlay.hidden = false;
  } else {
    cutSelect.hidden = true;
    btnPlay.hidden = true;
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

btnPlay.addEventListener("click", () => {
  const next = !viewport.isPlaying();
  viewport.setPlaying(next);
  btnPlay.textContent = next ? "Pause" : "Play";
});

async function writeGuestFile(guestPath: string, bytes: Uint8Array): Promise<void> {
  if (!vm) throw new Error("VM not booted");
  const dir = guestPath.slice(0, guestPath.lastIndexOf("/")) || "/";
  await vm.exec("sh", ["-c", `mkdir -p "${dir}" && cat > "${guestPath}"`], {
    user: "root",
    input: bytes,
  });
}

async function readGuestFile(guestPath: string): Promise<Uint8Array> {
  if (!vm) throw new Error("VM not booted");
  const res = await vm.exec("cat", [guestPath], {
    user: "root",
    encoding: "buffer",
    maxBuffer: 128 * 1024 * 1024,
  });
  const out = new Uint8Array(res.stdout.byteLength);
  out.set(res.stdout);
  return out;
}

async function rpc(payload: Record<string, unknown>): Promise<any> {
  if (!vm) throw new Error("VM not booted");
  const res = await vm.exec("/usr/local/bin/unblender-rpc", [], {
    user: "root",
    input: JSON.stringify(payload) + "\n",
    maxBuffer: 16 * 1024 * 1024,
  });
  const txt = (res.stdout || "").trim();
  if (!txt) throw new Error(`Empty RPC reply (exit=${res.exitCode}): ${res.stderr}`);
  return JSON.parse(txt);
}

async function triggerDownload(guestPath: string, filename: string) {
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
}

btnDlGlb.addEventListener("click", () => void triggerDownload("/work/out/scene.glb", "scene.glb"));
btnDlBlend.addEventListener("click", () => void triggerDownload("/work/out/scene.blend", "scene.blend"));

btnOpen.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", async () => {
  const f = fileInput.files?.[0];
  fileInput.value = "";
  if (!f || !vm) return;
  const bytes = new Uint8Array(await f.arrayBuffer());
  const safe = f.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  setStatus("busy", `Opening ${safe}…`);
  await writeGuestFile(`/work/${safe}`, bytes);
  if (safe.endsWith(".blend")) {
    await webmcp.run_bpy({ code: `bpy.ops.wm.open_mainfile(filepath="/work/${safe}")` });
  } else {
    await webmcp.run_bpy({ code: `ub.reset()\nbpy.ops.import_scene.gltf(filepath="/work/${safe}")` });
  }
});

btnReset.addEventListener("click", async () => {
  if (!vm) return;
  setStatus("busy", "Resetting…");
  await rpc({ op: "run_bpy", code: "ub.reset()", export: false });
  viewport.resetToStarter();
  updateCutsUi({}, false);
  setStatus("ready", "Blender 4.3 · Ready");
});

const webmcp = registerUnblenderWebMcp({
  rpc,
  writeGuestFile,
  readGuestFile,
  viewport,
  onSceneUpdated: updateCutsUi,
  setStatus,
});

async function fetchSnapshotRaw(): Promise<{
  raw: Uint8Array;
  wireBytes: number;
  encoding: string;
  fetchMs: number;
}> {
  const t0 = performance.now();
  if (cachedSnapRaw) return { raw: cachedSnapRaw, wireBytes: 0, encoding: "cached", fetchMs: 0 };
  // Native browser Content-Encoding (zstd preferred, gzip fallback) in C++
  const res = await fetch(SNAP_URL);
  if (!res.ok) throw new Error(`Snapshot HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  cachedSnapRaw = new Uint8Array(buf);
  return {
    raw: cachedSnapRaw,
    wireBytes: Number(res.headers.get("content-length") || "0"),
    encoding: res.headers.get("content-encoding") || "identity",
    fetchMs: Math.round(performance.now() - t0),
  };
}

async function boot() {
  const tTotal0 = performance.now();
  setControls(false);
  overlay.classList.remove("hidden");
  btnRetry.hidden = true;
  errorLog.hidden = true;
  overlayTitle.textContent = "Blender in browser";
  overlayText.textContent = "Loading…";
  setProgress("indeterminate");

  try {
    const { raw, wireBytes, encoding, fetchMs } = await fetchSnapshotRaw();
    overlayText.textContent = "Restoring…";
    setProgress("indeterminate");

    const tDec0 = performance.now();
    const snap = decodeSnapshot(raw);
    const decodeMs = Math.round(performance.now() - tDec0);

    const tRes0 = performance.now();
    vm = await createKernel({
      distro: { kind: "http", url: DISTRO_URL, sha256: EROFS_SHA256 },
      memoryMiB: MEM_MIB,
      cpus: 1,
      worker: true,
      restore: snap,
    });
    const restoreMs = Math.round(performance.now() - tRes0);
    const totalMs = Math.round(performance.now() - tTotal0);

    overlay.classList.add("hidden");
    setStatus("ready", `Blender 4.3 · ${(totalMs / 1000).toFixed(2)}s`);
    setControls(true);

    const metrics: Record<string, unknown> = {
      encoding,
      snapWireMB: Number((wireBytes / 1048576).toFixed(1)),
      snapRawMB: Number((raw.byteLength / 1048576).toFixed(1)),
      fetchDecompressMs: fetchMs,
      decodeMs,
      restoreMs,
      totalColdStartMs: totalMs,
    };
    (window as any).__BOOT_METRICS = metrics;
    console.log("[unblender] READY:", metrics);

    // Warm the first vsock/socat exec lazily in background without blocking UI ready state
    const tPing0 = performance.now();
    void rpc({ op: "ping" })
      .then((ping) => {
        metrics.bgPingMs = Math.round(performance.now() - tPing0);
        metrics.blender = ping.blender;
        console.log("[unblender] BG_PING:", { bgPingMs: metrics.bgPingMs, blender: ping.blender });
      })
      .catch((err) => {
        console.warn("[unblender] bg ping failed:", err);
      });
  } catch (err: any) {
    console.error("[unblender] boot failed:", err);
    setStatus("err", "Boot failed");
    overlayText.textContent = "Failed to start Blender";
    errorLog.textContent = String(err?.stack || err);
    errorLog.hidden = false;
    btnRetry.hidden = false;
  }
}

btnRetry.addEventListener("click", () => void boot());
void boot();
