import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseClientTokens, parseDeviceTokens } from "../gateway/auth";
import { checkRoleRequirements, detectTreeSpecies, suggestChestLocations } from "../gateway/automation";
import { isAuthorizedCoalSource } from "../gateway/fuel";
import { facingDelta, findPath3D, posKey, turnLeftFacing, turnRightFacing, type Facing } from "../gateway/pathfinding";
import { startGateway } from "../gateway/server";

test("tree species detection and role material requirements checklist", () => {
  expect(detectTreeSpecies("minecraft:spruce_sapling")).toMatchObject({ species: "spruce", footprint: "1x1", recommended: true });
  expect(detectTreeSpecies("minecraft:dark_oak_log")).toMatchObject({ species: "dark_oak", footprint: "2x2", recommended: false });

  const missing = checkRoleRequirements("deploy-chest", null, 100);
  expect(missing.ready).toBe(false);
  expect(missing.items.find((i) => i.match === "minecraft:cobblestone")?.missing).toBe(10);

  const ready = checkRoleRequirements("plantation", {
    serverId: "default", ownerKey: "device:t1", ownerKind: "turtle", label: "t1",
    deviceName: "t1", pos: null, size: 16, updatedAt: Date.now(),
    slots: [{ slot: 1, name: "minecraft:birch_sapling", count: 16 }],
  }, 1000);
  expect(ready.ready).toBe(true);
  expect(ready.detectedTree?.species).toBe("birch");
});

test("A* strictly respects no-entry and no-modify protected zones", () => {
  const blocked = new Map<string, string>([
    [posKey({ x: 0, y: 0, z: -2 }), "minecraft:stone"],
  ]);
  // Even with mineThrough=true, a stone inside a no-modify zone MUST NOT be mined
  const res = findPath3D({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -4 }, {
    blocked,
    mineThrough: true,
    noModifyZones: [{ min: { x: 0, y: 0, z: -2 }, max: { x: 0, y: 0, z: -2 } }],
  });
  expect(res.found).toBe(true);
  expect(res.path.some((p) => p.x === 0 && p.y === 0 && p.z === -2)).toBe(false);

  // no-entry zone completely blocks passage
  const res2 = findPath3D({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -3 }, {
    blocked: new Map(),
    noEntryZones: [{ min: { x: -1, y: -1, z: -2 }, max: { x: 1, y: 1, z: -1 } }],
  });
  expect(res2.found).toBe(true);
  expect(res2.path.some((p) => p.z === -1 && Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1)).toBe(false);
});

describeAutomationE2E();

