import { craftChest, craftCraftingTable, craftFuelBlock, craftFurnace, craftPlanks, craftSticks } from "./crafting";
import { recipeForOutput } from "./recipes";
import { STORAGE_ROLES, StorageManager, storageRoleForItem } from "./storage";
import { fuelValueOfItem } from "./fuel";
import type { FleetLogger } from "./logger";
import type { TurtleNavigator } from "./navigator";
import { manhattan, type Vec3 } from "./pathfinding";
import type { Registry } from "./registry";
import type { FleetTask, KnownBlock, Store } from "./store";

export type TurtleCapability = "mine" | "fell" | "craft" | "fuel";

/**
 * Parallel Work-Stealing Fleet Task Queue with:
 * - Real equipped-tool capability discovery (`getEquippedLeft`/`getEquippedRight`)
 * - Priority-0 Peer-to-Peer Fuel Sharing (gives coal_block to 0-fuel turtles like craftyturtle1!)
 * - Auto-Place Hub Chest & Furnace immediately after crafting (no more infinite chest loops!)
 * - DAG dependency resolution + exponential backoff cooldowns (30s -> 2m -> 5m)
 * - Sector leases so parallel turtles never fight over the same tree or tunnel
 */
export class FleetTaskQueue {
  private caps = new Map<string, Set<TurtleCapability>>();
  private storage: StorageManager;
  private activeTasks = new Map<string, string>(); // device -> taskId
  private sectorLeases = new Map<string, { device: string; expiresAt: number }>();

  constructor(
    private store: Store,
    private registry: Registry,
    private navigator: TurtleNavigator,
    private logger: FleetLogger,
  ) {
    this.storage = new StorageManager(store);
    // Recover any stale "running" tasks left orphaned by a gateway restart!
    for (const t of this.store.listTasks()) {
      if (t.status === "running") {
        this.store.updateTask(t.id, {
          status: "pending",
          assignedTo: null,
          retryAfter: 0,
          message: `Recovered after restart: ${t.message}`,
        });
      }
    }
  }

  /** Inspects actual equipped tools on a turtle instead of guessing from its name. */
  async discoverCapabilities(device: string): Promise<Set<TurtleCapability>> {
    const set = new Set<TurtleCapability>();
    try {
      const [left] = (await this.registry.callDevice(device, "turtle.getEquippedLeft", [], { actor: "queue", timeoutMs: 4000 })) as [{ name?: string } | null];
      const [right] = (await this.registry.callDevice(device, "turtle.getEquippedRight", [], { actor: "queue", timeoutMs: 4000 })) as [{ name?: string } | null];
      for (const item of [left, right]) {
        const n = item?.name?.toLowerCase() ?? "";
        if (n.includes("pickaxe")) set.add("mine");
        if (n.includes("axe") && !n.includes("pickaxe")) set.add("fell");
        if (n.includes("crafting_table")) set.add("craft");
      }
    } catch { /* fallback to name heuristic below */ }

    if (set.size === 0) {
      if (/craft/i.test(device)) set.add("craft");
      if (/log|wood|fell|tree/i.test(device)) set.add("fell");
      if (/mine|first|dig/i.test(device)) set.add("mine");
    }

    // Check if turtle carries spare coal/charcoal for peer fuel sharing
    const dev = this.store.getDevice(device);
    const inv = this.store.listInventories(dev?.serverId).find((i) => i.ownerKey === `device:${device}`);
    const carriedFuel = (inv?.slots ?? []).reduce((s, x) => s + fuelValueOfItem(x.name) * x.count, 0);
    if (carriedFuel >= 1600) set.add("fuel");

    this.caps.set(device, set);
    return set;
  }

  getCapabilities(device: string): TurtleCapability[] {
    return [...(this.caps.get(device) ?? [])];
  }

  isDeviceIdle(device: string): boolean {
    return !this.activeTasks.has(device) && !this.navigator.isBusy(device);
  }

  /** Claims an 8x8 sector lease so parallel turtles never duplicate work. */
  claimSector(device: string, pos: Vec3, ttlMs = 120_000): boolean {
    const now = Date.now();
    const key = `${Math.floor(pos.x / 8)},${Math.floor(pos.z / 8)}`;
    const cur = this.sectorLeases.get(key);
    if (cur && cur.expiresAt > now && cur.device !== device) return false;
    this.sectorLeases.set(key, { device, expiresAt: now + ttlMs });
    return true;
  }

  private depsSatisfied(task: FleetTask): boolean {
    for (const depId of task.deps) {
      const dep = this.store.getTask(depId);
      if (!dep || dep.status !== "done") return false;
    }
    return true;
  }

