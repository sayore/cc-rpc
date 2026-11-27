export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type Facing = "north" | "east" | "south" | "west";

export interface ZoneBox {
  min: Vec3;
  max: Vec3;
}

export interface PathfindOptions {
  /** Solid/occupied coordinates as "x,y,z" -> blockId (or "device:<name>"). */
  blocked: Map<string, string>;
  /** Optional set of coordinates that may NEVER be broken even if mineThrough=true. */
  protectedBlocks?: Set<string>;
  /** Zones turtles may NEVER enter. */
  noEntryZones?: ZoneBox[];
  /** Zones where blocks may NEVER be mined even if mineThrough=true. */
  noModifyZones?: ZoneBox[];
  /** Space-time cell reservations ("x,y,z@t") held by other moving turtles. */
  reservations?: Set<string>;
  /** Starting tick index for space-time reservation checks (default 0). */
  startTick?: number;
  /** If true, turtle may route through breakable blocks at higher cost. */
  mineThrough?: boolean;
  /** Extra cost for mining through a block when mineThrough=true (default 6). */
  mineCost?: number;
  /** Maximum A* node expansions before giving up (default 25000). */
  maxNodes?: number;
  /** Stop when within this Manhattan distance of goal (e.g. 1 to stand adjacent to an ore). */
  goalTolerance?: number;
  /** Optional bounding box constraint. */
  bounds?: { min: Vec3; max: Vec3 };
}

/** Space-time reservation table preventing multi-turtle tunnel collisions & head-on swaps. */
export class PathReservationTable {
  private byDevice = new Map<string, { keys: string[]; expiresAt: number }>();

  reserve(device: string, path: Vec3[], startTick = 0, ttlMs = 30_000) {
    const keys: string[] = [];
    for (let i = 0; i < path.length; i++) {
      const p = path[i];
      const t = startTick + i;
      keys.push(`${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}@${t}`);
    }
    this.byDevice.set(device, { keys, expiresAt: Date.now() + ttlMs });
  }

  release(device: string) {
    this.byDevice.delete(device);
  }

  getActiveForOthers(selfDevice?: string): Set<string> {
    const now = Date.now();
    const out = new Set<string>();
    for (const [dev, entry] of this.byDevice.entries()) {
      if (entry.expiresAt <= now) { this.byDevice.delete(dev); continue; }
      if (dev === selfDevice) continue;
      for (const k of entry.keys) out.add(k);
    }
    return out;
  }
}

export interface PathResult {
  found: boolean;
  path: Vec3[];
  cost: number;
  explored: number;
}

export const NON_SOLID_BLOCKS = new Set([
  "minecraft:air",
  "minecraft:cave_air",
  "minecraft:void_air",
  "minecraft:water",
  "minecraft:torch",
  "minecraft:wall_torch",
  "minecraft:redstone_wire",
  "minecraft:short_grass",
  "minecraft:tall_grass",
  "minecraft:snow",
]);

export const UNBREAKABLE_OR_PROTECTED = new Set([
  "minecraft:bedrock",
  "minecraft:barrier",
  "minecraft:command_block",
  "minecraft:chest",
  "minecraft:trapped_chest",
  "minecraft:barrel",
  "minecraft:ender_chest",
  "computercraft:computer_normal",
  "computercraft:computer_advanced",
  "computercraft:turtle_normal",
  "computercraft:turtle_advanced",
  "computercraft:wired_modem_full",
  "computercraft:cable",
]);

export function posKey(p: Vec3): string {
  return `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`;
}

export function manhattan(a: Vec3, b: Vec3): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);
}

export function isOreBlock(blockId: string): boolean {
  const id = blockId.toLowerCase();
  return id.endsWith("_ore") || id.includes("ancient_debris") || id.includes("raw_iron_block") || id.includes("raw_gold_block") || id.includes("raw_copper_block");
}

export function facingDelta(facing: Facing): Vec3 {
  switch (facing) {
    case "north": return { x: 0, y: 0, z: -1 };
    case "east": return { x: 1, y: 0, z: 0 };
    case "south": return { x: 0, y: 0, z: 1 };
    case "west": return { x: -1, y: 0, z: 0 };
  }
}

export function turnLeftFacing(facing: Facing): Facing {
  const order: Facing[] = ["north", "west", "south", "east"];
  return order[(order.indexOf(facing) + 1) % 4];
}

export function turnRightFacing(facing: Facing): Facing {
  const order: Facing[] = ["north", "east", "south", "west"];
  return order[(order.indexOf(facing) + 1) % 4];
}

/** Minimal binary min-heap for fast A* open set. */
class MinHeap<T> {
  private items: { prio: number; val: T }[] = [];

  get size() { return this.items.length; }

