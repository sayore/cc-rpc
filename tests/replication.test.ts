import { expect, test } from "bun:test";
import { parseClientTokens, parseDeviceTokens } from "../gateway/auth";
import { craftComputer, craftDiskDrive, craftTurtle, craftWiredModem } from "../gateway/crafting";
import { startGateway } from "../gateway/server";

test("full self-replication crafting recipes (computer, turtle, disk_drive, wired_modem)", async () => {
  const slots = new Map<number, { name: string; count: number }>([
    [4, { name: "minecraft:stone", count: 32 }],
    [8, { name: "minecraft:redstone", count: 8 }],
    [12, { name: "minecraft:glass_pane", count: 4 }],
    [13, { name: "minecraft:iron_ingot", count: 16 }],
    [14, { name: "minecraft:chest", count: 2 }],
  ]);
  let selected = 1;

  const rpc = async (method: string, params: unknown[]): Promise<unknown[]> => {
    if (method === "turtle.select") { selected = params[0] as number; return [true]; }
    if (method === "turtle.getItemDetail") return [slots.get(params[0] as number) ?? null];
    if (method === "turtle.transferTo") {
      const dst = params[0] as number;
      const src = slots.get(selected);
      if (!src) return [false];
      const cnt = Math.min(src.count, (params[1] as number) ?? src.count);
      const ex = slots.get(dst);
      if (ex && ex.name !== src.name) return [false];
      if (ex) ex.count += cnt;
      else slots.set(dst, { name: src.name, count: cnt });
      src.count -= cnt;
      if (src.count <= 0) slots.delete(selected);
      return [true];
    }
    if (method === "turtle.craft") {
      const ring = [1, 2, 3, 5, 7, 9, 10, 11];
      const uRing = [1, 2, 3, 5, 7, 9, 11];
      const consume = (ks: number[]) => {
        for (const k of ks) {
          const it = slots.get(k)!;
          it.count--;
          if (it.count <= 0) slots.delete(k);
        }
      };
      if (uRing.every((k) => slots.get(k)?.name === "minecraft:stone") && slots.get(6)?.name === "minecraft:redstone" && slots.get(10)?.name === "minecraft:glass_pane") {
        consume([...uRing, 6, 10]);
        slots.set(1, { name: "computercraft:computer_normal", count: 1 });
        return [true];
      }
      if (uRing.every((k) => slots.get(k)?.name === "minecraft:iron_ingot") && slots.get(6)?.name === "computercraft:computer_normal" && slots.get(10)?.name === "minecraft:chest") {
        consume([...uRing, 6, 10]);
        slots.set(1, { name: "computercraft:turtle_normal", count: 1 });
        return [true];
      }
      if (uRing.every((k) => slots.get(k)?.name === "minecraft:stone") && slots.get(6)?.name === "minecraft:redstone" && slots.get(10)?.name === "minecraft:redstone") {
        consume([...uRing, 6, 10]);
        slots.set(1, { name: "computercraft:disk_drive", count: 1 });
        return [true];
      }
      if (ring.every((k) => slots.get(k)?.name === "minecraft:stone") && slots.get(6)?.name === "minecraft:redstone") {
        consume([...ring, 6]);
        slots.set(1, { name: "computercraft:wired_modem", count: 1 });
        return [true];
      }
      return [false];
    }
    return [false];
  };

  expect(await craftComputer(rpc)).toBe(true);
  expect(await craftTurtle(rpc)).toBe(true);
  expect([...slots.values()].some((s) => s.name === "computercraft:turtle_normal")).toBe(true);
  expect(await craftDiskDrive(rpc)).toBe(true);
  expect(await craftWiredModem(rpc)).toBe(true);
});

test("zero-touch auto-enrollment ticket boots newborn turtle with exact birth coordinates", async () => {
  const server = startGateway({
    port: 0,
    hostname: "127.0.0.1",
    deviceTokens: parseDeviceTokens(""),
    clientTokens: parseClientTokens("admin"),
  });
  const base = `127.0.0.1:${server.port}`;

  try {
    // 1. Mint single-use birth ticket with exact coordinates
    const minted: any = await (await fetch(`http://${base}/api/bootstrap/ticket`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer admin" },
      body: JSON.stringify({
        serverId: "cctest",
        prefix: "gen2",
        spawnPos: { x: 5, y: 1, z: -3 },
        spawnFacing: "east",
        maxUses: 1,
      }),
    })).json();
    expect(minted.ticket).toBeTruthy();
    expect(minted.diskCmd).toContain("/disk-startup.lua?enroll=");

    // 2. Disk startup & agent installer embed the enroll ticket
    const diskLua = await (await fetch(`http://${base}/disk-startup.lua?enroll=${minted.ticket}`)).text();
    expect(diskLua).toContain(minted.ticket);
    const agentLua = await (await fetch(`http://${base}/agent.lua?enroll=${minted.ticket}`)).text();
    expect(agentLua).toContain(`settings.set('rpc.enroll', '${minted.ticket}')`);

    // 3. Newborn turtle calls /pair/auto-enroll -> gets long-term token & exact birth coords
    const enrolled: any = await (await fetch(`http://${base}/pair/auto-enroll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket: minted.ticket, kind: "turtle", computerId: 99 }),
    })).json();
    expect(enrolled.ok).toBe(true);
    expect(enrolled.name).toBe("gen2-99");
    expect(typeof enrolled.token).toBe("string");

    // 4. Single-use ticket cannot be reused
    const reuse = await fetch(`http://${base}/pair/auto-enroll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket: minted.ticket, kind: "turtle", computerId: 100 }),
    });
    expect(reuse.status).toBe(401);

    // 5. Newborn turtle immediately connects to /agent via WebSocket and has exact birth coords!
    const ws = new WebSocket(`ws://${base}/agent`, { headers: { Authorization: `Bearer ${enrolled.token}` } } as any);
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));
    await Bun.sleep(30);

    const stored = server.store.getDevice("gen2-99")!;
    expect(stored.serverId).toBe("cctest");
    expect(stored.pos).toEqual({ x: 5, y: 1, z: -3 });
    expect(stored.facing).toBe("east");
    ws.close();
  } finally {
    server.stop(true);
  }
});
