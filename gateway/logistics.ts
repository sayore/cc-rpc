import { craftChest, craftFuelBlock, craftFurnace, craftPlanks } from "./crafting";
import { FUEL_SAFETY_BUFFER, fuelValueOfItem } from "./fuel";
import type { TurtleNavigator } from "./navigator";
import { manhattan, type Vec3 } from "./pathfinding";
import type { LogisticsOrder, Store } from "./store";

interface RecipeSpec {
  ingredientLabel: string;
  matchIngredient: (name: string) => boolean;
  ingredientCount: number;
  gathererRole: "miner" | "lumberjack";
  /** True for drive/energy infrastructure (furnace, coal_block, chest) that unlocks more fuel. */
  isDrivePriority?: boolean;
  craft: (rpc: (m: string, p: unknown[]) => Promise<unknown[]>) => Promise<boolean>;
}

const RECIPES: Record<string, RecipeSpec> = {
  "minecraft:furnace": {
    ingredientLabel: "minecraft:cobblestone",
    matchIngredient: (n) => n === "minecraft:cobblestone" || n === "minecraft:cobbled_deepslate",
    ingredientCount: 8,
    gathererRole: "miner",
    isDrivePriority: true,
    craft: craftFurnace,
  },
  "minecraft:chest": {
    ingredientLabel: "*_log or *_planks",
    matchIngredient: (n) => n.endsWith("_log") || n.endsWith("_planks"),
    ingredientCount: 2, // 2 logs -> 8 planks -> 1 chest
    gathererRole: "lumberjack",
    isDrivePriority: true,
    craft: craftChest,
  },
  "minecraft:oak_planks": {
    ingredientLabel: "*_log",
    matchIngredient: (n) => n.endsWith("_log"),
    ingredientCount: 2,
    gathererRole: "lumberjack",
    craft: (rpc) => craftPlanks(rpc, 2),
  },
  "minecraft:coal_block": {
    ingredientLabel: "minecraft:coal",
    matchIngredient: (n) => n === "minecraft:coal" || n === "minecraft:charcoal",
    ingredientCount: 9,
    gathererRole: "miner",
    isDrivePriority: true,
    craft: craftFuelBlock,
  },
};

export interface OrderCostEstimate {
  estimatedSteps: number;
  requiredFuelBudget: number;
  availableFuel: number;
  affordable: boolean;
  reason?: string;
}

/**
 * Coordinates multi-turtle supply chains with:
 * - Idle-first turtle selection ("wer hat gerade nichts zu tun")
 * - Fuel-budget & energy-economy gate (steps * 1.5 + safety buffer; protects wood/coal drive reserve)
 * - Stationary crafter fallback & midpoint rendezvous
 */
export class LogisticsCoordinator {
  constructor(private store: Store, private navigator: TurtleNavigator) {}

  /** Computes burned fuel + carried coal/charcoal/coal_block fuel for a turtle. */
  getTotalAvailableFuel(serverId: string, deviceName: string): number {
    const dev = this.store.getDevice(deviceName);
    const burned = dev?.fuel ?? 0;
    const inv = this.store.listInventories(serverId).find((i) => i.ownerKey === `device:${deviceName}`);
    const carried = (inv?.slots ?? []).reduce((sum, s) => sum + fuelValueOfItem(s.name) * s.count, 0);
    return burned + carried;
  }

  /** Estimates step cost + overhead fuel budget before committing turtles to an order. */
  estimateOrderCost(opts: {
    serverId: string;
    gathererName: string | null;
    crafterName: string;
    requesterName: string;
    isDrivePriority: boolean;
  }): OrderCostEstimate {
    const crafterPos = this.store.getDevice(opts.crafterName)?.pos;
    const gathererPos = opts.gathererName ? this.store.getDevice(opts.gathererName)?.pos : null;
    const reqPos = this.store.getDevice(opts.requesterName)?.pos;

    let steps = 12; // base crafting/maneuvering overhead
    if (gathererPos && crafterPos) steps += manhattan(gathererPos, crafterPos);
    if (reqPos && crafterPos && opts.requesterName !== opts.crafterName) steps += manhattan(crafterPos, reqPos);

    // Non-drive orders require generous 1.5x overhead + 240 safety buffer;
    // Drive-priority orders (furnace/coal/chest) require 1.25x + 60 so the fleet can bootstrap energy!
    const requiredFuelBudget = opts.isDrivePriority
      ? Math.ceil(steps * 1.25) + 60
      : Math.ceil(steps * 1.5) + FUEL_SAFETY_BUFFER;

    const movingDevice = opts.gathererName ?? opts.requesterName;
    const availableFuel = this.getTotalAvailableFuel(opts.serverId, movingDevice);
    const affordable = availableFuel >= requiredFuelBudget;

    return {
      estimatedSteps: steps,
      requiredFuelBudget,
      availableFuel,
      affordable,
      reason: affordable
        ? undefined
        : `Insufficient fuel budget on ${movingDevice}: need ${requiredFuelBudget} fuel (~${steps} steps + overhead), have ${availableFuel} — gather wood/coal first!`,
    };
  }

