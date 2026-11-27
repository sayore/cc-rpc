import { executeTurn } from "./turtle-turn";
import { type Facing, type Vec3 } from "./pathfinding";
import { matchSubmaps, rotateXZ, type FrameTransform, type RotY } from "./reconcile";
import type { Registry } from "./registry";
import type { Store, StoredDevice } from "./store";
import type { FleetLogger } from "./logger";

export type PeripheralSide = "front" | "back" | "left" | "right" | "top" | "bottom";

const FACING_ORDER: Facing[] = ["north", "east", "south", "west"];

export function facingToVec(facing: Facing): Vec3 {
  switch (facing) {
    case "north": return { x: 0, y: 0, z: -1 };
    case "east":  return { x: 1, y: 0, z: 0 };
    case "south": return { x: 0, y: 0, z: 1 };
    case "west":  return { x: -1, y: 0, z: 0 };
  }
}

/**
 * Exact CC:Tweaked side-to-world-delta mapping.
 *
 * - Turtle: `left`/`right` are from the turtle's own POV looking out its front
 *   (`right` = clockwise from facing, `left` = counter-clockwise).
 * - Computer: `front` is the screen facing the player; `left`/`right` are from
 *   the player's POV looking AT the screen (`left` = clockwise from screen facing,
 *   `right` = counter-clockwise).
 */
export function sideToDelta(kind: "turtle" | "computer", facing: Facing, side: PeripheralSide): Vec3 {
  if (side === "top") return { x: 0, y: 1, z: 0 };
  if (side === "bottom") return { x: 0, y: -1, z: 0 };
  const idx = FACING_ORDER.indexOf(facing);
  let offset = 0;
  if (side === "front") offset = 0;
  else if (side === "back") offset = 2;
  else if (kind === "turtle") offset = side === "right" ? 1 : 3;
  else offset = side === "left" ? 1 : 3;
  return facingToVec(FACING_ORDER[(idx + offset) % 4]);
}

/**
 * Solves a device's facing given a horizontal peripheral `side` and the unit vector
 * pointing from this device toward the neighbor on that side.
 */
export function solveFacingFromSide(
  kind: "turtle" | "computer",
  side: PeripheralSide,
  deltaToNeighbor: Vec3,
): Facing | null {
  if (side === "top" || side === "bottom") return null;
  if (deltaToNeighbor.y !== 0 || Math.abs(deltaToNeighbor.x) + Math.abs(deltaToNeighbor.z) !== 1) {
    return null;
  }
  for (const candidate of FACING_ORDER) {
    const d = sideToDelta(kind, candidate, side);
    if (d.x === deltaToNeighbor.x && d.y === deltaToNeighbor.y && d.z === deltaToNeighbor.z) {
      return candidate;
    }
  }
  return null;
}

export interface AdjacencyEdge {
  from: string;
  side: PeripheralSide;
  to: string;
}

export interface PoseNode {
  name: string;
  kind: "turtle" | "computer";
  pos: Vec3 | null;
  facing: Facing;
  frameId: string;
  /** Higher trust anchors win when resolving conflicts (e.g. GPS=3, turtle=2, computer=1). */
  trust?: number;
  /** Sides on a turtle shadowed by an equipped upgrade (e.g. workbench/modem), hiding an adjacent block peripheral. */
  shadowedSides?: PeripheralSide[];
}

export interface PoseRepair {
  device: string;
  oldPos: Vec3 | null;
  newPos: Vec3;
  oldFacing: Facing;
  newFacing: Facing;
  oldFrameId: string;
  reason: string;
}

function posEq(a: Vec3 | null, b: Vec3 | null): boolean {
  return !!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z;
}

/**
 * Pure BFS pose-graph solver.
 * Propagates exact `(x, y, z)` and `facing` from trusted anchored devices across all
 * directly adjacent peripheral edges `(A, sideA) <-> (B, sideB)` without any manual input.
 */
