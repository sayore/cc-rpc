// Generates sdk/types.generated.ts directly from the official CC:Tweaked
// documentation at https://tweaked.cc/ (index.json + module/peripheral/event HTML).
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = "https://tweaked.cc/";
const OUT = join(import.meta.dir, "..", "sdk", "types.generated.ts");

interface IndexEntry {
  name: string;
  module: string;
  "module-kind": string;
  url: string;
  summary?: string;
}

interface Param {
  name: string;
  type: string;
  optional: boolean;
  rest: boolean;
}

interface FnDoc {
  name: string;
  summary: string;
  params: Param[];
  returns: string[][]; // union of return tuples
  isFunction: boolean;
}

const RESERVED = new Set([
  "default", "delete", "function", "in", "new", "return", "switch", "typeof",
  "var", "void", "with", "class", "const", "enum", "export", "extends", "import",
  "super", "implements", "interface", "let", "package", "private", "protected",
  "public", "static", "yield", "arguments", "eval", "from", "of",
]);

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function mapLuaType(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return "unknown";
  // Split top-level unions separated by | or " or "
  const parts = cleaned.split(/\s*\|\s*|\s+or\s+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    return [...new Set(parts.map(mapLuaType))].join(" | ");
  }
  const t = cleaned.replace(/^`+|`+$/g, "").trim();
  if (t === "string") return "string";
  if (t === "number" || t === "integer" || t === "int") return "number";
  if (t === "boolean" || t === "bool") return "boolean";
  if (t === "true" || t === "false") return t;
  if (t === "nil" || t === "null") return "null";
  if (t === "any" || t === "unknown") return "unknown";
  if (t === "table") return "Record<string, unknown>";
  if (t === "function") return "RemoteHandle";
  if (/^"[^"]*"$/.test(t) || /^'[^']*'$/.test(t)) return t;
  if (t.endsWith("[]")) return `${mapLuaType(t.slice(0, -2))}[]`;
  if (t.startsWith("{") && t.endsWith("}")) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return "Record<string, unknown>";
    if (/^[a-zA-Z_][\w.]*$/.test(inner)) return `${mapLuaType(inner)}[]`;
    return "Record<string, unknown>";
  }
  if (/Handle$|Window$|Redirect$|Vector$|Peripheral$|Response$|Websocket$/i.test(t)) {
    return "RemoteHandle";
  }
  return "unknown";
}

function safeParamName(raw: string, idx: number, used: Set<string>): string {
  let name = raw.replace(/[^a-zA-Z0-9_]/g, "");
  if (!name || /^\d/.test(name)) name = `arg${idx}`;
  if (RESERVED.has(name)) name = `${name}_`;
  while (used.has(name)) name += "_";
  used.add(name);
  return name;
}

