import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RGBELoader } from "three/examples/jsm/loaders/RGBELoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { getCachedHdriUrl } from "./assets";

export interface CutMeta {
  name: string;
  location: [number, number, number];
  target: [number, number, number];
  lens_mm: number;
  start_frame: number;
  end_frame: number;
}

export interface LightMeta {
  name: string;
  type: "POINT" | "SPOT" | "SUN" | "AREA";
  color: [number, number, number];
  energy: number;
  pos: [number, number, number];
  dir: [number, number, number];
  shadow?: boolean;
  spot_size?: number;
  spot_blend?: number;
  size?: number;
}

export interface SceneMeta {
  scene_id?: string;
  revision?: number;
  active_camera?: string | null;
  cuts?: CutMeta[];
  hdri?: { id: string; exposure?: number; bg_blur?: number } | null;
  world_bg?: [number, number, number, number] | null;
  lights?: LightMeta[];
  frame_range?: [number, number];
  fps?: number;
  has_animations?: boolean;
}

export class UnblenderViewport {
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private pmrem: THREE.PMREMGenerator;
  private defaultEnv: THREE.Texture;
  private defaultKey: THREE.DirectionalLight;
  private defaultHemi: THREE.HemisphereLight;
  private sceneLights: THREE.Group;
  private grid: THREE.GridHelper;
  private starterCube: THREE.Mesh;
  private rootGroup: THREE.Group | null = null;
  private mixer: THREE.AnimationMixer | null = null;
  private gltfLoader = new GLTFLoader();
  private rgbeLoader = new RGBELoader();
  private loadedHdriId: string | null = null;
  private texCache = new Map<string, THREE.Texture>();
  private meta: SceneMeta = {};
  private playing = false;
  private currentFrame = 1;
  private activeCut: string | null = null;
  private lastNow = performance.now();
  private rafId: number | null = null;
  private needsRender = false;
  private interacting = false;
  private dampingActive = false;
  private ignoreControlsChange = false;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x23262d);

    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.defaultEnv = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = this.defaultEnv;
    this.scene.environmentIntensity = 0.72;

    this.camera = new THREE.PerspectiveCamera(40, window.innerWidth / window.innerHeight, 0.05, 150);
    this.camera.position.set(3.2, 2.3, 3.6);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.target.set(0, 0.75, 0);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.update();

    // Blender-style dark floor grid
    this.grid = new THREE.GridHelper(20, 20, 0x4b5263, 0x323640);
    this.scene.add(this.grid);

    // Classic studio lighting (active when the Blender scene has no lights of its own)
    const key = new THREE.DirectionalLight(0xfff6e8, 2.1);
    key.position.set(5, 8, 5);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.near = 0.2;
    key.shadow.camera.far = 30;
    key.shadow.camera.left = -4;
    key.shadow.camera.right = 4;
    key.shadow.camera.top = 4;
    key.shadow.camera.bottom = -4;
    key.shadow.bias = -0.0002;
    key.shadow.normalBias = 0.005;
    this.scene.add(key);
    this.scene.add(key.target);
    this.defaultKey = key;

    this.defaultHemi = new THREE.HemisphereLight(0xcbe0ff, 0x363432, 0.55);
    this.scene.add(this.defaultHemi);

    this.sceneLights = new THREE.Group();
    this.scene.add(this.sceneLights);

    // Iconic Blender default cube shown until first scene loads
    const cubeGeo = new THREE.BoxGeometry(1.2, 1.2, 1.2);
    const cubeMat = new THREE.MeshStandardMaterial({ color: 0xb8beca, roughness: 0.42, metalness: 0.05 });
    this.starterCube = new THREE.Mesh(cubeGeo, cubeMat);
    this.starterCube.position.set(0, 0.6, 0);
    this.starterCube.castShadow = true;
    this.starterCube.receiveShadow = true;
    this.scene.add(this.starterCube);

    window.addEventListener("resize", () => {
      this.camera.aspect = window.innerWidth / window.innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(window.innerWidth, window.innerHeight);
      this.markDirty(false);
    });

    this.controls.addEventListener("start", () => {
      this.interacting = true;
      this.dampingActive = true;
      this.scheduleLoop();
    });
    this.controls.addEventListener("end", () => {
      this.interacting = false;
      this.dampingActive = true;
      this.scheduleLoop();
    });
    this.controls.addEventListener("change", () => {
      if (this.ignoreControlsChange) return;
      this.dampingActive = true;
      this.needsRender = true;
      this.scheduleLoop();
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && (this.playing || this.needsRender || this.interacting || this.dampingActive)) {
        this.lastNow = performance.now();
        this.scheduleLoop();
      }
    });

    this.renderNow(true);
  }

  private scheduleLoop(resetClock = true): void {
    if (this.rafId !== null || document.hidden) return;
    if (resetClock) this.lastNow = performance.now();
    this.rafId = requestAnimationFrame(this.tick);
  }

  private markDirty(shadows = false): void {
    if (shadows) this.renderer.shadowMap.needsUpdate = true;
    this.needsRender = true;
    this.scheduleLoop();
  }

  private renderNow(shadows = false): void {
    if (shadows) this.renderer.shadowMap.needsUpdate = true;
    this.needsRender = false;
    this.renderer.render(this.scene, this.camera);
  }

  private syncControls(): boolean {
    this.ignoreControlsChange = true;
    try {
      return this.controls.update();
    } finally {
      this.ignoreControlsChange = false;
    }
  }

  private tick = (now: number): void => {
    this.rafId = null;
    const dt = Math.min(0.05, (now - this.lastNow) / 1000);
    this.lastNow = now;
    let keepRunning = false;

    if (this.playing) {
      const fps = this.meta.fps || 24;
      const [s, e] = this.meta.frame_range || [1, 96];
      this.currentFrame += dt * fps;
      if (this.currentFrame > e) this.currentFrame = s;
      this.applyFrame(Math.floor(this.currentFrame), true);
      if (this.mixer) this.renderer.shadowMap.needsUpdate = true;
      this.needsRender = true;
      keepRunning = true;
    } else if (this.interacting || this.dampingActive) {
      const moved = this.syncControls();
      if (moved) {
        this.needsRender = true;
        keepRunning = true;
      } else if (this.interacting) {
        keepRunning = true;
      } else {
        this.dampingActive = false;
      }
    }

    if (this.needsRender && !document.hidden) {
      this.needsRender = false;
      this.renderer.render(this.scene, this.camera);
    }
    if (keepRunning && !document.hidden) {
      this.scheduleLoop(false);
    }
  };

  private bl2three(p: [number, number, number]): THREE.Vector3 {
    return new THREE.Vector3(p[0], p[2], -p[1]);
  }

  private async applyHdri(hdri: SceneMeta["hdri"]): Promise<void> {
    if (!hdri) {
      this.scene.environment = this.defaultEnv;
      this.scene.background = new THREE.Color(0x23262d);
      this.grid.visible = true;
      this.loadedHdriId = null;
      return;
    }
    this.renderer.toneMappingExposure = hdri.exposure ?? 1.0;
    if (this.loadedHdriId === hdri.id) return;
    const blobUrl = getCachedHdriUrl(hdri.id);
    if (!blobUrl) return;
    await new Promise<void>((resolve, reject) => {
      this.rgbeLoader.load(
        blobUrl,
        (tex) => {
          tex.mapping = THREE.EquirectangularReflectionMapping;
          this.scene.environment = this.pmrem.fromEquirectangular(tex).texture;
          this.scene.environmentIntensity = 1.0;
          this.scene.background = tex;
          this.scene.backgroundBlurriness = hdri.bg_blur ?? 0.04;
          this.grid.visible = false;
          this.loadedHdriId = hdri.id;
          resolve();
        },
        undefined,
        reject
      );
    });
  }

  private getSceneSphere(): THREE.Sphere {
    const box = new THREE.Box3();
    if (this.rootGroup) box.setFromObject(this.rootGroup);
    else box.setFromObject(this.starterCube);
    if (box.isEmpty()) box.set(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5));
    return box.getBoundingSphere(new THREE.Sphere());
  }

  private fitDirShadow(light: THREE.DirectionalLight, center: THREE.Vector3, radius: number, dirToLight: THREE.Vector3): void {
    const r = Math.max(0.8, Math.min(radius * 1.45, 24));
    light.target.position.copy(center);
    light.position.copy(center).addScaledVector(dirToLight, Math.max(4, r * 2.4));
    light.shadow.camera.left = -r;
    light.shadow.camera.right = r;
    light.shadow.camera.top = r;
    light.shadow.camera.bottom = -r;
    light.shadow.camera.near = 0.1;
    light.shadow.camera.far = Math.max(16, r * 6);
    light.shadow.camera.updateProjectionMatrix();
    light.target.updateMatrixWorld();
  }

  private applyLights(lights?: LightMeta[]): void {
    while (this.sceneLights.children.length > 0) {
      const ch = this.sceneLights.children.pop()!;
      const l = ch as THREE.Light & { shadow?: { map?: THREE.WebGLRenderTarget | null }; dispose?: () => void };
      l.shadow?.map?.dispose();
      l.dispose?.();
    }
    const sphere = this.getSceneSphere();
    const hasHdri = Boolean(this.loadedHdriId);
    const list = (lights || []).filter((l) => l.energy > 0);

    if (list.length === 0) {
      this.defaultKey.visible = true;
      this.fitDirShadow(this.defaultKey, sphere.center, sphere.radius, new THREE.Vector3(5, 8, 5).normalize());
      this.defaultHemi.intensity = 0.55;
      this.scene.environmentIntensity = hasHdri ? 1.0 : 0.72;
      return;
    }

    this.defaultKey.visible = false;
    this.defaultHemi.intensity = hasHdri ? 0.0 : 0.22;
    this.scene.environmentIntensity = hasHdri ? 0.55 : 0.35;

    // Cap shadow-casting lights to the 4 strongest so WebGL2 texture units stay safe.
    const ranked = [...list].sort((a, b) => (b.type === "SUN" ? b.energy * 100 : b.energy) - (a.type === "SUN" ? a.energy * 100 : a.energy));
    let shadowsLeft = 4;

    for (const lm of ranked) {
      const col = new THREE.Color().setRGB(lm.color[0], lm.color[1], lm.color[2], THREE.LinearSRGBColorSpace);
      const canShadow = lm.shadow !== false && shadowsLeft > 0;
      const pos = this.bl2three(lm.pos);
      const dir = this.bl2three(lm.dir).normalize();

      if (lm.type === "SUN") {
        const sun = new THREE.DirectionalLight(col, lm.energy);
        this.sceneLights.add(sun);
        this.sceneLights.add(sun.target);
        if (canShadow) {
          shadowsLeft--;
          sun.castShadow = true;
          sun.shadow.mapSize.set(2048, 2048);
          sun.shadow.bias = -0.0002;
          sun.shadow.normalBias = 0.005;
        }
        this.fitDirShadow(sun, sphere.center, sphere.radius, dir.clone().negate());
      } else if (lm.type === "POINT") {
        const pt = new THREE.PointLight(col, lm.energy / (4 * Math.PI), 0, 2);
        pt.position.copy(pos);
        if (canShadow) {
          shadowsLeft--;
          pt.castShadow = true;
          pt.shadow.mapSize.set(1024, 1024);
          pt.shadow.camera.near = 0.05;
          pt.shadow.camera.far = Math.max(16, sphere.radius * 5);
          pt.shadow.bias = -0.0002;
          pt.shadow.normalBias = 0.005;
        }
        this.sceneLights.add(pt);
      } else {
        const isArea = lm.type === "AREA";
        const angle = isArea ? Math.PI * 0.44 : Math.min(Math.PI / 2, (lm.spot_size ?? Math.PI / 4) * 0.5);
        const penumbra = isArea ? 0.9 : Math.max(0, Math.min(1, lm.spot_blend ?? 0.3));
        // Blender AREA lights emit over a hemisphere (W/pi normal cd), POINT/SPOT over a sphere (W/4pi).
        const intensity = isArea ? lm.energy / Math.PI : lm.energy / (4 * Math.PI);
        const spot = new THREE.SpotLight(col, intensity, 0, angle, penumbra, 2);
        spot.position.copy(pos);
        spot.target.position.copy(pos).add(dir);
        this.sceneLights.add(spot);
        this.sceneLights.add(spot.target);
        spot.target.updateMatrixWorld();
        if (canShadow) {
          shadowsLeft--;
          spot.castShadow = true;
          spot.shadow.mapSize.set(1024, 1024);
          spot.shadow.camera.near = 0.05;
          spot.shadow.camera.far = Math.max(16, sphere.radius * 5);
          spot.shadow.bias = -0.00015;
          spot.shadow.normalBias = 0.004;
        }
      }
    }
  }

  private applyWorldBg(worldBg?: [number, number, number, number] | null): void {
    if (this.loadedHdriId) return;
    if (worldBg && worldBg.length >= 4 && worldBg[3] > 0) {
      this.grid.visible = false;
      const s = worldBg[3];
      const r = worldBg[0] * s, g = worldBg[1] * s, b = worldBg[2] * s;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      this.scene.background = new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace);
      this.defaultHemi.color.setRGB(worldBg[0], worldBg[1], worldBg[2], THREE.LinearSRGBColorSpace).lerp(new THREE.Color(0xffffff), 0.2);
      this.defaultHemi.intensity = Math.max(0.14, Math.min(1.1, lum * 0.9 + 0.12));
    } else {
      this.grid.visible = true;
      this.scene.background = new THREE.Color(0x23262d);
      this.defaultHemi.color.setHex(0xcbe0ff);
    }
  }

  getCachedTextureKeys(): string[] {
    return Array.from(this.texCache.keys());
  }

  private clearTexCache(): void {
    for (const t of this.texCache.values()) t.dispose();
    this.texCache.clear();
  }

  private disposeRoot(): void {
    if (!this.rootGroup) return;
    const cachedSources = new Set<unknown>();
    for (const t of this.texCache.values()) cachedSources.add(t.source);
    const mats = new Set<THREE.Material>();
    const texs = new Set<THREE.Texture>();
    this.rootGroup.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) {
        m.geometry?.dispose();
        const arr = Array.isArray(m.material) ? m.material : [m.material];
        for (const mat of arr) if (mat) mats.add(mat);
      }
    });
    for (const mat of mats) {
      for (const v of Object.values(mat)) {
        const tv = v as THREE.Texture | undefined;
        if (tv && tv.isTexture && tv !== this.defaultEnv && !cachedSources.has(tv.source)) {
          texs.add(tv);
        }
      }
      mat.dispose();
    }
    for (const t of texs) t.dispose();
    this.scene.remove(this.rootGroup);
    this.rootGroup = null;
    this.mixer = null;
  }

  async loadUbm(bytes: Uint8Array, meta: SceneMeta = {}): Promise<void> {
    this.meta = meta;
    await this.applyHdri(meta.hdri ?? null);
    this.disposeRoot();
    this.starterCube.visible = false;

    const ab = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
      ? bytes.buffer
      : new Uint8Array(bytes).buffer;
    const dv = new DataView(ab);
    const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
    if (magic !== "UBM1") throw new Error(`Bad UBM magic: ${magic}`);
    const hdrLen = dv.getUint32(4, true);
    const hdrText = new TextDecoder().decode(new Uint8Array(ab, 8, hdrLen)).replace(/\0+$/, "");
    const hdr = JSON.parse(hdrText) as {
      meshes: Array<{
        n: string;
        p?: string;
        nv: number;
        nt: number;
        idx: boolean;
        flat: boolean;
        po: number;
        io?: number;
        uo?: number;
        no?: number;
        co?: number;
        ms: number[];
        mw: number[];
        g?: Array<[number, number, number]>;
      }>;
      materials: Array<{
        c: [number, number, number];
        a: number;
        r: number;
        m: number;
        e: [number, number, number];
        es: number;
        t: number;
        rt?: number;
        mt?: number;
        nt?: number;
        ns?: number;
        uvs?: [number, number];
        vc?: number;
      }>;
      textures: Array<{ key?: string; cached?: boolean; mime?: string; off?: number; len?: number; srgb?: boolean }>;
    };
    const dataBase = 8 + hdrLen;

    // Decode unique raw textures once and reuse cached entries across edits
    const decodedTex: Array<THREE.Texture | null> = await Promise.all(
      (hdr.textures || []).map(async (t) => {
        const srgbFlag = t.srgb === false ? 0 : 1;
        const cacheId = t.key ? `${t.key}:${srgbFlag}` : null;
        if (t.cached && cacheId) {
          return this.texCache.get(cacheId) ?? null;
        }
        if (t.off === undefined || t.len === undefined || !t.mime) return null;
        try {
          const blob = new Blob([new Uint8Array(ab, dataBase + t.off, t.len)], { type: t.mime });
          const bmp = await createImageBitmap(blob, { imageOrientation: "flipY" });
          const tex = new THREE.Texture(bmp as unknown as HTMLImageElement);
          tex.colorSpace = t.srgb === false ? THREE.NoColorSpace : THREE.SRGBColorSpace;
          tex.wrapS = THREE.RepeatWrapping;
          tex.wrapT = THREE.RepeatWrapping;
          tex.flipY = false;
          tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
          tex.needsUpdate = true;
          if (cacheId) {
            if (this.texCache.size >= 64) {
              const oldest = this.texCache.keys().next().value;
              if (oldest !== undefined) {
                this.texCache.get(oldest)?.dispose();
                this.texCache.delete(oldest);
              }
            }
            this.texCache.set(cacheId, tex);
          }
          return tex;
        } catch {
          return null;
        }
      })
    );

    const bindTex = (idx: number | undefined, uvs: [number, number]): THREE.Texture | null => {
      if (idx === undefined || idx < 0) return null;
      const base = decodedTex[idx];
      if (!base) return null;
      if (uvs[0] === 1 && uvs[1] === 1) return base;
      const c = base.clone();
      c.repeat.set(uvs[0], uvs[1]);
      c.needsUpdate = true;
      return c;
    };

    const makeMat = (md: (typeof hdr.materials)[number], doubleSide: boolean, hasVc: boolean) => {
      const uvs: [number, number] = md.uvs ?? [1, 1];
      const normMap = bindTex(md.nt, uvs);
      const ns = md.ns ?? 1.0;
      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color().setRGB(md.c[0], md.c[1], md.c[2], THREE.LinearSRGBColorSpace),
        roughness: md.r,
        metalness: md.m,
        transparent: md.a < 0.99,
        opacity: md.a,
        side: doubleSide ? THREE.DoubleSide : THREE.FrontSide,
        vertexColors: hasVc && Boolean(md.vc),
        map: bindTex(md.t, uvs),
        roughnessMap: bindTex(md.rt, uvs),
        metalnessMap: bindTex(md.mt, uvs),
        normalMap: normMap,
      });
      if (normMap) mat.normalScale.set(ns, ns);
      if (md.es > 0) {
        mat.emissive.setRGB(md.e[0], md.e[1], md.e[2], THREE.LinearSRGBColorSpace);
        mat.emissiveIntensity = md.es;
      }
      return mat;
    };

    const matCache = new Map<string, THREE.MeshStandardMaterial>();
    const getMat = (idx: number, doubleSide: boolean, hasVc: boolean) => {
      const k = `${idx}:${doubleSide ? 1 : 0}:${hasVc ? 1 : 0}`;
      let m = matCache.get(k);
      if (!m) {
        m = makeMat(hdr.materials[idx], doubleSide, hasVc);
        matCache.set(k, m);
      }
      return m;
    };

    // Single -90 deg X rotation converts Blender Z-up -> Three.js Y-up with zero vertex copies
    const root = new THREE.Group();
    root.rotation.x = -Math.PI / 2;
    const tmpM = new THREE.Matrix4();

    for (const dm of hdr.meshes) {
      let geo = new THREE.BufferGeometry();
      const pos = new Float32Array(ab, dataBase + dm.po, dm.nv * 3);
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      if (dm.uo !== undefined) {
        const uv = new Float32Array(ab, dataBase + dm.uo, dm.nv * 2);
        geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
      }
      const hasVc = dm.co !== undefined;
      if (hasVc) {
        const col = new Float32Array(ab, dataBase + dm.co!, dm.nv * 3);
        geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
      }
      if (dm.idx && dm.io !== undefined) {
        const idx = new Uint32Array(ab, dataBase + dm.io, dm.nt * 3);
        geo.setIndex(new THREE.BufferAttribute(idx, 1));
      }
      const needsFallbackUv =
        dm.uo === undefined &&
        dm.ms.some((mi) => {
          const md = hdr.materials[mi];
          return md.t >= 0 || (md.rt ?? -1) >= 0 || (md.mt ?? -1) >= 0 || (md.nt ?? -1) >= 0;
        });
      if ((dm.flat || needsFallbackUv) && geo.index) {
        const nonIdx = geo.toNonIndexed();
        geo.dispose();
        geo = nonIdx;
      }
      if (dm.g && dm.g.length > 0) {
        geo.clearGroups();
        for (const [start, count, matSlot] of dm.g) geo.addGroup(start, count, matSlot);
      }
      if (dm.no !== undefined) {
        const nrm = new Float32Array(ab, dataBase + dm.no, dm.nv * 3);
        geo.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
      } else {
        geo.computeVertexNormals();
      }
      if (needsFallbackUv) {
        const pAttr = geo.getAttribute("position") as THREE.BufferAttribute;
        const nAttr = geo.getAttribute("normal") as THREE.BufferAttribute;
        const sx = Math.hypot(dm.mw[0], dm.mw[4], dm.mw[8]) || 1;
        const sy = Math.hypot(dm.mw[1], dm.mw[5], dm.mw[9]) || 1;
        const sz = Math.hypot(dm.mw[2], dm.mw[6], dm.mw[10]) || 1;
        const uvArr = new Float32Array(pAttr.count * 2);
        for (let i = 0; i < pAttr.count; i++) {
          const x = pAttr.getX(i) * sx;
          const y = pAttr.getY(i) * sy;
          const z = pAttr.getZ(i) * sz;
          const nx = Math.abs(nAttr.getX(i));
          const ny = Math.abs(nAttr.getY(i));
          const nz = Math.abs(nAttr.getZ(i));
          if (nz >= nx && nz >= ny) {
            uvArr[i * 2] = x;
            uvArr[i * 2 + 1] = y;
          } else if (nx >= ny) {
            uvArr[i * 2] = y;
            uvArr[i * 2 + 1] = z;
          } else {
            uvArr[i * 2] = x;
            uvArr[i * 2 + 1] = z;
          }
        }
        geo.setAttribute("uv", new THREE.BufferAttribute(uvArr, 2));
      }

      tmpM.set(
        dm.mw[0], dm.mw[1], dm.mw[2], dm.mw[3],
        dm.mw[4], dm.mw[5], dm.mw[6], dm.mw[7],
        dm.mw[8], dm.mw[9], dm.mw[10], dm.mw[11],
        dm.mw[12], dm.mw[13], dm.mw[14], dm.mw[15]
      );
      const doubleSide = tmpM.determinant() < 0;
      const mat =
        dm.ms.length > 1
          ? dm.ms.map((mi) => getMat(mi, doubleSide, hasVc))
          : getMat(dm.ms[0], doubleSide, hasVc);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = dm.n;
      if (dm.p) mesh.userData.rootName = dm.p;
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(tmpM);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      root.add(mesh);
    }

    this.rootGroup = root;
    this.scene.add(root);
    root.updateMatrixWorld(true);
    this.applyLights(meta.lights);
    this.applyWorldBg(meta.world_bg);
    this.renderer.shadowMap.needsUpdate = true;

    if (meta.cuts && meta.cuts.length > 0) {
      this.setView({ cut: meta.cuts[0].name, frame: meta.cuts[0].start_frame });
    } else {
      this.setView({ view: "hero", frame: 1 });
    }
  }

  hasMixer(): boolean {
    return this.mixer !== null;
  }

  async loadGlb(bytes: Uint8Array, meta: SceneMeta = {}): Promise<void> {
    this.meta = meta;
    await this.applyHdri(meta.hdri ?? null);
    this.disposeRoot();
    this.starterCube.visible = false;

    const ab = new Uint8Array(bytes).buffer;
    await new Promise<void>((resolve, reject) => {
      this.gltfLoader.parse(
        ab,
        "",
        (gltf) => {
          this.rootGroup = gltf.scene;
          this.rootGroup.traverse((o) => {
            if ((o as THREE.Mesh).isMesh) {
              const m = o as THREE.Mesh;
              m.castShadow = true;
              m.receiveShadow = true;
              const mat = m.material as THREE.MeshStandardMaterial;
              if (mat?.map) mat.map.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
            }
          });
          this.scene.add(this.rootGroup);
          if (gltf.animations.length > 0) {
            this.mixer = new THREE.AnimationMixer(this.rootGroup);
            for (const c of gltf.animations) this.mixer.clipAction(c).play();
          }
          resolve();
        },
        reject
      );
    });

    this.applyLights(meta.lights);
    this.applyWorldBg(meta.world_bg);
    this.renderer.shadowMap.needsUpdate = true;
    if (meta.cuts && meta.cuts.length > 0) {
      this.setView({ cut: meta.cuts[0].name, frame: meta.cuts[0].start_frame });
    } else {
      this.setView({ view: "hero", frame: 1 });
    }
  }

  async updateMeta(meta: SceneMeta = {}): Promise<void> {
    this.meta = meta;
    await this.applyHdri(meta.hdri ?? null);
    this.applyLights(meta.lights);
    this.applyWorldBg(meta.world_bg);
    this.renderer.shadowMap.needsUpdate = true;
    const cuts = meta.cuts || [];
    if (cuts.length > 0) {
      const keep = this.activeCut ? cuts.find((c) => c.name === this.activeCut) : null;
      const target = keep || cuts[0];
      this.setView({ cut: target.name, frame: target.start_frame });
    } else {
      this.activeCut = null;
      this.renderNow();
    }
  }

  hasLoadedScene(): boolean {
    return this.rootGroup !== null;
  }

  resetToStarter(): void {
    this.disposeRoot();
    this.clearTexCache();
    this.meta = {};
    this.playing = false;
    this.activeCut = null;
    this.scene.environment = this.defaultEnv;
    this.scene.background = new THREE.Color(0x23262d);
    this.grid.visible = true;
    this.loadedHdriId = null;
    this.applyLights([]);
    this.starterCube.visible = true;
    this.camera.fov = 40;
    this.camera.updateProjectionMatrix();
    this.camera.position.set(3.2, 2.3, 3.6);
    this.controls.target.set(0, 0.75, 0);
    this.syncControls();
    this.renderNow(true);
  }

  setPlaying(p: boolean): void {
    this.playing = p;
    if (p) this.scheduleLoop();
  }

  isPlaying(): boolean {
    return this.playing;
  }

  private applyFrame(frame: number, autoCut: boolean): void {
    const fps = this.meta.fps || 24;
    if (this.mixer) this.mixer.setTime((frame - 1) / fps);
    const cuts = this.meta.cuts || [];
    if (autoCut && cuts.length > 0) {
      const c = cuts.find((x) => frame >= x.start_frame && frame <= x.end_frame) || cuts[cuts.length - 1];
      this.applyCut(c);
    }
  }

  private applyCut(c: CutMeta): void {
    const vfov = 2 * Math.atan(24 / (2 * (c.lens_mm || 35))) * (180 / Math.PI);
    this.camera.fov = vfov;
    this.camera.updateProjectionMatrix();
    this.camera.position.copy(this.bl2three(c.location));
    this.controls.target.copy(this.bl2three(c.target));
    this.syncControls();
  }

  getActiveCut(): string | null {
    return this.activeCut;
  }

  private getFocusSphere(focus?: string): { sphere: THREE.Sphere; found: boolean } {
    const q = (focus || "").trim().toLowerCase();
    if (q && this.rootGroup) {
      const exact: THREE.Mesh[] = [];
      const partial: THREE.Mesh[] = [];
      this.rootGroup.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        const n = m.name.toLowerCase();
        const rn = String(m.userData?.rootName || "").toLowerCase();
        if (n === q || rn === q) exact.push(m);
        else if (n.includes(q) || rn.includes(q)) partial.push(m);
      });
      const hits = exact.length > 0 ? exact : partial;
      if (hits.length > 0) {
        const box = new THREE.Box3();
        for (const h of hits) box.expandByObject(h);
        if (!box.isEmpty()) return { sphere: box.getBoundingSphere(new THREE.Sphere()), found: true };
      }
      return { sphere: this.getSceneSphere(), found: false };
    }
    return { sphere: this.getSceneSphere(), found: true };
  }

  setView(opts: {
    cut?: string;
    view?: "hero" | "front" | "back" | "left" | "right" | "top";
    focus?: string;
    frame?: number;
    cam_pos?: [number, number, number];
    cam_target?: [number, number, number];
    fov?: number;
  } = {}): { focusFound: boolean } {
    const frame = opts.frame ?? 1;
    this.currentFrame = frame;
    const fps = this.meta.fps || 24;
    if (this.mixer) this.mixer.setTime((frame - 1) / fps);

    const cuts = this.meta.cuts || [];
    let focusFound = true;
    if (opts.cam_pos && opts.cam_target) {
      this.activeCut = null;
      this.camera.fov = opts.fov ?? 40;
      this.camera.updateProjectionMatrix();
      this.camera.position.copy(this.bl2three(opts.cam_pos));
      this.controls.target.copy(this.bl2three(opts.cam_target));
      this.syncControls();
    } else if (opts.cut && !opts.focus) {
      const c = cuts.find((x) => x.name === opts.cut) || cuts[Number(opts.cut) - 1];
      if (c) {
        this.activeCut = c.name;
        this.applyCut(c);
      }
    } else {
      this.activeCut = null;
      const fs = this.getFocusSphere(opts.focus);
      focusFound = fs.found;
      const center = fs.sphere.center;
      const fov = 38;
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
      const halfFov = THREE.MathUtils.degToRad(fov * 0.5);
      const minAspect = Math.min(1, this.camera.aspect || 1);
      const minR = opts.focus && focusFound ? 0.05 : 0.25;
      const dist = (Math.max(minR, fs.sphere.radius) / Math.sin(halfFov * minAspect)) * (opts.focus ? 1.05 : 1.12);
      const v = opts.view || "hero";
      if (v === "front") this.camera.position.set(center.x, center.y + dist * 0.12, center.z + dist);
      else if (v === "back") this.camera.position.set(center.x, center.y + dist * 0.12, center.z - dist);
      else if (v === "left") this.camera.position.set(center.x - dist, center.y + dist * 0.14, center.z);
      else if (v === "right") this.camera.position.set(center.x + dist, center.y + dist * 0.14, center.z);
      else if (v === "top") this.camera.position.set(center.x, center.y + dist * 1.25, center.z + 0.01);
      else this.camera.position.set(center.x + dist * 0.65, center.y + dist * 0.36, center.z + dist * 0.72);
      this.controls.target.copy(center);
      this.syncControls();
    }
    this.renderNow(Boolean(this.mixer && opts.frame !== undefined));
    return { focusFound };
  }

  snapshotContactSheet(
    views: string[],
    opts?: { focus?: string; frame?: number; maxWidth?: number; quality?: number }
  ): { dataUrl: string; focusFound: boolean } {
    const list = views.slice(0, 6);
    const cols = list.length <= 2 ? list.length : list.length <= 4 ? 2 : 3;
    const rows = Math.ceil(list.length / cols);
    const maxW = opts?.maxWidth ?? 960;
    const src = this.renderer.domElement;
    const aspect = src.height > 0 ? src.width / src.height : 16 / 10;
    const tileW = Math.max(160, Math.floor(maxW / cols));
    const tileH = Math.max(100, Math.round(tileW / aspect));

    const out = document.createElement("canvas");
    out.width = tileW * cols;
    out.height = tileH * rows;
    const ctx = out.getContext("2d")!;
    ctx.fillStyle = "#0e1014";
    ctx.fillRect(0, 0, out.width, out.height);

    const prevPos = this.camera.position.clone();
    const prevTarget = this.controls.target.clone();
    const prevFov = this.camera.fov;
    const prevCut = this.activeCut;
    const presets = new Set(["hero", "front", "back", "left", "right", "top"]);
    let focusFound = true;

    try {
      for (let i = 0; i < list.length; i++) {
        const label = list[i];
        const low = label.toLowerCase();
        const r = presets.has(low)
          ? this.setView({ view: low as "hero" | "front" | "back" | "left" | "right" | "top", focus: opts?.focus, frame: opts?.frame })
          : this.setView({ cut: label, focus: opts?.focus, frame: opts?.frame });
        if (!r.focusFound) focusFound = false;
        const x = (i % cols) * tileW;
        const y = Math.floor(i / cols) * tileH;
        ctx.drawImage(src, x, y, tileW, tileH);
        ctx.strokeStyle = "rgba(255,255,255,0.16)";
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, tileW - 1, tileH - 1);
        const tag = opts?.focus && focusFound ? `${opts.focus} · ${label}` : label;
        ctx.font = "600 12px -apple-system, BlinkMacSystemFont, sans-serif";
        const tw = ctx.measureText(tag).width;
        ctx.fillStyle = "rgba(15, 17, 22, 0.78)";
        ctx.fillRect(x + 8, y + 8, tw + 14, 22);
        ctx.fillStyle = "#eceef2";
        ctx.fillText(tag, x + 15, y + 23);
      }
    } finally {
      this.camera.fov = prevFov;
      this.camera.updateProjectionMatrix();
      this.camera.position.copy(prevPos);
      this.controls.target.copy(prevTarget);
      this.activeCut = prevCut;
      this.syncControls();
      this.renderNow();
    }

    return { dataUrl: out.toDataURL("image/jpeg", opts?.quality ?? 0.82), focusFound };
  }

  snapshotDataUrl(opts?: { maxWidth?: number; quality?: number }): string {
    if (this.needsRender || this.renderer.shadowMap.needsUpdate) this.renderNow();
    const src = this.renderer.domElement;
    const maxW = opts?.maxWidth;
    const quality = opts?.quality;
    if (maxW && src.width > maxW) {
      const scale = maxW / src.width;
      const tmp = document.createElement("canvas");
      tmp.width = Math.round(src.width * scale);
      tmp.height = Math.max(1, Math.round(src.height * scale));
      const ctx = tmp.getContext("2d");
      if (ctx) {
        ctx.drawImage(src, 0, 0, tmp.width, tmp.height);
        return quality !== undefined ? tmp.toDataURL("image/jpeg", quality) : tmp.toDataURL("image/png");
      }
    }
    return quality !== undefined ? src.toDataURL("image/jpeg", quality) : src.toDataURL("image/png");
  }
}
