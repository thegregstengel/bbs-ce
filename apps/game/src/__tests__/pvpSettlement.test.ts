/**
 * The shared combat settlement (2026-08-04 playtest bugs #2 and #4) — pure,
 * so it tests without Postgres. THE rule under test: immunity windows only
 * ever extend, and a PvP kill always carries its consequences.
 */
import { describe, expect, it } from "vitest";
import { COMBAT_CONFIG } from "@bbs/domain";
import { settleCombatOutcome } from "../repos/pvpSettlement.js";

const now = new Date("2026-08-04T03:00:00.000Z");
const side = (over: Partial<{ alignment: number; stats: Record<string, number>; pvpImmuneUntil: Date | null }> = {}) => ({
  alignment: 0,
  stats: {} as Record<string, number>,
  pvpImmuneUntil: null as Date | null,
  ...over,
});

describe("settleCombatOutcome", () => {
  it("bug #2: a lost fight EXTENDS a live defense contract instead of replacing it", () => {
    const contract = new Date(now.getTime() + 2 * 3600_000); // 2h purchased
    const settled = settleCombatOutcome({
      attacker: side({ pvpImmuneUntil: contract }),
      defender: side(),
      winner: "defender",
      alignmentDelta: { attacker: 0, defender: 0 },
      defenderDestroyed: false,
      now,
    });
    // 1h46m of paid immunity used to be vaporised by one lost strike.
    expect(settled.attacker.pvpImmuneUntil!.getTime()).toBe(
      contract.getTime() + COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS
    );
    expect(settled.attacker.pvpImmuneUntil!.getTime()).toBeGreaterThan(contract.getTime());
  });

  it("with no live window both sides of a decided fight are covered — the loser, and the defender who was attacked", () => {
    const settled = settleCombatOutcome({
      attacker: side(),
      defender: side(),
      winner: "defender",
      alignmentDelta: { attacker: 0, defender: 0 },
      defenderDestroyed: false,
      now,
    });
    expect(settled.attacker.pvpImmuneUntil!.getTime()).toBe(now.getTime() + COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);
    expect(settled.defender!.pvpImmuneUntil!.getTime()).toBe(now.getTime() + COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);
  });

  it("2026-08-07: a WINNING defender earns the window — defending is the qualifying event, not losing", () => {
    const settled = settleCombatOutcome({
      attacker: side(),
      defender: side(),
      winner: "attacker",
      alignmentDelta: { attacker: 0, defender: 0 },
      defenderDestroyed: false,
      now,
    });
    // The attacker WON, so the old rule left the defender covered here…
    expect(settled.defender!.pvpImmuneUntil!.getTime()).toBe(now.getTime() + COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);
    // …and gave the successful aggressor nothing, which is still right.
    expect(settled.attacker.pvpImmuneUntil).toBeUndefined();

    // The case the playtest hit: the defender won and ended on null, so a
    // group could feed one strong defender a stream of shielded attackers.
    const held = settleCombatOutcome({
      attacker: side(),
      defender: side(),
      winner: "defender",
      alignmentDelta: { attacker: 0, defender: 0 },
      defenderDestroyed: false,
      now,
    });
    expect(held.defender!.pvpImmuneUntil).toBeDefined();
  });

  it("an escape protects BOTH the defender and, still, not the escaping aggressor; a stale window is not carried forward", () => {
    const stale = new Date(now.getTime() - 60_000);
    const settled = settleCombatOutcome({
      attacker: side({ pvpImmuneUntil: stale }),
      defender: side({ pvpImmuneUntil: stale }),
      winner: "escape",
      alignmentDelta: { attacker: 0, defender: 0 },
      defenderDestroyed: false,
      now,
    });
    expect(settled.attacker.pvpImmuneUntil).toBeUndefined(); // the escapee attacked; retreat is already the escape
    expect(settled.defender!.pvpImmuneUntil!.getTime()).toBe(now.getTime() + COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);
  });

  it("bug #4: a destroying win counts a kill and moves both alignments (the death is the pod's)", () => {
    const settled = settleCombatOutcome({
      attacker: side({ alignment: 10, stats: { kills: 3 } }),
      defender: side({ alignment: -5, stats: { deaths: 1 } }),
      winner: "attacker",
      alignmentDelta: { attacker: -2, defender: 1 },
      defenderDestroyed: true,
      now,
    });
    expect(settled.attacker.stats.kills).toBe(4);
    // 2026-10-08: deaths moved to the one destruction path (destruction.ts)
    // — the settlement no longer counts them, so it can't double-count.
    expect(settled.defender!.stats.deaths).toBe(1);
    expect(settled.attacker.alignment).toBe(8);
    expect(settled.defender!.alignment).toBe(-4);
  });

  it("2026-10-08: a defender who destroys the attacker is credited the kill", () => {
    const settled = settleCombatOutcome({
      attacker: side({ stats: { kills: 0 } }),
      defender: side({ stats: { kills: 2 } }),
      winner: "defender",
      alignmentDelta: { attacker: 0, defender: 0 },
      defenderDestroyed: false,
      attackerDestroyed: true,
      now,
    });
    expect(settled.defender!.stats.kills).toBe(3);
    expect(settled.attacker.stats.kills).toBe(0);
    expect(settled.attacker.stats.pvpLosses).toBe(1);
    expect(settled.defender!.stats.pvpWins).toBe(1);
  });

  it("PvE (no defender row) never stamps immunity on a plain loss — only death does", () => {
    const settled = settleCombatOutcome({
      attacker: side(),
      defender: null,
      winner: "defender",
      alignmentDelta: { attacker: 0, defender: 0 },
      defenderDestroyed: false,
      now,
    });
    expect(settled.defender).toBeNull();
    expect(settled.attacker.pvpImmuneUntil).toBeUndefined();
  });
});