  push(prio: number, val: T) {
    this.items.push({ prio, val });
    let i = this.items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.items[p].prio <= this.items[i].prio) break;
      [this.items[p], this.items[i]] = [this.items[i], this.items[p]];
      i = p;
    }
  }

  pop(): T | undefined {
    if (!this.items.length) return undefined;
    const top = this.items[0].val;
    const last = this.items.pop()!;
    if (this.items.length) {
      this.items[0] = last;
      let i = 0;
      const n = this.items.length;
      while (true) {
        let smallest = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && this.items[l].prio < this.items[smallest].prio) smallest = l;
        if (r < n && this.items[r].prio < this.items[smallest].prio) smallest = r;
        if (smallest === i) break;
        [this.items[i], this.items[smallest]] = [this.items[smallest], this.items[i]];
        i = smallest;
      }
    }
    return top;
  }
}

const DIRS: Vec3[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
];

/**
 * Collision-safe 3D A* pathfinder on a voxel grid.
 * Avoids all known solid blocks and other devices (unless mineThrough=true for breakable blocks).
 */
export function findPath3D(start: Vec3, goal: Vec3, opts: PathfindOptions): PathResult {
  const s: Vec3 = { x: Math.round(start.x), y: Math.round(start.y), z: Math.round(start.z) };
  const g: Vec3 = { x: Math.round(goal.x), y: Math.round(goal.y), z: Math.round(goal.z) };
  const tolerance = opts.goalTolerance ?? 0;
  const maxNodes = opts.maxNodes ?? 25_000;
  const mineCost = opts.mineCost ?? 6;
  const startKey = posKey(s);

  if (manhattan(s, g) <= tolerance) {
    return { found: true, path: [s], cost: 0, explored: 1 };
  }

  const open = new MinHeap<Vec3>();
  const gScore = new Map<string, number>();
  const cameFrom = new Map<string, Vec3>();
  const closed = new Set<string>();

  gScore.set(startKey, 0);
  open.push(manhattan(s, g), s);

  let explored = 0;

  while (open.size > 0 && explored < maxNodes) {
    const cur = open.pop()!;
    const curKey = posKey(cur);
    if (closed.has(curKey)) continue;
    closed.add(curKey);
    explored++;

    if (manhattan(cur, g) <= tolerance) {
      const path: Vec3[] = [cur];
      let k = curKey;
      while (cameFrom.has(k)) {
        const prev = cameFrom.get(k)!;
        path.push(prev);
        k = posKey(prev);
      }
      path.reverse();
      return { found: true, path, cost: gScore.get(curKey) ?? 0, explored };
    }

    const curG = gScore.get(curKey) ?? Infinity;

    for (const d of DIRS) {
      const next: Vec3 = { x: cur.x + d.x, y: cur.y + d.y, z: cur.z + d.z };
      if (opts.bounds) {
        if (
          next.x < opts.bounds.min.x || next.x > opts.bounds.max.x ||
          next.y < opts.bounds.min.y || next.y > opts.bounds.max.y ||
          next.z < opts.bounds.min.z || next.z > opts.bounds.max.z
        ) continue;
      }
      const nextKey = posKey(next);
      if (closed.has(nextKey)) continue;

      if (opts.reservations && opts.reservations.size > 0) {
        const nextTick = (opts.startTick ?? 0) + Math.round(curG) + 1;
        if (opts.reservations.has(`${nextKey}@${nextTick}`) || opts.reservations.has(`${nextKey}@${nextTick - 1}`)) {
          continue;
        }
      }

      if (opts.noEntryZones?.some((z) =>
        next.x >= z.min.x && next.x <= z.max.x &&
        next.y >= z.min.y && next.y <= z.max.y &&
        next.z >= z.min.z && next.z <= z.max.z
      )) {
        continue;
      }

      const occupant = opts.blocked.get(nextKey);
      let stepCost = 1;
      if (occupant && !NON_SOLID_BLOCKS.has(occupant)) {
        // Never collide with other computers/turtles or protected blocks
        if (occupant.startsWith("device:") || UNBREAKABLE_OR_PROTECTED.has(occupant) || opts.protectedBlocks?.has(occupant)) {
          continue;
        }
        // Never mine through a no-modify protected zone!
        if (opts.noModifyZones?.some((z) =>
          next.x >= z.min.x && next.x <= z.max.x &&
          next.y >= z.min.y && next.y <= z.max.y &&
          next.z >= z.min.z && next.z <= z.max.z
        )) {
          continue;
        }
        if (!opts.mineThrough) continue;
        stepCost += mineCost;
      }

      const tentativeG = curG + stepCost;
      if (tentativeG < (gScore.get(nextKey) ?? Infinity)) {
        cameFrom.set(nextKey, cur);
        gScore.set(nextKey, tentativeG);
        open.push(tentativeG + manhattan(next, g), next);
      }
    }
  }

  return { found: false, path: [], cost: Infinity, explored };
}
