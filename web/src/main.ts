import { WorldScene3D, type UiBlock, type UiDevice, type UiPlantationSpot, type UiZone } from "./scene3d";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

interface UiInventory {
  ownerKey: string;
  ownerKind: "turtle" | "peripheral" | "block";
  label: string;
  deviceName: string | null;
  pos: { x: number; y: number; z: number } | null;
  size: number;
  slots: { slot: number; name: string; count: number }[];
  updatedAt: number;
}

let devices: UiDevice[] = [];
let blocks: UiBlock[] = [];
let inventories: UiInventory[] = [];
let zones: UiZone[] = [];
let spots: UiPlantationSpot[] = [];
let selectedName: string | null = null;
let scene3d: WorldScene3D;
let authenticated = false;

async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await fetch(path, { ...init, headers, credentials: "same-origin" });
  if (res.status === 401) {
    authenticated = false;
    $("login-modal").classList.remove("hidden");
    throw new Error("unauthorized");
  }
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(txt || `HTTP ${res.status}`);
  }
  return res.json();
}

function renderHoverBubble(dev: UiDevice | null, pos: { x: number; y: number } | null) {
  const el = $("hover-bubble");
  if (!dev || !pos) {
    el.classList.add("hidden");
    return;
  }
  const attached = dev.topology?.attached ?? [];
  const remote = dev.topology?.remote ?? [];
  const coord = dev.pos ? `${dev.pos.x}, ${dev.pos.y}, ${dev.pos.z}` : "unplaced";
  const fp = dev.fuelPlan;
  const fuelStr = dev.kind === "turtle" && dev.fuel != null
    ? ` · Fuel: ${dev.fuel}${fp?.refillThreshold != null ? ` (min ${fp.refillThreshold}${fp.needsRefill ? " ⚠ REFILL" : ""})` : ""}`
    : "";

  el.innerHTML = `
    <div class="bubble-title">
      <span>${dev.name} <span class="muted small">(${dev.kind})</span></span>
      <span class="pill ${dev.online ? "online" : ""}">${dev.online ? "online" : "offline"}</span>
    </div>
    <div class="muted small">Pos: ${coord} · Facing: ${dev.facing}${fuelStr}</div>
    <div class="bubble-sec">
      <h5>Direct Peripherals (${attached.length})</h5>
      <div class="chip-list">
        ${attached.length ? attached.map((p) => `<span class="chip">${p.side ?? p.name}: ${p.types.join("/")}</span>`).join("") : '<span class="muted small">none</span>'}
      </div>
    </div>
    <div class="bubble-sec">
      <h5>Wired Network (${remote.length})</h5>
      <div class="chip-list">
        ${remote.length ? remote.map((p) => `<span class="chip remote">${p.name}</span>`).join("") : '<span class="muted small">no wired modem network</span>'}
      </div>
    </div>
  `;
  el.style.left = `${pos.x}px`;
  el.style.top = `${pos.y}px`;
  el.classList.remove("hidden");
}

function renderDeviceList() {
  const list = $("device-list");
  list.innerHTML = devices.length
    ? devices.map((d) => `
      <div class="dev-item ${d.name === selectedName ? "selected" : ""}" data-dev="${d.name}">
        <div>
          <strong>${d.name}</strong>
          <div class="muted small">${d.kind} · ${(d.topology?.remote.length ?? 0) + (d.topology?.attached.length ?? 0)} peripherals</div>
        </div>
        <span class="pill ${d.online ? "online" : ""}">${d.online ? "online" : "offline"}</span>
      </div>
    `).join("")
    : '<div class="muted small">No devices paired yet. Click "+ Pair 6-Digit Code".</div>';

  list.querySelectorAll<HTMLElement>(".dev-item").forEach((el) => {
    el.addEventListener("click", () => {
      selectDevice(el.dataset.dev!);
      scene3d.focusDevice(el.dataset.dev!);
    });
  });
}

function renderNetwork2D() {
  const grid = $("network-grid");
  $("device-summary").textContent = `${devices.length} devices · ${devices.filter((d) => d.online).length} online`;
  grid.innerHTML = devices.map((d) => {
    const attached = d.topology?.attached ?? [];
    const remote = d.topology?.remote ?? [];
    return `
      <div class="net-card">
        <div class="bubble-title">
          <span>${d.name} <span class="muted small">(${d.kind})</span></span>
          <span class="pill ${d.online ? "online" : ""}">${d.online ? "online" : "offline"}</span>
        </div>
        <div class="muted small">Server: ${d.serverId} · Pos: ${d.pos ? `${d.pos.x},${d.pos.y},${d.pos.z}` : "unplaced"}</div>
        <div class="bubble-sec">
          <h5>Direct Sides (${attached.length})</h5>
          <div class="chip-list">${attached.map((p) => `<span class="chip">${p.side ?? p.name}: ${p.types.join("/")}</span>`).join("") || '<span class="muted small">none</span>'}</div>
        </div>
        <div class="bubble-sec">
          <h5>Visible Network (${remote.length})</h5>
          <div class="chip-list">${remote.map((p) => `<span class="chip remote">${p.name} (${p.types.join("/")})</span>`).join("") || '<span class="muted small">none</span>'}</div>
        </div>
      </div>
    `;
  }).join("");
}

