import fs from "node:fs";
import { spawn } from "node:child_process";
import zlib from "node:zlib";
import { createKernel, encodeSnapshot } from "../node_modules/unkernel/dist/node.mjs";

const DISTRO_BASE = process.argv[2] || "https://unoci.dev/v0/ghcr.io/taeold/unblender:v1";
const MEM_MIB = Number(process.argv[3] || "2048");
const ZRAM = true;
const DATA_DIR = new URL("../data/", import.meta.url).pathname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const SNAP_ZST = `${DATA_DIR}blender-warm.snap.zst`;
const SNAP_BR = `${DATA_DIR}blender-warm.snap.br`;
const SNAP_GZ = `${DATA_DIR}blender-warm.snap.gz`;
const META_OUT = `${DATA_DIR}snapshot-meta.json`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const sec = () => ((Date.now() - t0) / 1000).toFixed(2) + "s";

// Resolve immutable digest URL from unoci.dev
console.log(`[${sec()}] HEAD ${DISTRO_BASE}...`);
const head = await fetch(DISTRO_BASE, { method: "HEAD" });
if (!head.ok) {
  throw new Error(`HEAD ${DISTRO_BASE} failed: HTTP ${head.status} ${head.headers.get("x-unoci-error") || ""}`);
}
const digest = (head.headers.get("x-unoci-digest") || "").trim().toLowerCase();
const etag = head.headers.get("etag") || "";
const totalBytes = Number(head.headers.get("content-length") || "0");
const bootUrl = /^sha256:[a-f0-9]{64}$/.test(digest)
  ? DISTRO_BASE.replace(/:[^/]+$/, `@${digest}`)
  : DISTRO_BASE;
console.log(`[${sec()}] Resolved ${bootUrl} (${(totalBytes / 1048576).toFixed(1)} MiB, etag=${etag})`);

console.log(`[${sec()}] Cold booting (${MEM_MIB} MiB, zram=${ZRAM})...`);
const vm = await createKernel({
  distro: bootUrl,
  memoryMiB: MEM_MIB,
  cpus: 1,
  zram: ZRAM,
  net: false,
});
console.log(`[${sec()}] Linux booted.`);

// Verify zram swap is active inside guest
const sw = await vm.exec("sh", ["-c", "cat /proc/swaps; free -m"], { user: "root" });
console.log(`[${sec()}] Guest memory/swap:\n${sw.stdout.trim()}`);

// Launch detached resident blender-headless daemon listening on /tmp/unblender.sock
await vm.exec(
  "sh",
  ["-c", "nohup setsid /usr/local/bin/unblender-start </dev/null >/tmp/daemon.log 2>&1 & sleep 0.2"],
  { user: "root" }
);
console.log(`[${sec()}] Spawned detached unblender-start. Waiting for /tmp/unblender.ready...`);

let ready = false;
for (let i = 0; i < 180; i++) {
  await sleep(1000);
  const chk = await vm.exec("sh", ["-c", "[ -f /tmp/unblender.ready ] && cat /tmp/unblender.ready || true"], {
    user: "root",
  });
  if (chk.stdout.trim()) {
    const readMiB = ((vm.stats().block?.bytesRead ?? 0) / 1048576).toFixed(1);
    console.log(`[${sec()}] Blender daemon READY (${chk.stdout.trim()}), EROFS read=${readMiB} MiB!`);
    ready = true;
    break;
  }
  if (i === 25 || i === 60 || i === 120) {
    const log = await vm.exec(
      "sh",
      ["-c", "ps -o pid,rss,comm | grep -E 'blender' || true; tail -n 10 /tmp/daemon.log 2>/dev/null || true"],
      { user: "root" }
    );
    console.log(`[${sec()}] progress check:\n${log.stdout.trim()}`);
  }
}

if (!ready) {
  const log = await vm.exec("sh", ["-c", "cat /tmp/daemon.log 2>/dev/null || true; dmesg | tail -n 15"], { user: "root" });
  console.error("Timed out! Log:\n" + log.stdout);
  await vm.stop();
  process.exit(1);
}

// Warm-up RPC: run 1 tiny box + glTF export + reset so numpy/io_scene_gltf2 + kwemu JIT are HOT
const tWarm = Date.now();
const warmRes = await vm.exec("/usr/local/bin/unblender-rpc", [], {
  user: "root",
  input:
    JSON.stringify({
      op: "run_bpy",
      code: `
ub.reset()
m = ub.make_material("WarmMat", color=(0.2, 0.5, 0.9), rough=0.3, metal=0.2)
ub.add_box("WarmCube", (1, 1, 1), (0, 0, 0.5), material=m)
`,
    }) + "\n",
});
console.log(
  `[${sec()}] Warm-up build+preview took ${((Date.now() - tWarm) / 1000).toFixed(2)}s: ${warmRes.stdout.slice(0, 220)}`
);

