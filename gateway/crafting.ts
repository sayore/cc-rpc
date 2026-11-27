/**
 * CC:Tweaked Crafty Turtle 3x3 recipe helpers — complete crafting tree for
 * autonomous wood/fuel infrastructure, wired networking, and full turtle self-replication.
 *
 * A turtle's 4x4 inventory maps the 3x3 crafting grid to 1-based slots:
 *   [ 1,  2,  3 ]  (4 stash)
 *   [ 5,  6,  7 ]  (8 stash)
 *   [ 9, 10, 11 ]  (12..16 stash)
 */

export type RpcFn = (method: string, params: unknown[]) => Promise<unknown[]>;

const RING_SLOTS = [1, 2, 3, 5, 7, 9, 10, 11];
const FULL_3X3 = [1, 2, 3, 5, 6, 7, 9, 10, 11];
const STASH_SLOTS = [4, 8, 12, 13, 14, 15, 16];

async function getSlots(rpc: RpcFn): Promise<Map<number, { name: string; count: number }>> {
  const m = new Map<number, { name: string; count: number }>();
  for (let s = 1; s <= 16; s++) {
    const [d] = (await rpc("turtle.getItemDetail", [s])) as [{ name?: string; count?: number } | null];
    if (d?.name && d.count) m.set(s, { name: d.name.toLowerCase(), count: d.count });
  }
  return m;
}

/** Moves any items out of the 3x3 crafting area into stash slots (4,8,12..16). */
async function clearCraftGrid(rpc: RpcFn): Promise<boolean> {
  const slots = await getSlots(rpc);
  for (const s of FULL_3X3) {
    if (!slots.has(s)) continue;
    let moved = false;
    for (const dst of STASH_SLOTS) {
      const existing = slots.get(dst);
      if (!existing || existing.name === slots.get(s)!.name) {
        await rpc("turtle.select", [s]);
        const [ok] = (await rpc("turtle.transferTo", [dst])) as [boolean];
        if (ok) {
          const item = slots.get(s)!;
          if (existing) existing.count += item.count;
          else slots.set(dst, { ...item });
          slots.delete(s);
          moved = true;
          break;
        }
      }
    }
    if (!moved) return false;
  }
  return true;
}

/**
 * Generic shaped 3x3 recipe executor.
 * `grid` maps 1-based craft slots (1,2,3,5,6,7,9,10,11) to an item matcher.
 */
export async function craftShaped(
  rpc: RpcFn,
  grid: Record<number, (name: string) => boolean>,
  quantity = 1,
): Promise<boolean> {
  if (!(await clearCraftGrid(rpc))) return false;
  const slots = await getSlots(rpc);

  // Verify we have enough items in stash before moving anything
  const entries = Object.entries(grid).map(([slot, match]) => ({ slot: Number(slot), match }));
  const simCounts = new Map<number, { name: string; count: number }>();
  for (const s of STASH_SLOTS) {
    const it = slots.get(s);
    if (it) simCounts.set(s, { ...it });
  }
  for (const e of entries) {
    let found = false;
    for (const [, it] of simCounts.entries()) {
      if (it.count >= quantity && e.match(it.name)) {
        it.count -= quantity;
        found = true;
        break;
      }
    }
    if (!found) return false;
  }

  // Execute transfers from stash into the 3x3 grid
  for (const e of entries) {
    let placed = false;
    for (const s of STASH_SLOTS) {
      const it = slots.get(s);
      if (it && it.count >= quantity && e.match(it.name)) {
        await rpc("turtle.select", [s]);
        const [ok] = (await rpc("turtle.transferTo", [e.slot, quantity])) as [boolean];
        if (ok) {
          it.count -= quantity;
          if (it.count <= 0) slots.delete(s);
          placed = true;
          break;
        }
      }
    }
    if (!placed) return false;
  }

  await rpc("turtle.select", [1]);
  const [ok] = (await rpc("turtle.craft", [quantity])) as [boolean];
  return Boolean(ok);
}

const isPlank = (n: string) => n.endsWith("_planks");
const isLog = (n: string) => n.endsWith("_log");
const isStone = (n: string) => n === "minecraft:stone";
const isCobble = (n: string) => n === "minecraft:cobblestone" || n === "minecraft:cobbled_deepslate";
const isRedstone = (n: string) => n === "minecraft:redstone";
const isStick = (n: string) => n === "minecraft:stick";
const isDiamond = (n: string) => n === "minecraft:diamond";
const isIron = (n: string) => n === "minecraft:iron_ingot";

export async function craftPlanks(rpc: RpcFn, logCount = 2): Promise<boolean> {
  return craftShaped(rpc, { 1: isLog }, logCount);
}

