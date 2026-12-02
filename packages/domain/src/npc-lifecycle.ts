/**
 * NPC living-world lite — PURE graph/pick helpers for the galaxy-tick
 * lifecycle sweep (@bbs/jobs runNpcLifecycleTick). Everything is injected:
 * adjacency comes from sector_links rows, randomness from the caller's rng.
 * All BFS walks are node-capped — galaxies can be 50k sectors.
 */
import type { Region } from "./resources.js";

/** Behavior knobs a named roster NPC carries on its row (npcs.behavior jsonb). */
export interface NamedNpcBehavior {
  /** Region band(s) the NPC roams — wander never leaves them. */
  roamRegions?: Region[];
  /** Sighting-rumor chance when it moves (overrides the lifecycle default). */
  rumorFrequency?: number;
  /** Ambushes on sector entry regardless of the target's alignment. */
  alwaysAmbush?: boolean;
  /** Contraband cargo granted to the killer (clamped to free holds). */
  contrabandDrop?: { key: string; units: number };
}

/**
 * How long a sighting of the SAME named NPC stays "already said".
 *
 * Sightings are the only public feed event with a non-human source, so
 * overnight they are effectively the entire feed — every other public type
 * needs a player to act. Coalescing on the NPC means the galaxy still learns
 * where someone was seen, without one wanderer filing a fresh rumor every
 * tick. Deliberately the same 15 minutes the progression brags use, because
 * it is the same question: has this already been said recently?
 */
export const SIGHTING_COALESCE_MS = 15 * 60_000;

export type Adjacency = Map<number, number[]>;

// ---------------------------------------------------------------------------
// Persistent NPC attrition (2026-08-04 balance ruling). NPC combat stats live
// in the npcs.stats jsonb; these two pure helpers are the ONLY shape that
// touches them, so the damage sites and the regen tick can never disagree.
// Spawn strength is captured under `base*` keys the first time a stat drops —
// buildNpcParticipant ignores unknown keys, so no migration is needed.
// ---------------------------------------------------------------------------

/** The stats persistent attrition touches (hull is the resolver's pool, not a wound). */
export const NPC_ATTRITION_STATS = ["fighters", "shields", "torps"] as const;
export type NpcAttritionStat = (typeof NPC_ATTRITION_STATS)[number];

const baselineKey = (stat: NpcAttritionStat) => `base${stat[0]!.toUpperCase()}${stat.slice(1)}`;

/**
 * Subtract a fight's losses from an NPC's stats, capturing spawn strength on
 * the first wound. Returns a NEW stats object (null when nothing changed).
 */
export function applyNpcAttrition(
  stats: Record<string, number>,
  loss: Partial<Record<NpcAttritionStat, number>>
): Record<string, number> | null {
  const next = { ...stats };
  let changed = false;
  for (const stat of NPC_ATTRITION_STATS) {
    const taken = Math.max(0, Math.floor(loss[stat] ?? 0));
    if (taken === 0) continue;
    const current = next[stat] ?? 0;
    const after = Math.max(0, current - taken);
    if (after === current) continue;
    const key = baselineKey(stat);
    if (next[key] === undefined) next[key] = current; // spawn strength, captured once
    next[stat] = after;
    changed = true;
  }
  return changed ? next : null;
}

/**
 * Heal `fraction` of spawn strength back, clamped at the baseline. Returns a
 * NEW stats object, or null when the NPC is already whole (skip the write).
 */
export function regenNpcStats(stats: Record<string, number>, fraction: number): Record<string, number> | null {
  if (!(fraction > 0)) return null;
  const next = { ...stats };
  let changed = false;
  for (const stat of NPC_ATTRITION_STATS) {
    const base = next[baselineKey(stat)];
    if (base === undefined) continue; // never wounded
    const current = next[stat] ?? 0;
    if (current >= base) continue;
    const healed = Math.min(base, current + Math.max(1, Math.floor(base * fraction)));
    if (healed === current) continue;
    next[stat] = healed;
    changed = true;
  }
  return changed ? next : null;
}

/** Directed adjacency from sector_links rows (one-way links stay one-way). */
export function buildAdjacency(links: Array<{ fromSector: number; toSector: number }>): Adjacency {
  const adjacency: Adjacency = new Map();
  for (const link of links) {
    const out = adjacency.get(link.fromSector);
    if (out) out.push(link.toSector);
    else adjacency.set(link.fromSector, [link.toSector]);
  }
  return adjacency;
}

/** Node-capped BFS ball: sector → depth, for every sector within maxDepth hops. */
export function bfsBall(adjacency: Adjacency, from: number, maxDepth: number, maxNodes: number): Map<number, number> {
  const depth = new Map<number, number>([[from, 0]]);
  const queue = [from];
  while (queue.length > 0 && depth.size < maxNodes) {
    const current = queue.shift()!;
    const d = depth.get(current)!;
    if (d >= maxDepth) continue;
    for (const next of adjacency.get(current) ?? []) {
      if (!depth.has(next)) {
        depth.set(next, d + 1);
        queue.push(next);
        if (depth.size >= maxNodes) break;
      }
    }
  }
  return depth;
}

/**
 * Traveling trader destination: a random port sector whose BFS distance sits
 * in [minHops, maxHops]. Null when nothing reachable in band (caller falls
 * back to plain wandering).
 */
export function pickTraderDestination(
  adjacency: Adjacency,
  from: number,
  portSectors: ReadonlySet<number>,
  lifecycle: { traderHopsMin: number; traderHopsMax: number; bfsMaxNodes: number },
  rng: () => number
): number | null {
  const ball = bfsBall(adjacency, from, lifecycle.traderHopsMax, lifecycle.bfsMaxNodes);
  const candidates: number[] = [];
  for (const [sector, d] of ball) {
    if (d >= lifecycle.traderHopsMin && d <= lifecycle.traderHopsMax && portSectors.has(sector)) candidates.push(sector);
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a - b); // Map order is insertion order — sort for rng determinism
  return candidates[Math.floor(rng() * candidates.length)]!;
}

/**
 * One hop along a shortest path from → to (BFS, node-capped). Null when the
 * destination is unreachable within the cap — caller clears the destination.
 */
export function bfsNextHop(adjacency: Adjacency, from: number, to: number, maxNodes: number): number | null {
  if (from === to) return null;
  const parent = new Map<number, number>([[from, from]]);
  const queue = [from];
  while (queue.length > 0 && parent.size < maxNodes) {
    const current = queue.shift()!;
    for (const next of adjacency.get(current) ?? []) {
      if (parent.has(next)) continue;
      parent.set(next, current);
      if (next === to) {
        // Walk back to the first hop.
        let hop = to;
        while (parent.get(hop) !== from) hop = parent.get(hop)!;
        return hop;
      }
      queue.push(next);
      if (parent.size >= maxNodes) break;
    }
  }
  return null;
}

/**
 * Rumor location fuzz: a sector within fuzzHops of the actual position but
 * NEVER the exact sector (unless it has no reachable neighbors at all).
 */
export function pickRumorSector(adjacency: Adjacency, actual: number, fuzzHops: number, rng: () => number): number {
  const ball = bfsBall(adjacency, actual, Math.max(1, fuzzHops), 500);
  const candidates = [...ball.keys()].filter((s) => s !== actual).sort((a, b) => a - b);
  if (candidates.length === 0) return actual;
  return candidates[Math.floor(rng() * candidates.length)]!;
}
