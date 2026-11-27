import { createHmac, scryptSync, timingSafeEqual } from "node:crypto";
import { hashToken } from "./pairing";
import type { Store } from "./store";

export interface ClientGrant {
  scopes: string[];
  actor?: string;
}

export interface SessionConfig {
  secret: string;
  adminUser?: string;
  adminPasswordHash?: string; // format: "saltHex:scryptHex"
  oidc?: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  };
}

export function hashPassword(password: string, saltHex: string): string {
  const derived = scryptSync(password, saltHex, 32).toString("hex");
  return `${saltHex}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, hex] = storedHash.split(":");
  if (!salt || !hex) return false;
  const derived = scryptSync(password, salt, 32);
  const expected = Buffer.from(hex, "hex");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export function signSession(actor: string, secret: string, ttlSeconds = 7 * 86400): string {
  const payload = Buffer.from(JSON.stringify({ actor, exp: Math.floor(Date.now() / 1000) + ttlSeconds })).toString("base64url");
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySession(cookieValue: string | null, secret: string): { actor: string } | null {
  if (!cookieValue) return null;
  const parts = cookieValue.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof data.actor !== "string" || typeof data.exp !== "number") return null;
    if (data.exp < Math.floor(Date.now() / 1000)) return null;
    return { actor: data.actor };
  } catch {
    return null;
  }
}

export function readCookie(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

/** "dev1=tokA,dev2=tokB" -> Map<token, deviceName> */
export function parseDeviceTokens(s: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of (s ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const i = part.indexOf("=");
    if (i > 0) m.set(part.slice(i + 1), part.slice(0, i));
  }
  return m;
}

/** "tokA=turtle.*|redstone.*,tokB" (no scopes = "*") -> Map<token, grant> */
export function parseClientTokens(s: string | undefined): Map<string, ClientGrant> {
  const m = new Map<string, ClientGrant>();
  for (const part of (s ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const i = part.indexOf("=");
    if (i < 0) m.set(part, { scopes: ["*"], actor: "token:admin" });
    else {
      m.set(part.slice(0, i), {
        scopes: part.slice(i + 1).split("|").filter(Boolean),
        actor: `token:${part.slice(0, Math.min(6, i))}`,
      });
    }
  }
  return m;
}

export function bearer(req: Request): string | null {
  const h = req.headers.get("authorization");
  if (h?.startsWith("Bearer ")) return h.slice(7);
  const x = req.headers.get("x-auth-token");
  if (x) return x;
  return new URL(req.url).searchParams.get("token");
}

export function matchScope(pattern: string, path: string): boolean {
  if (pattern === "*" || pattern === path) return true;
  return pattern.endsWith(".*") && path.startsWith(pattern.slice(0, -1));
}

/** rpc.* and handle.* only operate on things the agent already allowed. */
export function methodAllowed(grant: ClientGrant, method: string): boolean {
  if (method.startsWith("handle.") || method === "rpc.ping" || method === "rpc.discover") return true;
  return grant.scopes.some((s) => matchScope(s, method));
}

export function resolveDeviceToken(
  token: string | null,
  staticTokens: Map<string, string>,
  store: Store,
): string | null {
  if (!token) return null;
  const fromStatic = staticTokens.get(token);
  if (fromStatic) return fromStatic;
  const fromDb = store.findDeviceByTokenHash(hashToken(token));
  return fromDb ? fromDb.name : null;
}

export interface RegelwerkConfig {
  url: string;
  realm: string;
  tenant: string;
  serviceToken: string;
}

/** Optional Regelwerk decision check when configured (fails closed). */
export async function checkRegelwerk(
  cfg: RegelwerkConfig,
  actor: string,
  action: string,
  resource = "*",
): Promise<boolean> {
  try {
    const res = await fetch(`${cfg.url.replace(/\/$/, "")}/v1/check`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.serviceToken}`,
      },
      body: JSON.stringify({
        realm: cfg.realm,
        tenant: cfg.tenant,
        subject: actor,
        action,
        resource,
      }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { allowed?: boolean };
    return data.allowed === true;
  } catch {
    return false;
  }
}
