import { describe, expect, test } from "bun:test";
import { FleetLogger } from "../gateway/logger";
import { TurtleNavigator } from "../gateway/navigator";
import { Registry } from "../gateway/registry";
import { Store } from "../gateway/store";
import { FleetTaskQueue } from "../gateway/taskqueue";

describe("FleetTaskQueue Storage Expansion, Site Clearing & Furnace Scaling", () => {
  test("delegates P11 clear-block to miner/logger when next storage or furnace slot is obstructed", async () => {
    const store = new Store(":memory:");
    const reg = new Registry(store, 5000);
    const logger = new FleetLogger(store, reg);
    const nav = new TurtleNavigator(store, reg);
    const q = new FleetTaskQueue(store, reg, nav, logger);

    // Online healthy craftyturtle1 at (0,2,0) with Hub Chest at (0,2,-1) that is 80% full (22/27 slots)
    store.upsertDevice({ name: "craftyturtle1", tokenHash: "h1", serverId: "srv", kind: "turtle" });
    store.updateDeviceTelemetry("craftyturtle1", { pos: { x: 0, y: 2, z: 0 }, facing: "north", fuel: 1600, frameId: "global", poseState: "healthy" });
    reg.devices.set("craftyturtle1", { name: "craftyturtle1", ws: {} as any, topology: { attached: [], remote: [] } } as any);
    (q as any).caps.set("craftyturtle1", new Set(["craft"]));

    // Existing Hub Chest at (0,2,-1) + STONE obstructing the next storage bay (-1,2,-1) + LOG obstructing furnace bay (-1,2,0)
    store.upsertBlock({ serverId: "srv", x: 0, y: 2, z: -1, blockId: "minecraft:chest", state: {} });
    store.upsertBlock({ serverId: "srv", x: -1, y: 2, z: -1, blockId: "minecraft:stone", state: {} });
    store.upsertBlock({ serverId: "srv", x: -1, y: 2, z: 0, blockId: "minecraft:oak_log", state: {} });

    // Fill Hub Chest to 22/27 slots (>70%) including logs & 128 cobblestone (triggers both chest expansion + 2nd furnace!)
    const slots = Array.from({ length: 22 }, (_, i) => ({
      slot: i + 1,
      name: i === 0 ? "minecraft:oak_log" : "minecraft:cobblestone",
      count: i === 0 ? 16 : 64,
    }));
    store.upsertInventory({
      serverId: "srv",
      ownerKey: "peripheral:craftyturtle1:front",
      ownerKind: "peripheral",
      label: "front",
      deviceName: "craftyturtle1",
      pos: { x: 0, y: 2, z: -1 },
      size: 27,
      slots,
    });

    await q.planSwarmTasks("srv");
    const tasks = store.listTasks("srv");

    // 1. P11 clear-block for stone at (-1,2,-1) assigned to "mine" capability
    const clearStone = tasks.find((t) => t.type === "clear-block" && t.payload.targetPos.x === -1 && t.payload.targetPos.z === -1);
    expect(clearStone).toBeDefined();
    expect(clearStone!.priority).toBe(11);
    expect(clearStone!.requiredCap).toBe("mine");

    // 2. P13 Storage Expansion Chest depends on clearStone!
    const expandChest = tasks.find((t) => t.type === "craft-item" && t.payload.itemId === "minecraft:chest");
    expect(expandChest).toBeDefined();
    expect(expandChest!.deps).toContain(clearStone!.id);

    // 3. P11 clear-block for oak_log at (-1,2,0) assigned to "fell" capability
    const clearLog = tasks.find((t) => t.type === "clear-block" && t.payload.targetPos.x === -1 && t.payload.targetPos.z === 0);
    expect(clearLog).toBeDefined();
    expect(clearLog!.requiredCap).toBe("fell");

    // 4. P16 Hub Furnace craft depends on clearLog!
    const furnaceTask = tasks.find((t) => t.type === "craft-item" && t.payload.itemId === "minecraft:furnace");
    expect(furnaceTask).toBeDefined();
    expect(furnaceTask!.deps).toContain(clearLog!.id);

    store.close();
  });
});
