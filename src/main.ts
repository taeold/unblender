import "./style.css";
import { autoMemoryMiB, createKernel, decodeSnapshot, type KernelHandle } from "unkernel/web";
import { UnblenderViewport, type SceneMeta } from "./viewport";
import { registerUnblenderWebMcp } from "./webmcp";

const DISTRO_BASE =
  (import.meta.env.VITE_DISTRO_URL as string | undefined) ||
  "https://unoci.dev/v0/ghcr.io/taeold/unblender:v1";
const SNAP_URL =
  (import.meta.env.VITE_SNAPSHOT_URL as string | undefined) ||
  "/blender-warm.snap";
const SNAP_MEM_MIB = 2048;
const POPOVER_KEY = "unblender.popoverDismissed";

const SAMPLE_URL = "/sample.blend";
const SAMPLE_META: SceneMeta = {
  frame_range: [1, 120],
  fps: 24,
  cuts: [
    { name: "Wide", location: [2.1, -4.3, 1.85], target: [0, 0, 0.62], lens_mm: 38, start_frame: 1, end_frame: 60 },
    { name: "Close-up", location: [0.95, -2.85, 1.25], target: [0, 0, 0.82], lens_mm: 52, start_frame: 61, end_frame: 120 },
  ],
};

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const subtitleEl = document.getElementById("subtitle") as HTMLElement;
const statusDot = document.getElementById("status-dot") as HTMLElement;
const statusText = document.getElementById("status-text") as HTMLElement;
const cutSelect = document.getElementById("cut-select") as HTMLSelectElement;
const btnPlay = document.getElementById("btn-play") as HTMLButtonElement;
const btnSample = document.getElementById("btn-sample") as HTMLButtonElement;
const btnOpen = document.getElementById("btn-open") as HTMLButtonElement;
const btnDlGlb = document.getElementById("btn-dl-glb") as HTMLButtonElement;
const btnDlBlend = document.getElementById("btn-dl-blend") as HTMLButtonElement;
const btnReset = document.getElementById("btn-reset") as HTMLButtonElement;
const fileInput = document.getElementById("file-input") as HTMLInputElement;

const agentPopover = document.getElementById("agent-popover") as HTMLElement;
const btnPopoverClose = document.getElementById("btn-popover-close") as HTMLButtonElement;
const agentPromptText = document.getElementById("agent-prompt-text") as HTMLElement;
const btnCopyPrompt = document.getElementById("btn-copy-prompt") as HTMLButtonElement;
const btnAgentInfo = document.getElementById("btn-agent-info") as HTMLButtonElement;

const overlay = document.getElementById("overlay") as HTMLElement;
const overlayTitle = document.getElementById("overlay-title") as HTMLElement;
const overlayText = document.getElementById("overlay-text") as HTMLElement;
const progressTrack = document.getElementById("progress-track") as HTMLElement;
const btnRetry = document.getElementById("btn-retry") as HTMLButtonElement;

const viewport = new UnblenderViewport(canvas, subtitleEl);
let vm: KernelHandle | null = null;
let cachedSnapRaw: Uint8Array | null = null;
let cachedDistro: { bootUrl: string; totalBytes: number; etag: string; digest: string } | null = null;
let hasScene = false;
let hasAnimations = false;
let sceneLabel = "Ready";
let activeMemMiB = SNAP_MEM_MIB;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Agent-first popover setup
const pageUrl = `${window.location.origin}${window.location.pathname}`;
const promptString = `Open ${pageUrl} with WebMCP and build a 3D scene.`;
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
  let dismissed = false;
  try {
    dismissed = sessionStorage.getItem(POPOVER_KEY) === "1";
  } catch {}
  showPopover(!dismissed);
}

btnPopoverClose.addEventListener("click", () => showPopover(false));
btnAgentInfo.addEventListener("click", () => showPopover(true));
btnCopyPrompt.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(promptString);
    btnCopyPrompt.textContent = "Copied";
    setTimeout(() => {
      btnCopyPrompt.textContent = "Copy";
    }, 1500);
  } catch {
    btnCopyPrompt.textContent = "Select text";
    setTimeout(() => {
      btnCopyPrompt.textContent = "Copy";
    }, 1500);
  }
});

function setStatus(state: "ready" | "busy" | "err", text: string) {
  statusDot.className = `dot ${state}`;
  statusText.textContent = text;
}