export async function craftSticks(rpc: RpcFn): Promise<boolean> {
  if (await craftShaped(rpc, { 1: isPlank, 5: isPlank })) return true;
  if (await craftPlanks(rpc, 1)) return craftShaped(rpc, { 1: isPlank, 5: isPlank });
  return false;
}

export async function craftCraftingTable(rpc: RpcFn): Promise<boolean> {
  const grid = { 1: isPlank, 2: isPlank, 5: isPlank, 6: isPlank };
  if (await craftShaped(rpc, grid)) return true;
  if (await craftPlanks(rpc, 1)) return craftShaped(rpc, grid);
  return false;
}

export async function craftChest(rpc: RpcFn): Promise<boolean> {
  const grid = Object.fromEntries(RING_SLOTS.map((s) => [s, isPlank]));
  if (await craftShaped(rpc, grid)) return true;
  if (await craftPlanks(rpc, 2)) return craftShaped(rpc, grid);
  return false;
}

export async function craftFurnace(rpc: RpcFn): Promise<boolean> {
  return craftShaped(rpc, Object.fromEntries(RING_SLOTS.map((s) => [s, isCobble])));
}

export async function craftFuelBlock(rpc: RpcFn): Promise<boolean> {
  const coalGrid = Object.fromEntries(FULL_3X3.map((s) => [s, (n: string) => n === "minecraft:coal"]));
  if (await craftShaped(rpc, coalGrid)) return true;
  const charGrid = Object.fromEntries(FULL_3X3.map((s) => [s, (n: string) => n === "minecraft:charcoal"]));
  return craftShaped(rpc, charGrid);
}

export async function craftGlassPanes(rpc: RpcFn): Promise<boolean> {
  const isGlass = (n: string) => n === "minecraft:glass";
  return craftShaped(rpc, { 1: isGlass, 2: isGlass, 3: isGlass, 5: isGlass, 6: isGlass, 7: isGlass });
}

/** 7 stone + 1 redstone + 1 glass_pane -> computercraft:computer_normal */
export async function craftComputer(rpc: RpcFn): Promise<boolean> {
  return craftShaped(rpc, {
    1: isStone, 2: isStone, 3: isStone,
    5: isStone, 6: isRedstone, 7: isStone,
    9: isStone, 10: (n) => n === "minecraft:glass_pane", 11: isStone,
  });
}

/** 7 iron_ingot + 1 computer + 1 chest -> computercraft:turtle_normal */
export async function craftTurtle(rpc: RpcFn): Promise<boolean> {
  return craftShaped(rpc, {
    1: isIron, 2: isIron, 3: isIron,
    5: isIron, 6: (n) => n === "computercraft:computer_normal" || n === "computercraft:computer_advanced", 7: isIron,
    9: isIron, 10: (n) => n === "minecraft:chest", 11: isIron,
  });
}

/** 1 turtle + 1 tool/crafting_table -> upgraded turtle */
export async function craftTurtleWithTool(rpc: RpcFn, toolId: string): Promise<boolean> {
  const t = toolId.toLowerCase();
  return craftShaped(rpc, {
    1: (n) => n === "computercraft:turtle_normal" || n === "computercraft:turtle_advanced",
    2: (n) => n === t,
  });
}

export async function craftDiamondPickaxe(rpc: RpcFn): Promise<boolean> {
  return craftShaped(rpc, { 1: isDiamond, 2: isDiamond, 3: isDiamond, 6: isStick, 10: isStick });
}

export async function craftDiamondAxe(rpc: RpcFn): Promise<boolean> {
  return craftShaped(rpc, { 1: isDiamond, 2: isDiamond, 5: isDiamond, 6: isStick, 10: isStick });
}

/** 7 stone + 2 redstone -> computercraft:disk_drive */
export async function craftDiskDrive(rpc: RpcFn): Promise<boolean> {
  return craftShaped(rpc, {
    1: isStone, 2: isStone, 3: isStone,
    5: isStone, 6: isRedstone, 7: isStone,
    9: isStone, 10: isRedstone, 11: isStone,
  });
}

/** 1 redstone + 1 paper -> computercraft:disk */
export async function craftFloppyDisk(rpc: RpcFn): Promise<boolean> {
  return craftShaped(rpc, { 1: isRedstone, 2: (n) => n === "minecraft:paper" });
}

/** 8 stone + 1 redstone -> computercraft:wired_modem */
export async function craftWiredModem(rpc: RpcFn): Promise<boolean> {
  const grid: Record<number, (n: string) => boolean> = Object.fromEntries(RING_SLOTS.map((s) => [s, isStone]));
  grid[6] = isRedstone;
  return craftShaped(rpc, grid);
}

/** 4 stone + 1 redstone -> 6x computercraft:cable */
export async function craftCable(rpc: RpcFn): Promise<boolean> {
  return craftShaped(rpc, { 2: isStone, 5: isStone, 6: isRedstone, 7: isStone, 10: isStone });
}
