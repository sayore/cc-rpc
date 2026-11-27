import { createHash, randomBytes } from "node:crypto";
import { release } from "./release";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  bearer, checkRegelwerk, methodAllowed, parseClientTokens, parseDeviceTokens, readCookie,
  resolveDeviceToken, signSession, verifyPassword, verifySession,
  type ClientGrant, type RegelwerkConfig, type SessionConfig,
} from "./auth";
import { buildDiskStartupLua, FleetAutopilot } from "./autopilot";
import { checkRoleRequirements, suggestChestLocations } from "./automation";
import { FleetLogger } from "./logger";
import { LogisticsCoordinator } from "./logistics";
import { TurtleNavigator } from "./navigator";
import { PairingService } from "./pairing";
import { Registry, type Sock, type WsData } from "./registry";
import { computeReplicationStatus } from "./replication";
import { SelfHealPoseEngine } from "./selfheal";
import { SmeltingScheduler } from "./smelting";
import { Store } from "./store";
import { FleetTaskQueue } from "./taskqueue";
import { TextureStore } from "./textures";
import { buildGoalScreen, goalDisplayLua } from "./goals";
import { STORAGE_ROLES, StorageManager, storageRoleForItem } from "./storage";
import { planItemRequest } from "./recipes";

export interface GatewayOptions {
  port?: number;
  hostname?: string;
  dbPath?: string;
  texturesDir?: string;
  requestTimeoutMs?: number;
  deviceTokens: Map<string, string>;
  clientTokens: Map<string, ClientGrant>;
  session?: SessionConfig;
  regelwerk?: RegelwerkConfig;
}

const rootDir = process.env.APP_DIR ?? join(import.meta.dir, "..");
const agentDir = join(rootDir, "agent");
const webDir = join(rootDir, "web");

function computeAgentVersion(): string {
  const h = createHash("sha256");
  for (const f of ["rpc.lua", "handles.lua", "capabilities.lua", "startup.lua"]) {
    const p = join(agentDir, f);
    if (existsSync(p)) h.update(readFileSync(p, "utf8"));
  }
  return h.digest("hex").slice(0, 12);
}

function installer(httpOrigin: string, wsUrl: string, token: string | null, enroll: string | null = null): string {
  const files = ["rpc.lua", "handles.lua", "capabilities.lua"];
  const lua = (s: string) => `[==[${s}]==]`;
  const ver = computeAgentVersion();
  let out = "-- cc-rpc installer\nlocal function w(p, c) local f = fs.open(p, 'w') f.write(c) f.close() end\n";
  out += "fs.makeDir('/cc-rpc')\n";
  for (const f of files) out += `w('/cc-rpc/${f}', ${lua(readFileSync(join(agentDir, f), "utf8"))})\n`;
  out += `w('/startup.lua', ${lua(readFileSync(join(agentDir, "startup.lua"), "utf8"))})\n`;
  out += `settings.set('rpc.url', '${wsUrl}')\n`;
  out += `settings.set('rpc.pair_url', '${httpOrigin}')\n`;
  out += `settings.set('rpc.agent_version', '${ver}')\n`;
  if (token) out += `settings.set('rpc.token', '${token.replace(/[^\w.-]/g, "")}')\n`;
  if (enroll) out += `settings.set('rpc.enroll', '${enroll.replace(/[^\w.-]/g, "")}')\n`;
  out += "settings.save()\nprint('cc-rpc installed (v" + ver + "); rebooting or run startup')\n";
  return out;
}

function getClientIp(req: Request, server: ReturnType<typeof Bun.serve>): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return server.requestIP(req)?.address ?? "unknown";
}

function detectOrigins(req: Request, url: URL) {
  const proto = req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  const isTls = proto === "https";
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
  return {
    httpOrigin: `${isTls ? "https" : "http"}://${host}`,
    wsUrl: `${isTls ? "wss" : "ws"}://${host}/agent`,
  };
}

