import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseClientTokens, parseDeviceTokens } from "../gateway/auth";
import { computeFuelPlan, findNearbyCoalSources, isAuthorizedCoalSource } from "../gateway/fuel";
import { facingDelta, posKey, turnLeftFacing, turnRightFacing, type Facing } from "../gateway/pathfinding";
import { startGateway } from "../gateway/server";
import type { StoredInventory } from "../gateway/store";

function makeChest(opts: {
  x: number; y: number; z: number; size?: number; coal?: number; markerCount?: number; markerSlot?: number;
}): StoredInventory {
  const size = opts.size ?? 27;
  const slots = [];
  if (opts.coal && opts.coal > 0) slots.push({ slot: 1, name: "minecraft:coal", count: opts.coal });
  if (opts.markerCount !== undefined) {
    slots.push({ slot: opts.markerSlot ?? size - 4, name: "minecraft:cobblestone", count: opts.markerCount });
  }
  return {
    serverId: "default",
    ownerKey: `block:${opts.x},${opts.y},${opts.z}`,
    ownerKind: "block",
    label: `chest (${opts.x},${opts.y},${opts.z})`,
    deviceName: "t1",
    pos: { x: opts.x, y: opts.y, z: opts.z },
    size,
    slots,
    updatedAt: Date.now(),
  };
}

test("5th-to-last slot 10x cobblestone marker validation", () => {
  // 27-slot chest: 5th-to-last = slot 23
  expect(isAuthorizedCoalSource(makeChest({ x: 0, y: 0, z: 0, size: 27, coal: 64, markerCount: 10 }))).toBe(true);
  // 54-slot double chest: 5th-to-last = slot 50
  expect(isAuthorizedCoalSource(makeChest({ x: 0, y: 0, z: 0, size: 54, coal: 64, markerCount: 10 }))).toBe(true);
  // Wrong count (9 or 11)
  expect(isAuthorizedCoalSource(makeChest({ x: 0, y: 0, z: 0, size: 27, coal: 64, markerCount: 9 }))).toBe(false);
  expect(isAuthorizedCoalSource(makeChest({ x: 0, y: 0, z: 0, size: 27, coal: 64, markerCount: 11 }))).toBe(false);
  // Wrong slot (slot 22 or slot 27 instead of 23)
  expect(isAuthorizedCoalSource(makeChest({ x: 0, y: 0, z: 0, size: 27, coal: 64, markerCount: 10, markerSlot: 22 }))).toBe(false);
  expect(isAuthorizedCoalSource(makeChest({ x: 0, y: 0, z: 0, size: 27, coal: 64, markerCount: 10, markerSlot: 27 }))).toBe(false);
  // Missing marker
  expect(isAuthorizedCoalSource(makeChest({ x: 0, y: 0, z: 0, size: 27, coal: 64 }))).toBe(false);
});

test("fuel reserve threshold (steps + 240) and target (roundTrip + 5000..10000)", () => {
  const chest = makeChest({ x: 31, y: 0, z: 0, coal: 200, markerCount: 10 });
  // Distance from (0,0,0) to adjacent to (31,0,0) is 30 steps
  const low = computeFuelPlan({ currentFuel: 269, fuelLimit: 20000, pos: { x: 0, y: 0, z: 0 }, inventories: [chest] });
  expect(low.stepsToSource).toBe(30);
  expect(low.refillThreshold).toBe(270); // 30 + 240
  expect(low.minTargetFuel).toBe(5060);  // 60 + 5000
  expect(low.idealTargetFuel).toBe(10060); // 60 + 10000
  expect(low.needsRefill).toBe(true);

  const ok = computeFuelPlan({ currentFuel: 270, fuelLimit: 20000, pos: { x: 0, y: 0, z: 0 }, inventories: [chest] });
  expect(ok.needsRefill).toBe(false);
});