function selectDevice(name: string) {
  selectedName = name;
  renderDeviceList();
  const d = devices.find((x) => x.name === name);
  const ins = $("inspector");
  if (!d) { ins.classList.add("hidden"); return; }
  ins.classList.remove("hidden");
  $("ins-name").textContent = d.name;
  const st = $("ins-status");
  st.textContent = d.online ? "online" : "offline";
  st.className = `pill ${d.online ? "online" : ""}`;
  const fp = d.fuelPlan;
  const fuelMeta = d.fuel != null
    ? ` · Fuel ${d.fuel}/${d.fuelLimit ?? "?"}` +
      (fp?.stepsToSource != null ? ` (coal: ${fp.stepsToSource} steps, refill < ${fp.refillThreshold})` : "")
    : "";
  $("ins-meta").textContent = `${d.kind} · ID ${d.computerId ?? "?"} · Server ${d.serverId}${fuelMeta}`;
  $<HTMLInputElement>("ins-x").value = String(d.pos?.x ?? 0);
  $<HTMLInputElement>("ins-y").value = String(d.pos?.y ?? 0);
  $<HTMLInputElement>("ins-z").value = String(d.pos?.z ?? 0);
  $<HTMLSelectElement>("ins-facing").value = d.facing ?? "north";
  $("turtle-controls").classList.toggle("hidden", d.kind !== "turtle");

  const ownInv = inventories.find((i) => i.ownerKey === `device:${d.name}`);
  const invEl = $("ins-inv");
  if (!ownInv) invEl.innerHTML = '<span class="muted small">not scanned yet</span>';
  else if (!ownInv.slots.length) invEl.innerHTML = '<span class="muted small">empty (0 / ' + ownInv.size + ')</span>';
  else {
    invEl.innerHTML = ownInv.slots
      .map((s) => `<span class="chip">${s.count}× ${s.name.replace(/^minecraft:/, "")}</span>`)
      .join("");
  }
}

function renderInventories(list: UiInventory[]) {
  const grid = $("inv-grid");
  if (!list.length) {
    grid.innerHTML = '<div class="muted small">No inventories scanned yet. Click "Scan" on a device or scan adjacent chests with a turtle.</div>';
    return;
  }
  grid.innerHTML = list.map((inv) => {
    const posStr = inv.pos ? `${inv.pos.x}, ${inv.pos.y}, ${inv.pos.z}` : "network";
    return `
      <div class="net-card">
        <div class="bubble-title">
          <span>${inv.label}</span>
          <span class="pill">${inv.ownerKind} · ${inv.slots.length}/${inv.size}</span>
        </div>
        <div class="muted small">Pos: ${posStr} · Seen via: ${inv.deviceName ?? "—"}</div>
        <div class="bubble-sec">
          <div class="chip-list">
            ${inv.slots.length ? inv.slots.map((s) => `<span class="chip">${s.count}× ${s.name.replace(/^minecraft:/, "")}</span>`).join("") : '<span class="muted small">empty</span>'}
          </div>
        </div>
      </div>
    `;
  }).join("");
}

async function refreshInventories() {
  try {
    const q = $<HTMLInputElement>("inv-search").value.trim();
    const list = await api<UiInventory[]>(`/api/inventories${q ? `?q=${encodeURIComponent(q)}` : ""}`);
    if (!q) inventories = list;
    renderInventories(list);
  } catch { /* ignore */ }
}

async function refreshAudit() {
  try {
    const rows = await api<any[]>("/api/audit?limit=60");
    $("audit-tbody").innerHTML = rows.map((r) => `
      <tr>
        <td>${new Date(r.ts).toLocaleTimeString()}</td>
        <td>${r.actor}</td>
        <td>${r.device}</td>
        <td><code>${r.method}</code></td>
        <td>${r.ok ? '<span class="pill online">OK</span>' : `<span class="pill" style="color:var(--danger)">${r.error ?? "err"}</span>`}</td>
        <td>${r.durationMs}ms</td>
      </tr>
    `).join("");
  } catch { /* ignore */ }
}

let autopilotRunning = false;

async function refreshAll() {
  try {
    const [devs, blks, invs, zns, sps, jobs, alerts, ap] = await Promise.all([
      api<UiDevice[]>("/api/devices"),
      api<UiBlock[]>("/api/blocks"),
      api<UiInventory[]>("/api/inventories"),
      api<UiZone[]>("/api/zones"),
      api<UiPlantationSpot[]>("/api/plantation"),
      api<any[]>("/api/turtles/jobs"),
      api<any[]>("/api/alerts"),
      api<any>("/api/autopilot/status"),
    ]);
    devices = devs;
    blocks = blks;
    inventories = invs;
    zones = zns;
    spots = sps;
    autopilotRunning = Boolean(ap?.running);
    const apBtn = $("btn-autopilot");
    apBtn.textContent = autopilotRunning
      ? `Autopilot: ON (${ap.replication?.percentComplete ?? 0}%)`
      : `Autopilot: OFF (${ap.replication?.percentComplete ?? 0}%)`;
    apBtn.classList.toggle("primary", autopilotRunning);
    renderDeviceList();
    renderNetwork2D();
    renderAlerts(alerts);
    if (!$<HTMLInputElement>("inv-search").value.trim()) renderInventories(inventories);
    scene3d.updateDevices(devices);
    scene3d.updateBlocks(blocks);
    scene3d.updateZonesAndSpots(zones, spots);
    const o = scene3d.origin;
    $("origin-hud").textContent = `Origin: ${o.x},${o.y},${o.z} · Blocks: ${blocks.length} · Tree Spots: ${spots.length}`;
    if (selectedName) {
      selectDevice(selectedName);
      const latest = jobs.find((j) => j.device === selectedName);
      if (latest) {
        const p = latest.progress ?? {};
        $("nav-status").textContent = `[${latest.status}] ${latest.message} (steps:${p.steps ?? 0} scan:${p.scanned ?? 0} mine:${p.mined ?? 0} plant:${p.planted ?? 0})`;
      }
    }
  } catch (err) {
    console.warn("Refresh failed:", err);
  }
}