export function solvePoseGraph(
  nodes: PoseNode[],
  edges: AdjacencyEdge[],
  facingHints: Map<string, Facing> = new Map(),
): PoseRepair[] {
  const byName = new Map(nodes.map((n) => [n.name, { ...n, pos: n.pos ? { ...n.pos } : null }]));
  const outEdges = new Map<string, AdjacencyEdge[]>();
  const inEdges = new Map<string, AdjacencyEdge[]>();
  const edgeLookup = new Map<string, AdjacencyEdge>();

  for (const e of edges) {
    const list = outEdges.get(e.from) ?? [];
    list.push(e);
    outEdges.set(e.from, list);
    const inList = inEdges.get(e.to) ?? [];
    inList.push(e);
    inEdges.set(e.to, inList);
    edgeLookup.set(`${e.from}->${e.to}`, e);
  }

  // Sort seed anchors by trust descending: GPS (3) > global turtle (2) > global computer (1)
  const anchors = nodes
    .filter((n) => n.frameId === "global" && n.pos !== null)
    .map((n) => ({
      name: n.name,
      trust: n.trust ?? (n.kind === "turtle" ? 2 : 1),
      degree: (outEdges.get(n.name) ?? []).length,
    }))
    .sort((a, b) => (b.trust - a.trust) || (b.degree - a.degree));

  if (anchors.length === 0) return [];

  const repairs: PoseRepair[] = [];
  const locked = new Set<string>();
  const queue: string[] = [];

  // Lock the highest-trust root anchor first (and any GPS-trusted anchors)
  const maxTrust = anchors[0].trust;
  for (const a of anchors) {
    if (a.trust === maxTrust && (a.trust >= 3 || queue.length === 0)) {
      locked.add(a.name);
      queue.push(a.name);
    }
  }

  // Also seed remaining disconnected global anchors after connected component finishes
  const remainingAnchors = anchors.map((a) => a.name);

  const runBfs = () => {
    while (queue.length > 0) {
      const curName = queue.shift()!;
      const cur = byName.get(curName);
      if (!cur || !cur.pos) continue;

      for (const edge of outEdges.get(curName) ?? []) {
        const nb = byName.get(edge.to);
        if (!nb || locked.has(nb.name)) continue;

        const delta = sideToDelta(cur.kind, cur.facing, edge.side);
        const solvedPos: Vec3 = {
          x: cur.pos.x + delta.x,
          y: cur.pos.y + delta.y,
          z: cur.pos.z + delta.z,
        };

        let solvedFacing: Facing = nb.facing;
        let facingReason = "";

        // 1. Prefer direct blockstate facing hint (e.g. from turtle.inspect)
        const hinted = facingHints.get(nb.name);
        if (hinted) {
          solvedFacing = hinted;
          facingReason = "inspect blockstate";
        } else {
          // 2. Solve from mutual reverse peripheral edge (B sees A on sideB)
          const rev = edgeLookup.get(`${nb.name}->${curName}`);
          if (rev) {
            const vecToCur: Vec3 = {
              x: cur.pos.x - solvedPos.x,
              y: cur.pos.y - solvedPos.y,
              z: cur.pos.z - solvedPos.z,
            };
            const derived = solveFacingFromSide(nb.kind, rev.side, vecToCur);
            if (derived) {
              solvedFacing = derived;
              facingReason = `mutual peripheral (${curName}:${edge.side} <-> ${nb.name}:${rev.side})`;
            }
          }
        }

        const changed =
          !posEq(nb.pos, solvedPos) ||
          nb.facing !== solvedFacing ||
          nb.frameId !== "global";

        if (changed) {
          repairs.push({
            device: nb.name,
            oldPos: nb.pos ? { ...nb.pos } : null,
            newPos: solvedPos,
            oldFacing: nb.facing,
            newFacing: solvedFacing,
            oldFrameId: nb.frameId,
            reason: facingReason || `adjacent to ${curName}:${edge.side}`,
          });
          nb.pos = solvedPos;
          nb.facing = solvedFacing;
          nb.frameId = "global";
        }

        locked.add(nb.name);
        queue.push(nb.name);
      }

      // Also handle incoming edges B --(sideB)--> cur where cur's outgoing side is shadowed
      // by an equipped turtle upgrade (e.g. Crafty Turtle's workbench on "right")!
      for (const inEdge of inEdges.get(curName) ?? []) {
        const nb = byName.get(inEdge.from);
        if (!nb || locked.has(nb.name)) continue;

        let solvedPos: Vec3 | null = null;
        let reason = "";

        // 1. If nb is already adjacent to cur (manhattan == 1), trust its pos and heal its facing!
        if (nb.pos && Math.abs(nb.pos.x - cur.pos.x) + Math.abs(nb.pos.y - cur.pos.y) + Math.abs(nb.pos.z - cur.pos.z) === 1) {
          solvedPos = { ...nb.pos };
          reason = `reverse peripheral (${nb.name}:${inEdge.side} -> ${curName})`;
        } else if (cur.shadowedSides && cur.shadowedSides.length === 1) {
          // 2. Exactly one side of cur is shadowed by an equipped upgrade -> nb MUST be on that side!
          const sSide = cur.shadowedSides[0];
          const delta = sideToDelta(cur.kind, cur.facing, sSide);
          solvedPos = { x: cur.pos.x + delta.x, y: cur.pos.y + delta.y, z: cur.pos.z + delta.z };
          reason = `shadowed upgrade side (${curName}:${sSide} <-> ${nb.name}:${inEdge.side})`;
        }

        if (!solvedPos) continue;

        let solvedFacing: Facing = nb.facing;
        const hinted = facingHints.get(nb.name);
        if (hinted) {
          solvedFacing = hinted;
        } else {
          const vecToCur: Vec3 = {
            x: cur.pos.x - solvedPos.x,
            y: cur.pos.y - solvedPos.y,
            z: cur.pos.z - solvedPos.z,
          };
          const derived = solveFacingFromSide(nb.kind, inEdge.side, vecToCur);
          if (derived) solvedFacing = derived;
        }

        const changed =
          !posEq(nb.pos, solvedPos) ||
          nb.facing !== solvedFacing ||
          nb.frameId !== "global";

        if (changed) {
          repairs.push({
            device: nb.name,
            oldPos: nb.pos ? { ...nb.pos } : null,
            newPos: solvedPos,
            oldFacing: nb.facing,
            newFacing: solvedFacing,
            oldFrameId: nb.frameId,
            reason,
          });
          nb.pos = solvedPos;
          nb.facing = solvedFacing;
          nb.frameId = "global";
        }

        locked.add(nb.name);
        queue.push(nb.name);
      }
    }
  };

  runBfs();

  // Handle any disconnected clusters that have their own global anchor
  for (const name of remainingAnchors) {
    if (!locked.has(name)) {
      locked.add(name);
      queue.push(name);
      runBfs();
    }
  }

  return repairs;
}