function setControls(ready: boolean) {
  btnSample.disabled = !ready;
  btnOpen.disabled = !ready;
  const showSceneActions = ready && hasScene;
  btnDlGlb.hidden = !showSceneActions;
  btnDlBlend.hidden = !showSceneActions;
  btnReset.hidden = !showSceneActions;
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
    cutSelect.innerHTML =
      `<option value="__orbit__">Free orbit</option>` +
      cuts.map((c) => `<option value="${c.name}">${c.name}</option>`).join("");
    cutSelect.value = cuts[0].name;
    cutSelect.hidden = false;
    btnPlay.hidden = false;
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
    maxBuffer: 192 * 1024 * 1024,
  });
  const out = new Uint8Array(res.stdout.byteLength);
  out.set(res.stdout);
  return out;
}

async function waitForDaemon(timeoutSec = 180): Promise<string> {
  if (!vm) throw new Error("VM not booted");
  for (let i = 0; i < timeoutSec; i++) {
    const chk = await vm.exec("sh", ["-c", "[ -f /tmp/unblender.ready ] && cat /tmp/unblender.ready || true"], {
      user: "root",
    });
    if (chk.stdout.trim()) return chk.stdout.trim();
    await sleep(1000);
  }
  const log = await vm.exec("sh", ["-c", "tail -n 20 /tmp/daemon.log 2>/dev/null || true"], { user: "root" });
  throw new Error(`Blender daemon timed out. ${log.stdout.trim()}`);
}

async function startDaemon(): Promise<string> {
  if (!vm) throw new Error("VM not booted");
  await vm.exec(
    "sh",
    ["-c", "rm -f /tmp/unblender.ready /tmp/unblender.sock && nohup setsid /usr/local/bin/unblender-start </dev/null >/tmp/daemon.log 2>&1 &"],
    { user: "root" }
  );
  return waitForDaemon();
}