export function startGateway(opts: GatewayOptions) {
  const store = new Store(opts.dbPath ?? ":memory:");
  const pairing = new PairingService(store);
  const reg = new Registry(store, opts.requestTimeoutMs ?? 15_000);
  const logger = new FleetLogger(store, reg);
  const navigator = new TurtleNavigator(store, reg);
  const storageMgr = new StorageManager(store);
  const logistics = new LogisticsCoordinator(store, navigator);
  const smelting = new SmeltingScheduler(store, navigator);
  const taskQueue = new FleetTaskQueue(store, reg, navigator, logger);
  const autopilot = new FleetAutopilot(store, reg, navigator, logistics, pairing, taskQueue, logger);
  const selfHeal = new SelfHealPoseEngine(store, reg, logger);
  selfHeal.start(20_000);
  const handleDrift = (deviceName: string, reason: string) => {
    navigator.stop(deviceName);
    selfHeal.quarantineAndRealign(deviceName, reason);
  };
  reg.onPoseDrift = handleDrift;
  navigator.onPoseDrift = handleDrift;
  const textures = new TextureStore(opts.texturesDir ?? join(rootDir, "data", "textures"));
  const sessionSecret = opts.session?.secret ?? randomBytes(32).toString("hex");
  const oidcStates = new Map<string, number>();

  function requireClient(req: Request): ClientGrant | null {
    const token = bearer(req);
    if (token) {
      const g = opts.clientTokens.get(token);
      if (g) return g;
    }
    const sess = verifySession(readCookie(req, "cc_session"), sessionSecret);
    if (sess) return { scopes: ["*"], actor: sess.actor };
    return null;
  }

  /** Optional Regelwerk policy check (fails closed when REGELWERK_URL is configured). */
  async function requireAction(req: Request, action: string, resource = "*"): Promise<ClientGrant | null> {
    const grant = requireClient(req);
    if (!grant) return null;
    if (opts.regelwerk && grant.actor && grant.actor.startsWith("user:")) {
      const allowed = await checkRegelwerk(opts.regelwerk, grant.actor, action, resource);
      if (!allowed) return null;
    }
    return grant;
  }

  function makeSessionCookie(req: Request, url: URL, value: string, maxAgeSec: number): string {
    const isTls = (req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "")) === "https";
    return `cc_session=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isTls ? "; Secure" : ""}`;
  }

  const server = Bun.serve<WsData>({
    port: opts.port ?? 8787,
    hostname: opts.hostname ?? "0.0.0.0",
    async fetch(req, server) {
      const url = new URL(req.url);
      const token = bearer(req);
      const ip = getClientIp(req, server);

      // --- Health check ---
      if (url.pathname === "/healthz" && req.method === "GET") {
        return Response.json({ ok: true, release, devicesOnline: reg.devices.size });
      }

      // --- Browser Session Auth (Password + optional Keycloak OIDC) ---
      if (url.pathname === "/auth/status" && req.method === "GET") {
        const grant = requireClient(req);
        return Response.json({
          authenticated: Boolean(grant),
          actor: grant?.actor ?? null,
          oidcEnabled: Boolean(opts.session?.oidc),
          passwordEnabled: Boolean(opts.session?.adminUser && opts.session?.adminPasswordHash),
        });
      }
      if (url.pathname === "/auth/login" && req.method === "POST") {
        const body: any = await req.json().catch(() => ({}));
        const user = String(body.username ?? "");
        const pass = String(body.password ?? "");
        if (
          opts.session?.adminUser &&
          opts.session?.adminPasswordHash &&
          user === opts.session.adminUser &&
          verifyPassword(pass, opts.session.adminPasswordHash)
        ) {
          const cookieVal = signSession(`user:local:${user}`, sessionSecret);
          return Response.json(
            { ok: true, actor: `user:local:${user}` },
            { headers: { "set-cookie": makeSessionCookie(req, url, cookieVal, 7 * 86400) } },
          );
        }
        return Response.json({ error: "Invalid username or password" }, { status: 401 });
      }
      if (url.pathname === "/auth/logout" && req.method === "POST") {
        return Response.json(
          { ok: true },
          { headers: { "set-cookie": makeSessionCookie(req, url, "", 0) } },
        );
      }
      if (url.pathname === "/auth/oidc/login" && req.method === "GET" && opts.session?.oidc) {
        const oidc = opts.session.oidc;
        const state = randomBytes(16).toString("hex");
        oidcStates.set(state, Date.now() + 5 * 60_000);
        const authUrl = new URL(`${oidc.issuer.replace(/\/$/, "")}/protocol/openid-connect/auth`);
        authUrl.searchParams.set("client_id", oidc.clientId);
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("scope", "openid profile email");
        authUrl.searchParams.set("redirect_uri", oidc.redirectUri);
        authUrl.searchParams.set("state", state);
        return Response.redirect(authUrl.toString(), 302);
      }
      if (url.pathname === "/auth/oidc/callback" && req.method === "GET" && opts.session?.oidc) {
        const oidc = opts.session.oidc;
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        const exp = state ? oidcStates.get(state) : undefined;
        if (!code || !state || !exp || exp < Date.now()) {
          return new Response("invalid oauth state", { status: 400 });
        }
        oidcStates.delete(state);
        const tokenRes = await fetch(`${oidc.issuer.replace(/\/$/, "")}/protocol/openid-connect/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: oidc.redirectUri,
            client_id: oidc.clientId,
            client_secret: oidc.clientSecret,
          }),
        });
        if (!tokenRes.ok) return new Response("oidc token exchange failed", { status: 401 });
        const tok: any = await tokenRes.json();
        const userRes = await fetch(`${oidc.issuer.replace(/\/$/, "")}/protocol/openid-connect/userinfo`, {
          headers: { authorization: `Bearer ${tok.access_token}` },
        });
        if (!userRes.ok) return new Response("oidc userinfo failed", { status: 401 });
        const info: any = await userRes.json();
        const uname = info.preferred_username ?? info.email ?? info.sub ?? "oidc-user";
        const cookieVal = signSession(`user:oidc:${uname}`, sessionSecret);
        return new Response(null, {
          status: 302,
          headers: {
            location: "/",
            "set-cookie": makeSessionCookie(req, url, cookieVal, 7 * 86400),
          },
        });
      }

      // --- WebSocket endpoints ---
      if (url.pathname === "/agent") {
        const name = resolveDeviceToken(token, opts.deviceTokens, store);
        if (!name) return new Response("unauthorized", { status: 401 });
        return server.upgrade(req, { data: { role: "agent", device: name, subs: new Map() } })
          ? undefined : new Response("upgrade failed", { status: 400 });
      }
      if (url.pathname === "/control") {
        const grant = requireClient(req);
        if (!grant) return new Response("unauthorized", { status: 401 });
        return server.upgrade(req, {
          data: { role: "control", scopes: grant.scopes, actor: grant.actor ?? "control", subs: new Map() },
        }) ? undefined : new Response("upgrade failed", { status: 400 });
      }

      // --- CC:Tweaked Installer (HTTPS/WSS aware + zero-touch enroll ticket support) ---
      if (url.pathname === "/agent.lua") {
        const { httpOrigin, wsUrl } = detectOrigins(req, url);
        return new Response(installer(httpOrigin, wsUrl, url.searchParams.get("token"), url.searchParams.get("enroll")), {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (url.pathname === "/disk-startup.lua") {
        const { httpOrigin } = detectOrigins(req, url);
        const enroll = url.searchParams.get("enroll") ?? "";
        if (!enroll) return new Response("enroll ticket required", { status: 400 });
        return new Response(buildDiskStartupLua(httpOrigin, enroll.replace(/[^\w.-]/g, "")), {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }

      // --- 6-Digit Pairing & Zero-Touch Auto-Enrollment ---
      if (url.pathname === "/pair/auto-enroll" && req.method === "POST") {
        let body: any = {};
        try { body = await req.json(); } catch { return Response.json({ error: "invalid json" }, { status: 400 }); }
        if (typeof body.ticket !== "string") return Response.json({ error: "ticket required" }, { status: 400 });
        const res = pairing.autoEnroll(ip, body.ticket, body);
        return Response.json("error" in res ? { error: res.error } : res.data, { status: res.status });
      }
      if (url.pathname === "/pair/start" && req.method === "POST") {
        let body: any = {};
        try { body = await req.json(); } catch { /* empty body ok */ }
        const res = pairing.start(ip, body);
        return Response.json("error" in res ? { error: res.error } : res.data, { status: res.status });
      }
      if (url.pathname === "/pair/poll" && req.method === "POST") {
        let body: any = {};
        try { body = await req.json(); } catch { return Response.json({ error: "invalid json" }, { status: 400 }); }
        if (typeof body.code !== "string" || typeof body.pollSecret !== "string") {
          return Response.json({ error: "code and pollSecret required" }, { status: 400 });
        }
        const res = pairing.poll(ip, body.code, body.pollSecret);
        return Response.json("error" in res ? { error: res.error } : res.data, { status: res.status });
      }

      // --- Minecraft Block Textures (Resource Pack / JAR upload + serving) ---
      if (url.pathname === "/api/textures/upload" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        try {
          const buf = new Uint8Array(await req.arrayBuffer());
          const result = textures.importArchive(buf);
          return Response.json({ ok: true, ...result });
        } catch (err: any) {
          return Response.json({ error: `invalid zip/jar: ${err?.message ?? err}` }, { status: 400 });
        }
      }
      if (url.pathname === "/api/textures" && req.method === "GET") {
        return Response.json(textures.listAvailable());
      }
      const texMatch = url.pathname.match(/^\/api\/textures\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)$/i);
      if (texMatch && req.method === "GET") {
        const filePath = textures.getTexturePath(texMatch[1], texMatch[2].replace(/\.png$/i, ""));
        if (!filePath) return new Response("not found", { status: 404 });
        return new Response(Bun.file(filePath), {
          headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" },
        });
      }

      // --- Operator / Client authenticated API ---
      if (url.pathname === "/pair/approve" && req.method === "POST") {
        const grant = requireClient(req);
        if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        const res = pairing.approve(grant.actor ?? ip, String(body.code ?? ""), String(body.name ?? ""), body.serverId ?? "default");
        return Response.json("error" in res ? { error: res.error } : res.data, { status: res.status });
      }

      if (url.pathname === "/devices" || url.pathname === "/api/devices") {
        if (!requireClient(req)) return new Response("unauthorized", { status: 401 });
        return Response.json(reg.list());
      }

      if (url.pathname === "/api/pairings" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json(store.listPendingPairings());
      }

      if (url.pathname === "/api/kill-all" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const disconnected = reg.killAll();
        return Response.json({ ok: true, disconnected });
      }

      if (url.pathname === "/api/servers" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json(store.listServers());
      }

      if (url.pathname === "/api/blocks") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        let serverId = url.searchParams.get("serverId") ?? undefined;
        if (req.method === "GET") {
          // Avoid mixing Demo ("default") ghost blocks into a real live world (e.g. "cctest")
          if (!serverId) {
            const liveServers = [...new Set(
              store.listDevices()
                .filter((d) => reg.devices.has(d.name) && d.serverId && d.serverId !== "default")
                .map((d) => d.serverId),
            )];
            if (liveServers.length === 1) serverId = liveServers[0];
          }
          return Response.json(store.listBlocks(serverId));
        }
        if (req.method === "POST") {
          const body: any = await req.json().catch(() => ({}));
          const items = Array.isArray(body) ? body : [body];
          for (const b of items) {
            if (typeof b.x === "number" && typeof b.y === "number" && typeof b.z === "number" && typeof b.blockId === "string") {
              store.upsertBlock({ serverId: b.serverId ?? serverId ?? "default", x: b.x, y: b.y, z: b.z, blockId: b.blockId, state: b.state ?? {} });
            }
          }
          return Response.json({ ok: true, count: items.length });
        }
      }

      if (url.pathname === "/api/audit" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const limit = Math.min(200, Number(url.searchParams.get("limit") ?? 50));
        return Response.json(store.listAudit(limit));
      }

      if (url.pathname === "/api/inventories" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const serverId = url.searchParams.get("serverId") ?? undefined;
        const q = url.searchParams.get("q") ?? undefined;
        return Response.json(store.listInventories(serverId, q));
      }

      // --- Protected Zones, Plantation Spots, Traffic Chest Suggestions & Requirements ---
      if (url.pathname === "/api/zones") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const serverId = url.searchParams.get("serverId") ?? undefined;
        if (req.method === "GET") return Response.json(store.listZones(serverId));
        if (req.method === "POST") {
          const body: any = await req.json().catch(() => ({}));
          if (!body.name || !body.min || !body.max) return Response.json({ error: "name, min, max required" }, { status: 400 });
          const zone = store.upsertZone({
            id: body.id ?? `zone-${Date.now()}`,
            serverId: body.serverId ?? serverId ?? "default",
            name: String(body.name),
            mode: body.mode === "no-entry" || body.mode === "plantation" ? body.mode : "no-modify",
            min: body.min,
            max: body.max,
          });
          return Response.json(zone);
        }
      }
      const zoneDelMatch = url.pathname.match(/^\/api\/zones\/([^/]+)$/);
      if (zoneDelMatch && req.method === "DELETE") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json({ ok: store.deleteZone(decodeURIComponent(zoneDelMatch[1])) });
      }

      if (url.pathname === "/api/plantation") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        if (req.method === "GET") {
          return Response.json(store.listPlantationSpots(url.searchParams.get("serverId") ?? undefined));
        }
        if (req.method === "POST") {
          const body: any = await req.json().catch(() => ({}));
          if (typeof body.x !== "number" || typeof body.y !== "number" || typeof body.z !== "number") {
            return Response.json({ error: "x, y, z required" }, { status: 400 });
          }
          const serverId = body.serverId ?? store.listServers()[0] ?? "default";
          store.upsertPlantationSpot({
            serverId,
            x: body.x,
            y: body.y,
            z: body.z,
            treeType: typeof body.treeType === "string" ? body.treeType : null,
            status: "empty",
          });
          return Response.json({ ok: true });
        }
        if (req.method === "DELETE") {
          const body: any = await req.json().catch(() => ({}));
          const serverId = body.serverId ?? store.listServers()[0] ?? "default";
          return Response.json({ ok: store.deletePlantationSpot(serverId, Number(body.x), Number(body.y), Number(body.z)) });
        }
      }

      if (url.pathname === "/api/traffic/suggest-chests" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json(suggestChestLocations(store, url.searchParams.get("serverId") ?? "default"));
      }

      // --- Self-Healing Pose & Orientation Solver (GPS + Mutual Peripheral Graph + Local Submap SLAM) ---
      if (url.pathname === "/api/selfheal/pose" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const result = await selfHeal.healAll({ tryGps: true });
        return Response.json({ ok: true, ...result });
      }
      // --- Decentralized designated storage (role-labelled chests) ---
      if (url.pathname === "/api/selfheal/gps-hosts-clear" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        // Stop every agent from acting as a GPS host: only externally-hosted, truly-known positions
        // may answer, otherwise stale internal-frame coordinates poison trilateration.
        const cleared: string[] = [];
        for (const [name, live] of reg.devices) {
          const hasModem = (live.topology?.attached ?? []).some((p: any) => Array.isArray(p?.types) && p.types.includes("modem"));
          if (!hasModem) continue;
          try { live.ws.send(JSON.stringify({ type: "pose", pos: null })); cleared.push(name); } catch { /* ignore */ }
        }
        return Response.json({ ok: true, cleared });
      }
      if (url.pathname === "/api/selfheal/gps-push" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const pushed: string[] = [];
        for (const name of reg.devices.keys()) { pushPose(name); pushed.push(name); }
        return Response.json({ ok: true, pushed });
      }
      if (url.pathname === "/api/storage" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const serverId = url.searchParams.get("serverId") ?? store.listServers()[0] ?? "default";
        return Response.json({ roles: STORAGE_ROLES, nodes: storageMgr.snapshot(serverId) });
      }
      if (url.pathname === "/api/storage/nodes" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        const pos = body.pos;
        if (!pos || typeof pos.x !== "number" || typeof pos.y !== "number" || typeof pos.z !== "number") {
          return Response.json({ error: "pos {x,y,z} required" }, { status: 400 });
        }
        const serverId = typeof body.serverId === "string" ? body.serverId : store.listServers()[0] ?? "default";
        const role = String(body.role ?? "misc");
        if (body.device) {
          const id = `task-designate-${Date.now()}`;
          store.enqueueTask({
            id, serverId, type: "designate-storage", priority: 10, requiredCap: null,
            deps: [], payload: { pos, role, targetWorker: String(body.device) },
            message: `Designate ${role} storage at (${pos.x},${pos.y},${pos.z})`,
          });
          return Response.json({ ok: true, task: id });
        }
        const node = storageMgr.register(serverId, pos, role, body.label ?? null);
        return Response.json({ ok: true, node });
      }
      if (url.pathname === "/api/storage/find" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const serverId = url.searchParams.get("serverId") ?? store.listServers()[0] ?? "default";
        const q = (url.searchParams.get("item") ?? "").toLowerCase();
        return Response.json({ hits: storageMgr.find(serverId, (n) => n.includes(q)) });
      }
      if (url.pathname === "/api/storage/request" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        const itemId = String(body.itemId ?? "");
        const count = Math.max(1, Number(body.count ?? 1));
        if (!itemId) return Response.json({ error: "itemId required" }, { status: 400 });
        const serverId = typeof body.serverId === "string" ? body.serverId : store.listServers()[0] ?? "default";
        const stockOf = (match: (name: string) => boolean) => {
          let total = 0;
          for (const inv of store.listInventories(serverId)) for (const sl of inv.slots) if (match(sl.name.toLowerCase())) total += sl.count;
          return total;
        };
        const plan = planItemRequest({ itemId, count, stockOf, deliverTo: body.deliverTo ?? null, idPrefix: `req-${Date.now()}` });
        const idFor = new Map<string, string>();
        const created: string[] = [];
        for (const step of plan.steps) {
          const taskId = `task-${step.id}`;
          const deps = step.deps.map((d) => idFor.get(d)).filter((x): x is string => Boolean(x));
          const type = step.kind === "gather" ? "gather-item" : step.kind === "craft" ? "craft-item" : "deliver-item";
          const payload: Record<string, unknown> = { ...(step.payload ?? {}) };
          if (step.kind === "craft") payload.itemId = step.subject;
          if (step.kind === "deliver") { payload.itemMatch = step.subject; payload.count = step.count; }
          store.enqueueTask({
            id: taskId,
            serverId,
            type,
            priority: step.kind === "gather" ? 40 : 20,
            requiredCap: step.requiresCap,
            deps,
            payload,
            message: step.note,
          });
          idFor.set(step.id, taskId);
          created.push(taskId);
        }
        return Response.json({ ok: true, plan, created });
      }
      if (url.pathname === "/api/storage/sort" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        if (!body.device) return Response.json({ error: "device required" }, { status: 400 });
        const serverId = typeof body.serverId === "string" ? body.serverId : store.listServers()[0] ?? "default";
        const id = `task-sort-${Date.now()}`;
        store.enqueueTask({
          id, serverId, type: "sort-inventory", priority: 12, requiredCap: null,
          deps: [], payload: { targetWorker: String(body.device) },
          message: `Sort ${body.device} inventory into designated storage`,
        });
        return Response.json({ ok: true, task: id });
      }
      if (url.pathname === "/api/warehouse/build" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        const serverId = typeof body.serverId === "string" ? body.serverId : store.listServers()[0] ?? "default";
        const crafter = store.getDevice(String(body.crafter ?? ""));
        if (!crafter?.pos) return Response.json({ error: "crafter with known pose required" }, { status: 400 });
        const roles: string[] = Array.isArray(body.roles) ? body.roles.map(String) : ["wood", "stone", "ore", "fuel", "farm", "misc"];
        const created: string[] = [];
        let deps: string[] = [];
        for (let i = 0; i < roles.length; i++) {
          const pos = { x: crafter.pos.x + i, y: crafter.pos.y, z: crafter.pos.z - 2 };
          const taskId = `task-wh-${roles[i]}-${Date.now()}-${i}`;
          store.enqueueTask({
            id: taskId, serverId, type: "craft-item", priority: 13, requiredCap: "craft",
            deps: [...deps], payload: { itemId: "minecraft:chest", placeAt: pos, storageRole: roles[i] },
            message: `Build & designate ${roles[i]} storage chest at (${pos.x},${pos.y},${pos.z})`,
          });
          deps = [taskId];
          created.push(taskId);
        }
        return Response.json({ ok: true, created });
      }
      if (url.pathname === "/api/goals/display" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json({ ok: true, ...pushGoalDisplays() });
      }
      if (url.pathname === "/api/selfheal/quarantine" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        const names: string[] = Array.isArray(body.devices)
          ? body.devices.map(String)
          : body.device
            ? [String(body.device)]
            : store.listDevices().filter((d) => d.frameId !== "global" || d.poseState !== "healthy").map((d) => d.name);
        const results = names.map((name) => {
          const d = store.getDevice(name);
          if (!d) return { device: name, ok: false, reason: "unknown" };
          if (d.frameId !== "global") store.deleteFrame(d.serverId, d.frameId);
          store.updateDeviceTelemetry(name, {
            frameId: `local:${name}:${crypto.randomUUID()}`,
            poseState: "unaligned",
            pos: { x: 0, y: 0, z: 0 },
            facing: "north",
          });
          return { device: name, ok: true };
        });
        return Response.json({ ok: true, results });
      }
      if (url.pathname === "/api/selfheal/gps-calibrate" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        const device = typeof body.device === "string" ? body.device : "DomainControllView";
        return Response.json(await selfHeal.calibrateGps(device, typeof body.tolerance === "number" ? body.tolerance : 1));
      }
      if (url.pathname === "/api/selfheal/gps-fix" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        if (!selfHeal.isGpsTrusted() && !body.force) {
          return Response.json({ error: "gps constellation not calibrated; run /api/selfheal/gps-calibrate first" }, { status: 409 });
        }
        const targets = body.device
          ? [String(body.device)]
          : store.listDevices().filter((d) => d.frameId !== "global" || d.poseState !== "healthy").map((d) => d.name);
        const results: any[] = [];
        for (const name of targets) {
          try {
            const fix = (await reg.callDevice(name, "gps.locate", [3], { actor: "selfheal", timeoutMs: 12_000 })) as
              | [number | null, number?, number?]
              | null;
            if (!fix || typeof fix[0] !== "number") {
              results.push({ device: name, fixed: false, reason: "no gps fix" });
              continue;
            }
            const d = store.getDevice(name);
            if (!d) { results.push({ device: name, fixed: false, reason: "unknown device" }); continue; }
            if (d.frameId !== "global") store.deleteFrame(d.serverId, d.frameId);
            store.updateDeviceTelemetry(name, {
              pos: { x: Math.round(fix[0]), y: Math.round(fix[1]!), z: Math.round(fix[2]!) },
              frameId: "global",
              poseState: "healthy",
            });
            results.push({ device: name, fixed: true, pos: store.getDevice(name)?.pos });
          } catch (err: any) {
            results.push({ device: name, fixed: false, reason: err?.message ?? String(err) });
          }
        }
        return Response.json({ ok: true, results });
      }
      if (url.pathname === "/api/selfheal/recover" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        const maxSteps = typeof body.maxSteps === "number" ? body.maxSteps : undefined;
        const targets = body.device
          ? [String(body.device)]
          : store.listDevices()
              .filter((d) => d.kind === "turtle" && (d.poseState !== "healthy" || d.frameId !== "global"))
              .map((d) => d.name);
        const results = [];
        for (const name of targets) {
          results.push({ device: name, ...(await selfHeal.realignTurtle(name, { recover: true, maxSteps })) });
        }
        return Response.json({ ok: true, results });
      }
      if (url.pathname === "/api/selfheal/realign" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        if (body.device) {
          const res = await selfHeal.realignTurtle(String(body.device), { maxSteps: body.maxSteps });
          return Response.json({ ok: true, device: body.device, ...res });
        }
        const targets = store.listDevices().filter((d) => d.kind === "turtle" && (d.poseState !== "healthy" || d.frameId !== "global"));
        const results = await Promise.all(targets.map((d) => selfHeal.realignTurtle(d.name).then((r) => ({ device: d.name, ...r }))));
        return Response.json({ ok: true, results });
      }

      // --- Map Reconciliation (Voxel-SLAM Frames, Patch Matcher & Confirmation Subroutine) ---
      if (url.pathname === "/api/reconcile/candidates" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const serverId = url.searchParams.get("serverId") ?? undefined;
        return Response.json({
          frames: store.listFrames(serverId),
          candidates: navigator.findReconcileCandidates(serverId),
        });
      }
      if (url.pathname === "/api/reconcile/confirm" && req.method === "POST") {
        const grant = requireClient(req);
        if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        if (!body.device || !body.sourceFrame || !body.transform) {
          return Response.json({ error: "device, sourceFrame, transform required" }, { status: 400 });
        }
        const res = await navigator.confirmAndMergeFrame(
          String(body.device),
          {
            sourceFrame: String(body.sourceFrame),
            targetFrame: String(body.targetFrame ?? "global"),
            transform: body.transform,
            probeTargets: Array.isArray(body.probeTargets) ? body.probeTargets : [],
          },
          grant.actor ?? "http",
        );
        return Response.json(res);
      }
      if (url.pathname === "/api/reconcile/merge" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        if (!body.sourceFrame || !body.transform) {
          return Response.json({ error: "sourceFrame and transform required" }, { status: 400 });
        }
        const serverId = body.serverId ?? store.listServers()[0] ?? "default";
        const merged = store.mergeFrame(serverId, String(body.sourceFrame), String(body.targetFrame ?? "global"), body.transform);
        return Response.json({ ok: true, ...merged });
      }

      const reqMatch = url.pathname.match(/^\/api\/turtles\/([^/]+)\/requirements$/);
      if (reqMatch && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const devName = decodeURIComponent(reqMatch[1]);
        const role = url.searchParams.get("role") ?? "plantation";
        const dev = store.getDevice(devName);
        const inv = store.listInventories(dev?.serverId ?? "default").find((i) => i.ownerKey === `device:${devName}`) ?? null;
        return Response.json(checkRoleRequirements(role, inv, dev?.fuel ?? null));
      }

      const scanInvMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/scan-inventories$/);
      if (scanInvMatch && req.method === "POST") {
        const grant = requireClient(req);
        if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
        const devName = decodeURIComponent(scanInvMatch[1]);
        const res = await navigator.scanInventories(devName, grant.actor ?? "http");
        return Response.json(res);
      }

      // --- Collision-safe 3D A* Pathfinding & Turtle Navigation / Scanning / Ore Mining ---
      if (url.pathname === "/api/pathfind" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        if (!body.start || !body.goal) return Response.json({ error: "start and goal required" }, { status: 400 });
        const res = navigator.previewPath(body.serverId ?? "default", body.start, body.goal, {
          selfDevice: body.device,
          mineThrough: Boolean(body.mineThrough),
          goalTolerance: typeof body.goalTolerance === "number" ? body.goalTolerance : 0,
        });
        return Response.json(res);
      }

      if (url.pathname === "/api/turtles/jobs" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json(navigator.listJobs());
      }

      if (url.pathname === "/api/alerts" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json(navigator.listAlerts(url.searchParams.get("device") ?? undefined));
      }
      // --- Structured Filtered Logs & DomainControllView Display Streamer ---
      if (url.pathname === "/api/logs" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json(logger.query({
          level: (url.searchParams.get("level") as any) || undefined,
          category: (url.searchParams.get("category") as any) || undefined,
          device: url.searchParams.get("device") || undefined,
          q: url.searchParams.get("q") || undefined,
          limit: Number(url.searchParams.get("limit") ?? 80),
        }));
      }
      if (url.pathname === "/api/logs/display-filter" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        logger.setDisplayFilter({
          levels: Array.isArray(body.levels) ? body.levels : undefined,
          categories: body.categories === null ? null : Array.isArray(body.categories) ? body.categories : undefined,
          device: body.device === null ? null : typeof body.device === "string" ? body.device : undefined,
        });
        return Response.json({ ok: true });
      }

      // --- Parallel Work-Stealing Fleet Task Queue ---
      if (url.pathname === "/api/queue/tasks") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        if (req.method === "GET") {
          return Response.json(store.listTasks(url.searchParams.get("serverId") ?? undefined));
        }
        if (req.method === "POST") {
          const body: any = await req.json().catch(() => ({}));
          if (!body.type) return Response.json({ error: "type required" }, { status: 400 });
          const task = store.enqueueTask({
            id: body.id ?? `task-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
            serverId: body.serverId ?? store.listServers()[0] ?? "default",
            type: body.type,
            priority: typeof body.priority === "number" ? body.priority : 50,
            requiredCap: body.requiredCap ?? null,
            deps: Array.isArray(body.deps) ? body.deps : [],
            payload: body.payload ?? {},
            message: body.message ?? body.type,
          });
          logger.info("queue", "operator", `Enqueued P${task.priority} ${task.type}: ${task.message}`);
          return Response.json(task);
        }
      }

      if (url.pathname === "/api/agent/version" && req.method === "GET") {
        return Response.json({ version: computeAgentVersion() });
      }
      const otaMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/ota-update$/);
      if (otaMatch && req.method === "POST") {
        if (!(await requireAction(req, "cccontroller.device.admin"))) return Response.json({ error: "unauthorized" }, { status: 401 });
        const devName = decodeURIComponent(otaMatch[1]);
        const { httpOrigin } = detectOrigins(req, url);
        const ok = reg.pushOtaUpdate(devName, `${httpOrigin}/agent.lua`);
        return Response.json({ ok, version: computeAgentVersion() }, { status: ok ? 200 : 404 });
      }

      if (url.pathname === "/api/smelt") {
        const grant = await requireAction(req, "cccontroller.device.control");
        if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
        if (req.method === "GET") return Response.json(smelting.listJobs());
        if (req.method === "POST") {
          const body: any = await req.json().catch(() => ({}));
          if (!body.device || !body.outputId) return Response.json({ error: "device and outputId required" }, { status: 400 });
          const p = smelting.startSmelt({
            device: String(body.device),
            outputId: String(body.outputId),
            count: typeof body.count === "number" ? body.count : undefined,
            furnacePos: body.furnacePos,
            waitAndCollect: Boolean(body.waitAndCollect),
            actor: grant.actor ?? "http",
          });
          if (body.async) { p.catch(() => {}); return Response.json({ ok: true, started: true }); }
          return Response.json(await p);
        }
      }

      if (url.pathname === "/api/replication/status" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json(computeReplicationStatus(store, url.searchParams.get("serverId") ?? undefined));
      }

      // --- Autonomous Fleet Autopilot & Zero-Touch Newborn Turtle Bootstrap ---
      if (url.pathname === "/api/autopilot/status" && req.method === "GET") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json(autopilot.status());
      }
      if (url.pathname === "/api/autopilot/start" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        const { httpOrigin } = detectOrigins(req, url);
        return Response.json(autopilot.start({ serverId: body.serverId, httpOrigin, intervalMs: body.intervalMs }));
      }
      if (url.pathname === "/api/autopilot/stop" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json(autopilot.stop());
      }
      if (url.pathname === "/api/bootstrap/ticket" && req.method === "POST") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        const serverId = body.serverId ?? store.listServers()[0] ?? "default";
        const { ticket, expiresAt } = pairing.mintEnrollTicket({
          serverId,
          prefix: body.prefix ?? "turtle",
          spawnPos: body.spawnPos ?? null,
          spawnFacing: body.spawnFacing ?? "north",
          maxUses: typeof body.maxUses === "number" ? body.maxUses : 10,
        });
        const { httpOrigin } = detectOrigins(req, url);
        return Response.json({
          ticket,
          expiresAt,
          serverId,
          installCmd: `wget run ${httpOrigin}/agent.lua?enroll=${ticket}`,
          diskCmd: `wget ${httpOrigin}/disk-startup.lua?enroll=${ticket} /disk/startup.lua`,
        });
      }
      if (url.pathname === "/api/bootstrap/flash-disk" && req.method === "POST") {
        const grant = requireClient(req);
        if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        if (!body.device) return Response.json({ error: "device required" }, { status: 400 });
        const { httpOrigin } = detectOrigins(req, url);
        const res = await autopilot.flashBootstrapDisk({
          hostDevice: String(body.device),
          serverId: body.serverId,
          httpOrigin,
          prefix: body.prefix,
          maxUses: body.maxUses,
          actor: grant.actor ?? "http",
        });
        return Response.json(res);
      }
      if (url.pathname === "/api/autopilot/spawn" && req.method === "POST") {
        const grant = requireClient(req);
        if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
        const body: any = await req.json().catch(() => ({}));
        if (!body.parentDevice) return Response.json({ error: "parentDevice required" }, { status: 400 });
        try {
          const res = await autopilot.spawnNewbornTurtle({
            parentDevice: String(body.parentDevice),
            spawnPos: body.spawnPos,
            prefix: body.prefix,
            actor: grant.actor ?? "http",
          });
          return Response.json(res);
        } catch (err: any) {
          return Response.json({ error: err?.message ?? String(err) }, { status: 400 });
        }
      }

      // --- Multi-Turtle Logistics Orders (Mine -> Craft -> Deliver) ---
      if (url.pathname === "/api/logistics/orders") {
        const grant = requireClient(req);
        if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
        if (req.method === "GET") {
          return Response.json(store.listOrders(url.searchParams.get("serverId") ?? undefined));
        }
        if (req.method === "POST") {
          const body: any = await req.json().catch(() => ({}));
          if (!body.requester || !body.itemId) {
            return Response.json({ error: "requester and itemId required" }, { status: 400 });
          }
          const runP = logistics.runOrder({
            serverId: body.serverId,
            requester: String(body.requester),
            itemId: String(body.itemId),
            count: typeof body.count === "number" ? body.count : 1,
            crafter: typeof body.crafter === "string" ? body.crafter : undefined,
            miner: typeof body.miner === "string" ? body.miner : undefined,
            actor: grant.actor ?? "http",
          });
          if (body.async) {
            runP.catch(() => {});
            return Response.json({ ok: true, started: true });
          }
          return Response.json(await runP);
        }
      }
      const alertDelMatch = url.pathname.match(/^\/api\/alerts\/([^/]+)$/);
      if (alertDelMatch && req.method === "DELETE") {
        if (!requireClient(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json({ ok: navigator.dismissAlert(decodeURIComponent(alertDelMatch[1])) });
      }

      const turtleMatch = url.pathname.match(/^\/api\/turtles\/([^/]+)\/(navigate|scan|mine-ores|stop|calibrate|program|refuel)$/);
      if (turtleMatch && req.method === "POST") {
        const grant = requireClient(req);
        if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
        if (!methodAllowed(grant, "turtle.forward")) return Response.json({ error: "forbidden: turtle.*" }, { status: 403 });
        const devName = decodeURIComponent(turtleMatch[1]);
        const action = turtleMatch[2];
        const body: any = await req.json().catch(() => ({}));
        const actor = grant.actor ?? "http";

        if (action === "stop") {
          return Response.json({ ok: true, stopped: navigator.stop(devName) });
        }
        if (action === "scan") {
          const job = await navigator.scanAround(devName, actor);
          return Response.json(job);
        }
        if (action === "refuel") {
          const job = await navigator.refuelAtCoalSource(devName, {
            actor,
            returnTo: body.returnTo,
          });
          return Response.json(job);
        }
        if (action === "calibrate") {
          try {
            const res = await navigator.calibrateGps(devName, actor);
            return Response.json(res);
          } catch (err: any) {
            return Response.json({ error: err?.message ?? String(err) }, { status: 502 });
          }
        }
        if (action === "navigate") {
          if (typeof body.x !== "number" || typeof body.y !== "number" || typeof body.z !== "number") {
            return Response.json({ error: "x, y, z required" }, { status: 400 });
          }
          const job = await navigator.navigate(devName, { x: body.x, y: body.y, z: body.z }, {
            actor,
            scanOnMove: Boolean(body.scanOnMove),
            mineThrough: Boolean(body.mineThrough),
          });
          return Response.json(job);
        }
        if (action === "mine-ores") {
          const job = await navigator.mineKnownOres(devName, {
            actor,
            maxOres: typeof body.maxOres === "number" ? body.maxOres : 32,
            mineThrough: Boolean(body.mineThrough),
            veinScan: body.veinScan !== false,
          });
          return Response.json(job);
        }
        if (action === "program") {
          const prog = String(body.program ?? "");
          const p = body.params ?? {};
          const runAsync = Boolean(body.async);
          const launch = (promise: Promise<any>) => {
            if (runAsync) {
              promise.catch(() => {});
              return Response.json({ ok: true, started: true, program: prog });
            }
            return promise.then((job) => Response.json(job));
          };
          if (prog === "area-scan") {
            return launch(navigator.runAreaScan(devName, {
              actor,
              radius: typeof p.radius === "number" ? p.radius : 2,
              height: typeof p.height === "number" ? p.height : 1,
            }));
          }
          if (prog === "strip-mine") {
            return launch(navigator.runStripMine(devName, {
              actor,
              length: typeof p.length === "number" ? p.length : 8,
              branches: typeof p.branches === "number" ? p.branches : 2,
            }));
          }
          if (prog === "mine-ores") {
            return launch(navigator.mineKnownOres(devName, {
              actor,
              maxOres: typeof p.maxOres === "number" ? p.maxOres : 32,
              mineThrough: Boolean(p.mineThrough),
              veinScan: p.veinScan !== false,
            }));
          }
          if (prog === "surface-discovery") {
            return launch(navigator.runSurfaceDiscovery(devName, {
              actor,
              radius: typeof p.radius === "number" ? p.radius : 6,
              spacing: typeof p.spacing === "number" ? p.spacing : 4,
            }));
          }
          if (prog === "cave-discovery") {
            return launch(navigator.runCaveDiscovery(devName, {
              actor,
              maxSteps: typeof p.maxSteps === "number" ? p.maxSteps : 24,
              maxY: typeof p.maxY === "number" ? p.maxY : undefined,
            }));
          }
          if (prog === "plantation") {
            return launch(navigator.runPlantation(devName, {
              actor,
              maxSpots: typeof p.maxSpots === "number" ? p.maxSpots : 24,
            }));
          }
          if (prog === "forestry") {
            const dev = store.getDevice(devName);
            const center = p.center ?? dev?.pos ?? { x: 0, y: 0, z: 0 };
            return launch(navigator.runForestry(devName, {
              actor,
              center,
              radius: typeof p.radius === "number" ? p.radius : 16,
              continuous: Boolean(p.continuous ?? runAsync),
            }));
          }
          if (prog === "charcoal-smelt") {
            return launch(navigator.runCharcoalSmelt(devName, {
              actor,
              furnacePos: p.furnacePos,
            }));
          }
          if (prog === "deploy-chest") {
            if (typeof p.x !== "number" || typeof p.y !== "number" || typeof p.z !== "number") {
              return Response.json({ error: "x, y, z required for deploy-chest" }, { status: 400 });
            }
            return launch(navigator.runDeployCoalChest(devName, { x: p.x, y: p.y, z: p.z }, { actor }));
          }
          if (prog === "deploy-gps-tower") {
            return launch(navigator.runDeployGpsTower(devName, {
              actor,
              skyY: typeof p.skyY === "number" ? p.skyY : undefined,
            }));
          }
          if (prog === "custom-lua") {
            if (!methodAllowed(grant, "program.run")) {
              return Response.json({ error: "forbidden: program.run" }, { status: 403 });
            }
            if (typeof p.code !== "string" || !p.code.trim()) {
              return Response.json({ error: "code is required" }, { status: 400 });
            }
            return launch(navigator.runCustomLua(devName, p.code, actor, p.name ?? "web-program"));
          }
          return Response.json({ error: `unknown program: ${prog}` }, { status: 400 });
        }
      }

      // /api/devices/:name and /api/devices/:name/revoke
      const devMatch = url.pathname.match(/^\/api\/devices\/([^/]+)(\/revoke)?$/);
      if (devMatch) {
        const grant = requireClient(req);
        if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
        const devName = decodeURIComponent(devMatch[1]);
        if (devMatch[2] === "/revoke" && req.method === "POST") {
          navigator.stop(devName);
          store.revokeDevice(devName);
          reg.disconnectDevice(devName, "revoked");
          return Response.json({ ok: true });
        }
        if (!devMatch[2] && req.method === "PATCH") {
          const body: any = await req.json().catch(() => ({}));
          store.updateDeviceTelemetry(devName, {
            pos: body.pos,
            facing: body.facing,
            label: body.label,
            serverId: body.serverId,
            // An operator-supplied position is an explicit anchor: it clears any pose quarantine.
            frameId: typeof body.frameId === "string" ? body.frameId : body.pos ? "global" : undefined,
            ...(body.pos ? { poseState: "healthy" as const } : {}),
          });
          return Response.json({ ok: true, device: store.getDevice(devName) });
        }
      }

      // /api/rpc/:name — HTTP RPC bridge for Web UI
      const rpcMatch = url.pathname.match(/^\/api\/rpc\/([^/]+)$/);
      if (rpcMatch && req.method === "POST") {
        const grant = requireClient(req);
        if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
        const devName = decodeURIComponent(rpcMatch[1]);
        const body: any = await req.json().catch(() => ({}));
        if (typeof body.method !== "string") return Response.json({ error: "method missing" }, { status: 400 });
        if (!methodAllowed(grant, body.method)) return Response.json({ error: `forbidden: ${body.method}` }, { status: 403 });
        try {
          const result = await reg.callDevice(devName, body.method, Array.isArray(body.params) ? body.params : [], {
            actor: grant.actor ?? "http",
            timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
            idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
          });
          return Response.json({ result });
        } catch (err: any) {
          return Response.json({ error: err?.message ?? String(err) }, { status: 502 });
        }
      }

      // --- Web UI static serving ---
      if (url.pathname === "/" || url.pathname === "/index.html") {
        const htmlPath = join(webDir, "index.html");
        if (existsSync(htmlPath)) {
          return new Response(Bun.file(htmlPath), { headers: { "content-type": "text/html; charset=utf-8" } });
        }
      }
      if (url.pathname === "/assets/main.js") {
        const jsPath = join(webDir, "dist", "main.js");
        if (existsSync(jsPath)) {
          return new Response(Bun.file(jsPath), { headers: { "content-type": "application/javascript; charset=utf-8" } });
        }
      }
      if (url.pathname === "/assets/styles.css") {
        const cssPath = join(webDir, "styles.css");
        if (existsSync(cssPath)) {
          return new Response(Bun.file(cssPath), { headers: { "content-type": "text/css; charset=utf-8" } });
        }
      }

      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws: Sock) {
        if (ws.data.role === "agent") {
          reg.addDevice(ws.data.device!, ws);
          reg.pushSubscriptions(ws.data.device!);
        } else reg.controls.add(ws);
      },
      message(ws: Sock, raw) {
        let msg: any;
        try { msg = JSON.parse(String(raw)); } catch { return; }
        if (ws.data.role === "agent") return fromAgent(ws, msg);
        fromControl(ws, msg);
      },
      close(ws: Sock) {
        if (ws.data.role === "agent") reg.removeDevice(ws.data.device!, ws);
        else {
          reg.controls.delete(ws);
          for (const dev of ws.data.subs.keys()) reg.pushSubscriptions(dev);
        }
      },
    },
  });

  /**
   * Tells a device its own known world position. Devices with a wireless/ender modem turn this into
   * an on-device GPS host (broadcasting PONG + coordinates), so any modem-equipped turtle can get an
   * exact `gps.locate()` fix without touching the voxel map.
   */
  function pushPose(name: string) {
    const live = reg.devices.get(name);
    const d = store.getDevice(name);
    if (!live) return;
    const hasModem = (live.topology?.attached ?? []).some((p: any) =>
      Array.isArray(p?.types) && p.types.includes("modem"),
    );
    if (!hasModem) return;
    try {
      // Only a globally-valid position may be broadcast as a GPS host. Quarantined devices get an
      // explicit "clear" so stale local-frame coordinates stop poisoning everyone's trilateration.
      if (d?.pos && d.frameId === "global") {
        live.ws.send(JSON.stringify({ type: "pose", pos: { x: d.pos.x, y: d.pos.y, z: d.pos.z } }));
      } else {
        live.ws.send(JSON.stringify({ type: "pose", pos: null }));
      }
    } catch { /* socket raced; next interval retries */ }
  }

  /** Paints the compact 26x19 crafting-goals screen on every pocket/player computer. */
  function pushGoalDisplays(): { targets: string[]; lines: number } {
    const st = autopilot.status();
    const jobs = navigator.listJobs();
    const devices = store.listDevices().map((d) => ({
      name: d.name,
      kind: d.kind,
      online: reg.devices.has(d.name),
      fuel: d.fuel,
      frameId: d.frameId,
    }));
    const lines = buildGoalScreen({
      replication: st.replication,
      autopilot: { running: st.running, phase: st.phase },
      jobs,
      devices,
      online: reg.devices.size,
    });
    const code = goalDisplayLua(lines);
    const targets: string[] = [];
    for (const name of reg.devices.keys()) {
      const d = store.getDevice(name);
      const label = d?.label ?? "";
      if (!/playercom|pocket|goalscreen/i.test(name) && !/playercom|pocket|goalscreen/i.test(label)) continue;
      targets.push(name);
      reg.callDevice(name, "program.run", [code, "goal-display"], { actor: "autopilot", timeoutMs: 4000 }).catch(() => {});
    }
    return { targets, lines: lines.length };
  }

  function fromAgent(ws: Sock, msg: any) {
    const dev = reg.devices.get(ws.data.device!);
    if (!dev || dev.ws !== ws) return;

    if (msg.type === "hello") {
      const { type, ...info } = msg;
      dev.info = info;
      const before = store.getDevice(dev.name);
      // Only let a hello GPS fix set the pose when we have nothing better: a brand-new/unanchored
      // device or one quarantined in a local frame. An already-anchored global pose is maintained by
      // navigation/realignment and must not be overwritten by a (possibly coarse) GPS reading.
      const gpsPos = info.pos && typeof info.pos.x === "number" ? info.pos : undefined;
      // Accept a GPS fix when there is nothing better (new or quarantined device), or when the
      // constellation is calibrated. Never overwrite an existing global pose with an uncalibrated fix.
      const acceptPos = gpsPos && (!before?.pos || before.frameId !== "global" || selfHeal.isGpsTrusted());
      store.updateDeviceTelemetry(dev.name, {
        kind: info.kind,
        computerId: typeof info.computerId === "number" ? info.computerId : undefined,
        label: typeof info.label === "string" ? info.label : undefined,
        version: typeof info.version === "string" ? info.version : undefined,
        pos: acceptPos ? gpsPos : undefined,
        fuel: typeof info.fuel === "number" ? info.fuel : undefined,
        fuelLimit: typeof info.fuelLimit === "number" ? info.fuelLimit : undefined,
        lastSeen: Date.now(),
      });
      // A GPS fix (hello.pos) clears any pose quarantine instantly for an unanchored device.
      const stored = store.getDevice(dev.name);
      if (acceptPos && stored && stored.frameId !== "global") {
        store.deleteFrame(stored.serverId, stored.frameId);
        store.updateDeviceTelemetry(dev.name, {
          pos: { x: Math.round(info.pos.x), y: Math.round(info.pos.y), z: Math.round(info.pos.z) },
          frameId: "global",
          poseState: "healthy",
        });
      }
      pushPose(dev.name);
      return;
    }

    if (msg.type === "topology") {
      dev.topology = {
        attached: Array.isArray(msg.attached) ? msg.attached : [],
        remote: Array.isArray(msg.remote) ? msg.remote : [],
      };
      store.updateDeviceTelemetry(dev.name, { topology: dev.topology, lastSeen: Date.now() });
      pushPose(dev.name);
      selfHeal.scheduleHeal(1500);
      return;
    }

    if (msg.type === "inventories" && Array.isArray(msg.items)) {
      const stored = store.getDevice(dev.name);
      const serverId = stored?.serverId ?? "default";
      for (const item of msg.items) {
        if (!item || typeof item !== "object") continue;
        const isTurtle = item.ownerKind === "turtle";
        const ownerKey = isTurtle ? `device:${dev.name}` : `peripheral:${dev.name}:${String(item.name ?? "unknown")}`;
        store.upsertInventory({
          serverId,
          ownerKey,
          ownerKind: isTurtle ? "turtle" : "peripheral",
          label: isTurtle ? dev.name : String(item.name ?? "unknown"),
          deviceName: dev.name,
          pos: isTurtle ? (stored?.pos ?? null) : null,
          size: typeof item.size === "number" ? item.size : 0,
          slots: Array.isArray(item.slots) ? item.slots : [],
        });
      }
      return;
    }

    if (msg.type === "event") {
      for (const c of reg.controls) {
        const subs = c.data.subs.get(dev.name);
        if (subs && (subs.has(msg.name) || subs.has("*"))) {
          c.send(JSON.stringify({ type: "event", device: dev.name, name: msg.name, args: msg.args }));
        }
      }
      return;
    }

    if (typeof msg.id === "number") {
      reg.resolveResponse(dev.name, msg);
    }
  }

  function fromControl(ws: Sock, msg: any) {
    const reply = (error: string) => ws.send(JSON.stringify({ id: msg.id, error }));
    if (msg.type === "subscribe") {
      if (!Array.isArray(msg.events) || typeof msg.device !== "string") return;
      ws.data.subs.set(msg.device, new Set(msg.events.map(String)));
      reg.pushSubscriptions(msg.device);
      return;
    }
    if (typeof msg.method !== "string") return reply("method missing");
    if (!methodAllowed({ scopes: ws.data.scopes! }, msg.method)) return reply(`forbidden: ${msg.method}`);
    reg.callDevice(msg.device, msg.method, msg.params ?? [], {
      actor: ws.data.actor ?? "control",
      timeoutMs: typeof msg.timeoutMs === "number" ? msg.timeoutMs : undefined,
      idempotencyKey: typeof msg.idempotencyKey === "string" ? msg.idempotencyKey : undefined,
    }).then(
      (result) => ws.send(JSON.stringify({ id: msg.id, result })),
      (err) => reply(err?.message ?? String(err)),
    );
  }

  // Keep GPS hosts in sync with pose edits / heals / anchors (modem-equipped devices only).
  setInterval(() => {
    for (const name of reg.devices.keys()) pushPose(name);
  }, 15_000);

  // Live compact goals dashboard on pocket/player computers.
  setInterval(() => {
    try { pushGoalDisplays(); } catch { /* never let the display interfere with fleet work */ }
  }, 5_000);

  return Object.assign(server, { store, registry: reg, pairing, navigator, textures });
}