test("radius-5 cluster search finds only authorized chests within 5 blocks", () => {
  const primary = makeChest({ x: 10, y: 0, z: 0, coal: 20, markerCount: 10 });
  const nearbyAuth = makeChest({ x: 14, y: 0, z: 3, coal: 64, markerCount: 10 }); // dist = sqrt(16+9) = 5.0
  const nearbyUnauth = makeChest({ x: 11, y: 0, z: 0, coal: 64 }); // NO marker!
  const tooFar = makeChest({ x: 16, y: 0, z: 0, coal: 64, markerCount: 10 }); // dist = 6 > 5

  const found = findNearbyCoalSources([primary, nearbyAuth, nearbyUnauth, tooFar], { x: 10, y: 0, z: 0 }, 5);
  expect(found.map((c) => c.ownerKey)).toEqual(["block:10,0,0", "block:14,0,3"]);
});

// --- Live E2E simulation of auto-refuel during navigation using radius-5 cluster ---
describeAutoRefuelE2E();

function describeAutoRefuelE2E() {
  let server: ReturnType<typeof startGateway>;
  let ws: WebSocket;
  let base: string;

  // Chests in the simulated world
  const chests = new Map<string, { size: number; coal: number; marker: number }>([
    [posKey({ x: 2, y: 0, z: 0 }), { size: 27, coal: 40, marker: 10 }],   // primary: 3200 fuel (< 5000 min!)
    [posKey({ x: 3, y: 0, z: 0 }), { size: 27, coal: 64, marker: 0 }],    // UNAUTHORIZED: must never be touched!
    [posKey({ x: 5, y: 0, z: 0 }), { size: 27, coal: 128, marker: 10 }],  // nearby (dist 3 <= 5): 10240 fuel!
  ]);

  const turtle = {
    x: 0, y: 0, z: 0, facing: "north" as Facing,
    fuel: 230, // below stepsToSource(1) + 240 = 241 -> triggers auto-refuel!
    fuelLimit: 20000,
    selected: 1,
    slots: new Map<number, { name: string; count: number }>(),
  };

  beforeAll(async () => {
    server = startGateway({
      port: 0,
      hostname: "127.0.0.1",
      deviceTokens: parseDeviceTokens("fuel-turtle=ftok"),
      clientTokens: parseClientTokens("admin"),
    });
    base = `127.0.0.1:${server.port}`;

    server.store.upsertDevice({ name: "fuel-turtle", tokenHash: "static-fuel", kind: "turtle" });
    server.store.updateDeviceTelemetry("fuel-turtle", {
      pos: { x: 0, y: 0, z: 0 }, facing: "north", fuel: turtle.fuel, fuelLimit: turtle.fuelLimit,
    });

    // Seed blocks + inventories for all 3 chests
    for (const [k, c] of chests.entries()) {
      const [x, y, z] = k.split(",").map(Number);
      server.store.upsertBlock({ serverId: "default", x, y, z, blockId: "minecraft:chest", state: {} });
      const slots: { slot: number; name: string; count: number }[] = [{ slot: 1, name: "minecraft:coal", count: c.coal }];
      if (c.marker > 0) slots.push({ slot: c.size - 4, name: "minecraft:cobblestone", count: c.marker });
      server.store.upsertInventory({
        serverId: "default", ownerKey: `block:${x},${y},${z}`, ownerKind: "block",
        label: `chest (${x},${y},${z})`, deviceName: "fuel-turtle", pos: { x, y, z }, size: c.size, slots,
      });
    }

    ws = new WebSocket(`ws://${base}/agent`, { headers: { Authorization: "Bearer ftok" } } as any);
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));

    ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data));
      if (!m.method) return;
      const d = facingDelta(turtle.facing);
      const fwd = { x: turtle.x + d.x, y: turtle.y, z: turtle.z + d.z };
      const reply = (result: unknown[]) => ws.send(JSON.stringify({ id: m.id, result }));

      if (m.method === "turtle.getFuelLevel") return reply([turtle.fuel]);
      if (m.method === "turtle.getFuelLimit") return reply([turtle.fuelLimit]);
      if (m.method === "turtle.turnLeft") { turtle.facing = turnLeftFacing(turtle.facing); return reply([true]); }
      if (m.method === "turtle.turnRight") { turtle.facing = turnRightFacing(turtle.facing); return reply([true]); }
      if (m.method === "turtle.select") { turtle.selected = m.params[0]; return reply([true]); }
      if (m.method === "turtle.getItemDetail") return reply([turtle.slots.get(m.params[0]) ?? null]);
      if (m.method === "turtle.forward") {
        if (chests.has(posKey(fwd)) || turtle.fuel <= 0) return reply([false, "obstructed"]);
        turtle.x = fwd.x; turtle.y = fwd.y; turtle.z = fwd.z; turtle.fuel--;
        return reply([true]);
      }
      if (m.method === "turtle.up") { turtle.y++; turtle.fuel--; return reply([true]); }
      if (m.method === "turtle.down") { turtle.y--; turtle.fuel--; return reply([true]); }
      const targetPosForSide = (side: string) =>
        side === "top" ? { x: turtle.x, y: turtle.y + 1, z: turtle.z }
        : side === "bottom" ? { x: turtle.x, y: turtle.y - 1, z: turtle.z }
        : fwd;

      if (m.method === "peripheral.call") {
        const chest = chests.get(posKey(targetPosForSide(m.params[0])));
        if (!chest) return reply([null]);
        if (m.params[1] === "size") return reply([chest.size]);
        if (m.params[1] === "list") {
          const obj: Record<number, { name: string; count: number }> = {};
          if (chest.coal > 0) obj[1] = { name: "minecraft:coal", count: chest.coal };
          if (chest.marker > 0) obj[chest.size - 4] = { name: "minecraft:cobblestone", count: chest.marker };
          return reply([obj]);
        }
      }
      if (m.method === "turtle.suck" || m.method === "turtle.suckUp" || m.method === "turtle.suckDown") {
        const side = m.method === "turtle.suckUp" ? "top" : m.method === "turtle.suckDown" ? "bottom" : "front";
        const chest = chests.get(posKey(targetPosForSide(side)));
        if (!chest || chest.coal <= 0) return reply([false]);
        const take = Math.min(64, chest.coal);
        chest.coal -= take;
        turtle.slots.set(1, { name: "minecraft:coal", count: take });
        return reply([true]);
      }
      if (m.method === "turtle.refuel") {
        const cur = turtle.slots.get(turtle.selected);
        if (!cur || cur.name !== "minecraft:coal") return reply([false]);
        const n = Math.min(cur.count, m.params[0] ?? cur.count);
        cur.count -= n;
        if (cur.count <= 0) turtle.slots.delete(turtle.selected);
        turtle.fuel = Math.min(turtle.fuelLimit, turtle.fuel + n * 80);
        return reply([true]);
      }
      if (m.method === "turtle.drop" || m.method === "turtle.dropUp" || m.method === "turtle.dropDown") {
        const side = m.method === "turtle.dropUp" ? "top" : m.method === "turtle.dropDown" ? "bottom" : "front";
        const chest = chests.get(posKey(targetPosForSide(side)));
        const cur = turtle.slots.get(turtle.selected);
        if (chest && cur && cur.name === "minecraft:coal") chest.coal += cur.count;
        turtle.slots.delete(turtle.selected);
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

  test("auto-refuels from primary + radius-5 chest up to 10000, ignores unauthorized chest, then completes navigation", async () => {
    const job: any = await (await fetch(`http://${base}/api/turtles/fuel-turtle/navigate`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ x: 0, y: 0, z: -4 }),
    })).json();

    expect(job.status).toBe("done");
    // Turtle reached final destination (0, 0, -4)
    expect({ x: turtle.x, y: turtle.y, z: turtle.z }).toEqual({ x: 0, y: 0, z: -4 });
    // Turtle charged up to ~10000 (well above minimum 5000!)
    expect(turtle.fuel).toBeGreaterThanOrEqual(9900);
    // Primary chest was emptied
    expect(chests.get(posKey({ x: 2, y: 0, z: 0 }))!.coal).toBe(0);
    // Unauthorized chest (no 10x cobblestone marker) was NEVER touched!
    expect(chests.get(posKey({ x: 3, y: 0, z: 0 }))!.coal).toBe(64);
    // Nearby authorized chest within radius 5 supplied the rest
    expect(chests.get(posKey({ x: 5, y: 0, z: 0 }))!.coal).toBeLessThan(128);
  });
}
