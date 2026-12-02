/**
 * Wanted card copy (#352) — plain words over the server-computed
 * `factions.me.wantedStatus`. Every number comes off the wire (the √-stacking
 * formula lives once, in @bbs/domain factionHeatOutlook); this only phrases
 * it. Dependency-free so it tests under node without React Native.
 */
import type { trpc } from "./trpc";

/** The wire row, typed off the server's AppRouter (type-only: erased at runtime). */
export type WantedStatusRow = NonNullable<Awaited<ReturnType<typeof trpc.factions.me.query>>["wantedStatus"]>[number];

export interface WantedCardCopy {
  faction: WantedStatusRow["faction"];
  title: string;
  /** Live warrant (0 = none). */
  amount: number;
  lines: string[];
  /** Red consequence lines (shoot on sight, docking refusal). */
  warnings: string[];
}

const NAME = { federation: "Federation", pirate: "Pirate Syndicate" } as const;
const NPCS = { federation: "Federation patrols", pirate: "Pirate NPCs" } as const;

const cr = (n: number) => `${n.toLocaleString("en-US")} cr`;

/** "3d 4h" / "5h 12m" / "12m" / "under a minute" — a wait until a cooling milestone. */
export function formatWait(ms: number): string {
  if (ms < 60_000) return "under a minute";
  const totalMin = Math.floor(ms / 60_000);
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return `${d}d ${h}h`;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * `now` is injected (the card passes the device clock) so the copy stays a
 * pure function of the wire row.
 */
export function formatWantedStatus(row: WantedStatusRow, now: Date = new Date()): WantedCardCopy {
  const name = NAME[row.faction];
  const lines: string[] = [];
  const warnings: string[] = [];
  const offences = (n: number) => `${n} offence${n === 1 ? "" : "s"}`;

  lines.push(
    row.bountyAmount > 0
      ? `Heat: ${offences(row.heat)} on the ${name} books.`
      : `Heat: ${offences(row.heat)} on the ${name} books — no live warrant right now, but the count stays until it cools.`
  );

  const tiers = row.next.amountByTier;
  const low = tiers[0] ?? 0;
  const high = tiers[tiers.length - 1] ?? low;
  lines.push(
    `Next offence: heat ${row.next.heat} → a warrant of ${cr(low)} (tier 1 target)` +
      (high !== low ? ` up to ${cr(high)} (tier ${tiers.length})` : "") +
      ". It replaces the current warrant."
  );
  lines.push(
    `Formula: ${row.formula.base.toLocaleString("en-US")} × tier multiplier (${row.formula.tierMultipliers.join("/")}) × √heat, capped at ${cr(row.formula.cap)}.`
  );

  if (row.shootOnSight) {
    warnings.push(
      row.shootOnSightHeat !== undefined
        ? `${NPCS[row.faction]} attack on sight while this warrant is live and your heat is above ${row.shootOnSightHeat}.`
        : `${NPCS[row.faction]} attack on sight while this warrant is live.`
    );
  }

  const where = row.settleAt.portName
    ? `${row.settleAt.portName}${row.settleAt.sectorNumber !== null ? ` (sector ${row.settleAt.sectorNumber})` : " (sector unknown — you haven't been there yet)"}`
    : "the faction capital (currently unavailable)";
  if (row.bountyAmount > 0) {
    lines.push(`Settle it in person at the registry at ${where}. Paying clears your heat back to zero at once.`);
    if (row.settleAt.refusesDocking) {
      warnings.push(
        `${row.settleAt.portName ?? "That capital"} refuses you docking for trade and services` +
          (row.settleAt.settleAllowedWhenRefused ? " — but it will still let you in to pay this warrant." : ".")
      );
    }
    if (row.settleAt.arrestOnDock) {
      lines.push(`Using any other service there while wanted is an arrest: the warrant is taken from your wallet.`);
    }
  } else {
    lines.push(
      row.decays
        ? `Heat clears when it cools to zero, or when you pay off or are arrested for a ${name} warrant (at ${where}).`
        : `Heat resets only when you pay off or are arrested for a ${name} warrant (at ${where}).`
    );
  }
  if (!row.decays) {
    lines.push("Heat does not cool off with time.");
  } else {
    // #415: heat halves every half-life with no new offence against this faction.
    const h = row.halfLifeHours;
    const period = h === undefined ? "over time" : h % 24 === 0 ? `every ${h / 24} day${h === 24 ? "" : "s"}` : `every ${h}h`;
    const wait = (iso: string | null | undefined) =>
      iso ? formatWait(Math.max(0, new Date(iso).getTime() - now.getTime())) : null;
    const next = wait(row.nextDecayAt);
    lines.push(
      `Heat halves ${period} with no new offence against the ${name}` +
        (next !== null ? ` — next drop in ${next}.` : ".") +
        " The warrant shrinks with it and lapses at zero; a new offence restarts the clock."
    );
    const calm = wait(row.shootOnSightEndsAt);
    if (row.shootOnSight && calm !== null) {
      lines.push(`At this rate ${NPCS[row.faction]} stop shooting on sight in ${calm}.`);
    }
  }

  return { faction: row.faction, title: name, amount: row.bountyAmount, lines, warnings };
}