  /** Picks the best IDLE turtle for a role (falling back to busy only if no idle turtle matches). */
  private pickDevice(serverId: string, role: "crafter" | "miner" | "lumberjack", explicit?: string, nearPos?: Vec3 | null): string | null {
    if (explicit) return explicit;
    const all = this.store.listDevices().filter((d) => d.serverId === serverId && d.kind === "turtle");
    const matcher = role === "crafter"
      ? (n: string) => /craft/i.test(n)
      : role === "lumberjack"
        ? (n: string) => /log|wood|fell|tree/i.test(n)
        : (n: string) => /mine|first|dig/i.test(n);

    const matching = all.filter((d) => matcher(d.name));
    const pool = matching.length ? matching : all;

    // Sort: 1) idle before busy, 2) highest available fuel, 3) closest to nearPos
    pool.sort((a, b) => {
      const aBusy = this.navigator.isBusy(a.name) ? 1 : 0;
      const bBusy = this.navigator.isBusy(b.name) ? 1 : 0;
      if (aBusy !== bBusy) return aBusy - bBusy;
      if (nearPos && a.pos && b.pos) {
        const dDiff = manhattan(a.pos, nearPos) - manhattan(b.pos, nearPos);
        if (dDiff !== 0) return dDiff;
      }
      return this.getTotalAvailableFuel(serverId, b.name) - this.getTotalAvailableFuel(serverId, a.name);
    });
    return pool[0]?.name ?? null;
  }

