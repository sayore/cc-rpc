import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { applyTransform, rotateFacing, type FrameTransform } from "./reconcile";

export interface PeripheralNode {
  name: string;
  side?: string;
  viaModem?: string;
  types: string[];
  methods?: string[];
}

export interface DeviceTopology {
  attached: PeripheralNode[];
  remote: PeripheralNode[];
}

export type PoseState = "healthy" | "unaligned" | "stranded";

export interface StoredDevice {
  name: string;
  serverId: string;
  frameId: string;
  poseState: PoseState;
  tokenHash: string;
  kind: "computer" | "turtle" | "pocket";
  computerId: number | null;
  label: string | null;
  version: string | null;
  pos: { x: number; y: number; z: number } | null;
  facing: "north" | "east" | "south" | "west";
  fuel: number | null;
  fuelLimit: number | null;
  topology: DeviceTopology;
  lastSeen: number | null;
  createdAt: number;
  revokedAt: number | null;
}

export interface PairingRecord {
  code: string;
  pollSecretHash: string;
  kind: "computer" | "turtle" | "pocket";
  computerId: number | null;
  label: string | null;
  version: string | null;
  status: "pending" | "approved" | "claimed" | "expired";
  deviceName: string | null;
  serverId: string;
  issuedToken: string | null;
  expiresAt: number;
  createdAt: number;
}

export interface KnownBlock {
  serverId: string;
  x: number;
  y: number;
  z: number;
  blockId: string;
  state: Record<string, unknown>;
  updatedAt: number;
}

export interface AuditEntry {
  id: number;
  ts: number;
  actor: string;
  device: string;
  method: string;
  ok: boolean;
  error: string | null;
  durationMs: number;
}

export interface InventorySlot {
  slot: number;
  name: string;
  count: number;
  nbt?: string;
}

export interface StoredInventory {
  serverId: string;
  ownerKey: string;
  ownerKind: "turtle" | "peripheral" | "block";
  label: string;
  deviceName: string | null;
  pos: { x: number; y: number; z: number } | null;
  size: number;
  slots: InventorySlot[];
  updatedAt: number;
}

export interface StorageNode {
  serverId: string;
  x: number;
  y: number;
  z: number;
  role: string;
  label: string | null;
  createdAt: number;
}

export interface Zone {
  id: string;
  serverId: string;
  name: string;
  mode: "no-modify" | "no-entry" | "plantation";
  min: { x: number; y: number; z: number };
  max: { x: number; y: number; z: number };
  createdAt: number;
}

export interface PlantationSpot {
  serverId: string;
  x: number;
  y: number;
  z: number;
  treeType: string | null;
  status: "empty" | "planted" | "ready";
  updatedAt: number;
}

export interface TrafficCell {
  serverId: string;
  x: number;
  y: number;
  z: number;
  hits: number;
  lastHit: number;
}

export interface LogisticsOrder {
  id: string;
  serverId: string;
  requester: string;
  itemId: string;
  count: number;
  status: "pending" | "gathering" | "crafting" | "delivering" | "done" | "failed";
  assignedMiner: string | null;
  assignedCrafter: string | null;
  message: string;
  createdAt: number;
  updatedAt: number;
}

export interface EnrollTicket {
  ticketHash: string;
  serverId: string;
  frameId: string;
  deviceNamePrefix: string;
  role: string;
  spawnPos: { x: number; y: number; z: number } | null;
  spawnFacing: "north" | "east" | "south" | "west";
  maxUses: number;
  uses: number;
  expiresAt: number;
  createdAt: number;
}

export interface FleetTask {
  id: string;
  serverId: string;
  type: "share-fuel" | "place-block" | "clear-block" | "deliver-item" | "dump-inventory" | "craft-item" | "smelt-batch" | "forestry" | "strip-mine" | "smelt" | "spawn-turtle" | "gather-item" | "designate-storage" | "sort-inventory";
  priority: number;
  requiredCap: "mine" | "fell" | "craft" | "fuel" | null;
  deps: string[];
  payload: Record<string, any>;
  status: "pending" | "running" | "done" | "failed" | "cancelled";
  assignedTo: string | null;
  attempts: number;
  maxAttempts: number;
  retryAfter: number;
  message: string;
  createdAt: number;
  updatedAt: number;
}

export class Store {
  private db: Database;

  constructor(dbPath = ":memory:") {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.init();
  }

  private init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        name TEXT PRIMARY KEY,
        server_id TEXT NOT NULL DEFAULT 'default',
        token_hash TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL DEFAULT 'computer',
        computer_id INTEGER,
        label TEXT,
        version TEXT,
        pos_x REAL,
        pos_y REAL,
        pos_z REAL,
        facing TEXT NOT NULL DEFAULT 'north',
        fuel INTEGER,
        fuel_limit INTEGER,
        topology_json TEXT NOT NULL DEFAULT '{"attached":[],"remote":[]}',
        last_seen INTEGER,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS pairings (
        code TEXT PRIMARY KEY,
        poll_secret_hash TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'computer',
        computer_id INTEGER,
        label TEXT,
        version TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        device_name TEXT,
        server_id TEXT NOT NULL DEFAULT 'default',
        issued_token TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS blocks (
        server_id TEXT NOT NULL DEFAULT 'default',
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        block_id TEXT NOT NULL,
        state_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, x, y, z)
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        actor TEXT NOT NULL,
        device TEXT NOT NULL,
        method TEXT NOT NULL,
        ok INTEGER NOT NULL,
        error TEXT,
        duration_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inventories (
        server_id TEXT NOT NULL DEFAULT 'default',
        owner_key TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        label TEXT NOT NULL,
        device_name TEXT,
        x INTEGER,
        y INTEGER,
        z INTEGER,
        size INTEGER NOT NULL DEFAULT 0,
        slots_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, owner_key)
      );

