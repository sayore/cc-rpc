import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseClientTokens, parseDeviceTokens } from "../gateway/auth";
import { startGateway } from "../gateway/server";
import { connect } from "../sdk/client";

let server: ReturnType<typeof startGateway>;
let agent: WebSocket;
let base: string;

beforeAll(async () => {
  server = startGateway({
    port: 0,
    hostname: "127.0.0.1",
    requestTimeoutMs: 250,
    deviceTokens: parseDeviceTokens("factory-01=dtok"),
    clientTokens: parseClientTokens("full,limited=redstone.*"),
  });
  base = `127.0.0.1:${server.port}`;

  agent = new WebSocket(`ws://${base}/agent`, { headers: { Authorization: "Bearer dtok" } } as any);
  await new Promise((r) => agent.addEventListener("open", r, { once: true }));
  agent.send(JSON.stringify({ type: "hello", kind: "turtle", fuel: 500, fuelLimit: 20000 }));
  agent.send(JSON.stringify({
    type: "topology",
    attached: [{ name: "back", side: "back", types: ["modem"] }],
    remote: [{ name: "create:depot_0", viaModem: "back", types: ["create:depot"] }],
  }));
  agent.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data));
    if (!m.method) return;
    if (m.method === "turtle.forward") agent.send(JSON.stringify({ id: m.id, result: [true] }));
    else if (m.method === "turtle.inspect") agent.send(JSON.stringify({ id: m.id, result: [true, { name: "create:depot", state: {} }] }));
    else if (m.method === "turtle.hang") { /* intentionally never reply to test timeout */ }
    else if (m.method === "peripheral.wrap") agent.send(JSON.stringify({ id: m.id, result: [{ __h: 1 }] }));
    else if (m.method === "handle.call") agent.send(JSON.stringify({ id: m.id, result: [m.params] }));
    else agent.send(JSON.stringify({ id: m.id, error: "Method not found" }));
  });
  await Bun.sleep(50);
});
afterAll(() => {
  agent.close();
  server.stop(true);
});

test("rpc through proxy + handles", async () => {
  const c = await connect("factory-01", { url: `ws://${base}/control`, token: "full" });
  expect(await c.cc.turtle.forward()).toEqual([true]);
  await expect((c.cc.turtle as any).nope()).rejects.toThrow("Method not found");
  const [depot] = (await c.cc.peripheral.wrap("d")) as any;
  expect(await depot.list("x")).toEqual([[1, "list", "x"]]);
  c.close();
});

test("scopes enforced", async () => {
  const c = await connect("factory-01", { url: `ws://${base}/control`, token: "limited" });
  await expect(c.cc.turtle.forward()).rejects.toThrow("forbidden");
  c.close();
});

test("unauthorized + devices + topology + offline + events", async () => {
  expect((await fetch(`http://${base}/devices`)).status).toBe(401);
  const devs: any[] = await (await fetch(`http://${base}/devices?token=full`)).json();
  const f1 = devs.find((d) => d.name === "factory-01");
  expect(f1.kind).toBe("turtle");
  expect(f1.topology.remote[0].name).toBe("create:depot_0");

  const c = await connect("ghost", { url: `ws://${base}/control`, token: "full" });
  await expect(c.cc.turtle.forward()).rejects.toThrow("offline");
  c.close();

  const c2 = await connect("factory-01", { url: `ws://${base}/control`, token: "full" });
  const got = new Promise((r) => c2.on("redstone", r));
  await Bun.sleep(50);
  agent.send(JSON.stringify({ type: "event", name: "redstone", args: [1] }));
  expect(await got).toBe(1);
  c2.close();
});

test("6-digit pairing -> one-time token -> connect -> inspect block -> revoke", async () => {
  // 1. Computer starts pairing
  const startRes = await (await fetch(`http://${base}/pair/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "turtle", computerId: 42, label: "miner" }),
  })).json() as any;
  expect(startRes.code).toMatch(/^\d{6}$/);
  expect(startRes.pollSecret).toBeTruthy();

  // 2. Poll before approval -> pending
  const p1 = await (await fetch(`http://${base}/pair/poll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: startRes.code, pollSecret: startRes.pollSecret }),
  })).json() as any;
  expect(p1.status).toBe("pending");

  // 3. Operator approves with name
  const appRes = await fetch(`http://${base}/pair/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: "Bearer full" },
    body: JSON.stringify({ code: startRes.code, name: "paired-turtle-1" }),
  });
  expect(appRes.status).toBe(200);

  // 4. Computer polls -> receives long-term token ONCE
  const p2 = await (await fetch(`http://${base}/pair/poll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: startRes.code, pollSecret: startRes.pollSecret }),
  })).json() as any;
  expect(p2.status).toBe("approved");
  expect(typeof p2.token).toBe("string");

  // 5. Second poll is rejected (one-time pickup)
  const p3 = await fetch(`http://${base}/pair/poll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: startRes.code, pollSecret: startRes.pollSecret }),
  });
  expect(p3.status).toBe(410);

  // 6. Paired turtle connects using its long-term token
  const ws2 = new WebSocket(`ws://${base}/agent`, { headers: { Authorization: `Bearer ${p2.token}` } } as any);
  await new Promise((r) => ws2.addEventListener("open", r, { once: true }));
  ws2.send(JSON.stringify({ type: "hello", kind: "turtle", pos: { x: 3, y: 1, z: 5 } }));
  ws2.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data));
    if (m.method === "turtle.inspect") {
      ws2.send(JSON.stringify({ id: m.id, result: [true, { name: "create:mechanical_crafter" }] }));
    }
  });
  await Bun.sleep(40);

  // 7. HTTP RPC turtle.inspect automatically records block at (3, 1, 4) (facing north)
  const rpcRes = await (await fetch(`http://${base}/api/rpc/paired-turtle-1`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: "Bearer full" },
    body: JSON.stringify({ method: "turtle.inspect", params: [] }),
  })).json() as any;
  expect(rpcRes.result[0]).toBe(true);

  const blocks: any[] = await (await fetch(`http://${base}/api/blocks?token=full`)).json();
  expect(blocks.some((b) => b.x === 3 && b.y === 1 && b.z === 4 && b.blockId === "create:mechanical_crafter")).toBe(true);

  // 8. Revoke disconnects & prevents reconnect
  const closed = new Promise((r) => ws2.addEventListener("close", r, { once: true }));
  await fetch(`http://${base}/api/devices/paired-turtle-1/revoke`, {
    method: "POST",
    headers: { Authorization: "Bearer full" },
  });
  await closed;
});

test("request timeout, audit log, and https/wss installer", async () => {
  const res = await fetch(`http://${base}/api/rpc/factory-01`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: "Bearer full" },
    body: JSON.stringify({ method: "turtle.hang", params: [], timeoutMs: 80 }),
  });
  expect(res.status).toBe(502);
  const body = (await res.json()) as any;
  expect(body.error).toContain("timeout");

  const audit: any[] = await (await fetch(`http://${base}/api/audit?token=full`)).json();
  expect(audit.some((a) => a.method === "turtle.hang" && a.ok === false)).toBe(true);

  const lua = await (await fetch(`http://${base}/agent.lua`, {
    headers: { "X-Forwarded-Proto": "https", Host: "cc.example.org" },
  })).text();
  expect(lua).toContain("wss://cc.example.org/agent");
  expect(lua).toContain("https://cc.example.org");
});