  /**
   * Creates and executes a supply-chain order:
   * 1. Checks if Crafter already has the requested item.
   * 2. Otherwise gathers missing ingredients (e.g. 8x cobblestone from Miner, or logs from Lumberjack)
   *    and delivers them directly into Crafter's inventory (or Hub Chest) via `turtle.drop()`.
   * 3. Runs the 3x3 crafting recipe on Crafter (`craftFurnace`, `craftChest`, etc.).
   * 4. Delivers the finished item to Requester (or places a Hub Chest beside Crafter if requested).
   */
  async runOrder(opts: {
    serverId?: string;
    requester: string;
    itemId: string;
    count?: number;
    crafter?: string;
    miner?: string;
    actor: string;
  }): Promise<LogisticsOrder> {
    const reqDev = this.store.getDevice(opts.requester);
    const serverId = opts.serverId ?? reqDev?.serverId ?? "default";
    const count = Math.max(1, opts.count ?? 1);
    const itemId = opts.itemId.toLowerCase();
    const recipe = RECIPES[itemId];

    const crafterName = this.pickDevice(serverId, "crafter", opts.crafter);
    const gathererName = this.pickDevice(
      serverId,
      recipe?.gathererRole ?? "miner",
      opts.miner,
    );

    const id = `ord-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const order = this.store.createOrder({
      id,
      serverId,
      requester: opts.requester,
      itemId,
      count,
      assignedMiner: gathererName,
      assignedCrafter: crafterName,
      message: "Starting logistics order…",
    });

    try {
      if (!recipe) {
        throw new Error(`No crafting recipe registered for ${itemId}`);
      }
      if (!crafterName) {
        throw new Error("No crafty turtle found in this server namespace");
      }
      const crafterDev = this.store.getDevice(crafterName);
      if (!crafterDev?.pos) {
        throw new Error(`Crafter ${crafterName} has no known 3D position yet — set its position or scan it first!`);
      }

      // Fuel-Budget & Energy-Economy Gate: reject/defer if we can't afford the steps + overhead
      const cost = this.estimateOrderCost({
        serverId,
        gathererName,
        crafterName,
        requesterName: opts.requester,
        isDrivePriority: Boolean(recipe.isDrivePriority),
      });
      if (!cost.affordable) {
        throw new Error(cost.reason ?? "Order exceeds available fuel budget");
      }

      const crafterCanMove = (crafterDev.fuel ?? 0) > 20;
      const crafterRpc = (m: string, p: unknown[]) => this.navigator.callSafe(crafterName, m, p, opts.actor);

      // 1. Check how many of the target item Crafter already has
      let readyCount = await this.navigator.countTurtleItems(crafterName, (n) => n === itemId, opts.actor);

      // 2. If Crafter needs to craft more, ensure ingredients are delivered into Crafter
      while (readyCount < count) {
        const haveIng = await this.navigator.countTurtleItems(crafterName, recipe.matchIngredient, opts.actor);
        const missingIng = Math.max(0, recipe.ingredientCount - haveIng);

        if (missingIng > 0) {
          if (!gathererName) {
            throw new Error(`Missing ${missingIng}x ${recipe.ingredientLabel} and no ${recipe.gathererRole} turtle available`);
          }
          const gathererDev = this.store.getDevice(gathererName);
          const curCrafterPos = this.store.getDevice(crafterName)?.pos ?? crafterDev.pos;

          const gathererHas = await this.navigator.countTurtleItems(gathererName, recipe.matchIngredient, opts.actor);
          if (gathererHas < missingIng) {
            this.store.updateOrder(id, {
              status: "gathering",
              message: `${gathererName} gathering ${missingIng}x ${recipe.ingredientLabel}…`,
            });
            if (recipe.gathererRole === "miner") {
              await this.navigator.runStripMine(gathererName, { actor: opts.actor, length: 6, branches: 1 });
            }
          }

          // If BOTH can move and are > 6 blocks apart, meet halfway (Rendezvous)!
          let handoffPos: Vec3 = curCrafterPos;
          const freshGathererPos = this.store.getDevice(gathererName)?.pos ?? gathererDev?.pos;
          if (crafterCanMove && freshGathererPos && manhattan(freshGathererPos, curCrafterPos) > 6) {
            const mid: Vec3 = {
              x: Math.round((freshGathererPos.x + curCrafterPos.x) / 2),
              y: Math.max(freshGathererPos.y, curCrafterPos.y),
              z: Math.round((freshGathererPos.z + curCrafterPos.z) / 2),
            };
            this.store.updateOrder(id, {
              status: "gathering",
              message: `Rendezvous at (${mid.x},${mid.y},${mid.z}): ${gathererName} & ${crafterName} meeting halfway…`,
            });
            await Promise.all([
              this.navigator.navigate(crafterName, mid, { actor: opts.actor }).catch(() => null),
              this.navigator.navigate(gathererName, mid, { actor: opts.actor, goalTolerance: 1 }).catch(() => null),
            ]);
            handoffPos = this.store.getDevice(crafterName)?.pos ?? curCrafterPos;
          } else {
            this.store.updateOrder(id, {
              status: "gathering",
              message: `${gathererName} delivering ${missingIng}x ${recipe.ingredientLabel} to ${crafterName}${crafterCanMove ? "" : " (stationary)"}…`,
            });
          }

          const delivered = await this.navigator.deliverItemsToPos(
            gathererName,
            handoffPos,
            recipe.matchIngredient,
            missingIng,
            opts.actor,
          );
          if (delivered < missingIng) {
            throw new Error(
              `${gathererName} only had ${delivered}/${missingIng}x ${recipe.ingredientLabel} to deliver to ${crafterName}`,
            );
          }
        }

        // 3. Craft the item on Crafter!
        this.store.updateOrder(id, {
          status: "crafting",
          message: `${crafterName} crafting ${itemId}…`,
        });
        const crafted = await recipe.craft(crafterRpc);
        if (!crafted) {
          throw new Error(`${crafterName} failed to craft ${itemId} (check Crafting Table upgrade & free stash slots)`);
        }
        readyCount = await this.navigator.countTurtleItems(crafterName, (n) => n === itemId, opts.actor);
      }

      // 4. Deliver finished item to requester (either Crafter delivers, or Requester comes to stationary Crafter!)
      const targetDev = this.store.getDevice(opts.requester);
      const latestCrafterPos = this.store.getDevice(crafterName)?.pos ?? crafterDev.pos;
      if (targetDev && targetDev.name !== crafterName && targetDev.pos) {
        if (crafterCanMove) {
          this.store.updateOrder(id, {
            status: "delivering",
            message: `${crafterName} delivering ${count}x ${itemId} to ${targetDev.name}…`,
          });
          await this.navigator.deliverItemsToPos(
            crafterName,
            targetDev.pos,
            (n) => n === itemId,
            count,
            opts.actor,
          );
        } else {
          // Stationary crafter: requester flies next to crafter and crafter drops the item into requester!
          this.store.updateOrder(id, {
            status: "delivering",
            message: `${targetDev.name} picking up ${count}x ${itemId} from stationary ${crafterName}…`,
          });
          await this.navigator.navigate(targetDev.name, latestCrafterPos, { actor: opts.actor, goalTolerance: 1 });
          const reqNow = this.store.getDevice(targetDev.name)?.pos;
          if (reqNow) {
            await this.navigator.deliverItemsToPos(crafterName, reqNow, (n) => n === itemId, count, opts.actor);
          }
        }
      }

      this.store.updateOrder(id, {
        status: "done",
        message: `Delivered ${count}x ${itemId} to ${opts.requester}`,
      });
    } catch (err: any) {
      this.store.updateOrder(id, {
        status: "failed",
        message: err?.message ?? String(err),
      });
      this.navigator.reportAlert(opts.requester, "error", `logistics_${itemId}`, `Order ${itemId} failed: ${err?.message ?? err}`);
    }

    return this.store.getOrder(id)!;
  }
}
