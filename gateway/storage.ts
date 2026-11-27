import { manhattan, type Vec3 } from "./pathfinding";
import type { InventorySlot, StorageNode, Store } from "./store";

/**
 * Designated storage: every registered chest gets a role, items are routed to the role that owns
 * them, and retrieval answers "where is item X" from the scanned inventory map.
 */

export type StorageRole = "wood" | "stone" | "ore" | "fuel" | "farm" | "misc";

export const STORAGE_ROLES: StorageRole[] = ["wood", "stone", "ore", "fuel", "farm", "misc"];

/** Maps any item id to the storage role that should own it. */
export function storageRoleForItem(rawName: string): StorageRole {
  const n = rawName.toLowerCase();
  // Finished tools/armour are gear, not raw ore (a diamond sword belongs in misc, not the ore chest).
  if (/(_sword|_pickaxe|_axe|_shovel|_hoe|_helmet|_chestplate|_leggings|_boots)$/.test(n)) return "misc";
  if (n.endsWith("_ore")) return "ore"; // coal_ore is ore, not fuel
  if (n === "minecraft:coal" || n === "minecraft:charcoal" || n === "minecraft:coal_block") return "fuel";
  if (
    n.endsWith("_log") || n.endsWith("_wood") || n.endsWith("_planks") || n.endsWith("_sapling") ||
    n.endsWith("_stick") || n.includes("leaves") || n.includes("leaf_litter") || n.endsWith("_door") ||
    n.endsWith("_fence") || n.endsWith("_stairs") || n.endsWith("_slab") || n.endsWith("_sign") ||
    n === "minecraft:crafting_table" || n === "minecraft:chest" || n === "minecraft:barrel"
  ) return "wood";
  if (/(_ingot|_nugget|_gem|raw_|diamond|emerald|redstone|lapis|quartz|amethyst|copper|gold)/.test(n)) return "ore";
  if (/(cobble|stone|deepslate|dirt|sand|gravel|clay|terracotta|andesite|diorite|granite|tuff|calcite|netherrack|end_stone|obsidian|brick)/.test(n)) return "stone";
  if (/(seed|wheat|carrot|potato|beetroot|sugarcane|melon|pumpkin|apple|berry|mushroom)/.test(n)) return "farm";
  return "misc";
}

export interface StorageHit {
  node: StorageNode;
  count: number;
}

export interface StorageSnapshot {
  node: StorageNode;
  used: number;
  size: number;
  items: Array<{ name: string; count: number }>;
}

export class StorageManager {
  constructor(private store: Store) {}

  nodes(serverId: string): StorageNode[] {
    return this.store.listStorageNodes(serverId);
  }

  register(serverId: string, pos: Vec3, role: StorageRole | string, label?: string | null): StorageNode {
    this.store.upsertStorageNode({ serverId, x: pos.x, y: pos.y, z: pos.z, role, label: label ?? null });
    return { serverId, x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z), role, label: label ?? null, createdAt: Date.now() };
  }

  /** Slots currently known for the chest sitting at a node position. */
  contents(serverId: string, node: StorageNode): InventorySlot[] {
    const invs = this.store.listInventories(serverId).filter(
      (i) => i.pos && i.pos.x === node.x && i.pos.y === node.y && i.pos.z === node.z,
    );
    return invs.flatMap((i) => i.slots);
  }

  snapshot(serverId: string): StorageSnapshot[] {
    return this.nodes(serverId).map((node) => {
      const slots = this.contents(serverId, node);
      const size = Math.max(27, slots.length);
      const items = slots.map((s) => ({ name: s.name, count: s.count }));
      const used = slots.filter((s) => s.count > 0).length;
      return { node, used, size, items };
    });
  }

  /** "Where is item X": all designated chests that currently hold a matching item. */
  find(serverId: string, match: (name: string) => boolean): StorageHit[] {
    const hits: StorageHit[] = [];
    for (const node of this.nodes(serverId)) {
      let count = 0;
      for (const slot of this.contents(serverId, node)) {
        if (match(slot.name.toLowerCase())) count += slot.count;
      }
      if (count > 0) hits.push({ node, count });
    }
    return hits;
  }

  /** Total matching items across designated storage only. */
  total(serverId: string, match: (name: string) => boolean): number {
    return this.find(serverId, match).reduce((sum, h) => sum + h.count, 0);
  }

  /**
   * Picks the chest a dumped item should be routed to: prefer the role that owns it, then any
   * registered chest, preferring one that is not known-full and closest to `from`.
   */
  depositTarget(serverId: string, itemName: string, from: Vec3 | null): StorageNode | null {
    const role = storageRoleForItem(itemName);
    const nodes = this.nodes(serverId);
    if (!nodes.length) return null;
    const scored = nodes.map((node) => {
      const slots = this.contents(serverId, node);
      const size = Math.max(27, slots.length || 27);
      const free = size - slots.filter((s) => s.count > 0).length;
      const dist = from ? manhattan(from, node) : 0;
      const roleMatch = node.role === role ? 0 : 1;
      return { node, score: roleMatch * 1000 + (free <= 0 ? 500 : 0) + dist };
    });
    scored.sort((a, b) => a.score - b.score);
    return scored[0]?.node ?? null;
  }

  /** Role with the most dumpable items in a slot list (used to route a whole inventory dump). */
  dominantRole(slots: InventorySlot[]): StorageRole {
    const totals = new Map<StorageRole, number>();
    for (const s of slots) {
      const role = storageRoleForItem(s.name);
      totals.set(role, (totals.get(role) ?? 0) + s.count);
    }
    let best: StorageRole = "misc";
    let bestCount = -1;
    for (const [role, count] of totals) {
      if (count > bestCount) { best = role; bestCount = count; }
    }
    return best;
  }
}
