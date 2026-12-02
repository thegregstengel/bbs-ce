/** #368 away-summary line builders — wording + when a line appears. */
import { describe, expect, it } from "vitest";
import {
  AWAY_RECEIPT_EVENT_TYPES,
  expiringMissionLines,
  heldPortLines,
  intelLines,
  planetLines,
  tradingPostLines,
  turnLines,
  emptyReceiptTotals,
  heatCooledLines,
  stakeDividendLines,
} from "../away-summary.js";
import { DEFAULT_BOUNTY_CONFIG } from "../bounty.js";
import { FEED_EVENT_TYPES, RECAP_EVENT_TYPES } from "../feed.js";

const totals = (over: Partial<ReturnType<typeof emptyReceiptTotals>>) => ({ ...emptyReceiptTotals(), count: 1, ...over });

describe("away summary lines", () => {
  it("receipts are bookkeeping — never feed/recap stories", () => {
    for (const t of AWAY_RECEIPT_EVENT_TYPES) {
      expect((FEED_EVENT_TYPES as readonly string[]).includes(t)).toBe(false);
      expect((RECAP_EVENT_TYPES as readonly string[]).includes(t)).toBe(false);
    }
  });

  it("option C turns: +N turns banked, and a full bank warns", () => {
    expect(turnLines({ banked: 250, regenMode: "accrue", remaining: 500, cap: 1000 })).toEqual([
      { key: "turns_banked", tone: "gain", amount: 250, text: "+250 turns banked (bank holds up to 1,000)" },
    ]);
    const full = turnLines({ banked: 750, regenMode: "accrue", remaining: 1000, cap: 1000 });
    expect(full.map((l) => l.key)).toEqual(["turns_banked", "turn_bank_full"]);
    expect(turnLines({ banked: 240, regenMode: "reset", remaining: 250, cap: 250 })).toEqual([
      { key: "turns_banked", tone: "gain", amount: 240, text: "+240 turns refilled" },
    ]);
    expect(turnLines({ banked: 0, regenMode: "reset", remaining: 250, cap: 250 })).toEqual([]);
  });

  it("planet, post and port lines", () => {
    const p = planetLines(totals({ credits: 12_345, units: 300 }), [{ name: "Kepler" }]);
    expect(p.map((l) => l.text)).toEqual([
      "+12,345 cr export dividend paid to your bank",
      "300 units of planet output stored",
      "Storage FULL on Kepler — the dividend has stopped",
    ]);
    expect(planetLines(undefined, [])).toEqual([]);
    expect(tradingPostLines(totals({ credits: 900, units: 30 }), totals({ credits: 450 })).map((l) => l.text)).toEqual([
      "+900 cr in trading-post sales (30 units)",
      "+450 cr auto-banked from your tills",
    ]);
    expect(heldPortLines({ corpName: "Rim Co", levy: 2000, upkeep: 800 }).map((l) => [l.tone, l.text])).toEqual([
      ["gain", "+2,000 cr port levy into Rim Co's bank"],
      ["loss", "−800 cr upkeep paid for held ports"],
    ]);
    expect(heldPortLines(null)).toEqual([]);
    expect(stakeDividendLines(totals({ credits: 1_500 }))[0]!.text).toBe("+1,500 cr in port-stake dividends");
    expect(stakeDividendLines(undefined)).toEqual([]);
  });

  it("intel and missions", () => {
    expect(intelLines({ buoyContacts: 1, informantTips: 0 })[0]!.text).toBe("1 buoy contact");
    expect(intelLines({ buoyContacts: 0, informantTips: 0 })).toEqual([]);
    expect(expiringMissionLines({ total: 2, unclaimed: 1 })[0]!.text).toBe(
      "2 missions expire within 24h — 1 already earned, claim before it lapses"
    );
    expect(expiringMissionLines({ total: 1, unclaimed: 0 })[0]!.text).toBe("1 mission expires within 24h");
  });

  it("heat cooled uses the on-read decay from max(since, last offence)", () => {
    const H = 3_600_000;
    const cfg = { ...DEFAULT_BOUNTY_CONFIG, heatHalfLifeHours: 72 };
    const stats = { federationKills: 4, federationHeatAt: 0 };
    expect(heatCooledLines(cfg, stats, 0, 72 * H)).toEqual([
      { key: "heat_cooled", tone: "gain", amount: 2, text: "Federation heat cooled 4 → 2" },
    ]);
    // An offence mid-window: only the cooling since it counts.
    expect(heatCooledLines(cfg, { ...stats, federationHeatAt: 72 * H }, 0, 72 * H)).toEqual([]);
    expect(heatCooledLines(cfg, { pirateKills: 1, pirateHeatAt: 0 }, 0, 400 * H)[0]!.text).toBe(
      "Pirate Syndicate heat cooled to zero (was 1)"
    );
    expect(heatCooledLines({ ...cfg, heatHalfLifeHours: 0 }, stats, 0, 400 * H)).toEqual([]);
  });
});