function renderAlerts(alerts: any[]) {
  const bar = $("alerts-bar");
  bar.innerHTML = alerts.slice(0, 5).map((a) => `
    <div class="alert-card ${a.severity === "warn" ? "warn" : ""}">
      <span><strong>⚠ ${a.device}:</strong> ${a.message}</span>
      <button data-dismiss-alert="${a.id}" title="Dismiss">✕</button>
    </div>
  `).join("");
  bar.querySelectorAll<HTMLButtonElement>("[data-dismiss-alert]").forEach((b) => {
    b.addEventListener("click", async () => {
      await api(`/api/alerts/${encodeURIComponent(b.dataset.dismissAlert!)}`, { method: "DELETE" });
      refreshAll();
    });
  });
}

async function runRpc(method: string, params: unknown[]) {
  if (!selectedName) return;
  $("rpc-output").textContent = "Running…";
  try {
    const res = await api(`/api/rpc/${encodeURIComponent(selectedName)}`, {
      method: "POST",
      body: JSON.stringify({ method, params }),
    });
    $("rpc-output").textContent = JSON.stringify(res, null, 2);
    if (method.startsWith("turtle.inspect")) refreshAll();
  } catch (err: any) {
    $("rpc-output").textContent = `Error: ${err.message}`;
  }
}

// --- Tabs ---
document.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    btn.classList.add("active");
    $(`view-${btn.dataset.view}`).classList.add("active");
    if (btn.dataset.view === "audit") refreshAudit();
    if (btn.dataset.view === "inv") refreshInventories();
    if (btn.dataset.view === "queue") refreshQueueAndLogs();
  });
});

async function refreshQueueAndLogs() {
  try {
    const cat = $<HTMLSelectElement>("log-cat").value;
    const lvl = $<HTMLSelectElement>("log-lvl").value;
    const q = $<HTMLInputElement>("log-q").value.trim();
    const qs = new URLSearchParams();
    if (cat) qs.set("category", cat);
    if (lvl) qs.set("level", lvl);
    if (q) qs.set("q", q);
    const [tasks, logs] = await Promise.all([
      api<any[]>("/api/queue/tasks"),
      api<any[]>(`/api/logs?${qs}`),
    ]);
    $("queue-list").innerHTML = tasks.slice(0, 25).map((t) => `
      <div class="dev-item">
        <div>
          <strong>P${t.priority} ${t.type}</strong> <span class="muted small">(${t.assignedTo ?? "unassigned"})</span>
          <div class="muted small">${t.message}</div>
        </div>
        <span class="pill ${t.status === "done" || t.status === "running" ? "online" : ""}">${t.status}</span>
      </div>
    `).join("") || '<div class="muted small">Queue is empty.</div>';

    $("log-list").textContent = logs
      .map((e) => `${new Date(e.ts).toLocaleTimeString()} [${e.level.toUpperCase()}/${e.category}] ${e.device}: ${e.message}`)
      .join("\n") || "(no matching log entries)";
  } catch { /* ignore */ }
}

$("log-cat").addEventListener("change", refreshQueueAndLogs);
$("log-lvl").addEventListener("change", refreshQueueAndLogs);
$("log-q").addEventListener("input", refreshQueueAndLogs);
$("btn-push-display").addEventListener("click", async () => {
  const cat = $<HTMLSelectElement>("log-cat").value;
  const lvl = $<HTMLSelectElement>("log-lvl").value;
  const dev = $<HTMLInputElement>("log-q").value.trim();
  await api("/api/logs/display-filter", {
    method: "POST",
    body: JSON.stringify({
      categories: cat ? [cat] : null,
      levels: lvl ? [lvl] : ["info", "warn", "error"],
      device: dev || null,
    }),
  });
  refreshQueueAndLogs();
});

$("btn-refresh-inv").addEventListener("click", refreshInventories);
$<HTMLInputElement>("inv-search").addEventListener("input", refreshInventories);
$("btn-scan-inv").addEventListener("click", async () => {
  if (!selectedName) return;
  $("ins-inv").innerHTML = '<span class="muted small">scanning…</span>';
  try {
    await api(`/api/devices/${encodeURIComponent(selectedName)}/scan-inventories`, { method: "POST" });
    await refreshAll();
  } catch (err: any) {
    $("ins-inv").innerHTML = `<span class="muted small">error: ${err.message}</span>`;
  }
});

// --- Inspector Actions ---
$("btn-save-pos").addEventListener("click", async () => {
  if (!selectedName) return;
  await api(`/api/devices/${encodeURIComponent(selectedName)}`, {
    method: "PATCH",
    body: JSON.stringify({
      pos: {
        x: Number($<HTMLInputElement>("ins-x").value),
        y: Number($<HTMLInputElement>("ins-y").value),
        z: Number($<HTMLInputElement>("ins-z").value),
      },
      facing: $<HTMLSelectElement>("ins-facing").value,
    }),
  });
  refreshAll();
});

$("btn-run-rpc").addEventListener("click", () => {
  const method = $<HTMLInputElement>("rpc-method").value.trim();
  const rawParams = $<HTMLInputElement>("rpc-params").value.trim();
  let params: unknown[] = [];
  if (rawParams) {
    try { params = JSON.parse(rawParams); } catch { $("rpc-output").textContent = "Invalid JSON params"; return; }
  }
  runRpc(method, params);
});

document.querySelectorAll<HTMLButtonElement>("[data-rpc]").forEach((btn) => {
  btn.addEventListener("click", () => runRpc(btn.dataset.rpc!, []));
});

$("btn-revoke").addEventListener("click", async () => {
  if (!selectedName || !confirm(`Revoke token and disconnect ${selectedName}?`)) return;
  await api(`/api/devices/${encodeURIComponent(selectedName)}/revoke`, { method: "POST" });
  selectedName = null;
  $("inspector").classList.add("hidden");
  refreshAll();
});

