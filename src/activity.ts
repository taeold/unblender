export type AgentToolEvent =
  | { phase: "start"; id: number; tool: string; args: Record<string, unknown> }
  | {
      phase: "end";
      id: number;
      tool: string;
      args: Record<string, unknown>;
      ok: boolean;
      durationMs: number;
      result?: any;
      error?: string;
    };

type EntryState = "running" | "done" | "err";

interface Summary {
  label: string;
  detail?: string;
  mono?: boolean;
  title?: string;
  genericDetail?: boolean;
}

interface EntryRecord {
  id: number;
  startedAt: number;
  state: EntryState;
  summary: Summary;
  slot: HTMLLIElement;
  iconEl: HTMLSpanElement;
  labelEl: HTMLSpanElement;
  detailEl: HTMLSpanElement;
  timeEl: HTMLSpanElement;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_ITEMS = 40;

function makeSvg(viewBox: string, size: number, cls?: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  if (cls) svg.setAttribute("class", cls);
  return svg;
}

function makeStatusIcon(state: EntryState, size = 12): SVGSVGElement {
  if (state === "running") {
    const svg = makeSvg("0 0 16 16", size, "activity-spin");
    const track = document.createElementNS(SVG_NS, "circle");
    track.setAttribute("cx", "8");
    track.setAttribute("cy", "8");
    track.setAttribute("r", "5.5");
    track.setAttribute("stroke", "currentColor");
    track.setAttribute("stroke-opacity", "0.24");
    track.setAttribute("stroke-width", "1.9");
    const arc = document.createElementNS(SVG_NS, "path");
    arc.setAttribute("d", "M8 2.5A5.5 5.5 0 0 1 13.5 8");
    arc.setAttribute("stroke", "currentColor");
    arc.setAttribute("stroke-width", "1.9");
    arc.setAttribute("stroke-linecap", "round");
    svg.append(track, arc);
    return svg;
  }
  const svg = makeSvg("0 0 16 16", size);
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", state === "done" ? "M3.2 8.4l3.1 3.1 6.5-6.8" : "M4.5 4.5l7 7M11.5 4.5l-7 7");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "2");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return svg;
}

function formatDuration(ms: number, live: boolean): string {
  const clamped = Math.max(0, ms);
  if (live) return `${(clamped / 1000).toFixed(1)}s`;
  if (clamped < 1000) return `${Math.max(1, Math.round(clamped))}ms`;
  if (clamped < 60000) return `${(clamped / 1000).toFixed(1)}s`;
  let mins = Math.floor(clamped / 60000);
  let secs = Math.round((clamped % 60000) / 1000);
  if (secs === 60) {
    mins += 1;
    secs = 0;
  }
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}

function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function shortError(err?: string): string {
  const lines = String(err || "Failed")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = (lines[lines.length - 1] || "Failed").replace(/^Error:\s*/i, "");
  return last.slice(0, 140);
}

function basename(p: string): string {
  return p.split("/").filter(Boolean).pop() || p;
}

function listPreview(items: string[], max = 2): string {
  const unique = [...new Set(items)];
  const head = unique.slice(0, max).join(", ");
  return unique.length > max ? `${head} +${unique.length - max}` : head;
}

function summarizeCode(code: string, exportFalse: boolean): Summary {
  const rawLines = code.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const nonComment = rawLines.filter((l) => !l.startsWith("#"));
  let firstComment: string | undefined;
  for (const line of rawLines.slice(0, 6)) {
    if (!line.startsWith("#") || line.startsWith("#!")) continue;
    const cleaned = line.replace(/^#+\s*/, "").replace(/\s*[-=]{2,}\s*$/g, "").trim();
    if (/[A-Za-z0-9]{3}/.test(cleaned)) {
      firstComment = cleaned.slice(0, 72);
      break;
    }
  }
  const title = rawLines.slice(0, 8).join("\n").slice(0, 280);
  const hasRender = /bpy\.ops\.render\.render\s*\(/.test(code);
  const hasCycles = /\bCYCLES\b/.test(code);
  const hasSave = /save_as_mainfile\s*\(/.test(code);
  const hasReset = /\bub\.reset\s*\(/.test(code);
  const renderPath = code.match(/\.filepath\s*=\s*["']([^"']+)["']/)?.[1];
  const assets = [...code.matchAll(/\bub\.import_asset\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
  const textures = [...code.matchAll(/\bub\.import_texture\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
  const hdris = [...code.matchAll(/\bub\.set_hdri\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
  const cuts = [...code.matchAll(/\bub\.add_cut\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
  const lights = (code.match(/\bub\.add_light\s*\(/g) || []).length;
  const measures = [...code.matchAll(/\bub\.measure\s*\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']/g)];
  const n = nonComment.length;

  if (hasRender) {
    return {
      label: hasCycles ? "Render Cycles" : "Render image",
      detail: firstComment || (renderPath ? basename(renderPath) : undefined),
      mono: !firstComment && Boolean(renderPath),
      title,
    };
  }
  if (hasSave && n <= 3 && !firstComment) return { label: "Save .blend", title };
  if (hasReset && n <= 2 && !firstComment) return { label: "Reset scene", title };
  if (hdris.length === 1 && assets.length === 0 && n <= 4) {
    return { label: "Set HDRI", detail: hdris[0], mono: true, title };
  }
  if (assets.length > 0 && n <= assets.length * 3 + 2) {
    return {
      label: assets.length === 1 ? "Place asset" : `Place ${assets.length} assets`,
      detail: listPreview(assets),
      mono: true,
      title,
    };
  }
  if (textures.length > 0 && n <= textures.length * 3 + 2) {
    return {
      label: textures.length === 1 ? "Load texture" : `Load ${textures.length} textures`,
      detail: listPreview(textures),
      mono: true,
      title,
    };
  }
  if (measures.length > 0 && n <= measures.length * 2 + 2) {
    return { label: "Measure distance", detail: `${measures[0][1]}, ${measures[0][2]}`, mono: true, title };
  }
  if (exportFalse && lights > 0 && cuts.length === 0) {
    return { label: "Update lighting", detail: firstComment || `${lights} ${lights === 1 ? "light" : "lights"}`, title };
  }
  if (cuts.length > 0 && lights === 0 && n <= cuts.length * 3 + 2) {
    return {
      label: cuts.length === 1 ? "Add camera cut" : `Add ${cuts.length} cuts`,
      detail: listPreview(cuts),
      title,
    };
  }
  if (firstComment) {
    return { label: hasReset ? "Build scene" : "Run script", detail: firstComment, title };
  }
  const count = n || rawLines.length;
  return {
    label: hasReset ? "Build scene" : "Run script",
    detail: count > 0 ? `${count} ${count === 1 ? "line" : "lines"}` : undefined,
    genericDetail: true,
    title,
  };
}

function summarizeStart(tool: string, args: Record<string, unknown>): Summary {
  switch (tool) {
    case "inspect":
      return { label: "Inspect scene" };
    case "search_assets": {
      const q = String(args.query || "").trim();
      const t = String(args.type || "all");
      const label =
        t === "textures" ? "Search textures" : t === "hdris" ? "Search HDRIs" : t === "models" ? "Search models" : "Search assets";
      return { label, detail: q ? `"${q}"` : undefined, title: q || undefined };
    }
    case "import_asset": {
      const id = String(args.id || "").trim();
      return { label: "Import asset", detail: id || undefined, mono: true, title: id || undefined };
    }
    case "run_bpy":
      return summarizeCode(String(args.code || ""), args.export === false);
    case "snapshot_view": {
      const focus = typeof args.focus === "string" && args.focus.trim() ? args.focus.trim() : "";
      const frameOnly = args.return_image === false;
      if (!frameOnly && Array.isArray(args.views) && args.views.length > 0) {
        const views = args.views.map((v) => String(v)).slice(0, 6).join(", ");
        const detail = focus ? `${focus} · ${views}` : views;
        return { label: "Capture views", detail, title: detail };
      }
      const target = String(args.cut || args.view || "viewport");
      const detail = focus ? `${target} · ${focus}` : target;
      return { label: frameOnly ? "Frame view" : "Snapshot view", detail, title: detail };
    }
    case "read_image": {
      const p = String(args.path || "").trim();
      const base = p ? basename(p) : undefined;
      return { label: "Read image", detail: base, mono: true, title: p || undefined };
    }
    case "undo":
      return { label: "Undo" };
    default:
      return { label: tool.replace(/_/g, " ") };
  }
}

function refineOnEnd(prev: Summary, tool: string, args: Record<string, unknown>, ok: boolean, result: any, error?: string): Summary {
  if (!ok) {
    const msg = shortError(error);
    return { ...prev, detail: msg, mono: false, title: msg };
  }
  switch (tool) {
    case "inspect": {
      const count = Array.isArray(result?.objects)
        ? result.objects.length
        : typeof result?.object_count === "number"
          ? result.object_count
          : null;
      return count !== null ? { ...prev, detail: `${count} ${count === 1 ? "object" : "objects"}` } : prev;
    }
    case "search_assets": {
      const q = String(args.query || "").trim();
      const count = typeof result?.count === "number" ? result.count : null;
      if (count === null) return prev;
      const suffix = count === 0 ? "none" : `${count} found`;
      return { ...prev, detail: q ? `"${q}" · ${suffix}` : suffix };
    }
    case "import_asset": {
      const kind = result?.type;
      const label = kind === "hdri" ? "Import HDRI" : kind === "texture" ? "Import texture" : kind === "model" ? "Import model" : prev.label;
      return { ...prev, label };
    }
    case "run_bpy": {
      if (prev.genericDetail && typeof result?.verts === "number" && result.verts > 0) {
        const meshes = typeof result?.mesh_count === "number" ? `${result.mesh_count} meshes · ` : "";
        return { ...prev, detail: `${meshes}${formatCount(result.verts)} verts` };
      }
      return prev;
    }
    case "read_image": {
      if (prev.detail && typeof result?.width === "number" && typeof result?.height === "number") {
        return { ...prev, detail: `${prev.detail} · ${result.width}×${result.height}`, mono: true };
      }
      return prev;
    }
    default:
      return prev;
  }
}

function applySummary(rec: EntryRecord, s: Summary) {
  rec.summary = s;
  rec.labelEl.textContent = s.label;
  if (s.detail) {
    rec.detailEl.hidden = false;
    rec.detailEl.classList.toggle("mono", Boolean(s.mono));
    if (s.mono) {
      const codeEl = document.createElement("code");
      codeEl.textContent = s.detail;
      rec.detailEl.replaceChildren(codeEl);
    } else {
      rec.detailEl.textContent = s.detail;
    }
  } else {
    rec.detailEl.textContent = "";
    rec.detailEl.hidden = true;
  }
  if (s.title) rec.slot.title = s.title;
  else rec.slot.removeAttribute("title");
}

export interface ActivityPanel {
  handleEvent: (ev: AgentToolEvent) => void;
  clear: () => void;
}

export function createActivityPanel(els: {
  panel: HTMLElement;
  toggle: HTMLButtonElement;
  headIcon: HTMLElement;
  count: HTMLElement;
  list: HTMLOListElement;
}): ActivityPanel {
  const entries = new Map<number, EntryRecord>();
  const order: EntryRecord[] = [];
  let totalCount = 0;
  let runningCount = 0;
  let collapsed = false;
  let tickTimer: number | null = null;
  let scrollCheckTimer: number | null = null;

  function syncHeadIcon() {
    if (collapsed && runningCount > 0) {
      if (els.headIcon.childElementCount === 0) {
        els.headIcon.replaceChildren(makeStatusIcon("running", 11));
      }
      els.headIcon.hidden = false;
    } else {
      els.headIcon.hidden = true;
      els.headIcon.replaceChildren();
    }
  }

  function syncScrollable() {
    const canScroll = els.list.scrollHeight - els.list.clientHeight > 2;
    const atBottom = els.list.scrollTop + els.list.clientHeight >= els.list.scrollHeight - 2;
    els.list.classList.toggle("fade-bottom", canScroll && !atBottom);
  }

  function scheduleScrollCheck(delay = 280) {
    if (scrollCheckTimer !== null) window.clearTimeout(scrollCheckTimer);
    scrollCheckTimer = window.setTimeout(() => {
      scrollCheckTimer = null;
      syncScrollable();
    }, delay);
  }

  function syncTimer() {
    if (runningCount > 0 && tickTimer === null) {
      tickTimer = window.setInterval(() => {
        const now = performance.now();
        for (const rec of entries.values()) {
          if (rec.state === "running") {
            rec.timeEl.textContent = formatDuration(now - rec.startedAt, true);
          }
        }
      }, 200);
    } else if (runningCount === 0 && tickTimer !== null) {
      window.clearInterval(tickTimer);
      tickTimer = null;
    }
    syncHeadIcon();
  }

  function setCollapsed(next: boolean) {
    collapsed = next;
    els.panel.classList.toggle("collapsed", collapsed);
    els.toggle.setAttribute("aria-expanded", String(!collapsed));
    syncHeadIcon();
    if (!collapsed) scheduleScrollCheck(240);
  }

  els.toggle.addEventListener("click", () => setCollapsed(!collapsed));
  els.list.addEventListener("scroll", syncScrollable, { passive: true });
  els.headIcon.hidden = true;

  function pushStart(id: number, tool: string, args: Record<string, unknown>) {
    const wasHidden = els.panel.hidden;
    totalCount += 1;
    runningCount += 1;
    els.count.textContent = String(totalCount);

    const slot = document.createElement("li");
    slot.className = wasHidden ? "activity-slot" : "activity-slot is-entering is-animating";
    slot.dataset.state = "running";

    const inner = document.createElement("div");
    inner.className = "activity-slot-inner";

    const row = document.createElement("div");
    row.className = "activity-row";

    const iconEl = document.createElement("span");
    iconEl.className = "activity-icon";
    iconEl.setAttribute("aria-hidden", "true");
    iconEl.appendChild(makeStatusIcon("running"));

    const text = document.createElement("div");
    text.className = "activity-text";
    const labelEl = document.createElement("span");
    labelEl.className = "activity-label";
    const detailEl = document.createElement("span");
    detailEl.className = "activity-detail";
    text.append(labelEl, detailEl);

    const timeEl = document.createElement("span");
    timeEl.className = "activity-time";
    timeEl.setAttribute("aria-hidden", "true");
    timeEl.textContent = "0.0s";

    row.append(iconEl, text, timeEl);
    inner.appendChild(row);
    slot.appendChild(inner);

    const rec: EntryRecord = {
      id,
      startedAt: performance.now(),
      state: "running",
      summary: { label: "" },
      slot,
      iconEl,
      labelEl,
      detailEl,
      timeEl,
    };
    applySummary(rec, summarizeStart(tool, args));

    const stickTop = els.list.scrollTop < 12;
    els.list.prepend(slot);
    if (stickTop) els.list.scrollTop = 0;

    entries.set(id, rec);
    order.unshift(rec);
    while (order.length > MAX_ITEMS) {
      const old = order.pop()!;
      if (old.state === "running") runningCount = Math.max(0, runningCount - 1);
      entries.delete(old.id);
      old.slot.remove();
    }

    if (wasHidden) {
      els.panel.classList.add("is-entering");
      els.panel.hidden = false;
      void els.panel.offsetWidth;
      requestAnimationFrame(() => els.panel.classList.remove("is-entering"));
    } else {
      void slot.getBoundingClientRect();
      requestAnimationFrame(() => slot.classList.remove("is-entering"));
      window.setTimeout(() => slot.classList.remove("is-animating"), 360);
    }

    syncTimer();
    scheduleScrollCheck(280);
  }

  function finishEntry(
    id: number,
    tool: string,
    args: Record<string, unknown>,
    ok: boolean,
    durationMs: number,
    result?: any,
    error?: string
  ) {
    const rec = entries.get(id);
    if (!rec) return;
    if (rec.state === "running") runningCount = Math.max(0, runningCount - 1);
    rec.state = ok ? "done" : "err";
    rec.slot.dataset.state = rec.state;
    rec.iconEl.replaceChildren(makeStatusIcon(rec.state));
    rec.timeEl.textContent = formatDuration(durationMs, false);
    rec.timeEl.removeAttribute("aria-hidden");
    applySummary(rec, refineOnEnd(rec.summary, tool, args, ok, result, error));
    if (rec.slot.classList.contains("is-entering")) {
      rec.slot.classList.add("is-instant");
      rec.slot.classList.remove("is-entering", "is-animating");
      void rec.slot.offsetHeight;
      rec.slot.classList.remove("is-instant");
    }
    if (ok) {
      rec.slot.classList.add("is-settled");
      window.setTimeout(() => rec.slot.classList.remove("is-settled"), 500);
    }
    syncTimer();
    scheduleScrollCheck(60);
  }

  return {
    handleEvent(ev) {
      if (ev.phase === "start") pushStart(ev.id, ev.tool, ev.args);
      else finishEntry(ev.id, ev.tool, ev.args, ev.ok, ev.durationMs, ev.result, ev.error);
    },
    clear() {
      entries.clear();
      order.length = 0;
      totalCount = 0;
      runningCount = 0;
      els.count.textContent = "0";
      els.list.replaceChildren();
      els.list.classList.remove("fade-bottom");
      els.panel.hidden = true;
      setCollapsed(false);
      syncTimer();
    },
  };
}
