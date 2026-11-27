import { findPath3D, manhattan, type Vec3 } from "./pathfinding";
import type { InventorySlot, StoredInventory } from "./store";

export const FUEL_SAFETY_BUFFER = 240;
export const FUEL_MIN_EXTRA = 5000;
export const FUEL_IDEAL_EXTRA = 10000;
export const COAL_CLUSTER_RADIUS = 5;
export const MARKER_ITEM = "minecraft:cobblestone";
export const MARKER_COUNT = 10;

export const COAL_FUEL_VALUES: Record<string, number> = {
  "minecraft:coal": 80,
  "minecraft:charcoal": 80,
  "minecraft:coal_block": 800,
};

export function fuelValueOfItem(itemName: string): number {
  return COAL_FUEL_VALUES[itemName.toLowerCase()] ?? 0;
}

/** Fuel value including wood fallback (planks/logs/sticks) when coal is unavailable. */
export function woodFuelValueOfItem(itemName: string): number {
  const coal = fuelValueOfItem(itemName);
  if (coal > 0) return coal;
  const lower = itemName.toLowerCase();
  if (lower.endsWith("_planks") || lower.endsWith("_log") || lower.endsWith("_wood") || lower.endsWith("_stem")) return 15;
  if (lower === "minecraft:stick") return 5;
  return 0;
}

/**
 * Validates that an inventory is an authorized coal source:
 * Its 5th-to-last slot (1-based slot `size - 4`) MUST contain exactly 10 `minecraft:cobblestone`.
 */
export function isAuthorizedCoalSource(inv: Pick<StoredInventory, "size" | "slots">): boolean {
  if (inv.size < 5) return false;
  const markerSlot = inv.size - 4;
  const found = inv.slots.find((s) => s.slot === markerSlot);
  return Boolean(found && found.name.toLowerCase() === MARKER_ITEM && found.count === MARKER_COUNT);
}

/** Total coal fuel available inside an inventory (excluding the marker slot). */
export function availableCoalFuel(inv: Pick<StoredInventory, "size" | "slots">): number {
  const markerSlot = inv.size - 4;
  let total = 0;
  for (const s of inv.slots) {
    if (s.slot === markerSlot) continue;
    total += fuelValueOfItem(s.name) * s.count;
  }
  return total;
}

export interface CoalSourceCandidate {
  inventory: StoredInventory;
  pos: Vec3;
  steps: number;
  availableFuel: number;
}

export interface FuelPlan {
  currentFuel: number | null;
  fuelLimit: number;
  nearestSource: CoalSourceCandidate | null;
  stepsToSource: number | null;
  refillThreshold: number | null;
  minTargetFuel: number | null;
  idealTargetFuel: number | null;
  needsRefill: boolean;
}

/**
 * Finds all authorized coal sources with known 3D coordinates and available coal.
 */
export function findAuthorizedCoalSources(
  inventories: StoredInventory[],
  fromPos: Vec3,
  blocked?: Map<string, string>,
): CoalSourceCandidate[] {
  const candidates: CoalSourceCandidate[] = [];
  for (const inv of inventories) {
    if (!inv.pos) continue;
    if (!isAuthorizedCoalSource(inv)) continue;
    const fuel = availableCoalFuel(inv);
    if (fuel <= 0) continue;

    let steps = Math.max(0, manhattan(fromPos, inv.pos) - 1);
    if (blocked) {
      const path = findPath3D(fromPos, inv.pos, { blocked, goalTolerance: 1, maxNodes: 8000 });
      if (path.found) steps = Math.max(0, path.path.length - 1);
    }
    candidates.push({ inventory: inv, pos: inv.pos, steps, availableFuel: fuel });
  }
  return candidates.sort((a, b) => a.steps - b.steps);
}

/**
 * Finds all authorized coal chests within `radius` (default 5 blocks, Euclidean)
 * around a primary coal source, ordered by distance from the primary source.
 */
export function findNearbyCoalSources(
  inventories: StoredInventory[],
  center: Vec3,
  radius = COAL_CLUSTER_RADIUS,
): StoredInventory[] {
  const r2 = radius * radius;
  return inventories
    .filter((inv) => {
      if (!inv.pos) return false;
      if (!isAuthorizedCoalSource(inv)) return false;
      if (availableCoalFuel(inv) <= 0) return false;
      const dx = inv.pos.x - center.x;
      const dy = inv.pos.y - center.y;
      const dz = inv.pos.z - center.z;
      return dx * dx + dy * dy + dz * dz <= r2;
    })
    .sort((a, b) => manhattan(center, a.pos!) - manhattan(center, b.pos!));
}

/**
 * Computes whether a turtle needs to refuel before moving `plannedExtraSteps`,
 * keeping `stepsToSource + 240` reserve and targeting `roundTrip + 5000..10000`.
 */
export function computeFuelPlan(opts: {
  currentFuel: number | null;
  fuelLimit: number | null;
  pos: Vec3 | null;
  inventories: StoredInventory[];
  blocked?: Map<string, string>;
  plannedExtraSteps?: number;
}): FuelPlan {
  const fuelLimit = opts.fuelLimit ?? 20_000;
  if (!opts.pos) {
    return {
      currentFuel: opts.currentFuel,
      fuelLimit,
      nearestSource: null,
      stepsToSource: null,
      refillThreshold: null,
      minTargetFuel: null,
      idealTargetFuel: null,
      needsRefill: false,
    };
  }

  const sources = findAuthorizedCoalSources(opts.inventories, opts.pos, opts.blocked);
  const nearest = sources[0] ?? null;
  const stepsToSource = nearest ? nearest.steps : null;
  const planned = opts.plannedExtraSteps ?? 0;

  if (stepsToSource === null) {
    return {
      currentFuel: opts.currentFuel,
      fuelLimit,
      nearestSource: null,
      stepsToSource: null,
      refillThreshold: FUEL_SAFETY_BUFFER + planned,
      minTargetFuel: Math.min(fuelLimit, FUEL_MIN_EXTRA),
      idealTargetFuel: Math.min(fuelLimit, FUEL_IDEAL_EXTRA),
      needsRefill: opts.currentFuel !== null && opts.currentFuel < FUEL_SAFETY_BUFFER + planned,
    };
  }

  const refillThreshold = stepsToSource + FUEL_SAFETY_BUFFER + planned;
  const roundTrip = stepsToSource * 2;
  const minTargetFuel = Math.min(fuelLimit, roundTrip + FUEL_MIN_EXTRA);
  const idealTargetFuel = Math.min(fuelLimit, roundTrip + FUEL_IDEAL_EXTRA);
  const needsRefill = opts.currentFuel !== null && opts.currentFuel < refillThreshold;

  return {
    currentFuel: opts.currentFuel,
    fuelLimit,
    nearestSource: nearest,
    stepsToSource,
    refillThreshold,
    minTargetFuel,
    idealTargetFuel,
    needsRefill,
  };
}

/** Helper to check raw slot list from a live chest peripheral before taking coal. */
export function slotsFromPeripheralList(list: Record<string, any>): InventorySlot[] {
  return Object.entries(list)
    .filter(([, v]) => v && typeof v === "object" && typeof v.name === "string")
    .map(([k, v]) => ({
      slot: Number(k) || 0,
      name: String(v.name),
      count: Number(v.count) || 1,
      nbt: v.nbt,
    }))
    .sort((a, b) => a.slot - b.slot);
}
