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
let cachedDistro: { bootUrl: string; totalBytes: number; etag: string; digest: string } | null = null;
let hasScene = false;
let hasAnimations = false;
let activeMemMiB = SNAP_MEM_MIB;
let activeBootMode: "snapshot" | "cold-fallback" = "snapshot";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setStatus(state: "ready" | "busy" | "err", text: string, detail?: string) {
  statusDot.className = `dot ${state}`;
  statusText.textContent = text;
  statusText.title = detail || text;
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
  hasAnimations = Boolean(meta.has_animations);
  setControls(Boolean(vm));
  const cuts = meta.cuts || [];
  if (cuts.length > 0) {
    cutSelect.innerHTML =
      `<option value="__orbit__">Free Orbit</option>` +
      cuts.map((c) => `<option value="${c.name}">${c.name} (${c.lens_mm}mm)</option>`).join("");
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
      setStatus("busy", "Preparing animation (.glb)…");
      const res = await rpc({ op: "export_glb" });
      if (!res.ok || !(res.glb_bytes > 0)) {
        setStatus("err", String(res.error || "Animation export failed").slice(0, 72));
        return;
      }
      const glb = await readGuestFile("/work/out/scene.glb");
      await viewport.loadGlb(glb, res.scene || {});
      setStatus("ready", `Blender 4.3 · ${res.export_s ?? 0}s`);
    } catch (err: any) {
      setStatus("err", String(err?.message || err).slice(0, 72));
      return;
    }
  }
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
    maxBuffer: 192 * 1024 * 1024,
  });
  const out = new Uint8Array(res.stdout.byteLength);
  out.set(res.stdout);
  return out;
}

async function waitForDaemon(onTick?: (elapsedSec: number) => void, timeoutSec = 180): Promise<string> {
  if (!vm) throw new Error("VM not booted");
  for (let i = 0; i < timeoutSec; i++) {
    const chk = await vm.exec("sh", ["-c", "[ -f /tmp/unblender.ready ] && cat /tmp/unblender.ready || true"], {
      user: "root",
    });
    if (chk.stdout.trim()) return chk.stdout.trim();
    onTick?.(i);
    await sleep(1000);
  }
  const log = await vm.exec("sh", ["-c", "tail -n 20 /tmp/daemon.log 2>/dev/null || true"], { user: "root" });
  throw new Error(`Blender daemon timed out. ${log.stdout.trim()}`);
}

async function startDaemon(onTick?: (elapsedSec: number) => void): Promise<string> {
  if (!vm) throw new Error("VM not booted");
  await vm.exec(
    "sh",
    ["-c", "rm -f /tmp/unblender.ready /tmp/unblender.sock && nohup setsid /usr/local/bin/unblender-start </dev/null >/tmp/daemon.log 2>&1 &"],
    { user: "root" }
  );
  return waitForDaemon(onTick);
}