  /**
   * Finds the next clean storage-chest or furnace placement slot near `anchor`,
   * skipping protected zones, existing devices, and already-built chests/furnaces.
   * Reports `obstructedBy` if a natural block (stone/dirt/log) must be cleared first by a miner/logger!
   */
  findNextBuildSlot(
    serverId: string,
    anchor: Vec3,
    knownBlocks: KnownBlock[],
    kind: "chest" | "furnace",
  ): { pos: Vec3; obstructedBy: string | null } | null {
    const blockAt = new Map<string, string>();
    for (const b of knownBlocks) blockAt.set(`${b.x},${b.y},${b.z}`, b.blockId.toLowerCase());

    const deviceAt = new Set<string>();
    for (const d of this.store.listDevices()) {
      if (d.serverId === serverId && d.pos) {
        deviceAt.add(`${Math.round(d.pos.x)},${Math.round(d.pos.y)},${Math.round(d.pos.z)}`);
      }
    }

    // Chests extend along the north row (z-1); furnaces extend along the west/south-west wall (x-1, x-2)
    const offsets: Vec3[] = kind === "chest"
      ? [
          { x: 0, y: 0, z: -1 }, { x: -1, y: 0, z: -1 }, { x: -2, y: 0, z: -1 },
          { x: 1, y: 0, z: -1 }, { x: 2, y: 0, z: -1 }, { x: 0, y: 1, z: -1 },
          { x: -1, y: 1, z: -1 }, { x: 1, y: 1, z: -1 },
        ]
      : [
          { x: -1, y: 0, z: 0 }, { x: -2, y: 0, z: 0 }, { x: -1, y: 1, z: 0 },
          { x: -2, y: 1, z: 0 }, { x: -1, y: 0, z: 1 }, { x: -2, y: 0, z: 1 },
        ];

    for (const off of offsets) {
      const pos: Vec3 = { x: anchor.x + off.x, y: anchor.y + off.y, z: anchor.z + off.z };
      const k = `${pos.x},${pos.y},${pos.z}`;
      if (deviceAt.has(k)) continue;
      if (this.store.isPositionInZone(serverId, pos, ["no-modify", "no-entry"])) continue;
      const existing = blockAt.get(k);
      if (existing && (existing.includes("chest") || existing.includes("furnace") || existing.startsWith("computercraft:"))) {
        continue;
      }
      return { pos, obstructedBy: existing && existing !== "minecraft:air" ? existing : null };
    }
    return null;
  }

  /**
   * If `slot.obstructedBy` is non-null, enqueues a high-priority P11 `clear-block` job
   * for the nearest idle miner (stone/dirt) or lumberjack (logs) and returns its task ID
   * so Crafty Turtle's build task waits on it cleanly via DAG `deps`!
   */
  private maybeEnqueueSiteClear(
    serverId: string,
    slot: { pos: Vec3; obstructedBy: string | null },
    hasActiveOfType: (type: FleetTask["type"], key?: string) => boolean,
  ): string[] {
    if (!slot.obstructedBy) return [];
    const k = `clear-${slot.pos.x},${slot.pos.y},${slot.pos.z}`;
    const existing = this.store.listTasks(serverId).find(
      (t) => t.type === "clear-block" && t.payload?.dedupeKey === k && (t.status === "pending" || t.status === "running"),
    );
    if (existing) return [existing.id];
    if (hasActiveOfType("clear-block", k)) return [];

    const isWood = slot.obstructedBy.includes("log") || slot.obstructedBy.includes("plank") || slot.obstructedBy.includes("wood");
    const clearId = `task-clear-${slot.pos.x}-${slot.pos.y}-${slot.pos.z}-${Date.now()}`;
    this.store.enqueueTask({
      id: clearId,
      serverId,
      type: "clear-block",
      priority: 11,
      requiredCap: isWood ? "fell" : "mine",
      payload: { targetPos: slot.pos, expectedBlock: slot.obstructedBy, dedupeKey: k },
      message: `Clear ${slot.obstructedBy} at (${slot.pos.x},${slot.pos.y},${slot.pos.z}) for Hub expansion`,
    });
    this.logger.info("queue", "swarm", `Queued P11 clear-block (${slot.obstructedBy}) at (${slot.pos.x},${slot.pos.y},${slot.pos.z}) for Hub expansion`);
    return [clearId];
  }