$("btn-kill-all").addEventListener("click", async () => {
  if (!confirm("Emergency Kill-All: disconnect all agents now?")) return;
  await api("/api/kill-all", { method: "POST" });
  refreshAll();
});

$("btn-autopilot").addEventListener("click", async () => {
  await api(autopilotRunning ? "/api/autopilot/stop" : "/api/autopilot/start", {
    method: "POST",
    body: JSON.stringify({}),
  });
  refreshAll();
});

$("btn-refresh-audit").addEventListener("click", refreshAudit);

$("btn-seed").addEventListener("click", async () => {
  const demo = [
    // Create factory line
    { x: -2, y: 0, z: -2, blockId: "create:depot" },
    { x: -1, y: 0, z: -2, blockId: "create:belt" },
    { x: 0, y: 0, z: -2, blockId: "create:belt" },
    { x: 1, y: 0, z: -2, blockId: "create:mechanical_crafter" },
    { x: 2, y: 0, z: -2, blockId: "minecraft:chest" },
    { x: 1, y: 1, z: -2, blockId: "create:brass_casing" },
    // Stone wall obstacle for testing A* pathfinding
    { x: -1, y: 0, z: -3, blockId: "minecraft:stone" },
    { x: 0, y: 0, z: -3, blockId: "minecraft:stone" },
    { x: 1, y: 0, z: -3, blockId: "minecraft:stone" },
    { x: 0, y: 1, z: -3, blockId: "minecraft:stone" },
    // Ore vein behind the wall
    { x: 0, y: 0, z: -5, blockId: "minecraft:diamond_ore" },
    { x: 1, y: 0, z: -5, blockId: "minecraft:iron_ore" },
    { x: 0, y: 1, z: -5, blockId: "minecraft:deepslate_gold_ore" },
    { x: -2, y: 0, z: 0, blockId: "minecraft:redstone_block" },
    { x: 2, y: 0, z: 1, blockId: "computercraft:wired_modem_full" },
  ];
  await api("/api/blocks", { method: "POST", body: JSON.stringify(demo) });
  refreshAll();
});

// --- Minecraft Resource Pack / Client JAR / Mod JAR Texture Upload ---
$<HTMLInputElement>("tex-upload").addEventListener("change", async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  const badge = $("renderer-badge");
  const prev = badge.textContent;
  badge.textContent = "Importing textures…";
  try {
    const res = await fetch("/api/textures/upload", {
      method: "POST",
      credentials: "same-origin",
      body: await file.arrayBuffer(),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? "Upload failed");
    await scene3d.textures.syncAvailable();
    scene3d.updateBlocks(blocks);
    badge.textContent = `${scene3d.backend} · ${data.imported} tex`;
  } catch (err: any) {
    alert(`Texture upload failed: ${err.message}`);
    badge.textContent = prev;
  }
});

// --- A* Path Preview, Collision-Safe Navigation, 360° Scan & Ore Mining ---
$("btn-preview-path").addEventListener("click", async () => {
  const dev = devices.find((d) => d.name === selectedName);
  if (!dev) return;
  const start = dev.pos ?? { x: 0, y: 0, z: 0 };
  const goal = {
    x: Number($<HTMLInputElement>("nav-x").value),
    y: Number($<HTMLInputElement>("nav-y").value),
    z: Number($<HTMLInputElement>("nav-z").value),
  };
  try {
    const res = await api("/api/pathfind", {
      method: "POST",
      body: JSON.stringify({ serverId: dev.serverId, device: dev.name, start, goal }),
    });
    if (res.found) {
      scene3d.setPathPreview(res.path);
      $("nav-status").textContent = `A* path: ${res.path.length - 1} steps (explored ${res.explored} nodes)`;
    } else {
      scene3d.setPathPreview([]);
      $("nav-status").textContent = `No collision-free path found (explored ${res.explored} nodes)`;
    }
  } catch (err: any) {
    $("nav-status").textContent = `Error: ${err.message}`;
  }
});

$("btn-navigate").addEventListener("click", async () => {
  if (!selectedName) return;
  const goal = {
    x: Number($<HTMLInputElement>("nav-x").value),
    y: Number($<HTMLInputElement>("nav-y").value),
    z: Number($<HTMLInputElement>("nav-z").value),
    scanOnMove: $<HTMLInputElement>("nav-scan").checked,
  };
  $("nav-status").textContent = "Navigating…";
  try {
    const job = await api(`/api/turtles/${encodeURIComponent(selectedName)}/navigate`, {
      method: "POST",
      body: JSON.stringify(goal),
    });
    if (job.path) scene3d.setPathPreview(job.path);
    $("nav-status").textContent = `${job.status}: ${job.message} (steps: ${job.progress.steps}, scanned: ${job.progress.scanned})`;
    refreshAll();
  } catch (err: any) {
    $("nav-status").textContent = `Error: ${err.message}`;
  }
});

$("btn-stop-nav").addEventListener("click", async () => {
  if (!selectedName) return;
  await api(`/api/turtles/${encodeURIComponent(selectedName)}/stop`, { method: "POST" });
  scene3d.setPathPreview([]);
  $("nav-status").textContent = "Stopped";
});

$("btn-scan-360").addEventListener("click", async () => {
  if (!selectedName) return;
  $("nav-status").textContent = "Scanning 6 directions…";
  try {
    const job = await api(`/api/turtles/${encodeURIComponent(selectedName)}/scan`, { method: "POST" });
    $("nav-status").textContent = `${job.status}: ${job.message}`;
    refreshAll();
  } catch (err: any) {
    $("nav-status").textContent = `Error: ${err.message}`;
  }
});

