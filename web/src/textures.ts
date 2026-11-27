import * as THREE from "three";

const ORE_FLECK_COLORS: Record<string, string> = {
  diamond: "#4de8e8",
  iron: "#d8af93",
  gold: "#fcee4b",
  coal: "#222222",
  redstone: "#ff1e1e",
  emerald: "#17dd62",
  lapis: "#2354c7",
  copper: "#e07b50",
  quartz: "#eae4d8",
  zinc: "#9ec4b0",
  ancient_debris: "#7c5243",
};

const BASE_PALETTE: Record<string, [string, string]> = {
  "minecraft:stone": ["#7f858d", "#6f757d"],
  "minecraft:deepslate": ["#4b4e54", "#3d4046"],
  "minecraft:cobblestone": ["#6e737b", "#535860"],
  "minecraft:dirt": ["#866043", "#6b4b32"],
  "minecraft:grass_block": ["#5b9e38", "#48812a"],
  "minecraft:chest": ["#b47b34", "#84551d"],
  "minecraft:barrel": ["#8f6236", "#664322"],
  "minecraft:redstone_block": ["#c82323", "#9b1515"],
  "minecraft:iron_block": ["#d4d8de", "#b9bec7"],
  "minecraft:gold_block": ["#f1c40f", "#d4a60a"],
  "minecraft:glass": ["#93c5fd", "#bfdbfe"],
  "create:depot": ["#9a7b4f", "#5e4c36"],
  "create:belt": ["#2f3542", "#1e222b"],
  "create:mechanical_crafter": ["#c99738", "#7a5b24"],
  "create:andesite_casing": ["#747a80", "#555a60"],
  "create:brass_casing": ["#c89b3c", "#8f6b24"],
  "create:gearbox": ["#7c5e3c", "#543d25"],
  "computercraft:wired_modem_full": ["#52525b", "#3f3f46"],
};

function seededRand(seed: number) {
  let s = seed | 0;
  return () => {
    s = (s * 1664525 + 1013904223) | 0;
    return ((s >>> 0) % 1000) / 1000;
  };
}

function hashStr(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h;
}

/** Generates a crisp 16x16 Minecraft-style pixel-art CanvasTexture as fallback. */
function makeProceduralTexture(blockId: string): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 16;
  canvas.height = 16;
  const ctx = canvas.getContext("2d")!;
  const rand = seededRand(hashStr(blockId));
  const id = blockId.toLowerCase();

  let [c1, c2] = BASE_PALETTE[id] ?? ["", ""];
  if (!c1) {
    if (id.includes("deepslate")) [c1, c2] = ["#4b4e54", "#3b3e44"];
    else if (id.includes("_ore")) [c1, c2] = ["#7f858d", "#6a7078"];
    else {
      const hue = Math.abs(hashStr(id)) % 360;
      c1 = `hsl(${hue}, 38%, 48%)`;
      c2 = `hsl(${hue}, 38%, 38%)`;
    }
  }

  // Fill 16x16 noisy stone/wood base
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      ctx.fillStyle = rand() > 0.45 ? c1 : c2;
      ctx.fillRect(x, y, 1, 1);
    }
  }

  // Subtle pixel border
  ctx.fillStyle = "rgba(0,0,0,0.18)";
  ctx.fillRect(0, 0, 16, 1);
  ctx.fillRect(0, 15, 16, 1);
  ctx.fillRect(0, 0, 1, 16);
  ctx.fillRect(15, 0, 1, 16);

  // Ore flecks
  if (id.includes("_ore") || id.includes("ancient_debris")) {
    let fleck = "#6ee7b7";
    for (const [k, col] of Object.entries(ORE_FLECK_COLORS)) {
      if (id.includes(k)) { fleck = col; break; }
    }
    ctx.fillStyle = fleck;
    for (let i = 0; i < 11; i++) {
      const px = 2 + Math.floor(rand() * 11);
      const py = 2 + Math.floor(rand() * 11);
      ctx.fillRect(px, py, rand() > 0.5 ? 2 : 1, rand() > 0.5 ? 2 : 1);
    }
  } else if (id.includes("chest") || id.includes("crafter") || id.includes("casing")) {
    // Frame trim
    ctx.strokeStyle = "rgba(255,220,130,0.45)";
    ctx.strokeRect(1.5, 1.5, 13, 13);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Loads real Minecraft/Mod block textures from `/api/textures/<ns>/<name>` if the
 * user has uploaded a Resource Pack or Minecraft/Mod JAR, with crisp 16x16 pixel-art fallback.
 */
export class BlockTextureManager {
  private materials = new Map<string, THREE.MeshStandardMaterial>();
  private available = new Set<string>();
  private loader = new THREE.TextureLoader();
  private version = 0;

  async syncAvailable(): Promise<number> {
    try {
      const res = await fetch("/api/textures");
      if (res.ok) {
        const list: string[] = await res.json();
        this.available = new Set(list);
        this.version++;
        this.materials.clear();
        return list.length;
      }
    } catch { /* ignore */ }
    return this.available.size;
  }

  getMaterial(blockId: string): THREE.MeshStandardMaterial {
    const key = blockId.toLowerCase();
    const cached = this.materials.get(key);
    if (cached) return cached;

    const [ns, rawName] = key.includes(":") ? key.split(":", 2) : ["minecraft", key];
    const isGlass = key.includes("glass");
    const fallbackTex = makeProceduralTexture(key);

    const mat = new THREE.MeshStandardMaterial({
      map: fallbackTex,
      roughness: 0.78,
      metalness: 0.08,
      transparent: isGlass,
      opacity: isGlass ? 0.55 : 1,
    });

    // If an uploaded Minecraft/Mod PNG exists on the gateway, swap it in cleanly
    const candidates = [rawName, `${rawName}_side`, `${rawName}_front`, `${rawName}_top`];
    const matched = candidates.find((c) => this.available.has(`${ns}:${c}`));
    if (matched) {
      this.loader.load(`/api/textures/${encodeURIComponent(ns)}/${encodeURIComponent(matched)}.png?v=${this.version}`, (tex) => {
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.colorSpace = THREE.SRGBColorSpace;
        mat.map = tex;
        mat.needsUpdate = true;
      });
    }

    this.materials.set(key, mat);
    return mat;
  }
}
