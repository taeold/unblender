import fs from "node:fs";
import zlib from "node:zlib";
import { createKernel, encodeSnapshot, openDistroDisk } from "/home/exedev/.gemini/antigravity-cli/scratch/ungimp/node_modules/unkernel/dist/node.mjs";

const EROFS = process.argv[2] || "http://127.0.0.1:4185/unblender.erofs";
const EROFS_SHA256 = "7565af45de29b4ce2b39e16d40496c479c685773f3e841f2bfcb9e8e764bbd24";
const SNAP_OUT = "/home/exedev/.gemini/antigravity-cli/scratch/unblender/data/blender-warm.snap.gz";
const MEM_MIB = 640;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const sec = () => ((Date.now() - t0) / 1000).toFixed(2) + "s";

console.log(`[${sec()}] Cold booting ${EROFS} with sha256=${EROFS_SHA256.slice(0,12)}... (${MEM_MIB} MiB)...`);
const distroDisk = await openDistroDisk(EROFS, { sha256: EROFS_SHA256 });
const vm = await createKernel({
  distro: distroDisk,
  memoryMiB: MEM_MIB,
  cpus: 1,
  net: false,
});
console.log(`[${sec()}] Linux booted.`);

// Launch detached resident blender-headless daemon listening on /tmp/unblender.sock
await vm.exec("sh", ["-c", "nohup setsid /usr/local/bin/unblender-start </dev/null >/tmp/daemon.log 2>&1 & sleep 0.2"], { user: "root" });
console.log(`[${sec()}] Spawned detached unblender-start. Waiting for /tmp/unblender.ready...`);

let ready = false;
for (let i = 0; i < 120; i++) {
  await sleep(1000);
  const chk = await vm.exec("sh", ["-c", "[ -f /tmp/unblender.ready ] && cat /tmp/unblender.ready || true"], { user: "root" });
  if (chk.stdout.trim()) {
    const readMiB = ((vm.stats().block?.bytesRead ?? 0) / 1048576).toFixed(1);
    console.log(`[${sec()}] Blender daemon READY (${chk.stdout.trim()}), EROFS read=${readMiB} MiB!`);
    ready = true;
    break;
  }
  if (i === 20 || i === 45) {
    const log = await vm.exec("sh", ["-c", "ps -o pid,rss,comm | grep -E 'blender'; tail -n 10 /tmp/daemon.log 2>/dev/null || true"], { user: "root" });
    console.log(`[${sec()}] progress check:\n${log.stdout}`);
  }
}

if (!ready) {
  const log = await vm.exec("sh", ["-c", "cat /tmp/daemon.log 2>/dev/null || true"], { user: "root" });
  console.error("Timed out! Log:\n" + log.stdout);
  await vm.stop();
  process.exit(1);
}

// Warm-up RPC: run 1 tiny box + glTF export + reset so numpy/io_scene_gltf2 + kwemu JIT are HOT before snapshot!
const tWarm = Date.now();
const warmRes = await vm.exec("/usr/local/bin/unblender-rpc", [], {
  user: "root",
  input: JSON.stringify({
    op: "run_bpy",
    code: `
ub.reset()
m = ub.make_material("WarmMat", color=(0.2, 0.5, 0.9), rough=0.3, metal=0.2)
ub.add_box("WarmCube", (1, 1, 1), (0, 0, 0.5), material=m)
`,
  }) + "\n",
});
console.log(`[${sec()}] Warm-up glTF build+export took ${((Date.now()-tWarm)/1000).toFixed(2)}s: ${warmRes.stdout.slice(0, 220)}`);

// Reset to clean empty scene, remove temp files, and drop clean EROFS page cache to shrink snapshot!
await vm.exec("/usr/local/bin/unblender-rpc", [], {
  user: "root",
  input: JSON.stringify({ op: "run_bpy", code: "ub.reset()", export: false }) + "\n",
});
await vm.exec("sh", ["-c", "rm -rf /tmp/ub_undo/* /work/out/*; sync; echo 3 > /proc/sys/vm/drop_caches; free -m; ps -o pid,rss,comm | grep blender"], { user: "root" }).then((r) => console.log("Pre-snap mem (after drop_caches=3):\n" + r.stdout));

const bytesBeforeSnap = ((vm.stats().block?.bytesRead ?? 0) / 1048576).toFixed(1);
console.log(`[${sec()}] Total EROFS bytes paged in during cold boot + warm-up: ${bytesBeforeSnap} MiB`);

console.log(`[${sec()}] Taking snapshot (stop: true)...`);
const tSnap = Date.now();
const snap = await vm.snapshot({ stop: true });
const raw = encodeSnapshot(snap);
const gz = zlib.gzipSync(raw, { level: 6 });
fs.writeFileSync(SNAP_OUT, gz);
console.log(`[${sec()}] Snapshot saved in ${Date.now()-tSnap}ms! raw=${(raw.length/1048576).toFixed(1)} MiB, gzip=${(gz.length/1048576).toFixed(1)} MiB -> ${SNAP_OUT}`);
console.log("Snapshot disks:", JSON.stringify(snap.disks));