$("btn-mine-ores").addEventListener("click", async () => {
  if (!selectedName) return;
  $("nav-status").textContent = "Mining known ores…";
  try {
    const job = await api(`/api/turtles/${encodeURIComponent(selectedName)}/mine-ores`, {
      method: "POST",
      body: JSON.stringify({ veinScan: true }),
    });
    $("nav-status").textContent = `${job.status}: ${job.message}`;
    refreshAll();
  } catch (err: any) {
    $("nav-status").textContent = `Error: ${err.message}`;
  }
});

// --- Pairing Modal ---
async function loadPendingPairings() {
  try {
    const list = await api<any[]>("/api/pairings");
    const box = $("pending-pairings");
    box.innerHTML = list.length
      ? list.map((p) => `<button class="btn" data-code="${p.code}">${p.code} (${p.kind} #${p.computerId ?? "?"})</button>`).join("")
      : '<span class="muted small">No pending codes right now.</span>';
    box.querySelectorAll<HTMLButtonElement>("[data-code]").forEach((b) => {
      b.addEventListener("click", () => { $<HTMLInputElement>("pair-code").value = b.dataset.code!; });
    });
  } catch { /* ignore */ }
}

$("btn-pair").addEventListener("click", () => {
  $("install-cmd").textContent = `wget run ${location.origin}/agent.lua`;
  const existingServer = devices.find((d) => d.serverId && d.serverId !== "default")?.serverId;
  if (existingServer) $<HTMLInputElement>("pair-server").value = existingServer;
  $("pair-msg").textContent = "";
  $("pair-modal").classList.remove("hidden");
  loadPendingPairings();
});
$("btn-close-pair").addEventListener("click", () => $("pair-modal").classList.add("hidden"));
$("btn-approve-pair").addEventListener("click", async () => {
  const code = $<HTMLInputElement>("pair-code").value.trim();
  const name = $<HTMLInputElement>("pair-name").value.trim();
  const serverId = $<HTMLInputElement>("pair-server").value.trim() || "default";
  try {
    await api("/pair/approve", { method: "POST", body: JSON.stringify({ code, name, serverId }) });
    $("pair-msg").textContent = `Approved ${name}! Computer will pick up its long-term token within 2s.`;
    refreshAll();
    loadPendingPairings();
  } catch (err: any) {
    $("pair-msg").textContent = `Error: ${err.message}`;
  }
});

// --- GPS Calibration & Program Modal ---
async function calibrateDevice(name: string) {
  $("nav-status").textContent = "Calibrating GPS & facing…";
  try {
    const res = await api(`/api/turtles/${encodeURIComponent(name)}/calibrate`, { method: "POST" });
    $("nav-status").textContent = `GPS: (${res.pos.x}, ${res.pos.y}, ${res.pos.z}) facing ${res.facing}`;
    await refreshAll();
    scene3d.focusDevice(name);
  } catch (err: any) {
    $("nav-status").textContent = `GPS error: ${err.message}`;
  }
}

let progTargetDevice: string | null = null;
function openProgramModal(deviceName: string) {
  progTargetDevice = deviceName;
  $("prog-device-name").textContent = deviceName;
  $("prog-msg").textContent = "";
  $("prog-modal").classList.remove("hidden");
  updateProgFields();
}

async function refreshRequirements() {
  if (!progTargetDevice) return;
  const role = $<HTMLSelectElement>("prog-kind").value;
  const box = $("prog-reqs");
  try {
    const r = await api<any>(`/api/turtles/${encodeURIComponent(progTargetDevice)}/requirements?role=${encodeURIComponent(role)}`);
    const treeNote = r.detectedTree
      ? `<div class="small" style="color:var(--ok)">Detected tree: <strong>${r.detectedTree.species}</strong> (${r.detectedTree.footprint})</div>`
      : "";
    box.innerHTML = `
      <h4>Material Requirements (${r.ready ? "Ready ✓" : "Missing Items"})</h4>
      ${treeNote}
      <div class="chip-list">
        ${r.items.map((it: any) => `<span class="chip" style="border-color:${it.missing === 0 ? "var(--ok)" : "var(--danger)"}">${it.label}: ${it.have}/${it.required}</span>`).join("")}
      </div>
    `;
  } catch {
    box.innerHTML = "";
  }
}

function updateProgFields() {
  const kind = $<HTMLSelectElement>("prog-kind").value;
  $("prog-params-area").classList.toggle("hidden", kind !== "area-scan" && kind !== "surface-discovery");
  $("prog-params-strip").classList.toggle("hidden", kind !== "strip-mine");
  $("prog-params-deploy").classList.toggle("hidden", kind !== "deploy-chest");
  $("prog-params-lua").classList.toggle("hidden", kind !== "custom-lua");
  refreshRequirements();
}
$<HTMLSelectElement>("prog-kind").addEventListener("change", updateProgFields);
$("btn-close-prog").addEventListener("click", () => $("prog-modal").classList.add("hidden"));
$("btn-suggest-chest").addEventListener("click", async () => {
  const list = await api<any[]>("/api/traffic/suggest-chests");
  if (!list.length) { $("prog-msg").textContent = "No traffic data yet; enter coordinates manually."; return; }
  $<HTMLInputElement>("prog-dx").value = String(list[0].x);
  $<HTMLInputElement>("prog-dy").value = String(list[0].y);
  $<HTMLInputElement>("prog-dz").value = String(list[0].z);
  $("prog-msg").textContent = `Suggested (${list[0].x},${list[0].y},${list[0].z}): ${list[0].reason}`;
});
$("btn-open-prog").addEventListener("click", () => { if (selectedName) openProgramModal(selectedName); });
$("btn-calibrate-gps").addEventListener("click", () => { if (selectedName) calibrateDevice(selectedName); });
$("btn-refuel").addEventListener("click", async () => {
  if (!selectedName) return;
  $("nav-status").textContent = "Refueling at authorized coal source…";
  try {
    const job = await api(`/api/turtles/${encodeURIComponent(selectedName)}/refuel`, { method: "POST" });
    $("nav-status").textContent = `${job.status}: ${job.message}`;
    refreshAll();
  } catch (err: any) {
    $("nav-status").textContent = `Refuel error: ${err.message}`;
  }
});

