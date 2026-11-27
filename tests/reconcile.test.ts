import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseClientTokens, parseDeviceTokens } from "../gateway/auth";
import { facingDelta, posKey, turnLeftFacing, turnRightFacing, type Facing } from "../gateway/pathfinding";
import { applyTransform, matchSubmaps, type FrameTransform } from "../gateway/reconcile";
import { startGateway } from "../gateway/server";

test("4-rotation voxel patch matcher recovers exact rotated+translated transform and probe targets", () => {
  const trueTf: FrameTransform = { dx: 10, dy: 2, dz: -5, rotY: 90 };
  const localPatch = [
    { x: 0, y: 0, z: 0, blockId: "minecraft:birch_log" },
    { x: 1, y: 0, z: 0, blockId: "minecraft:chest" },
    { x: 2, y: 0, z: 1, blockId: "create:depot" },
    { x: 0, y: 1, z: 0, blockId: "minecraft:birch_log" },
  ];
  // Global map has all transformed local blocks PLUS an extra distinctive block (diamond_ore) for probing
  const globalMap = [
    ...localPatch.map((b) => ({ ...applyTransform(b, trueTf), blockId: b.blockId })),
    { ...applyTransform({ x: 0, y: 0, z: -2 }, trueTf), blockId: "minecraft:diamond_ore" },
  ];

  const cands = matchSubmaps("frame:t2", localPatch, "global", globalMap);
  expect(cands.length).toBeGreaterThan(0);
  expect(cands[0].transform).toEqual(trueTf);
  expect(cands[0].matches).toBe(4);
  expect(cands[0].conflicts).toBe(0);
  expect(cands[0].probeTargets.some((p) => p.expectedBlockId === "minecraft:diamond_ore" && p.sourcePos.z === -2)).toBe(true);
});

describeReconcileE2E();