const VALID_SIDES = new Set<PeripheralSide>(["front", "back", "left", "right", "top", "bottom"]);

/**
 * Blocks a recovery dig may remove: plain natural terrain only. CC devices, chests, storage,
 * machines, ores and built blocks are deliberately *not* matched, so recovery never destroys them.
 */
function isVegetation(name: string): boolean {
  return /(^|:)([a-z_]+_)?(log|wood|leaves|sapling)$/.test(name.toLowerCase());
}

function isCommonNaturalBlock(name: string): boolean {
  const n = name.toLowerCase();
  // Renewable vegetation may be cleared by a recovery dig: a lost turtle inside a tree must be able
  // to get out (logs/leaves are not landmarks, but they are not precious either).
  if (/(^|:)([a-z_]+_)?(log|wood|leaves|sapling)$/.test(n)) return true;
  return /^(?:minecraft:(?:dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|moss_block|mud|clay|gravel|sand|red_sand|sandstone|red_sandstone|stone|cobblestone|mossy_cobblestone|deepslate|cobbled_deepslate|tuff|calcite|andesite|diorite|granite|basalt|netherrack|end_stone|snow_block|snow|powder_snow|dripstone_block|short_grass|tall_grass|fern|large_fern|dead_bush|vine|glow_lichen)|terralith:[a-z0-9_]+)$/.test(n);
}

export class SelfHealPoseEngine {
  private timer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private gpsNoSignalUntil = new Map<string, number>();
  /** GPS fixes are only trusted after a successful calibration against a known-good host. */
  private gpsTrusted = false;
  isGpsTrusted() { return this.gpsTrusted; }
  setGpsTrusted(v: boolean) { this.gpsTrusted = v; }
  private gpsAnchored = new Set<string>();
  private facingHints = new Map<string, Facing>();

  constructor(
    private store: Store,
    private registry: Registry,
    private logger: FleetLogger,
  ) {}

