#!/usr/bin/env bun
/**
 * cc — CLI tool for driving CC Controller
 * Reads CC_URL and CC_TOKEN from env or .env.local.
 *
 * Usage:
 *   bun run cc status
 *   bun run cc devices
 *   bun run cc inv [query]
 *   bun run cc jobs
 *   bun run cc alerts
 *   bun run cc rpc <device> <method> [jsonParams]
 *   bun run cc nav <device> <x> <y> <z>
 *   bun run cc prog <device> <program> [jsonParams]
 *   bun run cc stop <device>
 *   bun run cc run <script.lua> <device>
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

function loadEnvLocal() {
  const p = join(import.meta.dir, "..", ".env.local");
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
}

loadEnvLocal();
const BASE = (process.env.CC_URL ?? "http://localhost:8787").replace(/\/$/, "");
const TOKEN = process.env.CC_TOKEN ?? "";

async function api(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (TOKEN) headers.set("Authorization", `Bearer ${TOKEN}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await fetch(`${BASE}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`);
  try { return JSON.parse(text); } catch { return text; }
}

const [, , cmd, ...args] = process.argv;

async function main() {
  if (!cmd || cmd === "help" || cmd === "-h") {
    console.log(`cc CLI (${BASE})
Commands:
  status                         Health + devices + active jobs + alerts
  devices                        List all devices with pos, fuel, tools
  update-agents                  Update online agents and verify their running versions
  inv [query]                    List inventories (optional item search)
  jobs                           List recent turtle jobs
  alerts                         List active problem alerts
  blocks [filter]                Count/list known blocks
  rpc <dev> <method> [jsonArgs]  Call any CC RPC method
  nav <dev> <x> <y> <z>          Collision-safe A* navigate
  prog <dev> <name> [jsonParams] Start turtle program asynchronously
  stop <dev>                     Stop active job on turtle
  refuel <dev>                   Refuel turtle (own inv + coal chest)
  run <dev> <file.lua>           Execute a Lua script file on turtle`);
    return;
  }

  if (cmd === "status") {
    const [health, devs, jobs, alerts, blocks] = await Promise.all([
      api("/healthz"),
      api("/api/devices"),
      api("/api/turtles/jobs"),
      api("/api/alerts"),
      api("/api/blocks"),
    ]);
    console.log(`Health: ok=${health.ok} online=${health.devicesOnline} | Known blocks: ${blocks.length}`);
    console.log("\nDevices:");
    for (const d of devs) {
      const p = d.pos ? `(${d.pos.x},${d.pos.y},${d.pos.z}) ${d.facing}` : "unplaced";
      console.log(`  - ${d.name} [${d.kind}] ${d.online ? "ONLINE" : "offline"} | srv=${d.serverId} | ${p} | fuel=${d.fuel ?? "?"}/${d.fuelLimit ?? "?"}`);
    }
    if (jobs.length) {
      console.log("\nRecent Jobs:");
      for (const j of jobs.slice(0, 5)) {
        const pr = j.progress ?? {};
        console.log(`  - [${j.status}] ${j.device}/${j.kind}: ${j.message} (steps:${pr.steps ?? 0} scan:${pr.scanned ?? 0} mine:${pr.mined ?? 0} plant:${pr.planted ?? 0})`);
      }
    }
    if (alerts.length) {
      console.log("\nAlerts:");
      for (const a of alerts) console.log(`  ! [${a.severity}] ${a.device}: ${a.message}`);
    }
    return;
  }

  if (cmd === "devices") {
    console.log(JSON.stringify(await api("/api/devices"), null, 2));
    return;
  }
  if (cmd === "inv") {
    const q = args[0] ? `?q=${encodeURIComponent(args[0])}` : "";
    const invs = await api(`/api/inventories${q}`);
    for (const i of invs) {
      const items = i.slots.map((s: any) => `${s.count}x ${s.name.replace(/^minecraft:/, "")}@${s.slot}`).join(", ") || "(empty)";
      console.log(`${i.ownerKey} [${i.ownerKind}]: ${items}`);
    }
    return;
  }
  if (cmd === "jobs") {
    console.log(JSON.stringify(await api("/api/turtles/jobs"), null, 2));
    return;
  }
  if (cmd === "alerts") {
    console.log(JSON.stringify(await api("/api/alerts"), null, 2));
    return;
  }
  if (cmd === "replicate") {
    const r = await api("/api/replication/status");
    console.log(`Self-Replication Readiness: ${r.percentComplete}% (${r.readyToCraftTurtle ? "READY!" : "gathering resources"})`);
    for (const it of r.items) {
      const mark = it.missing === 0 ? "✓" : "✗";
      console.log(`  ${mark} [${it.stage.padEnd(9)}] ${it.label}: ${it.have}/${it.need}`);
    }
    return;
  }
  if (cmd === "orders") {
    const list = await api("/api/logistics/orders");
    for (const o of list) {
      console.log(`[${o.status}] ${o.count}x ${o.itemId} -> ${o.requester} (miner:${o.assignedMiner ?? "-"} crafter:${o.assignedCrafter ?? "-"}): ${o.message}`);
    }
    return;
  }
  if (cmd === "tasks") {
    const list = await api("/api/queue/tasks");
    for (const t of list.slice(0, 20)) {
      console.log(`P${t.priority} [${t.status}] ${t.type} (worker:${t.assignedTo ?? "-"} cap:${t.requiredCap ?? "any"}): ${t.message}`);
    }
    return;
  }
  if (cmd === "logs") {
    const params = new URLSearchParams();
    if (args[0]) params.set("category", args[0]);
    if (args[1]) params.set("device", args[1]);
    const list = await api(`/api/logs?${params}`);
    for (const e of list.reverse()) {
      console.log(`${new Date(e.ts).toISOString().slice(11, 19)} [${e.level.toUpperCase()}/${e.category}] ${e.device}: ${e.message}`);
    }
    return;
  }
  if (cmd === "heal") {
    console.log(JSON.stringify(await api("/api/selfheal/pose", { method: "POST" }), null, 2));
    return;
  }
  if (cmd === "realign") {
    console.log(JSON.stringify(await api("/api/selfheal/realign", {
      method: "POST",
      body: JSON.stringify(args[0] ? { device: args[0] } : {}),
    }), null, 2));
    return;
  }
  if (cmd === "order") {
    const [requester, itemId, rawCount] = args;
    if (!requester || !itemId) throw new Error("usage: cc order <requester> <itemId> [count]");
    console.log(JSON.stringify(await api("/api/logistics/orders", {
      method: "POST",
      body: JSON.stringify({ requester, itemId, count: rawCount ? Number(rawCount) : 1, async: true }),
    }), null, 2));
    return;
  }
  if (cmd === "autopilot") {
    const sub = args[0] ?? "status";
    if (sub === "start") {
      console.log(JSON.stringify(await api("/api/autopilot/start", {
        method: "POST",
        body: JSON.stringify({ serverId: args[1] }),
      }), null, 2));
    } else if (sub === "stop") {
      console.log(JSON.stringify(await api("/api/autopilot/stop", { method: "POST" }), null, 2));
    } else {
      console.log(JSON.stringify(await api("/api/autopilot/status"), null, 2));
    }
    return;
  }
  if (cmd === "enroll-ticket") {
    console.log(JSON.stringify(await api("/api/bootstrap/ticket", {
      method: "POST",
      body: JSON.stringify({ serverId: args[0], maxUses: args[1] ? Number(args[1]) : 10 }),
    }), null, 2));
    return;
  }
  if (cmd === "flash-disk") {
    console.log(JSON.stringify(await api("/api/bootstrap/flash-disk", {
      method: "POST",
      body: JSON.stringify({ device: args[0], maxUses: 10 }),
    }), null, 2));
    return;
  }
  if (cmd === "spawn") {
    console.log(JSON.stringify(await api("/api/autopilot/spawn", {
      method: "POST",
      body: JSON.stringify({ parentDevice: args[0] }),
    }), null, 2));
    return;
  }
  if (cmd === "blocks") {
    const blks: any[] = await api("/api/blocks");
    const filt = args[0]?.toLowerCase();
    const counts = new Map<string, number>();
    for (const b of blks) {
      if (filt && !b.blockId.toLowerCase().includes(filt)) continue;
      counts.set(b.blockId, (counts.get(b.blockId) ?? 0) + 1);
    }
    for (const [id, c] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`${String(c).padStart(4)}  ${id}`);
    }
    return;
  }
  if (cmd === "update-agents") {
    const { version } = await api("/api/agent/version");
    for (const device of await api("/api/devices")) {
      if (!device.online) { console.log(`${device.name}: offline`); continue; }
      if (device.agentVersion === version) continue;
      if (!device.agentVersion) throw new Error(`${device.name} requires a legacy startup migration`);
      await api(`/api/devices/${encodeURIComponent(device.name)}/ota-update`, { method: "POST" });
      const deadline = Date.now() + 60_000;
      while (true) {
        await Bun.sleep(1000);
        const devices = await api("/api/devices");
        if (devices.some((d: any) => d.name === device.name && d.online && d.agentVersion === version)) break;
        if (Date.now() >= deadline) throw new Error(`${device.name} did not confirm agent ${version}`);
      }
      console.log(`${device.name} confirmed ${version}`);
    }
    return;
  }
  if (cmd === "rpc") {
    const [dev, method, raw] = args;
    if (!dev || !method) throw new Error("usage: cc rpc <dev> <method> [jsonParams]");
    const params = raw ? JSON.parse(raw) : [];
    console.log(JSON.stringify(await api(`/api/rpc/${encodeURIComponent(dev)}`, {
      method: "POST", body: JSON.stringify({ method, params }),
    }), null, 2));
    return;
  }
  if (cmd === "nav") {
    const [dev, x, y, z] = args;
    console.log(JSON.stringify(await api(`/api/turtles/${encodeURIComponent(dev)}/navigate`, {
      method: "POST", body: JSON.stringify({ x: Number(x), y: Number(y), z: Number(z) }),
    }), null, 2));
    return;
  }
  if (cmd === "prog") {
    const [dev, program, raw] = args;
    const params = raw ? JSON.parse(raw) : {};
    console.log(JSON.stringify(await api(`/api/turtles/${encodeURIComponent(dev)}/program`, {
      method: "POST", body: JSON.stringify({ program, params, async: true }),
    }), null, 2));
    return;
  }
  if (cmd === "stop") {
    console.log(JSON.stringify(await api(`/api/turtles/${encodeURIComponent(args[0])}/stop`, { method: "POST" }), null, 2));
    return;
  }
  if (cmd === "refuel") {
    console.log(JSON.stringify(await api(`/api/turtles/${encodeURIComponent(args[0])}/refuel`, { method: "POST" }), null, 2));
    return;
  }
  if (cmd === "run") {
    const [dev, file] = args;
    const code = readFileSync(file, "utf8");
    console.log(JSON.stringify(await api(`/api/turtles/${encodeURIComponent(dev)}/program`, {
      method: "POST", body: JSON.stringify({ program: "custom-lua", params: { name: file, code }, async: false }),
    }), null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
