import { computeFuelPlan } from "./fuel";
import type { DeviceTopology, Store } from "./store";

export interface WsData {
  role: "agent" | "control";
  device?: string; // agent: device name
  scopes?: string[]; // control
  actor?: string; // control actor label for audit
  subs: Map<string, Set<string>>; // control: device -> events
}
export type Sock = Bun.ServerWebSocket<WsData>;

/** The command was dispatched, but its result never arrived. */
export class MissingDeviceReply extends Error {}

export interface PendingCall {
  resolve: (result: unknown[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
  actor: string;
  startedAt: number;
  idempotencyKey?: string;
}

export interface LiveDevice {
  name: string;
  ws: Sock;
  info: Record<string, unknown>;
  topology: DeviceTopology;
  nextId: number;
  pending: Map<number, PendingCall>;
  idempotencyCache: Map<string, { result?: unknown[]; error?: string; expiresAt: number }>;
}

export class Registry {
  devices = new Map<string, LiveDevice>();
  controls = new Set<Sock>();
  readonly defaultTimeoutMs: number;

  constructor(private store: Store, defaultTimeoutMs = 15_000) {
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  addDevice(name: string, ws: Sock): LiveDevice {
    this.devices.get(name)?.ws.close(1000, "replaced");
    const stored = this.store.getDevice(name);
    const d: LiveDevice = {
      name,
      ws,
      info: stored ? {
        kind: stored.kind,
        computerId: stored.computerId,
        label: stored.label,
        version: stored.version,
      } : {},
      topology: stored?.topology ?? { attached: [], remote: [] },
      nextId: 1,
      pending: new Map(),
      idempotencyCache: new Map(),
    };
    this.devices.set(name, d);
    return d;
  }

  removeDevice(name: string, ws?: Sock) {
    const d = this.devices.get(name);
    if (!d || (ws && d.ws !== ws)) return;
    this.devices.delete(name);
    for (const p of d.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new MissingDeviceReply("device disconnected"));
    }
    d.pending.clear();
  }

  disconnectDevice(name: string, reason = "revoked") {
    const d = this.devices.get(name);
    if (!d) return;
    this.removeDevice(name);
    try { d.ws.close(1008, reason); } catch { /* ignore */ }
  }

  killAll(): number {
    let count = 0;
    for (const [name, d] of [...this.devices.entries()]) {
      this.removeDevice(name);
      try { d.ws.close(1008, "emergency kill"); } catch { /* ignore */ }
      count++;
    }
    return count;
  }

  /** Execute an RPC call on a connected device with timeout, audit log, and optional idempotency. */
  callDevice(
    deviceName: string,
    method: string,
    params: unknown[],
    opts: { actor: string; timeoutMs?: number; idempotencyKey?: string },
  ): Promise<unknown[]> {
    const dev = this.devices.get(deviceName);
    if (!dev) return Promise.reject(new Error("device offline"));

    if (opts.idempotencyKey) {
      const cached = dev.idempotencyCache.get(opts.idempotencyKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.error ? Promise.reject(new Error(cached.error)) : Promise.resolve(cached.result ?? []);
      }
    }

    const gid = dev.nextId++;
    const startedAt = Date.now();
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<unknown[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!dev.pending.delete(gid)) return;
        const err = new MissingDeviceReply("request timeout");
        this.store.addAudit({
          actor: opts.actor,
          device: deviceName,
          method,
          ok: false,
          error: err.message,
          durationMs: Date.now() - startedAt,
        });
        reject(err);
      }, timeoutMs);

      dev.pending.set(gid, {
        resolve,
        reject,
        timer,
        method,
        actor: opts.actor,
        startedAt,
        idempotencyKey: opts.idempotencyKey,
      });

      dev.ws.send(JSON.stringify({ id: gid, method, params }));
    });
  }

  resolveResponse(deviceName: string, msg: { id: number; result?: unknown[]; error?: string }) {
    const dev = this.devices.get(deviceName);
    if (!dev) return;
    const p = dev.pending.get(msg.id);
    if (!p) return;
    dev.pending.delete(msg.id);
    clearTimeout(p.timer);

    const durationMs = Date.now() - p.startedAt;
    const ok = msg.error === undefined;
    this.store.addAudit({
      actor: p.actor,
      device: deviceName,
      method: p.method,
      ok,
      error: ok ? null : String(msg.error),
      durationMs,
    });

    if (p.idempotencyKey) {
      dev.idempotencyCache.set(p.idempotencyKey, {
        result: msg.result,
        error: msg.error,
        expiresAt: Date.now() + 60_000,
      });
    }

    // Auto-record inspected blocks into the 3D world model!
    if (ok && (p.method === "turtle.inspect" || p.method === "turtle.inspectUp" || p.method === "turtle.inspectDown")) {
      this.recordInspectedBlock(deviceName, p.method, msg.result ?? []);
    }

    if (ok) p.resolve(msg.result ?? []);
    else p.reject(new Error(String(msg.error)));
  }

  public onPoseDrift?: (deviceName: string, reason: string) => void;
  private driftStrikes = new Map<string, number>();

  private static isTransientBlock(blockId: string): boolean {
    const b = blockId.toLowerCase();
    return (
      b.includes("leaves") || b.includes("sapling") || b.endsWith("_log") ||
      b.includes("water") || b.includes("lava") || b.includes("fire") ||
      b.includes("tall_grass") || b.includes("short_grass") || b.includes("fern") ||
      b.includes("flower") || b.includes("snow") || b.includes("vine") ||
      b.startsWith("computercraft:turtle") || b === "minecraft:air" || b === "minecraft:dirt" || b === "minecraft:grass_block"
    );
  }

  private recordInspectedBlock(deviceName: string, method: string, result: unknown[]) {
    let stored = this.store.getDevice(deviceName);
    if (!stored?.pos) return;
    const [hasBlock, detail] = result as [boolean, { name?: string; state?: Record<string, unknown> }?];
    let dx = 0, dy = 0, dz = 0;
    if (method === "turtle.inspectUp") dy = 1;
    else if (method === "turtle.inspectDown") dy = -1;
    else {
      if (stored.facing === "north") dz = -1;
      else if (stored.facing === "south") dz = 1;
      else if (stored.facing === "east") dx = 1;
      else if (stored.facing === "west") dx = -1;
    }
    let tx = stored.pos.x + dx;
    let ty = stored.pos.y + dy;
    let tz = stored.pos.z + dz;

    // A healthy (poseState==="healthy") turtle's live observation is ground truth: the world may have
    // changed since the map was written (player edits, growth, stale scans). Real pose loss is already
    // quarantined by the navigator when a move/turn reply is lost on a disconnect, so we simply trust
    // and overwrite the map here instead of blaming the turtle for stale-map mismatches.
    if (hasBlock && detail?.name) {
      this.store.upsertSubmapBlock({
        serverId: stored.serverId,
        frameId: stored.frameId,
        x: tx,
        y: ty,
        z: tz,
        blockId: detail.name,
        state: detail.state ?? {},
      });
      if (stored.frameId === "global" && stored.poseState === "healthy") {
        this.broadcastUi("block", { x: tx, y: ty, z: tz, blockId: detail.name });
      }
    } else if (hasBlock === false && stored.frameId === "global" && stored.poseState === "healthy") {
      this.store.deleteBlock(stored.serverId, tx, ty, tz);
      this.broadcastUi("block_delete", { x: tx, y: ty, z: tz });
    }
  }

  /** Broadcasts lightweight live UI deltas to all connected /control WebSocket clients. */
  broadcastUi(kind: "device" | "block" | "block_delete" | "job" | "alert", data: unknown) {
    if (this.controls.size === 0) return;
    const payload = JSON.stringify({ type: "ui_delta", kind, data });
    for (const c of this.controls) {
      try { c.send(payload); } catch { /* ignore closed */ }
    }
  }

  /** Pushes an OTA self-update command to a connected agent. */
  pushOtaUpdate(deviceName: string, installerUrl: string): boolean {
    const dev = this.devices.get(deviceName);
    if (!dev) return false;
    dev.ws.send(JSON.stringify({ type: "ota_update", url: installerUrl }));
    return true;
  }

  /** Union of events subscribed by all control clients for a device. */
  union(device: string): string[] {
    const s = new Set<string>();
    for (const c of this.controls) for (const e of c.data.subs.get(device) ?? []) s.add(e);
    return [...s];
  }

  pushSubscriptions(device: string) {
    this.devices.get(device)?.ws.send(
      JSON.stringify({ type: "subscribe", events: this.union(device) }),
    );
  }

  /** Combined list of persisted + live-only (static token) devices. */
  list() {
    const byName = new Map<string, Record<string, unknown>>();
    for (const d of this.store.listDevices()) {
      const live = this.devices.get(d.name);
      const fuelPlan = d.kind === "turtle"
        ? computeFuelPlan({
            currentFuel: d.fuel,
            fuelLimit: d.fuelLimit,
            pos: d.pos,
            inventories: this.store.listInventories(d.serverId),
          })
        : null;
      byName.set(d.name, {
        name: d.name,
        serverId: d.serverId,
        frameId: d.frameId,
        kind: d.kind,
        computerId: d.computerId,
        label: d.label,
        version: d.version,
        agentVersion: live?.info.agentVersion ?? null,
        pos: d.pos,
        facing: d.facing,
        fuel: d.fuel,
        fuelLimit: d.fuelLimit,
        fuelPlan: fuelPlan ? {
          stepsToSource: fuelPlan.stepsToSource,
          refillThreshold: fuelPlan.refillThreshold,
          minTargetFuel: fuelPlan.minTargetFuel,
          idealTargetFuel: fuelPlan.idealTargetFuel,
          needsRefill: fuelPlan.needsRefill,
          nearestSource: fuelPlan.nearestSource?.inventory.label ?? null,
        } : null,
        topology: live?.topology ?? d.topology,
        online: Boolean(live),
        lastSeen: d.lastSeen,
      });
    }
    for (const [name, live] of this.devices.entries()) {
      if (!byName.has(name)) {
        byName.set(name, {
          name,
          serverId: "default",
          ...live.info,
          pos: null,
          facing: "north",
          fuel: null,
          fuelLimit: null,
          topology: live.topology,
          online: true,
          lastSeen: Date.now(),
        });
      }
    }
    return [...byName.values()];
  }
}