async function diagnoseDaemonCrash(): Promise<{ isOom: boolean; detail: string }> {
  if (!vm) return { isOom: false, detail: "VM stopped" };
  try {
    const diag = await vm.exec(
      "sh",
      [
        "-c",
        "dmesg 2>/dev/null | grep -iE 'oom|killed process|out of memory' | tail -n 3; echo '---'; tail -n 8 /tmp/daemon.log 2>/dev/null || true",
      ],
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
  const res = await vm.exec("/usr/local/bin/unblender-rpc", [], {
    user: "root",
    input: JSON.stringify(payload) + "\n",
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

btnSample.addEventListener("click", async () => {
  if (!vm) return;
  try {
    setControls(false);
    setStatus("busy", "Loading sample…");
    viewport.setPlaying(false);
    btnPlay.textContent = "Play";
    const t0 = performance.now();
    const resp = await fetch(SAMPLE_URL);
    if (!resp.ok) throw new Error(`Sample HTTP ${resp.status}`);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    const guestPath = "/work/uploads/sample.blend";
    await vm.exec("sh", ["-c", "rm -rf /work/uploads/* && mkdir -p /work/uploads"], { user: "root" });
    await writeGuestFile(guestPath, bytes);
    const openRes = await rpc({ op: "open_blend", filepath: guestPath, export: false });
    if (!openRes.ok) throw new Error(openRes.error || "open failed");
    const expRes = await rpc({ op: "export_ubm", include_objects: false });
    if (!expRes.ok || !(expRes.ubm_bytes > 0)) throw new Error(expRes.error || "export failed");
    const ubm = await readGuestFile("/work/out/scene.ubm");
    await viewport.loadUbm(ubm, SAMPLE_META);
    updateCutsUi(SAMPLE_META, true, "Sample");
    console.log("[unblender] sample loaded:", {
      ms: Math.round(performance.now() - t0),
      open_s: openRes.exec_s,
      extract_s: expRes.export_s,
      ubm_bytes: expRes.ubm_bytes,
    });
    setStatus("ready", "Sample");
  } catch (err) {
    console.error("[unblender] sample error:", err);
    if (!statusText.textContent?.includes("Restarting")) {
      setControls(true);
      setStatus("err", "Couldn't load sample.");
    }
  }
});

btnDlGlb.addEventListener("click", async () => {
  if (!vm || !hasScene) return;
  try {
    setStatus("busy", "Exporting…");
    const res = await rpc({ op: "export_glb" });
    if (!res.ok || !(res.glb_bytes > 0)) {
      console.error("[unblender] export_glb failed:", res.error);
      setStatus("err", "Couldn't export file.");
      return;
    }
    await triggerDownload("/work/out/scene.glb", "scene.glb");
    console.log("[unblender] exported .glb:", { export_s: res.export_s, bytes: res.glb_bytes });
    setStatus("ready", sceneLabel);
  } catch (err) {
    console.error("[unblender] export_glb error:", err);
    if (!statusText.textContent?.includes("Restarting")) setStatus("err", "Couldn't export file.");
  }
});

btnDlBlend.addEventListener("click", async () => {
  if (!vm || !hasScene) return;
  try {
    setStatus("busy", "Saving…");
    const res = await rpc({ op: "save_blend" });
    if (!res.ok) {
      console.error("[unblender] save_blend failed:", res.error);
      setStatus("err", "Couldn't save file.");
      return;
    }
    await triggerDownload("/work/out/scene.blend", "scene.blend");
    console.log("[unblender] saved .blend:", { save_s: res.save_s, bytes: res.blend_bytes });
    setStatus("ready", sceneLabel);
  } catch (err) {
    console.error("[unblender] save_blend error:", err);
    if (!statusText.textContent?.includes("Restarting")) setStatus("err", "Couldn't save file.");
  }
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

  const tAll0 = performance.now();
  try {
    setControls(false);
    setStatus("busy", "Opening…");
    const bytes = new Uint8Array(await f.arrayBuffer());
    await vm.exec("sh", ["-c", "rm -rf /work/uploads/* && mkdir -p /work/uploads"], { user: "root" });
    const guestPath = `/work/uploads/${safe}`;
    await writeGuestFile(guestPath, bytes);

    if (lower.endsWith(".blend")) {
      const openRes = await rpc({ op: "open_blend", filepath: guestPath, export: false });
      if (!openRes.ok) {
        console.error("[unblender] open_blend failed:\n" + String(openRes.error || ""));
        setControls(true);
        setStatus("err", "Couldn't open file.");
        return;
      }
      const expRes = await rpc({ op: "export_ubm", include_objects: false });
      if (!expRes.ok) {
        console.error("[unblender] export_ubm failed:\n" + String(expRes.error || ""));
        setControls(true);
        setStatus("err", "Couldn't open file.");
        return;
      }
      if (expRes.ubm_bytes > 0) {
        const ubm = await readGuestFile("/work/out/scene.ubm");
        await viewport.loadUbm(ubm, expRes.scene || {});
        updateCutsUi(expRes.scene || {}, true, f.name);
        console.log("[unblender] opened .blend:", {
          file: f.name,
          totalMs: Math.round(performance.now() - tAll0),
          open_s: openRes.exec_s,
          extract_s: expRes.export_s,
          ubmMB: Number((expRes.ubm_bytes / 1048576).toFixed(2)),
          meshes: expRes.mesh_count,
          verts: expRes.verts,
          tris: expRes.tris,
        });
        setStatus("ready", f.name);
      } else {
        setControls(true);
        setStatus("err", "No 3D meshes found in file.");
      }
    } else {
      const res = await webmcp.run_bpy({ code: `ub.reset()\nbpy.ops.import_scene.gltf(filepath="${guestPath}")` });
      if (res?.ok) {
        sceneLabel = f.name;
        setStatus("ready", f.name);
      }
      setControls(true);
    }
  } catch (err) {
    console.error("[unblender] file open error:", err);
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
  rpc,
  writeGuestFile,
  readGuestFile,
  viewport,
  onSceneUpdated: updateCutsUi,
  setStatus,
  getIdleLabel: () => sceneLabel,
});

async function resolveDistro(): Promise<{ bootUrl: string; totalBytes: number; etag: string; digest: string }> {
  if (cachedDistro) return cachedDistro;
  const head = await fetch(DISTRO_BASE, { method: "HEAD" });
  if (!head.ok) {
    throw new Error(head.headers.get("x-unoci-error") || `unoci HTTP ${head.status}`);
  }
  const totalBytes = Number(head.headers.get("content-length") || "0");
  const etag = head.headers.get("etag") || "";
  const digest = head.headers.get("x-unoci-digest")?.trim().toLowerCase() || "";
  const bootUrl = /^sha256:[a-f0-9]{64}$/.test(digest)
    ? DISTRO_BASE.replace(/:[^/]+$/, `@${digest}`)
    : DISTRO_BASE;
  cachedDistro = { bootUrl, totalBytes, etag, digest };
  return cachedDistro;
}

async function fetchSnapshotRaw(cacheKey?: string, forceReload = false): Promise<{
  raw: Uint8Array;
  wireBytes: number;
  encoding: string;
  fetchMs: number;
}> {
  const t0 = performance.now();
  if (cachedSnapRaw && !forceReload) return { raw: cachedSnapRaw, wireBytes: 0, encoding: "cached", fetchMs: 0 };
  const url = cacheKey && !SNAP_URL.includes("?") ? `${SNAP_URL}?v=${encodeURIComponent(cacheKey)}` : SNAP_URL;
  const res = await fetch(url, forceReload ? { cache: "reload" } : undefined);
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

async function bootColdFallback(
  bootUrl: string,
  preferredMiB: number,
  reason: string,
  lowMem: boolean,
  tTotal0: number
): Promise<void> {
  cachedSnapRaw = null;
  console.log("[unblender] Cold boot fallback:", { preferredMiB, reason, lowMem });

  const startMiB = Math.max(512, Math.min(preferredMiB, 2048));
  let reportedMiB = startMiB;
  vm = await createKernel({
    distro: { kind: "http", url: bootUrl },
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
  const totalMs = Math.round(performance.now() - tTotal0);

  overlay.classList.add("hidden");
  sceneLabel = "Ready";
  setStatus("ready", "Ready");
  setControls(true);
  revealPopoverAfterBoot();

  const metrics = {
    mode: "cold-fallback",
    fallbackReason: reason,
    lowMem,
    distro: bootUrl,
    memoryMiB: reportedMiB,
    zram: true,
    totalColdStartMs: totalMs,
    blender: ver,
  };
  (window as any).__BOOT_METRICS = metrics;
  console.log("[unblender] READY (fallback):", metrics);
}

async function boot() {
  const tTotal0 = performance.now();
  hasScene = false;
  hasAnimations = false;
  sceneLabel = "Ready";
  setControls(false);
  agentPopover.hidden = true;
  btnAgentInfo.hidden = true;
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
    const skipSnapUpFront = mobile || (typeof devMem === "number" && devMem <= 2);

    const distro = await resolveDistro();
    if (skipSnapUpFront) {
      const reason = mobile ? "mobile device" : `device reports ${devMem} GB`;
      console.log("[unblender] Skipping 2 GiB snapshot:", { autoMem, mobile, devMem });
      await bootColdFallback(distro.bootUrl, Math.max(autoMem.mib, 512), reason, true, tTotal0);
      return;
    }

    const snapKey = `${SNAP_MEM_MIB}-${(distro.digest || distro.etag || "v1").replace(/[^a-z0-9]/gi, "").slice(-12)}`;

    const tryRestore = async (forceReload: boolean) => {
      const snapData = await fetchSnapshotRaw(snapKey, forceReload);
      const tDec0 = performance.now();
      const snap = decodeSnapshot(snapData.raw);
      cachedSnapRaw = null;
      const decodeMs = Math.round(performance.now() - tDec0);

      const savedStamp = snap.disks?.[0]?.stamp || "";
      const savedEtag = savedStamp.match(/"[^"]+"$/)?.[0] || "";
      if (savedEtag && distro.etag && savedEtag !== distro.etag) {
        throw new Error("stale snapshot (ETag mismatch)");
      }

      const tRes0 = performance.now();
      vm = await createKernel({
        distro: { kind: "http", url: distro.bootUrl },
        memoryMiB: SNAP_MEM_MIB,
        cpus: 1,
        worker: true,
        restore: snap,
      });
      const restoreMs = Math.round(performance.now() - tRes0);
      return { snapData, decodeMs, restoreMs };
    };

    try {
      let restored;
      try {
        restored = await tryRestore(false);
      } catch (firstErr: any) {
        if (!isMemoryError(firstErr)) {
          console.warn("[unblender] Snapshot restore failed, retrying fresh fetch:", firstErr);
          restored = await tryRestore(true);
        } else {
          throw firstErr;
        }
      }

      const { snapData, decodeMs, restoreMs } = restored;
      const totalMs = Math.round(performance.now() - tTotal0);
      activeMemMiB = SNAP_MEM_MIB;

      overlay.classList.add("hidden");
      sceneLabel = "Ready";
      setStatus("ready", "Ready");
      setControls(true);
      revealPopoverAfterBoot();

      const metrics: Record<string, unknown> = {
        mode: "snapshot",
        distro: distro.bootUrl,
        memoryMiB: SNAP_MEM_MIB,
        zram: true,
        encoding: snapData.encoding,
        snapWireMB: Number((snapData.wireBytes / 1048576).toFixed(1)),
        snapRawMB: Number((snapData.raw.byteLength / 1048576).toFixed(1)),
        fetchDecompressMs: snapData.fetchMs,
        decodeMs,
        restoreMs,
        totalColdStartMs: totalMs,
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
        .catch((err) => {
          console.warn("[unblender] bg ping failed:", err);
        });
    } catch (snapErr: any) {
      const memErr = isMemoryError(snapErr);
      const reason = String(snapErr?.message || snapErr || "snapshot error").slice(0, 80);
      console.warn("[unblender] Snapshot restore failed, falling back to cold boot:", { memErr, reason, snapErr });
      await bootColdFallback(distro.bootUrl, memErr ? 1024 : SNAP_MEM_MIB, reason, memErr, tTotal0);
    }
  } catch (err) {
    console.error("[unblender] boot failed:", err);
    showFatalOverlay("Couldn't start Blender.");
  }
}

btnRetry.addEventListener("click", () => void boot());
void boot();