async function placeLogisticsOrder(itemId: string) {
  if (!selectedName) return;
  $("nav-status").textContent = `Ordering ${itemId} via logistics chain…`;
  try {
    await api("/api/logistics/orders", {
      method: "POST",
      body: JSON.stringify({ requester: selectedName, itemId, count: 1, async: true }),
    });
    $("nav-status").textContent = `Logistics order started for ${itemId} → ${selectedName}`;
  } catch (err: any) {
    $("nav-status").textContent = `Order error: ${err.message}`;
  }
}
$("btn-order-furnace").addEventListener("click", () => placeLogisticsOrder("minecraft:furnace"));
$("btn-order-chest").addEventListener("click", () => placeLogisticsOrder("minecraft:chest"));

$("btn-run-prog").addEventListener("click", async () => {
  if (!progTargetDevice) return;
  const program = $<HTMLSelectElement>("prog-kind").value;
  const params: Record<string, unknown> = {};
  if (program === "area-scan") {
    params.radius = Number($<HTMLInputElement>("prog-radius").value);
    params.height = Number($<HTMLInputElement>("prog-height").value);
  } else if (program === "surface-discovery") {
    params.radius = Number($<HTMLInputElement>("prog-radius").value);
    params.spacing = Number($<HTMLInputElement>("prog-height").value);
  } else if (program === "strip-mine") {
    params.length = Number($<HTMLInputElement>("prog-length").value);
    params.branches = Number($<HTMLInputElement>("prog-branches").value);
  } else if (program === "deploy-chest") {
    params.x = Number($<HTMLInputElement>("prog-dx").value);
    params.y = Number($<HTMLInputElement>("prog-dy").value);
    params.z = Number($<HTMLInputElement>("prog-dz").value);
  } else if (program === "custom-lua") {
    params.code = $<HTMLTextAreaElement>("prog-lua-code").value;
  }
  $("prog-msg").textContent = `Starting ${program}…`;
  try {
    await api(`/api/turtles/${encodeURIComponent(progTargetDevice)}/program`, {
      method: "POST",
      body: JSON.stringify({ program, params, async: true }),
    });
    $("prog-modal").classList.add("hidden");
    $("nav-status").textContent = `Running ${program} in background…`;
    refreshAll();
  } catch (err: any) {
    $("prog-msg").textContent = `Error: ${err.message}`;
  }
});

// --- Protected Zones Modal ---
function renderZonesList() {
  const el = $("zones-list");
  el.innerHTML = zones.length
    ? zones.map((z) => `
      <div class="dev-item">
        <div>
          <strong>${z.name}</strong> <span class="pill">${z.mode}</span>
          <div class="muted small">(${z.min.x},${z.min.y},${z.min.z}) → (${z.max.x},${z.max.y},${z.max.z})</div>
        </div>
        <button class="btn danger" data-del-zone="${z.id}" style="padding:3px 7px;font-size:11px">✕</button>
      </div>
    `).join("")
    : '<div class="muted small">No protected zones defined yet.</div>';
  el.querySelectorAll<HTMLButtonElement>("[data-del-zone]").forEach((b) => {
    b.addEventListener("click", async () => {
      await api(`/api/zones/${encodeURIComponent(b.dataset.delZone!)}`, { method: "DELETE" });
      await refreshAll();
      renderZonesList();
    });
  });
}

$("btn-zones").addEventListener("click", () => { renderZonesList(); $("zones-modal").classList.remove("hidden"); });
$("btn-close-zones").addEventListener("click", () => $("zones-modal").classList.add("hidden"));
$("btn-add-zone").addEventListener("click", async () => {
  const name = $<HTMLInputElement>("zone-name").value.trim() || "Protected Base";
  await api("/api/zones", {
    method: "POST",
    body: JSON.stringify({
      name,
      mode: $<HTMLSelectElement>("zone-mode").value,
      min: {
        x: Number($<HTMLInputElement>("z-min-x").value),
        y: Number($<HTMLInputElement>("z-min-y").value),
        z: Number($<HTMLInputElement>("z-min-z").value),
      },
      max: {
        x: Number($<HTMLInputElement>("z-max-x").value),
        y: Number($<HTMLInputElement>("z-max-y").value),
        z: Number($<HTMLInputElement>("z-max-z").value),
      },
    }),
  });
  await refreshAll();
  renderZonesList();
});

// --- Right-Click Context Menu on 3D Turtles / Blocks ---
const ctxMenu = $("ctx-menu");
document.addEventListener("click", () => ctxMenu.classList.add("hidden"));

