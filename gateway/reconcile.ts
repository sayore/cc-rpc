import type { Facing, Vec3 } from "./pathfinding";

export type RotY = 0 | 90 | 180 | 270;

export interface FrameTransform {
  dx: number;
  dy: number;
  dz: number;
  rotY: RotY;
}

export interface VoxelBlock {
  x: number;
  y: number;
  z: number;
  blockId: string;
}

export interface MatchCandidate {
  sourceFrame: string;
  targetFrame: string;
  transform: FrameTransform;
  matches: number;
  distinctiveMatches: number;
  conflicts: number;
  confidence: number;
  /** Up to 3 distinctive blocks from targetFrame mapped into sourceFrame coords for active confirmation. */
  probeTargets: { sourcePos: Vec3; expectedBlockId: string }[];
}

const COMMON_BLOCKS = new Set([
  "minecraft:grass_block",
  "minecraft:dirt",
  "minecraft:stone",
  "minecraft:deepslate",
  // Cobblestone is deliberately NOT common: players use it as placed landmark/road material, and the
  // recovery search relies on those unnatural blocks as independent alignment evidence.
  "minecraft:sand",
  "minecraft:gravel",
  "minecraft:water",
  "minecraft:air",
]);

export function isDistinctiveBlock(blockId: string): boolean {
  return !COMMON_BLOCKS.has(blockId.toLowerCase());
}

/** Rotates (x, z) clockwise around Y axis by rotY degrees (0, 90, 180, 270). */
export function rotateXZ(p: Vec3, rotY: RotY): Vec3 {
  switch (rotY) {
    case 0: return { x: p.x, y: p.y, z: p.z };
    case 90: return { x: -p.z, y: p.y, z: p.x };
    case 180: return { x: -p.x, y: p.y, z: -p.z };
    case 270: return { x: p.z, y: p.y, z: -p.x };
  }
}

export function applyTransform(p: Vec3, tf: FrameTransform): Vec3 {
  const r = rotateXZ(p, tf.rotY);
  return { x: r.x + tf.dx, y: r.y + tf.dy, z: r.z + tf.dz };
}

export function invertTransform(pTarget: Vec3, tf: FrameTransform): Vec3 {
  const shifted: Vec3 = { x: pTarget.x - tf.dx, y: pTarget.y - tf.dy, z: pTarget.z - tf.dz };
  const invRot = ((360 - tf.rotY) % 360) as RotY;
  return rotateXZ(shifted, invRot);
}

export function rotateFacing(facing: Facing, rotY: RotY): Facing {
  const order: Facing[] = ["north", "east", "south", "west"];
  const steps = (rotY / 90) % 4;
  return order[(order.indexOf(facing) + steps) % 4];
}

function key(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

/**
 * 4-rotation rigid voxel patch matcher (rotY in {0,90,180,270} + 3D translation).
 * Finds candidate alignments between `sourceBlocks` and `targetBlocks` with
 * conflict checking and generates unvisited distinctive probe targets for confirmation.
 */
export function matchSubmaps(
  sourceFrame: string,
  sourceBlocks: VoxelBlock[],
  targetFrame: string,
  targetBlocks: VoxelBlock[],
  opts: { minMatches?: number; maxConflicts?: number } = {},
): MatchCandidate[] {
  const minMatches = opts.minMatches ?? 3;
  const maxConflicts = opts.maxConflicts ?? 1;
  if (sourceBlocks.length < minMatches || targetBlocks.length < minMatches) return [];

  const targetByPos = new Map<string, string>();
  const targetById = new Map<string, VoxelBlock[]>();
  for (const b of targetBlocks) {
    targetByPos.set(key(b.x, b.y, b.z), b.blockId);
    const list = targetById.get(b.blockId);
    if (list) list.push(b);
    else targetById.set(b.blockId, [b]);
  }

  const sourceByPos = new Map<string, string>();
  for (const b of sourceBlocks) sourceByPos.set(key(b.x, b.y, b.z), b.blockId);

  // Prefer distinctive blocks as vote seeds to avoid O(N^2) on huge flat grass fields
  const distinctiveSrc = sourceBlocks.filter((b) => isDistinctiveBlock(b.blockId));
  const seedBlocks = (distinctiveSrc.length > 0 ? distinctiveSrc : sourceBlocks).slice(0, 60);

  const candidates: MatchCandidate[] = [];
  const rotations: RotY[] = [0, 90, 180, 270];

  for (const rotY of rotations) {
    const votes = new Map<string, { dx: number; dy: number; dz: number; count: number }>();

    for (const sb of seedBlocks) {
      const tbList = targetById.get(sb.blockId);
      if (!tbList) continue;
      const rs = rotateXZ(sb, rotY);
      const limit = Math.min(tbList.length, 40);
      for (let i = 0; i < limit; i++) {
        const tb = tbList[i];
        const dx = tb.x - rs.x;
        const dy = tb.y - rs.y;
        const dz = tb.z - rs.z;
        const vk = `${dx},${dy},${dz}`;
        const cur = votes.get(vk);
        if (cur) cur.count++;
        else votes.set(vk, { dx, dy, dz, count: 1 });
      }
    }

    // Score top voted translations for this rotation
    const topVotes = [...votes.values()].sort((a, b) => b.count - a.count).slice(0, 8);
    for (const v of topVotes) {
      const tf: FrameTransform = { dx: v.dx, dy: v.dy, dz: v.dz, rotY };
      let matches = 0;
      let distinctiveMatches = 0;
      let conflicts = 0;

      for (const sb of sourceBlocks) {
        const tp = applyTransform(sb, tf);
        const targetId = targetByPos.get(key(tp.x, tp.y, tp.z));
        if (!targetId) continue;
        if (targetId === sb.blockId) {
          matches++;
          if (isDistinctiveBlock(sb.blockId)) distinctiveMatches++;
        } else {
          conflicts++;
        }
      }

      if (matches < minMatches || conflicts > maxConflicts) continue;

      // Pick up to 3 distinctive blocks in targetBlocks NOT yet in sourceBlocks as confirmation probes
      const probeTargets: { sourcePos: Vec3; expectedBlockId: string }[] = [];
      for (const tb of targetBlocks) {
        if (!isDistinctiveBlock(tb.blockId)) continue;
        const sp = invertTransform(tb, tf);
        if (sourceByPos.has(key(sp.x, sp.y, sp.z))) continue;
        probeTargets.push({ sourcePos: sp, expectedBlockId: tb.blockId });
        if (probeTargets.length >= 3) break;
      }

      const overlap = matches + conflicts;
      const purity = overlap > 0 ? matches / overlap : 0;
      const confidence = Math.min(0.99, Number((purity * (1 - Math.exp(-(matches + distinctiveMatches) / 6))).toFixed(2)));

      candidates.push({
        sourceFrame,
        targetFrame,
        transform: tf,
        matches,
        distinctiveMatches,
        conflicts,
        confidence,
        probeTargets,
      });
    }
  }

  return candidates.sort((a, b) =>
    (b.matches + b.distinctiveMatches * 2 - b.conflicts * 4) -
    (a.matches + a.distinctiveMatches * 2 - a.conflicts * 4),
  ).slice(0, 5);
}
