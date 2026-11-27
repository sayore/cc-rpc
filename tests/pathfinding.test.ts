import { afterAll, beforeAll, expect, test } from "bun:test";
import { zipSync } from "fflate";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClientTokens, parseDeviceTokens } from "../gateway/auth";
import { facingDelta, findPath3D, posKey, turnLeftFacing, turnRightFacing, type Facing } from "../gateway/pathfinding";
import { startGateway } from "../gateway/server";

test("A* 3D routes around walls and other devices without collisions", () => {
  const blocked = new Map<string, string>();
  // Wall at z = -2 from x = -1..1, y = 0..1
  for (let x = -1; x <= 1; x++) {
    for (let y = 0; y <= 1; y++) {
      blocked.set(posKey({ x, y, z: -2 }), "minecraft:stone");
    }
  }
  // Another turtle parked at (2, 0, -2)
  blocked.set(posKey({ x: 2, y: 0, z: -2 }), "device:other-turtle");

  const res = findPath3D({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -4 }, { blocked });
  expect(res.found).toBe(true);
  expect(res.path[0]).toEqual({ x: 0, y: 0, z: 0 });
  expect(res.path[res.path.length - 1]).toEqual({ x: 0, y: 0, z: -4 });

  // Verify zero collisions and each step is Manhattan distance 1
  for (let i = 1; i < res.path.length; i++) {
    const k = posKey(res.path[i]);
    expect(blocked.has(k)).toBe(false);
    const dx = Math.abs(res.path[i].x - res.path[i - 1].x);
    const dy = Math.abs(res.path[i].y - res.path[i - 1].y);
    const dz = Math.abs(res.path[i].z - res.path[i - 1].z);
    expect(dx + dy + dz).toBe(1);
  }
});

test("A* stops adjacent to ore with goalTolerance=1", () => {
  const blocked = new Map<string, string>();
  blocked.set(posKey({ x: 0, y: 0, z: -3 }), "minecraft:diamond_ore");
  const res = findPath3D({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -3 }, { blocked, goalTolerance: 1 });
  expect(res.found).toBe(true);
  expect(res.path[res.path.length - 1]).toEqual({ x: 0, y: 0, z: -2 });
});

describeSimulatedWorld();

