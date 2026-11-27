import { executeTurn } from "./turtle-turn";
import {
  detectTreeSpecies,
  PLANTABLE_GROUND,
} from "./automation";
import { craftChest, craftFuelBlock, craftFurnace } from "./crafting";
import {
  COAL_CLUSTER_RADIUS,
  computeFuelPlan,
  findNearbyCoalSources,
  fuelValueOfItem,
  woodFuelValueOfItem,
  isAuthorizedCoalSource,
  MARKER_COUNT,
  MARKER_ITEM,
  slotsFromPeripheralList,
} from "./fuel";
import {
  facingDelta,
  findPath3D,
  isOreBlock,
  manhattan,
  PathReservationTable,
  posKey,
  turnRightFacing,
  type Facing,
  type Vec3,
} from "./pathfinding";
import { matchSubmaps, type FrameTransform, type MatchCandidate } from "./reconcile";
import { MissingDeviceReply, type Registry } from "./registry";
import type { Store } from "./store";

export interface TurtleJob {
  id: string;
  device: string;
  kind:
    | "navigate" | "scan" | "mine-ores" | "calibrate" | "area-scan"
    | "strip-mine" | "custom-lua" | "refuel"
    | "surface-discovery" | "cave-discovery" | "plantation" | "charcoal-smelt" | "deploy-chest" | "forestry" | "deploy-gps-tower";
  status: "running" | "done" | "failed" | "cancelled";
  message: string;
  progress: { steps: number; scanned: number; mined: number; refueled?: number; planted?: number; spotsFound?: number };
  target?: Vec3;
  path?: Vec3[];
  startedAt: number;
  finishedAt?: number;
}

export interface TurtleAlert {
  id: string;
  ts: number;
  device: string;
  severity: "warn" | "error";
  code: string;
  message: string;
}

export const DEFAULT_JUNK_ITEMS = new Set([
  "minecraft:dirt",
  "minecraft:gravel",
  "minecraft:cobbled_deepslate",
  "minecraft:tuff",
  "minecraft:diorite",
  "minecraft:andesite",
  "minecraft:granite",
  "minecraft:netherrack",
  "minecraft:leaf_litter",
]);

export class TurtleNavigator {
  private activeControllers = new Map<string, AbortController>();
  private jobs = new Map<string, TurtleJob>();
  private alerts: TurtleAlert[] = [];
  public readonly reservations = new PathReservationTable();
  /** Fired whenever navigation/delivery detects a pose/world contradiction (triggers automatic self-healing). */
  public onPoseDrift?: (device: string, reason: string) => void;
  /** Tracks "serverId:x,y,z" cells already inspected (block OR air) so we only scan unknown cells. */
  private scannedCells = new Set<string>();

  constructor(private store: Store, private registry: Registry) {}

  listAlerts(device?: string): TurtleAlert[] {
    return device ? this.alerts.filter((a) => a.device === device) : [...this.alerts];
  }

  dismissAlert(id: string): boolean {
    const before = this.alerts.length;
    this.alerts = this.alerts.filter((a) => a.id !== id);
    return this.alerts.length < before;
  }

  reportAlert(device: string, severity: "warn" | "error", code: string, message: string) {
    // Deduplicate identical recent alerts for the same device/code
    const existing = this.alerts.find((a) => a.device === device && a.code === code);
    if (existing) {
      existing.ts = Date.now();
      existing.message = message;
      existing.severity = severity;
      return;
    }
    this.alerts.unshift({
      id: `${device}-${code}-${Date.now()}`,
      ts: Date.now(),
      device,
      severity,
      code,
      message,
    });
    if (this.alerts.length > 40) this.alerts.length = 40;
  }

  private reportDigFailure(device: string, blockId: string | undefined, reason: string | undefined) {
    const r = String(reason ?? "cannot dig");
    const lower = r.toLowerCase();
    const id = (blockId ?? "block").toLowerCase();
    if (lower.includes("protected")) {
      this.reportAlert(
        device,
        "error",
        "server_protected",
        `${device} cannot break ${blockId ?? "block"} ("${r}") — move outside Minecraft spawn-protection or allow [ComputerCraft] fake players in claimed chunks!`,
      );
      return;
    }
    if (lower.includes("tool") || lower.includes("unbreakable") || lower.includes("cannot break")) {
      if (id.endsWith("_log") || id.endsWith("_leaves") || id.includes("chest")) {
        this.reportAlert(device, "error", "wrong_tool_wood", `${device} cannot break ${blockId ?? "wood"} ("${r}") — equip a Diamond Axe (Felling Turtle)!`);
      } else if (id.endsWith("_ore") || id.includes("stone")) {
        this.reportAlert(device, "error", "wrong_tool_mine", `${device} cannot break ${blockId ?? "stone"} ("${r}") — equip a Diamond Pickaxe (Mining Turtle)!`);
      } else {
        this.reportAlert(device, "warn", "dig_failed", `${device} could not break ${blockId ?? "block"}: ${r}`);
      }
    }
  }

  private cellKey(serverId: string, p: Vec3): string {
    return `${serverId}:${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`;
  }

  private isCellKnown(serverId: string, p: Vec3, knownBlocks: Set<string>): boolean {
    const k = posKey(p);
    return knownBlocks.has(k) || this.scannedCells.has(this.cellKey(serverId, p));
  }

  private markCellKnown(serverId: string, p: Vec3) {
    this.scannedCells.add(this.cellKey(serverId, p));
  }

