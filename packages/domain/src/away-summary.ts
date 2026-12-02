/**
 * The away summary's passive-income lines (#368) — THE one copy of what a
 * returning captain is told about the money and turns that moved while they
 * were gone, and how it is worded.
 *
 * Every number here is a RECEIPT, never a re-derivation: the tick/regen that
 * moved the credits or turns writes a private outbox row in the same
 * transaction (`AWAY_RECEIPT_EVENT_TYPES`), and the corp ledger already keeps
 * the held-port levy/upkeep rows. `credit_ledger_daily` cannot serve this —
 * it is per galaxy/day with no player dimension — so the receipts carry the
 * per-player amount the game actually paid.
 *
 * Lines carry their own `text` so the app renders a line it has never heard
 * of: a new source is a server-only change — add a source in apps/game
 * `repos/awaySummary.ts`.
 */
import { decayedFactionHeat, FACTION_HEAT_AT_KEY, type BountyConfig, type FactionBountySource } from "./bounty.js";

/**
 * Private, per-player receipts written by the engine for the away summary.
 * Deliberately NOT feed/recap types: they are bookkeeping, not stories, so
 * they never reach the feed hydrate, the live tail or push. Payload contract
 * (all optional non-negative integers, summed per type): `credits`, `units`,
 * `turns`, `dropped`.
 */
export const AWAY_RECEIPT_EVENT_TYPES = [
  /** A lazy turn regen credited the tank (`turns` = turns actually added). */
  "TurnsBanked",
  /** One per owner per production tick: `credits` dividend paid to bank, `units` stored, `dropped` lost to full storage. */
  "PlanetOutputBanked",
  /** One per owner per sales tick: `credits` landed in trading-post tills, `units` sold. */
  "TradingPostSold",
  /** One per owner per tick: `credits` moved from tills to the bank (#356). */
  "TillAutoBanked",
  /** One per stake per levy tick (#364): `credits` the silent-partner slice paid to the wallet. */
  "PortStakeDividend",
] as const;

export type AwayReceiptEventType = (typeof AWAY_RECEIPT_EVENT_TYPES)[number];

/** Payload keys the summary sums — the receipt contract above. */
export const AWAY_RECEIPT_SUM_KEYS = ["credits", "units", "turns", "dropped"] as const;

export interface AwayReceiptTotals {
  count: number;
  credits: number;
  units: number;
  turns: number;
  dropped: number;
}

export type AwayLineTone = "gain" | "loss" | "warn" | "info";

export interface AwayLine {
  /** Stable key — the app may special-case one, but never has to. */
  key: string;
  tone: AwayLineTone;
  /** The headline number (credits, turns, count), or null for a pure notice. */
  amount: number | null;
  /** Ready-to-render sentence. */
  text: string;
}

const n = (v: number): string => Math.round(v).toLocaleString("en-US");

export function emptyReceiptTotals(): AwayReceiptTotals {
  return { count: 0, credits: 0, units: 0, turns: 0, dropped: 0 };
}

export interface AwayTurnFacts {
  /** Turns credited while away (materialized receipts + what is owed right now). */
  banked: number;
  regenMode: "reset" | "accrue";
  /** The tank as owed now, and its cap (the bank cap under "accrue"). */
  remaining: number;
  cap: number;
}

export function turnLines(t: AwayTurnFacts): AwayLine[] {
  const lines: AwayLine[] = [];
  if (t.banked > 0) {
    lines.push({
      key: "turns_banked",
      tone: "gain",
      amount: t.banked,
      text:
        t.regenMode === "accrue"
          ? `+${n(t.banked)} turns banked (bank holds up to ${n(t.cap)})`
          : `+${n(t.banked)} turns refilled`,
    });
  }
  // Under banking a full tank is the one turn fact worth a warning: every
  // further grant is lost until some are spent.
  if (t.regenMode === "accrue" && t.cap > 0 && t.remaining >= t.cap) {
    lines.push({
      key: "turn_bank_full",
      tone: "warn",
      amount: t.cap,
      text: `Turn bank FULL at ${n(t.cap)} — new grants are lost until you spend some`,
    });
  }
  return lines;
}

export function planetLines(
  output: AwayReceiptTotals | undefined,
  storageFull: ReadonlyArray<{ name: string }>
): AwayLine[] {
  const lines: AwayLine[] = [];
  if (output && output.credits > 0) {
    lines.push({ key: "planet_export", tone: "gain", amount: output.credits, text: `+${n(output.credits)} cr export dividend paid to your bank` });
  }
  if (output && output.units > 0) {
    lines.push({ key: "planet_output", tone: "info", amount: output.units, text: `${n(output.units)} units of planet output stored` });
  }
  for (const p of storageFull) {
    lines.push({ key: "planet_storage_full", tone: "warn", amount: null, text: `Storage FULL on ${p.name} — the dividend has stopped` });
  }
  return lines;
}

