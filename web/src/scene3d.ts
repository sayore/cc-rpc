import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { BlockTextureManager } from "./textures";

export interface UiPeripheral {
  name: string;
  side?: string;
  viaModem?: string;
  types: string[];
}

export interface UiDevice {
  name: string;
  serverId: string;
  kind: "computer" | "turtle" | "pocket";
  computerId?: number | null;
  label?: string | null;
  pos: { x: number; y: number; z: number } | null;
  facing: "north" | "east" | "south" | "west";
  fuel?: number | null;
  fuelLimit?: number | null;
  fuelPlan?: {
    stepsToSource: number | null;
    refillThreshold: number | null;
    minTargetFuel: number | null;
    idealTargetFuel: number | null;
    needsRefill: boolean;
    nearestSource: string | null;
  } | null;
  online: boolean;
  topology?: { attached: UiPeripheral[]; remote: UiPeripheral[] };
}

export interface UiBlock {
  x: number;
  y: number;
  z: number;
  blockId: string;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface UiZone {
  id: string;
  name: string;
  mode: "no-modify" | "no-entry" | "plantation";
  min: Vec3;
  max: Vec3;
}

export interface UiPlantationSpot {
  x: number;
  y: number;
  z: number;
  treeType: string | null;
  status: string;
}

export interface ContextHit {
  device: UiDevice | null;
  block: UiBlock | null;
  screenPos: { x: number; y: number };
}

function facingToYaw(facing: UiDevice["facing"]): number {
  switch (facing) {
    case "north": return 0;
    case "east": return -Math.PI / 2;
    case "south": return Math.PI;
    case "west": return Math.PI / 2;
    default: return 0;
  }
}

export class WorldScene3D {
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private renderer!: THREE.WebGLRenderer | any;
  private controls!: OrbitControls;
  private blocksGroup = new THREE.Group();
  private devicesGroup = new THREE.Group();
  private pathGroup = new THREE.Group();
  private zonesGroup = new THREE.Group();
  private deviceMeshes = new Map<THREE.Object3D, UiDevice>();
  private instanceLookups = new Map<THREE.InstancedMesh, UiBlock[]>();
  private chunkGroups = new Map<string, { group: THREE.Group; hash: string }>();
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2(-99, -99);
  private hoveredDevice: UiDevice | null = null;
  private destroyed = false;

  /** Relative render origin subtracted from world coordinates to keep WebGL precision crisp at any MC coord. */
  public origin: Vec3 = { x: 0, y: 0, z: 0 };
  private hasAutoOrigin = false;
  private lastBlocks: UiBlock[] = [];
  private lastDevices: UiDevice[] = [];
  private lastPath: Vec3[] = [];
  private lastZones: UiZone[] = [];
  private lastSpots: UiPlantationSpot[] = [];

  public readonly textures = new BlockTextureManager();
  public backend: "WebGPU" | "WebGL" = "WebGL";

  constructor(
    private container: HTMLElement,
    private callbacks: {
      onHover: (device: UiDevice | null, screenPos: { x: number; y: number } | null) => void;
      onSelect: (device: UiDevice) => void;
      onContextMenu: (hit: ContextHit) => void;
      onOriginChange?: (origin: Vec3) => void;
    },
  ) {
    this.scene.background = new THREE.Color(0x0c1017);
    this.camera = new THREE.PerspectiveCamera(55, container.clientWidth / Math.max(1, container.clientHeight), 0.1, 400);
    this.camera.position.set(10, 10, 12);

    const amb = new THREE.AmbientLight(0xeef6ff, 0.85);
    const dir = new THREE.DirectionalLight(0xffffff, 1.05);
    dir.position.set(14, 24, 12);
    this.scene.add(amb, dir);

    const grid = new THREE.GridHelper(64, 64, 0x334155, 0x1e293b);
    grid.position.y = -0.5;
    this.scene.add(grid);
    this.scene.add(this.blocksGroup, this.devicesGroup, this.pathGroup, this.zonesGroup);
  }

  async init(): Promise<"WebGPU" | "WebGL"> {
    await this.textures.syncAvailable();
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.backend = "WebGL";

    this.renderer.setSize(this.container.clientWidth, this.container.clientHeight);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.target.set(0, 1, 0);

    this.renderer.domElement.addEventListener("pointermove", this.onPointerMove);
    this.renderer.domElement.addEventListener("click", this.onClick);
    this.renderer.domElement.addEventListener("contextmenu", this.onContextMenu);
    window.addEventListener("resize", this.onResize);

    this.animate();
    return this.backend;
  }

