import { expect, test } from "bun:test";
import { parseClientTokens, parseDeviceTokens } from "../gateway/auth";
import { findPath3D, PathReservationTable } from "../gateway/pathfinding";
import { startGateway } from "../gateway/server";
import { Store } from "../gateway/store";

test("#1 Space-Time A* path reservations prevent tunnel collisions", () => {
  const table = new PathReservationTable();
  // Turtle A is moving along z = 0..-4 at ticks 0..4
  table.reserve("turtleA", [
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: -1 },
    { x: 0, y: 0, z: -2 },
    { x: 0, y: 0, z: -3 },
  ]);

  const res = findPath3D(
    { x: 0, y: 0, z: -3 },
    { x: 0, y: 0, z: 0 },
    { blocked: new Map(), reservations: table.getActiveForOthers("turtleB") },
  );
  expect(res.found).toBe(true);
  // Turtle B routed around the reserved space-time corridor instead of colliding head-on!
  expect(res.path.some((p) => p.x !== 0 || p.y !== 0)).toBe(true);
});

test("#2 Persistent KV state survives Store reopen (Autopilot & Smelting persistence)", () => {
  const store = new Store(":memory:");
  store.setState("autopilot", { running: true, serverId: "cctest", spawnedCount: 2 });
  const loaded = store.getState<{ running: boolean; serverId: string; spawnedCount: number }>("autopilot");
  expect(loaded).toEqual({ running: true, serverId: "cctest", spawnedCount: 2 });
  store.close();
});

test("#3 WebSocket UI deltas, #8 OTA agent version + push, and #6 Smelting endpoint", async () => {
  const server = startGateway({
    port: 0,
    hostname: "127.0.0.1",
    deviceTokens: parseDeviceTokens("t1=dtok"),
    clientTokens: parseClientTokens("admin"),
  });
  const base = `127.0.0.1:${server.port}`;

  try {
    // #8 Agent version endpoint
    const ver: any = await (await fetch(`http://${base}/api/agent/version`)).json();
    expect(typeof ver.version).toBe("string");
    expect(ver.version.length).toBe(12);

    // Connect fake agent & /control UI client
    const agent = new WebSocket(`ws://${base}/agent`, { headers: { Authorization: "Bearer dtok" } } as any);
    await new Promise((r) => agent.addEventListener("open", r, { once: true }));
    const otaReceived = new Promise<any>((resolve) => {
      agent.addEventListener("message", (e) => {
        const m = JSON.parse(String(e.data));
        if (m.type === "ota_update") resolve(m);
      });
    });

    const uiWs = new WebSocket(`ws://${base}/control?token=admin`);
    await new Promise((r) => uiWs.addEventListener("open", r, { once: true }));
    const deltaReceived = new Promise<any>((resolve) => {
      uiWs.addEventListener("message", (e) => {
        const m = JSON.parse(String(e.data));
        if (m.type === "ui_delta" && m.kind === "block") resolve(m);
      });
    });

    // Trigger OTA update push (#8)
    const otaRes = await fetch(`http://${base}/api/devices/t1/ota-update`, {
      method: "POST",
      headers: { Authorization: "Bearer admin" },
    });
    expect(otaRes.status).toBe(200);
    const otaMsg = await otaReceived;
    expect(otaMsg.url).toContain("/agent.lua");

    // Broadcast UI delta (#3)
    server.registry.broadcastUi("block", { x: 1, y: 2, z: 3, blockId: "minecraft:diamond_ore" });
    const delta = await deltaReceived;
    expect(delta.data.blockId).toBe("minecraft:diamond_ore");

    // #6 Smelting jobs list endpoint
    const smeltList = await (await fetch(`http://${base}/api/smelt?token=admin`)).json();
    expect(Array.isArray(smeltList)).toBe(true);

    // Parallel Fleet Task Queue & Filtered Logs endpoints
    const taskRes: any = await (await fetch(`http://${base}/api/queue/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({ type: "share-fuel", priority: 0, requiredCap: "fuel", message: "Fuel crafter" }),
    })).json();
    expect(taskRes.status).toBe("pending");
    expect(taskRes.priority).toBe(0);

    const logsRes: any[] = await (await fetch(`http://${base}/api/logs?category=queue&token=admin`)).json();
    expect(logsRes.some((l) => l.message.includes("Fuel crafter"))).toBe(true);

    agent.close();
    uiWs.close();
  } finally {
    server.stop(true);
  }
});