function describeAutomationE2E() {
  let server: ReturnType<typeof startGateway>;
  let ws: WebSocket;
  let base: string;

  const world = new Map<string, string>([
    // Surface grass blocks at y = -1 (one inside protected zone, one outside)
    [posKey({ x: 0, y: -1, z: 0 }), "minecraft:grass_block"],
    [posKey({ x: 2, y: -1, z: 0 }), "minecraft:grass_block"], // inside protected zone!
    [posKey({ x: -2, y: -1, z: 0 }), "minecraft:dirt"],
  ]);

  const turtle = {
    x: 0, y: 0, z: 0, facing: "north" as Facing,
    selected: 1,
    slots: new Map<number, { name: string; count: number }>([
      [1, { name: "minecraft:spruce_sapling", count: 16 }],
      [2, { name: "minecraft:chest", count: 2 }],
      [3, { name: "minecraft:cobblestone", count: 10 }],
      [4, { name: "minecraft:charcoal", count: 64 }],
    ]),
  };

  beforeAll(async () => {
    server = startGateway({
      port: 0, hostname: "127.0.0.1",
      deviceTokens: parseDeviceTokens("auto-01=atok"),
      clientTokens: parseClientTokens("admin"),
    });
    base = `127.0.0.1:${server.port}`;

    server.store.upsertDevice({ name: "auto-01", tokenHash: "static-auto", kind: "turtle" });
    server.store.updateDeviceTelemetry("auto-01", { pos: { x: 0, y: 0, z: 0 }, facing: "north", fuel: 5000, fuelLimit: 20000 });

    ws = new WebSocket(`ws://${base}/agent`, { headers: { Authorization: "Bearer atok" } } as any);
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));

    ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data));
      if (!m.method) return;
      const d = facingDelta(turtle.facing);
      const fwd = { x: turtle.x + d.x, y: turtle.y, z: turtle.z + d.z };
      const down = { x: turtle.x, y: turtle.y - 1, z: turtle.z };
      const up = { x: turtle.x, y: turtle.y + 1, z: turtle.z };
      const reply = (result: unknown[]) => ws.send(JSON.stringify({ id: m.id, result }));

      if (m.method === "turtle.turnLeft") { turtle.facing = turnLeftFacing(turtle.facing); return reply([true]); }
      if (m.method === "turtle.turnRight") { turtle.facing = turnRightFacing(turtle.facing); return reply([true]); }
      if (m.method === "turtle.select") { turtle.selected = m.params[0]; return reply([true]); }
      if (m.method === "turtle.getItemDetail") return reply([turtle.slots.get(m.params[0]) ?? null]);
      if (m.method === "turtle.forward") {
        if (world.has(posKey(fwd))) return reply([false]);
        turtle.x = fwd.x; turtle.y = fwd.y; turtle.z = fwd.z; return reply([true]);
      }
      if (m.method === "turtle.up") {
        if (world.has(posKey(up))) return reply([false]);
        turtle.y++; return reply([true]);
      }
      if (m.method === "turtle.down") {
        if (world.has(posKey(down))) return reply([false]);
        turtle.y--; return reply([true]);
      }
      if (m.method === "turtle.inspect") {
        const b = world.get(posKey(fwd));
        return reply(b ? [true, { name: b }] : [false]);
      }
      if (m.method === "turtle.inspectDown") {
        const b = world.get(posKey(down));
        return reply(b ? [true, { name: b }] : [false]);
      }
      if (m.method === "turtle.inspectUp") {
        const b = world.get(posKey(up));
        return reply(b ? [true, { name: b }] : [false]);
      }
      if (m.method === "turtle.place" || m.method === "turtle.placeDown" || m.method === "turtle.placeUp") {
        const target = m.method === "turtle.placeDown" ? down : m.method === "turtle.placeUp" ? up : fwd;
        const item = turtle.slots.get(turtle.selected);
        if (!item || item.count <= 0) return reply([false]);
        world.set(posKey(target), item.name);
        item.count--;
        return reply([true]);
      }
      if (m.method === "turtle.drop" || m.method === "turtle.dropDown" || m.method === "turtle.dropUp") {
        return reply([true]);
      }
      if (m.method === "turtle.dig" || m.method === "turtle.digUp" || m.method === "turtle.digDown") {
        const target = m.method === "turtle.digUp" ? up : m.method === "turtle.digDown" ? down : fwd;
        const b = world.get(posKey(target));
        if (!b) return reply([false]);
        world.delete(posKey(target));
        if (b === "minecraft:birch_leaves") {
          // Simulate sapling drop when breaking birch leaves
          turtle.slots.set(5, { name: "minecraft:birch_sapling", count: 2 });
        }
        return reply([true]);
      }
      if (m.method === "turtle.suck" || m.method === "turtle.suckUp" || m.method === "turtle.suckDown") {
        return reply([true]);
      }
      reply([false]);
    });
    await Bun.sleep(40);
  });

  afterAll(() => {
    ws.close();
    server.stop(true);
  });

  test("surface discovery skips protected zone, plantation plants spruce, delivery deploys marked chest", async () => {
    // 1. Create a protected zone covering x=2..4 (user's base!)
    await fetch(`http://${base}/api/zones`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({
        name: "My Base", mode: "no-modify",
        min: { x: 2, y: -2, z: -2 }, max: { x: 4, y: 5, z: 2 },
      }),
    });

    // 2. Surface Discovery scans radius=2, spacing=2
    const sd: any = await (await fetch(`http://${base}/api/turtles/auto-01/program`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ program: "surface-discovery", params: { radius: 2, spacing: 2 } }),
    })).json();
    expect(sd.status).toBe("done");

    const spots: any[] = await (await fetch(`http://${base}/api/plantation?token=admin`)).json();
    // (0,-1,0) and (-2,-1,0) found; (2,-1,0) inside protected zone was SKIPPED!
    expect(spots.some((s) => s.x === 0 && s.z === 0)).toBe(true);
    expect(spots.some((s) => s.x === -2 && s.z === 0)).toBe(true);
    expect(spots.some((s) => s.x === 2 && s.z === 0)).toBe(false);

    // 3. Plantation Turtle plants spruce saplings
    const pl: any = await (await fetch(`http://${base}/api/turtles/auto-01/program`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ program: "plantation" }),
    })).json();
    expect(pl.status).toBe("done");
    expect(pl.message).toContain("species: spruce");
    expect(pl.progress.planted).toBeGreaterThanOrEqual(2);

    // 4. Attempting to deploy a chest inside the protected zone MUST fail!
    const blockedDeploy: any = await (await fetch(`http://${base}/api/turtles/auto-01/program`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ program: "deploy-chest", params: { x: 3, y: 0, z: 0 } }),
    })).json();
    expect(blockedDeploy.status).toBe("failed");
    expect(blockedDeploy.message).toContain("Protected zone");

    // 5. Traffic heatmap suggests a chest location outside protected zones, and delivery deploys it!
    const suggestions = suggestChestLocations(server.store, "default");
    expect(suggestions.length).toBeGreaterThan(0);

    const deploy: any = await (await fetch(`http://${base}/api/turtles/auto-01/program`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ program: "deploy-chest", params: { x: -4, y: 0, z: 0 } }),
    })).json();
    expect(deploy.status).toBe("done");

    // Deployed chest is immediately recognized as an authorized coal source (5th-to-last slot = 10x cobblestone)!
    const invs = server.store.listInventories("default");
    const deployed = invs.find((i) => i.ownerKey === "block:-4,0,0");
    expect(deployed).toBeTruthy();
    expect(isAuthorizedCoalSource(deployed!)).toBe(true);

    // 6. Manual Tree Spot toggle via POST / DELETE /api/plantation
    await fetch(`http://${base}/api/plantation`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ serverId: "default", x: 10, y: 0, z: 10 }),
    });
    const afterAdd: any[] = await (await fetch(`http://${base}/api/plantation?token=admin`)).json();
    expect(afterAdd.some((s) => s.x === 10 && s.z === 10)).toBe(true);

    await fetch(`http://${base}/api/plantation`, {
      method: "DELETE",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ serverId: "default", x: 10, y: 0, z: 10 }),
    });
    const afterDel: any[] = await (await fetch(`http://${base}/api/plantation?token=admin`)).json();
    expect(afterDel.some((s) => s.x === 10 && s.z === 10)).toBe(false);
  });

  test("forestry with 0 saplings fells wild birch tree, collects sapling from leaves, and replants", async () => {
    // Empty saplings from turtle inventory!
    turtle.slots.delete(1);
    turtle.slots.delete(5);
    turtle.x = -6; turtle.y = 0; turtle.z = 0; turtle.facing = "north";
    server.store.updateDeviceTelemetry("auto-01", { pos: { x: -6, y: 0, z: 0 }, facing: "north" });

    // Place a wild birch tree at (-6, 0..2, -2) on top of grass at (-6, -1, -2)
    world.set(posKey({ x: -6, y: -1, z: -2 }), "minecraft:grass_block");
    world.set(posKey({ x: -6, y: 0, z: -2 }), "minecraft:birch_log");
    world.set(posKey({ x: -6, y: 1, z: -2 }), "minecraft:birch_log");
    world.set(posKey({ x: -6, y: 2, z: -2 }), "minecraft:birch_leaves");
    server.store.upsertBlock({ serverId: "default", x: -6, y: 0, z: -2, blockId: "minecraft:birch_log", state: {} });
    server.store.upsertBlock({ serverId: "default", x: -6, y: 1, z: -2, blockId: "minecraft:birch_log", state: {} });

    const job: any = await (await fetch(`http://${base}/api/turtles/auto-01/program`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ program: "forestry", params: { center: { x: -6, y: 0, z: -2 }, radius: 4 } }),
    })).json();

    expect(job.status).toBe("done");
    expect(job.progress.mined).toBeGreaterThanOrEqual(2);
    expect(job.progress.planted).toBeGreaterThanOrEqual(1);
    expect(world.get(posKey({ x: -6, y: 0, z: -2 }))).toBe("minecraft:birch_sapling");
  });
}
