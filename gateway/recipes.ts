/**
 * Declarative crafting recipes + on-demand planner.
 *
 * The planner turns "I need N of X" into an ordered task DAG of gather -> craft -> deliver steps
 * that ride the existing priority queue. It deliberately mirrors the recipe functions available to
 * the Crafty Turtle in `crafting.ts`; anything outside this table is reported as a shortfall instead
 * of being silently mis-crafted.
 */

export interface RecipeInput {
  label: string;
  match: (name: string) => boolean;
  count: number;
  /** How a raw input is gathered when it has no recipe: chop logs or mine cobble/ore. */
  gather?: "fell" | "mine";
}

export interface RecipeSpec {
  output: string;
  /** Items produced per successful craft execution. */
  count: number;
  inputs: RecipeInput[];
  priority?: number;
}

const isPlanks = (n: string) => n.endsWith("_planks");
const isLog = (n: string) => n.endsWith("_log");
const isCobble = (n: string) => n === "minecraft:cobblestone" || n === "minecraft:cobbled_deepslate" || n === "minecraft:stone";
const isCoal = (n: string) => n === "minecraft:coal" || n === "minecraft:charcoal";

export const RECIPES: Record<string, RecipeSpec> = {
  "minecraft:oak_planks": {
    output: "minecraft:oak_planks",
    count: 8,
    inputs: [{ label: "*_log", match: isLog, count: 2, gather: "fell" }],
    priority: 16,
  },
  "minecraft:stick": {
    output: "minecraft:stick",
    count: 4,
    inputs: [{ label: "*_planks", match: isPlanks, count: 2 }],
    priority: 16,
  },
  "minecraft:crafting_table": {
    output: "minecraft:crafting_table",
    count: 1,
    inputs: [{ label: "*_planks", match: isPlanks, count: 4 }],
    priority: 16,
  },
  "minecraft:chest": {
    output: "minecraft:chest",
    count: 1,
    inputs: [{ label: "*_planks", match: isPlanks, count: 8 }],
    priority: 13,
  },
  "minecraft:furnace": {
    output: "minecraft:furnace",
    count: 1,
    inputs: [{ label: "minecraft:cobblestone", match: isCobble, count: 8, gather: "mine" }],
    priority: 13,
  },
  "minecraft:coal_block": {
    output: "minecraft:coal_block",
    count: 1,
    inputs: [{ label: "minecraft:coal|charcoal", match: isCoal, count: 9, gather: "mine" }],
    priority: 13,
  },
};

export function recipeForOutput(itemId: string): RecipeSpec | null {
  return RECIPES[itemId.toLowerCase()] ?? null;
}

export function recipeForMatch(match: (name: string) => boolean): RecipeSpec | null {
  for (const spec of Object.values(RECIPES)) {
    if (match(spec.output.toLowerCase())) return spec;
  }
  return null;
}

const RAW_GATHER: Array<{ match: (name: string) => boolean; gather: "fell" | "mine" }> = [
  { match: (n) => n.endsWith("_log") || n.endsWith("_wood"), gather: "fell" },
  {
    match: (n) =>
      /(cobble|stone|deepslate|sand|gravel|dirt|clay|terracotta|coal|iron|copper|redstone|diamond|emerald|gold|lapis|quartz)/.test(n),
    gather: "mine",
  },
];

/** How to obtain a raw item that has no recipe (or null when the fleet cannot gather it). */
export function gatherForItem(itemId: string): "fell" | "mine" | null {
  const n = itemId.toLowerCase();
  for (const g of RAW_GATHER) if (g.match(n)) return g.gather;
  return null;
}

export type RequestStepKind = "gather" | "craft" | "deliver";

export interface RequestStep {
  /** Stable id, used for DAG dependencies between spawned tasks. */
  id: string;
  kind: RequestStepKind;
  /** Output item for crafts, description for gathers/deliveries. */
  subject: string;
  count: number;
  requiresCap: "mine" | "fell" | "craft" | null;
  deps: string[];
  note: string;
  payload?: Record<string, unknown>;
}

export interface RequestPlan {
  itemId: string;
  count: number;
  /** Items already present before any work is scheduled. */
  stock: number;
  steps: RequestStep[];
  shortfall: Array<{ item: string; count: number; gather?: "fell" | "mine" }>;
}