function describeSimulatedWorld() {
  const texDir = join(tmpdir(), `cccontroller-tex-${Date.now()}`);
  let server: ReturnType<typeof startGateway>;
  let ws: WebSocket;
  let base: string;

  // Simulated Minecraft voxel world
  const world = new Map<string, string>([
    [posKey({ x: 0, y: 0, z: -1 }), "minecraft:stone"], // hidden obstacle not yet in gateway DB!
    [posKey({ x: 0, y: 0, z: -3 }), "minecraft:diamond_ore"],
  ]);
  const turtle = { x: 0, y: 0, z: 0, facing: "north" as Facing };

  beforeAll(async () => {
    server = startGateway({
      port: 0,
      hostname: "127.0.0.1",
      texturesDir: texDir,
      deviceTokens: parseDeviceTokens("miner-01=mtok"),
      clientTokens: parseClientTokens("admin"),
    });
    base = `127.0.0.1:${server.port}`;

    // Register miner-01 in store so telemetry/position persists
    server.store.upsertDevice({ name: "miner-01", tokenHash: "static-miner", kind: "turtle" });
    server.store.updateDeviceTelemetry("miner-01", { pos: { x: 0, y: 0, z: 0 }, facing: "north" });

    ws = new WebSocket(`ws://${base}/agent`, { headers: { Authorization: "Bearer mtok" } } as any);
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));
    ws.send(JSON.stringify({ type: "hello", kind: "turtle", pos: { x: 0, y: 0, z: 0 }, fuel: 1000 }));

    ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data));
      if (!m.method) return;
      const d = facingDelta(turtle.facing);
      const fwd = { x: turtle.x + d.x, y: turtle.y, z: turtle.z + d.z };
      const up = { x: turtle.x, y: turtle.y + 1, z: turtle.z };
      const down = { x: turtle.x, y: turtle.y - 1, z: turtle.z };

      const reply = (result: unknown[]) => ws.send(JSON.stringify({ id: m.id, result }));
      if (m.method === "gps.locate") return reply([turtle.x, turtle.y, turtle.z]);
      if (m.method === "program.run") return reply(["ran:" + m.params[1]]);
      if (m.method === "turtle.getItemDetail") {
        return reply(m.params[0] === 1 ? [{ name: "minecraft:diamond", count: 12 }] : [null]);
      }
      if (m.method === "peripheral.getNames") return reply([["front", "minecraft:chest_0"]]);
      if (m.method === "peripheral.getMethods") return reply([["list", "size"]]);
      if (m.method === "peripheral.call") {
        if (m.params[1] === "size") return reply([27]);
        if (m.params[1] === "list") return reply([{ 1: { name: "minecraft:iron_ingot", count: 64 }, 2: { name: "create:brass_ingot", count: 16 } }]);
      }
      if (m.method === "turtle.turnLeft") { turtle.facing = turnLeftFacing(turtle.facing); return reply([true]); }
      if (m.method === "turtle.turnRight") { turtle.facing = turnRightFacing(turtle.facing); return reply([true]); }
      if (m.method === "turtle.back") {
        const back = { x: turtle.x - d.x, y: turtle.y, z: turtle.z - d.z };
        if (world.has(posKey(back))) return reply([false, "Movement obstructed"]);
        turtle.x = back.x; turtle.y = back.y; turtle.z = back.z;
        return reply([true]);
      }
      if (m.method === "turtle.forward") {
        if (world.has(posKey(fwd))) return reply([false, "Movement obstructed"]);
        turtle.x = fwd.x; turtle.y = fwd.y; turtle.z = fwd.z;
        return reply([true]);
      }
      if (m.method === "turtle.up") {
        if (world.has(posKey(up))) return reply([false, "Movement obstructed"]);
        turtle.y = up.y; return reply([true]);
      }
      if (m.method === "turtle.down") {
        if (world.has(posKey(down))) return reply([false, "Movement obstructed"]);
        turtle.y = down.y; return reply([true]);
      }
      if (m.method === "turtle.inspect") {
        const b = world.get(posKey(fwd));
        return reply(b ? [true, { name: b }] : [false, "No block to inspect"]);
      }
      if (m.method === "turtle.inspectUp") {
        const b = world.get(posKey(up));
        return reply(b ? [true, { name: b }] : [false, "No block to inspect"]);
      }
      if (m.method === "turtle.inspectDown") {
        const b = world.get(posKey(down));
        return reply(b ? [true, { name: b }] : [false, "No block to inspect"]);
      }
      if (m.method === "turtle.dig") {
        const ok = world.delete(posKey(fwd));
        return reply([ok]);
      }
      if (m.method === "turtle.digUp") {
        const ok = world.delete(posKey(up));
        return reply([ok]);
      }
      if (m.method === "turtle.digDown") {
        const ok = world.delete(posKey(down));
        return reply([ok]);
      }
      reply([false, "unknown"]);
    });
    await Bun.sleep(40);
  });

  afterAll(() => {
    ws.close();
    server.stop(true);
    rmSync(texDir, { recursive: true, force: true });
  });

  test("turtle replans around hidden obstacle, reports it to 3D map, and mines diamond ore", async () => {
    // Tell gateway about the diamond ore at (0,0,-3), but NOT the hidden stone at (0,0,-1)
    await fetch(`http://${base}/api/blocks`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ x: 0, y: 0, z: -3, blockId: "minecraft:diamond_ore" }),
    });

    const job: any = await (await fetch(`http://${base}/api/turtles/miner-01/mine-ores`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ veinScan: false }),
    })).json();

    expect(job.status).toBe("done");
    expect(job.progress.mined).toBe(1);
    expect(world.has(posKey({ x: 0, y: 0, z: -3 }))).toBe(false); // diamond ore mined!

    // Hidden stone at (0,0,-1) was discovered & persisted to our 3D world map!
    const blocks: any[] = await (await fetch(`http://${base}/api/blocks?token=admin`)).json();
    expect(blocks.some((b) => b.x === 0 && b.y === 0 && b.z === -1 && b.blockId === "minecraft:stone")).toBe(true);
    expect(blocks.some((b) => b.x === 0 && b.y === 0 && b.z === -3)).toBe(false);
  });

  test("resource pack / jar texture upload and serving", async () => {
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const zipBytes = zipSync({
      "assets/minecraft/textures/block/diamond_ore.png": fakePng,
      "assets/create/textures/block/depot.png": fakePng,
      "assets/minecraft/textures/item/ignore_me.png": fakePng,
    });

    const upRes = await (await fetch(`http://${base}/api/textures/upload`, {
      method: "POST",
      headers: { Authorization: "Bearer admin" },
      body: zipBytes,
    })).json() as any;

    expect(upRes.ok).toBe(true);
    expect(upRes.imported).toBe(2);
    expect(upRes.namespaces).toEqual(["create", "minecraft"]);

    const texRes = await fetch(`http://${base}/api/textures/minecraft/diamond_ore.png`);
    expect(texRes.status).toBe(200);
    expect(texRes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await texRes.arrayBuffer())).toEqual(fakePng);
  });

  test("GPS + facing auto-calibration and custom Lua program execution", async () => {
    // Move turtle to a real large MC coordinate facing east, while DB still thinks north
    turtle.x = 1240;
    turtle.y = 64;
    turtle.z = -850;
    turtle.facing = "east";

    const cal: any = await (await fetch(`http://${base}/api/turtles/miner-01/calibrate`, {
      method: "POST",
      headers: { Authorization: "Bearer admin" },
    })).json();
    expect(cal.pos).toEqual({ x: 1240, y: 64, z: -850 });
    expect(cal.facing).toBe("east");

    const prog: any = await (await fetch(`http://${base}/api/turtles/miner-01/program`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ program: "custom-lua", params: { name: "test-prog", code: "return 123" } }),
    })).json();
    expect(prog.status).toBe("done");
    expect(prog.message).toContain("ran:test-prog");
  });

  test("scanning turtle & chest inventories persists items and supports item search", async () => {
    // Place a chest in front of the turtle (east of 1240,64,-850 -> 1241,64,-850)
    world.set(posKey({ x: 1241, y: 64, z: -850 }), "minecraft:chest");

    // 360° scan discovers the chest AND reads its contents at (1241, 64, -850)
    await fetch(`http://${base}/api/turtles/miner-01/scan`, {
      method: "POST",
      headers: { Authorization: "Bearer admin" },
    });

    // Active inventory scan reads turtle slots + attached/wired chests
    const scanRes: any = await (await fetch(`http://${base}/api/devices/miner-01/scan-inventories`, {
      method: "POST",
      headers: { Authorization: "Bearer admin" },
    })).json();
    expect(scanRes.ok).toBe(true);
    expect(scanRes.scanned).toContain("device:miner-01");

    // Search for "diamond" -> finds turtle inventory
    const diamonds: any[] = await (await fetch(`http://${base}/api/inventories?q=diamond&token=admin`)).json();
    expect(diamonds.some((i) => i.ownerKey === "device:miner-01" && i.slots[0].count === 12)).toBe(true);

    // Search for "brass_ingot" -> finds the scanned chest with exact 3D coordinates!
    const brass: any[] = await (await fetch(`http://${base}/api/inventories?q=brass_ingot&token=admin`)).json();
    expect(brass.some((i) => i.ownerKey === "block:1241,64,-850" && i.pos.x === 1241)).toBe(true);
  });
}
