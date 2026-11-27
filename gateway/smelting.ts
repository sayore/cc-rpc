import { fuelValueOfItem } from "./fuel";
import type { TurtleNavigator } from "./navigator";
import type { Vec3 } from "./pathfinding";
import type { Store } from "./store";

export interface SmeltRecipe {
  inputMatch: (name: string) => boolean;
  outputId: string;
  cookTimeSec: number;
}

export const SMELT_RECIPES: Record<string, SmeltRecipe> = {
  "minecraft:stone": {
    inputMatch: (n) => n === "minecraft:cobblestone",
    outputId: "minecraft:stone",
    cookTimeSec: 10,
  },
  "minecraft:iron_ingot": {
    inputMatch: (n) => n === "minecraft:raw_iron" || n === "minecraft:iron_ore" || n === "minecraft:deepslate_iron_ore",
    outputId: "minecraft:iron_ingot",
    cookTimeSec: 10,
  },
  "minecraft:glass": {
    inputMatch: (n) => n === "minecraft:sand" || n === "minecraft:red_sand",
    outputId: "minecraft:glass",
    cookTimeSec: 10,
  },
  "minecraft:charcoal": {
    inputMatch: (n) => n.endsWith("_log"),
    outputId: "minecraft:charcoal",
    cookTimeSec: 10,
  },
};

export interface SmeltJob {
  id: string;
  serverId: string;
  device: string;
  furnacePos: Vec3;
  outputId: string;
  count: number;
  status: "loading" | "cooking" | "collected" | "failed";
  readyAt: number;
  message: string;
}

/**
 * Multi-recipe Furnace Smelting Scheduler (cobble->stone, raw_iron->iron_ingot, sand->glass, logs->charcoal).
 * Feeds input into top (y+1), fuel into side (x+1), tracks cook ETA, and collects output from bottom (y-1).
 */
export class SmeltingScheduler {
  private jobs: SmeltJob[] = [];

  constructor(private store: Store, private navigator: TurtleNavigator) {
    const saved = this.store.getState<SmeltJob[]>("smelt_jobs");
    if (Array.isArray(saved)) this.jobs = saved;
  }

  private persist() {
    this.store.setState("smelt_jobs", this.jobs.slice(0, 30));
  }

  listJobs(): SmeltJob[] {
    return [...this.jobs];
  }

  async startSmelt(opts: {
    device: string;
    outputId: string;
    count?: number;
    furnacePos?: Vec3;
    waitAndCollect?: boolean;
    actor: string;
  }): Promise<SmeltJob> {
    const dev = this.store.getDevice(opts.device);
    if (!dev) throw new Error(`device ${opts.device} not found`);
    const recipe = SMELT_RECIPES[opts.outputId.toLowerCase()];
    if (!recipe) throw new Error(`Unsupported smelt output: ${opts.outputId}`);

    const furnace = opts.furnacePos ?? this.store.listBlocks(dev.serverId).find((b) => b.blockId.includes("furnace"));
    if (!furnace) throw new Error("No furnace found in 3D world map");
    const fPos: Vec3 = { x: furnace.x, y: furnace.y, z: furnace.z };

    const haveInput = await this.navigator.countTurtleItems(opts.device, recipe.inputMatch, opts.actor);
    const count = Math.min(opts.count ?? haveInput, haveInput);
    if (count <= 0) throw new Error(`${opts.device} has no input items to smelt ${opts.outputId}`);

    const job: SmeltJob = {
      id: `smelt-${Date.now()}`,
      serverId: dev.serverId,
      device: opts.device,
      furnacePos: fPos,
      outputId: recipe.outputId,
      count,
      status: "loading",
      readyAt: Date.now() + count * recipe.cookTimeSec * 1000,
      message: `Loading ${count}x input into furnace top…`,
    };
    this.jobs.unshift(job);
    this.persist();

    try {
      // 1. Load input into furnace TOP (y + 1)
      await this.navigator.deliverItemsToPos(
        opts.device,
        fPos,
        recipe.inputMatch,
        count,
        opts.actor,
      );

      // 2. Load fuel into furnace SIDE (x + 1) if turtle carries coal/charcoal
      const fuelNeeded = Math.max(1, Math.ceil(count / 8));
      await this.navigator.deliverItemsToPos(
        opts.device,
        { x: fPos.x, y: fPos.y, z: fPos.z },
        (n) => fuelValueOfItem(n) > 0,
        fuelNeeded,
        opts.actor,
      ).catch(() => 0);

      job.status = "cooking";
      job.readyAt = Date.now() + count * recipe.cookTimeSec * 1000;
      job.message = `Cooking ${count}x ${recipe.outputId} (~${count * recipe.cookTimeSec}s)`;
      this.persist();

      if (opts.waitAndCollect) {
        const waitMs = Math.max(0, job.readyAt - Date.now());
        if (waitMs > 0) await Bun.sleep(Math.min(waitMs, 60_000));
        await this.collectSmelt(job.id, opts.actor);
      }
    } catch (err: any) {
      job.status = "failed";
      job.message = err?.message ?? String(err);
      this.persist();
    }
    return job;
  }

  async collectSmelt(jobId: string, actor: string): Promise<SmeltJob> {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`smelt job ${jobId} not found`);
    const below: Vec3 = { x: job.furnacePos.x, y: job.furnacePos.y - 1, z: job.furnacePos.z };
    await this.navigator.navigate(job.device, below, { actor });
    await this.navigator.callSafe(job.device, "turtle.suckUp", [], actor);
    job.status = "collected";
    job.message = `Collected ${job.outputId} from furnace`;
    this.persist();
    return job;
  }
}