if (import.meta.main) {
  const clientTokens = parseClientTokens(process.env.CLIENT_TOKENS);
  const adminUser = process.env.ADMIN_USER;
  const adminPasswordHash = process.env.ADMIN_PASSWORD_HASH;
  const oidc = process.env.OIDC_ISSUER && process.env.OIDC_CLIENT_ID && process.env.OIDC_CLIENT_SECRET && process.env.OIDC_REDIRECT_URI
    ? {
        issuer: process.env.OIDC_ISSUER,
        clientId: process.env.OIDC_CLIENT_ID,
        clientSecret: process.env.OIDC_CLIENT_SECRET,
        redirectUri: process.env.OIDC_REDIRECT_URI,
      }
    : undefined;

  if (clientTokens.size === 0 && !adminPasswordHash && !oidc) {
    const devToken = "dev-admin-token";
    clientTokens.set(devToken, { scopes: ["*"], actor: "dev-admin" });
    console.log(`No auth env set; using dev token: ${devToken}`);
  }
  const regelwerk = process.env.REGELWERK_URL && process.env.REGELWERK_SERVICE_TOKEN
    ? {
        url: process.env.REGELWERK_URL,
        realm: process.env.REGELWERK_REALM ?? "cccontroller",
        tenant: process.env.REGELWERK_TENANT ?? "prod",
        serviceToken: process.env.REGELWERK_SERVICE_TOKEN,
      }
    : undefined;

  const s = startGateway({
    port: Number(process.env.PORT ?? 8787),
    hostname: process.env.HOST ?? "0.0.0.0",
    dbPath: process.env.DB_PATH ?? join(rootDir, "data", "cccontroller.db"),
    texturesDir: process.env.TEXTURES_DIR ?? join(rootDir, "data", "textures"),
    deviceTokens: parseDeviceTokens(process.env.DEVICE_TOKENS),
    clientTokens,
    regelwerk,
    session: {
      secret: process.env.SESSION_SECRET ?? randomBytes(32).toString("hex"),
      adminUser,
      adminPasswordHash,
      oidc,
    },
  });
  console.log(`cc-rpc gateway + Web UI on http://${s.hostname}:${s.port}`);
}