  /**
   * Auto-plans missing high-priority swarm tasks (deduplicated):
   * 1. Priority 0: Share fuel with any online turtle that has 0 fuel & no coal (e.g. craftyturtle1!)
   * 2. Priority 10: If crafter holds a chest and no Hub Chest is placed yet -> place it!
   * 3. Priority 15: If no Hub Furnace exists and miner has >= 8 cobble -> DAG: deliver cobble -> craft & place furnace!
   */
  async planSwarmTasks(serverId: string) {
    const now = Date.now();
    const tasks = this.store.listTasks(serverId);
    const hasActiveOfType = (type: FleetTask["type"], key?: string) =>
      tasks.some((t) =>
        t.type === type &&
        (t.status === "pending" || t.status === "running" || (t.status === "failed" && t.retryAfter > now)) &&
        (!key || t.payload?.dedupeKey === key),
      );

    const online = this.store
      .listDevices()
      .filter((d) =>
        d.serverId === serverId &&
        d.kind === "turtle" &&
        d.frameId === "global" &&
        d.poseState === "healthy" &&
        this.registry.devices.has(d.name),
      );

    for (const d of online) {
      if (!this.caps.has(d.name)) await this.discoverCapabilities(d.name);
    }

    // 1. Priority 0 — Peer-to-Peer Fuel Sharing for 0-fuel turtles!
    for (const d of online) {
      if (!d.pos || (d.fuel ?? 0) >= 200) continue;
      const inv = this.store.listInventories(serverId).find((i) => i.ownerKey === `device:${d.name}`);
      const carried = (inv?.slots ?? []).reduce((s, x) => s + fuelValueOfItem(x.name) * x.count, 0);
      if (carried > 0) continue; // has its own coal, doesn't need peer delivery
      const key = `fuel:${d.name}`;
      if (!hasActiveOfType("share-fuel", key)) {
        this.store.enqueueTask({
          id: `task-fuel-${d.name}-${Date.now()}`,
          serverId,
          type: "share-fuel",
          priority: 0,
          requiredCap: "fuel",
          payload: { targetDevice: d.name, targetPos: d.pos, count: 2, dedupeKey: key },
          message: `Deliver 2x coal_block to stranded ${d.name}`,
        });
        this.logger.info("fuel", d.name, `Queued P0 peer fuel-share for ${d.name} (0 fuel)`);
      }
    }

    const crafter = online.find((d) => this.caps.get(d.name)?.has("craft"));
    const knownBlocks = this.store.listBlocks(serverId);
    const hubChest = crafter?.pos
      ? knownBlocks
          .filter((b) => b.blockId.includes("chest") && manhattan(b, crafter.pos!) <= 5)
          .sort((a, b) => manhattan(a, crafter.pos!) - manhattan(b, crafter.pos!))[0] ?? null
      : null;

    // 2. Priority 10 — Auto-place Hub Chest if crafter already holds one!
    if (crafter?.pos && (crafter.fuel ?? 0) >= 20) {
      const hasHubChest = Boolean(hubChest);
      const crafterInv = this.store.listInventories(serverId).find((i) => i.ownerKey === `device:${crafter.name}`);
      const holdsChest = crafterInv?.slots.some((s) => s.name === "minecraft:chest") ?? false;
      if (!hasHubChest && holdsChest && !hasActiveOfType("place-block", "hub-chest")) {
        const placePos: Vec3 = { x: crafter.pos.x, y: crafter.pos.y, z: crafter.pos.z - 1 };
        this.store.enqueueTask({
          id: `task-place-chest-${Date.now()}`,
          serverId,
          type: "place-block",
          priority: 10,
          requiredCap: "craft",
          payload: { itemId: "minecraft:chest", targetPos: placePos, dedupeKey: "hub-chest" },
          message: `Place crafted Hub Chest at (${placePos.x},${placePos.y},${placePos.z})`,
        });
        this.logger.info("queue", crafter.name, `Queued P10 Hub Chest placement at (${placePos.x},${placePos.y},${placePos.z})`);
      }
    }

    // 2b. Priority 12 — Full-Inventory / Harvest Dump Handler for Miners & Tree Fellers.
    // Decentralized: dumps are routed to the designated storage chest whose role owns the items.
    if (hubChest || this.storage.nodes(serverId).length > 0) {
      const allInvs = this.store.listInventories(serverId);
      for (const d of online) {
        if (d.name === crafter?.name || (d.fuel ?? 0) < 40) continue;
        const inv = allInvs.find((i) => i.ownerKey === `device:${d.name}`);
        if (!inv) continue;
        const isKeep = (name: string) => {
          const n = name.toLowerCase();
          return n === "minecraft:coal_block" || n === "minecraft:coal" || n === "minecraft:charcoal" || n.includes("sapling");
        };
        const dumpableSlots = inv.slots.filter((s) => !isKeep(s.name));
        const dumpableCount = dumpableSlots.reduce((a, b) => a + b.count, 0);
        const logCount = dumpableSlots.filter((s) => s.name.toLowerCase().includes("log")).reduce((a, b) => a + b.count, 0);
        const cobbleCount = dumpableSlots.filter((s) => s.name.toLowerCase() === "minecraft:cobblestone").reduce((a, b) => a + b.count, 0);

        const shouldDump = inv.slots.length >= 10 || logCount >= 32 || cobbleCount >= 128;
        const dedupeKey = `dump-${d.name}`;
        if (shouldDump && dumpableCount > 0 && !hasActiveOfType("dump-inventory", dedupeKey)) {
          this.store.enqueueTask({
            id: `task-dump-${d.name}-${Date.now()}`,
            serverId,
            type: "dump-inventory",
            priority: 12,
            requiredCap: null,
            payload: {
              targetWorker: d.name,
              chestPos: hubChest ? { x: hubChest.x, y: hubChest.y, z: hubChest.z } : null,
              mineThroughEscape: true,
              dedupeKey,
            },
            message: `Dump ${dumpableCount} items (${dumpableSlots.length} slots) from ${d.name} into Hub Chest`,
          });
          this.logger.info("logistics", d.name, `Queued P12 Hub Chest dump (${dumpableCount} items across ${dumpableSlots.length} slots)`);
        }
      }
    }

    // 2c. Priority 13 — Dynamic Hub Storage Expansion!
    // When existing Hub Chests reach >= 70% capacity (or 0 chests exist) and wood is available,
    // Crafty Turtle crafts & places a new chest (delegating P11 clear-block first if site is obstructed!).
    if (crafter?.pos && (crafter.fuel ?? 0) >= 20 && !hasActiveOfType("craft-item", "hub-storage-expand")) {
      const allInvs = this.store.listInventories(serverId);
      const hubChests = knownBlocks.filter((b) => b.blockId.includes("chest") && manhattan(b, crafter.pos!) <= 6);
      const hubChestInvs = allInvs.filter((i) =>
        i.ownerKind === "peripheral" && (i.ownerKey.includes(crafter.name) || (i.pos && manhattan(i.pos, crafter.pos!) <= 6)),
      );
      const totalCap = Math.max(27, hubChests.length * 27);
      const usedSlots = hubChestInvs.reduce((a, i) => a + i.slots.length, 0);
      const woodAtHub = [...hubChestInvs, ...allInvs.filter((i) => i.ownerKey === `device:${crafter.name}`)]
        .flatMap((i) => i.slots)
        .reduce((a, s) => {
          const n = s.name.toLowerCase();
          if (n.endsWith("_planks")) return a + s.count;
          if (n.endsWith("_log")) return a + s.count * 4;
          return a;
        }, 0);

      if ((hubChests.length === 0 || (usedSlots / totalCap >= 0.7 && hubChests.length < 6)) && woodAtHub >= 8) {
        const slot = this.findNextBuildSlot(serverId, crafter.pos, knownBlocks, "chest");
        if (slot) {
          const clearDeps = this.maybeEnqueueSiteClear(serverId, slot, hasActiveOfType);
          this.store.enqueueTask({
            id: `task-expand-chest-${Date.now()}`,
            serverId,
            type: "craft-item",
            priority: 13,
            requiredCap: "craft",
            deps: clearDeps,
            payload: {
              itemId: "minecraft:chest",
              placeAt: slot.pos,
              dedupeKey: "hub-storage-expand",
            },
            message: `Craft & place new Storage Chest at (${slot.pos.x},${slot.pos.y},${slot.pos.z}) (hub ${usedSlots}/${totalCap} slots)`,
          });
          this.logger.info("craft", crafter.name, `Queued P13 Storage Expansion Chest at (${slot.pos.x},${slot.pos.y},${slot.pos.z})`);
        }
      }
    }

    // 3. Priority 15/16 — Dynamic Furnace Bank (scales 1 -> 4 furnaces as smelting backlog grows!)
    if (crafter?.pos) {
      const allInvs = this.store.listInventories(serverId);
      const hubFurnaces = knownBlocks.filter((b) => b.blockId.includes("furnace") && manhattan(b, crafter.pos!) <= 6);
      const hubChestInv = allInvs.find((i) => i.ownerKey === `peripheral:${crafter.name}:front`);
      const crafterInv = allInvs.find((i) => i.ownerKey === `device:${crafter.name}`);
      const hubItems = [...(hubChestInv?.slots ?? []), ...(crafterInv?.slots ?? [])];

      const isSmeltable = (n: string) =>
        n === "minecraft:cobblestone" || n.includes("raw_iron") || n.includes("raw_copper") ||
        n.includes("raw_gold") || n.includes("raw_tin") || n === "minecraft:sand";
      const smeltBacklog = hubItems.filter((s) => isSmeltable(s.name.toLowerCase())).reduce((a, b) => a + b.count, 0);
      const desiredFurnaces = Math.min(4, Math.max(1, 1 + Math.floor(smeltBacklog / 64)));

      if (hubFurnaces.length < desiredFurnaces && !hasActiveOfType("craft-item", "hub-furnace")) {
        const slot = this.findNextBuildSlot(serverId, crafter.pos, knownBlocks, "furnace");
        const placeAt = slot?.pos ?? { x: crafter.pos.x - 1, y: crafter.pos.y, z: crafter.pos.z };
        const clearDeps = slot ? this.maybeEnqueueSiteClear(serverId, slot, hasActiveOfType) : [];
        const readyCobble = hubItems
          .filter((s) => s.name.toLowerCase() === "minecraft:cobblestone")
          .reduce((a, b) => a + b.count, 0);

        if (readyCobble >= 8) {
          this.store.enqueueTask({
            id: `task-craft-furnace-${Date.now()}`,
            serverId,
            type: "craft-item",
            priority: 16,
            requiredCap: "craft",
            deps: clearDeps,
            payload: {
              itemId: "minecraft:furnace",
              placeAt,
              dedupeKey: "hub-furnace",
            },
            message: `Craft & place Hub Furnace #${hubFurnaces.length + 1} at (${placeAt.x},${placeAt.y},${placeAt.z})`,
          });
          this.logger.info("queue", crafter.name, `Queued P16 Hub Furnace #${hubFurnaces.length + 1} (${readyCobble}x cobble at Hub, backlog=${smeltBacklog})`);
        } else {
          const minerWithCobble = online.find((d) => {
            const inv = allInvs.find((i) => i.ownerKey === `device:${d.name}`);
            const cobble = (inv?.slots ?? []).filter((s) => s.name === "minecraft:cobblestone").reduce((a, b) => a + b.count, 0);
            return cobble >= 8;
          });
          if (minerWithCobble && !hasActiveOfType("deliver-item", "cobble-for-furnace")) {
            const delId = `task-deliver-cobble-${Date.now()}`;
            const craftId = `task-craft-furnace-${Date.now()}`;
            const dropTarget = hubChest ? { x: hubChest.x, y: hubChest.y, z: hubChest.z } : crafter.pos;
            this.store.enqueueTask({
              id: delId,
              serverId,
              type: "deliver-item",
              priority: 15,
              requiredCap: "mine",
              payload: {
                itemMatch: "minecraft:cobblestone",
                count: 8,
                targetDevice: hubChest ? "Hub Chest" : crafter.name,
                targetPos: dropTarget,
                mineThroughEscape: true,
                dedupeKey: "cobble-for-furnace",
              },
              message: `Deliver 8x cobblestone to ${hubChest ? "Hub Chest" : crafter.name} for Hub Furnace`,
            });
            this.store.enqueueTask({
              id: craftId,
              serverId,
              type: "craft-item",
              priority: 16,
              requiredCap: "craft",
              deps: [delId, ...clearDeps],
              payload: {
                itemId: "minecraft:furnace",
                placeAt,
                dedupeKey: "hub-furnace",
              },
              message: `Craft & place Hub Furnace #${hubFurnaces.length + 1} next to ${crafter.name}`,
            });
            this.logger.info("queue", "swarm", `Queued DAG: ${minerWithCobble.name} deliver 8x cobble -> ${crafter.name} craft & place Hub Furnace`);
          }
        }
      }

      // 4. Priority 18 — Autonomous Smelting Batch (ores -> ingots, cobble -> stone, logs -> charcoal!)
      if (hubFurnaces.length > 0 && hubChest && smeltBacklog >= 8 && !hasActiveOfType("smelt-batch", "hub-smelt")) {
        const targetFurnace = hubFurnaces[0];
        this.store.enqueueTask({
          id: `task-smelt-batch-${Date.now()}`,
          serverId,
          type: "smelt-batch",
          priority: 18,
          requiredCap: "craft",
          payload: {
            chestPos: { x: hubChest.x, y: hubChest.y, z: hubChest.z },
            furnacePos: { x: targetFurnace.x, y: targetFurnace.y, z: targetFurnace.z },
            dedupeKey: "hub-smelt",
          },
          message: `Load & collect smelting batch at Hub Furnace (${targetFurnace.x},${targetFurnace.y},${targetFurnace.z})`,
        });
        this.logger.info("craft", crafter.name, `Queued P18 smelt-batch (${smeltBacklog} smeltable items in Hub Chest)`);
      }
    }
  }