      CREATE TABLE IF NOT EXISTS zones (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL DEFAULT 'default',
        name TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'no-modify',
        min_x INTEGER NOT NULL,
        min_y INTEGER NOT NULL,
        min_z INTEGER NOT NULL,
        max_x INTEGER NOT NULL,
        max_y INTEGER NOT NULL,
        max_z INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plantation_spots (
        server_id TEXT NOT NULL DEFAULT 'default',
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        tree_type TEXT,
        status TEXT NOT NULL DEFAULT 'empty',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, x, y, z)
      );

      CREATE TABLE IF NOT EXISTS traffic_heatmap (
        server_id TEXT NOT NULL DEFAULT 'default',
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        hits INTEGER NOT NULL DEFAULT 1,
        last_hit INTEGER NOT NULL,
        PRIMARY KEY (server_id, x, y, z)
      );

      CREATE TABLE IF NOT EXISTS submap_blocks (
        server_id TEXT NOT NULL DEFAULT 'default',
        frame_id TEXT NOT NULL,
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        block_id TEXT NOT NULL,
        state_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, frame_id, x, y, z)
      );

      CREATE TABLE IF NOT EXISTS logistics_orders (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL DEFAULT 'default',
        requester TEXT NOT NULL,
        item_id TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        assigned_miner TEXT,
        assigned_crafter TEXT,
        message TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS enroll_tickets (
        ticket_hash TEXT PRIMARY KEY,
        server_id TEXT NOT NULL DEFAULT 'default',
        frame_id TEXT NOT NULL DEFAULT 'global',
        device_name_prefix TEXT NOT NULL DEFAULT 'turtle',
        role TEXT NOT NULL DEFAULT 'worker',
        spawn_x INTEGER,
        spawn_y INTEGER,
        spawn_z INTEGER,
        spawn_facing TEXT NOT NULL DEFAULT 'north',
        max_uses INTEGER NOT NULL DEFAULT 1,
        uses INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS storage_nodes (
        server_id TEXT NOT NULL DEFAULT 'default',
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        role TEXT NOT NULL,
        label TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, x, y, z)
      );

      CREATE TABLE IF NOT EXISTS fleet_tasks (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL DEFAULT 'default',
        type TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 50,
        required_cap TEXT,
        deps_json TEXT NOT NULL DEFAULT '[]',
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        assigned_to TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        retry_after INTEGER NOT NULL DEFAULT 0,
        message TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    // Non-destructive migration for existing databases
    try {
      this.db.exec("ALTER TABLE devices ADD COLUMN frame_id TEXT NOT NULL DEFAULT 'global';");
    } catch { /* column already exists */ }
    try {
      this.db.exec("ALTER TABLE devices ADD COLUMN pose_state TEXT NOT NULL DEFAULT 'healthy';");
    } catch { /* column already exists */ }
  }

  private mapDevice(r: any): StoredDevice {
    return {
      name: r.name,
      serverId: r.server_id,
      frameId: r.frame_id || "global",
      poseState: (r.pose_state as PoseState) || "healthy",
      tokenHash: r.token_hash,
      kind: r.kind,
      computerId: r.computer_id,
      label: r.label,
      version: r.version,
      pos: r.pos_x != null && r.pos_y != null && r.pos_z != null
        ? { x: r.pos_x, y: r.pos_y, z: r.pos_z }
        : null,
      facing: r.facing || "north",
      fuel: r.fuel,
      fuelLimit: r.fuel_limit,
      topology: JSON.parse(r.topology_json || '{"attached":[],"remote":[]}'),
      lastSeen: r.last_seen,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
    };
  }

  upsertDevice(d: {
    name: string;
    tokenHash: string;
    serverId?: string;
    kind?: "computer" | "turtle" | "pocket";
    computerId?: number | null;
    label?: string | null;
    version?: string | null;
  }): StoredDevice {
    const now = Date.now();
    this.db.query(`
      INSERT INTO devices (name, server_id, token_hash, kind, computer_id, label, version, created_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(name) DO UPDATE SET
        server_id = excluded.server_id,
        token_hash = excluded.token_hash,
        kind = excluded.kind,
        computer_id = COALESCE(excluded.computer_id, devices.computer_id),
        label = COALESCE(excluded.label, devices.label),
        version = COALESCE(excluded.version, devices.version),
        revoked_at = NULL
    `).run(
      d.name,
      d.serverId ?? "default",
      d.tokenHash,
      d.kind ?? "computer",
      d.computerId ?? null,
      d.label ?? null,
      d.version ?? null,
      now,
    );
    return this.getDevice(d.name)!;
  }

  getDevice(name: string): StoredDevice | null {
    const r = this.db.query("SELECT * FROM devices WHERE name = ?").get(name);
    return r ? this.mapDevice(r) : null;
  }

  findDeviceByTokenHash(tokenHash: string): StoredDevice | null {
    const r = this.db.query(
      "SELECT * FROM devices WHERE token_hash = ? AND revoked_at IS NULL",
    ).get(tokenHash);
    return r ? this.mapDevice(r) : null;
  }

  listDevices(): StoredDevice[] {
    return this.db.query("SELECT * FROM devices WHERE revoked_at IS NULL ORDER BY name").all()
      .map((r) => this.mapDevice(r));
  }

  updateDeviceTelemetry(name: string, patch: {
    kind?: "computer" | "turtle" | "pocket";
    computerId?: number | null;
    label?: string | null;
    version?: string | null;
    pos?: { x: number; y: number; z: number } | null;
    facing?: "north" | "east" | "south" | "west";
    fuel?: number | null;
    fuelLimit?: number | null;
    topology?: DeviceTopology;
    serverId?: string;
    frameId?: string;
    poseState?: PoseState;
    lastSeen?: number;
  }) {
    const cur = this.getDevice(name);
    if (!cur) return;
    const pos = patch.pos !== undefined ? patch.pos : cur.pos;
    this.db.query(`
      UPDATE devices SET
        server_id = ?, frame_id = ?, pose_state = ?, kind = ?, computer_id = ?, label = ?, version = ?,
        pos_x = ?, pos_y = ?, pos_z = ?, facing = ?,
        fuel = ?, fuel_limit = ?, topology_json = ?, last_seen = ?
      WHERE name = ?
    `).run(
      patch.serverId ?? cur.serverId,
      patch.frameId ?? cur.frameId,
      patch.poseState ?? cur.poseState,
      patch.kind ?? cur.kind,
      patch.computerId !== undefined ? patch.computerId : cur.computerId,
      patch.label !== undefined ? patch.label : cur.label,
      patch.version !== undefined ? patch.version : cur.version,
      pos ? pos.x : null,
      pos ? pos.y : null,
      pos ? pos.z : null,
      patch.facing ?? cur.facing,
      patch.fuel !== undefined ? patch.fuel : cur.fuel,
      patch.fuelLimit !== undefined ? patch.fuelLimit : cur.fuelLimit,
      JSON.stringify(patch.topology ?? cur.topology),
      patch.lastSeen ?? Date.now(),
      name,
    );
  }

  findDeviceByComputerId(serverId: string, computerId: number): StoredDevice | null {
    const r = this.db.query(
      "SELECT * FROM devices WHERE server_id = ? AND computer_id = ? AND revoked_at IS NULL LIMIT 1",
    ).get(serverId, computerId);
    return r ? this.mapDevice(r) : null;
  }

  revokeDevice(name: string): boolean {
    const res = this.db.query(
      "UPDATE devices SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL",
    ).run(Date.now(), name);
    return res.changes > 0;
  }

  // --- Pairings ---
  createPairing(p: Omit<PairingRecord, "status" | "deviceName" | "issuedToken">) {
    this.db.query(`
      INSERT INTO pairings (code, poll_secret_hash, kind, computer_id, label, version, status, server_id, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `).run(
      p.code, p.pollSecretHash, p.kind, p.computerId, p.label, p.version,
      p.serverId, p.expiresAt, p.createdAt,
    );
  }

  getPairing(code: string): PairingRecord | null {
    const r: any = this.db.query("SELECT * FROM pairings WHERE code = ?").get(code);
    if (!r) return null;
    return {
      code: r.code,
      pollSecretHash: r.poll_secret_hash,
      kind: r.kind,
      computerId: r.computer_id,
      label: r.label,
      version: r.version,
      status: r.status,
      deviceName: r.device_name,
      serverId: r.server_id,
      issuedToken: r.issued_token,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
    };
  }

  listPendingPairings(): Omit<PairingRecord, "pollSecretHash" | "issuedToken">[] {
    const now = Date.now();
    this.db.query("UPDATE pairings SET status = 'expired', issued_token = NULL WHERE status IN ('pending','approved') AND expires_at < ?").run(now);
    return this.db.query("SELECT * FROM pairings WHERE status = 'pending' AND expires_at >= ? ORDER BY created_at DESC").all(now)
      .map((r: any) => ({
        code: r.code,
        kind: r.kind,
        computerId: r.computer_id,
        label: r.label,
        version: r.version,
        status: r.status,
        deviceName: r.device_name,
        serverId: r.server_id,
        expiresAt: r.expires_at,
        createdAt: r.created_at,
      }));
  }

  approvePairing(code: string, deviceName: string, serverId: string, issuedToken: string): boolean {
    const res = this.db.query(`
      UPDATE pairings SET status = 'approved', device_name = ?, server_id = ?, issued_token = ?
      WHERE code = ? AND status = 'pending' AND expires_at >= ?
    `).run(deviceName, serverId, issuedToken, code, Date.now());
    return res.changes > 0;
  }

  claimPairing(code: string): { token: string; deviceName: string } | null {
    const p = this.getPairing(code);
    if (!p || p.status !== "approved" || !p.issuedToken || !p.deviceName || p.expiresAt < Date.now()) {
      return null;
    }
    const res = this.db.query(`
      UPDATE pairings SET status = 'claimed', issued_token = NULL
      WHERE code = ? AND status = 'approved'
    `).run(code);
    if (res.changes === 0) return null;
    return { token: p.issuedToken, deviceName: p.deviceName };
  }

  // --- Known Blocks (3D World) ---
  upsertBlock(b: Omit<KnownBlock, "updatedAt">) {
    this.db.query(`
      INSERT INTO blocks (server_id, x, y, z, block_id, state_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(server_id, x, y, z) DO UPDATE SET
        block_id = excluded.block_id,
        state_json = excluded.state_json,
        updated_at = excluded.updated_at
    `).run(b.serverId, Math.round(b.x), Math.round(b.y), Math.round(b.z), b.blockId, JSON.stringify(b.state ?? {}), Date.now());
  }

  deleteBlock(serverId: string, x: number, y: number, z: number) {
    this.db.query("DELETE FROM blocks WHERE server_id = ? AND x = ? AND y = ? AND z = ?")
      .run(serverId, Math.round(x), Math.round(y), Math.round(z));
  }

  getBlock(serverId: string, x: number, y: number, z: number): KnownBlock | null {
    const r = this.db.query(
      "SELECT * FROM blocks WHERE server_id = ? AND x = ? AND y = ? AND z = ?",
    ).get(serverId, Math.round(x), Math.round(y), Math.round(z)) as any;
    if (!r) return null;
    return {
      serverId: r.server_id,
      x: r.x,
      y: r.y,
      z: r.z,
      blockId: r.block_id,
      state: JSON.parse(r.state_json || "{}"),
      updatedAt: r.updated_at,
    };
  }

  listBlocks(serverId?: string): KnownBlock[] {
    const rows = serverId && serverId !== "*"
      ? this.db.query("SELECT * FROM blocks WHERE server_id = ?").all(serverId)
      : this.db.query("SELECT * FROM blocks").all();
    return rows.map((r: any) => ({
      serverId: r.server_id,
      x: r.x,
      y: r.y,
      z: r.z,
      blockId: r.block_id,
      state: JSON.parse(r.state_json || "{}"),
      updatedAt: r.updated_at,
    }));
  }

  listServers(): string[] {
    const rows = this.db.query(`
      SELECT DISTINCT server_id FROM devices WHERE revoked_at IS NULL
      UNION
      SELECT DISTINCT server_id FROM blocks
      UNION
      SELECT DISTINCT server_id FROM zones
    `).all() as { server_id: string }[];
    return rows.map((r) => r.server_id).filter(Boolean).sort();
  }

  // --- Audit Log ---
  addAudit(entry: Omit<AuditEntry, "id" | "ts">) {
    this.db.query(`
      INSERT INTO audit_log (ts, actor, device, method, ok, error, duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(Date.now(), entry.actor, entry.device, entry.method, entry.ok ? 1 : 0, entry.error, entry.durationMs);
  }

  listAudit(limit = 100): AuditEntry[] {
    return this.db.query("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(limit)
      .map((r: any) => ({
        id: r.id,
        ts: r.ts,
        actor: r.actor,
        device: r.device,
        method: r.method,
        ok: r.ok === 1,
        error: r.error,
        durationMs: r.duration_ms,
      }));
  }

  // --- Inventories (Turtles, Chests, Peripherals) ---
  upsertInventory(inv: Omit<StoredInventory, "updatedAt">) {
    this.db.query(`
      INSERT INTO inventories (server_id, owner_key, owner_kind, label, device_name, x, y, z, size, slots_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(server_id, owner_key) DO UPDATE SET
        owner_kind = excluded.owner_kind,
        label = excluded.label,
        device_name = excluded.device_name,
        x = COALESCE(excluded.x, inventories.x),
        y = COALESCE(excluded.y, inventories.y),
        z = COALESCE(excluded.z, inventories.z),
        size = excluded.size,
        slots_json = excluded.slots_json,
        updated_at = excluded.updated_at
    `).run(
      inv.serverId,
      inv.ownerKey,
      inv.ownerKind,
      inv.label,
      inv.deviceName,
      inv.pos ? Math.round(inv.pos.x) : null,
      inv.pos ? Math.round(inv.pos.y) : null,
      inv.pos ? Math.round(inv.pos.z) : null,
      inv.size,
      JSON.stringify(inv.slots),
      Date.now(),
    );
  }

  listInventories(serverId?: string, query?: string): StoredInventory[] {
    const rows = (serverId && serverId !== "*"
      ? this.db.query("SELECT * FROM inventories WHERE server_id = ? ORDER BY updated_at DESC").all(serverId)
      : this.db.query("SELECT * FROM inventories ORDER BY updated_at DESC").all()) as any[];
    const mapped: StoredInventory[] = rows.map((r) => ({
      serverId: r.server_id,
      ownerKey: r.owner_key,
      ownerKind: r.owner_kind,
      label: r.label,
      deviceName: r.device_name,
      pos: r.x != null && r.y != null && r.z != null ? { x: r.x, y: r.y, z: r.z } : null,
      size: r.size,
      slots: JSON.parse(r.slots_json || "[]"),
      updatedAt: r.updated_at,
    }));
    if (!query || !query.trim()) return mapped;
    const q = query.trim().toLowerCase();
    return mapped.filter(
      (inv) =>
        inv.label.toLowerCase().includes(q) ||
        inv.slots.some((s) => s.name.toLowerCase().includes(q)),
    );
  }

  // --- Designated Storage Nodes (role-labelled chests) ---
  upsertStorageNode(n: { serverId: string; x: number; y: number; z: number; role: string; label?: string | null }) {
    this.db.query(`
      INSERT INTO storage_nodes (server_id, x, y, z, role, label, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(server_id, x, y, z) DO UPDATE SET role = excluded.role, label = excluded.label
    `).run(n.serverId, Math.round(n.x), Math.round(n.y), Math.round(n.z), n.role, n.label ?? null, Date.now());
  }

  listStorageNodes(serverId?: string): StorageNode[] {
    const rows = (serverId && serverId !== "*"
      ? this.db.query("SELECT * FROM storage_nodes WHERE server_id = ? ORDER BY created_at DESC").all(serverId)
      : this.db.query("SELECT * FROM storage_nodes ORDER BY created_at DESC").all()) as any[];
    return rows.map((r) => ({
      serverId: r.server_id,
      x: r.x,
      y: r.y,
      z: r.z,
      role: r.role,
      label: r.label,
      createdAt: r.created_at,
    }));
  }

  deleteStorageNode(serverId: string, x: number, y: number, z: number) {
    this.db.query("DELETE FROM storage_nodes WHERE server_id = ? AND x = ? AND y = ? AND z = ?")
      .run(serverId, Math.round(x), Math.round(y), Math.round(z));
  }

  // --- Protected & Plantation Zones ---
  upsertZone(z: Omit<Zone, "createdAt">): Zone {
    const min = {
      x: Math.min(Math.round(z.min.x), Math.round(z.max.x)),
      y: Math.min(Math.round(z.min.y), Math.round(z.max.y)),
      z: Math.min(Math.round(z.min.z), Math.round(z.max.z)),
    };
    const max = {
      x: Math.max(Math.round(z.min.x), Math.round(z.max.x)),
      y: Math.max(Math.round(z.min.y), Math.round(z.max.y)),
      z: Math.max(Math.round(z.min.z), Math.round(z.max.z)),
    };
    const now = Date.now();
    this.db.query(`
      INSERT INTO zones (id, server_id, name, mode, min_x, min_y, min_z, max_x, max_y, max_z, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, mode = excluded.mode,
        min_x = excluded.min_x, min_y = excluded.min_y, min_z = excluded.min_z,
        max_x = excluded.max_x, max_y = excluded.max_y, max_z = excluded.max_z
    `).run(z.id, z.serverId, z.name, z.mode, min.x, min.y, min.z, max.x, max.y, max.z, now);
    return { id: z.id, serverId: z.serverId, name: z.name, mode: z.mode, min, max, createdAt: now };
  }

  listZones(serverId?: string): Zone[] {
    const rows = (serverId && serverId !== "*"
      ? this.db.query("SELECT * FROM zones WHERE server_id = ? ORDER BY created_at DESC").all(serverId)
      : this.db.query("SELECT * FROM zones ORDER BY created_at DESC").all()) as any[];
    return rows.map((r) => ({
      id: r.id,
      serverId: r.server_id,
      name: r.name,
      mode: r.mode,
      min: { x: r.min_x, y: r.min_y, z: r.min_z },
      max: { x: r.max_x, y: r.max_y, z: r.max_z },
      createdAt: r.created_at,
    }));
  }

  deleteZone(id: string): boolean {
    return this.db.query("DELETE FROM zones WHERE id = ?").run(id).changes > 0;
  }

  isPositionInZone(serverId: string, pos: { x: number; y: number; z: number }, modes: Zone["mode"][]): Zone | null {
    const px = Math.round(pos.x), py = Math.round(pos.y), pz = Math.round(pos.z);
    for (const z of this.listZones(serverId)) {
      if (!modes.includes(z.mode)) continue;
      if (px >= z.min.x && px <= z.max.x && py >= z.min.y && py <= z.max.y && pz >= z.min.z && pz <= z.max.z) {
        return z;
      }
    }
    return null;
  }

  // --- Plantation Spots ---
  upsertPlantationSpot(s: Omit<PlantationSpot, "updatedAt">) {
    this.db.query(`
      INSERT INTO plantation_spots (server_id, x, y, z, tree_type, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(server_id, x, y, z) DO UPDATE SET
        tree_type = COALESCE(excluded.tree_type, plantation_spots.tree_type),
        status = excluded.status,
        updated_at = excluded.updated_at
    `).run(s.serverId, Math.round(s.x), Math.round(s.y), Math.round(s.z), s.treeType, s.status, Date.now());
  }

  deletePlantationSpot(serverId: string, x: number, y: number, z: number): boolean {
    return this.db.query(
      "DELETE FROM plantation_spots WHERE server_id = ? AND x = ? AND y = ? AND z = ?",
    ).run(serverId, Math.round(x), Math.round(y), Math.round(z)).changes > 0;
  }

  listPlantationSpots(serverId?: string): PlantationSpot[] {
    const rows = (serverId && serverId !== "*"
      ? this.db.query("SELECT * FROM plantation_spots WHERE server_id = ? ORDER BY x, z").all(serverId)
      : this.db.query("SELECT * FROM plantation_spots ORDER BY x, z").all()) as any[];
    return rows.map((r) => ({
      serverId: r.server_id,
      x: r.x,
      y: r.y,
      z: r.z,
      treeType: r.tree_type,
      status: r.status,
      updatedAt: r.updated_at,
    }));
  }

  // --- Turtle Traffic Heatmap ---
  recordTraffic(serverId: string, pos: { x: number; y: number; z: number }) {
    this.db.query(`
      INSERT INTO traffic_heatmap (server_id, x, y, z, hits, last_hit)
      VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(server_id, x, y, z) DO UPDATE SET
        hits = traffic_heatmap.hits + 1,
        last_hit = excluded.last_hit
    `).run(serverId, Math.round(pos.x), Math.round(pos.y), Math.round(pos.z), Date.now());
  }

  listTopTraffic(serverId = "default", limit = 50): TrafficCell[] {
    return (this.db.query("SELECT * FROM traffic_heatmap WHERE server_id = ? ORDER BY hits DESC LIMIT ?").all(serverId, limit) as any[]).map((r) => ({
      serverId: r.server_id,
      x: r.x,
      y: r.y,
      z: r.z,
      hits: r.hits,
      lastHit: r.last_hit,
    }));
  }

  // --- Submap Frames & Atomic Reconciliation Merge ---
  upsertSubmapBlock(b: { serverId: string; frameId: string; x: number; y: number; z: number; blockId: string; state?: Record<string, unknown> }) {
    if (b.frameId === "global") {
      return this.upsertBlock({ serverId: b.serverId, x: b.x, y: b.y, z: b.z, blockId: b.blockId, state: b.state ?? {} });
    }
    this.db.query(`
      INSERT INTO submap_blocks (server_id, frame_id, x, y, z, block_id, state_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(server_id, frame_id, x, y, z) DO UPDATE SET
        block_id = excluded.block_id,
        state_json = excluded.state_json,
        updated_at = excluded.updated_at
    `).run(b.serverId, b.frameId, Math.round(b.x), Math.round(b.y), Math.round(b.z), b.blockId, JSON.stringify(b.state ?? {}), Date.now());
  }

  /** Drops an entire temporary local frame (after a trusted GPS/landmark fix). */
  deleteFrame(serverId: string, frameId: string) {
    if (frameId === "global") return;
    this.db.query("DELETE FROM submap_blocks WHERE server_id = ? AND frame_id = ?").run(serverId, frameId);
  }

  /** Removes a stale local-frame cell (e.g. a block the recovery just mined out). */
  deleteSubmapBlock(serverId: string, frameId: string, x: number, y: number, z: number) {
    if (frameId === "global") return this.deleteBlock(serverId, x, y, z);
    this.db.query("DELETE FROM submap_blocks WHERE server_id = ? AND frame_id = ? AND x = ? AND y = ? AND z = ?")
      .run(serverId, frameId, Math.round(x), Math.round(y), Math.round(z));
  }

  listSubmapBlocks(serverId: string, frameId: string): KnownBlock[] {
    if (frameId === "global") return this.listBlocks(serverId);
    return (this.db.query("SELECT * FROM submap_blocks WHERE server_id = ? AND frame_id = ?").all(serverId, frameId) as any[]).map((r) => ({
      serverId: r.server_id,
      x: r.x,
      y: r.y,
      z: r.z,
      blockId: r.block_id,
      state: JSON.parse(r.state_json || "{}"),
      updatedAt: r.updated_at,
    }));
  }

  listFrames(serverId?: string): { serverId: string; frameId: string; blocks: number; devices: string[] }[] {
    const out = new Map<string, { serverId: string; frameId: string; blocks: number; devices: string[] }>();
    const getOrInit = (sid: string, fid: string) => {
      const k = `${sid}\0${fid}`;
      let v = out.get(k);
      if (!v) { v = { serverId: sid, frameId: fid, blocks: 0, devices: [] }; out.set(k, v); }
      return v;
    };

    for (const d of this.listDevices()) {
      if (serverId && serverId !== "*" && d.serverId !== serverId) continue;
      getOrInit(d.serverId, d.frameId).devices.push(d.name);
    }

    const gRows = (serverId && serverId !== "*"
      ? this.db.query("SELECT server_id, COUNT(*) as c FROM blocks WHERE server_id = ? GROUP BY server_id").all(serverId)
      : this.db.query("SELECT server_id, COUNT(*) as c FROM blocks GROUP BY server_id").all()) as any[];
    for (const r of gRows) getOrInit(r.server_id, "global").blocks = r.c;

    const sRows = (serverId && serverId !== "*"
      ? this.db.query("SELECT server_id, frame_id, COUNT(*) as c FROM submap_blocks WHERE server_id = ? GROUP BY server_id, frame_id").all(serverId)
      : this.db.query("SELECT server_id, frame_id, COUNT(*) as c FROM submap_blocks GROUP BY server_id, frame_id").all()) as any[];
    for (const r of sRows) getOrInit(r.server_id, r.frame_id).blocks = r.c;

    return [...out.values()];
  }

  /** Atomically transforms and merges all blocks & devices from sourceFrame into targetFrame. */
  mergeFrame(serverId: string, sourceFrame: string, targetFrame: string, tf: FrameTransform): { mergedBlocks: number; updatedDevices: number } {
    if (sourceFrame === targetFrame) return { mergedBlocks: 0, updatedDevices: 0 };
    const srcBlocks = this.listSubmapBlocks(serverId, sourceFrame);
    for (const b of srcBlocks) {
      const tp = applyTransform(b, tf);
      this.upsertSubmapBlock({ serverId, frameId: targetFrame, x: tp.x, y: tp.y, z: tp.z, blockId: b.blockId, state: b.state });
    }
    if (sourceFrame !== "global") {
      this.db.query("DELETE FROM submap_blocks WHERE server_id = ? AND frame_id = ?").run(serverId, sourceFrame);
    }

    let updatedDevices = 0;
    for (const d of this.listDevices()) {
      if (d.serverId !== serverId || d.frameId !== sourceFrame) continue;
      const newPos = d.pos ? applyTransform(d.pos, tf) : null;
      const newFacing = rotateFacing(d.facing, tf.rotY);
      this.updateDeviceTelemetry(d.name, {
        frameId: targetFrame,
        poseState: targetFrame === "global" ? "healthy" : d.poseState,
        pos: newPos,
        facing: newFacing,
      });
      updatedDevices++;
    }
    return { mergedBlocks: srcBlocks.length, updatedDevices };
  }

  // --- Logistics Orders ---
  createOrder(o: {
    id: string;
    serverId: string;
    requester: string;
    itemId: string;
    count: number;
    assignedMiner?: string | null;
    assignedCrafter?: string | null;
    message?: string;
  }): LogisticsOrder {
    const now = Date.now();
    this.db.query(`
      INSERT INTO logistics_orders (id, server_id, requester, item_id, count, status, assigned_miner, assigned_crafter, message, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
    `).run(
      o.id, o.serverId, o.requester, o.itemId, o.count,
      o.assignedMiner ?? null, o.assignedCrafter ?? null, o.message ?? "Queued", now, now,
    );
    return this.getOrder(o.id)!;
  }

  updateOrder(id: string, patch: Partial<Pick<LogisticsOrder, "status" | "assignedMiner" | "assignedCrafter" | "message">>) {
    const cur = this.getOrder(id);
    if (!cur) return;
    this.db.query(`
      UPDATE logistics_orders SET status = ?, assigned_miner = ?, assigned_crafter = ?, message = ?, updated_at = ?
      WHERE id = ?
    `).run(
      patch.status ?? cur.status,
      patch.assignedMiner !== undefined ? patch.assignedMiner : cur.assignedMiner,
      patch.assignedCrafter !== undefined ? patch.assignedCrafter : cur.assignedCrafter,
      patch.message ?? cur.message,
      Date.now(),
      id,
    );
  }

  getOrder(id: string): LogisticsOrder | null {
    const r: any = this.db.query("SELECT * FROM logistics_orders WHERE id = ?").get(id);
    if (!r) return null;
    return {
      id: r.id,
      serverId: r.server_id,
      requester: r.requester,
      itemId: r.item_id,
      count: r.count,
      status: r.status,
      assignedMiner: r.assigned_miner,
      assignedCrafter: r.assigned_crafter,
      message: r.message,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listOrders(serverId?: string): LogisticsOrder[] {
    const rows = (serverId && serverId !== "*"
      ? this.db.query("SELECT * FROM logistics_orders WHERE server_id = ? ORDER BY created_at DESC LIMIT 50").all(serverId)
      : this.db.query("SELECT * FROM logistics_orders ORDER BY created_at DESC LIMIT 50").all()) as any[];
    return rows.map((r) => ({
      id: r.id,
      serverId: r.server_id,
      requester: r.requester,
      itemId: r.item_id,
      count: r.count,
      status: r.status,
      assignedMiner: r.assigned_miner,
      assignedCrafter: r.assigned_crafter,
      message: r.message,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  // --- Zero-Touch Fleet Auto-Enrollment Tickets (for newborn turtles) ---
  createEnrollTicket(t: Omit<EnrollTicket, "uses" | "createdAt">) {
    this.db.query(`
      INSERT INTO enroll_tickets (
        ticket_hash, server_id, frame_id, device_name_prefix, role,
        spawn_x, spawn_y, spawn_z, spawn_facing, max_uses, uses, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(
      t.ticketHash, t.serverId, t.frameId, t.deviceNamePrefix, t.role,
      t.spawnPos ? Math.round(t.spawnPos.x) : null,
      t.spawnPos ? Math.round(t.spawnPos.y) : null,
      t.spawnPos ? Math.round(t.spawnPos.z) : null,
      t.spawnFacing, t.maxUses, t.expiresAt, Date.now(),
    );
  }

  consumeEnrollTicket(ticketHash: string): EnrollTicket | null {
    const r: any = this.db.query("SELECT * FROM enroll_tickets WHERE ticket_hash = ?").get(ticketHash);
    if (!r) return null;
    if (r.expires_at < Date.now() || r.uses >= r.max_uses) return null;
    const res = this.db.query(
      "UPDATE enroll_tickets SET uses = uses + 1 WHERE ticket_hash = ? AND uses < max_uses",
    ).run(ticketHash);
    if (res.changes === 0) return null;
    return {
      ticketHash: r.ticket_hash,
      serverId: r.server_id,
      frameId: r.frame_id,
      deviceNamePrefix: r.device_name_prefix,
      role: r.role,
      spawnPos: r.spawn_x != null && r.spawn_y != null && r.spawn_z != null
        ? { x: r.spawn_x, y: r.spawn_y, z: r.spawn_z }
        : null,
      spawnFacing: r.spawn_facing || "north",
      maxUses: r.max_uses,
      uses: r.uses + 1,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
    };
  }

  // --- Persistent KV State (Autopilot, Smelting Queue, Checkpoints) ---
  setState(key: string, value: unknown) {
    this.db.query(`
      INSERT INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(key, JSON.stringify(value), Date.now());
  }

  getState<T = unknown>(key: string): T | null {
    const r: any = this.db.query("SELECT value_json FROM kv_state WHERE key = ?").get(key);
    if (!r) return null;
    try { return JSON.parse(r.value_json) as T; } catch { return null; }
  }

  // --- Parallel Work-Stealing Fleet Task Queue ---
  enqueueTask(t: {
    id: string;
    serverId: string;
    type: FleetTask["type"];
    priority?: number;
    requiredCap?: FleetTask["requiredCap"];
    deps?: string[];
    payload?: Record<string, any>;
    maxAttempts?: number;
    message?: string;
  }): FleetTask {
    const now = Date.now();
    this.db.query(`
      INSERT INTO fleet_tasks (
        id, server_id, type, priority, required_cap, deps_json, payload_json,
        status, assigned_to, attempts, max_attempts, retry_after, message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, ?, 0, ?, ?, ?)
    `).run(
      t.id, t.serverId, t.type, t.priority ?? 50, t.requiredCap ?? null,
      JSON.stringify(t.deps ?? []), JSON.stringify(t.payload ?? {}),
      t.maxAttempts ?? 3, t.message ?? "Queued", now, now,
    );
    return this.getTask(t.id)!;
  }

  getTask(id: string): FleetTask | null {
    const r: any = this.db.query("SELECT * FROM fleet_tasks WHERE id = ?").get(id);
    if (!r) return null;
    return {
      id: r.id,
      serverId: r.server_id,
      type: r.type,
      priority: r.priority,
      requiredCap: r.required_cap,
      deps: JSON.parse(r.deps_json || "[]"),
      payload: JSON.parse(r.payload_json || "{}"),
      status: r.status,
      assignedTo: r.assigned_to,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      retryAfter: r.retry_after,
      message: r.message,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listTasks(serverId?: string): FleetTask[] {
    const rows = (serverId && serverId !== "*"
      ? this.db.query("SELECT * FROM fleet_tasks WHERE server_id = ? ORDER BY priority ASC, created_at DESC LIMIT 80").all(serverId)
      : this.db.query("SELECT * FROM fleet_tasks ORDER BY priority ASC, created_at DESC LIMIT 80").all()) as any[];
    return rows.map((r) => ({
      id: r.id,
      serverId: r.server_id,
      type: r.type,
      priority: r.priority,
      requiredCap: r.required_cap,
      deps: JSON.parse(r.deps_json || "[]"),
      payload: JSON.parse(r.payload_json || "{}"),
      status: r.status,
      assignedTo: r.assigned_to,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      retryAfter: r.retry_after,
      message: r.message,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  updateTask(id: string, patch: Partial<Pick<FleetTask, "status" | "assignedTo" | "attempts" | "retryAfter" | "message">>) {
    const cur = this.getTask(id);
    if (!cur) return;
    this.db.query(`
      UPDATE fleet_tasks SET status = ?, assigned_to = ?, attempts = ?, retry_after = ?, message = ?, updated_at = ?
      WHERE id = ?
    `).run(
      patch.status ?? cur.status,
      patch.assignedTo !== undefined ? patch.assignedTo : cur.assignedTo,
      patch.attempts ?? cur.attempts,
      patch.retryAfter ?? cur.retryAfter,
      patch.message ?? cur.message,
      Date.now(),
      id,
    );
  }

  close() {
    this.db.close();
  }
}
