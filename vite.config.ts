import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

const DATA_DIR = path.resolve(__dirname, "data");

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

// Range-capable static file middleware for large .erofs & .snap.gz files
function serveLargeAssetsPlugin(): Plugin {
  const attach = (server: { middlewares: { use: Function } }) => {
    server.middlewares.use((req: any, res: any, next: any) => {
      const url = (req.url || "").split("?")[0];
      if (url !== "/unblender.erofs" && url !== "/blender-warm.snap.gz" && url !== "/blender-warm.snap") return next();
      const isEncodedSnap = url === "/blender-warm.snap";
      let fp = path.join(DATA_DIR, url.slice(1));
      let encoding: "zstd" | "gzip" | null = null;
      if (isEncodedSnap) {
        const ae = String(req.headers["accept-encoding"] || "").toLowerCase();
        const zstPath = path.join(DATA_DIR, "blender-warm.snap.zst");
        const gzPath = path.join(DATA_DIR, "blender-warm.snap.gz");
        if (ae.includes("zstd") && fs.existsSync(zstPath)) {
          fp = zstPath;
          encoding = "zstd";
        } else {
          fp = gzPath;
          encoding = "gzip";
        }
      }
      if (!fs.existsSync(fp)) {
        res.statusCode = 404;
        res.end("asset not found");
        return;
      }
      const stat = fs.statSync(fp);
      const total = stat.size;
      const etag = `"${path.basename(fp)}-${total}-${Math.floor(stat.mtimeMs)}"`;
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("ETag", etag);
      res.setHeader("Content-Type", "application/octet-stream");
      if (encoding) {
        res.setHeader("Content-Encoding", encoding);
        res.setHeader("Vary", "Accept-Encoding");
      }
      // Only send immutable when ?v= matches the snapshot's current EROFS digest (never cache a stale snapshot)
      let isCurrentVersioned = false;
      const q = (req.url || "").split("?")[1] || "";
      const vmParam = new URLSearchParams(q).get("v");
      if (vmParam && isEncodedSnap) {
        try {
          const metaPath = path.join(DATA_DIR, "snapshot-meta.json");
          if (fs.existsSync(metaPath)) {
            const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
            const expected = `${meta.memoryMiB}-${String(meta.digest || meta.etag || "").replace(/[^a-z0-9]/gi, "").slice(-12)}`;
            isCurrentVersioned = vmParam === expected;
          }
        } catch {}
      }
      res.setHeader("Cache-Control", isCurrentVersioned ? "public, max-age=31536000, immutable" : "no-cache");
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");

      if (req.headers["if-none-match"] === etag) {
        res.statusCode = 304;
        res.end();
        return;
      }

      if (req.method === "HEAD") {
        res.setHeader("Content-Length", String(total));
        res.end();
        return;
      }
      const range = req.headers.range as string | undefined;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
          res.statusCode = 206;
          res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
          res.setHeader("Content-Length", String(end - start + 1));
          fs.createReadStream(fp, { start, end }).pipe(res);
          return;
        }
      }
      res.setHeader("Content-Length", String(total));
      fs.createReadStream(fp).pipe(res);
    });
  };
  return {
    name: "serve-unblender-assets",
    configureServer: attach,
    configurePreviewServer: attach,
  };
}

export default defineConfig({
  plugins: [serveLargeAssetsPlugin()],
  optimizeDeps: {
    exclude: ["unkernel", "unkernel/web"],
  },
  server: {
    headers: isolationHeaders,
    allowedHosts: true,
  },
  preview: {
    headers: isolationHeaders,
    allowedHosts: true,
  },
  build: {
    target: "es2022",
  },
});
