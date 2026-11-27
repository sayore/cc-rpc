import { test, expect } from "bun:test";
import { buildGoalScreen, goalDisplayLua } from "../gateway/goals";

const replication = {
  percentComplete: 72,
  items: [
    { label: "Planks (for Chest + Crafting Table + Sticks)", need: 16, have: 248, missing: 0, stage: "wood" },
    { label: "Stone / Cobblestone (7 Computer + 8 Furnace)", need: 15, have: 448, missing: 0, stage: "smelt" },
    { label: "Sand / Glass (for Computer glass pane)", need: 6, have: 0, missing: 6, stage: "smelt" },
    { label: "Iron Ingots / Raw Iron (7 for Turtle)", need: 7, have: 0, missing: 7, stage: "mine" },
    { label: "Redstone Dust (1 Computer + 1 Disk Drive)", need: 2, have: 0, missing: 2, stage: "mine" },
    { label: "Diamonds (3 for Pickaxe or Axe upgrade)", need: 3, have: 0, missing: 3, stage: "mine" },
    { label: "Coal / Charcoal (smelting & newborn fuel)", need: 16, have: 465, missing: 0, stage: "bootstrap" },
  ],
};

test("compact goal screen fits a 26x19 pocket screen and shows goals + workers", () => {
  const lines = buildGoalScreen({
    replication,
    autopilot: { running: true, phase: "gathering" },
    jobs: [
      { device: "firstT", kind: "strip-mine", status: "running", progress: { steps: 60, mined: 18, scanned: 140 } },
      { device: "logturtle1", kind: "forestry", status: "running", progress: { steps: 8, mined: 0, planted: 0 } },
      { device: "craftyturtle1", kind: "navigate", status: "done", progress: { steps: 11 } },
    ],
    devices: [
      { name: "firstT", kind: "turtle", online: true, fuel: 3600, frameId: "global" },
      { name: "logturtle1", kind: "turtle", online: true, fuel: 7000, frameId: "global" },
      { name: "craftyturtle1", kind: "turtle", online: true, fuel: 1487, frameId: "global" },
      { name: "scoutTurtle2", kind: "turtle", online: true, fuel: 1586, frameId: "global" },
      { name: "scoutTurtle6", kind: "turtle", online: true, fuel: 0, frameId: "local:x" },
      { name: "PlayerCom1", kind: "pocket", online: true, fuel: null, frameId: "global" },
    ],
    online: 13,
  });

  expect(lines.length).toBeLessThanOrEqual(19);
  for (const line of lines) expect(line.t.length).toBeLessThanOrEqual(26);

  const text = lines.map((l) => l.t).join("\n");
  expect(text).toContain("GOALS  72% AUTO");
  expect(text).toContain("PLANKS");
  expect(text).toContain("WORKERS");
  expect(text).toContain("firstt mine");
  expect(text).toContain("13dev");
  // Completed goals are lime, unmet goals are red.
  expect(lines.find((l) => l.t.startsWith("PLANKS"))!.c).toBe(32);
  expect(lines.find((l) => l.t.startsWith("GLASS") || l.t.startsWith("SAND"))).toBeDefined();

  const lua = goalDisplayLua(lines);
  expect(lua).toContain("term.setCursorPos");
  expect(lua).toContain("term.write");
});

test("goal screen stays within bounds when there are many jobs", () => {
  const jobs = Array.from({ length: 20 }, (_, i) => ({
    device: `turtle${i}`,
    kind: "navigate",
    status: "running",
    progress: { steps: i },
  }));
  const lines = buildGoalScreen({
    replication,
    autopilot: { running: false, phase: "idle" },
    jobs,
    devices: jobs.map((j) => ({ name: j.device, kind: "turtle", online: true, fuel: 100, frameId: "global" })),
    online: 20,
  });
  expect(lines.length).toBeLessThanOrEqual(19);
  for (const line of lines) expect(line.t.length).toBeLessThanOrEqual(26);
});
