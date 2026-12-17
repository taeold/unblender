export interface AssetSearchResult {
  id: string;
  name: string;
  type: "model" | "model (rigged)" | "hdri";
  tags: string[];
  dims?: number[];
}

export interface DownloadedAsset {
  id: string;
  type: "model" | "model (rigged)" | "hdri";
  files: Array<{ relPath: string; bytes: Uint8Array }>;
  hdriBlobUrl?: string;
}

const RIGGED_CATALOG = [
  {
    id: "rig_soldier",
    name: "Soldier (Rigged Male Humanoid, Mixamo 49-bone Skeleton)",
    tags: ["human", "person", "man", "male", "character", "rigged", "mixamo", "actor"],
    url: "https://raw.githubusercontent.com/mrdoob/three.js/dev/examples/models/gltf/Soldier.glb",
    filename: "Soldier.glb",
  },
  {
    id: "rig_michelle",
    name: "Michelle (Rigged Female Humanoid, Mixamo 65-bone Skeleton)",
    tags: ["human", "person", "woman", "female", "character", "rigged", "mixamo", "actor"],
    url: "https://raw.githubusercontent.com/mrdoob/three.js/dev/examples/models/gltf/Michelle.glb",
    filename: "Michelle.glb",
  },
  {
    id: "rig_xbot",
    name: "Xbot (Articulated Mannequin, Mixamo Skeleton)",
    tags: ["human", "person", "mannequin", "character", "rigged", "mixamo", "blocking"],
    url: "https://raw.githubusercontent.com/mrdoob/three.js/dev/examples/models/gltf/Xbot.glb",
    filename: "Xbot.glb",
  },
];

let phCache: { models: Record<string, any>; hdris: Record<string, any> } | null = null;
const downloadedCache = new Map<string, DownloadedAsset>();

async function getPolyHavenCatalog() {
  if (phCache) return phCache;
  const [models, hdris] = await Promise.all([
    fetch("https://api.polyhaven.com/assets?t=models", { mode: "cors" }).then((r) => r.json()),
    fetch("https://api.polyhaven.com/assets?t=hdris", { mode: "cors" }).then((r) => r.json()),
  ]);
  phCache = { models, hdris };
  return phCache;
}

export async function searchAssets(
  query: string,
  type: "all" | "models" | "hdris" | "humans" = "all",
  limit = 12
): Promise<AssetSearchResult[]> {
  const cat = await getPolyHavenCatalog();
  const words = (query || "").toLowerCase().trim().split(/\s+/).filter(Boolean);
  const scored: Array<AssetSearchResult & { score: number }> = [];

  const scoreItem = (id: string, name: string, tags: string[] = [], cats: string[] = []) => {
    if (words.length === 0) return 1;
    const hay = `${id} ${name} ${tags.join(" ")} ${cats.join(" ")}`.toLowerCase();
    let sc = 0;
    for (const w of words) {
      if (id.toLowerCase().includes(w)) sc += 5;
      else if (name.toLowerCase().includes(w)) sc += 4;
      else if (tags.some((t) => t.toLowerCase().includes(w))) sc += 3;
      else if (hay.includes(w)) sc += 2;
    }
    return sc;
  };

  if (type === "all" || type === "models" || type === "humans") {
    for (const r of RIGGED_CATALOG) {
      const sc = scoreItem(r.id, r.name, r.tags, ["rigged", "human"]);
      if (sc > 0) scored.push({ score: sc + 2, id: r.id, name: r.name, type: "model (rigged)", tags: r.tags.slice(0, 6) });
    }
  }
  if (type === "all" || type === "models") {
    for (const [id, v] of Object.entries(cat.models)) {
      const sc = scoreItem(id, v.name || id, v.tags, v.categories);
      if (sc > 0) scored.push({ score: sc, id, name: v.name || id, type: "model", tags: (v.tags || []).slice(0, 6), dims: v.dimensions });
    }
  }
  if (type === "all" || type === "hdris") {
    for (const [id, v] of Object.entries(cat.hdris)) {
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

  const rig = RIGGED_CATALOG.find((r) => r.id === assetId);
  if (rig) {
    const resp = await fetch(rig.url, { mode: "cors" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${rig.url}`);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    const out: DownloadedAsset = {
      id: assetId,
      type: "model (rigged)",
      files: [{ relPath: rig.filename, bytes }],
    };
    downloadedCache.set(assetId, out);
    return out;
  }

  const cat = await getPolyHavenCatalog();
  const isModel = Boolean(cat.models[assetId]);
  const isHdri = Boolean(cat.hdris[assetId]);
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
      files: [{ relPath: `${assetId}_1k.hdr`, bytes: new Uint8Array(0) }],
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