function showContextMenu(hit: { device: UiDevice | null; block: UiBlock | null; screenPos: { x: number; y: number } }) {
  ctxMenu.innerHTML = "";
  const addItem = (label: string, fn: () => void, danger = false) => {
    const b = document.createElement("button");
    b.className = `ctx-item${danger ? " danger" : ""}`;
    b.textContent = label;
    b.addEventListener("click", (e) => { e.stopPropagation(); ctxMenu.classList.add("hidden"); fn(); });
    ctxMenu.appendChild(b);
  };

  if (hit.device) {
    const dev = hit.device;
    const hdr = document.createElement("div");
    hdr.className = "ctx-header";
    hdr.textContent = `${dev.name} (${dev.kind})`;
    ctxMenu.appendChild(hdr);
    addItem("Focus Camera Here", () => { selectDevice(dev.name); scene3d.focusDevice(dev.name); });
    if (dev.kind === "turtle") {
      addItem("Assign Program…", () => { selectDevice(dev.name); openProgramModal(dev.name); });
      addItem("Refuel at Coal Source", async () => {
        selectDevice(dev.name);
        $("btn-refuel").click();
      });
      addItem("Calibrate GPS & Facing", () => { selectDevice(dev.name); calibrateDevice(dev.name); });
      addItem("360° Scan Adjacent Blocks", async () => {
        selectDevice(dev.name);
        await api(`/api/turtles/${encodeURIComponent(dev.name)}/scan`, { method: "POST" });
        refreshAll();
      });
      addItem("Stop Active Job", async () => {
        await api(`/api/turtles/${encodeURIComponent(dev.name)}/stop`, { method: "POST" });
        scene3d.setPathPreview([]);
      }, true);
    }
  } else if (hit.block) {
    const b = hit.block;
    const hdr = document.createElement("div");
    hdr.className = "ctx-header";
    hdr.textContent = `${b.blockId} (${b.x}, ${b.y}, ${b.z})`;
    ctxMenu.appendChild(hdr);
    const chestInv = inventories.find((i) => i.pos && i.pos.x === b.x && i.pos.y === b.y && i.pos.z === b.z);
    if (chestInv) {
      const box = document.createElement("div");
      box.className = "ctx-header";
      box.textContent = chestInv.slots.length
        ? `Contents: ${chestInv.slots.slice(0, 4).map((s) => `${s.count}× ${s.name.replace(/^minecraft:/, "")}`).join(", ")}${chestInv.slots.length > 4 ? "…" : ""}`
        : "Contents: (empty)";
      ctxMenu.appendChild(box);
    }
    addItem("Focus Camera on Block", () => scene3d.focusWorldPos(b));
    const isSpot = spots.some((s) => s.x === b.x && s.y === b.y && s.z === b.z);
    if (isSpot) {
      addItem("Remove Tree Spot", async () => {
        await api("/api/plantation", {
          method: "DELETE",
          body: JSON.stringify({ x: b.x, y: b.y, z: b.z }),
        });
        refreshAll();
      }, true);
    } else {
      addItem("Mark as Tree Spot", async () => {
        await api("/api/plantation", {
          method: "POST",
          body: JSON.stringify({ x: b.x, y: b.y, z: b.z }),
        });
        refreshAll();
      });
    }
    const turtleTarget = selectedName ?? devices.find((d) => d.kind === "turtle" && d.online)?.name ?? null;
    if (turtleTarget) {
      addItem(`Farm Wood here (16-block radius) with ${turtleTarget}`, async () => {
        selectDevice(turtleTarget);
        $("nav-status").textContent = `Starting 16-block Forestry around (${b.x},${b.y},${b.z})…`;
        await api(`/api/turtles/${encodeURIComponent(turtleTarget)}/program`, {
          method: "POST",
          body: JSON.stringify({
            program: "forestry",
            params: { center: { x: b.x, y: b.y, z: b.z }, radius: 16 },
            async: true,
          }),
        });
        refreshAll();
      });
    }
    if (selectedName) {
      const target = { x: b.x, y: b.y + 1, z: b.z };
      addItem(`A* Preview ${selectedName} → above block`, () => {
        $<HTMLInputElement>("nav-x").value = String(target.x);
        $<HTMLInputElement>("nav-y").value = String(target.y);
        $<HTMLInputElement>("nav-z").value = String(target.z);
        $("btn-preview-path").click();
      });
      addItem(`Navigate ${selectedName} → above block`, () => {
        $<HTMLInputElement>("nav-x").value = String(target.x);
        $<HTMLInputElement>("nav-y").value = String(target.y);
        $<HTMLInputElement>("nav-z").value = String(target.z);
        $("btn-navigate").click();
      });
    }
  }

  ctxMenu.style.left = `${hit.screenPos.x}px`;
  ctxMenu.style.top = `${hit.screenPos.y}px`;
  ctxMenu.classList.remove("hidden");
}

// --- Map Reconciliation Modal ---
async function loadReconcile() {
  const data = await api<{ frames: any[]; candidates: any[] }>("/api/reconcile/candidates");
  $("reconcile-frames").innerHTML = data.frames.map((f) => `
    <div class="dev-item">
      <div><strong>${f.frameId}</strong> <span class="muted small">(${f.serverId})</span></div>
      <span class="pill">${f.blocks} blocks · ${f.devices.join(", ") || "no devices"}</span>
    </div>
  `).join("") || '<div class="muted small">No frames yet.</div>';

  const candEl = $("reconcile-candidates");
  if (!data.candidates.length) {
    candEl.innerHTML = '<div class="muted small">No unmerged patch-match candidates right now (all devices in global frame or need more overlapping blocks).</div>';
    return;
  }
  candEl.innerHTML = data.candidates.map((c, idx) => `
    <div class="dev-item" style="flex-direction:column;align-items:stretch;gap:6px">
      <div style="display:flex;justify-content:space-between">
        <strong>${c.sourceFrame} → ${c.targetFrame}</strong>
        <span class="pill online">${Math.round(c.confidence * 100)}% (${c.matches} match / ${c.conflicts} conf)</span>
      </div>
      <div class="muted small">Transform: Δ(${c.transform.dx},${c.transform.dy},${c.transform.dz}) rotY=${c.transform.rotY}°</div>
      <div style="display:flex;gap:6px">
        <button class="btn primary" data-confirm-idx="${idx}">Confirm with Turtle</button>
        <button class="btn" data-merge-idx="${idx}">Force Merge</button>
      </div>
    </div>
  `).join("");

  candEl.querySelectorAll<HTMLButtonElement>("[data-confirm-idx]").forEach((b) => {
    b.addEventListener("click", async () => {
      const c = data.candidates[Number(b.dataset.confirmIdx)];
      const frame = data.frames.find((f) => f.frameId === c.sourceFrame);
      const dev = frame?.devices?.[0] ?? selectedName;
      if (!dev) { $("reconcile-msg").textContent = "Select a turtle first."; return; }
      $("reconcile-msg").textContent = `Running active probe confirmation with ${dev}…`;
      const res = await api("/api/reconcile/confirm", {
        method: "POST",
        body: JSON.stringify({ device: dev, ...c }),
      });
      $("reconcile-msg").textContent = res.confirmed
        ? `Confirmed (${res.verifiedProbes} probes) & merged ${res.merged?.mergedBlocks ?? 0} blocks!`
        : `Rejected: ${res.reason}`;
      refreshAll();
      loadReconcile();
    });
  });

  candEl.querySelectorAll<HTMLButtonElement>("[data-merge-idx]").forEach((b) => {
    b.addEventListener("click", async () => {
      const c = data.candidates[Number(b.dataset.mergeIdx)];
      await api("/api/reconcile/merge", { method: "POST", body: JSON.stringify(c) });
      $("reconcile-msg").textContent = `Merged ${c.sourceFrame} into ${c.targetFrame}.`;
      refreshAll();
      loadReconcile();
    });
  });
}

