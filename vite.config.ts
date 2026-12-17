import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

const DATA_DIR = path.resolve(__dirname, "data");

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

function serveSnapshotPlugin(): Plugin {
  const attach = (server: { middlewares: { use: Function } }) => {
    server.middlewares.use((req: any, res: any, next: any) => {
      const [urlPath, query = ""] = (req.url || "").split("?");
      if (urlPath !== "/blender-warm.snap") return next();

      const ae = String(req.headers["accept-encoding"] || "").toLowerCase();
      const zstPath = path.join(DATA_DIR, "blender-warm.snap.zst");
      const gzPath = path.join(DATA_DIR, "blender-warm.snap.gz");
      const useZstd = ae.includes("zstd") && fs.existsSync(zstPath);
      const fp = useZstd ? zstPath : gzPath;
      const encoding = useZstd ? "zstd" : "gzip";

      if (!fs.existsSync(fp)) {
        res.statusCode = 404;
        res.end("snapshot not found");
        return;
      }

      const stat = fs.statSync(fp);
      const etag = `"${path.basename(fp)}-${stat.size}-${Math.floor(stat.mtimeMs)}"`;
      let isCurrentVersion = false;
      const vParam = new URLSearchParams(query).get("v");
      if (vParam) {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "snapshot-meta.json"), "utf8"));
          isCurrentVersion = vParam === meta.snapKey;
        } catch {}
      }

      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Encoding", encoding);
      res.setHeader("Vary", "Accept-Encoding");
      res.setHeader("ETag", etag);
      res.setHeader("Cache-Control", isCurrentVersion ? "public, max-age=31536000, immutable" : "no-cache");
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");

      if (req.headers["if-none-match"] === etag) {
        res.statusCode = 304;
        res.end();
        return;
      }
      res.setHeader("Content-Length", String(stat.size));
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(fp).pipe(res);
    });
  };
  return {
    name: "serve-unblender-snapshot",
    configureServer: attach,
    configurePreviewServer: attach,
  };
}

export default defineConfig({
  plugins: [serveSnapshotPlugin()],
  optimizeDeps: {
    exclude: ["unkernel", "unkernel/web"],
  },
  server: { headers: isolationHeaders, allowedHosts: true },
  preview: { headers: isolationHeaders, allowedHosts: true },
  build: { target: "es2022" },
});
