import { test, expect } from "bun:test";
import { Store } from "../gateway/store";
import { StorageManager, storageRoleForItem } from "../gateway/storage";
import { planItemRequest, recipeForOutput, gatherForItem } from "../gateway/recipes";

function makeStore() {
  const s = new Store(":memory:");
  s.upsertDevice({ name: "crafty", tokenHash: "h", serverId: "srv", kind: "turtle" });
  s.upsertDevice({ name: "miner", tokenHash: "h2", serverId: "srv", kind: "turtle" });
  return s;
}

test("storage roles classify logs, ore, fuel, stone, farm and misc distinctly", () => {
  expect(storageRoleForItem("minecraft:birch_log")).toBe("wood");
  expect(storageRoleForItem("minecraft:oak_planks")).toBe("wood");
  expect(storageRoleForItem("minecraft:coal")).toBe("fuel");
  expect(storageRoleForItem("minecraft:coal_block")).toBe("fuel");
  expect(storageRoleForItem("minecraft:coal_ore")).toBe("ore");
  expect(storageRoleForItem("minecraft:iron_ingot")).toBe("ore");
  expect(storageRoleForItem("minecraft:cobblestone")).toBe("stone");
  expect(storageRoleForItem("minecraft:wheat_seeds")).toBe("farm");
  expect(storageRoleForItem("minecraft:diamond_sword")).toBe("misc");
});

test("designated storage: register, find item, route deposit by role and distance", () => {
  const store = makeStore();
  const storage = new StorageManager(store);
  storage.register("srv", { x: 0, y: 2, z: 0 }, "wood", "wood chest");
  storage.register("srv", { x: 10, y: 2, z: 0 }, "stone", "stone chest");
  storage.register("srv", { x: 20, y: 2, z: 0 }, "wood", "far wood chest");

  // Contents are whatever a turtle last scanned at the chest position.
  store.upsertInventory({
    serverId: "srv", ownerKey: "block:0,2,0", ownerKind: "block", label: "wood",
    deviceName: "crafty", pos: { x: 0, y: 2, z: 0 }, size: 27,
    slots: [{ slot: 1, name: "minecraft:oak_log", count: 12 }],
  });

  const hits = storage.find("srv", (n) => n === "minecraft:oak_log");
  expect(hits).toHaveLength(1);
  expect(hits[0].count).toBe(12);
  expect(storage.total("srv", (n) => n.endsWith("_log"))).toBe(12);

  // Wood routes to the NEAREST wood chest, not the stone one.
  const target = storage.depositTarget("srv", "minecraft:birch_log", { x: 2, y: 2, z: 0 });
  expect(target!.role).toBe("wood");
  expect(target!.x).toBe(0);
});

test("on-demand planner expands recipes into gather -> craft DAG and reports shortfalls", () => {
  const store = makeStore();
  // 0 logs, 0 planks, 0 chests in stock.
  const stockOf = (match: (n: string) => boolean) => {
    let total = 0;
    for (const inv of store.listInventories("srv")) for (const s of inv.slots) if (match(s.name.toLowerCase())) total += s.count;
    return total;
  };
  const plan = planItemRequest({ itemId: "minecraft:chest", count: 2, stockOf });
  const kinds = plan.steps.map((s) => `${s.kind}:${s.subject}`);
  expect(kinds).toContain("gather:*_log");
  expect(kinds).toContain("craft:minecraft:oak_planks");
  expect(kinds).toContain("craft:minecraft:chest");
  // Craft steps depend on the steps before them.
  const craftChest = plan.steps.find((s) => s.kind === "craft" && s.subject === "minecraft:chest")!;
  expect(craftChest.deps.length).toBeGreaterThan(0);
  const craftPlanks = plan.steps.find((s) => s.kind === "craft" && s.subject === "minecraft:oak_planks")!;
  expect(craftPlanks.deps.length).toBeGreaterThan(0);
  expect(plan.shortfall).toHaveLength(0);

  // An unknown item is a shortfall, not a bogus craft.
  const missing = planItemRequest({ itemId: "minecraft:beacon", count: 1, stockOf });
  expect(missing.steps).toHaveLength(0);
  expect(missing.shortfall[0].item).toBe("minecraft:beacon");
});

test("planner skips work when stock already covers the request", () => {
  const store = makeStore();
  store.upsertInventory({
    serverId: "srv", ownerKey: "device:miner", ownerKind: "turtle", label: "miner",
    deviceName: "miner", pos: { x: 0, y: 0, z: 0 }, size: 16,
    slots: [{ slot: 1, name: "minecraft:cobblestone", count: 32 }],
  });
  const stockOf = (match: (n: string) => boolean) => {
    let total = 0;
    for (const inv of store.listInventories("srv")) for (const s of inv.slots) if (match(s.name.toLowerCase())) total += s.count;
    return total;
  };
  const plan = planItemRequest({ itemId: "minecraft:furnace", count: 1, stockOf });
  expect(plan.stock).toBe(0);
  // 32 cobble >= 8 needed -> no gather step, but the furnace itself still has to be crafted.
  const kinds = plan.steps.map((s) => s.kind);
  expect(kinds).not.toContain("gather");
  expect(plan.steps.some((s) => s.kind === "craft" && s.subject === "minecraft:furnace")).toBe(true);
});

test("recipe table covers the craft executors and raw gather fallbacks", () => {
  for (const id of ["minecraft:oak_planks", "minecraft:stick", "minecraft:crafting_table", "minecraft:chest", "minecraft:furnace", "minecraft:coal_block"]) {
    expect(recipeForOutput(id)).not.toBeNull();
  }
  expect(gatherForItem("minecraft:birch_log")).toBe("fell");
  expect(gatherForItem("minecraft:cobblestone")).toBe("mine");
  expect(gatherForItem("minecraft:beacon")).toBeNull();
});
