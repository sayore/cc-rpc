import { findAuthorizedCoalSources, fuelValueOfItem, MARKER_COUNT, MARKER_ITEM } from "./fuel";
import { manhattan, type Vec3 } from "./pathfinding";
import type { InventorySlot, Store, StoredInventory } from "./store";

export interface TreeSpeciesInfo {
  species: string;
  footprint: "1x1" | "2x2";
  saplingId: string;
  logId: string;
  recommended: boolean;
}

const KNOWN_TREES: Record<string, { footprint: "1x1" | "2x2"; recommended: boolean }> = {
  birch: { footprint: "1x1", recommended: true },
  spruce: { footprint: "1x1", recommended: true },
  oak: { footprint: "1x1", recommended: true },
  jungle: { footprint: "1x1", recommended: false },
  acacia: { footprint: "1x1", recommended: false },
  cherry: { footprint: "1x1", recommended: false },
  dark_oak: { footprint: "2x2", recommended: false },
  pale_oak: { footprint: "2x2", recommended: false },
  mangrove: { footprint: "1x1", recommended: false },
};

export const PLANTABLE_GROUND = new Set([
  "minecraft:grass_block",
  "minecraft:dirt",
  "minecraft:coarse_dirt",
  "minecraft:podzol",
  "minecraft:rooted_dirt",
  "minecraft:moss_block",
]);

/** Detects tree species from a sapling or log block/item ID (e.g. "minecraft:spruce_sapling" -> spruce). */
export function detectTreeSpecies(id: string): TreeSpeciesInfo | null {
  const lower = id.toLowerCase();
  const base = lower.includes(":") ? lower.split(":", 2)[1] : lower;
  const m = base.match(/^([a-z_]+)_(sapling|log|propagule)$/);
  if (!m) return null;
  const species = m[1];
  const meta = KNOWN_TREES[species] ?? { footprint: "1x1" as const, recommended: true };
  return {
    species,
    footprint: meta.footprint,
    saplingId: `minecraft:${species}_${species === "mangrove" ? "propagule" : "sapling"}`,
    logId: `minecraft:${species}_log`,
    recommended: meta.recommended,
  };
}

export interface RequirementItem {
  label: string;
  match: string;
  required: number;
  have: number;
  missing: number;
}

export interface RequirementsReport {
  role: string;
  ready: boolean;
  detectedTree: TreeSpeciesInfo | null;
  items: RequirementItem[];
}

function countMatching(slots: InventorySlot[], predicate: (name: string) => boolean): number {
  let total = 0;
  for (const s of slots) if (predicate(s.name.toLowerCase())) total += s.count;
  return total;
}

/**
 * Calculates what items/fuel a turtle still needs before running a given automation role.
 */
export function checkRoleRequirements(
  role: string,
  inv: StoredInventory | null,
  fuel: number | null,
): RequirementsReport {
  const slots = inv?.slots ?? [];
  const items: RequirementItem[] = [];
  let detectedTree: TreeSpeciesInfo | null = null;

  for (const s of slots) {
    const t = detectTreeSpecies(s.name);
    if (t) { detectedTree = t; break; }
  }

  const add = (label: string, match: string, required: number, have: number) => {
    items.push({ label, match, required, have, missing: Math.max(0, required - have) });
  };

  const carriedFuel = slots.reduce((sum, s) => sum + fuelValueOfItem(s.name) * s.count, 0);
  const totalFuel = (fuel ?? 0) + carriedFuel;

  if (role === "plantation" || role === "forestry") {
    const saplings = countMatching(slots, (n) => n.endsWith("_sapling") || n.endsWith("_propagule"));
    add("Saplings (any tree)", "*_sapling", 8, saplings);
    if (role === "forestry") {
      const cobble = countMatching(slots, (n) => n === MARKER_ITEM);
      add("Cobblestone (Furnace + 10x Marker)", MARKER_ITEM, 18, cobble);
    }
    add("Fuel (burned + carried)", "fuel", 500, totalFuel);
  } else if (role === "charcoal-smelt") {
    const logs = countMatching(slots, (n) => n.endsWith("_log"));
    const coal = countMatching(slots, (n) => fuelValueOfItem(n) > 0);
    add("Logs to smelt", "*_log", 8, logs);
    add("Starter Coal / Charcoal", "coal/charcoal", 2, coal);
  } else if (role === "deploy-chest") {
    const chests = countMatching(slots, (n) => n === "minecraft:chest" || n === "minecraft:barrel");
    const cobble = countMatching(slots, (n) => n === MARKER_ITEM);
    const coal = countMatching(slots, (n) => fuelValueOfItem(n) > 0);
    add("Chest", "minecraft:chest", 1, chests);
    add("Cobblestone Marker (5th-to-last slot)", MARKER_ITEM, MARKER_COUNT, cobble);
    add("Coal / Charcoal stock", "coal/charcoal", 64, coal);
  } else if (role === "surface-discovery" || role === "cave-discovery") {
    add("Fuel (burned + carried)", "fuel", 600, totalFuel);
  } else {
    add("Fuel (burned + carried)", "fuel", 240, totalFuel);
  }

  return {
    role,
    ready: items.every((i) => i.missing === 0),
    detectedTree,
    items,
  };
}

export interface ChestSuggestion {
  x: number;
  y: number;
  z: number;
  trafficHits: number;
  reason: string;
}

/**
 * Analyzes turtle traffic heatmap to suggest optimal locations for deploying new
 * coal refuel chests (outside protected zones and at least `minSpacing` from existing coal chests).
 */
export function suggestChestLocations(store: Store, serverId = "default", minSpacing = 12): ChestSuggestion[] {
  const topTraffic = store.listTopTraffic(serverId, 80);
  const existingCoal = findAuthorizedCoalSources(store.listInventories(serverId), { x: 0, y: 0, z: 0 });
  const suggestions: ChestSuggestion[] = [];

  for (const cell of topTraffic) {
    // Suggest placing the chest 1 block to the side of the traffic lane so it doesn't block traffic
    const candidate: Vec3 = { x: cell.x + 1, y: cell.y, z: cell.z };
    if (store.isPositionInZone(serverId, candidate, ["no-modify", "no-entry"])) continue;
    if (existingCoal.some((c) => manhattan(c.pos, candidate) < minSpacing)) continue;
    if (suggestions.some((s) => manhattan(s, candidate) < minSpacing)) continue;

    suggestions.push({
      x: candidate.x,
      y: candidate.y,
      z: candidate.z,
      trafficHits: cell.hits,
      reason: `High turtle traffic (${cell.hits} passes nearby), outside protected zones`,
    });
    if (suggestions.length >= 5) break;
  }

  return suggestions;
}