export function tradingPostLines(sold: AwayReceiptTotals | undefined, banked: AwayReceiptTotals | undefined): AwayLine[] {
  const lines: AwayLine[] = [];
  if (sold && sold.credits > 0) {
    lines.push({
      key: "trading_post_sales",
      tone: "gain",
      amount: sold.credits,
      text: `+${n(sold.credits)} cr in trading-post sales${sold.units > 0 ? ` (${n(sold.units)} units)` : ""}`,
    });
  }
  if (banked && banked.credits > 0) {
    lines.push({ key: "till_auto_banked", tone: "gain", amount: banked.credits, text: `+${n(banked.credits)} cr auto-banked from your tills` });
  }
  return lines;
}

export interface AwayPortFacts {
  corpName: string | null;
  levy: number;
  upkeep: number;
}

export function heldPortLines(p: AwayPortFacts | null): AwayLine[] {
  if (!p) return [];
  const bank = p.corpName ? `${p.corpName}'s bank` : "your corp bank";
  const lines: AwayLine[] = [];
  if (p.levy > 0) lines.push({ key: "port_levy", tone: "gain", amount: p.levy, text: `+${n(p.levy)} cr port levy into ${bank}` });
  if (p.upkeep > 0) lines.push({ key: "port_upkeep", tone: "loss", amount: p.upkeep, text: `−${n(p.upkeep)} cr upkeep paid for held ports` });
  return lines;
}

export function stakeDividendLines(stakes: AwayReceiptTotals | undefined): AwayLine[] {
  if (!stakes || stakes.credits <= 0) return [];
  return [{ key: "port_stake_dividend", tone: "gain", amount: stakes.credits, text: `+${n(stakes.credits)} cr in port-stake dividends` }];
}

export function intelLines(i: { buoyContacts: number; informantTips: number }): AwayLine[] {
  const total = i.buoyContacts + i.informantTips;
  if (total <= 0) return [];
  const parts = [
    i.buoyContacts > 0 ? `${n(i.buoyContacts)} buoy contact${i.buoyContacts === 1 ? "" : "s"}` : null,
    i.informantTips > 0 ? `${n(i.informantTips)} informant tip${i.informantTips === 1 ? "" : "s"}` : null,
  ].filter(Boolean);
  return [{ key: "intel_alerts", tone: "info", amount: total, text: parts.join(" · ") }];
}

export function expiringMissionLines(m: { total: number; unclaimed: number }): AwayLine[] {
  if (m.total <= 0) return [];
  const claim = m.unclaimed > 0 ? ` — ${n(m.unclaimed)} already earned, claim before it lapses` : "";
  return [
    {
      key: "missions_expiring",
      tone: "warn",
      amount: m.total,
      text: `${n(m.total)} mission${m.total === 1 ? "" : "s"} expire${m.total === 1 ? "s" : ""} within 24h${claim}`,
    },
  ];
}

const HEAT_FACTION_LABEL: Record<FactionBountySource, string> = { federation: "Federation", pirate_syndicate: "Pirate Syndicate" };

/**
 * Heat cooled while away (#415/#454). Heat is DEFINED as computed on read
 * (`decayedFactionHeat`), so the game's own function at the window's start
 * vs now is the receipt. The window starts no earlier than the last offence
 * — an offence mid-window re-based the heat, and only the cooling since then
 * is "while you were gone".
 */
export function heatCooledLines(
  config: BountyConfig,
  stats: Record<string, number>,
  since: number,
  now: number
): AwayLine[] {
  const lines: AwayLine[] = [];
  for (const source of ["federation", "pirate_syndicate"] as const) {
    const at = stats[FACTION_HEAT_AT_KEY[source]];
    const from = typeof at === "number" && Number.isFinite(at) ? Math.max(since, at) : since;
    const before = decayedFactionHeat(config, stats, source, from);
    const after = decayedFactionHeat(config, stats, source, now);
    if (before <= after) continue;
    lines.push({
      key: "heat_cooled",
      tone: "gain",
      amount: before - after,
      text:
        after === 0
          ? `${HEAT_FACTION_LABEL[source]} heat cooled to zero (was ${n(before)})`
          : `${HEAT_FACTION_LABEL[source]} heat cooled ${n(before)} → ${n(after)}`,
    });
  }
  return lines;
}
