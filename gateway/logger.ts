import type { Registry } from "./registry";
import type { Store } from "./store";

export type LogLevel = "info" | "warn" | "error";
export type LogCategory = "queue" | "fuel" | "craft" | "mine" | "forestry" | "logistics" | "nav" | "system";

export interface FleetLogEntry {
  id: number;
  ts: number;
  level: LogLevel;
  category: LogCategory;
  device: string;
  message: string;
}

export interface LogFilter {
  level?: LogLevel;
  category?: LogCategory;
  device?: string;
  q?: string;
  limit?: number;
}

/**
 * Structured, filterable Fleet Logger with live rendering onto a paired CC:Tweaked
 * Control Computer / Monitor (e.g. `DomainControllView`).
 */
export class FleetLogger {
  private entries: FleetLogEntry[] = [];
  private nextId = 1;
  private lastDisplayPush = 0;
  private pushScheduled = false;
  public displayFilter: { levels: Set<LogLevel>; categories: Set<LogCategory> | null; device: string | null } = {
    levels: new Set(["info", "warn", "error"]),
    categories: null, // null = all categories
    device: null,
  };

  constructor(private store: Store, private registry: Registry) {}

  log(level: LogLevel, category: LogCategory, device: string, message: string) {
    const entry: FleetLogEntry = {
      id: this.nextId++,
      ts: Date.now(),
      level,
      category,
      device,
      message,
    };
    this.entries.unshift(entry);
    if (this.entries.length > 500) this.entries.length = 500;
    this.registry.broadcastUi("alert", { log: entry });
    this.scheduleDisplayRender();
  }

  info(category: LogCategory, device: string, message: string) { this.log("info", category, device, message); }
  warn(category: LogCategory, device: string, message: string) { this.log("warn", category, device, message); }
  error(category: LogCategory, device: string, message: string) { this.log("error", category, device, message); }

  query(f: LogFilter = {}): FleetLogEntry[] {
    let list = this.entries;
    if (f.level) list = list.filter((e) => e.level === f.level);
    if (f.category) list = list.filter((e) => e.category === f.category);
    if (f.device) list = list.filter((e) => e.device.toLowerCase() === f.device!.toLowerCase());
    if (f.q) {
      const q = f.q.toLowerCase();
      list = list.filter((e) => e.message.toLowerCase().includes(q) || e.device.toLowerCase().includes(q) || e.category.includes(q));
    }
    return list.slice(0, Math.min(200, f.limit ?? 80));
  }

  setDisplayFilter(opts: { levels?: LogLevel[]; categories?: LogCategory[] | null; device?: string | null }) {
    if (opts.levels) this.displayFilter.levels = new Set(opts.levels);
    if (opts.categories !== undefined) this.displayFilter.categories = opts.categories ? new Set(opts.categories) : null;
    if (opts.device !== undefined) this.displayFilter.device = opts.device;
    this.scheduleDisplayRender(true);
  }

  private scheduleDisplayRender(immediate = false) {
    if (this.pushScheduled && !immediate) return;
    const elapsed = Date.now() - this.lastDisplayPush;
    const delay = immediate ? 50 : Math.max(50, 1500 - elapsed);
    this.pushScheduled = true;
    setTimeout(() => {
      this.pushScheduled = false;
      this.renderToControlDisplays().catch(() => {});
    }, delay);
  }

  /** Renders the filtered live fleet log onto `DomainControllView` (Monitor if attached + Terminal). */
  async renderToControlDisplays() {
    this.lastDisplayPush = Date.now();
    const displayDevices = [...this.registry.devices.keys()].filter((name) =>
      /domaincontrol|controlview|dashboard|monitor/i.test(name),
    );
    if (!displayDevices.length) return;

    const filtered = this.entries
      .filter((e) =>
        this.displayFilter.levels.has(e.level) &&
        (!this.displayFilter.categories || this.displayFilter.categories.has(e.category)) &&
        (!this.displayFilter.device || e.device === this.displayFilter.device),
      )
      .slice(0, 18)
      .reverse();

    const devs = this.store.listDevices().filter((d) => d.kind === "turtle");
    const summaryLine = devs
      .map((d) => `${d.name}:${d.fuel ?? 0}F`)
      .join(" | ");

    const lines = filtered.map((e) => {
      const t = new Date(e.ts).toISOString().slice(11, 19);
      const lvl = e.level === "error" ? "ERR" : e.level === "warn" ? "WRN" : "INF";
      return {
        color: e.level === "error" ? "red" : e.level === "warn" ? "yellow" : e.category === "fuel" ? "lime" : "lightBlue",
        text: `${t} [${lvl}/${e.category.slice(0, 4)}] ${e.device}: ${e.message}`,
      };
    });

    const luaPayload = JSON.stringify({
      title: `CC FLEET LOG (${this.entries.length})`,
      summary: summaryLine || "No turtles online",
      lines,
    });

    // Sandboxed Lua snippet that draws cleanly to any attached monitor AND the computer's own terminal
    const script = `
      local data = textutils.unserializeJSON(${JSON.stringify(luaPayload)})
      local targets = {}
      if peripheral then
        for _, name in ipairs(peripheral.getNames()) do
          if peripheral.getType(name) == "monitor" then
            local m = peripheral.wrap(name)
            pcall(m.setTextScale, 0.5)
            targets[#targets + 1] = m
          end
        end
      end
      local colorMap = { red = 16384, yellow = 16, lime = 32, lightBlue = 8, white = 1, gray = 128, cyan = 512 }
      local function draw(t)
        local w, h = t.getSize()
        t.setBackgroundColor(32768)
        t.clear()
        t.setCursorPos(1, 1)
        t.setTextColor(512)
        t.write(string.sub(data.title, 1, w))
        t.setCursorPos(1, 2)
        t.setTextColor(1)
        t.write(string.sub(data.summary, 1, w))
        t.setCursorPos(1, 3)
        t.setTextColor(128)
        t.write(string.rep("-", w))
        local row = 4
        local startIdx = math.max(1, #data.lines - (h - 3) + 1)
        for i = startIdx, #data.lines do
          if row > h then break end
          local item = data.lines[i]
          t.setCursorPos(1, row)
          t.setTextColor(colorMap[item.color] or 1)
          t.write(string.sub(item.text, 1, w))
          row = row + 1
        end
      end
      for _, m in ipairs(targets) do pcall(draw, m) end
      if term then
        pcall(draw, term)
      elseif #targets == 0 then
        print(data.title .. " | " .. data.summary)
        for i = math.max(1, #data.lines - 5), #data.lines do
          print(data.lines[i].text)
        end
      end
      return #targets + (term and 1 or 0)
    `;

    for (const devName of displayDevices) {
      this.registry.callDevice(devName, "program.run", [script, "display-log"], {
        actor: "logger",
        timeoutMs: 4000,
      }).catch(() => {});
    }
  }
}