export interface PlanOptions {
  itemId: string;
  count: number;
  /** Counts matching items across all known inventories (turtles + chests). */
  stockOf: (match: (name: string) => boolean) => number;
  /** Where the crafted result should end up (omit to keep it on the crafter). */
  deliverTo?: { x: number; y: number; z: number } | null;
  /** Prefix for generated step ids (usually the request id). */
  idPrefix?: string;
  maxDepth?: number;
}

/**
 * Plans an on-demand item request. Recipes are expanded depth-first; raw inputs without a recipe
 * become gather steps for a feller/miner (claimed by capability through queue dispatch).
 */
export function planItemRequest(opts: PlanOptions): RequestPlan {
  const prefix = opts.idPrefix ?? "req";
  const stockOf = opts.stockOf;
  const maxDepth = opts.maxDepth ?? 4;
  const steps: RequestStep[] = [];
  const shortfall: RequestPlan["shortfall"] = [];
  let seq = 0;
  const nextId = (kind: string) => `${prefix}-${kind}-${++seq}`;

  const requestedStock = stockOf((n) => n === opts.itemId.toLowerCase());

  const expand = (itemId: string, amount: number, depth: number): string[] => {
    const id = itemId.toLowerCase();
    const spec = recipeForOutput(id);
    if (!spec) {
      // Raw material with no recipe: schedule a dedicated gather step when we know how to obtain it.
      const have = stockOf((n) => n === id);
      const missing = Math.max(0, amount - have);
      if (missing === 0) return [];
      const how = gatherForItem(id);
      if (how) {
        const gid = nextId("gather");
        steps.push({
          id: gid,
          kind: "gather",
          subject: itemId,
          count: missing,
          requiresCap: how,
          deps: [],
          note: `Gather ${missing}x ${itemId}`,
          payload: { gather: how, itemLabel: itemId },
        });
        return [gid];
      }
      shortfall.push({ item: itemId, count: missing });
      return [];
    }
    if (depth > maxDepth) {
      shortfall.push({ item: itemId, count: amount });
      return [];
    }
    const have = stockOf((n) => n === id);
    const missing = Math.max(0, amount - have);
    if (missing === 0) return [];

    const crafts = Math.ceil(missing / spec.count);
    const depIds: string[] = [];
    for (const input of spec.inputs) {
      const required = crafts * input.count;
      const haveInput = stockOf(input.match);
      const missingInput = Math.max(0, required - haveInput);
      if (missingInput <= 0) continue;

      const subRecipe = recipeForMatch(input.match);
      if (subRecipe) {
        depIds.push(...expand(subRecipe.output, missingInput, depth + 1));
      } else if (input.gather) {
        const gid = nextId("gather");
        steps.push({
          id: gid,
          kind: "gather",
          subject: input.label,
          count: missingInput,
          requiresCap: input.gather,
          deps: [],
          note: `Gather ${missingInput}x ${input.label} for ${itemId}`,
          payload: { gather: input.gather, itemLabel: input.label },
        });
        depIds.push(gid);
      } else {
        shortfall.push({ item: input.label, count: missingInput });
      }
    }

    const cid = nextId("craft");
    steps.push({
      id: cid,
      kind: "craft",
      subject: itemId,
      count: crafts,
      requiresCap: "craft",
      deps: depIds,
      note: `Craft ${crafts}x ${itemId}`,
      payload: { itemId },
    });
    return [cid];
  };

  const lastDeps = expand(opts.itemId, opts.count, 0);

  if (opts.deliverTo && lastDeps.length) {
    const did = nextId("deliver");
    steps.push({
      id: did,
      kind: "deliver",
      subject: opts.itemId,
      count: Math.max(0, opts.count - requestedStock),
      requiresCap: null,
      deps: lastDeps,
      note: `Deliver ${opts.itemId} to (${opts.deliverTo.x},${opts.deliverTo.y},${opts.deliverTo.z})`,
      payload: { itemId: opts.itemId, targetPos: opts.deliverTo },
    });
  }

  return { itemId: opts.itemId, count: opts.count, stock: requestedStock, steps, shortfall };
}
