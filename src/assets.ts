export interface AssetSearchResult {
  id: string;
  name: string;
  type: "model" | "hdri";
  tags: string[];
  dims_m?: number[];
}

export interface DownloadedAsset {
  id: string;
  type: "model" | "hdri";
  files: Array<{ relPath: string; bytes: Uint8Array }>;
  hdriBlobUrl?: string;
}

let modelsCache: Record<string, any> | null = null;
let hdrisCache: Record<string, any> | null = null;
const downloadedCache = new Map<string, DownloadedAsset>();

async function getModels(): Promise<Record<string, any>> {
  if (!modelsCache) {
    modelsCache = await fetch("https://api.polyhaven.com/assets?t=models", { mode: "cors" }).then((r) => r.json());
  }
  return modelsCache!;
}

async function getHdris(): Promise<Record<string, any>> {
  if (!hdrisCache) {
    hdrisCache = await fetch("https://api.polyhaven.com/assets?t=hdris", { mode: "cors" }).then((r) => r.json());
  }
  return hdrisCache!;
}

function tokenize(s: string): string[] {
  return (s || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function matchesToken(tokens: string[], w: string): boolean {
  const stem = w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w;
  for (const t of tokens) {
    if (t === w || t === stem || t === `${stem}s` || t === `${stem}es`) return true;
    if (w.length >= 4 && t.startsWith(w)) return true;
  }
  return false;
}

function toDimsMeters(dims: unknown): number[] | undefined {
  if (!Array.isArray(dims) || dims.length === 0) return undefined;
  return dims.map((n) => Number((Number(n) / 1000).toFixed(3)));
}

export async function searchAssets(
  query: string,
  type: "all" | "models" | "hdris" = "all",
  limit = 12
): Promise<AssetSearchResult[]> {
  const words = tokenize(query);
  const scored: Array<AssetSearchResult & { score: number }> = [];

  const scoreItem = (id: string, name: string, tags: string[] = [], cats: string[] = []) => {
    if (words.length === 0) return 1;
    const idT = tokenize(id);
    const nameT = tokenize(name);
    const tagT = tags.flatMap(tokenize);
    // Ignore `collection:*` categories so e.g. "mug" never matches "collection: smugglers_cove".
    const catT = cats.filter((c) => !c.toLowerCase().startsWith("collection:")).flatMap(tokenize);
    let sc = 0;
    let matched = 0;
    for (const w of words) {
      if (matchesToken(idT, w)) { sc += 5; matched++; }
      else if (matchesToken(nameT, w)) { sc += 4; matched++; }
      else if (matchesToken(tagT, w)) { sc += 3; matched++; }
      else if (matchesToken(catT, w)) { sc += 2; matched++; }
    }
    if (words.length > 1 && matched === words.length) sc += 4;
    return sc;
  };

  const wantModels = type === "all" || type === "models";
  const wantHdris = type === "all" || type === "hdris";
  const [models, hdris] = await Promise.all([wantModels ? getModels() : null, wantHdris ? getHdris() : null]);

  if (models) {
    for (const [id, v] of Object.entries(models)) {
      const sc = scoreItem(id, v.name || id, v.tags, v.categories);
      if (sc > 0) {
        scored.push({
          score: sc,
          id,
          name: v.name || id,
          type: "model",
          tags: (v.tags || []).slice(0, 6),
          dims_m: toDimsMeters(v.dimensions),
        });
      }
    }
  }
  if (hdris) {
    for (const [id, v] of Object.entries(hdris)) {
      const sc = scoreItem(id, v.name || id, v.tags, v.categories);
      if (sc > 0) scored.push({ score: sc, id, name: v.name || id, type: "hdri", tags: (v.tags || []).slice(0, 6) });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ score: _s, ...rest }) => rest);
}

export async function fetchAssetFiles(assetId: string): Promise<DownloadedAsset> {
  const cached = downloadedCache.get(assetId);
  if (cached) return cached;

  const [models, hdris] = await Promise.all([getModels(), getHdris()]);
  const isModel = Boolean(models[assetId]);
  const isHdri = Boolean(hdris[assetId]);
  if (!isModel && !isHdri) {
    throw new Error(`Asset '${assetId}' not found. Call search_assets first.`);
  }
  const filesJson = await fetch(`https://api.polyhaven.com/files/${assetId}`, { mode: "cors" }).then((r) => r.json());

  if (isHdri) {
    const entry = filesJson.hdri?.["1k"]?.hdr || filesJson.hdri?.["2k"]?.hdr;
    if (!entry) throw new Error(`No 1k/2k HDRI available for ${assetId}`);
    const resp = await fetch(entry.url, { mode: "cors" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${entry.url}`);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
    const out: DownloadedAsset = {
      id: assetId,
      type: "hdri",
      files: [],
      hdriBlobUrl: blobUrl,
    };
    downloadedCache.set(assetId, out);
    return out;
  }

  const gEntry = filesJson.gltf?.["1k"]?.gltf || filesJson.gltf?.["2k"]?.gltf;
  if (!gEntry) throw new Error(`No 1k/2k glTF available for ${assetId}`);

  const baseName = new URL(gEntry.url).pathname.split("/").pop() || `${assetId}.gltf`;
  const list: Array<{ relPath: string; url: string }> = [
    { relPath: baseName, url: gEntry.url },
    ...Object.entries<any>(gEntry.include || {}).map(([relPath, meta]) => ({ relPath, url: meta.url })),
  ];

  const files = await Promise.all(
    list.map(async ({ relPath, url }) => {
      const resp = await fetch(url, { mode: "cors" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${url}`);
      return { relPath, bytes: new Uint8Array(await resp.arrayBuffer()) };
    })
  );

  const out: DownloadedAsset = { id: assetId, type: "model", files };
  downloadedCache.set(assetId, out);
  return out;
}

export function getCachedHdriUrl(assetId: string): string | undefined {
  return downloadedCache.get(assetId)?.hdriBlobUrl;
}
