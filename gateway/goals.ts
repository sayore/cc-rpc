/**
 * Compact 26x19 "crafting goals" dashboard for pocket/player computers.
 *
 * Design rules:
 * - Exactly 26 columns, at most 19 rows.
 * - One line per replication goal item and one line per active worker job.
 * - Color-coded so progress is readable at a glance on a small in-game screen.
 */

export interface GoalLine {
  /** Text to draw (<= 26 chars). */
  t: string;
  /** CC color number. */
  c: number;
}

export const CC_COLORS = {
  white: 1,
  orange: 2,
  magenta: 4,
  lightBlue: 8,
  yellow: 16,
  lime: 32,
  gray: 128,
  lightGray: 256,
  cyan: 512,
  red: 16384,
  black: 32768,
} as const;

const WIDTH = 26;
const MAX_ROWS = 19;

function fit(s: string, len = WIDTH): string {
  if (s.length > len) return s.slice(0, len);
  return s + " ".repeat(len - s.length);
}

function shortItem(label: string): string {
  const first = label.replace(/[^A-Za-z ].*$/, "").trim().split(/\s+/)[0] ?? "?";
  return first.toUpperCase().slice(0, 6);
}

function shortDevice(name: string): string {
  const n = name
    .replace(/domaincontrollview/i, "hub")
    .replace(/turtle/gi, "")
    .replace(/playercom/i, "pocket")
    .toLowerCase();
  return n.slice(0, 6);
}

function shortKind(kind: string): string {
  const map: Record<string, string> = {
    "strip-mine": "mine",
    "mine-ores": "ore",
    forestry: "logs",
    navigate: "move",
    scan: "scan",
    "area-scan": "scan",
    "dump-inventory": "dump",
    "deliver-item": "drop",
    "craft-item": "craft",
    "place-block": "place",
    "smelt-batch": "smelt",
    refuel: "fuel",
    "custom-lua": "lua",
    survey: "scan",
  };
  return map[kind] ?? kind.slice(0, 4);
}

function shortProgress(job: any): string {
  const p = job?.progress ?? {};
  switch (job?.kind) {
    case "strip-mine":
    case "mine-ores":
      return `${p.mined ?? 0}m ${p.scanned ?? 0}s`;
    case "forestry":
      return `${p.mined ?? 0}m ${p.planted ?? 0}p`;
    default:
      return `${p.steps ?? 0}st`;
  }
}

export interface GoalScreenInput {
  replication: {
    percentComplete: number;
    items: Array<{ label: string; need: number; have: number; missing: number; stage: string }>;
  };
  autopilot: { running: boolean; phase: string };
  jobs: any[];
  devices: Array<{ name: string; kind?: string | null; online?: boolean; fuel?: number | null; frameId?: string }>;
  online: number;
}

/** Builds the compact goal screen lines (<= 26 chars x 19 rows). */
export function buildGoalScreen(input: GoalScreenInput): GoalLine[] {
  const lines: GoalLine[] = [];
  const pct = Math.max(0, Math.min(999, Math.round(input.replication.percentComplete)));
  const head = `GOALS ${String(pct).padStart(3)}% ${input.autopilot.running ? "AUTO" : "OFF"}`;
  lines.push({ t: fit(head), c: CC_COLORS.cyan });
  lines.push({ t: "-".repeat(WIDTH), c: CC_COLORS.gray });

  // One line per goal item: NAME have/need [########--]
  for (const item of input.replication.items.slice(0, 8)) {
    const done = item.missing === 0;
    const ratio = item.need > 0 ? Math.min(1, item.have / item.need) : 1;
    const barLen = 9;
    const filled = Math.round(ratio * barLen);
    const bar = "#".repeat(filled) + "-".repeat(barLen - filled);
    const name = fit(shortItem(item.label), 6);
    const have = String(item.have).padStart(4).slice(-4);
    const need = String(item.need).padStart(3).slice(-3);
    lines.push({ t: fit(`${name}${have}/${need} ${bar}`), c: done ? CC_COLORS.lime : CC_COLORS.red });
  }

  lines.push({ t: "-".repeat(WIDTH), c: CC_COLORS.gray });
  lines.push({ t: fit("WORKERS"), c: CC_COLORS.cyan });

  const running = (input.jobs ?? []).filter((j) => j && j.status === "running");
  const shown = new Set<string>();
  for (const job of running.slice(0, 6)) {
    if (lines.length >= MAX_ROWS - 2) break;
    shown.add(job.device);
    const text = `${fit(shortDevice(job.device), 6)} ${fit(shortKind(job.kind), 4)} ${shortProgress(job)}`;
    lines.push({ t: fit(text), c: CC_COLORS.lightBlue });
  }

  // Fill spare worker rows with idle/faulted devices so "who exists" is visible.
  const idle = (input.devices ?? [])
    .filter((d) => (d.kind === "turtle" || d.kind === "pocket") && d.online !== false && !shown.has(d.name))
    .slice(0, Math.max(0, MAX_ROWS - 2 - lines.length));
  for (const d of idle) {
    const state = d.kind === "pocket"
      ? "carried"
      : d.frameId && d.frameId !== "global"
        ? "lost"
        : d.kind === "turtle" && (d.fuel ?? 0) > 0
          ? "idle"
          : "nofuel";
    const color = state === "lost" ? CC_COLORS.orange : state === "nofuel" ? CC_COLORS.yellow : CC_COLORS.gray;
    lines.push({ t: fit(`${fit(shortDevice(d.name), 6)} ${fit(state, 6)}`), c: color });
  }

  const phase = fit(input.autopilot.phase ?? "", 6);
  lines.push({ t: fit(`${input.online}dev ${phase}`), c: CC_COLORS.lightGray });
  return lines.slice(0, MAX_ROWS);
}

/** Sandboxed Lua chunk that paints prebuilt lines onto a pocket computer's terminal. */
export function goalDisplayLua(lines: GoalLine[]): string {
  const payload = JSON.stringify(lines.map((l) => ({ t: l.t, c: l.c })));
  return `
local data = textutils.unserializeJSON(${JSON.stringify(payload)})
if not term then return 0 end
term.setBackgroundColor(32768)
term.clear()
local _, h = term.getSize()
for i = 1, math.min(#data, h) do
  term.setCursorPos(1, i)
  term.setTextColor(data[i].c or 1)
  term.write(data[i].t)
end
return #data
`;
}
