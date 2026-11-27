import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseClientTokens, parseDeviceTokens } from "../gateway/auth";
import { facingDelta, posKey, turnLeftFacing, turnRightFacing, type Facing } from "../gateway/pathfinding";
import { startGateway } from "../gateway/server";

interface SimTurtle {
  name: string;
  x: number;
  y: number;
  z: number;
  facing: Facing;
  selected: number;
  slots: Map<number, { name: string; count: number }>;
  ws?: WebSocket;
}

test("3-turtle logistics chain: miner delivers cobble -> crafter crafts furnace -> delivers to logger", async () => {
  const server = startGateway({
    port: 0,
    hostname: "127.0.0.1",
    deviceTokens: parseDeviceTokens("miner-01=t1,crafter-01=t2,logger-01=t3"),
    clientTokens: parseClientTokens("admin"),
  });
  const base = `127.0.0.1:${server.port}`;

  const turtles: Record<string, SimTurtle> = {
    "miner-01": {
      name: "miner-01", x: 0, y: 0, z: 0, facing: "north", selected: 1,
      slots: new Map([[1, { name: "minecraft:cobblestone", count: 16 }]]),
    },
    "crafter-01": {
      name: "crafter-01", x: 3, y: 0, z: 0, facing: "north", selected: 1,
      slots: new Map(),
    },
    "logger-01": {
      name: "logger-01", x: 6, y: 0, z: 0, facing: "north", selected: 1,
      slots: new Map(),
    },
  };

  function addItem(t: SimTurtle, name: string, count: number) {
    for (const [s, cur] of t.slots.entries()) {
      if (cur.name === name) { cur.count += count; return; }
    }
    for (let s = 1; s <= 16; s++) {
      if (!t.slots.has(s)) { t.slots.set(s, { name, count }); return; }
    }
  }

  function findTurtleAt(x: number, y: number, z: number): SimTurtle | null {
    return Object.values(turtles).find((t) => t.x === x && t.y === y && t.z === z) ?? null;
  }

  try {
    const toks: Record<string, string> = { "miner-01": "t1", "crafter-01": "t2", "logger-01": "t3" };
    for (const t of Object.values(turtles)) {
      server.store.upsertDevice({ name: t.name, tokenHash: `static-${t.name}`, kind: "turtle" });
      server.store.updateDeviceTelemetry(t.name, { pos: { x: t.x, y: t.y, z: t.z }, facing: t.facing, fuel: 5000, fuelLimit: 20000 });

      const ws = new WebSocket(`ws://${base}/agent`, { headers: { Authorization: `Bearer ${toks[t.name]}` } } as any);
      t.ws = ws;
      await new Promise((r) => ws.addEventListener("open", r, { once: true }));

      ws.addEventListener("message", (e) => {
        const m = JSON.parse(String(e.data));
        if (!m.method) return;
        const d = facingDelta(t.facing);
        const fwd = { x: t.x + d.x, y: t.y, z: t.z + d.z };
        const reply = (result: unknown[]) => ws.send(JSON.stringify({ id: m.id, result }));

        if (m.method === "turtle.turnLeft") { t.facing = turnLeftFacing(t.facing); return reply([true]); }
        if (m.method === "turtle.turnRight") { t.facing = turnRightFacing(t.facing); return reply([true]); }
        if (m.method === "turtle.select") { t.selected = m.params[0]; return reply([true]); }
        if (m.method === "turtle.getItemDetail") return reply([t.slots.get(m.params[0]) ?? null]);
        if (m.method === "turtle.inspect" || m.method === "turtle.inspectUp" || m.method === "turtle.inspectDown") {
          const tx = m.method === "turtle.inspect" ? fwd.x : t.x;
          const ty = m.method === "turtle.inspectUp" ? t.y + 1 : m.method === "turtle.inspectDown" ? t.y - 1 : t.y;
          const tz = m.method === "turtle.inspect" ? fwd.z : t.z;
          const hit = findTurtleAt(tx, ty, tz);
          return hit ? reply([true, { name: "computercraft:turtle_normal", state: { facing: hit.facing } }]) : reply([false]);
        }
        if (m.method === "turtle.forward") {
          if (findTurtleAt(fwd.x, fwd.y, fwd.z)) return reply([false, "obstructed"]);
          t.x = fwd.x; t.y = fwd.y; t.z = fwd.z; return reply([true]);
        }
        if (m.method === "turtle.up") { t.y++; return reply([true]); }
        if (m.method === "turtle.down") { t.y--; return reply([true]); }
        if (m.method === "turtle.transferTo") {
          const dst = m.params[0];
          const src = t.slots.get(t.selected);
          if (!src) return reply([false]);
          const cnt = Math.min(src.count, m.params[1] ?? src.count);
          const existing = t.slots.get(dst);
          if (existing && existing.name !== src.name) return reply([false]);
          if (existing) existing.count += cnt;
          else t.slots.set(dst, { name: src.name, count: cnt });
          src.count -= cnt;
          if (src.count <= 0) t.slots.delete(t.selected);
          return reply([true]);
        }
        if (m.method === "turtle.drop" || m.method === "turtle.dropUp" || m.method === "turtle.dropDown") {
          const target = m.method === "turtle.dropUp" ? findTurtleAt(t.x, t.y + 1, t.z)
            : m.method === "turtle.dropDown" ? findTurtleAt(t.x, t.y - 1, t.z)
            : findTurtleAt(fwd.x, fwd.y, fwd.z);
          const src = t.slots.get(t.selected);
          if (!target || !src) return reply([false]);
          const cnt = Math.min(src.count, m.params[0] ?? src.count);
          addItem(target, src.name, cnt);
          src.count -= cnt;
          if (src.count <= 0) t.slots.delete(t.selected);
          return reply([true]);
        }
        if (m.method === "turtle.craft") {
          // Verify 8 cobblestone in ring slots [1,2,3,5,7,9,10,11]
          const ring = [1, 2, 3, 5, 7, 9, 10, 11];
          const ok = ring.every((s) => t.slots.get(s)?.name === "minecraft:cobblestone");
          if (!ok) return reply([false]);
          for (const s of ring) {
            const it = t.slots.get(s)!;
            it.count--;
            if (it.count <= 0) t.slots.delete(s);
          }
          addItem(t, "minecraft:furnace", 1);
          return reply([true]);
        }
        reply([false]);
      });
    }
    await Bun.sleep(40);

    const order: any = await (await fetch(`http://${base}/api/logistics/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({
        requester: "logger-01",
        itemId: "minecraft:furnace",
        count: 1,
        crafter: "crafter-01",
        miner: "miner-01",
      }),
    })).json();

    expect(order.status).toBe("done");
    // logger-01 now holds the freshly crafted minecraft:furnace!
    const hasFurnace = [...turtles["logger-01"].slots.values()].some((s) => s.name === "minecraft:furnace" && s.count === 1);
    expect(hasFurnace).toBe(true);
    // miner-01 spent 8 of its 16 cobblestone
    expect(turtles["miner-01"].slots.get(1)?.count).toBe(8);

    // Fuel-budget gate: when miner has only 50 fuel (below steps*1.5 + 240 overhead), non-drive order is rejected!
    server.store.updateDeviceTelemetry("miner-01", { fuel: 50 });
    const rejected: any = await (await fetch(`http://${base}/api/logistics/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({
        requester: "logger-01",
        itemId: "minecraft:oak_planks",
        count: 1,
        crafter: "crafter-01",
        miner: "miner-01",
      }),
    })).json();
    expect(rejected.status).toBe("failed");
    expect(rejected.message).toContain("Insufficient fuel budget");
  } finally {
    for (const t of Object.values(turtles)) t.ws?.close();
    server.stop(true);
  }
});