function describeReconcileE2E() {
  let server: ReturnType<typeof startGateway>;
  let ws: WebSocket;
  let base: string;

  // Simulated turtle in its OWN local frame (0,0,0) facing north
  // True global transform is dx=20, dy=0, dz=10, rotY=0
  const localWorld = new Map<string, { name: string; state?: Record<string, unknown>; computerId?: number }>([
    [posKey({ x: 0, y: 0, z: -2 }), { name: "minecraft:diamond_ore" }], // probe target!
    [posKey({ x: 1, y: 0, z: 0 }), { name: "computercraft:computer_advanced", state: { facing: "east" }, computerId: 77 }],
  ]);
  const turtle = { x: 0, y: 0, z: 0, facing: "north" as Facing };
  let computerBelow = false;
  let dropForwardReply = false;
  let droppedSteps = 0;

  beforeAll(async () => {
    server = startGateway({
      port: 0, hostname: "127.0.0.1",
      deviceTokens: parseDeviceTokens("scout-01=stok"),
      clientTokens: parseClientTokens("admin"),
    });
    base = `127.0.0.1:${server.port}`;

    // Register scout-01 in its own unanchored local frame
    server.store.upsertDevice({ name: "scout-01", tokenHash: "static-scout", kind: "turtle", computerId: 12 });
    server.store.updateDeviceTelemetry("scout-01", { frameId: "frame:scout-01", pos: { x: 0, y: 0, z: 0 }, facing: "north", fuel: 5000 });

    // Seed global map & local submap with overlapping distinctive blocks (shift dx=20, dz=10, rotY=0)
    const overlap = [
      { x: 2, y: 0, z: 2, blockId: "minecraft:birch_log" },
      { x: 3, y: 0, z: 2, blockId: "minecraft:chest" },
      { x: 4, y: 0, z: 3, blockId: "create:depot" },
    ];
    for (const b of overlap) {
      server.store.upsertSubmapBlock({ serverId: "default", frameId: "frame:scout-01", ...b });
      server.store.upsertBlock({ serverId: "default", x: b.x + 20, y: b.y, z: b.z + 10, blockId: b.blockId, state: {} });
    }
    // Add the unseen probe block to global map at (20, 0, 8) -> maps to local (0, 0, -2)
    server.store.upsertBlock({ serverId: "default", x: 20, y: 0, z: 8, blockId: "minecraft:diamond_ore", state: {} });

    ws = new WebSocket(`ws://${base}/agent`, { headers: { Authorization: "Bearer stok" } } as any);
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));

    ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data));
      if (!m.method) return;
      const d = facingDelta(turtle.facing);
      const fwd = { x: turtle.x + d.x, y: turtle.y, z: turtle.z + d.z };
      const reply = (result: unknown[]) => ws.send(JSON.stringify({ id: m.id, result }));

      if (m.method === "turtle.turnLeft") { turtle.facing = turnLeftFacing(turtle.facing); return reply([true]); }
      if (m.method === "turtle.turnRight") { turtle.facing = turnRightFacing(turtle.facing); return reply([true]); }
      if (m.method === "turtle.forward") {
        if (localWorld.has(posKey(fwd))) return reply([false]);
        turtle.x = fwd.x; turtle.y = fwd.y; turtle.z = fwd.z;
        if (dropForwardReply) {
          droppedSteps++;
          ws.close();
          return;
        }
        return reply([true]);
      }
      if (m.method === "turtle.up") { turtle.y++; return reply([true]); }
      if (m.method === "turtle.down") { turtle.y--; return reply([true]); }
      if (m.method === "turtle.inspect") {
        const b = localWorld.get(posKey(fwd));
        return reply(b ? [true, { name: b.name, state: b.state ?? {} }] : [false]);
      }
      if (computerBelow && m.method === "turtle.inspectDown") {
        return reply([true, { name: "computercraft:computer_normal", state: { facing: "east" } }]);
      }
      if (m.method === "turtle.inspectUp" || m.method === "turtle.inspectDown") return reply([false]);
      if (m.method === "peripheral.call" && m.params[1] === "getID") {
        if (computerBelow && m.params[0] === "bottom") return reply([77]);
        const b = localWorld.get(posKey(fwd));
        return reply([b?.computerId ?? null]);
      }
      reply([false]);
    });
    await Bun.sleep(40);
  });

  afterAll(() => {
    ws.close();
    server.stop(true);
  });

  test("active confirmation subroutine probes predicted block and merges submap into global", async () => {
    const candsRes: any = await (await fetch(`http://${base}/api/reconcile/candidates?token=admin`)).json();
    expect(candsRes.candidates.length).toBeGreaterThan(0);
    const best = candsRes.candidates[0];
    expect(best.transform).toEqual({ dx: 20, dy: 0, dz: 10, rotY: 0 });

    const conf: any = await (await fetch(`http://${base}/api/reconcile/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ device: "scout-01", ...best }),
    })).json();

    expect(conf.confirmed).toBe(true);
    expect(conf.verifiedProbes).toBeGreaterThanOrEqual(1);
    const updated = server.store.getDevice("scout-01")!;
    expect(updated.frameId).toBe("global");
    expect(updated.pos!.x).toBe(20);
  });

  test("adjacent PC acts as instant anchor via peripheral.call(side, 'getID') without wired modem", async () => {
    // Register stationary PC #77 with NO position yet; turtle is now in global frame!
    server.store.upsertDevice({ name: "base-pc", tokenHash: "static-pc", kind: "computer", computerId: 77 });
    // Move scout-01 back to local (0,0,0) = global (20,0,10) and scan around -> sees PC #77 at east (+1,0,0) -> global (21,0,10)!
    turtle.x = 0; turtle.y = 0; turtle.z = 0; turtle.facing = "north";
    server.store.updateDeviceTelemetry("scout-01", { pos: { x: 20, y: 0, z: 10 }, facing: "north" });

    await fetch(`http://${base}/api/turtles/scout-01/scan`, {
      method: "POST",
      headers: { Authorization: "Bearer admin" },
    });

    const pc = server.store.getDevice("base-pc")!;
    expect(pc.pos).toEqual({ x: 21, y: 0, z: 10 });
    expect(pc.facing).toBe("east");
    expect(pc.frameId).toBe("global");
  });

  test("a known computer below a rotated local observer cannot establish yaw", async () => {
    computerBelow = true;
    turtle.x = 10; turtle.z = 10; turtle.facing = "east";
    server.store.updateDeviceTelemetry("scout-01", {
      frameId: "local:rotated", pos: { x: 0, y: 0, z: 0 }, facing: "north",
    });
    const job = await server.navigator.scanAround("scout-01", "test");
    expect(job.status).toBe("done");
    expect(server.store.getDevice("scout-01")!.frameId).toBe("local:rotated");
    computerBelow = false;
  });

  test("disconnect after a physical step cancels navigation and quarantines the pose", async () => {
    turtle.facing = "north";
    server.store.updateDeviceTelemetry("scout-01", {
      frameId: "global", poseState: "healthy", pos: { x: 10, y: 0, z: 10 }, facing: "north",
    });
    dropForwardReply = true;
    const job = await server.navigator.navigate("scout-01", { x: 10, y: 0, z: 8 }, {
      actor: "test", skipFuelCheck: true,
    });
    expect(droppedSteps).toBe(1);
    expect(job.status).toBe("cancelled");
    const device = server.store.getDevice("scout-01")!;
    expect(device.frameId).not.toBe("global");
    expect(device.poseState).not.toBe("healthy");
  });
}