async function diagnoseDaemonCrash(): Promise<string> {
  if (!vm) return "VM stopped";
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
    if (/oom|killed process|out of memory/i.test(out)) {
      return `Blender ran out of memory (${activeMemMiB} MiB + zram)`;
    }
    return out.replace(/\s+/g, " ").slice(0, 140) || "Blender daemon crashed";
  } catch {
    return "Blender daemon disconnected";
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
    const reason = await diagnoseDaemonCrash();
    console.error("[unblender] Empty RPC reply:", { exitCode: res.exitCode, stderr: res.stderr, reason });
    // Auto-restart daemon in background so user doesn't have to reload the page
    setStatus("busy", `${reason} - restarting…`, reason);
    void startDaemon()
      .then((ver) => setStatus("ready", `Blender ${ver} · Restarted (scene reset)`))
      .catch((e) => setStatus("err", "Restart failed - click Retry", String(e)));
    throw new Error(reason);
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

btnDlGlb.addEventListener("click", async () => {
  if (!vm || !hasScene) return;
  try {
    setStatus("busy", "Exporting .glb…");
    const res = await rpc({ op: "export_glb" });
    if (!res.ok || !(res.glb_bytes > 0)) {
      setStatus("err", String(res.error || "GLB export failed").slice(0, 72), String(res.error || ""));
      return;
    }
    setStatus("busy", `Downloading .glb (${(res.glb_bytes / 1048576).toFixed(1)} MB)…`);
    await triggerDownload("/work/out/scene.glb", "scene.glb");
    setStatus("ready", `Exported .glb · ${res.export_s ?? 0}s`);
  } catch (err: any) {
    setStatus("err", String(err?.message || err).slice(0, 72), String(err?.stack || err));
  }
});

btnDlBlend.addEventListener("click", async () => {
  if (!vm || !hasScene) return;
  try {
    setStatus("busy", "Saving .blend…");
    const res = await rpc({ op: "save_blend" });
    if (!res.ok) {
      setStatus("err", String(res.error || "Save failed").slice(0, 72), String(res.error || ""));
      return;
    }
    setStatus("busy", `Downloading .blend (${((res.blend_bytes || 0) / 1048576).toFixed(1)} MB)…`);
    await triggerDownload("/work/out/scene.blend", "scene.blend");
    setStatus("ready", `Saved .blend · ${res.save_s ?? 0}s`);
  } catch (err: any) {
    setStatus("err", String(err?.message || err).slice(0, 72), String(err?.stack || err));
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
    setStatus("err", "Unzip first and open a .blend or .glb file");
    return;
  }
  const tAll0 = performance.now();
  const sizeMB = (f.size / 1048576).toFixed(1);
  try {
    setStatus("busy", `Reading ${safe} (${sizeMB} MB)…`);
    const bytes = new Uint8Array(await f.arrayBuffer());
    setStatus("busy", `Uploading ${safe} (${sizeMB} MB)…`);
    // Clear previous uploads so old .blend files don't accumulate in guest RAM/tmpfs
    await vm.exec("sh", ["-c", "rm -rf /work/uploads/* && mkdir -p /work/uploads"], { user: "root" });
    const guestPath = `/work/uploads/${safe}`;
    await writeGuestFile(guestPath, bytes);
    if (lower.endsWith(".blend")) {
      setStatus("busy", `Opening ${safe} in Blender…`);
      const openRes = await rpc({ op: "open_blend", filepath: guestPath, export: false });
      if (!openRes.ok) {
        const msg = String(openRes.error || "Failed to open .blend").trim();
        console.error("[unblender] open_blend failed:\n" + msg);
        setStatus("err", msg.split("\n").pop()?.slice(0, 72) || "Open failed", msg);
        return;
      }
      const meshHint = openRes.mesh_count ? `${openRes.mesh_count} meshes` : "meshes";
      const vertHint = openRes.verts ? ` (${(openRes.verts / 1000).toFixed(0)}k verts)` : "";
      setStatus("busy", `Extracting ${meshHint}${vertHint}…`);
      const expRes = await rpc({ op: "export_ubm", include_objects: false });
      if (!expRes.ok) {
        const msg = String(expRes.error || "Mesh preview failed").trim();
        console.error("[unblender] export_ubm failed:\n" + msg);
        setStatus("err", msg.split("\n").pop()?.slice(0, 72) || "Preview failed", msg);
        return;
      }
      if (expRes.ubm_bytes > 0) {
        setStatus("busy", `Transferring preview (${(expRes.ubm_bytes / 1048576).toFixed(1)} MB)…`);
        const ubm = await readGuestFile("/work/out/scene.ubm");
        setStatus("busy", `Rendering ${expRes.mesh_count ?? 0} meshes…`);
        await viewport.loadUbm(ubm, expRes.scene || {});
        updateCutsUi(expRes.scene || {}, true);
        const totalS = ((performance.now() - tAll0) / 1000).toFixed(2);
        setStatus(
          "ready",
          `Opened ${safe} · ${totalS}s (${expRes.mesh_count ?? 0} meshes)`,
          `open=${openRes.exec_s}s extract=${expRes.export_s}s size=${(expRes.ubm_bytes / 1048576).toFixed(2)} MB verts=${expRes.verts ?? 0} tris=${expRes.tris ?? 0}`
        );
      } else {
        setStatus("err", "No exportable meshes in .blend");
      }
    } else if (lower.endsWith(".glb") || lower.endsWith(".gltf")) {
      setStatus("busy", `Importing ${safe}…`);
      await webmcp.run_bpy({ code: `ub.reset()\nbpy.ops.import_scene.gltf(filepath="${guestPath}")` });
    } else {
      setStatus("err", `Unsupported file: ${safe} (use .blend or .glb)`);
    }
  } catch (err: any) {
    const msg = String(err?.message || err || "Open failed");
    console.error("[unblender] file open error:", err);
    if (!statusText.textContent?.includes("restarting")) {
      setStatus("err", msg.slice(0, 72), String(err?.stack || msg));
    }
  }
});

btnReset.addEventListener("click", async () => {
  if (!vm) return;
  setStatus("busy", "Resetting…");
  await vm.exec("sh", ["-c", "rm -rf /work/uploads/* /work/out/* /tmp/ub_undo/*"], { user: "root" });
  await rpc({ op: "run_bpy", code: "ub.reset()", export: false });
  viewport.resetToStarter();
  updateCutsUi({}, false);
  setStatus("ready", `Blender 4.3 · ${activeMemMiB} MiB`);
});

const webmcp = registerUnblenderWebMcp({
  rpc,
  writeGuestFile,
  readGuestFile,
  viewport,
  onSceneUpdated: updateCutsUi,
  setStatus,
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
  // Native browser Content-Encoding (zstd preferred, gzip fallback) in C++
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
  return (
    typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent ?? "")
  );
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
  activeBootMode = "cold-fallback";
  cachedSnapRaw = null;
  const label = lowMem ? `low-memory mode (${reason})` : `cold boot (${reason})`;
  overlayText.textContent = `Starting Blender - ${label}…`;
  setProgress("indeterminate");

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
  const ver = await startDaemon((sec) => {
    if (sec > 0 && sec % 3 === 0) {
      overlayText.textContent = `Starting Blender (${reportedMiB} MiB + zram)… ${sec}s`;
    }
  });
  const totalMs = Math.round(performance.now() - tTotal0);
  overlay.classList.add("hidden");
  setStatus("ready", `Blender ${ver} · ${reportedMiB} MiB · ${(totalMs / 1000).toFixed(1)}s`, reason);
  setControls(true);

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
  setControls(false);
  overlay.classList.remove("hidden");
  btnRetry.hidden = true;
  errorLog.hidden = true;
  overlayTitle.textContent = "Blender in browser";
  overlayText.textContent = "Loading…";
  setProgress("indeterminate");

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
    // Only skip the 2 GiB snapshot up front on mobile or <=2 GB devices.
    // Some desktop browsers clamp navigator.deviceMemory to 4 GB for privacy; on desktop,
    // attempt the 2 GiB snapshot and let a real RangeError/allocation failure trigger fallback.
    const skipSnapUpFront = mobile || (typeof devMem === "number" && devMem <= 2);

    const distro = await resolveDistro();
    if (skipSnapUpFront) {
      const reason = mobile ? "mobile device" : `device reports ${devMem} GB`;
      console.log("[unblender] Skipping 2 GiB snapshot up front:", { autoMem, mobile, devMem });
      await bootColdFallback(distro.bootUrl, Math.max(autoMem.mib, 512), reason, true, tTotal0);
      return;
    }

    const snapKey = `${SNAP_MEM_MIB}-${(distro.digest || distro.etag || "v1").replace(/[^a-z0-9]/gi, "").slice(-12)}`;

    const tryRestore = async (forceReload: boolean) => {
      const snapData = await fetchSnapshotRaw(snapKey, forceReload);
      overlayText.textContent = "Restoring…";
      setProgress("indeterminate");

      const tDec0 = performance.now();
      const snapRaw = snapData.raw;
      const snap = decodeSnapshot(snapRaw);
      cachedSnapRaw = null; // Free encoded snapshot buffer immediately (~300-350 MiB)
      const decodeMs = Math.round(performance.now() - tDec0);

      const savedStamp = snap.disks?.[0]?.stamp || "";
      const savedEtag = savedStamp.match(/"[^"]+"$/)?.[0] || "";
      if (savedEtag && distro.etag && savedEtag !== distro.etag) {
        throw new Error(`stale snapshot (ETag mismatch)`);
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
          console.warn("[unblender] Snapshot restore failed, retrying with fresh fetch:", firstErr);
          overlayText.textContent = "Refreshing snapshot…";
          restored = await tryRestore(true);
        } else {
          throw firstErr;
        }
      }

      const { snapData, decodeMs, restoreMs } = restored;
      const totalMs = Math.round(performance.now() - tTotal0);
      activeMemMiB = SNAP_MEM_MIB;
      activeBootMode = "snapshot";

      overlay.classList.add("hidden");
      setStatus("ready", `Blender 4.3 · ${(totalMs / 1000).toFixed(2)}s`);
      setControls(true);

      const metrics: Record<string, unknown> = {
        mode: activeBootMode,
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
    } catch (snapErr: any) {
      const memErr = isMemoryError(snapErr);
      const reason = String(snapErr?.message || snapErr || "snapshot error").slice(0, 80);
      console.warn("[unblender] Snapshot restore failed, falling back to cold boot:", { memErr, reason, snapErr });
      await bootColdFallback(distro.bootUrl, memErr ? 1024 : SNAP_MEM_MIB, reason, memErr, tTotal0);
    }
  } catch (err: any) {
    console.error("[unblender] boot failed:", err);
    setStatus("err", "Boot failed", String(err?.stack || err));
    overlayText.textContent = "Failed to start Blender";
    errorLog.textContent = String(err?.stack || err);
    errorLog.hidden = false;
    btnRetry.hidden = false;
  }
}

btnRetry.addEventListener("click", () => void boot());
void boot();
