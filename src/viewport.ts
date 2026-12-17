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

export interface SceneMeta {
  cuts?: CutMeta[];
  hdri?: { id: string; exposure?: number; bg_blur?: number } | null;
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
  private grid: THREE.GridHelper;
  private starterCube: THREE.Mesh;
  private rootGroup: THREE.Group | null = null;
  private mixer: THREE.AnimationMixer | null = null;
  private gltfLoader = new GLTFLoader();
  private rgbeLoader = new RGBELoader();
  private loadedHdriId: string | null = null;
  private meta: SceneMeta = {};
  private playing = false;
  private currentFrame = 1;
  private activeCut: string | null = null;
  private lastNow = performance.now();

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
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

    // Classic studio lighting
    const key = new THREE.DirectionalLight(0xfff6e8, 2.1);
    key.position.set(5, 8, 5);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.near = 0.5;
    key.shadow.camera.far = 30;
    key.shadow.camera.left = -8;
    key.shadow.camera.right = 8;
    key.shadow.camera.top = 8;
    key.shadow.camera.bottom = -8;
    key.shadow.bias = -0.0005;
    key.shadow.normalBias = 0.02;
    this.scene.add(key);

    this.scene.add(new THREE.HemisphereLight(0xcbe0ff, 0x363432, 0.55));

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
    });

    const tick = (now: number) => {
      requestAnimationFrame(tick);
      const dt = Math.min(0.05, (now - this.lastNow) / 1000);
      this.lastNow = now;
      if (this.playing) {
        const fps = this.meta.fps || 24;
        const [s, e] = this.meta.frame_range || [1, 96];
        this.currentFrame += dt * fps;
        if (this.currentFrame > e) this.currentFrame = s;
        this.applyFrame(Math.floor(this.currentFrame), true);
      } else {
        this.controls.update();
      }
      if (!document.hidden) this.renderer.render(this.scene, this.camera);
    };
    requestAnimationFrame(tick);
  }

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

  private disposeRoot(): void {
    if (!this.rootGroup) return;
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
        if (v && (v as THREE.Texture).isTexture && v !== this.defaultEnv) {
          texs.add(v as THREE.Texture);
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
        nv: number;
        nt: number;
        idx: boolean;
        flat: boolean;
        po: number;
        io?: number;
        uo?: number;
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
      }>;
      textures: Array<{ mime: string; off: number; len: number }>;
    };
    const dataBase = 8 + hdrLen;

    // Decode unique raw textures once via browser-native createImageBitmap
    const decodedTex: Array<THREE.Texture | null> = await Promise.all(
      (hdr.textures || []).map(async (t) => {
        try {
          const blob = new Blob([new Uint8Array(ab, dataBase + t.off, t.len)], { type: t.mime });
          const bmp = await createImageBitmap(blob, { imageOrientation: "flipY" });
          const tex = new THREE.Texture(bmp as unknown as HTMLImageElement);
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.wrapS = THREE.RepeatWrapping;
          tex.wrapT = THREE.RepeatWrapping;
          tex.flipY = false;
          tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
          tex.needsUpdate = true;
          return tex;
        } catch {
          return null;
        }
      })
    );

    const makeMat = (md: (typeof hdr.materials)[number], doubleSide: boolean) => {
      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color().setRGB(md.c[0], md.c[1], md.c[2], THREE.LinearSRGBColorSpace),
        roughness: md.r,
        metalness: md.m,
        transparent: md.a < 0.99,
        opacity: md.a,
        side: doubleSide ? THREE.DoubleSide : THREE.FrontSide,
        map: md.t >= 0 ? decodedTex[md.t] : null,
      });
      if (md.es > 0) {
        mat.emissive.setRGB(md.e[0], md.e[1], md.e[2], THREE.LinearSRGBColorSpace);
        mat.emissiveIntensity = md.es;
      }
      return mat;
    };

    const matCache = new Map<string, THREE.MeshStandardMaterial>();
    const getMat = (idx: number, doubleSide: boolean) => {
      const k = `${idx}:${doubleSide ? 1 : 0}`;
      let m = matCache.get(k);
      if (!m) {
        m = makeMat(hdr.materials[idx], doubleSide);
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
      if (dm.idx && dm.io !== undefined) {
        const idx = new Uint32Array(ab, dataBase + dm.io, dm.nt * 3);
        geo.setIndex(new THREE.BufferAttribute(idx, 1));
      }
      if (dm.flat && geo.index) {
        const nonIdx = geo.toNonIndexed();
        geo.dispose();
        geo = nonIdx;
      }
      if (dm.g && dm.g.length > 0) {
        geo.clearGroups();
        for (const [start, count, matSlot] of dm.g) geo.addGroup(start, count, matSlot);
      }
      geo.computeVertexNormals();

      tmpM.set(
        dm.mw[0], dm.mw[1], dm.mw[2], dm.mw[3],
        dm.mw[4], dm.mw[5], dm.mw[6], dm.mw[7],
        dm.mw[8], dm.mw[9], dm.mw[10], dm.mw[11],
        dm.mw[12], dm.mw[13], dm.mw[14], dm.mw[15]
      );
      const doubleSide = tmpM.determinant() < 0;
      const mat =
        dm.ms.length > 1
          ? dm.ms.map((mi) => getMat(mi, doubleSide))
          : getMat(dm.ms[0], doubleSide);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = dm.n;
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(tmpM);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      root.add(mesh);
    }

    this.rootGroup = root;
    this.scene.add(root);
    root.updateMatrixWorld(true);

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

    if (meta.cuts && meta.cuts.length > 0) {
      this.setView({ cut: meta.cuts[0].name, frame: meta.cuts[0].start_frame });
    } else {
      this.setView({ view: "hero", frame: 1 });
    }
  }

  async updateMeta(meta: SceneMeta = {}): Promise<void> {
    this.meta = meta;
    await this.applyHdri(meta.hdri ?? null);
    const cuts = meta.cuts || [];
    if (cuts.length > 0) {
      const keep = this.activeCut ? cuts.find((c) => c.name === this.activeCut) : null;
      const target = keep || cuts[0];
      this.setView({ cut: target.name, frame: target.start_frame });
    } else {
      this.activeCut = null;
      this.renderer.render(this.scene, this.camera);
    }
  }

  hasLoadedScene(): boolean {
    return this.rootGroup !== null;
  }

  resetToStarter(): void {
    this.disposeRoot();
    this.meta = {};
    this.playing = false;
    this.activeCut = null;
    this.scene.environment = this.defaultEnv;
    this.scene.background = new THREE.Color(0x23262d);
    this.grid.visible = true;
    this.loadedHdriId = null;
    this.starterCube.visible = true;
    this.camera.fov = 40;
    this.camera.updateProjectionMatrix();
    this.camera.position.set(3.2, 2.3, 3.6);
    this.controls.target.set(0, 0.75, 0);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  setPlaying(p: boolean): void {
    this.playing = p;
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
    this.controls.update();
  }

  getActiveCut(): string | null {
    return this.activeCut;
  }

  setView(opts: {
    cut?: string;
    view?: "hero" | "front" | "back" | "left" | "right" | "top";
    frame?: number;
    cam_pos?: [number, number, number];
    cam_target?: [number, number, number];
    fov?: number;
  } = {}): void {
    const frame = opts.frame ?? 1;
    this.currentFrame = frame;
    const fps = this.meta.fps || 24;
    if (this.mixer) this.mixer.setTime((frame - 1) / fps);

    const cuts = this.meta.cuts || [];
    if (opts.cam_pos && opts.cam_target) {
      this.activeCut = null;
      this.camera.fov = opts.fov ?? 40;
      this.camera.updateProjectionMatrix();
      this.camera.position.copy(this.bl2three(opts.cam_pos));
      this.controls.target.copy(this.bl2three(opts.cam_target));
      this.controls.update();
    } else if (opts.cut) {
      const c = cuts.find((x) => x.name === opts.cut) || cuts[Number(opts.cut) - 1];
      if (c) {
        this.activeCut = c.name;
        this.applyCut(c);
      }
    } else {
      this.activeCut = null;
      const box = new THREE.Box3();
      if (this.rootGroup) box.setFromObject(this.rootGroup);
      else box.setFromObject(this.starterCube);
      if (box.isEmpty()) box.set(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
      const center = box.getCenter(new THREE.Vector3());
      const radius = Math.max(1.2, box.getSize(new THREE.Vector3()).length() * 0.65);
      this.camera.fov = 38;
      this.camera.updateProjectionMatrix();
      const v = opts.view || "hero";
      if (v === "front") this.camera.position.set(center.x, center.y + radius * 0.15, center.z + radius * 1.45);
      else if (v === "back") this.camera.position.set(center.x, center.y + radius * 0.15, center.z - radius * 1.45);
      else if (v === "left") this.camera.position.set(center.x - radius * 1.45, center.y + radius * 0.2, center.z);
      else if (v === "right") this.camera.position.set(center.x + radius * 1.45, center.y + radius * 0.2, center.z);
      else if (v === "top") this.camera.position.set(center.x, center.y + radius * 1.9, center.z + 0.01);
      else this.camera.position.set(center.x + radius * 1.05, center.y + radius * 0.55, center.z + radius * 1.15);
      this.controls.target.copy(center);
      this.controls.update();
    }
    this.renderer.render(this.scene, this.camera);
  }

  snapshotDataUrl(opts?: { maxWidth?: number; quality?: number }): string {
    this.renderer.render(this.scene, this.camera);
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