function parseModuleHtml(html: string): FnDoc[] {
  const docs: FnDoc[] = [];
  // Match each <dt>...<dd>...</dd> top-level definition block
  const dtRegex = /<dt>\s*<a name="v:([^"]+)"[^>]*><\/a>\s*<span class="definition-name">([\s\S]*?)<\/span>[\s\S]*?<\/dt>\s*<dd>([\s\S]*?)<\/dd>/g;
  let m: RegExpExecArray | null;
  while ((m = dtRegex.exec(html)) !== null) {
    const rawId = m[1];
    // Skip nested type methods like "ReadHandle:read" or "Vector:add" for module root
    if (rawId.includes(":") || rawId.includes(".")) continue;
    const defName = stripHtml(m[2]);
    const body = m[3];
    const isFunction = defName.includes("(");
    const summaryMatch = body.match(/<p>([\s\S]*?)<\/p>/);
    const summary = summaryMatch ? stripHtml(summaryMatch[1]) : "";

    if (!isFunction) {
      docs.push({ name: rawId, summary, params: [], returns: [], isFunction: false });
      continue;
    }

    // Parse parameters
    const params: Param[] = [];
    const usedNames = new Set<string>();
    const paramSection = body.match(/<h3>Parameters<\/h3>\s*<ol class="parameter-list">([\s\S]*?)<\/ol>/);
    if (paramSection) {
      const liRegex = /<li>([\s\S]*?)<\/li>/g;
      let li: RegExpExecArray | null;
      let idx = 0;
      while ((li = liRegex.exec(paramSection[1])) !== null) {
        const item = li[1];
        const nameMatch = item.match(/<span class="parameter">([\s\S]*?)<\/span>/);
        const typeMatch = item.match(/<span class="type">([\s\S]*?)<\/span>/);
        const rawParam = nameMatch ? stripHtml(nameMatch[1]) : `arg${idx}`;
        const optional = item.includes('class="optional"') || rawParam.endsWith("?");
        const rest = rawParam.includes("...");
        const cleanName = rawParam.replace(/\?$/, "").replace(/\.\.\./g, "args");
        const tsType = typeMatch ? mapLuaType(stripHtml(typeMatch[1])) : "unknown";
        params.push({
          name: safeParamName(cleanName, idx++, usedNames),
          type: tsType,
          optional: optional && !rest,
          rest,
        });
      }
    }

    // Parse return lists (may have multiple <ol class="return-list"> separated by <h4>Or</h4>)
    const returns: string[][] = [];
    const returnsStart = body.indexOf("<h3>Returns</h3>");
    if (returnsStart >= 0) {
      const restBody = body.slice(returnsStart);
      const nextH3 = restBody.indexOf("<h3>", 16);
      const retSection = nextH3 >= 0 ? restBody.slice(0, nextH3) : restBody;
      const olRegex = /<ol class="return-list">([\s\S]*?)<\/ol>/g;
      let ol: RegExpExecArray | null;
      while ((ol = olRegex.exec(retSection)) !== null) {
        const tuple: string[] = [];
        const liRegex = /<li>([\s\S]*?)<\/li>/g;
        let li: RegExpExecArray | null;
        while ((li = liRegex.exec(ol[1])) !== null) {
          const typeMatch = li[1].match(/<span class="type">([\s\S]*?)<\/span>/);
          const optional = li[1].includes('class="optional"');
          const tsType = typeMatch ? mapLuaType(stripHtml(typeMatch[1])) : "unknown";
          tuple.push(optional ? `(${tsType} | null)?` : tsType);
        }
        returns.push(tuple);
      }
    }
    if (returns.length === 0) returns.push([]);

    docs.push({ name: rawId, summary, params, returns, isFunction: true });
  }
  return docs;
}

function parseEventHtml(html: string): string[] {
  const returnsStart = html.indexOf("<h3>Return Values</h3>");
  if (returnsStart < 0) return [];
  const olMatch = html.slice(returnsStart).match(/<ol class="return-list">([\s\S]*?)<\/ol>/);
  if (!olMatch) return [];
  const tuple: string[] = [];
  const liRegex = /<li>([\s\S]*?)<\/li>/g;
  let li: RegExpExecArray | null;
  while ((li = liRegex.exec(olMatch[1])) !== null) {
    const typeMatch = li[1].match(/<span class="type">([\s\S]*?)<\/span>/);
    tuple.push(typeMatch ? mapLuaType(stripHtml(typeMatch[1])) : "unknown");
  }
  return tuple;
}

function formatParams(params: Param[]): string {
  // Once an optional parameter appears, all subsequent non-rest params must be optional in TS
  let seenOptional = false;
  const parts: string[] = [];
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p.rest) {
      // Rest parameter must be last in TS
      const restType = p.type.includes("|") ? `(${p.type})[]` : `${p.type}[]`;
      parts.push(`...${p.name}: ${restType}`);
      break;
    }
    if (p.optional) seenOptional = true;
    parts.push(`${p.name}${seenOptional ? "?" : ""}: ${p.type}`);
  }
  return parts.join(", ");
}