// Reset to clean empty scene, remove temp files, and drop clean EROFS page cache to shrink snapshot
await vm.exec("/usr/local/bin/unblender-rpc", [], {
  user: "root",
  input: JSON.stringify({ op: "run_bpy", code: "ub.reset()", export: false }) + "\n",
});
const memRes = await vm.exec(
  "sh",
  ["-c", "rm -rf /tmp/ub_undo/* /work/out/* /work/uploads/*; sync; echo 3 > /proc/sys/vm/drop_caches; free -m; ps -o pid,rss,comm | grep blender || true"],
  { user: "root" }
);
console.log("Pre-snap mem (after drop_caches=3):\n" + memRes.stdout.trim());

const bytesBeforeSnap = ((vm.stats().block?.bytesRead ?? 0) / 1048576).toFixed(1);
console.log(`[${sec()}] Total EROFS bytes paged in during cold boot + warm-up: ${bytesBeforeSnap} MiB`);

console.log(`[${sec()}] Taking snapshot (stop: true)...`);
const tSnap = Date.now();
const snap = await vm.snapshot({ stop: true });
const disks = snap.disks;
const raw = encodeSnapshot(snap);
console.log(`[${sec()}] Snapshot encoded in ${Date.now() - tSnap}ms! raw=${(raw.length / 1048576).toFixed(1)} MiB`);

// Compress to .zst, .br (preferred on Cloudflare Workers), and .gz (fallback) into .tmp files, then rename atomically
const zstTmp = `${SNAP_ZST}.tmp`;
const brTmp = `${SNAP_BR}.tmp`;
const gzTmp = `${SNAP_GZ}.tmp`;
console.log(`[${sec()}] Compressing zstd -12 -> ${SNAP_ZST}...`);
await new Promise((resolve, reject) => {
  const z = spawn("zstd", ["-12", "-T0", "-f", "-q", "-o", zstTmp], { stdio: ["pipe", "inherit", "inherit"] });
  z.on("error", reject);
  z.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`zstd exit ${code}`))));
  let off = 0;
  const CHUNK = 16 * 1024 * 1024;
  function pump() {
    while (off < raw.length) {
      const slice = raw.subarray(off, Math.min(off + CHUNK, raw.length));
      off += slice.length;
      if (!z.stdin.write(slice)) {
        z.stdin.once("drain", pump);
        return;
      }
    }
    z.stdin.end();
  }
  pump();
});

async function streamCompress(transform, outPath) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    out.on("error", reject);
    transform.on("error", reject);
    out.on("finish", resolve);
    transform.pipe(out);
    let off = 0;
    const CHUNK = 8 * 1024 * 1024;
    function pump() {
      while (off < raw.length) {
        const slice = raw.subarray(off, Math.min(off + CHUNK, raw.length));
        off += slice.length;
        if (!transform.write(slice)) {
          transform.once("drain", pump);
          return;
        }
      }
      transform.end();
    }
    pump();
  });
}

console.log(`[${sec()}] Compressing brotli -q 6 -> ${SNAP_BR}...`);
await streamCompress(
  zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
  brTmp
);

console.log(`[${sec()}] Compressing gzip -6 -> ${SNAP_GZ}...`);
await streamCompress(zlib.createGzip({ level: 6 }), gzTmp);

const zstSize = fs.statSync(zstTmp).size;
const brSize = fs.statSync(brTmp).size;
const gzSize = fs.statSync(gzTmp).size;
const snapKey = `${MEM_MIB}-${String(digest || etag || "v1").replace(/[^a-z0-9]/gi, "").slice(-12)}`;
const meta = {
  distroBase: DISTRO_BASE,
  bootUrl,
  digest,
  etag,
  snapKey,
  totalBytes,
  memoryMiB: MEM_MIB,
  zram: ZRAM,
  snapRawBytes: raw.length,
  snapZstBytes: zstSize,
  snapBrBytes: brSize,
  snapGzBytes: gzSize,
  erofsReadMiB: Number(bytesBeforeSnap),
  disks,
  capturedAt: new Date().toISOString(),
};
fs.renameSync(zstTmp, SNAP_ZST);
fs.renameSync(brTmp, SNAP_BR);
fs.renameSync(gzTmp, SNAP_GZ);
fs.writeFileSync(META_OUT, JSON.stringify(meta, null, 2) + "\n");
const pinnedOut = new URL("../src/snapshot.json", import.meta.url).pathname;
fs.writeFileSync(pinnedOut, JSON.stringify({ bootUrl, etag, snapKey, memoryMiB: MEM_MIB }, null, 2) + "\n");
console.log(
  `[${sec()}] DONE! snapKey=${snapKey} raw=${(raw.length / 1048576).toFixed(1)} MiB, zst=${(zstSize / 1048576).toFixed(1)} MiB, br=${(brSize / 1048576).toFixed(1)} MiB, gz=${(gzSize / 1048576).toFixed(1)} MiB`
);