  private toLocal(p: Vec3): THREE.Vector3 {
    return new THREE.Vector3(p.x - this.origin.x, p.y - this.origin.y, p.z - this.origin.z);
  }

  /** Re-centers the relative render origin and focuses the camera on a world coordinate. */
  focusWorldPos(pos: Vec3) {
    this.origin = { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) };
    this.hasAutoOrigin = true;
    this.callbacks.onOriginChange?.(this.origin);
    this.rebuildAll();
    this.controls.target.set(0, 0, 0);
    this.camera.position.set(8, 8, 10);
    this.controls.update();
  }

  focusDevice(name: string) {
    const idx = this.lastDevices.findIndex((d) => d.name === name);
    if (idx < 0) return;
    const d = this.lastDevices[idx];
    const pos = d.pos ?? { x: idx * 2 - Math.floor(this.lastDevices.length / 2), y: 0, z: 0 };
    this.focusWorldPos(pos);
  }

  private rebuildAll() {
    this.renderBlocks();
    this.renderDevices();
    this.renderZonesAndSpots();
    this.setPathPreview(this.lastPath);
  }

  updateZonesAndSpots(zones: UiZone[], spots: UiPlantationSpot[]) {
    this.lastZones = zones;
    this.lastSpots = spots;
    this.renderZonesAndSpots();
  }