function formatReturns(returns: string[][]): string {
  const unique = [
    ...new Set(
      returns.map((r) => {
        const elems = [...r];
        // Trailing nullable return values in Lua are omitted when nil
        for (let i = elems.length - 1; i >= 0; i--) {
          if (elems[i].includes("| null") && !elems[i].endsWith("?")) {
            elems[i] = `(${elems[i]})?`;
          } else if (!elems[i].endsWith("?")) {
            break;
          }
        }
        return `[${elems.join(", ")}]`;
      }),
    ),
  ];
  return unique.join(" | ");
}

function emitMembers(docs: FnDoc[], indent: string): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const d of docs) {
    if (seen.has(d.name) || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(d.name)) continue;
    seen.add(d.name);
    if (d.summary) {
      lines.push(`${indent}/** ${d.summary.replace(/\*\//g, "* /")} */`);
    }
    if (d.isFunction) {
      lines.push(`${indent}${d.name}(${formatParams(d.params)}): ${formatReturns(d.returns)};`);
    } else {
      lines.push(`${indent}${d.name}: unknown;`);
    }
  }
  return lines;
}

async function main() {
  console.log("Fetching CC:Tweaked index from", BASE + "index.json");
  const idx = (await (await fetch(BASE + "index.json")).json()) as Record<string, IndexEntry>;

  const modules = new Map<string, string>();
  const peripherals = new Map<string, string>();
  const events = new Map<string, string>();

  for (const entry of Object.values(idx)) {
    const kind = entry["module-kind"];
    const mod = entry.module;
    if (!mod || !entry.url) continue;
    const pageUrl = entry.url.split("#")[0];
    if (kind === "module" && mod !== "_G" && !modules.has(mod)) {
      modules.set(mod, pageUrl);
    } else if ((kind === "peripheral" || kind === "generic_peripheral") && !peripherals.has(mod)) {
      peripherals.set(mod, pageUrl);
    } else if (kind === "event" && !events.has(mod)) {
      events.set(mod, pageUrl);
    }
  }

  console.log(`Downloading ${modules.size} modules, ${peripherals.size} peripherals, ${events.size} events...`);

  const fetchText = async (url: string) => {
    const res = await fetch(BASE + url);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.text();
  };

  const [modEntries, perEntries, evEntries] = await Promise.all([
    Promise.all([...modules.entries()].sort().map(async ([name, url]) => [name, parseModuleHtml(await fetchText(url))] as const)),
    Promise.all([...peripherals.entries()].sort().map(async ([name, url]) => [name, parseModuleHtml(await fetchText(url))] as const)),
    Promise.all([...events.entries()].sort().map(async ([name, url]) => [name, parseEventHtml(await fetchText(url))] as const)),
  ]);

  const out: string[] = [
    "// AUTO-GENERATED by generator/cctweaked.ts from https://tweaked.cc/",
    "// Do not edit manually; re-run `bun run generate:types` to update.",
    'import type { RemoteHandle } from "./types";',
    "",
    "export interface CCAPI {",
  ];

  for (const [name, docs] of modEntries) {
    out.push(`  ${name}: {`);
    out.push(...emitMembers(docs, "    "));
    out.push("  };");
  }
  out.push('  /** Alias for redstone */');
  out.push('  rs: CCAPI["redstone"];');
  out.push("}");
  out.push("");
  out.push("export interface CCPeripherals {");
  for (const [name, docs] of perEntries) {
    out.push(`  ${name}: {`);
    out.push(...emitMembers(docs, "    "));
    out.push("  };");
  }
  out.push("}");
  out.push("");
  out.push("export interface CCEvents {");
  for (const [name, tuple] of evEntries) {
    // First element in CC event is the event name itself; our on(event, fn) strips it.
    const args = tuple.slice(1);
    out.push(`  ${name}: [${args.join(", ")}];`);
  }
  out.push("}");
  out.push("");

  writeFileSync(OUT, out.join("\n"), "utf8");
  console.log(`Generated ${OUT} (${out.length} lines)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
