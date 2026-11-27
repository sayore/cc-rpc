import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Store } from "./store";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function generateSecretToken(): string {
  return randomBytes(32).toString("hex");
}

export class RateLimiter {
  private buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(private maxPerWindow: number, private windowMs: number) {}

  allow(key: string): boolean {
    const now = Date.now();
    const cur = this.buckets.get(key);
    if (!cur || cur.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (cur.count >= this.maxPerWindow) return false;
    cur.count++;
    return true;
  }
}

export class PairingService {
  private startLimiter = new RateLimiter(10, 60_000);
  private pollLimiter = new RateLimiter(60, 60_000);
  private approveLimiter = new RateLimiter(15, 60_000);
  readonly ttlMs: number;

  constructor(private store: Store, ttlMs = 5 * 60_000) {
    this.ttlMs = ttlMs;
  }

  start(ip: string, meta: {
    kind?: "computer" | "turtle" | "pocket";
    computerId?: number | null;
    label?: string | null;
    version?: string | null;
    serverId?: string;
  }) {
    if (!this.startLimiter.allow(ip)) {
      return { error: "rate limited", status: 429 as const };
    }
    let code = "";
    for (let i = 0; i < 10; i++) {
      const candidate = String(randomInt(0, 1_000_000)).padStart(6, "0");
      const existing = this.store.getPairing(candidate);
      if (!existing || existing.expiresAt < Date.now() || existing.status === "claimed") {
        code = candidate;
        break;
      }
    }
    if (!code) return { error: "could not allocate pairing code", status: 503 as const };

    const pollSecret = generateSecretToken();
    const now = Date.now();
    this.store.createPairing({
      code,
      pollSecretHash: hashToken(pollSecret),
      kind: meta.kind ?? "computer",
      computerId: meta.computerId ?? null,
      label: meta.label ?? null,
      version: meta.version ?? null,
      serverId: meta.serverId ?? "default",
      expiresAt: now + this.ttlMs,
      createdAt: now,
    });
    return {
      status: 200 as const,
      data: { code, pollSecret, expiresIn: Math.floor(this.ttlMs / 1000) },
    };
  }

  approve(actorKey: string, code: string, deviceName: string, serverId = "default") {
    if (!this.approveLimiter.allow(actorKey)) {
      return { error: "rate limited", status: 429 as const };
    }
    const cleanCode = code.replace(/\D/g, "");
    if (cleanCode.length !== 6) {
      return { error: "code must be 6 digits", status: 400 as const };
    }
    const cleanName = deviceName.trim().replace(/[^a-zA-Z0-9._-]/g, "-");
    if (!cleanName) {
      return { error: "invalid device name", status: 400 as const };
    }
    const pairing = this.store.getPairing(cleanCode);
    if (!pairing || pairing.status !== "pending" || pairing.expiresAt < Date.now()) {
      return { error: "pairing code not found or expired", status: 404 as const };
    }

    const longTermToken = generateSecretToken();
    const tokenHash = hashToken(longTermToken);
    this.store.upsertDevice({
      name: cleanName,
      tokenHash,
      serverId,
      kind: pairing.kind,
      computerId: pairing.computerId,
      label: pairing.label,
      version: pairing.version,
    });
    const ok = this.store.approvePairing(cleanCode, cleanName, serverId, longTermToken);
    if (!ok) {
      return { error: "pairing already approved or expired", status: 409 as const };
    }
    return {
      status: 200 as const,
      data: { ok: true, name: cleanName, serverId },
    };
  }

  poll(ip: string, code: string, pollSecret: string) {
    if (!this.pollLimiter.allow(`${ip}:${code}`)) {
      return { error: "rate limited", status: 429 as const };
    }
    const pairing = this.store.getPairing(code);
    if (!pairing || pairing.pollSecretHash !== hashToken(pollSecret)) {
      return { error: "invalid pairing credentials", status: 401 as const };
    }
    if (pairing.expiresAt < Date.now() || pairing.status === "expired") {
      return { status: 410 as const, data: { status: "expired" } };
    }
    if (pairing.status === "claimed") {
      return { status: 410 as const, data: { status: "claimed" } };
    }
    if (pairing.status === "pending") {
      return { status: 200 as const, data: { status: "pending" } };
    }
    const claimed = this.store.claimPairing(code);
    if (!claimed) {
      return { status: 410 as const, data: { status: "expired" } };
    }
    return {
      status: 200 as const,
      data: { status: "approved", token: claimed.token, name: claimed.deviceName },
    };
  }

  /**
   * Mints a fleet auto-enrollment ticket so a newborn turtle booted from a Disk Drive
   * can join the network automatically with zero human interaction and known birth coords.
   */
  mintEnrollTicket(opts: {
    serverId: string;
    frameId?: string;
    prefix?: string;
    role?: string;
    spawnPos?: { x: number; y: number; z: number } | null;
    spawnFacing?: "north" | "east" | "south" | "west";
    maxUses?: number;
    ttlMs?: number;
  }) {
    const ticket = generateSecretToken();
    const expiresAt = Date.now() + (opts.ttlMs ?? 24 * 60 * 60_000);
    this.store.createEnrollTicket({
      ticketHash: hashToken(ticket),
      serverId: opts.serverId,
      frameId: opts.frameId ?? "global",
      deviceNamePrefix: (opts.prefix ?? "turtle").replace(/[^a-zA-Z0-9_-]/g, ""),
      role: opts.role ?? "worker",
      spawnPos: opts.spawnPos ?? null,
      spawnFacing: opts.spawnFacing ?? "north",
      maxUses: Math.max(1, Math.min(50, opts.maxUses ?? 1)),
      expiresAt,
    });
    return { ticket, expiresAt };
  }

  /** Called by a newborn turtle's disk startup script to exchange an enroll ticket for a long-term token. */
  autoEnroll(ip: string, ticket: string, meta: {
    kind?: "computer" | "turtle" | "pocket";
    computerId?: number | null;
    label?: string | null;
    version?: string | null;
  }) {
    if (!this.startLimiter.allow(`enroll:${ip}`)) {
      return { error: "rate limited", status: 429 as const };
    }
    const consumed = this.store.consumeEnrollTicket(hashToken(ticket));
    if (!consumed) {
      return { error: "invalid or expired enroll ticket", status: 401 as const };
    }

    const suffix = meta.computerId != null ? String(meta.computerId) : String(randomInt(100, 999));
    let name = `${consumed.deviceNamePrefix}-${suffix}`;
    if (this.store.getDevice(name)) {
      name = `${consumed.deviceNamePrefix}-${suffix}-${randomInt(10, 99)}`;
    }

    const longTermToken = generateSecretToken();
    this.store.upsertDevice({
      name,
      tokenHash: hashToken(longTermToken),
      serverId: consumed.serverId,
      kind: meta.kind ?? "turtle",
      computerId: meta.computerId ?? null,
      label: meta.label ?? name,
      version: meta.version ?? null,
    });
    if (consumed.spawnPos) {
      this.store.updateDeviceTelemetry(name, {
        frameId: consumed.frameId,
        pos: consumed.spawnPos,
        facing: consumed.spawnFacing,
      });
    }

    return {
      status: 200 as const,
      data: {
        ok: true,
        name,
        token: longTermToken,
        serverId: consumed.serverId,
        role: consumed.role,
      },
    };
  }
}