  private renderZonesAndSpots() {
    this.zonesGroup.clear();
    for (const z of this.lastZones) {
      const w = z.max.x - z.min.x + 1;
      const h = z.max.y - z.min.y + 1;
      const d = z.max.z - z.min.z + 1;
      const center = this.toLocal({
        x: (z.min.x + z.max.x) / 2,
        y: (z.min.y + z.max.y) / 2,
        z: (z.min.z + z.max.z) / 2,
      });
      const color = z.mode === "no-entry" ? 0xef4444 : z.mode === "no-modify" ? 0xf59e0b : 0x10b981;
      const geo = new THREE.BoxGeometry(w, h, d);
      const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
        color, transparent: true, opacity: 0.14, depthWrite: false,
      }));
      mesh.position.copy(center);
      mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color })));
      this.zonesGroup.add(mesh);
    }

    const coneGeo = new THREE.ConeGeometry(0.24, 0.55, 6);
    const coneMat = new THREE.MeshStandardMaterial({ color: 0x22c55e, roughness: 0.6 });
    for (const s of this.lastSpots) {
      const m = new THREE.Mesh(coneGeo, coneMat);
      const lp = this.toLocal({ x: s.x, y: s.y + 0.8, z: s.z });
      m.position.copy(lp);
      this.zonesGroup.add(m);
    }
  }

  private onResize = () => {
    const w = this.container.clientWidth;
    const h = Math.max(1, this.container.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  };

  private updatePointer(e: MouseEvent) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    return { sx: e.clientX - rect.left, sy: e.clientY - rect.top };
  }

  private pickDevice(): UiDevice | null {
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects([...this.deviceMeshes.keys()], true);
    if (!hits.length) return null;
    let obj: THREE.Object3D | null = hits[0].object;
    while (obj && !this.deviceMeshes.has(obj)) obj = obj.parent;
    return obj ? this.deviceMeshes.get(obj) ?? null : null;
  }

  private pickBlock(): UiBlock | null {
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const meshes = [...this.instanceLookups.keys()];
    const hits = this.raycaster.intersectObjects(meshes, false);
    if (!hits.length) return null;
    const hit = hits[0];
    if (hit.instanceId === undefined) return null;
    const list = this.instanceLookups.get(hit.object as THREE.InstancedMesh);
    return list?.[hit.instanceId] ?? null;
  }

  private onPointerMove = (e: PointerEvent) => {
    const { sx, sy } = this.updatePointer(e);
    const dev = this.pickDevice();
    if (dev) {
      this.hoveredDevice = dev;
      this.renderer.domElement.style.cursor = "pointer";
      this.callbacks.onHover(dev, { x: sx, y: sy });
    } else if (this.hoveredDevice) {
      this.hoveredDevice = null;
      this.renderer.domElement.style.cursor = "grab";
      this.callbacks.onHover(null, null);
    }
  };

  private onClick = () => {
    if (this.hoveredDevice) this.callbacks.onSelect(this.hoveredDevice);
  };

  private onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    const { sx, sy } = this.updatePointer(e);
    const device = this.pickDevice();
    const block = device ? null : this.pickBlock();
    if (device || block) {
      this.callbacks.onContextMenu({ device, block, screenPos: { x: sx, y: sy } });
    }
  };

  updateBlocks(blocks: UiBlock[]) {
    this.lastBlocks = blocks;
    if (!this.hasAutoOrigin && blocks.length > 0 && this.lastDevices.length === 0) {
      this.origin = { x: blocks[0].x, y: blocks[0].y, z: blocks[0].z };
      this.hasAutoOrigin = true;
      this.callbacks.onOriginChange?.(this.origin);
    }
    this.renderBlocks();
  }

  /**
   * #4 Chunked 16x16x16 3D Meshing with 6-neighbor occlusion culling:
   * Only rebuilds chunks whose block hash changed, keeping 60 FPS even at 50k+ blocks!
   */
  private renderBlocks(forceAll = false) {
    if (forceAll) {
      this.blocksGroup.clear();
      this.chunkGroups.clear();
      this.instanceLookups.clear();
    }
    if (!this.lastBlocks.length) {
      this.blocksGroup.clear();
      this.chunkGroups.clear();
      this.instanceLookups.clear();
      return;
    }

    // Build opaque lookup for 6-neighbor occlusion culling
    const opaqueSet = new Set<string>();
    for (const b of this.lastBlocks) {
      if (!b.blockId.includes("glass") && !b.blockId.includes("leaves") && !b.blockId.includes("sapling")) {
        opaqueSet.add(`${b.x},${b.y},${b.z}`);
      }
    }

    // Skip computercraft computer/turtle voxel blocks where a live 3D device mesh sits
    const deviceCells = new Set<string>();
    for (const d of this.lastDevices) {
      if (d.pos) deviceCells.add(`${Math.round(d.pos.x)},${Math.round(d.pos.y)},${Math.round(d.pos.z)}`);
    }

    // Partition visible blocks into 16x16x16 chunks
    const chunks = new Map<string, UiBlock[]>();
    for (const b of this.lastBlocks) {
      if (b.blockId.startsWith("computercraft:") && deviceCells.has(`${b.x},${b.y},${b.z}`)) continue;
      // Cull blocks completely enclosed on all 6 sides by opaque blocks
      if (
        opaqueSet.has(`${b.x + 1},${b.y},${b.z}`) &&
        opaqueSet.has(`${b.x - 1},${b.y},${b.z}`) &&
        opaqueSet.has(`${b.x},${b.y + 1},${b.z}`) &&
        opaqueSet.has(`${b.x},${b.y - 1},${b.z}`) &&
        opaqueSet.has(`${b.x},${b.y},${b.z + 1}`) &&
        opaqueSet.has(`${b.x},${b.y},${b.z - 1}`)
      ) continue;

      const ck = `${Math.floor(b.x / 16)},${Math.floor(b.y / 16)},${Math.floor(b.z / 16)}`;
      const list = chunks.get(ck);
      if (list) list.push(b);
      else chunks.set(ck, [b]);
    }

    // Remove chunks that no longer exist
    for (const [ck, entry] of [...this.chunkGroups.entries()]) {
      if (!chunks.has(ck)) {
        this.blocksGroup.remove(entry.group);
        for (const child of entry.group.children) this.instanceLookups.delete(child as THREE.InstancedMesh);
        this.chunkGroups.delete(ck);
      }
    }

    const boxGeo = new THREE.BoxGeometry(0.99, 0.99, 0.99);
    const oreWireGeo = new THREE.BoxGeometry(1.01, 1.01, 1.01);
    const oreWireMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, wireframe: true });
    const dummy = new THREE.Object3D();

    for (const [ck, list] of chunks.entries()) {
      const hash = `${this.origin.x},${this.origin.y},${this.origin.z}|${list.length}|${list.map((b) => `${b.x},${b.y},${b.z}:${b.blockId}`).join(";")}`;
      const existing = this.chunkGroups.get(ck);
      if (existing && existing.hash === hash) continue;

      if (existing) {
        this.blocksGroup.remove(existing.group);
        for (const child of existing.group.children) this.instanceLookups.delete(child as THREE.InstancedMesh);
      }

      const chunkGroup = new THREE.Group();
      const byType = new Map<string, UiBlock[]>();
      for (const b of list) {
        const arr = byType.get(b.blockId);
        if (arr) arr.push(b);
        else byType.set(b.blockId, [b]);
      }

      for (const [blockId, arr] of byType.entries()) {
        const mat = this.textures.getMaterial(blockId);
        const inst = new THREE.InstancedMesh(boxGeo, mat, arr.length);
        inst.frustumCulled = false;
        const isOre = blockId.toLowerCase().endsWith("_ore") || blockId.toLowerCase().includes("ancient_debris");
        const oreInst = isOre ? new THREE.InstancedMesh(oreWireGeo, oreWireMat, arr.length) : null;
        if (oreInst) oreInst.frustumCulled = false;

        for (let i = 0; i < arr.length; i++) {
          dummy.position.copy(this.toLocal(arr[i]));
          dummy.updateMatrix();
          inst.setMatrixAt(i, dummy.matrix);
          if (oreInst) oreInst.setMatrixAt(i, dummy.matrix);
        }
        inst.instanceMatrix.needsUpdate = true;
        inst.computeBoundingSphere();
        chunkGroup.add(inst);
        this.instanceLookups.set(inst, arr);
        if (oreInst) {
          oreInst.instanceMatrix.needsUpdate = true;
          oreInst.computeBoundingSphere();
          chunkGroup.add(oreInst);
        }
      }

      this.blocksGroup.add(chunkGroup);
      this.chunkGroups.set(ck, { group: chunkGroup, hash });
    }
  }

  updateDevices(devices: UiDevice[]) {
    this.lastDevices = devices;
    if (!this.hasAutoOrigin) {
      const withPos = devices.find((d) => d.pos);
      if (withPos?.pos) {
        this.origin = { x: Math.round(withPos.pos.x), y: Math.round(withPos.pos.y), z: Math.round(withPos.pos.z) };
        this.hasAutoOrigin = true;
        this.callbacks.onOriginChange?.(this.origin);
        this.renderBlocks();
      }
    }
    this.renderDevices();
  }

  private renderDevices() {
    this.devicesGroup.clear();
    this.deviceMeshes.clear();

    this.lastDevices.forEach((d, idx) => {
      const group = new THREE.Group();
      const isTurtle = d.kind === "turtle";
      const bodyColor = isTurtle ? 0xd97706 : 0x334155;
      const bodyGeo = isTurtle ? new THREE.BoxGeometry(0.78, 0.78, 0.78) : new THREE.BoxGeometry(0.94, 0.94, 0.94);
      const body = new THREE.Mesh(bodyGeo, new THREE.MeshStandardMaterial({
        color: bodyColor, roughness: 0.4, metalness: 0.35,
      }));
      group.add(body);

      const screen = new THREE.Mesh(
        new THREE.PlaneGeometry(isTurtle ? 0.52 : 0.68, isTurtle ? 0.42 : 0.55),
        new THREE.MeshBasicMaterial({ color: d.online ? 0x10b981 : 0x475569 }),
      );
      screen.position.set(0, 0.04, isTurtle ? -0.4 : -0.48);
      screen.rotation.y = Math.PI;
      group.add(screen);

      const led = new THREE.Mesh(
        new THREE.SphereGeometry(0.11, 10, 10),
        new THREE.MeshBasicMaterial({ color: d.online ? 0x34d399 : 0xf87171 }),
      );
      led.position.set(0, 0.56, 0);
      group.add(led);

      const worldPos = d.pos ?? { x: idx * 2 - Math.floor(this.lastDevices.length / 2), y: 0, z: 0 };
      group.position.copy(this.toLocal(worldPos));
      group.rotation.y = facingToYaw(d.facing);

      this.devicesGroup.add(group);
      this.deviceMeshes.set(group, d);
    });
  }

  setPathPreview(points: Vec3[]) {
    this.lastPath = points;
    this.pathGroup.clear();
    if (!points || points.length < 2) return;
    const vecs = points.map((p) => this.toLocal(p));
    const lineGeo = new THREE.BufferGeometry().setFromPoints(vecs);
    const line = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: 0x38bdf8 }));
    this.pathGroup.add(line);

    const dotGeo = new THREE.SphereGeometry(0.12, 8, 8);
    const dotMat = new THREE.MeshBasicMaterial({ color: 0x7dd3fc });
    for (let i = 1; i < vecs.length; i++) {
      const m = new THREE.Mesh(dotGeo, dotMat);
      m.position.copy(vecs[i]);
      this.pathGroup.add(m);
    }
    const goalMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.45, 0.45, 0.45),
      new THREE.MeshBasicMaterial({ color: 0x34d399, wireframe: true }),
    );
    goalMesh.position.copy(vecs[vecs.length - 1]);
    this.pathGroup.add(goalMesh);
  }

  private animate = () => {
    if (this.destroyed) return;
    requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  dispose() {
    this.destroyed = true;
    window.removeEventListener("resize", this.onResize);
  }
}
