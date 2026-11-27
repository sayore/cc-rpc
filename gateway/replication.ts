import type { Store } from "./store";

export interface ReplicationItem {
  label: string;
  need: number;
  have: number;
  missing: number;
  stage: "wood" | "smelt" | "mine" | "bootstrap";
}

export interface ReplicationStatus {
  readyToCraftTurtle: boolean;
  percentComplete: number;
  stages: {
    wood: boolean;
    smelt: boolean;
    mine: boolean;
    bootstrap: boolean;
  };
  items: ReplicationItem[];
}

/**
 * Tracks global resources across ALL scanned turtles & chests against the exact
 * bill of materials needed to self-replicate a new CC:Tweaked Turtle + tool + auto-installer disk.
 */
export function computeReplicationStatus(store: Store, serverId?: string): ReplicationStatus {
  const invs = store.listInventories(serverId);
  const count = (pred: (name: string) => boolean) => {
    let total = 0;
    for (const inv of invs) {
      for (const s of inv.slots) {
        if (pred(s.name.toLowerCase())) total += s.count;
      }
    }
    return total;
  };

  const logs = count((n) => n.endsWith("_log"));
  const planks = count((n) => n.endsWith("_planks")) + logs * 4;
  const cobbleOrStone = count((n) => n === "minecraft:stone" || n === "minecraft:cobblestone" || n === "minecraft:cobbled_deepslate");
  const iron = count((n) => n === "minecraft:iron_ingot" || n === "minecraft:raw_iron");
  const redstone = count((n) => n === "minecraft:redstone");
  const glassOrSand = count((n) => n === "minecraft:glass_pane" || n === "minecraft:glass" || n === "minecraft:sand");
  const diamonds = count((n) => n === "minecraft:diamond");
  const coal = count((n) => n === "minecraft:coal" || n === "minecraft:charcoal" || n === "minecraft:coal_block");

  const items: ReplicationItem[] = [
    { label: "Planks (for Chest + Crafting Table + Sticks)", need: 16, have: planks, missing: Math.max(0, 16 - planks), stage: "wood" },
    { label: "Stone / Cobblestone (7 Computer + 8 Furnace)", need: 15, have: cobbleOrStone, missing: Math.max(0, 15 - cobbleOrStone), stage: "smelt" },
    { label: "Sand / Glass (for Computer glass pane)", need: 6, have: glassOrSand, missing: Math.max(0, 6 - glassOrSand), stage: "smelt" },
    { label: "Iron Ingots / Raw Iron (7 for Turtle)", need: 7, have: iron, missing: Math.max(0, 7 - iron), stage: "mine" },
    { label: "Redstone Dust (1 Computer + 1 Disk Drive)", need: 2, have: redstone, missing: Math.max(0, 2 - redstone), stage: "mine" },
    { label: "Diamonds (3 for Pickaxe or Axe upgrade)", need: 3, have: diamonds, missing: Math.max(0, 3 - diamonds), stage: "mine" },
    { label: "Coal / Charcoal (smelting & newborn fuel)", need: 16, have: coal, missing: Math.max(0, 16 - coal), stage: "bootstrap" },
  ];

  const totalNeed = items.reduce((s, i) => s + i.need, 0);
  const totalHaveCapped = items.reduce((s, i) => s + Math.min(i.need, i.have), 0);
  const percentComplete = Math.round((totalHaveCapped / totalNeed) * 100);

  const stageOk = (st: ReplicationItem["stage"]) => items.filter((i) => i.stage === st).every((i) => i.missing === 0);

  return {
    readyToCraftTurtle: items.every((i) => i.missing === 0),
    percentComplete,
    stages: {
      wood: stageOk("wood"),
      smelt: stageOk("smelt"),
      mine: stageOk("mine"),
      bootstrap: stageOk("bootstrap"),
    },
    items,
  };
}