$("btn-heal")?.addEventListener("click", async () => {
  const btn = $("btn-heal") as HTMLButtonElement;
  btn.disabled = true;
  btn.textContent = "Healing…";
  try {
    const res = await api("/api/selfheal/pose", { method: "POST" });
    let recovered = 0;
    try {
      btn.textContent = "Recovering…";
      const rec = await api<any>("/api/selfheal/recover", { method: "POST" });
      recovered = (rec.results ?? []).filter((r: any) => r.status === "healed").length;
    } catch { /* recovery is best-effort */ }
    await refreshAll();
    const n = (res.repairs?.length ?? 0) + (res.gpsFixed?.length ?? 0) + recovered;
    btn.textContent = n > 0 ? `Healed (${n})` : "Poses OK";
    setTimeout(() => { btn.textContent = "Heal Poses"; }, 2500);
  } catch (err: any) {
    alert(`Self-heal failed: ${err.message}`);
    btn.textContent = "Heal Poses";
  } finally {
    btn.disabled = false;
  }
});

$("btn-reconcile").addEventListener("click", () => {
  $("reconcile-msg").textContent = "";
  $("reconcile-modal").classList.remove("hidden");
  loadReconcile();
});
$("btn-close-reconcile").addEventListener("click", () => $("reconcile-modal").classList.add("hidden"));

// --- Login / Logout ---
async function checkAuth(): Promise<boolean> {
  try {
    const st = await (await fetch("/auth/status", { credentials: "same-origin" })).json();
    authenticated = Boolean(st.authenticated);
    $("btn-oidc-login").classList.toggle("hidden", !st.oidcEnabled);
    $("login-pass-box").classList.toggle("hidden", !st.passwordEnabled && st.oidcEnabled);
    $("login-modal").classList.toggle("hidden", authenticated);
    $("btn-logout").classList.toggle("hidden", !authenticated);
    $("auth-user").textContent = authenticated ? String(st.actor ?? "").replace(/^user:[^:]+:/, "") : "";
    return authenticated;
  } catch {
    return false;
  }
}

$("btn-login-submit").addEventListener("click", async () => {
  const username = $<HTMLInputElement>("login-user").value.trim();
  const password = $<HTMLInputElement>("login-pass").value;
  $("login-msg").textContent = "";
  const res = await fetch("/auth/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({ error: "Login failed" }));
    $("login-msg").textContent = data.error ?? "Login failed";
    return;
  }
  $<HTMLInputElement>("login-pass").value = "";
  if (await checkAuth()) await refreshAll();
});

$<HTMLInputElement>("login-pass").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("btn-login-submit").click();
});

$("btn-logout").addEventListener("click", async () => {
  await fetch("/auth/logout", { method: "POST", credentials: "same-origin" });
  authenticated = false;
  await checkAuth();
});

// --- Live WebSocket Deltas (/control authenticated via HttpOnly session cookie) ---
let liveWs: WebSocket | null = null;
function connectLiveWs() {
  if (liveWs && (liveWs.readyState === WebSocket.OPEN || liveWs.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/control`);
  liveWs = ws;
  ws.addEventListener("message", (e) => {
    try {
      const msg = JSON.parse(String(e.data));
      if (msg.type !== "ui_delta") return;
      if (msg.kind === "block" && msg.data) {
        const b = msg.data as UiBlock;
        const idx = blocks.findIndex((x) => x.x === b.x && x.y === b.y && x.z === b.z);
        if (idx >= 0) blocks[idx] = b;
        else blocks.push(b);
        scene3d.updateBlocks(blocks);
      } else if (msg.kind === "block_delete" && msg.data) {
        const d = msg.data;
        blocks = blocks.filter((x) => !(x.x === d.x && x.y === d.y && x.z === d.z));
        scene3d.updateBlocks(blocks);
      }
    } catch { /* ignore */ }
  });
  ws.addEventListener("close", () => {
    liveWs = null;
    if (authenticated) setTimeout(connectLiveWs, 3000);
  });
}

// --- Boot ---
(async () => {
  scene3d = new WorldScene3D($("canvas-wrap"), {
    onHover: renderHoverBubble,
    onSelect: (dev) => selectDevice(dev.name),
    onContextMenu: showContextMenu,
    onOriginChange: (o) => { $("origin-hud").textContent = `Origin: ${o.x}, ${o.y}, ${o.z}`; },
  });
  const backend = await scene3d.init();
  $("renderer-badge").textContent = backend;
  if (await checkAuth()) {
    await refreshAll();
    connectLiveWs();
  }
  setInterval(() => { if (authenticated) refreshAll(); }, 5000);
})();