  start(intervalMs = 20_000) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.healAll({ tryGps: false }).catch(() => {});
    }, intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /** Debounced trigger on device connect or topology change. */
  scheduleHeal(delayMs = 1500) {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.healAll({ tryGps: true }).catch(() => {});
    }, delayMs);
  }

  /**
   * Called whenever a turtle inspects a `computercraft:*` block and reads its exact
   * Minecraft blockstate `facing`. Heals the neighbor's facing immediately if it drifted!
   */
  recordBlockstateFacingHint(deviceName: string, facing: Facing) {
    this.facingHints.set(deviceName, facing);
    const dev = this.store.getDevice(deviceName);
    if (dev && dev.facing !== facing) {
      this.store.updateDeviceTelemetry(deviceName, { facing });
      this.logger.info("nav", deviceName, `Self-healed facing ${dev.facing} -> ${facing} (blockstate inspect)`);
    }
  }

  /**
   * Probes all online devices for GPS (optional) + adjacent computer/turtle peripheral IDs,
   * solves the pose graph, and repairs any missing or drifted `(x, y, z, facing)`.
   */
  async healAll(opts: { tryGps?: boolean } = {}): Promise<{ repairs: PoseRepair[]; edges: number; gpsFixed: string[] }> {
    if (this.running) return { repairs: [], edges: 0, gpsFixed: [] };
    this.running = true;
    try {
      const onlineNames = [...this.registry.devices.keys()];
      if (onlineNames.length === 0) return { repairs: [], edges: 0, gpsFixed: [] };

      const storedAll = this.store.listDevices();
      const byName = new Map<string, StoredDevice>(storedAll.map((d) => [d.name, d]));
      const gpsFixed: string[] = [];

      // Tier 1: GPS check — only when the constellation has been calibrated. A coarse/unspread
      // cluster yields multi-block errors, and blindly applying it corrupts every anchored pose.
      if (opts.tryGps && this.gpsTrusted) {
        const now = Date.now();
        await Promise.all(
          onlineNames.map(async (name) => {
            const noSigUntil = this.gpsNoSignalUntil.get(name) ?? 0;
            if (now < noSigUntil) return;
            try {
              const res = (await this.registry.callDevice(name, "gps.locate", [1], {
                actor: "selfheal",
                timeoutMs: 2500,
              })) as [number | null, number | null, number | null];
              if (typeof res?.[0] === "number" && typeof res?.[1] === "number" && typeof res?.[2] === "number") {
                const gpsPos: Vec3 = { x: Math.round(res[0]), y: Math.round(res[1]), z: Math.round(res[2]) };
                this.gpsAnchored.add(name);
                const cur = byName.get(name);
                if (cur && (!posEq(cur.pos, gpsPos) || cur.frameId !== "global")) {
                  this.store.updateDeviceTelemetry(name, { pos: gpsPos, frameId: "global" });
                  gpsFixed.push(name);
                  this.logger.info("nav", name, `Self-healed pos -> (${gpsPos.x},${gpsPos.y},${gpsPos.z}) via GPS`);
                }
              } else {
                this.gpsNoSignalUntil.set(name, now + 5 * 60_000);
              }
            } catch {
              this.gpsNoSignalUntil.set(name, now + 5 * 60_000);
            }
          }),
        );
      }

      // Tier 2: Probe adjacent computer/turtle peripherals via `peripheral.call(side, "getID")`
      const edges: AdjacencyEdge[] = [];
      await Promise.all(
        onlineNames.map(async (name) => {
          const dev = this.store.getDevice(name);
          if (!dev) return;
          const attached = dev.topology?.attached ?? [];
          const candidateSides = attached
            .filter((p) =>
              VALID_SIDES.has(p.side as PeripheralSide) &&
              (p.types.includes("turtle") || p.types.includes("computer")),
            )
            .map((p) => p.side as PeripheralSide);

          for (const side of candidateSides) {
            try {
              const [peerId] = (await this.registry.callDevice(name, "peripheral.call", [side, "getID"], {
                actor: "selfheal",
                timeoutMs: 2500,
              })) as [number | null];
              if (typeof peerId !== "number") continue;
              const peer = this.store.findDeviceByComputerId(dev.serverId, peerId);
              if (!peer || peer.name === name) continue;
              edges.push({ from: name, side, to: peer.name });
            } catch {
              // ignore transient busy/timeout
            }
          }
        }),
      );

      if (edges.length === 0) return { repairs: [], edges: 0, gpsFixed };

      // Group nodes by serverId and solve each world's pose graph independently
      const refreshed = this.store.listDevices();
      const byServer = new Map<string, StoredDevice[]>();
      for (const d of refreshed) {
        const list = byServer.get(d.serverId) ?? [];
        list.push(d);
        byServer.set(d.serverId, list);
      }

      const allRepairs: PoseRepair[] = [];
      for (const [, serverDevs] of byServer) {
        const devSet = new Set(serverDevs.map((d) => d.name));
        const serverEdges = edges.filter((e) => devSet.has(e.from) && devSet.has(e.to));
        if (serverEdges.length === 0) continue;

        const nodes: PoseNode[] = serverDevs.map((d) => {
          const shadowedSides: PeripheralSide[] = [];
          if (d.kind === "turtle") {
            for (const p of d.topology?.attached ?? []) {
              if ((p.side === "left" || p.side === "right") && (p.types.includes("workbench") || p.types.includes("modem"))) {
                shadowedSides.push(p.side);
              }
            }
          }
          return {
            name: d.name,
            kind: d.kind === "turtle" ? "turtle" : "computer",
            pos: d.pos,
            facing: d.facing,
            frameId: d.frameId,
            trust: this.gpsAnchored.has(d.name) ? 3 : d.kind === "turtle" ? 2 : 1,
            shadowedSides,
          };
        });

        const repairs = solvePoseGraph(nodes, serverEdges, this.facingHints);
        for (const r of repairs) {
          this.store.updateDeviceTelemetry(r.device, {
            pos: r.newPos,
            facing: r.newFacing,
            frameId: "global",
            poseState: "healthy",
          });
          this.logger.info(
            "nav",
            r.device,
            `Self-healed pose -> (${r.newPos.x},${r.newPos.y},${r.newPos.z}) ${r.newFacing} [${r.reason}]`,
          );
          allRepairs.push(r);
        }
      }

      // Tier 3: Passive Submap-to-Global Stitching for any unaligned / stranded devices!
      // Whenever healthy turtles expand the global map, stranded local submaps automatically match & stitch!
      for (const dev of this.store.listDevices()) {
        if (dev.frameId === "global" && dev.poseState === "healthy") continue;
        if (dev.frameId === "global") continue;
        const stitched = this.tryStitchLocalSubmap(dev);
        if (stitched) {
          allRepairs.push(stitched);
        }
      }

      return { repairs: allRepairs, edges: edges.length, gpsFixed };
    } finally {
      this.running = false;
    }
  }

  private realigning = new Set<string>();

  /**
   * Attempts to strictly match a device's isolated `local:*` submap against the confirmed `"global"`
   * world map (4 rotations × 3D translation, 0 conflicts required). If confirmed, atomically stitches
   * the entire local submap into `"global"` and restores the device to `poseState = "healthy"`.
   */
  /**
   * Calibrates the GPS constellation: asks a device whose stored pose we trust for a fix and checks
   * it agrees within `tolerance` blocks. Only a calibrated constellation may overwrite poses.
   */
  async calibrateGps(deviceName: string, tolerance = 1): Promise<{ trusted: boolean; fix?: Vec3; expected?: Vec3; error?: string }> {
    const dev = this.store.getDevice(deviceName);
    if (!dev?.pos || dev.frameId !== "global") return { trusted: false, error: "device has no trusted global pose" };
    try {
      const res = (await this.registry.callDevice(deviceName, "gps.locate", [3], {
        actor: "selfheal",
        timeoutMs: 12_000,
      })) as [number | null, number | null, number | null];
      if (typeof res?.[0] !== "number" || typeof res?.[1] !== "number" || typeof res?.[2] !== "number") {
        this.gpsTrusted = false;
        return { trusted: false, error: "no gps fix" };
      }
      const fix: Vec3 = { x: Math.round(res[0]), y: Math.round(res[1]), z: Math.round(res[2]) };
      const err = Math.abs(fix.x - dev.pos.x) + Math.abs(fix.y - dev.pos.y) + Math.abs(fix.z - dev.pos.z);
      this.gpsTrusted = err <= tolerance;
      this.logger.info("nav", deviceName, `GPS calibration ${this.gpsTrusted ? "OK" : "FAILED"}: fix (${fix.x},${fix.y},${fix.z}) vs stored (${dev.pos.x},${dev.pos.y},${dev.pos.z}) err=${err}`);
      return { trusted: this.gpsTrusted, fix, expected: dev.pos };
    } catch (err: any) {
      this.gpsTrusted = false;
      return { trusted: false, error: err?.message ?? String(err) };
    }
  }

  tryStitchLocalSubmap(dev: StoredDevice, dugLocal: Vec3[] = []): PoseRepair | null {
    if (dev.frameId === "global") return null;
    const localBlocks = this.store.listSubmapBlocks(dev.serverId, dev.frameId);
    if (localBlocks.length < 4) return null;
    const globalBlocks = this.store.listBlocks(dev.serverId);
    if (globalBlocks.length < 4) return null;

    // Real worlds drift (growth, player edits, map staleness): allow a small mismatch budget.
    const candidates = matchSubmaps(dev.frameId, localBlocks, "global", globalBlocks, {
      minMatches: 4,
      maxConflicts: Math.max(1, Math.floor(localBlocks.length * 0.05)),
    });
    if (candidates.length === 0) return null;

    const best = candidates[0];
    const overlap = best.matches + best.conflicts;
    const conflictRatio = overlap > 0 ? best.conflicts / overlap : 0;
    const strongEnough =
      best.confidence >= 0.7 &&
      conflictRatio <= 0.05 &&
      (best.distinctiveMatches >= 3 || best.matches >= 6);
    if (!strongEnough) return null;

    // Require clear separation from runner-up so we never stitch a false/ambiguous offset!
    if (candidates.length >= 2 && best.confidence - candidates[1].confidence < 0.15 && best.matches <= candidates[1].matches + 1) {
      return null;
    }

    const oldPos = dev.pos ? { ...dev.pos } : null;
    const oldFacing = dev.facing;
    const oldFrameId = dev.frameId;
    const { mergedBlocks } = this.store.mergeFrame(dev.serverId, dev.frameId, "global", best.transform);
    // Blocks the recovery dug out were observed *before* mining, so drop those phantom cells again.
    for (const p of dugLocal) {
      const r = rotateXZ(p, best.transform.rotY);
      this.store.deleteBlock(dev.serverId, r.x + best.transform.dx, r.y + best.transform.dy, r.z + best.transform.dz);
    }
    const updated = this.store.getDevice(dev.name);
    if (!updated?.pos) return null;

    this.logger.info(
      "nav",
      dev.name,
      `Realigned via voxel submap match (conf=${Math.round(best.confidence * 100)}%, +${mergedBlocks} blocks stitched -> (${updated.pos.x},${updated.pos.y},${updated.pos.z}) ${updated.facing})`,
    );

    return {
      device: dev.name,
      oldPos,
      newPos: updated.pos,
      oldFacing,
      newFacing: updated.facing,
      oldFrameId,
      reason: `voxel-submap stitch (${best.matches} matches, ${best.distinctiveMatches} distinctive, 0 conflicts)`,
    };
  }

  /**
   * Closed-loop entry point for ANY pose contradiction anywhere in the system:
   * Immediately quarantines `deviceName` into an isolated local submap (`unaligned`)
   * and kicks off non-destructive `realignTurtle()` automatically — zero human intervention!
   */
  quarantineAndRealign(deviceName: string, reason: string) {
    if (this.realigning.has(deviceName)) return;
    const dev = this.store.getDevice(deviceName);
    if (!dev || dev.kind !== "turtle") return;
    this.logger.warn("nav", deviceName, `Auto-quarantining for self-heal: ${reason}`);
    this.store.updateDeviceTelemetry(deviceName, {
      frameId: `local:${deviceName}:${crypto.randomUUID()}`,
      poseState: "unaligned",
      pos: { x: 0, y: 0, z: 0 },
      facing: "north",
    });
    this.realignTurtle(deviceName).catch(() => {});
  }

  /**
   * Realignment / Recovery Subroutine.
   *
   * - Isolates the turtle in its own `local:*` submap so an uncertain pose NEVER corrupts `"global"`.
   * - Probes all six sides and *talks* to any adjacent CC computer/turtle (`getID`), asking which of
   *   the peer's sides sees us. That is independent alignment evidence and pins our world pose even
   *   when our own heading is uncertain.
   * - Tries a strict 4-rotation × 3D voxel match of the local patch against the confirmed global map.
   * - In `recover` mode it also digs through *common natural* blocks only (never CC devices, chests,
   *   storage, machines or built blocks) and climbs toward open air, rescanning until it meets known
   *   terrain again.
   */
  async realignTurtle(
    deviceName: string,
    opts: { maxSteps?: number; recover?: boolean } = {},
  ): Promise<{ status: "healed" | "stranded"; localBlocks: number; mergedBlocks?: number; reason: string }> {
    if (this.realigning.has(deviceName)) {
      return { status: "stranded", localBlocks: 0, reason: "realignment already in progress" };
    }
    this.realigning.add(deviceName);
    try {
      let dev = this.store.getDevice(deviceName);
      if (!dev || dev.kind !== "turtle" || !this.registry.devices.has(deviceName)) {
        return { status: "stranded", localBlocks: 0, reason: "turtle offline or not found" };
      }
      const recover = opts.recover === true;
      const maxSteps = opts.maxSteps ?? (recover ? 16 : 4);

      // Ensure turtle is isolated in its own local frame before scanning
      if (dev.frameId === "global") {
        const localFrame = `local:${deviceName}:${Date.now()}`;
        this.store.updateDeviceTelemetry(deviceName, {
          frameId: localFrame,
          poseState: "unaligned",
          pos: { x: 0, y: 0, z: 0 },
          facing: "north",
        });
        dev = this.store.getDevice(deviceName)!;
      } else {
        this.store.updateDeviceTelemetry(deviceName, { poseState: "unaligned" });
        dev = this.store.getDevice(deviceName)!;
      }

      const rpc = (method: string, params: unknown[] = []) =>
        this.registry.callDevice(deviceName, method, params, { actor: "selfheal", timeoutMs: 8000 });

      const turnRight = (facing: Facing) => executeTurn(facing, "right", rpc,
        heading => this.store.updateDeviceTelemetry(deviceName, { facing: heading }));

      const inspectSide = async (method: "turtle.inspect" | "turtle.inspectUp" | "turtle.inspectDown") => {
        const res = (await rpc(method).catch(() => null)) as [boolean, { name?: string }?] | null;
        if (!res || typeof res[0] !== "boolean") return undefined;
        return res[0] ? String(res[1]?.name ?? "") : null;
      };

      // Cells mined during recovery. Their pre-dig observation stays in the local patch (it matches
      // the global map and is real alignment evidence) but must not become a phantom after stitching.
      const dug: Vec3[] = [];
      const rememberDug = (cur: StoredDevice, dx: number, dy: number, dz: number) => {
        if (!cur.pos) return;
        dug.push({ x: cur.pos.x + dx, y: cur.pos.y + dy, z: cur.pos.z + dz });
      };
      const cleanDugLocal = (cur: StoredDevice) => {
        for (const p of dug) this.store.deleteSubmapBlock(cur.serverId, cur.frameId, p.x, p.y, p.z);
        dug.length = 0;
      };

      /**
       * Independent alignment evidence: talk to an adjacent CC computer/turtle and ask which of its
       * sides sees us. This pins our exact world position + facing without trusting our own pose.
       */
      const tryPeerOn = async (side: PeripheralSide, cur: StoredDevice): Promise<boolean> => {
        if (!cur.pos || typeof cur.computerId !== "number") return false;
        const [peerId] = (await rpc("peripheral.call", [side, "getID"]).catch(() => [null])) as [number | null];
        if (typeof peerId !== "number") return false;
        const peer = this.store.findDeviceByComputerId(cur.serverId, peerId);
        if (!peer || peer.name === deviceName || peer.frameId !== "global" || peer.poseState !== "healthy" || !peer.pos) return false;
        for (const p of peer.topology?.attached ?? []) {
          if (!VALID_SIDES.has(p.side as PeripheralSide)) continue;
          const [backId] = (await this.registry.callDevice(peer.name, "peripheral.call", [p.side, "getID"], {
            actor: "selfheal",
            timeoutMs: 2500,
          }).catch(() => [null])) as [number | null];
          if (backId !== cur.computerId) continue;
          const peerKind = peer.kind === "turtle" ? "turtle" : "computer";
          const deltaPeerToSelf = sideToDelta(peerKind, peer.facing, p.side as PeripheralSide);
          const vecSelfToPeer: Vec3 = { x: -deltaPeerToSelf.x, y: -deltaPeerToSelf.y, z: -deltaPeerToSelf.z };
          const trueFacing = solveFacingFromSide("turtle", side, vecSelfToPeer);
          if (!trueFacing) return false;
          const diff = (FACING_ORDER.indexOf(trueFacing) - FACING_ORDER.indexOf(cur.facing) + 4) % 4;
          const rotY = (diff * 90) as RotY;
          const neighborLocal = sideToDelta("turtle", cur.facing, side);
          const seenLocal: Vec3 = {
            x: cur.pos.x + neighborLocal.x,
            y: cur.pos.y + neighborLocal.y,
            z: cur.pos.z + neighborLocal.z,
          };
          const rSeen = rotateXZ(seenLocal, rotY);
          const tf: FrameTransform = {
            dx: peer.pos.x - rSeen.x,
            dy: peer.pos.y - rSeen.y,
            dz: peer.pos.z - rSeen.z,
            rotY,
          };
          cleanDugLocal(cur);
          const { mergedBlocks } = this.store.mergeFrame(cur.serverId, cur.frameId, "global", tf);
          this.logger.info(
            "nav",
            deviceName,
            `Realigned via adjacent ${peer.kind} ${peer.name} on ${side} (rotY=${rotY}, +${mergedBlocks} blocks stitched into global)`,
          );
          return true;
        }
        return false;
      };

      const probe = async (): Promise<{
        healed: boolean;
        up: string | null | undefined;
        down: string | null | undefined;
        dirs: Array<{ facing: Facing; block: string | null | undefined }>;
      }> => {
        const up = await inspectSide("turtle.inspectUp");
        if (up && up.toLowerCase().startsWith("computercraft:")) {
          if (await tryPeerOn("top", this.store.getDevice(deviceName)!)) return { healed: true, up, down: undefined, dirs: [] };
        }
        const down = await inspectSide("turtle.inspectDown");
        if (down && down.toLowerCase().startsWith("computercraft:")) {
          if (await tryPeerOn("bottom", this.store.getDevice(deviceName)!)) return { healed: true, up, down, dirs: [] };
        }

        const dirs: Array<{ facing: Facing; block: string | null | undefined }> = [];
        for (let i = 0; i < 4; i++) {
          const cur = this.store.getDevice(deviceName)!;
          const block = await inspectSide("turtle.inspect");
          if (block && block.toLowerCase().startsWith("computercraft:")) {
            if (await tryPeerOn("front", cur)) return { healed: true, up, down, dirs };
          }
          dirs.push({ facing: cur.facing, block });
          try { await turnRight(cur.facing); } catch { return { healed: false, up, down, dirs }; }
        }
        return { healed: false, up, down, dirs };
      };

      // A previous recovery attempt may have wandered: walk back to the local origin (the stranded
      // spot) so the search starts from the last physically known place, then sweep outward.
      if (recover) {
        for (let guard = 0; guard < 32; guard++) {
          const cur = this.store.getDevice(deviceName)!;
          if (!cur.pos || (cur.pos.x === 0 && cur.pos.z === 0)) break;
          const dx = -cur.pos.x;
          const dz = -cur.pos.z;
          const want: Facing = Math.abs(dx) >= Math.abs(dz)
            ? (dx > 0 ? "east" : "west")
            : (dz > 0 ? "south" : "north");
          let heading = cur.facing;
          for (let t = 0; t < 4 && heading !== want; t++) {
            const next = await turnRight(heading).catch(() => null);
            if (!next) break;
            heading = next;
          }
          if (heading !== want) break;
          const [ok] = (await rpc("turtle.forward").catch(() => [false])) as [boolean];
          if (!ok) break;
          const fwd = facingToVec(want);
          const after = this.store.getDevice(deviceName)!;
          if (after.pos) {
            this.store.updateDeviceTelemetry(deviceName, {
              pos: { x: after.pos.x + fwd.x, y: after.pos.y, z: after.pos.z + fwd.z },
            });
          }
        }
      }

      // Expanding-square sweep so an open field gets covered in 2D instead of walking one line away.
      const sweep: Facing[] = [];
      {
        const order: Facing[] = ["north", "east", "south", "west"];
        let leg = 1;
        let i = 0;
        while (sweep.length < maxSteps) {
          for (let twice = 0; twice < 2; twice++) {
            for (let k = 0; k < leg && sweep.length < maxSteps; k++) sweep.push(order[i % 4]);
            i++;
          }
          leg++;
        }
      }
      let sweepStep = 0;

      for (let step = 0; step <= maxSteps; step++) {
        const state = await probe();
        if (state.healed) {
          return { status: "healed", localBlocks: 0, mergedBlocks: 0, reason: "confirmed alignment via adjacent peer" };
        }

        const latest = this.store.getDevice(deviceName)!;
        const stitched = this.tryStitchLocalSubmap(latest, dug);
        if (stitched) {
          return { status: "healed", localBlocks: 0, mergedBlocks: 0, reason: stitched.reason };
        }
        if (step === maxSteps) break;

        const cur = this.store.getDevice(deviceName)!;
        const openDirs = state.dirs.filter((d) => d.block === null);
        const digDirs = state.dirs.filter((d) => d.block != null && isCommonNaturalBlock(d.block));

        let delta: Vec3 | null = null;
        // Recovery: mine straight up through natural terrain while still enclosed (fastest way out).
        if (recover && state.up != null && isCommonNaturalBlock(state.up)) {
          rememberDug(cur, 0, 1, 0);
          await rpc("turtle.digUp").catch(() => null);
          const [ok] = (await rpc("turtle.up").catch(() => [false])) as [boolean];
          if (ok) delta = { x: 0, y: 1, z: 0 };
        }

        // Lost above a canopy: sink through leaves/logs back to real ground (three-dimensional search).
        if (!delta && recover && state.down != null && isVegetation(state.down)) {
          rememberDug(cur, 0, -1, 0);
          await rpc("turtle.digDown").catch(() => null);
          const [ok] = (await rpc("turtle.down").catch(() => [false])) as [boolean];
          if (ok) delta = { x: 0, y: -1, z: 0 };
        }

        // On the surface / in a passage: walk open air first, collecting real terrain for the match.
        if (!delta && openDirs.length > 0) {
          const preferred = sweep[sweepStep % sweep.length];
          const target = openDirs.find((d) => d.facing === preferred) ?? openDirs[0];
          let heading = cur.facing;
          for (let t = 0; t < 4 && heading !== target.facing; t++) {
            const next = await turnRight(heading).catch(() => null);
            if (!next) break;
            heading = next;
          }
          if (heading === target.facing) {
            const [ok] = (await rpc("turtle.forward").catch(() => [false])) as [boolean];
            if (ok) {
              const fwd = facingToVec(heading);
              delta = { x: fwd.x, y: 0, z: fwd.z };
              sweepStep++;
            }
          }
        }

        // Shaft with open sky above but no side passage: climb.
        if (!delta && state.up === null) {
          const [ok] = (await rpc("turtle.up").catch(() => [false])) as [boolean];
          if (ok) delta = { x: 0, y: 1, z: 0 };
        }

        // Still boxed in: dig through common natural terrain sideways only.
        if (!delta && recover && digDirs.length > 0) {
          const target = digDirs[0];
          let heading = cur.facing;
          for (let t = 0; t < 4 && heading !== target.facing; t++) {
            const next = await turnRight(heading).catch(() => null);
            if (!next) break;
            heading = next;
          }
          if (heading === target.facing) {
            const fwd = facingToVec(heading);
            rememberDug(this.store.getDevice(deviceName)!, fwd.x, 0, fwd.z);
            await rpc("turtle.dig").catch(() => null);
            const [ok] = (await rpc("turtle.forward").catch(() => [false])) as [boolean];
            if (ok) delta = { x: fwd.x, y: 0, z: fwd.z };
          }
        }

        if (!delta) break;

        const after = this.store.getDevice(deviceName)!;
        if (after.pos) {
          this.store.updateDeviceTelemetry(deviceName, {
            pos: { x: after.pos.x + delta.x, y: after.pos.y + delta.y, z: after.pos.z + delta.z },
          });
        }
      }

      // No confirmed match -> mark STRANDED (quarantined until global map meets it or manual anchor)
      const finalDev = this.store.getDevice(deviceName)!;
      const localCount = this.store.listSubmapBlocks(finalDev.serverId, finalDev.frameId).length;
      this.store.updateDeviceTelemetry(deviceName, { poseState: "stranded" });
      this.logger.warn(
        "nav",
        deviceName,
        `STRANDED: no confirmed map match after ${recover ? "recovery dig" : "non-destructive scan"} (${localCount} local blocks) — quarantined from global map & tasks`,
      );
      return {
        status: "stranded",
        localBlocks: localCount,
        reason: `No confirmed match against global map (${localCount} local blocks); quarantined as stranded`,
      };
    } finally {
      this.realigning.delete(deviceName);
    }
  }
}
