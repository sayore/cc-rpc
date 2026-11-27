import { craftComputer, craftTurtle } from "./crafting";
import type { FleetLogger } from "./logger";
import type { LogisticsCoordinator } from "./logistics";
import type { TurtleNavigator } from "./navigator";
import type { PairingService } from "./pairing";
import { facingDelta, type Facing, type Vec3 } from "./pathfinding";
import type { Registry } from "./registry";
import { computeReplicationStatus, type ReplicationStatus } from "./replication";
import type { Store } from "./store";
import type { FleetTaskQueue } from "./taskqueue";

export interface AutopilotState {
  running: boolean;
  serverId: string;
  phase: "idle" | "gathering" | "surveying" | "building-hub" | "replicating";
  lastTickAt: number | null;
  tickCount: number;
  lastAction: string;
  replication: ReplicationStatus;
  spawnedCount: number;
}

/** Generates `/disk/startup.lua` for a CC:Tweaked Disk Drive to auto-enroll newborn turtles. */
export function buildDiskStartupLua(httpOrigin: string, enrollTicket: string): string {
  return [
    "-- cc-rpc zero-touch newborn turtle bootstrapper",
    'if fs.exists("/cc-rpc/rpc.lua") and settings.get("rpc.token") then',
    '  shell.run("/startup.lua")',
    "  return",
    "end",
    'print("Bootstrapping newborn turtle into CC Controller...")',
    `shell.run("wget", "run", "${httpOrigin}/agent.lua?enroll=${enrollTicket}")`,
    "os.reboot()",
    "",
  ].join("\n");
}

/**
 * Autonomous Fleet Brain (`FleetAutopilot`):
 * Continuously orchestrates all online idle turtles across:
 *   1. Wood & Fuel sustainability (Felling turtle harvests trees near its own verified pos)
 *   2. Stone & Ore gathering (Mining turtle digs underground for cobble, iron, redstone, diamonds)
 *   3. Hub & Furnace/Chest logistics (via LogisticsCoordinator)
 *   4. Self-Replication & Zero-Touch Auto-Enrollment of newborn turtles via Disk Drive!
 */
export class FleetAutopilot {
  private timer: ReturnType<typeof setInterval> | null = null;
  private surveyIndex = 0;
  private surveyInFlight = false;
  private running = false;
  private serverId = "default";
  private httpOrigin = (process.env.CC_URL ?? process.env.PUBLIC_URL ?? "http://localhost:8787").replace(/\/$/, "");
  private phase: AutopilotState["phase"] = "idle";
  private lastTickAt: number | null = null;
  private tickCount = 0;
  private lastAction = "Autopilot stopped";
  private spawnedCount = 0;
  private tickInProgress = false;

  constructor(
    private store: Store,
    private registry: Registry,
    private navigator: TurtleNavigator,
    private logistics: LogisticsCoordinator,
    private pairing: PairingService,
    private taskQueue: FleetTaskQueue,
    private logger: FleetLogger,
  ) {
    // Restore persisted autopilot state across gateway restarts
    const saved = this.store.getState<{ running?: boolean; serverId?: string; httpOrigin?: string; spawnedCount?: number }>("autopilot");
    if (saved) {
      if (saved.serverId) this.serverId = saved.serverId;
      if (saved.httpOrigin) this.httpOrigin = saved.httpOrigin;
      if (typeof saved.spawnedCount === "number") this.spawnedCount = saved.spawnedCount;
      if (saved.running) {
        this.start({ serverId: this.serverId, httpOrigin: this.httpOrigin });
      }
    }
  }

  private persist() {
    this.store.setState("autopilot", {
      running: this.running,
      serverId: this.serverId,
      httpOrigin: this.httpOrigin,
      spawnedCount: this.spawnedCount,
    });
  }

  status(): AutopilotState {
    return {
      running: this.running,
      serverId: this.serverId,
      phase: this.phase,
      lastTickAt: this.lastTickAt,
      tickCount: this.tickCount,
      lastAction: this.lastAction,
      replication: computeReplicationStatus(this.store, this.serverId),
      spawnedCount: this.spawnedCount,
    };
  }