  /** Work-stealing dispatcher: matches every idle online turtle to the highest-priority ready task. */
  async dispatchReadyTasks(serverId: string) {
    const now = Date.now();
    const online = this.store
      .listDevices()
      .filter((d) =>
        d.serverId === serverId &&
        d.kind === "turtle" &&
        d.frameId === "global" &&
        d.poseState === "healthy" &&
        this.registry.devices.has(d.name),
      );

    const ready = this.store
      .listTasks(serverId)
      .filter((t) => t.status === "pending" && t.retryAfter <= now && this.depsSatisfied(t))
      .sort((a, b) => a.priority - b.priority);

    for (const task of ready) {
      const candidates = online.filter((d) => {
        if (!this.isDeviceIdle(d.name)) return false;
        if (task.payload?.targetWorker && task.payload.targetWorker !== d.name) return false;
        if (task.payload?.targetDevice === d.name && task.type === "share-fuel") return false;
        if (task.requiredCap && !this.caps.get(d.name)?.has(task.requiredCap)) return false;
        // Require fuel for moving tasks
        if (task.type !== "craft-item" && (d.fuel ?? 0) < 20) return false;
        return true;
      });

      if (!candidates.length) continue;

      // Pick closest idle candidate to task targetPos
      const targetPos: Vec3 | undefined = task.payload?.targetPos;
      if (targetPos) {
        candidates.sort((a, b) =>
          (a.pos ? manhattan(a.pos, targetPos) : 9999) - (b.pos ? manhattan(b.pos, targetPos) : 9999),
        );
      }

      const worker = candidates[0];
      this.activeTasks.set(worker.name, task.id);
      this.store.updateTask(task.id, {
        status: "running",
        assignedTo: worker.name,
        attempts: task.attempts + 1,
        message: `Running on ${worker.name}…`,
      });
      this.logger.info("queue", worker.name, `Claimed P${task.priority} ${task.type}: ${task.message}`);

      // Execute asynchronously in parallel!
      this.executeTask(worker.name, task).finally(() => {
        this.activeTasks.delete(worker.name);
      });
    }
  }

