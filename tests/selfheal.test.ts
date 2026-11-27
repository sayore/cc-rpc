import { describe, expect, test } from "bun:test";
import { FleetLogger } from "../gateway/logger";
import { Registry } from "../gateway/registry";
import { SelfHealPoseEngine, sideToDelta, solveFacingFromSide, solvePoseGraph } from "../gateway/selfheal";
import { Store } from "../gateway/store";

describe("Self-Healing Pose & Orientation Solver", () => {
  test("exact CC:Tweaked turtle vs computer left/right convention", () => {
    // Turtle facing north: right = east (+X), left = west (-X), back = south (+Z)
    expect(sideToDelta("turtle", "north", "front")).toEqual({ x: 0, y: 0, z: -1 });
    expect(sideToDelta("turtle", "north", "right")).toEqual({ x: 1, y: 0, z: 0 });
    expect(sideToDelta("turtle", "north", "left")).toEqual({ x: -1, y: 0, z: 0 });
    expect(sideToDelta("turtle", "north", "back")).toEqual({ x: 0, y: 0, z: 1 });

    // Computer facing south (screen faces +Z): viewer looking north sees left = west (-X), right = east (+X)
    expect(sideToDelta("computer", "south", "front")).toEqual({ x: 0, y: 0, z: 1 });
    expect(sideToDelta("computer", "south", "left")).toEqual({ x: -1, y: 0, z: 0 });
    expect(sideToDelta("computer", "south", "right")).toEqual({ x: 1, y: 0, z: 0 });
    expect(sideToDelta("computer", "south", "back")).toEqual({ x: 0, y: 0, z: -1 });

    // Inverse solver uniquely recovers computer facing = south when west neighbor is on "left"
    expect(solveFacingFromSide("computer", "left", { x: -1, y: 0, z: 0 })).toBe("south");
    expect(solveFacingFromSide("turtle", "front", { x: 0, y: 0, z: -1 })).toBe("north");
  });

  test("self-heals DomainControllView position AND facing (north -> south) + logturtle1 from craftyturtle1 anchor", () => {
    const repairs = solvePoseGraph(
      [
        // Trusted global turtle anchor
        { name: "craftyturtle1", kind: "turtle", pos: { x: 0, y: 2, z: 0 }, facing: "north", frameId: "global", trust: 2 },
        // Computer with WRONG pos and WRONG facing!
        { name: "DomainControllView", kind: "computer", pos: { x: 5, y: 9, z: -3 }, facing: "north", frameId: "global", trust: 1 },
        // Unplaced turtle behind craftyturtle1
        { name: "logturtle1", kind: "turtle", pos: null, facing: "west", frameId: "local:logturtle1", trust: 1 },
      ],
      [
        // craftyturtle1 (0,2,0 north) sees DomainControllView on right (+X) and logturtle1 on back (+Z)
        { from: "craftyturtle1", side: "right", to: "DomainControllView" },
        { from: "DomainControllView", side: "left", to: "craftyturtle1" },
        { from: "craftyturtle1", side: "back", to: "logturtle1" },
        { from: "logturtle1", side: "front", to: "craftyturtle1" },
      ],
    );

    const dcv = repairs.find((r) => r.device === "DomainControllView");
    expect(dcv).toBeDefined();
    expect(dcv!.newPos).toEqual({ x: 1, y: 2, z: 0 });
    expect(dcv!.newFacing).toBe("south");

    const log = repairs.find((r) => r.device === "logturtle1");
    expect(log).toBeDefined();
    expect(log!.newPos).toEqual({ x: 0, y: 2, z: 1 });
    expect(log!.newFacing).toBe("north");
  });

  test("multi-hop chain heals a 3rd computer through an intermediate repaired neighbor", () => {
    const repairs = solvePoseGraph(
      [
        { name: "t1", kind: "turtle", pos: { x: 0, y: 0, z: 0 }, facing: "east", frameId: "global", trust: 3 },
        { name: "t2", kind: "turtle", pos: null, facing: "north", frameId: "local:t2" },
        { name: "pc3", kind: "computer", pos: null, facing: "north", frameId: "local:pc3" },
      ],
      [
        { from: "t1", side: "front", to: "t2" },      // t2 at (1,0,0)
        { from: "t2", side: "back", to: "t1" },       // t2 facing east
        { from: "t2", side: "right", to: "pc3" },     // pc3 at (1,0,1)
        { from: "pc3", side: "back", to: "t2" },      // pc3 back -> north => pc3 faces south
      ],
    );

    const pc3 = repairs.find((r) => r.device === "pc3");
    expect(pc3).toBeDefined();
    expect(pc3!.newPos).toEqual({ x: 1, y: 0, z: 1 });
    expect(pc3!.newFacing).toBe("south");
  });

  test("heals computer adjacent to a Crafty Turtle whose right side is shadowed by a workbench", () => {
    const repairs = solvePoseGraph(
      [
        {
          name: "craftyturtle1",
          kind: "turtle",
          pos: { x: 0, y: 2, z: 0 },
          facing: "north",
          frameId: "global",
          trust: 2,
          shadowedSides: ["right"],
        },
        {
          name: "DomainControllView",
          kind: "computer",
          pos: { x: 99, y: 99, z: 99 },
          facing: "west",
          frameId: "global",
          trust: 1,
        },
      ],
      [
        // Only DomainControllView sees craftyturtle1 (because craftyturtle1's right side is shadowed by workbench!)
        { from: "DomainControllView", side: "left", to: "craftyturtle1" },
      ],
    );

    expect(repairs).toHaveLength(1);
    expect(repairs[0].device).toBe("DomainControllView");
    expect(repairs[0].newPos).toEqual({ x: 1, y: 2, z: 0 });
    expect(repairs[0].newFacing).toBe("south");
  });

  test("unaligned turtle stitches local submap into global on confirmed 90-deg rotated match, and never corrupts global while stranded", () => {
    const store = new Store(":memory:");
    const reg = new Registry(store, 5000);
    const logger = new FleetLogger(store, reg);
    const heal = new SelfHealPoseEngine(store, reg, logger);

    // Build a distinctive global island (anchor world)
    const globalLandmarks = [
      { x: 10, y: 2, z: 20, blockId: "minecraft:chest" },
      { x: 11, y: 2, z: 20, blockId: "minecraft:furnace" },
      { x: 10, y: 2, z: 21, blockId: "minecraft:crafting_table" },
      { x: 12, y: 2, z: 20, blockId: "minecraft:diamond_ore" },
      { x: 10, y: 1, z: 20, blockId: "minecraft:obsidian" },
    ];
    for (const b of globalLandmarks) {
      store.upsertBlock({ serverId: "srv", ...b, state: {} });
    }

    // Case 1: Stranded turtle on a completely different island -> MUST NOT match or pollute global!
    store.upsertDevice({ name: "lostT", tokenHash: "h1", serverId: "srv", kind: "turtle" });
    store.updateDeviceTelemetry("lostT", {
      frameId: "local:lostT:1",
      poseState: "stranded",
      pos: { x: 0, y: 0, z: 0 },
      facing: "north",
    });
    store.upsertSubmapBlock({ serverId: "srv", frameId: "local:lostT:1", x: 0, y: 0, z: -1, blockId: "minecraft:gold_block" });
    store.upsertSubmapBlock({ serverId: "srv", frameId: "local:lostT:1", x: 1, y: 0, z: -1, blockId: "minecraft:emerald_block" });
    store.upsertSubmapBlock({ serverId: "srv", frameId: "local:lostT:1", x: 0, y: 0, z: 1, blockId: "minecraft:lapis_block" });
    store.upsertSubmapBlock({ serverId: "srv", frameId: "local:lostT:1", x: 0, y: -1, z: 0, blockId: "minecraft:netherite_block" });

    expect(heal.tryStitchLocalSubmap(store.getDevice("lostT")!)).toBeNull();
    expect(store.getDevice("lostT")!.poseState).toBe("stranded");
    expect(store.listBlocks("srv")).toHaveLength(5); // global map completely untouched!

    // Case 2: Unaligned turtle sees rotated (90 deg CW: x'=-z, z'=x) + shifted (+10, +2, +20) local patch + 1 new block!
    // Under rotY=90 + (10,2,20): local (0,0,0) -> (10,2,20), local (0,0,-1) -> (11,2,20), local (1,0,0) -> (10,2,21),
    // local (0,0,-2) -> (12,2,20), local (0,-1,0) -> (10,1,20), and NEW block local (0,0,-3) -> (13,2,20)!
    store.upsertDevice({ name: "scoutT", tokenHash: "h2", serverId: "srv", kind: "turtle" });
    store.updateDeviceTelemetry("scoutT", {
      frameId: "local:scoutT:1",
      poseState: "unaligned",
      pos: { x: 0, y: 0, z: 1 },
      facing: "north",
    });
    const scoutLocal = [
      { x: 0, y: 0, z: 0, blockId: "minecraft:chest" },
      { x: 0, y: 0, z: -1, blockId: "minecraft:furnace" },
      { x: 1, y: 0, z: 0, blockId: "minecraft:crafting_table" },
      { x: 0, y: 0, z: -2, blockId: "minecraft:diamond_ore" },
      { x: 0, y: -1, z: 0, blockId: "minecraft:obsidian" },
      { x: 0, y: 0, z: -3, blockId: "minecraft:redstone_ore" }, // newly discovered block!
    ];
    for (const b of scoutLocal) {
      store.upsertSubmapBlock({ serverId: "srv", frameId: "local:scoutT:1", ...b });
    }

    const stitched = heal.tryStitchLocalSubmap(store.getDevice("scoutT")!);
    expect(stitched).not.toBeNull();
    expect(stitched!.newPos).toEqual({ x: 9, y: 2, z: 20 });
    expect(stitched!.newFacing).toBe("east");
    expect(store.getDevice("scoutT")!.frameId).toBe("global");
    expect(store.getDevice("scoutT")!.poseState).toBe("healthy");
    // Newly discovered redstone_ore was appended onto global at the exact confirmed offset (13, 2, 20)!
    expect(store.getBlock("srv", 13, 2, 20)?.blockId).toBe("minecraft:redstone_ore");
    store.close();
  });
});