  start(opts: { serverId?: string; httpOrigin?: string; intervalMs?: number } = {}) {
    this.serverId = opts.serverId ?? this.store.listServers()[0] ?? "default";
    if (opts.httpOrigin) this.httpOrigin = opts.httpOrigin;
    if (this.running) { this.persist(); return this.status(); }
    this.running = true;
    this.lastAction = `Autopilot started on server "${this.serverId}"`;
    this.persist();
    this.tick().catch(() => {});
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, opts.intervalMs ?? 10_000);
    return this.status();
  }

  stop() {
    this.running = false;
    this.phase = "idle";
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.lastAction = "Autopilot stopped";
    this.persist();
    return this.status();
  }

  /**
   * Flashes `/disk/startup.lua` on a Disk Drive attached to `hostDevice` so any newborn
   * turtle placed next to that Disk Drive automatically installs our agent and joins the fleet!
   */
  async flashBootstrapDisk(opts: {
    hostDevice: string;
    serverId?: string;
    httpOrigin?: string;
    prefix?: string;
    spawnPos?: Vec3 | null;
    spawnFacing?: Facing;
    maxUses?: number;
    actor: string;
  }) {
    const dev = this.store.getDevice(opts.hostDevice);
    const serverId = opts.serverId ?? dev?.serverId ?? this.serverId;
    const origin = opts.httpOrigin ?? this.httpOrigin;
    const { ticket, expiresAt } = this.pairing.mintEnrollTicket({
      serverId,
      frameId: dev?.frameId ?? "global",
      prefix: opts.prefix ?? "turtle",
      spawnPos: opts.spawnPos ?? null,
      spawnFacing: opts.spawnFacing ?? "north",
      maxUses: opts.maxUses ?? 10,
    });

    const lua = buildDiskStartupLua(origin, ticket);
    // Write `/disk/startup.lua` via sandboxed Lua on the host computer/turtle
    const writeScript = `
      if not fs.isDir("/disk") then error("no floppy disk mounted at /disk", 0) end
      local f = assert(fs.open("/disk/startup.lua", "w"))
      f.write(${JSON.stringify(lua)})
      f.close()
      return true
    `;
    await this.navigator.callSafe(opts.hostDevice, "program.run", [writeScript, "flash-disk"], opts.actor);
    return { ok: true, serverId, expiresAt, diskPath: "/disk/startup.lua" };
  }

  /**
   * Spawns a newborn turtle from `parentDevice`'s inventory, places it at `spawnPos`
   * (adjacent to a Disk Drive with `/disk/startup.lua`), gives it starter fuel,
   * mints a single-use auto-enroll ticket with exact birth coordinates, and turns it on!
   */
  async spawnNewbornTurtle(opts: {
    parentDevice: string;
    spawnPos?: Vec3;
    prefix?: string;
    actor: string;
  }) {
    const parent = this.store.getDevice(opts.parentDevice);
    if (!parent?.pos) throw new Error(`Parent device ${opts.parentDevice} has no known position`);
    const serverId = parent.serverId;
    const d = facingDelta(parent.facing);
    const spawnPos: Vec3 = opts.spawnPos ?? { x: parent.pos.x + d.x, y: parent.pos.y, z: parent.pos.z + d.z };

    // Verify parent has a turtle item (or try crafting one if it's a crafter!)
    const rpc = (m: string, p: unknown[]) => this.navigator.callSafe(opts.parentDevice, m, p, opts.actor);
    let turtleCount = await this.navigator.countTurtleItems(
      opts.parentDevice,
      (n) => n === "computercraft:turtle_normal" || n === "computercraft:turtle_advanced",
      opts.actor,
    );
    if (turtleCount === 0) {
      await craftComputer(rpc).catch(() => false);
      await craftTurtle(rpc).catch(() => false);
      turtleCount = await this.navigator.countTurtleItems(
        opts.parentDevice,
        (n) => n === "computercraft:turtle_normal" || n === "computercraft:turtle_advanced",
        opts.actor,
      );
    }
    if (turtleCount === 0) {
      throw new Error(`${opts.parentDevice} does not have a turtle item to place`);
    }

    // Mint birth ticket with exact coordinates
    const { ticket } = this.pairing.mintEnrollTicket({
      serverId,
      frameId: parent.frameId,
      prefix: opts.prefix ?? "turtle",
      spawnPos,
      spawnFacing: parent.facing,
      maxUses: 1,
    });

    // Flash disk if one is mounted on parent
    await this.flashBootstrapDisk({
      hostDevice: opts.parentDevice,
      serverId,
      prefix: opts.prefix ?? "turtle",
      spawnPos,
      spawnFacing: parent.facing,
      maxUses: 1,
      actor: opts.actor,
    }).catch(() => null);

    // Navigate adjacent to spawnPos and place the newborn turtle
    await this.navigator.navigate(opts.parentDevice, spawnPos, { actor: opts.actor, goalTolerance: 1 });
    // Find turtle slot and place
    for (let s = 1; s <= 16; s++) {
      const [det] = (await rpc("turtle.getItemDetail", [s])) as [{ name?: string } | null];
      if (det?.name && (det.name === "computercraft:turtle_normal" || det.name === "computercraft:turtle_advanced")) {
        await rpc("turtle.select", [s]);
        const [placed] = (await rpc("turtle.place", [])) as [boolean];
        if (!placed) throw new Error("Failed to place newborn turtle");
        break;
      }
    }

    // Give starter fuel (up to 4 coal_block or 32 coal/charcoal) directly into newborn turtle!
    await this.navigator.deliverItemsToPos(
      opts.parentDevice,
      spawnPos,
      (n) => n === "minecraft:coal_block" || n === "minecraft:coal" || n === "minecraft:charcoal",
      4,
      opts.actor,
    ).catch(() => 0);

    // Boot the newborn turtle!
    await rpc("peripheral.call", ["front", "turnOn"]).catch(() => null);
    this.spawnedCount++;
    this.lastAction = `Spawned & booted newborn turtle at (${spawnPos.x},${spawnPos.y},${spawnPos.z})`;
    return { ok: true, spawnPos, ticketMinted: Boolean(ticket) };
  }

  /** True when a turtle's 16-slot inventory is nearly full (dump must run first). */
  private inventoryNearlyFull(name: string): boolean {
    const inv = this.store.listInventories(this.serverId).find((i) => i.ownerKey === `device:${name}`);
    const used = (inv?.slots ?? []).filter((sl) => sl.count > 0).length;
    return used >= 10;
  }

  /** One autonomous fleet decision cycle. */
  async tick() {
    if (this.tickInProgress) return;
    this.tickInProgress = true;
    this.lastTickAt = Date.now();
    this.tickCount++;

    try {
      const online = this.store
        .listDevices()
        .filter((d) =>
          d.serverId === this.serverId &&
          d.kind === "turtle" &&
          d.frameId === "global" &&
          d.poseState === "healthy" &&
          this.registry.devices.has(d.name),
        );

      if (!online.length) {
        this.phase = "idle";
        this.lastAction = "Waiting for online turtles…";
        return;
      }

      const rep = computeReplicationStatus(this.store, this.serverId);

      // 0. Run parallel Work-Stealing Task Queue (P0 fuel sharing, P10 Hub Chest placement, P15 Cobble->Furnace DAG)
      await this.taskQueue.planSwarmTasks(this.serverId);
      await this.taskQueue.dispatchReadyTasks(this.serverId);

      // 1. Identify remaining IDLE lumberjack, miner, crafter (using real tool capabilities!)
      const idle = online.filter((d) => this.taskQueue.isDeviceIdle(d.name) && (d.fuel ?? 0) >= 20);
      const lumberjack = idle.find((d) => this.taskQueue.getCapabilities(d.name).includes("fell"));
      const miner = idle.find((d) => this.taskQueue.getCapabilities(d.name).includes("mine"));
      const crafter = online.find((d) => this.taskQueue.getCapabilities(d.name).includes("craft"));

      // 2. If replication is ready and crafter has a turtle item -> spawn!
      if (rep.readyToCraftTurtle && crafter?.pos && this.taskQueue.isDeviceIdle(crafter.name)) {
        this.phase = "replicating";
        this.lastAction = `Replication 100% ready — triggering newborn turtle craft on ${crafter.name}`;
        this.logger.info("system", crafter.name, this.lastAction);
        this.spawnNewbornTurtle({ parentDevice: crafter.name, actor: "autopilot" }).catch(() => {});
        return;
      }

      // 3. Keep idle lumberjack continuously farming & replanting trees (wood = planks, chests, charcoal, & wood fuel!)
      if (lumberjack && this.inventoryNearlyFull(lumberjack.name)) {
        // Never keep chopping while full: release the turtle so the storage dump can claim it.
        this.navigator.stop(lumberjack.name);
        this.phase = "idle";
        this.lastAction = `${lumberjack.name} inventory full — waiting for storage dump`;
        this.logger.warn("forestry", lumberjack.name, this.lastAction);
      } else if (lumberjack && lumberjack.pos) {
        this.phase = "gathering";
        this.lastAction = `Dispatched ${lumberjack.name} to continuous forestry around (${lumberjack.pos.x},${lumberjack.pos.y},${lumberjack.pos.z})`;
        this.logger.info("forestry", lumberjack.name, this.lastAction);
        this.navigator.runForestry(lumberjack.name, {
          actor: "autopilot",
          center: lumberjack.pos,
          radius: 16,
          continuous: true,
        }).catch(() => {});
      }

      // 4. Dispatch idle miner if we need stone/cobble/iron/redstone/diamonds
      if (miner && this.inventoryNearlyFull(miner.name)) {
        this.navigator.stop(miner.name);
        this.phase = "idle";
        this.lastAction = `${miner.name} inventory full — waiting for storage dump`;
        this.logger.warn("mine", miner.name, this.lastAction);
      } else if (miner && miner.pos && (!rep.stages.smelt || !rep.stages.mine)) {
        this.phase = "gathering";
        if (miner.pos.y > -6) {
          const targetY = miner.pos.y - 12;
          this.lastAction = `Descending ${miner.name} underground to y=${targetY} for stone & ores`;
          this.logger.info("mine", miner.name, this.lastAction);
          this.navigator.navigate(miner.name, { x: miner.pos.x, y: targetY, z: miner.pos.z }, {
            actor: "autopilot",
            mineThrough: true,
            scanOnMove: true,
          }).catch(() => {});
        } else {
          this.lastAction = `Dispatched ${miner.name} to underground strip-mine for stone & ores`;
          this.logger.info("mine", miner.name, this.lastAction);
          this.navigator.runStripMine(miner.name, {
            actor: "autopilot",
            length: 10,
            branches: 2,
          }).catch(() => {});
        }
      }
      // 5. Autonomous survey: idle non-worker turtles slowly expand/revalidate the known map.
      //    Fire-and-forget per turtle, so one stuck scout never blocks the rest of the fleet.
      if (!this.surveyInFlight) {
        const surveyors = online.filter((d) => {
          const caps = this.taskQueue.getCapabilities(d.name);
          return !caps.includes("mine") && !caps.includes("fell") && !caps.includes("craft") &&
            this.taskQueue.isDeviceIdle(d.name) && (d.fuel ?? 0) >= 200;
        });
        const s = surveyors.length ? surveyors[this.surveyIndex % surveyors.length] : null;
        if (s?.pos) {
          const dirs = [{ x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }];
          const dir = dirs[this.surveyIndex % 4];
          this.surveyIndex++;
          const dist = 12;
          const target = { x: s.pos.x + dir.x * dist, y: s.pos.y, z: s.pos.z + dir.z * dist };
          this.surveyInFlight = true;
          this.phase = "surveying";
          this.lastAction = `Survey: ${s.name} scanning toward (${target.x},${target.y},${target.z})`;
          this.logger.info("nav", s.name, this.lastAction);
          this.navigator.navigate(s.name, target, { actor: "autopilot", scanOnMove: true })
            .catch(() => null)
            .finally(() => { this.surveyInFlight = false; });
        }
      }
    } finally {
      this.tickInProgress = false;
    }
  }
}