  private async executeTask(device: string, task: FleetTask) {
    try {
      const rpc = (m: string, p: unknown[]) => this.navigator.callSafe(device, m, p, "queue");

      if (task.type === "share-fuel") {
        const targetPos: Vec3 = task.payload.targetPos;
        const targetDev: string = task.payload.targetDevice;
        let delivered = await this.navigator.deliverItemsToPos(
          device,
          targetPos,
          (n) => n === "minecraft:coal_block" || n === "minecraft:coal" || n === "minecraft:charcoal",
          task.payload.count ?? 2,
          "queue",
        );
        if (delivered <= 0) {
          // Wood fallback: share planks or logs when no coal is available!
          delivered = await this.navigator.deliverItemsToPos(
            device,
            targetPos,
            (n) => n.endsWith("_planks") || n.endsWith("_log") || n.endsWith("_wood"),
            Math.max(8, task.payload.count ?? 8),
            "queue",
          );
        }
        if (delivered <= 0) throw new Error(`${device} had no coal or wood fuel to share with ${targetDev}`);
        // Immediately tell the receiving turtle to burn the shared fuel!
        const newFuel = await this.navigator.refuelFromOwnInventory(targetDev, "queue", 5000);
        this.logger.info("fuel", targetDev, `Received ${delivered}x fuel from ${device} -> fuel now ${newFuel}`);
        this.store.updateTask(task.id, { status: "done", message: `Shared ${delivered}x fuel -> ${targetDev} (${newFuel} fuel)` });
        return;
      }

      if (task.type === "place-block") {
        const itemId: string = task.payload.itemId;
        const targetPos: Vec3 = task.payload.targetPos;
        await this.navigator.navigate(device, targetPos, { actor: "queue", goalTolerance: 1 });
        for (let s = 1; s <= 16; s++) {
          const [d] = (await rpc("turtle.getItemDetail", [s])) as [{ name?: string } | null];
          if (d?.name?.toLowerCase() === itemId.toLowerCase()) {
            await rpc("turtle.select", [s]);
            const [ok] = (await rpc("turtle.place", [])) as [boolean];
            if (!ok) throw new Error(`Failed to place ${itemId} at (${targetPos.x},${targetPos.y},${targetPos.z})`);
            this.store.upsertBlock({ serverId: task.serverId, x: targetPos.x, y: targetPos.y, z: targetPos.z, blockId: itemId, state: {} });
            this.registry.broadcastUi("block", { x: targetPos.x, y: targetPos.y, z: targetPos.z, blockId: itemId });
            if (task.payload.storageRole) {
              this.storage.register(task.serverId, targetPos, String(task.payload.storageRole), itemId);
              this.logger.info("system", device, `Designated ${itemId} at (${targetPos.x},${targetPos.y},${targetPos.z}) as ${task.payload.storageRole} storage`);
            }
            this.logger.info("craft", device, `Placed ${itemId} at (${targetPos.x},${targetPos.y},${targetPos.z})`);
            this.store.updateTask(task.id, { status: "done", message: `Placed ${itemId}` });
            return;
          }
        }
        throw new Error(`${device} no longer holds ${itemId}`);
      }

      if (task.type === "deliver-item") {
        const targetPos: Vec3 = task.payload.targetPos;
        const matchStr: string = task.payload.itemMatch;
        const count: number = task.payload.count ?? 8;
        // If underground, climb vertically first with mineThrough so miner cleanly escapes its shaft!
        const curPos = this.store.getDevice(device)?.pos;
        if (task.payload.mineThroughEscape && curPos && curPos.y < targetPos.y - 2) {
          this.logger.info("nav", device, `Climbing mine shaft from y=${curPos.y} to y=${targetPos.y}`);
          await this.navigator.navigate(device, { x: curPos.x, y: targetPos.y, z: curPos.z }, {
            actor: "queue",
            mineThrough: true,
          });
        }
        const delivered = await this.navigator.deliverItemsToPos(
          device,
          targetPos,
          (n) => n === matchStr.toLowerCase(),
          count,
          "queue",
        );
        if (delivered < count) throw new Error(`Only delivered ${delivered}/${count}x ${matchStr}`);
        this.logger.info("logistics", device, `Delivered ${delivered}x ${matchStr} to ${task.payload.targetDevice ?? "target"}`);
        this.store.updateTask(task.id, { status: "done", message: `Delivered ${delivered}x ${matchStr}` });
        return;
      }

      if (task.type === "dump-inventory") {
        let chestPos: Vec3 = task.payload.chestPos;
        // Decentralized storage: route the dump to the nearest chest whose role owns these items.
        const selfInv = this.store.listInventories(task.serverId).find((i) => i.ownerKey === `device:${device}`);
        const isKeepSlot = (n: string) => {
          const v = n.toLowerCase();
          return v === "minecraft:coal_block" || v === "minecraft:coal" || v === "minecraft:charcoal" || v.includes("sapling");
        };
        const dumpables = (selfInv?.slots ?? []).filter((s) => s.count > 0 && !isKeepSlot(s.name));
        const routedNode = dumpables.length
          ? this.storage.depositTarget(task.serverId, dumpables[0].name, this.store.getDevice(device)?.pos ?? null)
          : null;
        if (routedNode) chestPos = { x: routedNode.x, y: routedNode.y, z: routedNode.z };
        if (!chestPos) throw new Error("No designated storage chest available");
        const curPos = this.store.getDevice(device)?.pos;
        if (task.payload.mineThroughEscape && curPos && curPos.y < chestPos.y - 2) {
          this.logger.info("nav", device, `Climbing mine shaft from y=${curPos.y} to y=${chestPos.y} to dump inventory`);
          await this.navigator.navigate(device, { x: curPos.x, y: chestPos.y, z: curPos.z }, {
            actor: "queue",
            mineThrough: true,
          });
        }
        const isKeep = (n: string) =>
          n === "minecraft:coal_block" || n === "minecraft:coal" || n === "minecraft:charcoal" || n.includes("sapling");
        const dumped = await this.navigator.deliverItemsToPos(
          device,
          chestPos,
          (n) => !isKeep(n),
          1024,
          "queue",
        );
        this.logger.info("logistics", device, `Dumped ${dumped} items into Hub Chest at (${chestPos.x},${chestPos.y},${chestPos.z})`);
        this.store.updateTask(task.id, { status: "done", message: `Dumped ${dumped} items into Hub Chest` });
        return;
      }

      if (task.type === "clear-block") {
        const targetPos: Vec3 = task.payload.targetPos;
        await this.navigator.navigate(device, targetPos, { actor: "queue", goalTolerance: 1 });
        const cur = this.store.getDevice(device);
        if (!cur?.pos) throw new Error(`${device} lost position during clear-block`);
        const dy = targetPos.y - cur.pos.y;
        const digMethod = dy === 1 ? "turtle.digUp" : dy === -1 ? "turtle.digDown" : "turtle.dig";
        await rpc(digMethod, []);
        this.store.deleteBlock(task.serverId, targetPos.x, targetPos.y, targetPos.z);
        this.registry.broadcastUi("block_delete", { x: targetPos.x, y: targetPos.y, z: targetPos.z });
        this.logger.info("mine", device, `Cleared block at (${targetPos.x},${targetPos.y},${targetPos.z}) for Hub build`);
        this.store.updateTask(task.id, { status: "done", message: `Cleared (${targetPos.x},${targetPos.y},${targetPos.z})` });
        return;
      }

      if (task.type === "smelt-batch") {
        const chestPos: Vec3 = task.payload.chestPos;
        const furnacePos: Vec3 = task.payload.furnacePos;
        // 1. Navigate to Hub Chest and pull a batch of smeltable items + fuel
        await this.navigator.navigate(device, chestPos, { actor: "queue", goalTolerance: 1 });
        for (let i = 0; i < 4; i++) {
          const [ok] = (await rpc("turtle.suck", [8]).catch(() => [false])) as [boolean];
          if (!ok) break;
        }
        // 2. Load smeltable items into TOP of furnace (furnacePos.y + 1 -> dropDown)
        const isSmelt = (n: string) =>
          n === "minecraft:cobblestone" || n.includes("raw_iron") || n.includes("raw_copper") ||
          n.includes("raw_gold") || n.includes("raw_tin") || n === "minecraft:sand";
        const loadedIn = await this.navigator.deliverItemsToPos(device, furnacePos, isSmelt, 16, "queue").catch(() => 0);
        // 3. Load fuel into side of furnace (coal/charcoal/planks)
        const isFuel = (n: string) =>
          n === "minecraft:coal" || n === "minecraft:charcoal" || n.endsWith("_planks");
        const loadedFuel = await this.navigator.deliverItemsToPos(device, furnacePos, isFuel, 4, "queue").catch(() => 0);
        // 4. Collect any finished smelted output from furnace & return to Hub Chest
        await rpc("turtle.suck", [64]).catch(() => null);
        await this.navigator.deliverItemsToPos(device, chestPos, () => true, 256, "queue").catch(() => 0);
        this.logger.info("craft", device, `Smelt batch: loaded ${loadedIn} input + ${loadedFuel} fuel at (${furnacePos.x},${furnacePos.y},${furnacePos.z})`);
        this.store.updateTask(task.id, { status: "done", message: `Loaded ${loadedIn} input + ${loadedFuel} fuel` });
        return;
      }

      if (task.type === "craft-item") {
        const itemId: string = task.payload.itemId;
        const recipe = recipeForOutput(itemId);
        if (!recipe) throw new Error(`No recipe registered for ${itemId}`);

        // Pull the recipe inputs from the chest in front when the crafter is short.
        for (const input of recipe.inputs) {
          let held = await this.navigator.countTurtleItems(device, input.match, "queue");
          for (let tries = 0; tries < 6 && held < input.count; tries++) {
            const [sucked] = (await rpc("turtle.suck", [input.count - held]).catch(() => [false])) as [boolean];
            if (!sucked) break;
            held = await this.navigator.countTurtleItems(device, input.match, "queue");
          }
        }

        let ok = false;
        switch (itemId.toLowerCase()) {
          case "minecraft:furnace": ok = await craftFurnace(rpc); break;
          case "minecraft:chest": ok = await craftChest(rpc); break;
          case "minecraft:oak_planks": ok = await craftPlanks(rpc, recipe.inputs[0]?.count ?? 2); break;
          case "minecraft:stick": ok = await craftSticks(rpc); break;
          case "minecraft:crafting_table": ok = await craftCraftingTable(rpc); break;
          case "minecraft:coal_block": ok = await craftFuelBlock(rpc); break;
          default: throw new Error(`No craft executor for ${itemId}`);
        }
        if (!ok) throw new Error(`Crafting ${itemId} returned false`);
        this.logger.info("craft", device, `Crafted ${itemId}!`);
        if (task.payload.placeAt && (this.store.getDevice(device)?.fuel ?? 0) >= 10) {
          const p: Vec3 = task.payload.placeAt;
          await this.navigator.navigate(device, p, { actor: "queue", goalTolerance: 1 }).catch(() => null);
          for (let s = 1; s <= 16; s++) {
            const [d] = (await rpc("turtle.getItemDetail", [s])) as [{ name?: string } | null];
            if (d?.name?.toLowerCase() === itemId.toLowerCase()) {
              await rpc("turtle.select", [s]);
              const [placed] = (await rpc("turtle.place", [])) as [boolean];
              if (placed) {
                this.store.upsertBlock({ serverId: task.serverId, x: p.x, y: p.y, z: p.z, blockId: itemId, state: {} });
                this.registry.broadcastUi("block", { x: p.x, y: p.y, z: p.z, blockId: itemId });
                if (task.payload.storageRole) {
                  this.storage.register(task.serverId, p, String(task.payload.storageRole), itemId);
                  this.logger.info("system", device, `Designated ${itemId} at (${p.x},${p.y},${p.z}) as ${task.payload.storageRole} storage`);
                }
              }
              break;
            }
          }
        }
        this.store.updateTask(task.id, { status: "done", message: `Crafted ${itemId}` });
        return;
      }

      if (task.type === "gather-item") {
        const mode = String(task.payload.gather ?? "mine");
        const dev = this.store.getDevice(device);
        const center = dev?.pos ?? { x: 0, y: 0, z: 0 };
        if (mode === "fell") {
          await this.navigator.runForestry(device, { actor: "queue", center, radius: 10, continuous: false });
        } else {
          const label = String(task.payload.itemLabel ?? "").toLowerCase();
          const oreLike = /(iron|copper|gold|redstone|diamond|emerald|lapis|quartz|coal)/.test(label);
          if (oreLike) {
            await this.navigator.mineKnownOres(device, { actor: "queue", maxOres: 8, mineThrough: true, veinScan: true });
          } else {
            await this.navigator.runStripMine(device, { actor: "queue", length: 8, branches: 2 });
          }
        }
        this.store.updateTask(task.id, { status: "done", message: `Gathered ${task.payload.itemLabel ?? mode}` });
        return;
      }

      if (task.type === "designate-storage") {
        const pos: Vec3 = task.payload.pos;
        const role = String(task.payload.role ?? "misc");
        const isContainer = (n: string) => /chest|barrel|shulker|drawer|crate|vault/.test(n.toLowerCase());
        // The requested cell is only approximate: the turtle finds the real container adjacent to it
        // and registers the cell IT sees, so the node is consistent with the registering turtle.
        await this.navigator.navigate(device, pos, { actor: "queue", goalTolerance: 2 }).catch(() => null);
        const check = async (method: string, dx: number, dy: number, dz: number): Promise<{ pos: Vec3; name: string } | null> => {
          const [has, detail] = (await rpc(method, [])) as [boolean, { name?: string }?];
          const cur = this.store.getDevice(device);
          if (!has || !detail?.name || !cur?.pos || !isContainer(detail.name)) return null;
          return { pos: { x: cur.pos.x + dx, y: cur.pos.y + dy, z: cur.pos.z + dz }, name: detail.name };
        };
        let found = await check("turtle.inspectDown", 0, -1, 0);
        if (!found) found = await check("turtle.inspectUp", 0, 1, 0);
        const deltas: Record<string, Vec3> = {
          north: { x: 0, y: 0, z: -1 }, south: { x: 0, y: 0, z: 1 }, east: { x: 1, y: 0, z: 0 }, west: { x: -1, y: 0, z: 0 },
        };
        const order: Array<"north" | "east" | "south" | "west"> = ["north", "east", "south", "west"];
        let facing = (this.store.getDevice(device)?.facing ?? "north") as "north" | "east" | "south" | "west";
        for (let i = 0; i < 4 && !found; i++) {
          const d = deltas[facing] ?? deltas.north;
          found = await check("turtle.inspect", d.x, 0, d.z);
          if (found) break;
          const [ok] = (await rpc("turtle.turnRight", [])) as [boolean];
          if (!ok) break;
          facing = order[(order.indexOf(facing) + 1) % 4];
          this.store.updateDeviceTelemetry(device, { facing });
        }
        if (!found) throw new Error(`No container found within 2 blocks of (${pos.x},${pos.y},${pos.z})`);
        this.storage.register(task.serverId, found.pos, role, found.name);
        this.logger.info("system", device, `Designated ${found.name} at (${found.pos.x},${found.pos.y},${found.pos.z}) as ${role} storage`);
        this.store.updateTask(task.id, { status: "done", message: `Designated ${role} storage at (${found.pos.x},${found.pos.y},${found.pos.z})` });
        return;
      }

      if (task.type === "sort-inventory") {
        const serverId = task.serverId;
        const dev = this.store.getDevice(device);
        const inv = this.store.listInventories(serverId).find((i) => i.ownerKey === `device:${device}`);
        const slots = (inv?.slots ?? []).filter((sl) => sl.count > 0);
        if (!slots.length) {
          this.store.updateTask(task.id, { status: "done", message: "Nothing to sort" });
          return;
        }
        let deposited = 0;
        for (const role of STORAGE_ROLES) {
          const names = new Set(slots.filter((sl) => storageRoleForItem(sl.name) === role).map((sl) => sl.name.toLowerCase()));
          if (!names.size) continue;
          const node = this.storage.depositTarget(serverId, [...names][0], dev?.pos ?? null);
          if (!node) continue;
          const n = await this.navigator.deliverItemsToPos(
            device,
            { x: node.x, y: node.y, z: node.z },
            (name) => names.has(name.toLowerCase()),
            1024,
            "queue",
          );
          deposited += n;
        }
        this.store.updateTask(task.id, { status: "done", message: `Sorted ${deposited} items into storage` });
        return;
      }

      this.store.updateTask(task.id, { status: "done", message: "Completed" });
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      const attempts = task.attempts + 1;
      const backoffSec = Math.min(300, 30 * Math.pow(2, attempts - 1));
      const giveUp = attempts >= task.maxAttempts;
      this.store.updateTask(task.id, {
        status: giveUp ? "failed" : "pending",
        assignedTo: null,
        retryAfter: Date.now() + backoffSec * 1000,
        message: `${msg} (backoff ${backoffSec}s)`,
      });
      this.logger.warn("queue", device, `Task ${task.type} failed: ${msg}`);
    }
  }
}
