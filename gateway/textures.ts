import { unzipSync } from "fflate";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SAFE_SEG = /^[a-z0-9_.-]+$/;

export class TextureStore {
  constructor(private dir: string) {}

  /**
   * Extracts `assets/<namespace>/textures/block/<name>.png` from any uploaded
   * Minecraft client JAR, Resource Pack ZIP, or Mod JAR (e.g. Create).
   */
  importArchive(bytes: Uint8Array): { imported: number; namespaces: string[] } {
    const files = unzipSync(bytes);
    let imported = 0;
    const namespaces = new Set<string>();

    for (const [entryPath, data] of Object.entries(files)) {
      // Match assets/<ns>/textures/block/<file>.png (also support subfolders flattened as _)
      const m = entryPath.match(/^assets\/([a-z0-9_.-]+)\/textures\/block\/(.+)\.png$/i);
      if (!m) continue;
      const ns = m[1].toLowerCase();
      const rawName = m[2].toLowerCase().replace(/\//g, "_");
      if (!SAFE_SEG.test(ns) || !SAFE_SEG.test(rawName)) continue;

      const nsDir = join(this.dir, ns);
      mkdirSync(nsDir, { recursive: true });
      writeFileSync(join(nsDir, `${rawName}.png`), data);
      namespaces.add(ns);
      imported++;
    }

    return { imported, namespaces: [...namespaces].sort() };
  }

  getTexturePath(namespace: string, name: string): string | null {
    const ns = namespace.toLowerCase();
    const clean = name.toLowerCase();
    if (!SAFE_SEG.test(ns) || !SAFE_SEG.test(clean)) return null;
    const exact = join(this.dir, ns, `${clean}.png`);
    if (existsSync(exact)) return exact;
    // Try common Minecraft suffixes (_side, _front, _top) when base block name has per-face textures
    for (const suffix of ["_side", "_front", "_top", "_0"]) {
      const alt = join(this.dir, ns, `${clean}${suffix}.png`);
      if (existsSync(alt)) return alt;
    }
    return null;
  }

  listAvailable(): string[] {
    if (!existsSync(this.dir)) return [];
    const out: string[] = [];
    for (const ns of readdirSync(this.dir)) {
      if (!SAFE_SEG.test(ns)) continue;
      const nsDir = join(this.dir, ns);
      try {
        for (const f of readdirSync(nsDir)) {
          if (f.endsWith(".png")) out.push(`${ns}:${f.slice(0, -4)}`);
        }
      } catch { /* ignore non-dirs */ }
    }
    return out.sort();
  }
}