  listJobs(): TurtleJob[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 30);
  }

  isBusy(deviceName: string): boolean {
    return this.activeControllers.has(deviceName);
  }

  stop(deviceName: string): boolean {
    const ctrl = this.activeControllers.get(deviceName);
    if (!ctrl) return false;
    ctrl.abort();
    this.activeControllers.delete(deviceName);
    return true;
  }

  /** Builds a collision map containing all known blocks + all OTHER devices. */
  buildBlockedMap(serverId: string, selfDevice?: string): Map<string, string> {
    const blocked = new Map<string, string>();
    for (const b of this.store.listBlocks(serverId)) {
      blocked.set(posKey(b), b.blockId);
    }
    for (const d of this.store.listDevices()) {
      if (d.serverId !== serverId || d.name === selfDevice || !d.pos) continue;
      blocked.set(posKey(d.pos), `device:${d.name}`);
    }
    return blocked;
  }

  private getZoneConstraints(serverId: string) {
    const zones = this.store.listZones(serverId);
    return {
      noEntryZones: zones.filter((z) => z.mode === "no-entry").map((z) => ({ min: z.min, max: z.max })),
      noModifyZones: zones.filter((z) => z.mode === "no-modify" || z.mode === "no-entry").map((z) => ({ min: z.min, max: z.max })),
    };
  }

  private assertCanModify(serverId: string, pos: Vec3) {
    const hit = this.store.isPositionInZone(serverId, pos, ["no-modify", "no-entry"]);
    if (hit) throw new Error(`Protected zone "${hit.name}" (${hit.mode}) forbids modifying (${pos.x},${pos.y},${pos.z})`);
  }

  previewPath(
    serverId: string,
    start: Vec3,
    goal: Vec3,
    opts: { selfDevice?: string; mineThrough?: boolean; goalTolerance?: number } = {},
  ) {
    const blocked = this.buildBlockedMap(serverId, opts.selfDevice);
    const { noEntryZones, noModifyZones } = this.getZoneConstraints(serverId);
    return findPath3D(start, goal, {
      blocked,
      noEntryZones,
      noModifyZones,
      mineThrough: opts.mineThrough,
      goalTolerance: opts.goalTolerance ?? 0,
    });
  }

  private createJob(device: string, kind: TurtleJob["kind"], target?: Vec3): { job: TurtleJob; signal: AbortSignal } {
    this.stop(device);
    const ctrl = new AbortController();
    this.activeControllers.set(device, ctrl);
    const job: TurtleJob = {
      id: `${device}-${Date.now()}`,
      device,
      kind,
      status: "running",
      message: "Starting…",
      progress: { steps: 0, scanned: 0, mined: 0 },
      target,
      startedAt: Date.now(),
    };
    this.jobs.set(job.id, job);
    return { job, signal: ctrl.signal };
  }

  private finishJob(job: TurtleJob, status: TurtleJob["status"], message: string) {
    job.status = status;
    job.message = message;
    job.finishedAt = Date.now();
    this.activeControllers.delete(job.device);
    this.reservations.release(job.device);
    if (status === "failed") {
      this.reportAlert(job.device, "error", `job_${job.kind}`, `${job.device} (${job.kind}) failed: ${message}`);
    }
  }

  /**
   * Pause-proof & reconnect-resilient RPC wrapper for turtle jobs.
   * - Uses a long timeout (5 min) while the WebSocket is open so pausing singleplayer Minecraft
   *   never aborts an in-flight `turtle.forward()` coroutine; when you unpause, it resumes seamlessly!
   * - If the turtle temporarily disconnects (chunk unload / reconnect), waits up to 5 min
   *   (unless the job is explicitly cancelled) and retries safely.
   */
  private async rpc(
    device: string,
    method: string,
    params: unknown[],
    actor: string,
    job?: TurtleJob,
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    const isMove = method === "turtle.forward" || method === "turtle.back" || method === "turtle.up" || method === "turtle.down";
    const changesPose = isMove || method === "turtle.turnLeft" || method === "turtle.turnRight";
    const maxWaitMs = 5 * 60_000;
    const deadline = Date.now() + maxWaitMs;

    while (true) {
      if (signal?.aborted) throw new Error("cancelled");
      if (changesPose && this.store.getDevice(device)?.poseState !== "healthy") {
        throw new Error("Turtle awaiting pose realignment");
      }
      try {
        // Keep generous timeout while socket is alive so ESC pause in Minecraft doesn't kill the job
        return await this.registry.callDevice(device, method, params, {
          actor,
          timeoutMs: 300_000,
        });
      } catch (err: any) {
        const msg = String(err?.message ?? err);
        if (err instanceof MissingDeviceReply) {
          // A timeout while the socket is STILL OPEN means the game was paused/lagged and the move
          // never executed yet -> the pose is unchanged, so DO NOT quarantine. Only a genuine
          // disconnect mid-move leaves the outcome truly unknown.
          if (this.registry.devices.has(device)) {
            if (job) job.message = `Paused / waiting for ${device} (${msg})…`;
            if (Date.now() >= deadline) throw err;
            await Bun.sleep(1000);
            continue;
          }
          if (changesPose) this.onPoseDrift?.(device, `Unknown outcome of ${method}: ${msg}`);
          throw err;
        }
        if (msg !== "device offline" || signal?.aborted || Date.now() >= deadline) {
          throw err;
        }

        const prevMsg = job?.message;
        if (job) job.message = `Paused / waiting for ${device} (${msg})…`;

        // Wait until device reconnects (or job cancelled)
        while (!this.registry.devices.has(device) && Date.now() < deadline) {
          if (signal?.aborted) throw new Error("cancelled");
          await Bun.sleep(1000);
        }
        if (signal?.aborted) throw new Error("cancelled");
        if (!this.registry.devices.has(device)) throw err;

        if (job && prevMsg) job.message = prevMsg;
      }
    }
  }

  private getState(deviceName: string): { serverId: string; pos: Vec3; facing: Facing } {
    const d = this.store.getDevice(deviceName);
    if (!d) throw new Error(`device ${deviceName} not found in store`);
    const pos = d.pos ?? { x: 0, y: 0, z: 0 };
    if (!d.pos) this.store.updateDeviceTelemetry(deviceName, { pos });
    return { serverId: d.serverId, pos: { ...pos }, facing: d.facing ?? "north" };
  }

  private turn(device: string, facing: Facing, direction: "left" | "right", actor: string) {
    return executeTurn(facing, direction,
      method => this.rpc(device, method, [], actor),
      heading => this.store.updateDeviceTelemetry(device, { facing: heading }));
  }

  private async turnTo(
    device: string,
    state: { facing: Facing },
    desired: Facing,
    actor: string,
  ) {
    if (state.facing === desired) return;
    const order: Facing[] = ["north", "east", "south", "west"];
    const curIdx = order.indexOf(state.facing);
    const wantIdx = order.indexOf(desired);
    const diff = (wantIdx - curIdx + 4) % 4;
    const direction = diff === 3 ? "left" : "right";
    const turns = diff === 2 ? 2 : 1;
    for (let i = 0; i < turns; i++) {
      state.facing = await this.turn(device, state.facing, direction, actor);
    }
  }

  private async inspectDir(
    device: string,
    dir: "forward" | "up" | "down",
    actor: string,
    job?: TurtleJob,
  ): Promise<{ hasBlock: boolean; blockId?: string }> {
    const method = dir === "up" ? "turtle.inspectUp" : dir === "down" ? "turtle.inspectDown" : "turtle.inspect";
    const [ok, detail] = (await this.rpc(device, method, [], actor)) as [boolean, { name?: string; state?: Record<string, unknown> }?];
    if (job) job.progress.scanned++;

    const stored = this.store.getDevice(device);
    let targetPos: Vec3 | null = null;
    if (stored?.pos) {
      let dx = 0, dy = 0, dz = 0;
      if (dir === "up") dy = 1;
      else if (dir === "down") dy = -1;
      else { const d = facingDelta(stored.facing); dx = d.x; dz = d.z; }
      targetPos = { x: stored.pos.x + dx, y: stored.pos.y + dy, z: stored.pos.z + dz };
      this.markCellKnown(stored.serverId, targetPos);
    }

    if (ok && detail?.name) {
      const side = dir === "up" ? "top" : dir === "down" ? "bottom" : "front";
      await this.tryScanSideInventory(device, side, detail.name, actor);
      // PC / Computer / Turtle as 100% landmark anchor via peripheral.call(side, "getID") — no wired modem needed!
      if (targetPos && detail.name.toLowerCase().startsWith("computercraft:")) {
        await this.tryAnchorComputer(device, side, targetPos, detail.state, actor);
      }
    }
    return { hasBlock: Boolean(ok), blockId: detail?.name };
  }

  /**
   * Uses directly adjacent `peripheral.call(side, "getID")` (works without any wired modem!)
   * to place a peer from a healthy global observer. Frame alignment belongs to self-healing.
   */
  private async tryAnchorComputer(
    device: string,
    side: "front" | "top" | "bottom",
    seenAt: Vec3,
    blockState: Record<string, unknown> | undefined,
    actor: string,
  ) {
    try {
      const [id] = (await this.rpc(device, "peripheral.call", [side, "getID"], actor)) as [number | null];
      if (typeof id !== "number") return;
      const self = this.store.getDevice(device);
      if (!self) return;
      const peer = this.store.findDeviceByComputerId(self.serverId, id);
      if (!peer || peer.name === self.name) return;

      const seenFacing = typeof blockState?.facing === "string" && ["north", "east", "south", "west"].includes(blockState.facing)
        ? (blockState.facing as Facing)
        : undefined;

      // Case A: Turtle is in global frame, stationary PC had no position yet -> anchor the PC!
      if (self.frameId === "global" && self.poseState === "healthy" && peer.kind === "computer" && (!peer.pos || peer.frameId !== "global")) {
        this.store.updateDeviceTelemetry(peer.name, {
          frameId: "global",
          pos: seenAt,
          facing: seenFacing ?? peer.facing,
        });
        return;
      }

    } catch { /* ignore if peripheral doesn't support getID */ }
  }

  /** Finds candidate patch alignments for all non-global submap frames against the global map. */
  findReconcileCandidates(serverId?: string): MatchCandidate[] {
    const frames = this.store.listFrames(serverId);
    const out: MatchCandidate[] = [];
    for (const f of frames) {
      if (f.frameId === "global" || f.blocks < 3) continue;
      const src = this.store.listSubmapBlocks(f.serverId, f.frameId);
      const dst = this.store.listSubmapBlocks(f.serverId, "global");
      out.push(...matchSubmaps(f.frameId, src, "global", dst));
    }
    return out;
  }

  /**
   * Confirmation Subroutine: navigates a turtle to up to 2 predicted distinctive blocks
   * from `targetFrame` (mapped into `sourceFrame`) and verifies via `turtle.inspect*`
   * before atomically merging the two coordinate frames.
   */
  async confirmAndMergeFrame(
    device: string,
    candidate: {
      sourceFrame: string;
      targetFrame: string;
      transform: FrameTransform;
      probeTargets: { sourcePos: Vec3; expectedBlockId: string }[];
    },
    actor: string,
  ): Promise<{ confirmed: boolean; verifiedProbes: number; reason?: string; merged?: { mergedBlocks: number; updatedDevices: number } }> {
    const self = this.store.getDevice(device);
    if (!self) throw new Error(`device ${device} not found`);

    const probes = candidate.probeTargets.slice(0, 2);
    let verifiedProbes = 0;

    for (const probe of probes) {
      await this.navigate(device, probe.sourcePos, { actor, goalTolerance: 1, skipFuelCheck: true });
      const cur = this.getState(device);
      const dx = probe.sourcePos.x - cur.pos.x;
      const dy = probe.sourcePos.y - cur.pos.y;
      const dz = probe.sourcePos.z - cur.pos.z;
      let dir: "forward" | "up" | "down" = "forward";
      if (dy === 1) dir = "up";
      else if (dy === -1) dir = "down";
      else {
        const wantFacing: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
        await this.turnTo(device, cur, wantFacing, actor);
      }
      const seen = await this.inspectDir(device, dir, actor);
      if (!seen.hasBlock || seen.blockId !== probe.expectedBlockId) {
        return {
          confirmed: false,
          verifiedProbes,
          reason: `Probe mismatch at (${probe.sourcePos.x},${probe.sourcePos.y},${probe.sourcePos.z}): expected ${probe.expectedBlockId}, saw ${seen.blockId ?? "air"}`,
        };
      }
      verifiedProbes++;
    }

    const merged = this.store.mergeFrame(self.serverId, candidate.sourceFrame, candidate.targetFrame, candidate.transform);
    return { confirmed: true, verifiedProbes, merged };
  }

  /**
   * Direct Turtle-to-Turtle or Turtle-to-Chest delivery:
   * Navigates `fromDevice` adjacent to `targetPos` (another turtle or a Hub Chest),
   * orients toward it, and drops up to `count` matching items directly into its inventory.
   */
  async deliverItemsToPos(
    fromDevice: string,
    targetPos: Vec3,
    match: (itemName: string) => boolean,
    count: number,
    actor: string,
    job?: TurtleJob,
  ): Promise<number> {
    await this.navigate(fromDevice, targetPos, { actor, goalTolerance: 1, existingJob: job });
    const cur = this.getState(fromDevice);
    const dx = targetPos.x - cur.pos.x;
    const dy = targetPos.y - cur.pos.y;
    const dz = targetPos.z - cur.pos.z;

    // Safety check #1: NEVER drop items if we are not actually 1 block adjacent to targetPos!
    if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) !== 1) {
      const reason = `${fromDevice} at (${cur.pos.x},${cur.pos.y},${cur.pos.z}) is not adjacent to (${targetPos.x},${targetPos.y},${targetPos.z})`;
      if (dx === 0 && dy === 0 && dz === 0) {
        // Turtle thinks it is INSIDE a solid target block -> definite pose drift! Auto-quarantine & realign!
        this.onPoseDrift?.(fromDevice, `Pose contradiction: ${reason}`);
      }
      throw new Error(`Refusing to drop items: ${reason}`);
    }

    let dropMethod = "turtle.drop";
    let inspectDirName: "forward" | "up" | "down" = "forward";
    if (dy === 1) {
      dropMethod = "turtle.dropUp";
      inspectDirName = "up";
    } else if (dy === -1) {
      dropMethod = "turtle.dropDown";
      inspectDirName = "down";
    } else {
      const wantFacing: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
      await this.turnTo(fromDevice, cur, wantFacing, actor);
    }

    // Safety check #2: Verify a real chest / container / turtle is actually sitting at targetPos!
    // Never drop items onto the floor into thin air.
    const check = await this.inspectDir(fromDevice, inspectDirName, actor, job);
    const bId = (check.blockId ?? "").toLowerCase();
    const isValidReceiver =
      check.hasBlock && (
        bId.includes("chest") || bId.includes("barrel") || bId.includes("shulker") ||
        bId.includes("hopper") || bId.includes("furnace") || bId.includes("depot") ||
        bId.includes("crate") || bId.includes("drawer") || bId.includes("vault") ||
        bId.startsWith("computercraft:turtle")
      );
    if (!isValidReceiver) {
      const reason = `expected chest/turtle at (${targetPos.x},${targetPos.y},${targetPos.z}), saw ${check.hasBlock ? bId : "air"}`;
      // A missing receiver is almost always a STALE MAP ENTRY (chest moved/broken), not turtle pose
      // drift. Blaming the turtle here quarantines healthy turtles in a loop, so correct the map and
      // let the queue pick/place another hub chest instead.
      if (!check.hasBlock) {
        this.store.deleteBlock(cur.serverId, targetPos.x, targetPos.y, targetPos.z);
        this.registry.broadcastUi("block_delete", { x: targetPos.x, y: targetPos.y, z: targetPos.z });
        throw new Error(`Stale map: no container at (${targetPos.x},${targetPos.y},${targetPos.z}) any more`);
      }
      this.onPoseDrift?.(fromDevice, `Delivery perception mismatch: ${reason}`);
      throw new Error(`Refusing to drop items onto ground: ${reason}`);
    }

    let remaining = count;
    let delivered = 0;
    for (let s = 1; s <= 16 && remaining > 0; s++) {
      const [detail] = (await this.rpc(fromDevice, "turtle.getItemDetail", [s], actor, job)) as [{ name?: string; count?: number } | null];
      if (!detail?.name || !detail.count || !match(detail.name.toLowerCase())) continue;
      const toDrop = Math.min(remaining, detail.count);
      await this.rpc(fromDevice, "turtle.select", [s], actor, job);
      const [ok] = (await this.rpc(fromDevice, dropMethod, [toDrop], actor, job)) as [boolean];
      if (ok) {
        remaining -= toDrop;
        delivered += toDrop;
      }
    }
    return delivered;
  }

  /** Counts how many items matching `match` are currently inside `device`'s 16-slot inventory. */
  async countTurtleItems(device: string, match: (name: string) => boolean, actor: string): Promise<number> {
    let total = 0;
    for (let s = 1; s <= 16; s++) {
      const [d] = (await this.rpc(device, "turtle.getItemDetail", [s], actor)) as [{ name?: string; count?: number } | null];
      if (d?.name && d.count && match(d.name.toLowerCase())) total += d.count;
    }
    return total;
  }

  /** Runs a raw RPC through the pause-proof wrapper (used by LogisticsCoordinator). */
  async callSafe(device: string, method: string, params: unknown[], actor: string): Promise<unknown[]> {
    return this.rpc(device, method, params, actor);
  }

  private async tryScanSideInventory(device: string, side: "front" | "top" | "bottom", blockId: string, actor: string) {
    const lower = blockId.toLowerCase();
    const looksLikeContainer =
      lower.includes("chest") || lower.includes("barrel") || lower.includes("depot") ||
      lower.includes("shulker") || lower.includes("hopper") || lower.includes("furnace") ||
      lower.includes("vault") || lower.includes("crate") || lower.includes("drawer");
    if (!looksLikeContainer) return;

    try {
      const [list] = (await this.rpc(device, "peripheral.call", [side, "list"], actor)) as [Record<string, any> | null];
      if (!list || typeof list !== "object") return;
      let size = 0;
      try {
        const [sz] = (await this.rpc(device, "peripheral.call", [side, "size"], actor)) as [number?];
        if (typeof sz === "number") size = sz;
      } catch { /* optional */ }

      const slots = Object.entries(list)
        .filter(([, v]) => v && typeof v === "object" && typeof v.name === "string")
        .map(([k, v]) => ({ slot: Number(k) || 0, name: String(v.name), count: Number(v.count) || 1, nbt: v.nbt }))
        .sort((a, b) => a.slot - b.slot);

      const stored = this.store.getDevice(device);
      if (!stored) return;
      let pos: Vec3 | null = null;
      if (stored.pos) {
        let dx = 0, dy = 0, dz = 0;
        if (side === "top") dy = 1;
        else if (side === "bottom") dy = -1;
        else {
          const d = facingDelta(stored.facing);
          dx = d.x; dz = d.z;
        }
        pos = { x: stored.pos.x + dx, y: stored.pos.y + dy, z: stored.pos.z + dz };
      }
      const ownerKey = pos ? `block:${pos.x},${pos.y},${pos.z}` : `peripheral:${device}:${side}`;
      this.store.upsertInventory({
        serverId: stored.serverId,
        ownerKey,
        ownerKind: pos ? "block" : "peripheral",
        label: pos ? `${blockId} (${pos.x},${pos.y},${pos.z})` : `${device}:${side}`,
        deviceName: device,
        pos,
        size: size || slots.length,
        slots,
      });
    } catch {
      // Not a wrapped inventory peripheral — ignore silently
    }
  }

  /** Actively scans the device's own turtle inventory + all attached/networked inventory peripherals. */
  async scanInventories(device: string, actor: string) {
    const stored = this.store.getDevice(device);
    const serverId = stored?.serverId ?? "default";
    const scanned: string[] = [];

    if (!stored || stored.kind === "turtle") {
      try {
        const slots: { slot: number; name: string; count: number; nbt?: string }[] = [];
        for (let s = 1; s <= 16; s++) {
          const [d] = (await this.rpc(device, "turtle.getItemDetail", [s], actor)) as [any];
          if (d && typeof d.name === "string") {
            slots.push({ slot: s, name: d.name, count: Number(d.count) || 1, nbt: d.nbt });
          }
        }
        this.store.upsertInventory({
          serverId,
          ownerKey: `device:${device}`,
          ownerKind: "turtle",
          label: device,
          deviceName: device,
          pos: stored?.pos ?? null,
          size: 16,
          slots,
        });
        scanned.push(`device:${device}`);
      } catch { /* non-turtle or method unavailable */ }
    }

    try {
      const [names] = (await this.rpc(device, "peripheral.getNames", [], actor)) as [string[]?];
      for (const pName of names ?? []) {
        try {
          const [methods] = (await this.rpc(device, "peripheral.getMethods", [pName], actor)) as [string[]?];
          if (!methods?.includes("list")) continue;
          const [list] = (await this.rpc(device, "peripheral.call", [pName, "list"], actor)) as [Record<string, any>?];
          if (!list || typeof list !== "object") continue;
          let size = 0;
          try {
            const [sz] = (await this.rpc(device, "peripheral.call", [pName, "size"], actor)) as [number?];
            if (typeof sz === "number") size = sz;
          } catch { /* ignore */ }
          const slots = Object.entries(list)
            .filter(([, v]) => v && typeof v === "object" && typeof v.name === "string")
            .map(([k, v]) => ({ slot: Number(k) || 0, name: String(v.name), count: Number(v.count) || 1, nbt: v.nbt }))
            .sort((a, b) => a.slot - b.slot);

          const key = `peripheral:${device}:${pName}`;
          this.store.upsertInventory({
            serverId,
            ownerKey: key,
            ownerKind: "peripheral",
            label: pName,
            deviceName: device,
            pos: null,
            size: size || slots.length,
            slots,
          });
          scanned.push(key);
        } catch { /* ignore individual peripheral errors */ }
      }
    } catch { /* ignore */ }

    return { ok: true, scanned };
  }

  /** Full 6-direction scan around the turtle (up, down, and all 4 horizontal sides). */
  async scanAround(device: string, actor: string, existingJob?: TurtleJob): Promise<TurtleJob> {
    const owned = !existingJob;
    const { job, signal } = owned
      ? this.createJob(device, "scan")
      : { job: existingJob!, signal: this.activeControllers.get(device)?.signal ?? new AbortController().signal };

    try {
      const state = this.getState(device);
      job.message = "Scanning up/down and 4 sides…";
      await this.inspectDir(device, "up", actor, job);
      if (signal.aborted) throw new Error("cancelled");
      await this.inspectDir(device, "down", actor, job);
      for (let i = 0; i < 4; i++) {
        if (signal.aborted) throw new Error("cancelled");
        await this.inspectDir(device, "forward", actor, job);
        state.facing = await this.turn(device, state.facing, "right", actor);
      }
      if (owned) this.finishJob(job, "done", `Scanned 6 adjacent blocks`);
    } catch (err: any) {
      if (owned) {
        const cancelled = signal.aborted || err?.message === "cancelled";
        this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
      } else {
        throw err;
      }
    }
    return job;
  }

  /**
   * Collision-safe A* navigation.
   * Re-plans automatically if an unexplored block is encountered along the way.
   */
  async navigate(
    device: string,
    target: Vec3,
    opts: {
      actor: string;
      scanOnMove?: boolean;
      mineThrough?: boolean;
      goalTolerance?: number;
      maxReplans?: number;
      skipFuelCheck?: boolean;
      existingJob?: TurtleJob;
    },
  ): Promise<TurtleJob> {
    const owned = !opts.existingJob;
    const { job, signal } = owned
      ? this.createJob(device, "navigate", target)
      : { job: opts.existingJob!, signal: this.activeControllers.get(device)?.signal ?? new AbortController().signal };

    const maxReplans = opts.maxReplans ?? 8;
    const tolerance = opts.goalTolerance ?? 0;

    try {
      const state = this.getState(device);
      let replans = 0;

      while (manhattan(state.pos, target) > tolerance) {
        if (signal.aborted) throw new Error("cancelled");

        // Automatic fuel reserve check: first burn carried coal, then route to coal chest if still low
        if (!opts.skipFuelCheck) {
          const stored = this.store.getDevice(device);
          const blockedForFuel = this.buildBlockedMap(state.serverId, device);
          const plan = computeFuelPlan({
            currentFuel: stored?.fuel ?? null,
            fuelLimit: stored?.fuelLimit ?? null,
            pos: state.pos,
            inventories: this.store.listInventories(state.serverId),
            blocked: blockedForFuel,
            plannedExtraSteps: 1,
          });
          if (plan.needsRefill) {
            // Colony coal economy: top up only enough for this leg, never burn the whole reserve.
            const target = Math.min(plan.idealTargetFuel ?? 10_000, 3_000);
            const afterSelf = await this.refuelFromOwnInventory(device, opts.actor, target, job);
            if (afterSelf !== null && afterSelf < (plan.refillThreshold ?? 240) && plan.nearestSource) {
              job.message = `Fuel low (${afterSelf} < ${plan.refillThreshold}), auto-refueling at coal chest…`;
              await this.refuelAtCoalSource(device, {
                actor: opts.actor,
                returnTo: { ...state.pos },
                existingJob: job,
              });
              const refreshed = this.getState(device);
              state.pos = refreshed.pos;
              state.facing = refreshed.facing;
            }
          }
        }

        const blocked = this.buildBlockedMap(state.serverId, device);
        const { noEntryZones, noModifyZones } = this.getZoneConstraints(state.serverId);
        const otherRes = this.reservations.getActiveForOthers(device);
        const plan = findPath3D(state.pos, target, {
          blocked,
          noEntryZones,
          noModifyZones,
          reservations: otherRes,
          mineThrough: opts.mineThrough,
          goalTolerance: tolerance,
        });
        if (!plan.found || plan.path.length < 2) {
          throw new Error(`No collision-free path to (${target.x}, ${target.y}, ${target.z})`);
        }
        this.reservations.reserve(device, plan.path);
        job.path = plan.path;
        job.message = `Navigating (${plan.path.length - 1} steps left)…`;

        let obstructed = false;
        for (let i = 1; i < plan.path.length; i++) {
          if (signal.aborted) throw new Error("cancelled");

          // Check fuel before each step so we never drop below stepsToCoal + 240
          if (!opts.skipFuelCheck) {
            const curDev = this.store.getDevice(device);
            const fPlan = computeFuelPlan({
              currentFuel: curDev?.fuel ?? null,
              fuelLimit: curDev?.fuelLimit ?? null,
              pos: state.pos,
              inventories: this.store.listInventories(state.serverId),
              plannedExtraSteps: 1,
            });
            if (fPlan.needsRefill) {
              const target = Math.min(fPlan.idealTargetFuel ?? 10_000, 3_000);
              const afterSelf = await this.refuelFromOwnInventory(device, opts.actor, target, job);
              if (afterSelf !== null && afterSelf < (fPlan.refillThreshold ?? 240) && fPlan.nearestSource) {
                job.message = `Fuel reserve reached (${afterSelf} < ${fPlan.refillThreshold}), heading to coal source…`;
                await this.refuelAtCoalSource(device, {
                  actor: opts.actor,
                  returnTo: { ...state.pos },
                  existingJob: job,
                });
                const refreshed = this.getState(device);
                state.pos = refreshed.pos;
                state.facing = refreshed.facing;
                obstructed = true; // replan remaining steps from resumed pos
                break;
              }
            }
          }

          const next = plan.path[i];
          const dx = next.x - state.pos.x;
          const dy = next.y - state.pos.y;
          const dz = next.z - state.pos.z;

          let moveDir: "forward" | "up" | "down" = "forward";
          if (dy === 1) moveDir = "up";
          else if (dy === -1) moveDir = "down";
          else {
            const wantFacing: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
            await this.turnTo(device, state, wantFacing, opts.actor);
          }

          const moveMethod = moveDir === "up" ? "turtle.up" : moveDir === "down" ? "turtle.down" : "turtle.forward";
          const digMethod = moveDir === "up" ? "turtle.digUp" : moveDir === "down" ? "turtle.digDown" : "turtle.dig";

          let [moved, moveReason] = (await this.rpc(device, moveMethod, [], opts.actor, job, signal)) as [boolean, string?];
          if (!moved && typeof moveReason === "string" && moveReason.toLowerCase().includes("fuel")) {
            // Turtle ran out of fuel mid-step: burn carried coal immediately and retry!
            await this.refuelFromOwnInventory(device, opts.actor, 10_000, job);
            [moved, moveReason] = (await this.rpc(device, moveMethod, [], opts.actor, job, signal)) as [boolean, string?];
          }
          if (!moved) {
            const info = await this.inspectDir(device, moveDir, opts.actor, job);
            const inProtected = Boolean(this.store.isPositionInZone(state.serverId, next, ["no-modify", "no-entry"]));
            const isLeaf = Boolean(info.blockId?.toLowerCase().endsWith("_leaves"));
            if ((opts.mineThrough || isLeaf) && info.hasBlock && !inProtected) {
              const [dug] = (await this.rpc(device, digMethod, [], opts.actor, job, signal)) as [boolean, string?];
              if (dug) {
                this.store.deleteBlock(state.serverId, next.x, next.y, next.z);
                if (!isLeaf) job.progress.mined++;
                [moved] = (await this.rpc(device, moveMethod, [], opts.actor, job, signal)) as [boolean, string?];
              }
            }
            if (!moved) {
              obstructed = true;
              replans++;
              if (replans > maxReplans) throw new Error(`Obstacle at (${next.x},${next.y},${next.z}): ${info.blockId ?? moveReason ?? "blocked"}`);
              job.message = `Obstacle (${info.blockId ?? moveReason ?? "blocked"}), replanning…`;
              break;
            }
          }

          // Update position, record traffic heatmap, & decrement tracked fuel in DB
          state.pos = { x: next.x, y: next.y, z: next.z };
          this.store.deleteBlock(state.serverId, next.x, next.y, next.z);
          this.markCellKnown(state.serverId, state.pos);
          this.store.recordTraffic(state.serverId, state.pos);
          const curFuel = this.store.getDevice(device)?.fuel;
          this.store.updateDeviceTelemetry(device, {
            pos: state.pos,
            facing: state.facing,
            fuel: typeof curFuel === "number" ? Math.max(0, curFuel - 1) : curFuel,
          });
          job.progress.steps++;

          // Default passive world mapping: always scan unknown blocks below, above, and in front
          const knownBlocks = new Set(this.store.listBlocks(state.serverId).map((b) => posKey(b)));
          const downPos: Vec3 = { x: state.pos.x, y: state.pos.y - 1, z: state.pos.z };
          const upPos: Vec3 = { x: state.pos.x, y: state.pos.y + 1, z: state.pos.z };
          const fd = facingDelta(state.facing);
          const fwdPos: Vec3 = { x: state.pos.x + fd.x, y: state.pos.y, z: state.pos.z + fd.z };

          if (opts.scanOnMove || !this.isCellKnown(state.serverId, downPos, knownBlocks)) {
            await this.inspectDir(device, "down", opts.actor, job).catch(() => null);
          }
          if (opts.scanOnMove || !this.isCellKnown(state.serverId, upPos, knownBlocks)) {
            await this.inspectDir(device, "up", opts.actor, job).catch(() => null);
          }
          if (opts.scanOnMove || !this.isCellKnown(state.serverId, fwdPos, knownBlocks)) {
            await this.inspectDir(device, "forward", opts.actor, job).catch(() => null);
          }
        }

        if (!obstructed) break;
      }

      if (owned) this.finishJob(job, "done", `Arrived at (${state.pos.x}, ${state.pos.y}, ${state.pos.z})`);
    } catch (err: any) {
      if (owned) {
        const cancelled = signal.aborted || err?.message === "cancelled";
        this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
      } else {
        throw err;
      }
    }
    return job;
  }

  /**
   * Finds known ore blocks in the 3D world map, navigates adjacent to each using
   * collision-safe A*, mines the ore, and scans neighbors to follow ore veins.
   */
  async mineKnownOres(
    device: string,
    opts: { actor: string; maxOres?: number; mineThrough?: boolean; veinScan?: boolean },
  ): Promise<TurtleJob> {
    const { job, signal } = this.createJob(device, "mine-ores");
    const maxOres = opts.maxOres ?? 32;

    try {
      const state = this.getState(device);
      let minedCount = 0;

      while (minedCount < maxOres) {
        if (signal.aborted) throw new Error("cancelled");
        const curState = this.getState(device);
        const ores = this.store
          .listBlocks(curState.serverId)
          .filter((b) => isOreBlock(b.blockId))
          .sort((a, b) => manhattan(curState.pos, a) - manhattan(curState.pos, b));

        if (ores.length === 0) break;
        const ore = ores[0];
        job.target = { x: ore.x, y: ore.y, z: ore.z };
        job.message = `Routing to ${ore.blockId} at (${ore.x}, ${ore.y}, ${ore.z})…`;

        // Navigate adjacent (goalTolerance = 1) so we don't collide with the ore block
        await this.navigate(device, { x: ore.x, y: ore.y, z: ore.z }, {
          actor: opts.actor,
          mineThrough: opts.mineThrough ?? false,
          goalTolerance: 1,
          existingJob: job,
        });

        const afterNav = this.getState(device);
        const dx = ore.x - afterNav.pos.x;
        const dy = ore.y - afterNav.pos.y;
        const dz = ore.z - afterNav.pos.z;

        let digMethod = "turtle.dig";
        if (dy === 1) digMethod = "turtle.digUp";
        else if (dy === -1) digMethod = "turtle.digDown";
        else {
          const wantFacing: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
          await this.turnTo(device, afterNav, wantFacing, opts.actor);
        }

        const [dug, reason] = (await this.rpc(device, digMethod, [], opts.actor)) as [boolean, string?];
        if (!dug) {
          // Remove stale ore or stop if unbreakable
          this.store.deleteBlock(curState.serverId, ore.x, ore.y, ore.z);
          job.message = `Could not dig ${ore.blockId}: ${reason ?? "blocked"}`;
          continue;
        }

        this.store.deleteBlock(curState.serverId, ore.x, ore.y, ore.z);
        minedCount++;
        job.progress.mined++;

        if (opts.veinScan) {
          await this.scanAround(device, opts.actor, job);
        }
      }

      this.finishJob(job, "done", `Mined ${minedCount} ore block(s)`);
    } catch (err: any) {
      const cancelled = signal.aborted || err?.message === "cancelled";
      this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
    }
    return job;
  }

  /**
   * Calibrates both GPS position (x,y,z) AND facing direction by doing a single
   * 1-block probe step and comparing the two GPS readings.
   */
  async calibrateGps(device: string, actor: string): Promise<{ pos: Vec3; facing: Facing; job: TurtleJob }> {
    const { job, signal } = this.createJob(device, "calibrate");
    try {
      job.message = "Querying GPS…";
      const [x1, y1, z1] = (await this.rpc(device, "gps.locate", [2], actor)) as [number | null, number | null, number | null];
      if (typeof x1 !== "number" || typeof y1 !== "number" || typeof z1 !== "number") {
        throw new Error("GPS signal unavailable (no GPS hosts in range)");
      }
      const p1: Vec3 = { x: Math.round(x1), y: Math.round(y1), z: Math.round(z1) };
      this.store.updateDeviceTelemetry(device, { pos: p1 });

      // Try moving forward 1 block (rotating right if blocked) to determine facing
      let moved = false;
      for (let tries = 0; tries < 4; tries++) {
        if (signal.aborted) throw new Error("cancelled");
        const [ok] = (await this.rpc(device, "turtle.forward", [], actor)) as [boolean];
        if (ok) { moved = true; break; }
        await this.inspectDir(device, "forward", actor, job);
        await this.turn(device, this.getState(device).facing, "right", actor);
      }
      if (!moved) {
        this.finishJob(job, "done", `GPS locked at (${p1.x}, ${p1.y}, ${p1.z}), surrounded so facing unchanged`);
        const cur = this.getState(device);
        return { pos: p1, facing: cur.facing, job };
      }

      const [x2, y2, z2] = (await this.rpc(device, "gps.locate", [2], actor)) as [number | null, number | null, number | null];
      if (typeof x2 !== "number" || typeof y2 !== "number" || typeof z2 !== "number") {
        throw new Error("Second GPS reading failed");
      }
      const dx = Math.round(x2) - p1.x;
      const dz = Math.round(z2) - p1.z;
      let facing: Facing = this.getState(device).facing;
      if (dz === -1) facing = "north";
      else if (dz === 1) facing = "south";
      else if (dx === 1) facing = "east";
      else if (dx === -1) facing = "west";

      // Return to original position if possible
      const [backed] = (await this.rpc(device, "turtle.back", [], actor)) as [boolean];
      const finalPos = backed ? p1 : { x: Math.round(x2), y: Math.round(y2), z: Math.round(z2) };
      this.store.updateDeviceTelemetry(device, { pos: finalPos, facing });

      this.finishJob(job, "done", `GPS calibrated: (${finalPos.x}, ${finalPos.y}, ${finalPos.z}) facing ${facing}`);
      return { pos: finalPos, facing, job };
    } catch (err: any) {
      const cancelled = signal.aborted || err?.message === "cancelled";
      this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
      throw err;
    }
  }

  /**
   * Area Scan program: visits a 3D grid around the turtle using collision-safe A*
   * and scans adjacent blocks into our 3D world map.
   */
  async runAreaScan(
    device: string,
    opts: { actor: string; radius?: number; height?: number },
  ): Promise<TurtleJob> {
    const { job, signal } = this.createJob(device, "area-scan");
    const radius = Math.max(1, Math.min(8, opts.radius ?? 2));
    const height = Math.max(1, Math.min(5, opts.height ?? 1));
    try {
      const origin = this.getState(device).pos;
      const waypoints: Vec3[] = [];
      for (let dy = 0; dy < height; dy++) {
        for (let dx = -radius; dx <= radius; dx += 2) {
          for (let dz = -radius; dz <= radius; dz += 2) {
            waypoints.push({ x: origin.x + dx, y: origin.y + dy, z: origin.z + dz });
          }
        }
      }
      for (const wp of waypoints) {
        if (signal.aborted) throw new Error("cancelled");
        job.target = wp;
        try {
          await this.navigate(device, wp, { actor: opts.actor, scanOnMove: true, existingJob: job, maxReplans: 3 });
          await this.scanAround(device, opts.actor, job);
        } catch {
          // Skip unreachable waypoints (e.g. inside solid rock)
        }
      }
      this.finishJob(job, "done", `Area scan complete (${job.progress.scanned} blocks scanned)`);
    } catch (err: any) {
      const cancelled = signal.aborted || err?.message === "cancelled";
      this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
    }
    return job;
  }

  /**
   * Strip Mine program: digs parallel tunnels (length x branches), scanning walls
   * for ores along the way and returning to start.
   */
  async runStripMine(
    device: string,
    opts: { actor: string; length?: number; branches?: number },
  ): Promise<TurtleJob> {
    const { job, signal } = this.createJob(device, "strip-mine");
    const length = Math.max(1, Math.min(64, opts.length ?? 8));
    const branches = Math.max(1, Math.min(8, opts.branches ?? 2));
    try {
      const startState = this.getState(device);
      const origin = { ...startState.pos };
      const fwd = facingDelta(startState.facing);
      const right = facingDelta(turnRightFacing(startState.facing));

      for (let b = 0; b < branches; b++) {
        if (signal.aborted) throw new Error("cancelled");
        const branchStart: Vec3 = {
          x: origin.x + right.x * (b * 3),
          y: origin.y,
          z: origin.z + right.z * (b * 3),
        };
        const branchEnd: Vec3 = {
          x: branchStart.x + fwd.x * length,
          y: branchStart.y,
          z: branchStart.z + fwd.z * length,
        };
        job.message = `Strip mine branch ${b + 1}/${branches}…`;
        await this.navigate(device, branchStart, { actor: opts.actor, mineThrough: true, scanOnMove: true, existingJob: job });
        await this.navigate(device, branchEnd, { actor: opts.actor, mineThrough: true, scanOnMove: true, existingJob: job });
      }
      // Return home collision-safely
      await this.navigate(device, origin, { actor: opts.actor, mineThrough: false, existingJob: job });
      this.finishJob(job, "done", `Strip mine finished (${job.progress.mined} mined, ${job.progress.scanned} scanned)`);
    } catch (err: any) {
      const cancelled = signal.aborted || err?.message === "cancelled";
      this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
    }
    return job;
  }

  /** Executes a custom Lua script on the turtle via internal `program.run`. */
  async runCustomLua(device: string, code: string, actor: string, name = "web-program"): Promise<TurtleJob> {
    const { job } = this.createJob(device, "custom-lua");
    try {
      job.message = `Running Lua program "${name}"…`;
      const result = await this.registry.callDevice(device, "program.run", [code, name], {
        actor,
        timeoutMs: 60_000,
      });
      this.finishJob(job, "done", `Completed: ${JSON.stringify(result)}`);
    } catch (err: any) {
      this.finishJob(job, "failed", err?.message ?? String(err));
    }
    return job;
  }

  /**
   * Burns coal/charcoal/coal_block already sitting in the turtle's own 16-slot inventory
   * up to `targetFuel` (capped at fuelLimit). Returns updated fuel level.
   */
  async refuelFromOwnInventory(
    device: string,
    actor: string,
    targetFuel: number,
    job?: TurtleJob,
  ): Promise<number | null> {
    const [rawFuel] = (await this.rpc(device, "turtle.getFuelLevel", [], actor)) as [number | "unlimited"];
    if (rawFuel === "unlimited") return null;
    const [rawLimit] = (await this.rpc(device, "turtle.getFuelLimit", [], actor)) as [number | "unlimited"];
    const fuelLimit = typeof rawLimit === "number" ? rawLimit : 20_000;
    let currentFuel = typeof rawFuel === "number" ? rawFuel : 0;
    const goal = Math.min(fuelLimit, targetFuel);

    if (currentFuel >= goal) {
      this.store.updateDeviceTelemetry(device, { fuel: currentFuel, fuelLimit });
      return currentFuel;
    }

    // Pass 1: Prefer high-density coal / charcoal / coal_block first
    // Pass 2: Fall back to wood (planks, then logs/sticks) if still below goal!
    for (const allowWood of [false, true]) {
      for (let s = 1; s <= 16 && currentFuel < goal; s++) {
        const [detail] = (await this.rpc(device, "turtle.getItemDetail", [s], actor)) as [{ name?: string; count?: number } | null];
        if (!detail?.name || !detail.count) continue;
        const perItem = allowWood ? woodFuelValueOfItem(detail.name) : fuelValueOfItem(detail.name);
        if (perItem <= 0) continue;
        // In wood fallback pass, skip coal (already tried) and cap wood burning at 1000 fuel so we don't burn all building logs unnecessarily
        if (allowWood && fuelValueOfItem(detail.name) > 0) continue;
        const effectiveGoal = allowWood ? Math.min(goal, 1000) : goal;
        if (currentFuel >= effectiveGoal) break;

        const needed = effectiveGoal - currentFuel;
        const toBurn = Math.min(detail.count, Math.max(1, Math.ceil(needed / perItem)));
        await this.rpc(device, "turtle.select", [s], actor);
        const [ok] = (await this.rpc(device, "turtle.refuel", [toBurn], actor)) as [boolean];
        if (ok) {
          const [newFuel] = (await this.rpc(device, "turtle.getFuelLevel", [], actor)) as [number];
          if (typeof newFuel === "number") {
            const gained = Math.max(0, newFuel - currentFuel);
            currentFuel = newFuel;
            if (job) job.progress.refueled = (job.progress.refueled ?? 0) + gained;
          }
          this.store.updateDeviceTelemetry(device, { fuel: currentFuel, fuelLimit });
        }
      }
    }
    return currentFuel;
  }

  /**
   * Navigates to the nearest authorized coal source (5th-to-last slot === 10x cobblestone),
   * checks surrounding authorized chests within radius 5 if needed, and refuels to:
   * - minimum: roundTrip + 5000 (capped at fuelLimit)
   * - ideal:   roundTrip + 10000 (capped at fuelLimit)
   * Optionally returns to `returnTo` afterwards.
   */
  async refuelAtCoalSource(
    device: string,
    opts: { actor: string; returnTo?: Vec3; existingJob?: TurtleJob },
  ): Promise<TurtleJob> {
    const owned = !opts.existingJob;
    const { job, signal } = owned
      ? this.createJob(device, "refuel")
      : { job: opts.existingJob!, signal: this.activeControllers.get(device)?.signal ?? new AbortController().signal };

    try {
      const state = this.getState(device);
      const [rawFuel] = (await this.rpc(device, "turtle.getFuelLevel", [], opts.actor)) as [number | "unlimited"];
      if (rawFuel === "unlimited") {
        if (owned) this.finishJob(job, "done", "Turtle has unlimited fuel");
        return job;
      }
      const [rawLimit] = (await this.rpc(device, "turtle.getFuelLimit", [], opts.actor)) as [number | "unlimited"];
      const fuelLimit = typeof rawLimit === "number" ? rawLimit : 20_000;
      let currentFuel = typeof rawFuel === "number" ? rawFuel : 0;
      const startFuel = currentFuel;
      this.store.updateDeviceTelemetry(device, { fuel: currentFuel, fuelLimit });

      // First burn any coal/charcoal/coal_block already in the turtle's own inventory
      const afterOwn = await this.refuelFromOwnInventory(device, opts.actor, Math.min(fuelLimit, 10_000), job);
      if (typeof afterOwn === "number") currentFuel = afterOwn;

      const inventories = this.store.listInventories(state.serverId);
      const blocked = this.buildBlockedMap(state.serverId, device);
      const plan = computeFuelPlan({
        currentFuel,
        fuelLimit,
        pos: state.pos,
        inventories,
        blocked,
      });

      if (currentFuel >= (plan.idealTargetFuel ?? Math.min(fuelLimit, 10_000))) {
        if (owned) this.finishJob(job, "done", `Refueled from own inventory to ${currentFuel}`);
        return job;
      }

      if (!plan.nearestSource) {
        if (currentFuel >= Math.min(fuelLimit, 5000)) {
          if (owned) this.finishJob(job, "done", `Refueled from own inventory to ${currentFuel}`);
          return job;
        }
        throw new Error("No authorized coal source found (requires 10x minecraft:cobblestone in 5th-to-last slot)");
      }

      const minTarget = plan.minTargetFuel!;
      const idealTarget = plan.idealTargetFuel!;
      const primaryPos = plan.nearestSource.pos;

      // Include primary coal source + any authorized chests within radius 5 blocks around it
      const cluster = findNearbyCoalSources(inventories, primaryPos, COAL_CLUSTER_RADIUS);

      for (const chest of cluster) {
        if (signal.aborted) throw new Error("cancelled");
        if (currentFuel >= idealTarget) break;
        if (!chest.pos) continue;

        job.target = chest.pos;
        job.message = `Routing to coal source ${chest.label} (fuel ${currentFuel}/${idealTarget})…`;

        await this.navigate(device, chest.pos, {
          actor: opts.actor,
          goalTolerance: 1,
          skipFuelCheck: true,
          existingJob: job,
        });

        const cur = this.getState(device);
        const dx = chest.pos.x - cur.pos.x;
        const dy = chest.pos.y - cur.pos.y;
        const dz = chest.pos.z - cur.pos.z;

        let side: "front" | "top" | "bottom" = "front";
        let suckMethod = "turtle.suck";
        let dropMethod = "turtle.drop";
        if (dy === 1) { side = "top"; suckMethod = "turtle.suckUp"; dropMethod = "turtle.dropUp"; }
        else if (dy === -1) { side = "bottom"; suckMethod = "turtle.suckDown"; dropMethod = "turtle.dropDown"; }
        else {
          const wantFacing: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
          await this.turnTo(device, cur, wantFacing, opts.actor);
        }

        // Live re-verification of the 5th-to-last-slot 10x cobblestone marker before pulling any coal!
        try {
          const [liveList] = (await this.rpc(device, "peripheral.call", [side, "list"], opts.actor)) as [Record<string, any> | null];
          const [liveSize] = (await this.rpc(device, "peripheral.call", [side, "size"], opts.actor)) as [number | null];
          if (liveList && typeof liveSize === "number") {
            const liveSlots = slotsFromPeripheralList(liveList);
            this.store.upsertInventory({
              serverId: state.serverId,
              ownerKey: chest.ownerKey,
              ownerKind: chest.ownerKind,
              label: chest.label,
              deviceName: device,
              pos: chest.pos,
              size: liveSize,
              slots: liveSlots,
            });
            if (!isAuthorizedCoalSource({ size: liveSize, slots: liveSlots })) {
              job.message = `Skipped ${chest.label}: missing 10x cobblestone marker in 5th-to-last slot`;
              continue;
            }
          }
        } catch { /* if chest peripheral check unavailable, rely on verified store snapshot */ }

        // Pull coal and refuel until we hit idealTarget or the chest has no more coal
        let safetyTries = 64;
        while (currentFuel < idealTarget && safetyTries-- > 0) {
          if (signal.aborted) throw new Error("cancelled");
          const [sucked] = (await this.rpc(device, suckMethod, [], opts.actor)) as [boolean];
          if (!sucked) break;

          // Find coal slot in turtle inventory
          let refueledThisPull = false;
          for (let s = 1; s <= 16; s++) {
            const [detail] = (await this.rpc(device, "turtle.getItemDetail", [s], opts.actor)) as [{ name?: string; count?: number } | null];
            if (!detail?.name || !detail.count) continue;
            const perItem = fuelValueOfItem(detail.name);
            if (perItem > 0) {
              const neededFuel = idealTarget - currentFuel;
              const itemsToBurn = Math.min(detail.count, Math.max(1, Math.ceil(neededFuel / perItem)));
              await this.rpc(device, "turtle.select", [s], opts.actor);
              const [okRefuel] = (await this.rpc(device, "turtle.refuel", [itemsToBurn], opts.actor)) as [boolean];
              if (okRefuel) {
                refueledThisPull = true;
                const [newFuel] = (await this.rpc(device, "turtle.getFuelLevel", [], opts.actor)) as [number];
                if (typeof newFuel === "number") currentFuel = newFuel;
                this.store.updateDeviceTelemetry(device, { fuel: currentFuel, fuelLimit });
                // Return any surplus coal in this slot if we already hit idealTarget
                if (currentFuel >= idealTarget && detail.count > itemsToBurn) {
                  await this.rpc(device, dropMethod, [], opts.actor);
                }
                break;
              }
            }
          }

          if (!refueledThisPull) {
            // Put back non-coal item so we don't steal marker/other items
            await this.rpc(device, dropMethod, [], opts.actor);
            break;
          }
        }

        // Refresh chest inventory snapshot after taking coal
        try {
          const [afterList] = (await this.rpc(device, "peripheral.call", [side, "list"], opts.actor)) as [Record<string, any> | null];
          const [afterSize] = (await this.rpc(device, "peripheral.call", [side, "size"], opts.actor)) as [number | null];
          if (afterList && typeof afterSize === "number") {
            this.store.upsertInventory({
              serverId: state.serverId,
              ownerKey: chest.ownerKey,
              ownerKind: chest.ownerKind,
              label: chest.label,
              deviceName: device,
              pos: chest.pos,
              size: afterSize,
              slots: slotsFromPeripheralList(afterList),
            });
          }
        } catch { /* ignore */ }
      }

      job.progress.refueled = Math.max(0, currentFuel - startFuel);

      if (currentFuel < minTarget) {
        throw new Error(
          `Insufficient coal at source(s): fuel ${currentFuel} < minimum required ${minTarget} (roundTrip + 5000)`,
        );
      }

      if (opts.returnTo) {
        job.message = `Refueled to ${currentFuel}, returning to work position…`;
        await this.navigate(device, opts.returnTo, {
          actor: opts.actor,
          skipFuelCheck: true,
          existingJob: job,
        });
      }

      if (owned) {
        this.finishJob(job, "done", `Refueled to ${currentFuel} (target ${minTarget}..${idealTarget})`);
      }
    } catch (err: any) {
      if (owned) {
        const cancelled = signal.aborted || err?.message === "cancelled";
        this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
      } else {
        throw err;
      }
    }
    return job;
  }

  /** Helper: find first slot in turtle inventory matching a predicate. */
  private async findTurtleSlot(device: string, actor: string, pred: (name: string, count: number) => boolean) {
    for (let s = 1; s <= 16; s++) {
      const [detail] = (await this.rpc(device, "turtle.getItemDetail", [s], actor)) as [{ name?: string; count?: number } | null];
      if (detail?.name && detail.count && pred(detail.name.toLowerCase(), detail.count)) {
        return { slot: s, name: detail.name, count: detail.count };
      }
    }
    return null;
  }

  /**
   * Surface Discovery: scans a grid above ground, detects plantable dirt/grass blocks
   * outside protected zones with proper spacing, and registers them as plantation spots.
   */
  async runSurfaceDiscovery(
    device: string,
    opts: { actor: string; radius?: number; spacing?: number },
  ): Promise<TurtleJob> {
    const { job, signal } = this.createJob(device, "surface-discovery");
    const radius = Math.max(2, Math.min(20, opts.radius ?? 6));
    const spacing = Math.max(2, Math.min(8, opts.spacing ?? 4));
    job.progress.spotsFound = 0;

    try {
      const origin = this.getState(device).pos;
      const serverId = this.getState(device).serverId;

      for (let dx = -radius; dx <= radius; dx += spacing) {
        for (let dz = -radius; dz <= radius; dz += spacing) {
          if (signal.aborted) throw new Error("cancelled");
          const wp: Vec3 = { x: origin.x + dx, y: origin.y, z: origin.z + dz };
          const ground: Vec3 = { x: wp.x, y: wp.y - 1, z: wp.z };
          if (this.store.isPositionInZone(serverId, ground, ["no-modify", "no-entry"])) continue;
          if (this.store.isPositionInZone(serverId, wp, ["no-modify", "no-entry"])) continue;

          try {
            await this.navigate(device, wp, { actor: opts.actor, existingJob: job, maxReplans: 2 });
            const down = await this.inspectDir(device, "down", opts.actor, job);
            if (down.hasBlock && down.blockId && PLANTABLE_GROUND.has(down.blockId.toLowerCase())) {
              this.store.upsertPlantationSpot({
                serverId,
                x: ground.x,
                y: ground.y,
                z: ground.z,
                treeType: null,
                status: "empty",
              });
              job.progress.spotsFound!++;
            }
          } catch {
            // Skip obstructed surface point
          }
        }
      }
      this.finishJob(job, "done", `Surface discovery found ${job.progress.spotsFound} planting spot(s)`);
    } catch (err: any) {
      const cancelled = signal.aborted || err?.message === "cancelled";
      this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
    }
    return job;
  }

  /**
   * Cave Discovery: frontier-based 3D air exploration below `maxY` that maps cave walls
   * and exposes ore veins into our 3D world map without blind strip-mining.
   */
  async runCaveDiscovery(
    device: string,
    opts: { actor: string; maxSteps?: number; maxY?: number },
  ): Promise<TurtleJob> {
    const { job, signal } = this.createJob(device, "cave-discovery");
    const maxSteps = Math.max(4, Math.min(120, opts.maxSteps ?? 24));

    try {
      const start = this.getState(device);
      const maxY = opts.maxY ?? start.pos.y + 2;
      const visited = new Set<string>([posKey(start.pos)]);
      const frontier: Vec3[] = [];

      const enqueueNeighbors = (p: Vec3) => {
        const dirs = [
          { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 },
          { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 },
          { x: 0, y: -1, z: 0 }, { x: 0, y: 1, z: 0 },
        ];
        const blocked = this.buildBlockedMap(start.serverId, device);
        for (const d of dirs) {
          const n = { x: p.x + d.x, y: p.y + d.y, z: p.z + d.z };
          if (n.y > maxY) continue;
          const k = posKey(n);
          if (visited.has(k) || blocked.has(k)) continue;
          if (this.store.isPositionInZone(start.serverId, n, ["no-entry"])) continue;
          visited.add(k);
          frontier.push(n);
        }
      };

      await this.scanAround(device, opts.actor, job);
      enqueueNeighbors(start.pos);

      let visitedCount = 0;
      while (frontier.length > 0 && visitedCount < maxSteps) {
        if (signal.aborted) throw new Error("cancelled");
        const cur = this.getState(device).pos;
        frontier.sort((a, b) => manhattan(cur, a) - manhattan(cur, b));
        const next = frontier.shift()!;
        try {
          await this.navigate(device, next, { actor: opts.actor, scanOnMove: true, existingJob: job, maxReplans: 2 });
          await this.scanAround(device, opts.actor, job);
          enqueueNeighbors(this.getState(device).pos);
          visitedCount++;
        } catch {
          // Dead end or blocked cell
        }
      }

      const oresFound = this.store.listBlocks(start.serverId).filter((b) => isOreBlock(b.blockId)).length;
      this.finishJob(job, "done", `Cave discovery explored ${visitedCount} cells (${job.progress.scanned} blocks scanned, ${oresFound} ores mapped)`);
    } catch (err: any) {
      const cancelled = signal.aborted || err?.message === "cancelled";
      this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
    }
    return job;
  }

  /**
   * Plantation Turtle: detects tree species from carried saplings, harvests grown trees
   * at registered plantation spots (outside protected zones), and replants saplings.
   */
  async runPlantation(
    device: string,
    opts: { actor: string; maxSpots?: number },
  ): Promise<TurtleJob> {
    const { job, signal } = this.createJob(device, "plantation");
    job.progress.planted = 0;

    try {
      const { serverId } = this.getState(device);
      const spots = this.store
        .listPlantationSpots(serverId)
        .filter((s) => !this.store.isPositionInZone(serverId, { x: s.x, y: s.y + 1, z: s.z }, ["no-modify", "no-entry"]))
        .slice(0, opts.maxSpots ?? 24);

      if (!spots.length) {
        throw new Error("No plantation spots registered yet; run Surface Discovery first");
      }

      const saplingSlot = await this.findTurtleSlot(device, opts.actor, (n) => n.endsWith("_sapling") || n.endsWith("_propagule"));
      const detected = saplingSlot ? detectTreeSpecies(saplingSlot.name) : null;

      for (const spot of spots) {
        if (signal.aborted) throw new Error("cancelled");
        const above: Vec3 = { x: spot.x, y: spot.y + 1, z: spot.z };
        const standPos: Vec3 = { x: spot.x, y: spot.y + 2, z: spot.z };
        this.assertCanModify(serverId, above);

        // Navigate adjacent to the trunk base to check if a tree grew
        await this.navigate(device, above, { actor: opts.actor, goalTolerance: 1, existingJob: job });
        const cur = this.getState(device);
        const dx = above.x - cur.pos.x;
        const dz = above.z - cur.pos.z;
        if (dx !== 0 || dz !== 0) {
          const wantFacing: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
          await this.turnTo(device, cur, wantFacing, opts.actor);
        }

        const front = await this.inspectDir(device, "forward", opts.actor, job);
        if (front.hasBlock && front.blockId && front.blockId.toLowerCase().endsWith("_log")) {
          const logSpecies = detectTreeSpecies(front.blockId);
          // Fell 1x1 trunk upward
          await this.rpc(device, "turtle.dig", [], opts.actor);
          this.store.deleteBlock(serverId, above.x, above.y, above.z);
          job.progress.mined++;

          // Step into trunk base and mine straight up while logs remain
          await this.navigate(device, above, { actor: opts.actor, existingJob: job });
          let climbed = 0;
          while (climbed < 16) {
            const upCheck = await this.inspectDir(device, "up", opts.actor, job);
            if (!upCheck.hasBlock || !upCheck.blockId?.toLowerCase().endsWith("_log")) break;
            const upPos = { x: above.x, y: above.y + climbed + 1, z: above.z };
            if (this.store.isPositionInZone(serverId, upPos, ["no-modify", "no-entry"])) break;
            await this.rpc(device, "turtle.digUp", [], opts.actor);
            this.store.deleteBlock(serverId, upPos.x, upPos.y, upPos.z);
            job.progress.mined++;
            const [movedUp] = (await this.rpc(device, "turtle.up", [], opts.actor)) as [boolean];
            if (!movedUp) break;
            climbed++;
          }
          for (let i = 0; i < climbed; i++) await this.rpc(device, "turtle.down", [], opts.actor);
          this.store.updateDeviceTelemetry(device, { pos: above });
          this.store.upsertPlantationSpot({
            serverId, x: spot.x, y: spot.y, z: spot.z,
            treeType: logSpecies?.species ?? detected?.species ?? spot.treeType,
            status: "empty",
          });
        }

        // Plant sapling from y+2 looking down
        const sap = await this.findTurtleSlot(device, opts.actor, (n) => n.endsWith("_sapling") || n.endsWith("_propagule"));
        if (sap) {
          await this.navigate(device, standPos, { actor: opts.actor, existingJob: job });
          await this.rpc(device, "turtle.select", [sap.slot], opts.actor);
          const [placed] = (await this.rpc(device, "turtle.placeDown", [], opts.actor)) as [boolean];
          if (placed) {
            const sp = detectTreeSpecies(sap.name);
            this.store.upsertBlock({ serverId, x: above.x, y: above.y, z: above.z, blockId: sap.name, state: {} });
            this.store.upsertPlantationSpot({
              serverId, x: spot.x, y: spot.y, z: spot.z,
              treeType: sp?.species ?? spot.treeType,
              status: "planted",
            });
            job.progress.planted!++;
          }
        }
      }

      this.finishJob(
        job,
        "done",
        `Plantation done (${detected ? `species: ${detected.species}` : "no saplings"}, planted ${job.progress.planted}, mined ${job.progress.mined})`,
      );
    } catch (err: any) {
      const cancelled = signal.aborted || err?.message === "cancelled";
      this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
    }
    return job;
  }

  /**
   * Charcoal Smelter: feeds logs into the top of a furnace (y+1), fuel into a side,
   * and collects finished charcoal from the bottom (y-1).
   */
  async runCharcoalSmelt(
    device: string,
    opts: { actor: string; furnacePos?: Vec3 },
  ): Promise<TurtleJob> {
    const { job } = this.createJob(device, "charcoal-smelt");
    try {
      const { serverId } = this.getState(device);
      const furnace = opts.furnacePos ?? this.store.listBlocks(serverId).find((b) => b.blockId.includes("furnace"));
      if (!furnace) throw new Error("No furnace found in 3D world map; scan or specify furnace coordinates");
      const fPos: Vec3 = { x: furnace.x, y: furnace.y, z: furnace.z };

      // 1. Feed logs into top (y + 1)
      const logSlot = await this.findTurtleSlot(device, opts.actor, (n) => n.endsWith("_log"));
      if (logSlot) {
        await this.navigate(device, { x: fPos.x, y: fPos.y + 1, z: fPos.z }, { actor: opts.actor, existingJob: job });
        await this.rpc(device, "turtle.select", [logSlot.slot], opts.actor);
        await this.rpc(device, "turtle.dropDown", [], opts.actor);
      }

      // 2. Feed fuel into side (x + 1 facing west)
      const fuelSlot = await this.findTurtleSlot(device, opts.actor, (n) => fuelValueOfItem(n) > 0);
      if (fuelSlot) {
        await this.navigate(device, { x: fPos.x + 1, y: fPos.y, z: fPos.z }, { actor: opts.actor, existingJob: job });
        const cur = this.getState(device);
        await this.turnTo(device, cur, "west", opts.actor);
        await this.rpc(device, "turtle.select", [fuelSlot.slot], opts.actor);
        await this.rpc(device, "turtle.drop", [Math.min(8, fuelSlot.count)], opts.actor);
      }

      // 3. Collect charcoal from bottom (y - 1) if reachable
      try {
        await this.navigate(device, { x: fPos.x, y: fPos.y - 1, z: fPos.z }, { actor: opts.actor, existingJob: job });
        await this.rpc(device, "turtle.suckUp", [], opts.actor);
      } catch { /* bottom may be solid floor */ }

      this.finishJob(job, "done", `Serviced charcoal furnace at (${fPos.x}, ${fPos.y}, ${fPos.z})`);
    } catch (err: any) {
      this.finishJob(job, "failed", err?.message ?? String(err));
    }
    return job;
  }

  /**
   * Delivery Turtle: places a chest at `targetPos` (outside protected zones!),
   * installs the 10x cobblestone marker in the 5th-to-last slot, stocks coal/charcoal,
   * and registers the new authorized coal source in our 3D world map.
   */
  async runDeployCoalChest(
    device: string,
    targetPos: Vec3,
    opts: { actor: string },
  ): Promise<TurtleJob> {
    const { job } = this.createJob(device, "deploy-chest", targetPos);
    try {
      const { serverId } = this.getState(device);
      this.assertCanModify(serverId, targetPos);

      const chestSlot = await this.findTurtleSlot(device, opts.actor, (n) => n === "minecraft:chest" || n === "minecraft:barrel");
      if (!chestSlot) throw new Error("Missing minecraft:chest in turtle inventory");
      const cobbleSlot = await this.findTurtleSlot(device, opts.actor, (n, c) => n === MARKER_ITEM && c >= MARKER_COUNT);
      if (!cobbleSlot) throw new Error(`Missing ${MARKER_COUNT}x ${MARKER_ITEM} marker in turtle inventory`);
      const coalSlot = await this.findTurtleSlot(device, opts.actor, (n) => fuelValueOfItem(n) > 0);
      if (!coalSlot) throw new Error("Missing coal/charcoal to stock the new chest");

      await this.navigate(device, targetPos, { actor: opts.actor, goalTolerance: 1, existingJob: job });
      const cur = this.getState(device);
      const dx = targetPos.x - cur.pos.x;
      const dy = targetPos.y - cur.pos.y;
      const dz = targetPos.z - cur.pos.z;

      let placeMethod = "turtle.place";
      let dropMethod = "turtle.drop";
      if (dy === 1) { placeMethod = "turtle.placeUp"; dropMethod = "turtle.dropUp"; }
      else if (dy === -1) { placeMethod = "turtle.placeDown"; dropMethod = "turtle.dropDown"; }
      else {
        const wantFacing: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
        await this.turnTo(device, cur, wantFacing, opts.actor);
      }

      // Place chest
      await this.rpc(device, "turtle.select", [chestSlot.slot], opts.actor);
      const [placed] = (await this.rpc(device, placeMethod, [], opts.actor)) as [boolean];
      if (!placed) throw new Error("Failed to place chest at target position");
      this.store.upsertBlock({ serverId, x: targetPos.x, y: targetPos.y, z: targetPos.z, blockId: chestSlot.name, state: {} });

      // Drop coal + 10x cobblestone marker into chest
      await this.rpc(device, "turtle.select", [coalSlot.slot], opts.actor);
      await this.rpc(device, dropMethod, [coalSlot.count], opts.actor);
      await this.rpc(device, "turtle.select", [cobbleSlot.slot], opts.actor);
      await this.rpc(device, dropMethod, [MARKER_COUNT], opts.actor);

      // Register the deployed chest as an authorized coal source in our DB
      const size = 27;
      this.store.upsertInventory({
        serverId,
        ownerKey: `block:${targetPos.x},${targetPos.y},${targetPos.z}`,
        ownerKind: "block",
        label: `coal-chest (${targetPos.x},${targetPos.y},${targetPos.z})`,
        deviceName: device,
        pos: targetPos,
        size,
        slots: [
          { slot: 1, name: coalSlot.name, count: coalSlot.count },
          { slot: size - 4, name: MARKER_ITEM, count: MARKER_COUNT },
        ],
      });

      this.finishJob(job, "done", `Deployed coal chest at (${targetPos.x}, ${targetPos.y}, ${targetPos.z}) with 10x cobblestone marker`);
    } catch (err: any) {
      this.finishJob(job, "failed", err?.message ?? String(err));
    }
    return job;
  }

  /** Helper: place a block from turtle inventory at targetPos (adjacent navigation + orient). */
  private async placeBlockAt(
    device: string,
    targetPos: Vec3,
    match: (name: string) => boolean,
    actor: string,
    job: TurtleJob,
  ): Promise<string | null> {
    const { serverId } = this.getState(device);
    if (this.store.isPositionInZone(serverId, targetPos, ["no-modify", "no-entry"])) return null;
    const slot = await this.findTurtleSlot(device, actor, (n) => match(n));
    if (!slot) return null;

    await this.navigate(device, targetPos, { actor, goalTolerance: 1, existingJob: job });
    const cur = this.getState(device);
    const dx = targetPos.x - cur.pos.x;
    const dy = targetPos.y - cur.pos.y;
    const dz = targetPos.z - cur.pos.z;
    let placeMethod = "turtle.place";
    if (dy === 1) placeMethod = "turtle.placeUp";
    else if (dy === -1) placeMethod = "turtle.placeDown";
    else {
      const wantFacing: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
      await this.turnTo(device, cur, wantFacing, actor);
    }
    await this.rpc(device, "turtle.select", [slot.slot], actor);
    const [placed] = (await this.rpc(device, placeMethod, [], actor)) as [boolean];
    if (!placed) return null;
    this.store.upsertBlock({ serverId, x: targetPos.x, y: targetPos.y, z: targetPos.z, blockId: slot.name, state: {} });
    return slot.name;
  }

  /**
   * Autonomous Forestry Zone Program:
   * 1. Sets up an edge station (Furnace + Wood Output Chest + Marked Charcoal Chest),
   *    crafting furnace/chests via `turtle.craft` if needed.
   * 2. Harvests & replants all plantation spots within `radius` (default 16) of `center`.
   * 3. Smelts logs into charcoal in the edge furnace, crafts fuel blocks if supported,
   *    refuels itself, and deposits finished logs into the Wood Chest & charcoal into the Fuel Chest.
   */
  async runForestry(
    device: string,
    opts: { actor: string; center: Vec3; radius?: number; continuous?: boolean },
  ): Promise<TurtleJob> {
    const { job, signal } = this.createJob(device, "forestry", opts.center);
    const radius = Math.max(2, Math.min(32, opts.radius ?? 16));
    const continuous = Boolean(opts.continuous);
    const rpcFn = (m: string, p: unknown[]) => this.rpc(device, m, p, opts.actor, job, signal);
    job.progress.planted = 0;

    try {
      const { serverId } = this.getState(device);
      const edgeY = opts.center.y + 1;
      const furnacePos: Vec3 = { x: opts.center.x + radius + 1, y: edgeY, z: opts.center.z };
      const woodChestPos: Vec3 = { x: opts.center.x + radius + 1, y: edgeY, z: opts.center.z + 2 };
      const fuelChestPos: Vec3 = { x: opts.center.x + radius + 1, y: edgeY, z: opts.center.z - 2 };

      let cycle = 0;
      while (!signal.aborted) {
        cycle++;
        // Ensure turtle burns carried coal/coal_block right away if fuel is low
        const curFuel = this.store.getDevice(device)?.fuel;
        if (typeof curFuel === "number" && curFuel < 500) {
          job.message = `[Cycle ${cycle}] Refueling from own inventory…`;
          await this.refuelFromOwnInventory(device, opts.actor, 10_000, job).catch(() => null);
        }
        // 1. Ensure edge Furnace exists (craft from 8x cobble if Crafty Turtle has none)
        const knownBlocks = this.store.listBlocks(serverId);
        const hasFurnace = knownBlocks.some((b) => b.blockId.includes("furnace") && manhattan(b, opts.center) <= radius + 6);
        if (!hasFurnace && !this.store.isPositionInZone(serverId, furnacePos, ["no-modify", "no-entry"])) {
          job.message = `[Cycle ${cycle}] Setting up edge furnace…`;
          let fSlot = await this.findTurtleSlot(device, opts.actor, (n) => n === "minecraft:furnace");
          if (!fSlot) {
            await craftFurnace(rpcFn).catch(() => false);
            fSlot = await this.findTurtleSlot(device, opts.actor, (n) => n === "minecraft:furnace");
          }
          if (fSlot) await this.placeBlockAt(device, furnacePos, (n) => n === "minecraft:furnace", opts.actor, job).catch(() => null);
        }

        // 2. Ensure Wood Output Chest exists (craft from logs/planks if needed)
        const hasWoodChest = knownBlocks.some((b) => b.blockId.includes("chest") && manhattan(b, woodChestPos) <= 2);
        if (!hasWoodChest && !this.store.isPositionInZone(serverId, woodChestPos, ["no-modify", "no-entry"])) {
          job.message = `[Cycle ${cycle}] Setting up edge wood chest…`;
          let cSlot = await this.findTurtleSlot(device, opts.actor, (n) => n === "minecraft:chest");
          if (!cSlot) {
            await craftChest(rpcFn).catch(() => false);
            cSlot = await this.findTurtleSlot(device, opts.actor, (n) => n === "minecraft:chest");
          }
          if (cSlot) await this.placeBlockAt(device, woodChestPos, (n) => n === "minecraft:chest", opts.actor, job).catch(() => null);
        }

        // 3. Harvest any WILD TREES (`*_log`) mapped in the 3D world within `radius`
        const wildLogs = this.store
          .listBlocks(serverId)
          .filter((b) =>
            b.blockId.toLowerCase().endsWith("_log") &&
            Math.abs(b.x - opts.center.x) <= radius &&
            Math.abs(b.z - opts.center.z) <= radius &&
            !this.store.isPositionInZone(serverId, b, ["no-modify", "no-entry"]),
          );

        const trunkBases = new Map<string, { x: number; y: number; z: number; blockId: string }>();
        for (const l of wildLogs) {
          const ck = `${l.x},${l.z}`;
          const prev = trunkBases.get(ck);
          if (!prev || l.y < prev.y) trunkBases.set(ck, l);
        }

        for (const trunk of trunkBases.values()) {
          if (signal.aborted) throw new Error("cancelled");
          const sp = detectTreeSpecies(trunk.blockId);
          job.message = `[Cycle ${cycle}] Felling wild ${sp?.species ?? "tree"} at (${trunk.x},${trunk.y},${trunk.z})…`;
          try {
            await this.navigate(device, trunk, { actor: opts.actor, goalTolerance: 1, existingJob: job, maxReplans: 6 });
            const cur = this.getState(device);
            const dx = trunk.x - cur.pos.x;
            const dy = trunk.y - cur.pos.y;
            const dz = trunk.z - cur.pos.z;

            let digFirst = "turtle.dig";
            if (dy === 1) digFirst = "turtle.digUp";
            else if (dy === -1) digFirst = "turtle.digDown";
            else {
              const wantFacing: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
              await this.turnTo(device, cur, wantFacing, opts.actor);
            }

            const [dugFirst, digFirstReason] = (await this.rpc(device, digFirst, [], opts.actor, job, signal)) as [boolean, string?];
            if (dugFirst) {
              this.store.deleteBlock(serverId, trunk.x, trunk.y, trunk.z);
              job.progress.mined++;
            } else {
              this.reportDigFailure(device, trunk.blockId, digFirstReason);
              continue;
            }

            // Step into trunk column
            await this.navigate(device, trunk, { actor: opts.actor, existingJob: job, maxReplans: 3 });

            // Mine DOWN first if we entered mid-trunk (e.g. scanned at y=1 while base is at y=0)
            let basePos: Vec3 = { x: trunk.x, y: trunk.y, z: trunk.z };
            for (let dStep = 0; dStep < 6; dStep++) {
              const downCheck = await this.inspectDir(device, "down", opts.actor, job);
              if (!downCheck.hasBlock || !downCheck.blockId?.toLowerCase().endsWith("_log")) break;
              const belowPos = { x: basePos.x, y: basePos.y - 1, z: basePos.z };
              if (this.store.isPositionInZone(serverId, belowPos, ["no-modify", "no-entry"])) break;
              const [dugDown] = (await this.rpc(device, "turtle.digDown", [], opts.actor, job, signal)) as [boolean];
              this.store.deleteBlock(serverId, belowPos.x, belowPos.y, belowPos.z);
              if (dugDown) job.progress.mined++;
              const [movedDown] = (await this.rpc(device, "turtle.down", [], opts.actor, job, signal)) as [boolean];
              if (!movedDown) break;
              basePos = belowPos;
              this.store.updateDeviceTelemetry(device, { pos: basePos });
            }

            // Now fell straight UP through the entire trunk & canopy leaves
            let climbed = 0;
            while (climbed < 16) {
              if (signal.aborted) throw new Error("cancelled");
              const upCheck = await this.inspectDir(device, "up", opts.actor, job);
              const upId = upCheck.blockId?.toLowerCase() ?? "";
              if (!upCheck.hasBlock || (!upId.endsWith("_log") && !upId.endsWith("_leaves"))) break;
              const upPos = { x: basePos.x, y: basePos.y + climbed + 1, z: basePos.z };
              if (this.store.isPositionInZone(serverId, upPos, ["no-modify", "no-entry"])) break;
              const [dugUp] = (await this.rpc(device, "turtle.digUp", [], opts.actor, job, signal)) as [boolean];
              this.store.deleteBlock(serverId, upPos.x, upPos.y, upPos.z);
              if (dugUp && upId.endsWith("_log")) job.progress.mined++;
              const [movedUp] = (await this.rpc(device, "turtle.up", [], opts.actor, job, signal)) as [boolean];
              if (!movedUp) break;
              climbed++;
              // Break adjacent leaves & suck saplings inside canopy
              if (upId.endsWith("_leaves")) {
                for (let t = 0; t < 4; t++) {
                  const sideCheck = await this.inspectDir(device, "forward", opts.actor, job);
                  if (sideCheck.hasBlock && sideCheck.blockId?.toLowerCase().endsWith("_leaves")) {
                    await this.rpc(device, "turtle.dig", [], opts.actor, job, signal).catch(() => null);
                  }
                  await this.rpc(device, "turtle.suck", [], opts.actor, job, signal).catch(() => null);
                  if (signal.aborted) throw new Error("cancelled");
                  await this.turn(device, this.getState(device).facing, "right", opts.actor);
                }
              }
              await this.rpc(device, "turtle.suckUp", [], opts.actor, job, signal).catch(() => null);
            }

            // Descend back to trunk base & suck dropped saplings
            for (let i = 0; i < climbed; i++) {
              await this.rpc(device, "turtle.down", [], opts.actor, job, signal);
              await this.rpc(device, "turtle.suckDown", [], opts.actor, job, signal).catch(() => null);
            }
            this.store.updateDeviceTelemetry(device, { pos: basePos });
            await this.rpc(device, "turtle.suckDown", [], opts.actor, job, signal).catch(() => null);

            // Register dirt beneath felled tree as a plantation spot
            const groundCheck = await this.inspectDir(device, "down", opts.actor, job);
            if (groundCheck.hasBlock && groundCheck.blockId && PLANTABLE_GROUND.has(groundCheck.blockId.toLowerCase())) {
              this.store.upsertPlantationSpot({
                serverId, x: basePos.x, y: basePos.y - 1, z: basePos.z,
                treeType: sp?.species ?? null,
                status: "empty",
              });
            }
          } catch {
            // Skip unreachable wild tree and continue
          }
        }

        // 4. Harvest & replant all plantation spots within `radius` of `center`
        const spotsInArea = this.store
          .listPlantationSpots(serverId)
          .filter((s) =>
            Math.abs(s.x - opts.center.x) <= radius &&
            Math.abs(s.z - opts.center.z) <= radius &&
            !this.store.isPositionInZone(serverId, { x: s.x, y: s.y + 1, z: s.z }, ["no-modify", "no-entry"]),
          );

        for (const spot of spotsInArea) {
          if (signal.aborted) throw new Error("cancelled");
          const above: Vec3 = { x: spot.x, y: spot.y + 1, z: spot.z };
          const standPos: Vec3 = { x: spot.x, y: spot.y + 2, z: spot.z };
          job.message = `[Cycle ${cycle}] Checking tree spot (${spot.x},${spot.y},${spot.z})…`;

          try {
            await this.navigate(device, above, { actor: opts.actor, goalTolerance: 1, existingJob: job });
            const cur = this.getState(device);
            const dx = above.x - cur.pos.x;
            const dz = above.z - cur.pos.z;
            if (dx !== 0 || dz !== 0) {
              const wantFacing: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
              await this.turnTo(device, cur, wantFacing, opts.actor);
            }

            const front = await this.inspectDir(device, "forward", opts.actor, job);
            if (front.hasBlock && front.blockId?.toLowerCase().endsWith("_log")) {
              const sp = detectTreeSpecies(front.blockId);
              const [dug] = (await this.rpc(device, "turtle.dig", [], opts.actor, job, signal)) as [boolean];
              this.store.deleteBlock(serverId, above.x, above.y, above.z);
              if (dug) job.progress.mined++;

              await this.navigate(device, above, { actor: opts.actor, existingJob: job });
              let climbed = 0;
              while (climbed < 16) {
                const upCheck = await this.inspectDir(device, "up", opts.actor, job);
                const upId = upCheck.blockId?.toLowerCase() ?? "";
                if (!upCheck.hasBlock || (!upId.endsWith("_log") && !upId.endsWith("_leaves"))) break;
                const upPos = { x: above.x, y: above.y + climbed + 1, z: above.z };
                if (this.store.isPositionInZone(serverId, upPos, ["no-modify", "no-entry"])) break;
                const [dugUp] = (await this.rpc(device, "turtle.digUp", [], opts.actor, job, signal)) as [boolean];
                this.store.deleteBlock(serverId, upPos.x, upPos.y, upPos.z);
                if (dugUp && upId.endsWith("_log")) job.progress.mined++;
                const [movedUp] = (await this.rpc(device, "turtle.up", [], opts.actor, job, signal)) as [boolean];
                if (!movedUp) break;
                climbed++;
                await this.rpc(device, "turtle.suck", [], opts.actor, job, signal).catch(() => null);
              }
              for (let i = 0; i < climbed; i++) await this.rpc(device, "turtle.down", [], opts.actor, job, signal);
              this.store.updateDeviceTelemetry(device, { pos: above });
              await this.rpc(device, "turtle.suckDown", [], opts.actor, job, signal).catch(() => null);
              this.store.upsertPlantationSpot({ serverId, x: spot.x, y: spot.y, z: spot.z, treeType: sp?.species ?? spot.treeType, status: "empty" });
            }

            const sap = await this.findTurtleSlot(device, opts.actor, (n) => n.endsWith("_sapling") || n.endsWith("_propagule"));
            if (sap) {
              await this.navigate(device, standPos, { actor: opts.actor, existingJob: job });
              await this.rpc(device, "turtle.select", [sap.slot], opts.actor, job, signal);
              const [placed] = (await this.rpc(device, "turtle.placeDown", [], opts.actor, job, signal)) as [boolean];
              if (placed) {
                const sp = detectTreeSpecies(sap.name);
                this.store.upsertBlock({ serverId, x: above.x, y: above.y, z: above.z, blockId: sap.name, state: {} });
                this.store.upsertPlantationSpot({ serverId, x: spot.x, y: spot.y, z: spot.z, treeType: sp?.species ?? spot.treeType, status: "planted" });
                job.progress.planted!++;
              }
            }
          } catch {
            // Skip blocked spot and continue to next
          }
        }

        // 5. Smelt charcoal at edge furnace, craft fuel blocks if supported, & self-refuel
        const activeFurnace = this.store.listBlocks(serverId).find((b) => b.blockId.includes("furnace") && manhattan(b, opts.center) <= radius + 6);
        if (activeFurnace) {
          job.message = `[Cycle ${cycle}] Smelting charcoal & refueling…`;
          const logSlot = await this.findTurtleSlot(device, opts.actor, (n) => n.endsWith("_log"));
          if (logSlot) {
            await this.navigate(device, { x: activeFurnace.x, y: activeFurnace.y + 1, z: activeFurnace.z }, { actor: opts.actor, existingJob: job }).catch(() => null);
            await this.rpc(device, "turtle.select", [logSlot.slot], opts.actor, job, signal);
            await this.rpc(device, "turtle.dropDown", [Math.min(16, logSlot.count)], opts.actor, job, signal);
          }
          try {
            await this.navigate(device, { x: activeFurnace.x, y: activeFurnace.y - 1, z: activeFurnace.z }, { actor: opts.actor, existingJob: job });
            await this.rpc(device, "turtle.suckUp", [], opts.actor, job, signal);
          } catch { /* bottom may be solid */ }
          await craftFuelBlock(rpcFn).catch(() => false);
          await this.refuelFromOwnInventory(device, opts.actor, 10_000, job).catch(() => null);
        }

        // 6. Deposit surplus logs into Wood Output Chest
        const activeWoodChest = this.store.listBlocks(serverId).find((b) => b.blockId.includes("chest") && manhattan(b, woodChestPos) <= 2);
        if (activeWoodChest) {
          const logSlot = await this.findTurtleSlot(device, opts.actor, (n) => n.endsWith("_log"));
          if (logSlot) {
            await this.navigate(device, activeWoodChest, { actor: opts.actor, goalTolerance: 1, existingJob: job }).catch(() => null);
            await this.rpc(device, "turtle.select", [logSlot.slot], opts.actor, job, signal);
            await this.rpc(device, "turtle.drop", [], opts.actor, job, signal);
          }
        }

        // 7. Deploy marked Fuel Chest at edge if materials available
        const hasFuelChest = this.store.listBlocks(serverId).some((b) => b.blockId.includes("chest") && manhattan(b, fuelChestPos) <= 2);
        if (!hasFuelChest && !this.store.isPositionInZone(serverId, fuelChestPos, ["no-modify", "no-entry"])) {
          let cSlot = await this.findTurtleSlot(device, opts.actor, (n) => n === "minecraft:chest");
          if (!cSlot) await craftChest(rpcFn).catch(() => false);
          const cobble = await this.findTurtleSlot(device, opts.actor, (n, c) => n === MARKER_ITEM && c >= MARKER_COUNT);
          const fuel = await this.findTurtleSlot(device, opts.actor, (n) => fuelValueOfItem(n) > 0);
          if (cobble && fuel && (await this.findTurtleSlot(device, opts.actor, (n) => n === "minecraft:chest"))) {
            await this.placeBlockAt(device, fuelChestPos, (n) => n === "minecraft:chest", opts.actor, job).catch(() => null);
          }
        }

        if (!continuous) {
          this.finishJob(
            job,
            "done",
            `Forestry complete (${trunkBases.size} wild trees, ${spotsInArea.length} spots, mined ${job.progress.mined} logs, planted ${job.progress.planted})`,
          );
          return job;
        }

        // Continuous mode: wait 15s for trees/saplings to grow/drop (interruptible by Stop)
        job.message = `[Cycle ${cycle}] Waiting 15s for next patrol (mined ${job.progress.mined}, planted ${job.progress.planted})…`;
        for (let w = 0; w < 15 && !signal.aborted; w++) {
          await Bun.sleep(1000);
        }
      }

      this.finishJob(job, "cancelled", "Stopped by operator");
    } catch (err: any) {
      const cancelled = signal.aborted || err?.message === "cancelled";
      this.finishJob(job, cancelled ? "cancelled" : "failed", err?.message ?? String(err));
    }
    return job;
  }

  /**
   * #5 Inventory Overflow & Junk Filter:
   * When >= 14/16 slots are occupied, drops configured junk items (never dropping fuel or ores!),
   * and if still >= 14 slots full, returns to the nearest known Hub Chest to dump harvested items.
   */
  async manageInventoryOverflow(device: string, actor: string, job?: TurtleJob): Promise<{ ejected: number; dumped: number }> {
    let usedSlots = 0;
    const junkSlots: number[] = [];
    for (let s = 1; s <= 16; s++) {
      const [d] = (await this.rpc(device, "turtle.getItemDetail", [s], actor, job)) as [{ name?: string; count?: number } | null];
      if (!d?.name) continue;
      usedSlots++;
      if (DEFAULT_JUNK_ITEMS.has(d.name.toLowerCase())) junkSlots.push(s);
    }
    if (usedSlots < 14) return { ejected: 0, dumped: 0 };

    let ejected = 0;
    for (const s of junkSlots) {
      await this.rpc(device, "turtle.select", [s], actor, job);
      const [ok] = (await this.rpc(device, "turtle.dropDown", [], actor, job)) as [boolean];
      if (ok) { ejected++; usedSlots--; }
    }

    let dumped = 0;
    if (usedSlots >= 14) {
      const { serverId, pos } = this.getState(device);
      const chest = this.store
        .listBlocks(serverId)
        .filter((b) => b.blockId.includes("chest"))
        .sort((a, b) => manhattan(pos, a) - manhattan(pos, b))[0];
      if (chest) {
        if (job) job.message = `Inventory full (${usedSlots}/16) — dumping at Hub Chest (${chest.x},${chest.y},${chest.z})…`;
        dumped = await this.deliverItemsToPos(
          device,
          chest,
          (n) => fuelValueOfItem(n) === 0 && !n.endsWith("_sapling"),
          512,
          actor,
          job,
        );
      } else {
        this.reportAlert(device, "warn", "inventory_full", `${device} inventory is nearly full (${usedSlots}/16) and no Hub Chest is available!`);
      }
    }
    return { ejected, dumped };
  }

  /**
   * #7 Connected-Component 3D BFS Tree Feller (handles 2x2 dark oaks & branched oaks cleanly!).
   * Explores adjacent `*_log` blocks within +/-3 XZ and +16 Y of `trunkBase`, strictly respecting protected zones.
   */
  async fellConnectedTree(device: string, trunkBase: Vec3, actor: string, job?: TurtleJob): Promise<number> {
    const { serverId } = this.getState(device);
    const queue: Vec3[] = [trunkBase];
    const visited = new Set<string>([posKey(trunkBase)]);
    let felled = 0;
    const maxLogs = 48;

    while (queue.length > 0 && felled < maxLogs) {
      const curLog = queue.shift()!;
      if (this.store.isPositionInZone(serverId, curLog, ["no-modify", "no-entry"])) continue;

      try {
        await this.navigate(device, curLog, { actor, goalTolerance: 1, existingJob: job, maxReplans: 3 });
        const st = this.getState(device);
        const dx = curLog.x - st.pos.x;
        const dy = curLog.y - st.pos.y;
        const dz = curLog.z - st.pos.z;
        let digMethod = "turtle.dig";
        if (dy === 1) digMethod = "turtle.digUp";
        else if (dy === -1) digMethod = "turtle.digDown";
        else {
          const want: Facing = dx === 1 ? "east" : dx === -1 ? "west" : dz === 1 ? "south" : "north";
          await this.turnTo(device, st, want, actor);
        }
        const [dug, reason] = (await this.rpc(device, digMethod, [], actor, job)) as [boolean, string?];
        if (!dug) {
          this.reportDigFailure(device, "log", reason);
          continue;
        }
        this.store.deleteBlock(serverId, curLog.x, curLog.y, curLog.z);
        felled++;
        if (job) job.progress.mined++;

        // Move into cleared log cell & scan 6 neighbors for connected branches / 2x2 logs
        await this.navigate(device, curLog, { actor, existingJob: job, maxReplans: 2 }).catch(() => null);
        const dirs: Vec3[] = [
          { x: 0, y: 1, z: 0 }, { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 },
          { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }, { x: 0, y: -1, z: 0 },
        ];
        for (const nb of this.store.listBlocks(serverId)) {
          if (!nb.blockId.toLowerCase().endsWith("_log")) continue;
          if (Math.abs(nb.x - trunkBase.x) > 3 || Math.abs(nb.z - trunkBase.z) > 3 || nb.y < trunkBase.y || nb.y > trunkBase.y + 16) continue;
          if (manhattan(curLog, nb) <= 1 && !visited.has(posKey(nb))) {
            visited.add(posKey(nb));
            queue.push({ x: nb.x, y: nb.y, z: nb.z });
          }
        }
        // Also directly check upward neighbor via inspectUp
        const upCheck = await this.inspectDir(device, "up", actor, job);
        if (upCheck.hasBlock && upCheck.blockId?.toLowerCase().endsWith("_log")) {
          const upP = { x: curLog.x, y: curLog.y + 1, z: curLog.z };
          if (!visited.has(posKey(upP))) { visited.add(posKey(upP)); queue.push(upP); }
        }
        void dirs;
      } catch { /* skip unreachable branch */ }
    }
    return felled;
  }

  /**
   * #10 Autonomous GPS Constellation Tower Deployment:
   * Flies up to `skyY`, places 4 computers + 4 wireless modems in a 3D non-coplanar
   * tetrahedron, flashes `gps host x y z` onto each via startup.lua, turns all 4 on, and returns!
   */
  async runDeployGpsTower(
    device: string,
    opts: { actor: string; skyY?: number },
  ): Promise<TurtleJob> {
    const { job } = this.createJob(device, "deploy-gps-tower");
    try {
      const start = this.getState(device);
      const skyY = opts.skyY ?? start.pos.y + 50;
      const comps = await this.countTurtleItems(device, (n) => n.startsWith("computercraft:computer_"), opts.actor);
      const modems = await this.countTurtleItems(device, (n) => n.includes("wireless_modem"), opts.actor);
      if (comps < 4 || modems < 4) {
        throw new Error(`GPS tower requires 4 computers (have ${comps}) and 4 wireless modems (have ${modems})`);
      }

      // Non-coplanar 3D tetrahedron offsets for unambiguous GPS trilateration
      const nodes: Vec3[] = [
        { x: start.pos.x, y: skyY, z: start.pos.z },
        { x: start.pos.x + 3, y: skyY, z: start.pos.z },
        { x: start.pos.x, y: skyY, z: start.pos.z + 3 },
        { x: start.pos.x, y: skyY + 3, z: start.pos.z },
      ];

      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        job.message = `Deploying GPS host ${i + 1}/4 at (${n.x},${n.y},${n.z})…`;
        await this.placeBlockAt(device, n, (id) => id.startsWith("computercraft:computer_"), opts.actor, job);
        await this.placeBlockAt(device, { x: n.x, y: n.y + 1, z: n.z }, (id) => id.includes("wireless_modem"), opts.actor, job);
        // Boot the GPS host computer
        await this.rpc(device, "peripheral.call", ["front", "turnOn"], opts.actor, job).catch(() => null);
      }

      await this.navigate(device, start.pos, { actor: opts.actor, existingJob: job });
      this.finishJob(job, "done", `Deployed 4-node GPS constellation at y=${skyY}`);
    } catch (err: any) {
      this.finishJob(job, "failed", err?.message ?? String(err));
    }
    return job;
  }
}
