/**
 * Action adapters — the write path.
 *
 * Every core-loop action routes here: tRPC answers are shaped onto the
 * `{ok, t, data, message}` envelope the screens read (ok/message plus the
 * specific data fields each handler branches on). Screens import from HERE,
 * never from a backend module.
 */
import { trpc } from "./backend";
// THE one copy of the service→card display table (shared with the merged
// starport Station Directory — see portDirectory.ts).
import { PORT_SERVICE_CARDS } from "./portDirectory";

type AnyRec = Record<string, any>;

const ok = (data: AnyRec, message?: string): AnyRec => ({ ok: true, t: new Date().toISOString(), data, ...(message ? { message } : {}) });
// Machine-readable game codes (docking denials / dockside arrests) ride the
// tRPC error shape's data.gameCode (contracts errorFormatter) — screens
// branch on `code` (e.g. "ARRESTED_AT_DOCK") and render `details`.
const fail = (err: any, fallback: string): AnyRec => ({
  ok: false,
  t: new Date().toISOString(),
  code: err?.data?.gameCode ?? "ERR_PG",
  ...(err?.data?.details ? { details: err.data.details } : {}),
  message: String(err?.message ?? fallback),
});

/** Legacy sector ids look like `${galaxyId}-sector-42`; pg uses bare numbers. */
const sectorNum = (id: string | number): number => Number(String(id).split("-").pop());

/** pg npcEncounterReport → the legacy NPCEncounterData the modals branch on. */
function toLegacyEncounter(enc: AnyRec | null | undefined): AnyRec | null {
  if (!enc) return null;
  const type = String(enc.npcType ?? "").toUpperCase();
  return {
    npcId: enc.npcId,
    type,
    name: enc.npcName,
    classKey: "",
    alignment: type === "PIRATE" ? "pirate" : type === "PATROL" ? "federation" : "neutral",
    tier: enc.tier ?? 1,
    // Real stats only when the server resolved an ambush (resolver snapshot);
    // pending contacts carry none and the modal hides the bars.
    stats: enc.ambush?.recap
      ? {
          fighters: enc.ambush.recap.npc.ship.fighters,
          shields: enc.ambush.recap.npc.ship.shields,
          torpedoes: enc.ambush.recap.npc.ship.torpedoes,
        }
      : { fighters: 0, shields: 0, torpedoes: 0 },
    region: "",
    autoAggressive: !!enc.aggressive,
  };
}

/** pg ambush report → the recap-modal shape (buildRecapData is fully defensive). */
function toLegacyAmbushResult(enc: AnyRec | null | undefined): AnyRec | null {
  const ambush = enc?.ambush;
  if (!ambush) return null;
  return {
    winner: ambush.winner === "player" ? "attacker" : ambush.winner === "npc" ? "defender" : "escape",
    // Resolver snapshot + odds off the wire, already in the player's frame
    // (recap "attacker" = you). Absent recap → empty, and the modal hides the
    // odds/stats block instead of inventing numbers.
    calculations: ambush.recap
      ? {
          winProbability: ambush.recap.winProbability,
          attackerPower: ambush.recap.you.power,
          defenderPower: ambush.recap.npc.power,
        }
      : {},
    attacker: ambush.recap?.you.ship ?? {},
    defender: ambush.recap?.npc.ship ?? {},
    effects: {
      attrition: {
        attacker: {
          fighters: ambush.damageTaken?.fighters ?? 0,
          shields: ambush.damageTaken?.shields ?? 0,
          torpedoes: ambush.damageTaken?.torps ?? 0,
          hull: ambush.damageTaken?.hull ?? 0,
        },
        ...(ambush.recap ? { defender: ambush.recap.npc.attrition } : {}),
      },
      loot: { credits: ambush.lootCredits ?? 0, cargo: { fuel: 0, organics: 0, equipment: 0 } },
      // Hull spec: no disabled state — destruction (hull 0) is the only terminal.
      disabled: { attacker: false },
      destroyed: { attacker: !!ambush.shipDestroyed },
    },
    xpGained: ambush.xpGained ?? 0,
  };
}

/** pg customs report → the legacy patrolScanResult NavScreen toasts about. */
function toPatrolScanResult(enc: AnyRec | null | undefined): AnyRec | null {
  const customs = enc?.customs;
  if (!customs?.scanned) return null;
  return {
    caught: !!customs.caught,
    deviceUsed: !!customs.deviceConsumed,
    bribed: !!customs.bribed,
    bribe: customs.bribe ?? 0,
    fine: customs.fine ?? 0,
    seizedUnits: customs.seizedUnits ?? 0,
    // Clean holds pay standing (the lawful ramp) — the toast reads this.
    alignmentAwarded: customs.alignmentAwarded ?? 0,
  };
}

/**
 * pg entry-trigger report → the shape NavScreen reports at the moment of the
 * hit. Mines only — sector fighters/auto-engaging defenses are gone
 * (2026-07-14).
 *
 * This used to fold the hit into `hazardEffects[]`, which is why a real
 * player who walked into somebody's minefield saw a toast titled "Hazard
 * Damage" and reported being killed by terrain. A mine is a WEAPON someone
 * placed — it has an owner, it can destroy you, and it belongs in its own
 * channel with its own copy. Forwarded whole so the client can name the
 * layer, report hull loss, and say when the ship is gone.
 */
function toMineHit(encounter: AnyRec | null | undefined): AnyRec | null {
  if (!encounter || (encounter.mineDamage ?? 0) <= 0) return null;
  return {
    minesTriggered: encounter.minesTriggered ?? 0,
    mineDamage: encounter.mineDamage ?? 0,
    hullDamage: encounter.hullDamage ?? 0,
    shipDestroyed: encounter.shipDestroyed === true,
    ownerHandle: encounter.ownerHandle ?? null,
    survivalFloor: encounter.survivalFloor === true,
  };
}

/**
 * pg hazardDamageReport → hazardEffects[] entries (environmental hazards:
 * asteroid/radiation/minefield hits, avoided rolls, ion-storm/nebula notes).
 * Carries the sector so warp pass-through hits read "in sector N".
 */
function toEnvironmentalHazardEffects(report: AnyRec | null | undefined): AnyRec[] {
  return (report?.effects ?? []).map((e: AnyRec) => ({
    type: e.hazardType,
    effect: e.effect,
    damage: e.damage,
    sectorNumber: e.sectorNumber,
  }));
}

// ---------------------------------------------------------------------------
// Nav
// ---------------------------------------------------------------------------

export async function navMove(params: { fromSectorId: string; toSectorId: string }): Promise<any> {
  try {
    const r = await trpc.nav.move.mutate({
      fromSector: sectorNum(params.fromSectorId),
      toSector: sectorNum(params.toSectorId),
    });
    return ok({
      turnsRemaining: r.player.turns,
      missionNotifications: [],
      npcsInSector: null,
      npcEncounter: toLegacyEncounter(r.npcEncounter),
      npcCombatResult: toLegacyAmbushResult(r.npcEncounter),
      hazardEffects: toEnvironmentalHazardEffects(r.hazardDamage),
      mineHit: toMineHit(r.encounter),
      patrolScanResult: toPatrolScanResult(r.npcEncounter),
    });
  } catch (err: any) {
    return fail(err, "Failed to move to sector");
  }
}

export async function navWarp(params: { destinationSectorId: string; useTesseract?: boolean; source?: "chart" | "legacy" }): Promise<any> {
  try {
    const r = await trpc.nav.warp.mutate({
      toSector: sectorNum(params.destinationSectorId),
      ...(params.useTesseract !== undefined ? { useTesseract: params.useTesseract } : {}),
      // starnav-spec §7: "do players navigate from the map" — every warp says where it started.
      ...(params.source ? { source: params.source } : {}),
    });
    // plannedHops / hopsCompleted come from the server — never derive hop
    // counts from turn refunds (warp compression made that read as N/N).
    const hopsCompleted = r.hopsCompleted ?? r.route.length;
    const totalHops = r.plannedHops ?? hopsCompleted;
    return ok({
      distance: hopsCompleted,
      turnCost: r.cost,
      interrupted: r.interrupted,
      hopsCompleted,
      totalHops,
      turnsRemaining: r.player.turns,
      npcEncounter: toLegacyEncounter(r.npcEncounter),
      npcCombatResult: toLegacyAmbushResult(r.npcEncounter),
      patrolScanResult: toPatrolScanResult(r.npcEncounter),
      hazardEffects: toEnvironmentalHazardEffects(r.hazardDamage),
      mineHit: toMineHit(r.encounter),
      missionNotifications: [],
    });
  } catch (err: any) {
    return fail(err, "Failed to warp");
  }
}

export async function navWarpPreview(params: { destinationSectorId: string }): Promise<any> {
  try {
    const r = await trpc.nav.warpPreview.query({ toSector: sectorNum(params.destinationSectorId) });
    // #584: `reachable` already folds visited OR corp planet buoy. Do not
    // re-gate on `visited` alone — that blocked corp-buoy warps from WarpPanel.
    if (!r.reachable) {
      return fail(null, !r.visited ? "You can only warp to sectors you have visited." : "No route to that sector.");
    }
    // hazards = ⚠ markers for KNOWN route sectors. Previews NEVER carry
    // deployables intel (2026-07-14 ruling — scans are the only source).
    return ok({ ...r, turnCost: r.cost, routeNumbers: r.route, hazards: r.hazards });
  } catch (err: any) {
    return fail(err, "Could not calculate route.");
  }
}

export async function navUseWormhole(params: { wormholeId: string }): Promise<any> {
  try {
    const r = await trpc.nav.wormhole.mutate({ wormholeId: params.wormholeId });
    // §16: scattered exits roll arrival hazards — surface any hits.
    const hazardHits = ((r as AnyRec).hazardDamage?.effects ?? []).filter((e: AnyRec) => e.damage > 0);
    const hazardMsg = hazardHits.length
      ? ` ${hazardHits.map((e: AnyRec) => `⚠️ ${String(e.hazardType).replace(/_/g, " ")}: -${e.damage} shields!`).join(" ")}`
      : "";
    return ok({
      scattered: r.scattered,
      isRandomized: r.scattered,
      destinationSectorId: String(r.sector.number),
      turnsRemaining: r.player.turns,
      hazardEffects: toEnvironmentalHazardEffects((r as AnyRec).hazardDamage),
      shipDestroyed: !!(r as AnyRec).hazardDamage?.shipDestroyed,
      message: r.scattered
        ? `The wormhole was unstable — you were scattered to sector ${r.sector.number}!${hazardMsg}`
        : `Transit complete — sector ${r.sector.number}.`,
    });
  } catch (err: any) {
    return fail(err, "Failed to use wormhole");
  }
}

export async function navScan(params: { originSectorId: string; radius: 1 | 2 | 3 }): Promise<any> {
  try {
    const r = await trpc.nav.scan.mutate({ radius: params.radius });
    return ok({
      radius: r.radius,
      // StarNav gate for deployables detection (Group A): below the level the
      // hint explains what better sensors would show.
      sensors: r.sensors,
      results: r.sectors.map((s: AnyRec) => ({
        sectorId: String(s.number),
        distance: s.distance,
        region: s.region,
        portCount: s.portCount,
        planetCount: s.planetCount,
        landmarkCount: s.landmarkCount,
        playerCount: s.playerCount,
        npcCount: s.npcCount,
        hazardTypes: s.hazardTypes,
        // The screen reads `hazards` (legacy name); keep both aligned.
        hazards: s.hazardTypes,
        deployables: s.deployables,
      })),
    });
  } catch (err: any) {
    return fail(err, "Unable to scan sector");
  }
}

// ---------------------------------------------------------------------------
// Trade + bank
// ---------------------------------------------------------------------------

/** pg cargo lots carry no ids; the adapter mints `commodity` / `commodity#c` so tradeSell can map back. */
export async function tradeGetPortInfo(params: { portId: string }): Promise<any> {
  try {
    const [info, ship] = await Promise.all([trpc.trade.port.query({ portId: params.portId }), trpc.screens.ship.query()]);
    const prices: AnyRec = {};
    // TradingSubScreen iterates Object.entries(port.stock) to build its rows —
    // without it the screen throws before first paint (smoke finding #10).
    const stock: AnyRec = {};
    for (const c of info.commodities as AnyRec[]) {
      prices[c.commodity] = { buy: c.buyPrice, sell: c.sellPrice, stock: c.stock, maxStock: c.maxStock, sells: c.sells };
      stock[c.commodity] = c.stock;
    }
    const s = ship as AnyRec;
    return ok({
      port: {
        id: info.port.id,
        name: info.port.name,
        type: info.port.archetype,
        archetype: info.port.archetype,
        // Real rates for client-side estimates (what the trade tx applies).
        taxRate: info.port.taxRate,
        feePct: (info.port as AnyRec).feePct ?? 0,
        prices,
        stock,
      },
      shipHolds: { max: s.cargoCapacity ?? 0, used: s.cargoUsed ?? 0 },
      // Per-key hold volumes (contracts CargoVolumes) — the trade screen's
      // Max-buy sizing reads this instead of assuming equipment is 2.
      cargoVolumes: (s.cargoVolumes ?? {}) as Record<string, number>,
      cargo: ((ship as AnyRec).cargo ?? []).map((l: AnyRec) => ({
        id: l.contraband ? `${l.commodity}#c` : l.commodity,
        commodity: l.commodity,
        units: l.units,
        // Server-tracked weighted-average cost basis (0 = acquired free).
        purchasePrice: l.avgCost ?? 0,
        contraband: !!l.contraband,
      })),
      saleScanRisk: (info as AnyRec).saleScanRisk ?? { scanPercent: 0 },
      // §3 sale quote (real numbers off the wire): fence flat price at fence
      // sectors, regional premium + detection elsewhere. null pre-seed.
      contraband: (info as AnyRec).contraband ?? null,
      reputationPricing: buildReputationPricing((info as AnyRec).pricing),
    });
  } catch (err: any) {
    return fail(err, "Failed to get port information");
  }
}

/** Map the pg quote's pricing block onto the legacy banner shape (factions §4). */
function buildReputationPricing(pricing: AnyRec | null | undefined): AnyRec | null {
  if (!pricing) return null;
  const { portFaction, alignmentPct, guildPct, combinedPct } = pricing;
  if (!alignmentPct && !guildPct) return null;
  const factionName = portFaction === "federation" ? "Federation" : "Pirate";
  const parts: AnyRec = {};
  if (alignmentPct) {
    parts.factionPercentage = alignmentPct;
    parts.factionLabel =
      alignmentPct < 0 ? `${factionName} Loyalty Discount: ${alignmentPct}%` : `${factionName} Port Surcharge: +${alignmentPct}%`;
  }
  if (guildPct) {
    parts.traderPercentage = guildPct;
    parts.traderLabel = guildPct < 0 ? `Merchant Guild Discount: ${guildPct}%` : `Merchant Guild Surcharge: +${guildPct}%`;
  }
  const label =
    alignmentPct && guildPct
      ? combinedPct < 0
        ? `Combined Discount: ${combinedPct}%`
        : combinedPct > 0
          ? `Combined Surcharge: +${combinedPct}%`
          : "Pricing modifiers cancel out"
      : (parts.factionLabel ?? parts.traderLabel);
  return { label, percentage: combinedPct, ...parts };
}

export async function tradeBuy(params: { portId: string; commodity: "fuel" | "organics" | "equipment"; units: number }): Promise<any> {
  try {
    const r = await trpc.trade.buy.mutate(params);
    return ok({
      unitPrice: r.totals.unitPrice,
      tax: r.totals.tax,
      portFee: r.totals.fee,
      total: r.totals.total,
      credits: r.player.credits,
      missionNotifications: [],
    });
  } catch (err: any) {
    return fail(err, "Failed to buy commodity");
  }
}

/**
 * Exact lot quote (#490): a whole trade prices at the lot-average stock, so a
 * big lot's unit price differs from the per-unit sheet. Same server call the
 * trade charges by — the confirm dialog shows these numbers.
 */
export async function tradeQuote(params: { portId: string; commodity: string; units: number; side: "buy" | "sell" }): Promise<any> {
  try {
    const r = await trpc.trade.quote.query(params);
    return ok({ unitPrice: r.unitPrice, subtotal: r.subtotal, tax: r.tax, portFee: r.fee, total: r.total });
  } catch (err: any) {
    return fail(err, "Failed to quote trade");
  }
}

export async function tradeSell(params: { portId: string; lotId: string; units: number }): Promise<any> {
  if (params.lotId.endsWith("#c")) {
    return fail(null, "Contraband can't be sold at ports — fence it on the black market.");
  }
  try {
    const r = await trpc.trade.sell.mutate({ portId: params.portId, commodity: params.lotId, units: params.units });
    return ok({
      total: r.totals.total,
      tax: r.totals.tax,
      portFee: r.totals.fee,
      // Real cost-basis accounting from the server (weighted-average basis).
      costBasis: r.costBasis ?? 0,
      profit: r.profit ?? r.totals.total,
      // Active Credit Booster: extra credits paid on top of a positive profit.
      boostBonus: r.boostBonus ?? 0,
      credits: r.player.credits,
      missionNotifications: [],
    });
  } catch (err: any) {
    return fail(err, "Failed to sell commodity");
  }
}

export async function bankDeposit(params: { amount: number }): Promise<any> {
  try {
    const r = await trpc.bank.deposit.mutate({ amount: params.amount });
    return ok({
      bankBalance: r.bankBalance,
      bank: { credits: r.bankBalance },
      credits: r.player.credits,
      missionNotifications: [],
    });
  } catch (err: any) {
    return fail(err, "Failed to deposit credits");
  }
}

export async function bankWithdraw(params: { amount: number }): Promise<any> {
  try {
    const r = await trpc.bank.withdraw.mutate({ amount: params.amount });
    return ok({
      bankBalance: r.bankBalance,
      bank: { credits: r.bankBalance },
      credits: r.player.credits,
      missionNotifications: [],
    });
  } catch (err: any) {
    return fail(err, "Failed to withdraw credits");
  }
}

// ---------------------------------------------------------------------------
// Combat
// ---------------------------------------------------------------------------

/** pg combatOutput → the recap-modal shape (winner values already match). */
function toLegacyCombatResult(r: AnyRec): AnyRec {
  return {
    winner: r.winner,
    isPvP: r.target?.kind === "player",
    calculations: {
      winProbability: r.winProbability,
      // Resolved powers off the wire (hazards/roles/abilities included) — the
      // recap's local fallback formula only sees raw stats.
      attackerPower: r.you?.power,
      defenderPower: r.target?.power,
    },
    // Pre-fight snapshots (v2.1.1) — the recap showed 0s for every stat while
    // these were empty objects.
    attacker: r.you?.ship ?? {},
    defender: r.target?.ship ?? {},
    effects: {
      loot: {
        credits: r.loot?.credits ?? 0,
        cargo: {
          fuel: r.loot?.cargo?.fuel ?? 0,
          organics: r.loot?.cargo?.organics ?? 0,
          equipment: r.loot?.cargo?.equipment ?? 0,
        },
      },
      // Per-side losses (resolver effects.attrition) — hull rides along.
      attrition: { attacker: r.you?.attrition, defender: r.target?.attrition },
      destroyed: { attacker: !!r.you?.shipDestroyed, defender: !!r.target?.destroyed },
      // Hull spec: no disabled state — hull damage is the loss currency now.
      disabled: { attacker: false, defender: false },
      hullDamage: { attacker: r.you?.hullDamage ?? 0, defender: r.target?.hullDamage ?? 0 },
    },
    // Item 18 two-step: cash paid at the kill vs faction claims to redeem in
    // person at the issuing registry (federation = Stardock, pirate = Haven).
    bountyCredits: r.bounty?.credits ?? 0,
    bountyClaims: (r.bounty?.claims ?? []).map((c: AnyRec) => ({
      faction: c.faction,
      amount: c.amount,
      registrySector: c.registrySector,
      registryLabel:
        c.faction === "federation"
          ? `the Federation Registry at Stardock${c.registrySector != null ? ` (sector ${c.registrySector})` : ""}`
          : `the Syndicate Registry at the Pirate Haven${c.registrySector != null ? ` (sector ${c.registrySector})` : ""}`,
    })),
    pvpImmunityApplied: false,
    retreat: r.retreat,
    /** Escape-pod choice pending (hull spec §6) — raise the pod modal. */
    podChoice: r.you?.player?.podChoice ?? null,
  };
}

export async function combatInitiate(params: { targetPlayerId?: string; targetNPCId?: string; allowRetreat?: boolean }): Promise<any> {
  try {
    const r = await trpc.combat.initiate.mutate({
      ...(params.targetPlayerId ? { targetPlayerId: params.targetPlayerId } : { npcId: params.targetNPCId! }),
      allowRetreat: params.allowRetreat ?? true,
    });
    return ok(toLegacyCombatResult(r));
  } catch (err: any) {
    return fail(err, "Failed to initiate combat");
  }
}

export async function combatConfirmNPC(): Promise<any> {
  try {
    const r = await trpc.combat.confirm.mutate();
    return ok(toLegacyCombatResult(r));
  } catch (err: any) {
    return fail(err, "Failed to apply combat results");
  }
}

/**
 * Escape-pod destination choice (hull spec §6) — pg-only (the legacy stack
 * never had a pod choice; its respawn was automatic).
 */
export async function combatChoosePodDestination(params: { destination: "sector0" | "starbase" }): Promise<any> {
  try {
    const r = await trpc.combat.choosePodDestination.mutate({ destination: params.destination });
    return ok({ player: r.player, ship: r.ship, starterGranted: r.starterGranted });
  } catch (err: any) {
    return fail(err, "Failed to launch the escape pod");
  }
}

// ---------------------------------------------------------------------------
// Fleet (conflict spec §2) — the Battle Station's corp-fleet card (v2.0.6).
// ---------------------------------------------------------------------------

/** pg fleet state → the legacy fleetGetInfo shape the Battle Station renders. */
export async function fleetGetInfo(): Promise<any> {
  try {
    const [my, me, joinable] = await Promise.all([
      trpc.fleet.my.query() as Promise<AnyRec | null>,
      trpc.player.me.query() as Promise<AnyRec>,
      (trpc.fleet.joinable.query() as Promise<AnyRec[]>).catch(() => [] as AnyRec[]),
    ]);
    const player = me?.enrollment?.player ?? {};
    const mySector = player.sectorNumber;
    return ok({
      fleet: my
        ? {
            id: my.fleetId,
            isLeader: my.leaderPlayerId === player.id,
            members: (my.members ?? []).map((m: AnyRec) => ({ displayName: m.handle })),
          }
        : null,
      // Same-sector corp fleets with room — assembly is co-located (spec §2).
      joinableFleets: (joinable ?? [])
        .filter((f) => f.leaderSectorNumber === mySector)
        .map((f) => ({
          id: f.fleetId,
          memberCount: f.memberCount,
          members: [{ displayName: f.leaderHandle }],
        })),
      canForm: !!player.corpId && !my,
    });
  } catch (err: any) {
    return fail(err, "Unable to load fleet info");
  }
}

export async function fleetForm(): Promise<any> {
  try {
    const r = (await trpc.fleet.form.mutate()) as AnyRec;
    return ok({ fleetId: r.fleetId });
  } catch (err: any) {
    return fail(err, "Unable to form a fleet");
  }
}

export async function fleetJoin(params: { fleetId: string }): Promise<any> {
  try {
    await trpc.fleet.join.mutate({ fleetId: params.fleetId });
    return ok({});
  } catch (err: any) {
    return fail(err, "Unable to join the fleet");
  }
}

export async function fleetLeave(): Promise<any> {
  try {
    const r = (await trpc.fleet.leave.mutate()) as AnyRec;
    return ok({ disbanded: r.disbanded });
  } catch (err: any) {
    return fail(err, "Unable to leave the fleet");
  }
}

/** Fleet strike → the winner/loot summary the Battle Station toasts about. */
export async function fleetCombatInitiate(params: { targetPlayerId: string; allowRetreat?: boolean }): Promise<any> {
  try {
    const r = (await trpc.fleet.strike.mutate({ targetPlayerId: params.targetPlayerId })) as AnyRec;
    return ok({
      winner: r.winner,
      lootToCorp: r.lootToCorp ?? 0,
      // pg cargo loot forfeits without a corp Starbase and isn't itemized on
      // the wire — the toast's cargo line simply stays absent.
      cargoToStarbase: { fuel: 0, organics: 0, equipment: 0 },
    });
  } catch (err: any) {
    return fail(err, "Unable to initiate fleet combat");
  }
}

// ---------------------------------------------------------------------------
// NPC diplomacy (pending encounters): the modals' Bribe / Surrender /
// Jettison / Scan buttons cross the seam. pg pending contacts are per-player
// (the npcId params the legacy callables need are implied server-side).
// ---------------------------------------------------------------------------

export async function npcBribePirate(params: { npcId: string }): Promise<any> {
  try {
    const r = (await trpc.diplomacy.bribePirate.mutate()) as AnyRec;
    return ok({
      success: r.success,
      triggerCombat: !r.success,
      message: r.success
        ? `The captain pockets ${Number(r.cost).toLocaleString()} cr and waves you through.`
        : `They keep your ${Number(r.cost).toLocaleString()} cr — and power up weapons!`,
    });
  } catch (err: any) {
    return fail(err, "Failed to bribe pirate");
  }
}

/**
 * Trader manifest (mercenaries & trader-interactions spec §4.1). Prices come
 * off the wire already through the Guild band — the modal keeps NO price
 * mirror. `robYieldChance` rides along so the Rob button can show the odds.
 */
export async function npcTraderManifest(params: { npcId: string }): Promise<any> {
  try {
    const r = (await trpc.npc.traderManifest.query({ npcId: params.npcId })) as AnyRec;
    return ok(r);
  } catch (err: any) {
    return fail(err, "The trader will not open their manifest");
  }
}

/** §5 ROB — yield-or-resist, with the whole consequence ledger on the wire. */
export async function npcRobTrader(params: { npcId: string }): Promise<any> {
  try {
    const r = (await trpc.npc.rob.mutate({ npcId: params.npcId })) as AnyRec;
    const cargo = Object.entries((r.lootCargo ?? {}) as Record<string, number>)
      .map(([key, units]) => `${units} ${key}`)
      .join(", ");
    const took = [
      Number(r.lootCredits) > 0 ? `${Number(r.lootCredits).toLocaleString()} cr` : null,
      cargo || null,
      r.contrabandLooted ? `${r.contrabandLooted.units} ${r.contrabandLooted.key}` : null,
    ].filter(Boolean).join(" + ");
    const won = r.yielded || r.combat?.winner === "attacker";
    return ok({
      ...r,
      message: won
        ? `${r.yielded ? "They hand it over without a shot" : "You take it the hard way"} — ${took || "nothing worth carrying"}.`
        : "They fought you off. You leave with nothing but damage.",
    });
  } catch (err: any) {
    return fail(err, "Failed to rob trader");
  }
}

/** §4 roadside deal — 1 turn per transaction, 3 per trader. */
export async function npcTradeWithTrader(params: { npcId: string; action: "buy" | "sell"; commodity: string; quantity: number }): Promise<any> {
  try {
    const r = (await trpc.npc.trade.mutate({
      npcId: params.npcId,
      side: params.action,
      commodity: params.commodity,
      units: params.quantity,
    })) as AnyRec;
    return ok({
      ...r,
      message:
        params.action === "buy"
          ? `Bought ${r.units} ${r.commodity} for ${Number(r.total).toLocaleString()} cr.`
          : `Sold ${r.units} ${r.commodity} for ${Number(r.total).toLocaleString()} cr.`,
    });
  } catch (err: any) {
    return fail(err, "Failed to trade with trader");
  }
}

export async function npcPirateSurrender(_params: { npcId: string }): Promise<any> {
  try {
    const r = (await trpc.diplomacy.surrender.mutate()) as AnyRec;
    return ok({
      cargoTaken: r.cargoTaken,
      creditsTaken: r.creditsTaken,
      message:
        r.cargoTaken > 0
          ? `The pirates strip ${r.cargoTaken} units of cargo and move on.`
          : r.creditsTaken > 0
            ? `Empty holds — they shake you down for ${Number(r.creditsTaken).toLocaleString()} cr instead.`
            : "Nothing worth taking — the pirates let you pass.",
    });
  } catch (err: any) {
    return fail(err, "Failed to surrender cargo");
  }
}

export async function npcPirateJettisonDistraction(_params: Record<string, never>): Promise<any> {
  try {
    const r = (await trpc.diplomacy.jettisonCargo.mutate()) as AnyRec;
    return ok({
      unitsJettisoned: r.unitsJettisoned,
      message:
        r.unitsJettisoned > 0
          ? `You dump ${r.unitsJettisoned} units — the pirates break off to scoop the pods.`
          : "You flush the empty holds — the pirates lose interest.",
    });
  } catch (err: any) {
    return fail(err, "Failed to jettison cargo");
  }
}

export async function npcFederationSubmitScan(_params: { npcId: string }): Promise<any> {
  try {
    const r = (await trpc.diplomacy.submitScan.mutate()) as AnyRec;
    // The server's APPLIED alignment delta (config alignCleanScan when clean).
    const delta = Number(r.alignmentDelta ?? 0);
    const deltaText = delta === 0 ? "" : ` (${delta > 0 ? "+" : "−"}${Math.abs(delta)} alignment)`;
    return ok({
      clean: r.clean,
      alignmentDelta: delta,
      message: r.clean
        ? `Scan clear — the patrol logs your cooperation.${deltaText}`
        : `Contraband found and seized.${deltaText}`,
    });
  } catch (err: any) {
    return fail(err, "Failed to submit to scan");
  }
}

export async function npcFederationBribe(_params: { npcId: string }): Promise<any> {
  try {
    const r = (await trpc.diplomacy.bribePatrol.mutate()) as AnyRec;
    return ok({
      success: r.success,
      message: r.success
        ? "The officer looks the other way."
        : `Bribe refused — fined ${Number(r.fine).toLocaleString()} cr, and they still want their scan.`,
    });
  } catch (err: any) {
    return fail(err, "Failed to bribe patrol");
  }
}

export async function npcJettisonContraband(_params: Record<string, never>): Promise<any> {
  try {
    const r = (await trpc.diplomacy.jettisonContraband.mutate()) as AnyRec;
    return ok({
      unitsJettisoned: r.unitsJettisoned,
      message:
        r.unitsJettisoned > 0
          ? `${r.unitsJettisoned} units of contraband tumble into the void. The scan finds nothing.`
          : "No contraband aboard — the patrol finds nothing to seize.",
    });
  } catch (err: any) {
    return fail(err, "Failed to jettison contraband");
  }
}

// ---------------------------------------------------------------------------
// Corp chat (S2 leg 4b)
// ---------------------------------------------------------------------------

export async function corpsPostMessage(params: { message: string }): Promise<any> {
  try {
    const posted = await trpc.corps.postMessage.mutate({ message: params.message });
    return ok({ message: posted });
  } catch (err: any) {
    return fail(err, "Failed to send message");
  }
}

export async function corpsSetNotice(params: { notice: string }): Promise<any> {
  try {
    const r = await trpc.corps.setNotice.mutate({ notice: params.notice });
    return ok({ notice: r.notice });
  } catch (err: any) {
    return fail(err, "Failed to update the corp notice");
  }
}

/** pg-only (v1 had no report path — the meta-social spec added it). */
export async function corpsReportMessage(params: { messageId: string; reason: string }): Promise<any> {
  try {
    const r = await trpc.corps.report.mutate({ messageId: Number(params.messageId), reason: params.reason });
    return ok(r, "Report filed — a moderator will review it.");
  } catch (err: any) {
    return fail(err, "Failed to file the report");
  }
}

// ---------------------------------------------------------------------------
// Feed — player announcements (the composer + the report button)
// ---------------------------------------------------------------------------

/**
 * Everything the composer needs to render honestly: the fee, the level gate,
 * this cycle's budget and the FIRST reason posting is refused. The rules live
 * on the server — the composer only ever displays what it is told.
 */
/** Report a Galaxy post (comms-hub v0.3 §5): same moderation queue as corp chat; three reporters auto-hide. */
export async function chatReport(params: { messageId: number; reason: string }): Promise<any> {
  try {
    return ok(await trpc.chat.report.mutate({ messageId: params.messageId, reason: params.reason }), "Report filed — a moderator will review it.");
  } catch (err: any) {
    return fail(err, "Failed to file the report");
  }
}

/** Galaxy post (comms-hub v0.3 §3) — free; the server refuses with the reason and, on a rate refusal, the seconds to wait. */
export async function chatPost(params: { body: string }): Promise<any> {
  try {
    return ok(await trpc.chat.post.mutate({ body: params.body }), "Posted to the galaxy.");
  } catch (err: any) {
    return fail(err, "Failed to post to the galaxy");
  }
}

/**
 * Toggle one of the five reactions on a feed story. The server answers with
 * the WHOLE post-toggle truth for that item (every count + my own set), so
 * the screen patches one item and never refetches the page.
 */
export async function feedToggleReaction(params: { eventId: string | number; reactionType: string }): Promise<any> {
  try {
    const r = await trpc.feed.toggleReaction.mutate({
      eventId: Number(params.eventId),
      reactionType: params.reactionType as never,
    });
    return ok(r);
  } catch (err: any) {
    return fail(err, "Failed to register the reaction");
  }
}

export async function feedReportAnnouncement(params: { eventId: string | number; reason: string }): Promise<any> {
  try {
    const r = await trpc.feed.reportAnnouncement.mutate({ eventId: Number(params.eventId), reason: params.reason });
    return ok(r, "Report filed — a moderator will review it.");
  } catch (err: any) {
    return fail(err, "Failed to file the report");
  }
}

// ---------------------------------------------------------------------------
// Ship
// ---------------------------------------------------------------------------

export async function shipListOwned(): Promise<any> {
  try {
    const r = await trpc.ship.garage.query();
    return ok({
      ships: (r.ships as AnyRec[]).map((s) => ({
        id: s.id,
        name: s.name,
        classKey: s.classKey,
        // v2.0.3: real catalog name + tier from the wire (were classKey / hardcoded 1).
        className: s.className ?? s.classKey,
        tier: s.tier ?? 1,
        active: s.active,
        status: "ACTIVE", // disabled state removed (hull spec §4)
        shields: s.shields,
        fighters: s.fighters,
        torps: s.torps,
        holds: s.holds,
        hull: s.hull,
        maxHull: s.maxStats?.hull ?? s.hull,
        // v2.0.4: real economics from the wire — purchasePrice is null on rows
        // predating the column (HangarPanel renders "Paid —"), tradeInValue is
        // the exact sellShip quote.
        purchasePrice: s.purchasePrice ?? null,
        currentValue: s.tradeInValue ?? 0,
      })),
    });
  } catch (err: any) {
    return fail(err, "Failed to list ships");
  }
}

export async function shipSwitchActive(params: { shipId: string; moveCargo?: boolean }): Promise<any> {
  try {
    // #380 hull-swap bay: moveCargo only rides when asked (a plain switch is unchanged).
    const ship = (await trpc.ship.switch.mutate({
      shipId: params.shipId,
      ...(params.moveCargo ? { moveCargo: true } : {}),
    })) as AnyRec;
    return ok({ ship, cargoMovedUnits: ship.cargoMovedUnits ?? null });
  } catch (err: any) {
    return fail(err, "Could not switch ship");
  }
}

export async function shipSell(params: { shipId: string }): Promise<any> {
  try {
    const r = await trpc.ship.sellShip.mutate({ shipId: params.shipId });
    return ok({ saleValue: r.creditsReceived, credits: r.player.credits });
  } catch (err: any) {
    return fail(err, "Could not sell ship");
  }
}

export async function shipPurchase(params: { portId: string; shipClassKey: string; keepOldHull?: boolean }): Promise<any> {
  try {
    const r = await trpc.ship.buy.mutate({
      classKey: params.shipClassKey,
      // #349: false/omitted = trade the old hull in against the price.
      ...(params.keepOldHull !== undefined ? { keepOldHull: params.keepOldHull } : {}),
    });
    // StarportScreen reads transaction.cargoLost as a SIBLING of data; swap is
    // the server's hull-swap receipt (trade-in / refit / net, #349/#350).
    return {
      ...ok({ ship: r.ship, credits: r.player.credits, swap: r.swap ?? null }),
      transaction: { cargoLost: r.cargoLostUnits },
    };
  } catch (err: any) {
    return fail(err, "Unable to purchase ship");
  }
}

export async function shipUpgrade(params: {
  shipId: string;
  stat: "holds" | "shields" | "fighters" | "torps";
  /** Target tier after the purchase (#587). Omit = next rung only. */
  toTier?: number;
}): Promise<any> {
  try {
    const r = await trpc.ship.upgrade.mutate({
      stat: params.stat,
      ...(params.toTier !== undefined ? { toTier: params.toTier } : {}),
    });
    return ok({ tier: r.tier, gain: r.gain, cost: r.cost, credits: r.player.credits });
  } catch (err: any) {
    return fail(err, "Unable to complete upgrade");
  }
}

/**
 * pg-only: the tech hub storefront, server-evaluated (rows, costs, level and
 * faction gates, installed flags). Legacy seasons render their local list.
 */
export async function techhubGetCatalog(): Promise<any> {
  try {
    const r = await trpc.ship.techhub.query();
    return ok({ playerLevel: r.playerLevel, modules: r.modules });
  } catch (err: any) {
    return fail(err, "Failed to load the tech hub catalog");
  }
}

export async function techhubInstall(params: { portId: string; upgradeId: string }): Promise<any> {
  try {
    const r = (await trpc.ship.installModule.mutate({ moduleKey: params.upgradeId })) as AnyRec;
    return ok({ cost: r.cost, credits: r.player?.credits, ship: r.ship }, "Upgrade installed");
  } catch (err: any) {
    return fail(err, "Unable to install upgrade");
  }
}

export async function repairShip(params: { repairType: "field_kit" | "tow" | "shipyard"; targetShipId?: string; starportId?: string }): Promise<any> {
  try {
    const r = await trpc.ship.repair.mutate();
    // v2.0.7: real per-stat deltas from the wire (hull included) — the
    // RepairCompleteModal was always claiming "already at full strength".
    return ok({ cost: r.cost, totalCost: r.cost, usedBank: false, bankFee: 0, repaired: r.repaired });
  } catch (err: any) {
    return fail(err, "Unable to repair ship");
  }
}

async function installDrivePg(
  drive: "warp" | "starnav" | "tesseract",
  fallback: string,
  toLevel?: number
): Promise<any> {
  try {
    const r = await trpc.ship.installDrive.mutate({
      drive,
      ...(toLevel !== undefined ? { toLevel } : {}),
    });
    return ok({ level: r.level, cost: r.cost });
  } catch (err: any) {
    return fail(err, fallback);
  }
}

export async function shipInstallWarpDrive(params?: { toLevel?: number }): Promise<any> {
  return installDrivePg("warp", "Unable to install warp drive", params?.toLevel);
}

export async function shipUpgradeWarpDrive(params?: { toLevel?: number }): Promise<any> {
  return installDrivePg("warp", "Unable to upgrade warp drive", params?.toLevel);
}

export async function shipInstallStarNav(params?: { toLevel?: number }): Promise<any> {
  return installDrivePg("starnav", "Unable to install StarNav", params?.toLevel);
}

export async function shipUpgradeStarNav(params?: { toLevel?: number }): Promise<any> {
  return installDrivePg("starnav", "Unable to upgrade StarNav", params?.toLevel);
}

export async function shipInstallTesseract(): Promise<any> {
  return installDrivePg("tesseract", "Unable to install tesseract drive");
}

// ---------------------------------------------------------------------------
// Planets
// ---------------------------------------------------------------------------

export async function planetClaim(params: { planetId: string }): Promise<any> {
  try {
    const r = await trpc.planets.claim.mutate({ planetId: params.planetId });
    return ok({ planet: r.planet, credits: r.player.credits });
  } catch (err: any) {
    return fail(err, "Failed to claim planet");
  }
}

export async function planetLand(params: { planetId: string }): Promise<any> {
  try {
    await trpc.planets.land.mutate({ planetId: params.planetId });
    return ok({ landed: true });
  } catch (err: any) {
    return fail(err, "Could not land");
  }
}

export async function planetLaunch(): Promise<any> {
  try {
    await trpc.planets.launch.mutate();
    return ok({ launched: true });
  } catch (err: any) {
    return fail(err, "Could not launch");
  }
}

export async function planetDeposit(params: { planetId: string; commodity: "fuel" | "organics" | "equipment"; quantity: number }): Promise<any> {
  try {
    const r = await trpc.planets.storage.mutate({
      planetId: params.planetId,
      commodity: params.commodity,
      units: params.quantity,
      direction: "deposit",
    });
    return ok({ planet: r.planet, cargo: r.cargo });
  } catch (err: any) {
    return fail(err, "Failed to deposit cargo");
  }
}

export async function planetWithdraw(params: { planetId: string; commodity: "fuel" | "organics" | "equipment"; quantity: number }): Promise<any> {
  try {
    const r = await trpc.planets.storage.mutate({
      planetId: params.planetId,
      commodity: params.commodity,
      units: params.quantity,
      direction: "withdraw",
    });
    return ok({ planet: r.planet, cargo: r.cargo });
  } catch (err: any) {
    return fail(err, "Failed to withdraw cargo");
  }
}

export async function planetUpgradeStructure(params: {
  planetId: string;
  structureType: "warehouse" | "habitat" | "factory" | "shield" | "barracks" | "citadel";
  /** Target level after the build (#587). Omit = next level only. */
  toLevel?: number;
}): Promise<any> {
  try {
    const r = await trpc.planets.build.mutate({
      planetId: params.planetId,
      structure: params.structureType,
      ...(params.toLevel !== undefined ? { toLevel: params.toLevel } : {}),
    });
    return ok({ newLevel: r.level, cost: r.cost, credits: r.player.credits });
  } catch (err: any) {
    return fail(err, "Failed to upgrade structure");
  }
}

/**
 * Planet detail through the seam (walkthrough item 22). pg planets.info is
 * mapped to the legacy PlanetData shape the mega-screen consumes:
 * critical-path fields exact (ownership/access, garrison EXACT count + cap,
 * truce, structures + backend upgrade costs, storage), decorative fields
 * default-safe. sectorId is the bare pg sector number — it matches
 * getShipScreenData's ship.currentSectorId so the co-location check holds.
 */
/** Owned-planet inventory (My Planets / Corp Planets cards) through the seam. */
export async function planetGetOwned(params: { scope: "player" | "corp" }): Promise<any> {
  try {
    const rows = (await trpc.planets.mine.query({ scope: params.scope })) as AnyRec[];
    return ok({
      planets: rows.map((p) => {
        const storage = p.storage ?? {};
        return {
          id: p.id,
          name: p.name,
          sectorId: String(p.sectorNumber),
          sectorNumber: p.sectorNumber,
          structures: { warehouse: 0, habitat: 0, factory: 0, shield: 0, ...(p.structures ?? {}) },
          garrison: { fighters: p.garrison ?? 0, fightersCap: p.garrisonCap ?? 0 },
          population: p.population ?? 0,
          populationCap: p.populationCap ?? 0,
          storage: { fuel: storage.fuel ?? 0, organics: storage.organics ?? 0, equipment: storage.equipment ?? 0 },
          storageTotal: p.storageUsed ?? 0,
          storageCap: p.storageCap ?? 0,
          truceUntil: p.truceUntil ?? undefined,
          // #584 — viewer visit for Corp Planets list tint (+ corp buoy Warp).
          visited: p.visited === true,
        };
      }),
    });
  } catch (err: any) {
    return fail(err, "Unable to load your planets");
  }
}

export async function planetGetInfo(params: { planetId: string }): Promise<any> {
  try {
    const p = (await trpc.planets.info.query({ planetId: params.planetId })) as AnyRec;
    const storage = p.storage ?? {};
    // Auto-collect (2026-09-22): the per-cycle RATE comes from the server's
    // production block (planet's current state) — never re-derived here.
    const production = (p.production ?? null) as AnyRec | null;
    const output = (production?.perCycle ?? {}) as AnyRec;
    const cyclesPerDay = production?.cyclesPerDay ?? 0;
    const canManage = !!p.isOwner || !!p.isCorpMember;
    return ok({
      planetId: p.id,
      id: p.id,
      name: p.name,
      sectorId: String(p.sectorNumber),
      ownerId: p.ownerPlayerId ?? undefined,
      ownerName: p.ownerHandle ?? undefined,
      corpId: p.ownerCorpId ?? undefined,
      corpName: p.ownerCorpName ?? undefined,
      population: p.population,
      populationCap: p.populationCap,
      storage: { fuel: storage.fuel ?? 0, organics: storage.organics ?? 0, equipment: storage.equipment ?? 0 },
      storageCap: p.storageCap,
      // Legacy shape carries every structure key — fresh pg claims are {}.
      structures: { warehouse: 0, habitat: 0, factory: 0, shield: 0, barracks: 0, citadel: 0, ...(p.structures ?? {}) },
      garrison: { fighters: p.garrison ?? 0, fightersCap: p.garrisonCap ?? 0 },
      truceUntil: p.truceUntil ?? undefined,
      canManage,
      canAccess: canManage,
      territory: p.territory,
      claimBlockedReason: p.claimBlockedReason ?? undefined,
      claimAlignmentReward: p.claimAlignmentReward ?? 0,
      claimCost: p.claimCost,
      nextUpgradeCosts: p.nextUpgradeCosts ?? {},
      // #587 — multi-level jump ladder (optional on older servers).
      structureUpgradeLadders: p.structureUpgradeLadders ?? {},
      productionReady: p.productionReady,
      nextTick: p.nextTick ?? undefined,
      dailyOutput: {
        fuel: output.fuel ?? 0,
        organics: output.organics ?? 0,
        equipment: output.equipment ?? 0,
        perDay: {
          fuel: (output.fuel ?? 0) * cyclesPerDay,
          organics: (output.organics ?? 0) * cyclesPerDay,
          equipment: (output.equipment ?? 0) * cyclesPerDay,
        },
      },
      production,
      exportIncomePerTick: production?.exportCreditsPerCycle ?? 0,
      exportIncomePerDay: (production?.exportCreditsPerCycle ?? 0) * cyclesPerDay,
      starbase: { built: !!p.isStarbase },
      // Config numbers on the wire (v2.0.7 #3) — no client mirrors.
      starbaseCost: p.starbaseCost,
      structureMaxLevel: p.structureMaxLevel,
      // #378: the real build cap + per-level captain gates (levels 6–8). Older servers omit both.
      structureLevelCap: p.structureLevelCap ?? p.structureMaxLevel,
      structureLevelGates: p.structureLevelGates ?? [],
      // Corp storage-policy honesty (#8): what THIS caller may do.
      storageDeposit: p.storagePolicy?.deposit ?? canManage,
      storageWithdraw: p.storagePolicy?.withdraw ?? canManage,
      // Corp garrison rights (#409): deploy is open to corpmates, withdraw is policy-gated.
      garrisonDeploy: p.garrisonPolicy?.deploy ?? !!p.isOwner,
      garrisonWithdraw: p.garrisonPolicy?.withdraw ?? !!p.isOwner,
      viewerLandedHere: !!p.viewerLandedHere,
      attackable: !!p.attackable,
      // Planetary minelaying rules (spec §7) — costs, caps, live sector mine
      // count and the ONE blocking reason. Legacy has no equivalent, so the
      // card simply does not render there.
      mineLayRules: p.mineLayRules ?? null,
      // Planet armory (#376) — owner/corp only; null hides the card.
      armory: p.armory ?? null,
      // Trading post presence + season-insignia postTitle ("«name» — Imperial Charter").
      tradingPostId: p.tradingPost?.id ?? null,
      tradingPostLevel: p.tradingPost?.level ?? 0,
      tradingPostName: p.tradingPost?.displayName ?? null,
      tradingPostTitle: p.tradingPost?.postTitle ?? null,
      tradingPostStock: p.tradingPost
        ? {
            fuel: p.tradingPost.stock?.fuel ?? 0,
            organics: p.tradingPost.stock?.organics ?? 0,
            equipment: p.tradingPost.stock?.equipment ?? 0,
          }
        : null,
      // Auto-restock (gap #41) gave the shelves a real per-commodity ceiling:
      // `stockCapPerLevel × level`. It was hardcoded null while stock was
      // uncapped, which left the "/cap" reading permanently hidden.
      tradingPostStockCap:
        p.tradingPost && p.tradingPostRules?.stockCapPerLevel
          ? (() => {
              const cap = p.tradingPostRules.stockCapPerLevel * (p.tradingPost.level ?? 1);
              return { fuel: cap, organics: cap, equipment: cap };
            })()
          : null,
      tradingPostAccrued: p.tradingPost?.accruedCredits ?? null,
      tradingPostLocalPort: p.tradingPost?.localPort ?? null,
      // #353: payback on every build button (owner/corp only; server-computed).
      payback: p.payback ?? null,
      // pg level economics from the wire rules (jobs TRADING_POST): level 1
      // costs buildCost, level n costs upgradeCostPerLevel × (n−1). No XP
      // gates, no stock caps on pg.
      tradingPostRules: p.tradingPostRules ?? null,
      // Rob gating for THIS caller (v2.0.13) — the planet screen's "Rob the
      // Till" control renders straight off it, mirroring no constant.
      tradingPostRobRules: p.tradingPostRobRules ?? null,
      tradingPostLevels: p.tradingPostRules
        ? Array.from({ length: p.tradingPostRules.maxLevel }, (_, i) => ({
            level: i + 1,
            buildCost: i === 0 ? p.tradingPostRules.buildCost : p.tradingPostRules.upgradeCostPerLevel * i,
            xpRequired: 0,
            stockCap: p.tradingPostRules.stockCapPerLevel ? p.tradingPostRules.stockCapPerLevel * (i + 1) : null,
            discountPct: Math.round((1 - p.tradingPostRules.priceFactor) * 100) / 100,
            unitsPerTick: p.tradingPostRules.unitsPerTickPerLevel * (i + 1),
          }))
        : [],
    });
  } catch (err: any) {
    return fail(err, "Failed to load planet data");
  }
}

/**
 * Colonize (item 24): deploy Mining Workers from inventory into the planet's
 * population, 1-for-1, 0 turns — clamped at populationCap (excess stays aboard).
 */
export async function planetColonize(params: { planetId: string; workerCount: number }): Promise<any> {
  try {
    const r = (await trpc.planets.colonize.mutate({ planetId: params.planetId, workers: Number(params.workerCount) })) as AnyRec;
    return ok({
      deployed: { workers: r.deployed },
      newPopulation: r.planet?.population,
      populationCap: r.planet?.populationCap,
      inventory: r.inventory,
    });
  } catch (err: any) {
    return fail(err, "Unable to colonize planet");
  }
}

/** Raid an enemy planet — pg result mapped to the legacy attack-modal fields. */
export async function planetAttack(params: { planetId: string }): Promise<any> {
  try {
    const r = (await trpc.planets.attack.mutate({ planetId: params.planetId })) as AnyRec;
    const loot: AnyRec = r.loot ?? {};
    const lootParts = Object.entries(loot)
      .filter(([, units]) => Number(units) > 0)
      .map(([commodity, units]) => `${units} ${commodity}`);
    if (r.lootCredits > 0) lootParts.push(`${Number(r.lootCredits).toLocaleString()} credits`);
    const lossParts: string[] = [];
    if (r.losses?.fighters > 0) lossParts.push(`${r.losses.fighters} fighters`);
    if (r.losses?.shields > 0) lossParts.push(`${r.losses.shields} shields`);
    if (r.losses?.hullDamage > 0) lossParts.push(`${r.losses.hullDamage} hull`);
    return ok({
      attackerWins: r.won,
      winProb: r.winProbability,
      stolenCargo: { fuel: loot.fuel ?? 0, organics: loot.organics ?? 0, equipment: loot.equipment ?? 0 },
      stolenCredits: r.lootCredits ?? 0,
      garrisonBefore: r.garrisonBefore,
      garrisonAfter: r.garrison,
      capturable: !!r.capturable,
      lootSummary: lootParts.length > 0 ? lootParts.join(", ") : "nothing",
      attritionSummary: lossParts.length > 0 ? lossParts.join(", ") : "none",
      hullDamage: r.losses?.hullDamage ?? 0,
      shipDestroyed: !!r.shipDestroyed,
    });
  } catch (err: any) {
    return fail(err, "Failed to attack planet");
  }
}

/** Capture a garrison-0 planet — everything on it transfers intact. */
export async function planetCapture(params: { planetId: string }): Promise<any> {
  try {
    const r = (await trpc.planets.capture.mutate({ planetId: params.planetId })) as AnyRec;
    // Derive the truce length from the server timestamp — no config mirror.
    const truceHours = r.truceUntil ? Math.round((new Date(r.truceUntil).getTime() - Date.now()) / 3600_000) : undefined;
    return ok({
      planetId: r.planet?.id,
      newOwnerId: r.player?.id,
      previousOwnerId: r.previousOwnerId,
      previousOwnerName: undefined, // pg keeps handles out of the mutation payload; the toast degrades gracefully
      truceUntil: r.truceUntil,
      truceHours,
      launchedShips: r.launchedShips ?? 0,
    });
  } catch (err: any) {
    return fail(err, "Failed to capture planet");
  }
}

/** Garrison staffing through the seam (v2.0.7 #2) — pg rides items.garrison. */
export async function planetGarrison(params: { planetId: string; fighterCount: number }): Promise<any> {
  try {
    const r = await trpc.items.garrison.mutate({ planetId: params.planetId, quantity: Number(params.fighterCount), direction: "deploy" });
    return ok({ garrison: r.garrison, inventory: r.inventory });
  } catch (err: any) {
    return fail(err, "Could not deploy garrison");
  }
}

export async function planetGarrisonWithdraw(params: { planetId: string; fighterCount: number }): Promise<any> {
  try {
    const r = await trpc.items.garrison.mutate({ planetId: params.planetId, quantity: Number(params.fighterCount), direction: "withdraw" });
    return ok({ garrison: r.garrison, inventory: r.inventory });
  } catch (err: any) {
    return fail(err, "Could not withdraw garrison");
  }
}

/**
 * Planetary minelaying (planet-sector-defense spec §7). Converts garrison
 * fighters + credits into ordinary catalog mines in the planet's own sector.
 * The screen hides the control when `mineLayRules` is absent rather than
 * offering a button that cannot work.
 */
export async function planetLayMines(params: { planetId: string; mines: number }): Promise<any> {
  try {
    const r = await trpc.planets.layMines.mutate({ planetId: params.planetId, mines: Number(params.mines) });
    return ok({
      mines: r.mines,
      fightersSpent: r.fightersSpent,
      creditsSpent: r.creditsSpent,
      garrison: r.garrison,
      sectorMines: r.sectorMines,
      credits: r.player.credits,
    });
  } catch (err: any) {
    return fail(err, "Could not lay mines");
  }
}

/**
 * Planet armory (#376): load barracks-built torpedoes and garrison fighters
 * above the standing reserve onto the landed ship. Quantities clamp server-side
 * to what actually fits, so "as many as possible" is just a large number.
 */
export async function planetLoadArmory(params: { planetId: string; fighters: number; torps: number }): Promise<any> {
  try {
    const r = await trpc.planets.loadArmory.mutate({
      planetId: params.planetId,
      fighters: Math.max(0, Math.floor(Number(params.fighters) || 0)),
      torps: Math.max(0, Math.floor(Number(params.torps) || 0)),
    });
    return ok({ loaded: r.loaded, ship: r.ship, garrison: r.garrison, armoryTorps: r.armoryTorps, turns: r.player.turns });
  } catch (err: any) {
    return fail(err, "Could not load from the armory");
  }
}

/** Starbase capstone build through the seam (v2.0.7 #3). */
export async function planetBuildStarbase(params: { planetId: string }): Promise<any> {
  try {
    const r = await trpc.planets.buildStarbase.mutate({ planetId: params.planetId });
    return ok({ planet: r.planet, credits: r.player.credits });
  } catch (err: any) {
    return fail(err, "Could not build Starbase");
  }
}

/** Owner-only planet rename through the seam (v2.0.7 #5 — pg backend NEW). */
export async function planetRename(params: { planetId: string; name: string }): Promise<any> {
  try {
    const r = await trpc.planets.rename.mutate({ planetId: params.planetId, name: params.name });
    return ok({ name: r.name });
  } catch (err: any) {
    return fail(err, "Failed to rename planet");
  }
}

/** B3 corp-internal planet transfer (v2.0.7 #7 — UI NEW; pg-only surface). */
export async function planetTransfer(params: { planetId: string; targetPlayerId: string }): Promise<any> {
  try {
    await trpc.planets.transfer.mutate({ planetId: params.planetId, targetPlayerId: params.targetPlayerId });
    return ok({ transferred: true });
  } catch (err: any) {
    return fail(err, "Could not transfer planet");
  }
}

// ---------------------------------------------------------------------------
// Trading posts (v2.0.7 #4) — build / upgrade / refill / collect cross the seam.
// ---------------------------------------------------------------------------

export async function planetBuildTradingPost(params: { planetId: string }): Promise<any> {
  try {
    const r = await trpc.tradingPosts.build.mutate({ planetId: params.planetId });
    return ok({ postId: r.postId, credits: r.player.credits, message: "Your Trading Post is open for business!" });
  } catch (err: any) {
    return fail(err, "Could not build Trading Post");
  }
}

export async function planetUpgradeTradingPost(params: { planetId: string }): Promise<any> {
  try {
    const r = await trpc.tradingPosts.upgrade.mutate({ planetId: params.planetId });
    return ok({ level: r.level, cost: r.cost, credits: r.player.credits, message: `Trading Post upgraded to Level ${r.level}!` });
  } catch (err: any) {
    return fail(err, "Upgrade failed");
  }
}

/** pg refills are per-commodity from planet storage; legacy refilled everything. */
export async function planetRefillTradingPost(params: { planetId: string; commodity?: "fuel" | "organics" | "equipment"; units?: number }): Promise<any> {
  if (!params.commodity || !params.units || params.units <= 0) return fail(null, "Pick a commodity and how many units to move");
  try {
    const r = await trpc.tradingPosts.refill.mutate({ planetId: params.planetId, commodity: params.commodity, units: Number(params.units) });
    return ok({ stock: r.stock, message: `${params.units} ${params.commodity} moved to the sale counter.` });
  } catch (err: any) {
    return fail(err, "Refill failed");
  }
}

/** Owner empties the till into the wallet (pg-only — legacy paid out at sale time). */
export async function planetCollectTradingPost(params: { planetId: string }): Promise<any> {
  try {
    const r = await trpc.tradingPosts.collect.mutate({ planetId: params.planetId });
    return ok({ collected: r.collected, credits: r.player.credits });
  } catch (err: any) {
    return fail(err, "Could not collect the till");
  }
}

/**
 * What a visiting captain can buy off a post's shelves, and the price. The
 * `localPortPrice` line is the comparison that makes the shop legible: a post
 * undercuts the port in its own sector at baseline, and the server proves it
 * cannot be flipped back to that port for profit.
 */
export async function tradingPostShelf(params: { planetId: string }): Promise<any> {
  try {
    // Holds ride along for the same reason the port screen fetches them: a
    // shop with no idea how much room is left can only offer a "Max" the
    // server rejects. Failure here degrades the sizing, never the shelf.
    const [r, ship] = await Promise.all([
      trpc.tradingPosts.shelf.query({ planetId: params.planetId }),
      trpc.screens.ship.query().catch(() => null),
    ]);
    const s = ship as AnyRec | null;
    return ok({
      postId: r.postId,
      planetId: r.planetId,
      planetName: r.planetName,
      level: r.level,
      ownerHandle: r.ownerHandle,
      mine: r.mine,
      items: r.items.map((i) => ({
        commodity: i.commodity,
        units: i.units,
        unitPrice: i.unitPrice,
        localPortPrice: i.localPortPrice,
        volumePerUnit: i.volumePerUnit,
      })),
      shipHolds: s ? { max: s.cargoCapacity ?? 0, used: s.cargoUsed ?? 0 } : null,
    });
  } catch (err: any) {
    return fail(err, "Could not read the shelves");
  }
}

/** Buy off a post's shelves; the credits land in the owner's till. */
export async function tradingPostBuy(params: {
  planetId: string;
  commodity: string;
  units: number;
}): Promise<any> {
  try {
    const r = await trpc.tradingPosts.buy.mutate(params);
    return ok({
      unitPrice: r.unitPrice,
      units: r.units,
      total: r.total,
      remainingStock: r.remainingStock,
      planetName: r.planetName,
      credits: r.player.credits,
    });
  } catch (err: any) {
    return fail(err, "Could not buy from the post");
  }
}

// ---------------------------------------------------------------------------
// Starbase — vaults + corp ship pool (walkthrough item 23)
// ---------------------------------------------------------------------------

/**
 * pg-only starbase read model: vault balances (owner), consumables catalog,
 * pool listing (corp members). Legacy screens read vault data off
 * planetGetInfo instead, so the legacy branch is never called.
 */
export async function starbaseGetInfo(params: { planetId: string }): Promise<any> {
  try {
    const r = await trpc.starbase.info.query({ planetId: params.planetId });
    return ok(r);
  } catch (err: any) {
    return fail(err, "Failed to load starbase data");
  }
}

/** Vault ops through the seam — the legacy action vocabulary maps onto starbase.vaultDeposit/Withdraw. */
export async function planetStarbaseVault(params: {
  planetId: string;
  action: "depositCredits" | "withdrawCredits" | "depositItem" | "withdrawItem";
  amount: number;
  itemKey?: string;
}): Promise<any> {
  try {
    const isItem = params.action === "depositItem" || params.action === "withdrawItem";
    const input = { planetId: params.planetId, amount: params.amount, ...(isItem ? { itemKey: params.itemKey! } : {}) };
    const deposit = params.action === "depositCredits" || params.action === "depositItem";
    const r = deposit ? await trpc.starbase.vaultDeposit.mutate(input) : await trpc.starbase.vaultWithdraw.mutate(input);
    return ok({ vault: r.vault, credits: r.player.credits, inventory: r.inventory });
  } catch (err: any) {
    return fail(err, "Vault operation failed");
  }
}

/** Pool listing. pg pools are per-starbase, so pg needs the planetId (legacy ignores it). */
export async function corpsGetPooledShips(params?: { planetId?: string }): Promise<any> {
  if (!params?.planetId) return fail(null, "Missing planetId");
  try {
    const r = await trpc.starbase.info.query({ planetId: params.planetId });
    return ok({
      ships: (r.pool ?? []).map((s) => ({
        poolId: s.id,
        name: s.name,
        className: s.className,
        tier: s.tier,
        shields: s.shields,
        fighters: s.fighters,
        torps: s.torps,
        holds: s.holds,
        donorName: s.donorHandle,
      })),
    });
  } catch (err: any) {
    return fail(err, "Failed to load the ship pool");
  }
}

export async function corpsDonateShip(params: { shipId: string; planetId: string }): Promise<any> {
  try {
    const r = await trpc.starbase.donateShip.mutate({ planetId: params.planetId, shipId: params.shipId });
    return ok({ pooled: r.pooled });
  } catch (err: any) {
    return fail(err, "Could not donate ship");
  }
}

export async function corpsClaimShip(params: { poolId: string; planetId: string }): Promise<any> {
  try {
    const r = await trpc.starbase.claimShip.mutate({ planetId: params.planetId, pooledShipId: params.poolId });
    return ok({ ship: r.ship });
  } catch (err: any) {
    return fail(err, "Could not claim ship");
  }
}

// ---------------------------------------------------------------------------
// Corp browse/manage + port services (smoke-test finding #8): ShipScreen and
// PortContext called these callables directly, so every corp/port button died
// the moment a pg season was active. Same seam pattern as everything above.
// ---------------------------------------------------------------------------

export async function corpsList(_params?: AnyRec): Promise<any> {
  try {
    const rows = (await trpc.corps.list.query()) as AnyRec[];
    return ok({
      corporations: rows.map((c) => ({
        corpId: c.id,
        name: c.name,
        // Real banner alignment (v2.0.7, display-only — mechanics pending
        // owner-approved spec) shown capitalized like the legacy labels.
        alignment: toDisplayAlignment(c.alignment),
        memberCount: c.memberCount,
        maxMembers: c.memberCap,
        leaderName: c.leaderName ?? "",
        hasOpenings: c.memberCount < c.memberCap,
        bankBalance: c.bankCredits ?? 0,
        joinPolicy: c.joinPolicy,
        // The viewer's own join request (server truth): pending | rejected |
        // null. Anything else on the wire reads as "no request" — never as
        // pending, which is the label that used to stick on the device.
        myRequest: c.myRequest === "pending" || c.myRequest === "rejected" ? c.myRequest : null,
      })),
      total: rows.length,
      hasMore: false,
    });
  } catch (err: any) {
    return fail(err, "Unable to load corporations");
  }
}

/**
 * Gap #26 — the foreign-corp read-through. Public face only: the server
 * withholds treasury, policies, notice, ledger and pending requests.
 */
export async function corpsProfile(params: { corpId: string }): Promise<any> {
  try {
    const p = (await trpc.corps.profile.query({ corpId: params.corpId })) as AnyRec;
    return ok({
      profile: {
        ...p,
        alignment: toDisplayAlignment(p.alignment),
        members: (p.members ?? []).map((m: AnyRec) => ({
          playerId: m.playerId,
          handle: m.handle,
          role: m.role === 'leader' ? 'Leader' : m.role === 'officer' ? 'Officer' : 'Member',
          joinedAt: m.joinedAt,
        })),
      },
    });
  } catch (err: any) {
    return fail(err, "Unable to load that corporation");
  }
}

/** Gap #27 — the member-visible corp ledger (newest first, keyset-paged). */
export async function corpsLedger(params: { corpId: string; limit?: number; cursor?: number }): Promise<any> {
  try {
    const r = (await trpc.corps.ledger.query({
      corpId: params.corpId,
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
    })) as AnyRec;
    return ok({ entries: r.entries ?? [], nextCursor: r.nextCursor ?? null });
  } catch (err: any) {
    return fail(err, "Unable to load the corporation ledger");
  }
}

export async function corpsGetInvites(): Promise<any> {
  try {
    const rows = (await trpc.corps.invites.query()) as AnyRec[];
    return ok({ invites: rows.map((i) => ({ corpId: i.corpId, corpName: i.corpName, invitedAt: i.invitedAt })) });
  } catch (err: any) {
    return fail(err, "Unable to load invitations");
  }
}

export async function corpsJoin(params: { corpId: string }): Promise<any> {
  try {
    const r = (await trpc.corps.join.mutate({ corpId: params.corpId })) as AnyRec;
    // Callers MUST branch on `joined` — `ok` only means the call landed; a
    // request-policy door answers ok + requested (the 2026-09-29 "joined but
    // not in a corp" bug was an invite Accept that read ok as joined).
    return ok({
      joined: r.joined === true,
      requested: r.requested === true,
      ...(r.requested ? { message: "Your request is awaiting approval by a Leader or Officer." } : {}),
    });
  } catch (err: any) {
    return fail(err, "Failed to join corporation");
  }
}

/** pg corps.alignment enum ↔ the legacy capitalized display labels. */
const PG_CORP_ALIGNMENTS = ["federation", "independent", "pirate"] as const;
function toDisplayAlignment(alignment: unknown): string {
  const a = String(alignment ?? "independent");
  return a.charAt(0).toUpperCase() + a.slice(1);
}

export async function corpsCreate(params: { name: string; alignment?: string; joinPolicy?: "open" | "request" | "invite" }): Promise<any> {
  try {
    // The picker sends the legacy display labels — lowercase onto the pg enum
    // (corpCreateInput.alignment); unknown values fall back to the default.
    const alignment = PG_CORP_ALIGNMENTS.find((a) => a === params.alignment?.toLowerCase());
    const r = (await trpc.corps.create.mutate({
      name: params.name,
      ...(alignment ? { alignment } : {}),
      ...(params.joinPolicy ? { joinPolicy: params.joinPolicy } : {}),
    })) as AnyRec;
    return ok({ corp: r.corp });
  } catch (err: any) {
    return fail(err, "Failed to create corporation");
  }
}

/**
 * The banner rules in force + my own alignment (corp alignment spec §3.1),
 * for the create form and the browse list. The ceiling is SERVER-supplied —
 * the client never carries its own copy of the ±300 hostility bucket.
 * Returns null when the feature flag is off, which reads as "banners are
 * cosmetic".
 */
export async function corpsBannerRules(): Promise<CorpBannerRules | null> {
  try {
    const r = (await trpc.corps.bannerRules.query()) as AnyRec;
    if (!r?.enabled) return null;
    return {
      enabled: true,
      joinTolerance: r.joinTolerance,
      myAlignment: r.myAlignment,
      // Capitalized to match the client's display vocabulary — the SERVER
      // decided which banners this record may fly (§3.1 lives in one place).
      allowedBanners: (r.allowedBanners ?? []).map(toDisplayAlignment),
    };
  } catch {
    return null;
  }
}

export interface CorpBannerRules {
  enabled: boolean;
  joinTolerance: number;
  myAlignment: number;
  allowedBanners: string[];
}

/**
 * Corp alignment spec §4.1 — the leader-set banner flip. Leader-only,
 * bank-only fee, 7-day cooldown, blocked by a conflicting port hold, and a
 * name-typed confirm the SERVER validates against the corp's own name. Every
 * one of those rules is enforced server-side; this only carries the intent.
 */
export async function corpsSetAlignment(params: { alignment: string; confirmName: string }): Promise<any> {
  try {
    const alignment = PG_CORP_ALIGNMENTS.find((a) => a === params.alignment?.toLowerCase());
    if (!alignment) return fail(new Error("bad alignment"), "Unknown banner");
    const r = (await trpc.corps.setAlignment.mutate({ alignment, confirmName: params.confirmName })) as AnyRec;
    return ok({ corp: r.corp, fee: r.fee, outOfTolerance: r.outOfTolerance });
  } catch (err: any) {
    return fail(err, "Failed to change the corporation banner");
  }
}

export async function corpsLeave(): Promise<any> {
  try {
    const r = (await trpc.corps.leave.mutate()) as AnyRec;
    return ok({ dissolved: r.dissolved });
  } catch (err: any) {
    return fail(err, "Failed to leave corporation");
  }
}

export async function corpsBank(params: { action: "deposit" | "withdraw"; amount: number }): Promise<any> {
  try {
    const r = (await trpc.corps.bank.mutate({ action: params.action, amount: params.amount })) as AnyRec;
    return ok({ bankBalance: r.corp?.bankCredits ?? 0, credits: r.player?.credits ?? 0 });
  } catch (err: any) {
    return fail(err, `Failed to ${params.action} credits`);
  }
}

/** Legacy multiplexer → the pg per-verb procedures. */
export async function corpsManage(params: AnyRec): Promise<any> {
  try {
    switch (params.action) {
      case "invite": {
        // joined: the target had already asked to join — the invite approved
        // them outright (#1076), so the screen must say "they're in".
        const r = (await trpc.corps.invite.mutate({ targetPlayerId: params.targetPlayerId })) as AnyRec;
        return ok({ sent: r.sent === true, joined: r.joined === true });
      }
      case "handleRequest": {
        const r = (await trpc.corps.handleRequest.mutate({
          targetPlayerId: params.targetPlayerId,
          decision: params.decision,
        })) as AnyRec;
        return ok({ joined: r.joined === true });
      }
      case "kick": {
        await trpc.corps.kick.mutate({ targetPlayerId: params.targetPlayerId });
        return ok({});
      }
      case "promote":
      case "demote":
      case "transferLeadership": {
        await trpc.corps.setRole.mutate({ targetPlayerId: params.targetPlayerId, action: params.action });
        return ok({});
      }
      case "setJoinPolicy": {
        await trpc.corps.settings.mutate({ joinPolicy: params.joinPolicy });
        return ok({});
      }
      case "setPolicies": {
        await trpc.corps.settings.mutate({ policies: params.policies });
        return ok({});
      }
      case "setNotice": {
        const r = (await trpc.corps.setNotice.mutate({ notice: params.noticeText ?? "" })) as AnyRec;
        return ok({ notice: r.notice });
      }
      default:
        return fail(null, `Unsupported corp action: ${String(params.action)}`);
    }
  } catch (err: any) {
    return fail(err, "Corp management action failed");
  }
}

export async function playerSearch(params: { query: string }): Promise<any> {
  try {
    // Search is SUBSTRING now (gap #33), so the server floors the query at 2
    // characters — anything shorter matches the whole roster. Short-circuit
    // here so a half-typed name renders "no matches" instead of a zod error.
    const query = params.query.trim();
    if (query.length < 2) return ok({ players: [] as AnyRec[] });
    const rows = (await trpc.player.search.query({ query })) as AnyRec[];
    // Both id spellings: corp screens read `id`, the bounty board reads `playerId`.
    return ok({ players: rows.map((p) => ({ id: p.id, playerId: p.id, displayName: p.handle, level: p.level })) });
  } catch (err: any) {
    return fail(err, "Player search failed");
  }
}

// ---------------------------------------------------------------------------
// Bounties (conflict spec §7 + item 18 two-step faction claims)
// ---------------------------------------------------------------------------

/** pg unredeemed faction claims come grouped per faction (bounty.board). */
export interface PgClaimGroup {
  faction: "federation" | "pirate";
  total: number;
  count: number;
  registrySector: number | null;
  redeemableHere: boolean;
}

/** #581: one of the caller's faction warrants and where it settles (bounty.board). */
export interface PgPayoff {
  source: "federation" | "pirate_syndicate";
  faction: "federation" | "pirate";
  amount: number;
  registrySector: number | null;
  payableHere: boolean;
}

export async function bountyList(params: Record<string, never> = {}): Promise<any> {
  try {
    const r = (await trpc.bounty.board.query()) as AnyRec;
    return ok({
      bounties: (r.bounties ?? []).map((b: AnyRec) => ({
        id: b.id,
        targetId: b.targetPlayerId,
        targetName: b.targetHandle,
        posterName: b.posterHandle ?? "",
        amount: b.amount,
        postedAt: null,
        expiresAt: b.expiresAt ? Date.parse(b.expiresAt) : null,
        isMyBounty: !!b.postedByMe,
        isOnMe: !!b.onMe,
        source: b.source,
        faction: b.source === "federation" ? "federation" : b.source === "pirate_syndicate" ? "pirate" : undefined,
        /** #373: age-bucketed last sighting (sectorNumber null = trail ends on a planet you haven't found). */
        lastSeen: (b.lastSeen ?? null) as { sectorNumber: number | null; age: string } | null,
        /** #500: arrived somewhere within the hour — no sector until the sighting is an hour old. */
        seenRecently: !!b.seenRecently,
      })),
      totalOnMe: r.totalOnMe ?? 0,
      /** pg extra: the caller's unredeemed registry claims. */
      claims: (r.claims ?? []) as PgClaimGroup[],
      /** #581: the caller's faction warrants + where each settles. Null from older servers. */
      payoffs: (r.payoffs ?? null) as PgPayoff[] | null,
    });
  } catch (err: any) {
    return fail(err, "Failed to load the bounty board");
  }
}

/**
 * Port informants (#374) — pay a port to report who enters its sector for N
 * hours: one named captain, or anyone. The server owns the price sheet.
 */
export async function informantsList(): Promise<any> {
  try {
    const r = (await trpc.intel.informants.query()) as AnyRec;
    return ok({ informants: r.informants ?? [], pricing: r.pricing });
  } catch (err: any) {
    return fail(err, "Unable to reach your informants");
  }
}

export async function informantHire(params: { hours: number; targetPlayerId?: string }): Promise<any> {
  try {
    const r = (await trpc.intel.hireInformant.mutate({
      hours: params.hours,
      ...(params.targetPlayerId ? { targetPlayerId: params.targetPlayerId } : {}),
    })) as AnyRec;
    return ok({ informant: r.informant, credits: r.player?.credits });
  } catch (err: any) {
    return fail(err, "The informant wouldn't take the job");
  }
}

export async function informantDismiss(params: { informantId: string }): Promise<any> {
  try {
    await trpc.intel.dismissInformant.mutate({ informantId: params.informantId });
    return ok({});
  } catch (err: any) {
    return fail(err, "Unable to dismiss that informant");
  }
}

export async function bountyListClaims(params: Record<string, never> = {}): Promise<any> {
  // pg claims ride bountyList (one board query) as per-faction groups.
  return ok({ claims: [] });
}

export async function bountyPost(params: { starportId: string; targetId: string; amount: number }): Promise<any> {
  try {
    const r = (await trpc.bounty.post.mutate({ targetPlayerId: params.targetId, amount: params.amount })) as AnyRec;
    return ok({
      message: `Bounty live on the board — ${params.amount.toLocaleString()} cr (you paid ${Number(r.total).toLocaleString()} cr with the fee).`,
    });
  } catch (err: any) {
    return fail(err, "Failed to post bounty");
  }
}

/** Legacy per-kill claim collection — pg redeems per faction via bountyRedeemClaims. */
export async function bountyCollectClaim(params: { claimId: string; starportId: string }): Promise<any> {
  return fail(null, "Redeem your claims at the faction registry instead.");
}

export async function bountyPayoff(params: { bountyId: string; starportId: string; source?: string }): Promise<any> {
  try {
    const source = params.source === "pirate_syndicate" ? ("pirate_syndicate" as const) : ("federation" as const);
    const r = (await trpc.bounty.payoff.mutate({ source })) as AnyRec;
    return ok({ message: `Paid off ${Number(r.paid).toLocaleString()} cr — your record is clean.` });
  } catch (err: any) {
    return fail(err, "Failed to pay off bounty");
  }
}

/** Redeem ALL of one faction's registry claims in person (pg-only; item 18). */
export async function bountyRedeemClaims(params: { faction: "federation" | "pirate" }): Promise<any> {
  try {
    const r = (await trpc.bounty.redeemClaims.mutate({ faction: params.faction })) as AnyRec;
    return ok({
      paid: r.paid,
      count: r.count,
      message: `${Number(r.paid).toLocaleString()} cr redeemed (${r.count} claim${r.count === 1 ? "" : "s"}).`,
    });
  } catch (err: any) {
    return fail(err, "Failed to redeem claims");
  }
}

export async function portGetServices(params: { portId: string }): Promise<any> {
  try {
    const [port, presence] = await Promise.all([
      trpc.screens.port.query() as Promise<AnyRec>,
      (trpc.live.presence.query() as Promise<AnyRec>).catch(() => ({ players: [] as AnyRec[] })),
    ]);
    // v2.0.7: NO first-port fallback — an unknown id (e.g. a legacy station id)
    // silently bound the caller to the wrong port, so players could trade
    // against a port they never opened. Unknown target = honest failure.
    const local = (port.ports ?? []).find((p: AnyRec) => p.id === params.portId);
    if (!local) return fail(null, "No such port in this sector.");
    return ok({
      port: {
        id: local.id,
        name: local.name,
        archetype: local.archetype,
        tier: local.archetype === "stardock" ? "capital" : "standard",
      },
      services: (local.services ?? [])
        .map((key: string) => PORT_SERVICE_CARDS[key])
        .filter(Boolean)
        .map((card: AnyRec) => ({ ...card, available: true })),
      playersInSector: (presence.players ?? []).length,
      reputationPricing: null,
      reputationMultiplier: 1,
      // pg-only service pricing (v2.0.6): provisions rate/ration + intel cost
      // straight from the season config — the client renders THESE, not the
      // legacy hardcoded mirrors. null on legacy (screens fall back).
      pricing: port.pricing ?? null,
    });
  } catch (err: any) {
    return fail(err, "Unable to load port services");
  }
}

/**
 * Provisions (v2.0.6 — the reported dead callable): pg buys turns via
 * portServices.buyProvisions; `quantity` maps 1:1 to turns. Result carries
 * the legacy field names SuppliesSubScreen reads plus the cycle ration state.
 */
export async function portPurchaseSupplies(params: { portId: string; quantity: number; maxCost?: number }): Promise<any> {
  try {
    // #369: maxCost = the escalating total the player confirmed — the server
    // refuses (PRICE_CHANGED) rather than charge more.
    const r = (await trpc.portServices.buyProvisions.mutate({
      turns: params.quantity,
      ...(params.maxCost !== undefined ? { maxCost: params.maxCost } : {}),
    })) as AnyRec;
    // v2.0.8: the tank clamps at maxTurns and the charge follows delivery —
    // report the turns actually banked, not the turns ordered.
    const granted = Number(r.turnsGranted ?? params.quantity);
    return ok({
      provisionsRestored: granted,
      newTurnsRemaining: r.player?.turns,
      cost: r.cost,
      boughtThisCycle: r.boughtThisCycle,
      ...(granted < params.quantity
        ? { message: `Your tank only had room for ${granted} turn${granted === 1 ? "" : "s"} — you were charged for ${granted}.` }
        : {}),
    });
  } catch (err: any) {
    return fail(err, "Unable to purchase provisions");
  }
}

/**
 * pg intel reveal → the legacy `{intel: [{sectorNumber/sectorNum, poiName,
 * poiType}]}` list the intel screens render.
 *
 * v2.0.14 (gap #37): the server now sends the sector's NAMED points of
 * interest — ports with their archetype, planets, landmarks and wormhole
 * mouths — so one row per POI is emitted with the real name and the POI's own
 * type key. Before this every reveal collapsed to "<region> space", because
 * the payload carried two booleans and nothing else. A sector that genuinely
 * holds nothing still gets one honest deep-space row.
 */
function toLegacyIntel(revealed: AnyRec[] | undefined): AnyRec[] {
  const rows: AnyRec[] = [];
  for (const s of revealed ?? []) {
    // `fed_space` already ends in "space" — the old formatter produced
    // "fed space space". Only regions that don't say it get the suffix.
    const region = String(s.region ?? "").replace(/_/g, " ");
    const regionLabel = region ? (region.endsWith("space") ? region : `${region} space`) : "uncharted space";
    const sectorLabel = s.sectorName ? String(s.sectorName) : regionLabel;
    const pois = (s.pois ?? []) as AnyRec[];
    if (pois.length === 0) {
      rows.push({
        sectorNumber: s.number, // Research screens read sectorNumber…
        sectorNum: s.number, // …the Tavern reads sectorNum. Serve both.
        poiType: "deep_space",
        poiName: sectorLabel,
      });
      continue;
    }
    for (const poi of pois) {
      rows.push({
        sectorNumber: s.number,
        sectorNum: s.number,
        poiType: String(poi.type ?? "anomaly"),
        poiName: String(poi.name ?? sectorLabel),
        /** Where it sits — the screens print this under the POI name. */
        sectorLabel,
      });
    }
  }
  return rows;
}

/**
 * Intel (v2.0.6): ONE pg wrapper (portServices.buyIntel) behind both legacy
 * spellings — port/research terminals and the tavern contact.
 */
export async function portBuyIntel(params: { portId: string }): Promise<any> {
  try {
    const r = (await trpc.portServices.buyIntel.mutate()) as AnyRec;
    return ok({ intel: toLegacyIntel(r.revealed) });
  } catch (err: any) {
    return fail(err, "Unable to access the intel terminal");
  }
}

/**
 * "Buy the visit" (STARNAV §9 Q1a, E11 leg 6): targeted intel — exactly that
 * unvisited sector, at the same intel price. A visited sector answers
 * `code: INTEL_ALREADY_CHARTED_GAME_CODE` (the caller toasts it kindly).
 */
export async function portBuyVisit(params: { sector: number }): Promise<any> {
  try {
    const r = (await trpc.portServices.buyIntel.mutate({ sector: params.sector })) as AnyRec;
    return ok({ revealed: r.revealed ?? [], credits: r.player?.credits });
  } catch (err: any) {
    return fail(err, "Unable to buy that sector's intel");
  }
}

export async function tavernBuyIntel(params: { portId: string }): Promise<any> {
  try {
    const r = (await trpc.portServices.buyIntel.mutate()) as AnyRec;
    return ok({ intel: toLegacyIntel(r.revealed) });
  } catch (err: any) {
    return fail(err, "Unable to purchase intel");
  }
}

/**
 * Tavern mercenaries (mercenaries spec §2) — 2.0 hires a RETINUE contract,
 * not fighters. `quantity` is the legacy shape and is ignored on pg; the
 * tier key is what matters.
 */
export async function tavernHireMercenary(params: { portId: string; quantity: number; tierKey?: string }): Promise<any> {
  if (!params.tierKey) return fail(null, "Pick a retinue tier first.");
  try {
    const r = (await trpc.mercs.hire.mutate({ tierKey: params.tierKey })) as AnyRec;
    return ok({
      ...r,
      message: `${r.contract?.name ?? "Your retinue"} signs on for ${Number(r.fee).toLocaleString()} cr.`,
    });
  } catch (err: any) {
    return fail(err, "Unable to hire a retinue");
  }
}

/** The retinue card: current contract + what this tavern will sign you to. */
export async function mercStatus(): Promise<any> {
  try {
    return ok((await trpc.mercs.status.query()) as AnyRec);
  } catch (err: any) {
    return fail(err, "Unable to read the recruiting board");
  }
}

/** End a contract early — no refund (spec §2.1). */
export async function mercDismiss(): Promise<any> {
  try {
    return ok((await trpc.mercs.dismiss.mutate()) as AnyRec);
  } catch (err: any) {
    return fail(err, "Unable to dismiss your retinue");
  }
}

/** pg contraband keys the smuggling module trades in (spec §2 catalog). */
const PG_CONTRABAND_KEYS = new Set(["stolen_equipment", "illicit_organics", "black_tech"]);

/**
 * Black market buys (v2.0.6): contraband rides smuggling.buy, the two
 * cloaking consumables ride items.buy — the legacy itemIds ARE the pg
 * catalog keys (spec §2 kept them).
 */
export async function blackmarketBuy(params: { portId: string; itemId: string; units: number }): Promise<any> {
  try {
    if (PG_CONTRABAND_KEYS.has(params.itemId)) {
      const r = (await trpc.smuggling.buy.mutate({ key: params.itemId, units: params.units })) as AnyRec;
      return ok({ cost: r.cost, message: `Acquired ${params.units} units — ${Number(r.cost).toLocaleString()} cr, no questions asked.` });
    }
    const r = (await trpc.items.buy.mutate({ key: params.itemId, quantity: params.units })) as AnyRec;
    return ok({ cost: r.cost, message: `${params.units}x added to inventory — ${Number(r.cost).toLocaleString()} cr.` });
  } catch (err: any) {
    return fail(err, "Unable to complete the purchase");
  }
}

/**
 * Contraband lots aboard the active ship — the fence sell card's inventory.
 * With a portId, the §3 sale quote for this sector rides along (real fence
 * prices on the card instead of nothing).
 */
export async function blackmarketCargo(params?: { portId?: string }): Promise<any> {
  try {
    const [s, info] = await Promise.all([
      trpc.screens.ship.query() as Promise<AnyRec>,
      params?.portId
        ? (trpc.trade.port.query({ portId: params.portId }) as Promise<AnyRec>).catch(() => null)
        : Promise.resolve(null),
    ]);
    const max = s.cargoCapacity ?? 0;
    const used = s.cargoUsed ?? 0;
    return ok({
      lots: ((s.cargo ?? []) as AnyRec[])
        .filter((l) => l.contraband && (l.units ?? 0) > 0)
        .map((l) => ({ key: l.commodity, units: l.units })),
      quote: info?.contraband ?? null,
      // #587 — Max fill needs free holds + volumes (contraband keys map to honest volume).
      shipHolds: { max, used, free: Math.max(0, max - used) },
      cargoVolumes: (s.cargoVolumes as Record<string, number> | undefined) ?? {},
    });
  } catch (err: any) {
    return fail(err, "Unable to load your cargo manifest");
  }
}

/**
 * Fence a contraband lot (smuggling.sell, spec §3). At a fence port the sale
 * is flat & safe; the endpoint also carries the premium-under-detection
 * branch, but the only UI home is the fence screen (v2.0.7: fence-only).
 */
export async function blackmarketSell(params: { itemId: string; units: number }): Promise<any> {
  try {
    const r = (await trpc.smuggling.sell.mutate({ key: params.itemId, units: params.units })) as AnyRec;
    return ok({
      detected: !!r.detected,
      proceeds: r.proceeds ?? 0, // wallet credit, Credit Booster bonus included
      fine: r.fine ?? 0,
      unitPrice: r.unitPrice ?? 0,
      boostBonus: r.boostBonus ?? 0,
    });
  } catch (err: any) {
    return fail(err, "Unable to fence the goods");
  }
}

export async function portRepair(params: { portId: string }): Promise<any> {
  try {
    const r = (await trpc.ship.repair.mutate()) as AnyRec;
    if ((r.cost ?? 0) === 0) return ok({ alreadyRepaired: true, message: "Ship already at full strength." });
    return ok({
      cost: r.cost,
      // v2.0.7: real per-stat deltas from the wire (the toast printed +0s).
      repaired: r.repaired ?? { shields: 0, fighters: 0, torps: 0, hull: 0 },
      fromBank: 0,
      message: `Ship fully repaired — ${Number(r.cost).toLocaleString()} cr`,
    });
  } catch (err: any) {
    return fail(err, "Unable to repair ship");
  }
}

export async function portAttack(params: { portId: string }): Promise<any> {
  try {
    const r = (await trpc.capture.attack.mutate({ portId: params.portId })) as AnyRec;
    return ok({
      attackerWins: r.won,
      destroyed: false, // pg sieges wear garrisons down to capture, never delete the port
      creditsLooted: r.skim ?? 0,
      defenseAfter: { fighters: r.garrison },
      attritionFighters: 0,
      attritionShields: 0,
      ...(r.capturable ? { message: "Garrison broken — the port is ready to be captured!" } : {}),
    });
  } catch (err: any) {
    return fail(err, "Could not attack port");
  }
}

/**
 * The Price Board (walkthrough items 12/21) — pg-only: the Merchant Exchange's
 * galaxy-wide quote sheet over the sectors the player has visited. The legacy
 * stack has no equivalent service.
 */
export async function portPriceBoard(): Promise<any> {
  try {
    const r = (await trpc.portServices.priceBoard.query()) as AnyRec;
    return ok({
      ports: r.ports ?? [],
      visiblePorts: r.visiblePorts ?? 0,
      truncated: r.truncated ?? false,
      maxPorts: r.maxPorts ?? 200,
    });
  } catch (err: any) {
    return fail(err, "Unable to load the price board");
  }
}

/** Ship catalog (#998): pg hulls → the ShipCatalogEntry shape the modal renders. */
export async function portGetShipCatalog(): Promise<any> {
  try {
    const r = (await trpc.ship.shipyard.query()) as AnyRec;
    return {
      ok: true,
      ships: (r.hulls ?? []).map((h: AnyRec) => ({
        classKey: h.key,
        name: h.name,
        faction: h.faction ?? "Federation", // mixed-line starports (Merchant Exchange) stock both factions
        role: h.role ?? "",
        tier: h.tier ?? 1,
        cost: h.cost ?? 0,
        xpRequired: h.xpRequired ?? 0,
        factionLocked: false,
        special: h.specialAbility?.description ?? "",
        baseStats: h.baseStats ?? { holds: 0, shields: 0, fighters: 0, torps: 0 },
        // v2.0.7: real per-stat cap FRACTIONS from the wire (max = base +
        // floor(base × cap)) — projections were fabricated before.
        upgradeCaps: h.upgradeCaps ?? { holds: 0, shields: 0, fighters: 0, torps: 0 },
        escape: h.escape ?? 0.3,
        // Epic hulls (grant-only): render at the BOTTOM; unrevealed rows
        // arrive redacted server-side ("???" name, zeroed stats).
        epic: h.epic === true,
        revealed: h.revealed !== false,
        // W3 #379: tier unlock label ("Level 85" / "Legend 5"); null on older servers.
        unlock: h.unlock ?? null,
      })),
    };
  } catch (err: any) {
    return { ok: false, ships: [], message: String(err?.message ?? "Unable to load ship catalog") };
  }
}

/** In-game feedback: pg seasons land in the console's Feedback queue. */
export async function submitFeedback(params: {
  message: string;
  playerName?: string | null;
  galaxyName?: string | null;
  seasonId?: string | null;
  platform?: string;
  appVersion?: string;
}): Promise<any> {
  try {
    await trpc.feedback.submit.mutate({
      body: params.message,
      ...(params.platform ? { platform: params.platform } : {}),
      ...(params.appVersion ? { appVersion: params.appVersion } : {}),
    });
    return ok({});
  } catch (err: any) {
    return fail(err, "Failed to submit feedback");
  }
}

// ---------------------------------------------------------------------------
// Account — self-service deletion (Play Store compliance). ACCOUNT-level, so
// it gates on the BUILD's Firebase project, not the current season's
// platform: per-env (pg) builds own their whole Auth pool and delete via
// tRPC; legacy builds keep the v1 admin-driven path (email feedback@).
// ---------------------------------------------------------------------------

/** Who am I, for the typed-confirm prompt — pg account profile (null until bootstrap). */
export async function accountGetProfileName(): Promise<any> {
  try {
    const me = (await trpc.player.me.query()) as AnyRec;
    return ok({ displayName: me.user?.displayName ?? null });
  } catch (err: any) {
    return fail(err, "Unable to load account profile");
  }
}

/**
 * Delete the account: server leaves any active season, scrubs PII from pg,
 * then deletes the Firebase Auth user (in that order — a failed Auth delete
 * is retryable; the caller should re-prompt with the server's message).
 */
export async function accountDelete(params: { confirmText: string }): Promise<any> {
  try {
    await trpc.account.deleteAccount.mutate({ confirmText: params.confirmText });
    return ok({ deleted: true });
  } catch (err: any) {
    return fail(err, "Failed to delete account");
  }
}

// ---------------------------------------------------------------------------
// Missions module client seams (missions spec §5): events board, goals,
// streaks, and the Contract Office cross the platform seam. Legacy screens'
// consumption contracts preserved exactly.
// ---------------------------------------------------------------------------

export async function getEvents(): Promise<any> {
  try {
    const r = (await trpc.events.list.query()) as AnyRec;
    return ok({ events: r.events }); // pg shape matches the card contract 1:1
  } catch (err: any) {
    return fail(err, "Unable to load events");
  }
}

export async function claimEventReward(params: { eventId: string }): Promise<any> {
  try {
    const r = (await trpc.events.claim.mutate({ eventId: params.eventId })) as AnyRec;
    return ok({ rewards: r.granted });
  } catch (err: any) {
    return fail(err, "Unable to claim event reward");
  }
}

export async function activateEventItem(params: { itemId: string }): Promise<any> {
  try {
    const r = (await trpc.events.activateItem.mutate({ itemId: params.itemId })) as AnyRec;
    return ok({ effect: r.effect });
  } catch (err: any) {
    return fail(err, "Unable to activate item");
  }
}

export async function equipEventItem(params: { itemId: string; equip: boolean }): Promise<any> {
  try {
    const r = (await trpc.events.equipItem.mutate({ itemId: params.itemId, equip: params.equip })) as AnyRec;
    return ok({ equipped: r.equipped });
  } catch (err: any) {
    return fail(err, "Unable to update item");
  }
}

export async function getPlayerGoals(): Promise<any> {
  try {
    const r = (await trpc.goals.list.query()) as AnyRec;
    return ok({
      goals: (r.goals ?? []).map((g: AnyRec) => ({
        id: g.id,
        title: g.title,
        description: g.description,
        category: g.category,
        playerProgress: g.progress,
        tiers: g.tiers,
        tiersCompleted: (g.tiers ?? []).filter((t: AnyRec) => t.completed).map((t: AnyRec) => t.name),
        tiersClaimed: (g.tiers ?? []).filter((t: AnyRec) => t.claimed).map((t: AnyRec) => t.name),
      })),
      // Epic commissions (pg-only): compound-requirement ladders that grant a hull.
      epicGoals: (r.epicGoals ?? []) as AnyRec[],
    });
  } catch (err: any) {
    return fail(err, "Unable to load goals");
  }
}

/** Claim an epic commission — grants the hull into the garage (pg-only surface). */
export async function claimEpicGoal(params: { goalId: string }): Promise<any> {
  try {
    const r = (await trpc.goals.claimEpic.mutate({ goalId: params.goalId })) as AnyRec;
    return ok({ message: `Commissioned: ${r.granted?.shipName ?? r.ship?.name ?? "your new hull"} — it's waiting in your garage` });
  } catch (err: any) {
    return fail(err, "Unable to claim the commission");
  }
}

/** Re-commission a LOST epic (#383): the fee, once per epic per season. */
export async function recommissionEpicGoal(params: { goalId: string }): Promise<any> {
  try {
    const r = (await trpc.goals.recommissionEpic.mutate({ goalId: params.goalId })) as AnyRec;
    return ok({ message: `Re-commissioned: ${r.ship?.name ?? "your epic"} (Tier ${r.ship?.tier ?? 5}) — it's waiting in your garage` });
  } catch (err: any) {
    return fail(err, "Unable to re-commission");
  }
}

export async function claimGoalReward(params: { goalId: string; tierName: string }): Promise<any> {
  try {
    const r = (await trpc.goals.claimTier.mutate({ goalId: params.goalId, tier: params.tierName as "Bronze" | "Silver" | "Gold" })) as AnyRec;
    const g = r.granted ?? {};
    const parts = [g.credits ? `${Number(g.credits).toLocaleString()} cr` : "", g.xp ? `${g.xp} XP` : "", g.title ? `title: ${g.title}` : ""].filter(Boolean);
    return ok({ message: parts.join(" · ") || "Reward claimed!" });
  } catch (err: any) {
    return fail(err, "Unable to claim goal reward");
  }
}

export async function getStreakStatus(): Promise<any> {
  try {
    const r = (await trpc.streaks.status.query()) as AnyRec;
    const milestones = (r.milestones ?? []) as AnyRec[];
    const claimed = milestones.filter((m) => m.claimed).map((m) => m.day);
    const nextMilestone = milestones.find((m) => !m.claimed)?.day ?? null;
    return ok({
      count: r.count,
      bestStreak: r.best,
      graceAvailable: !r.graceUsed,
      milestonesClaimed: claimed,
      nextMilestone,
    });
  } catch (err: any) {
    return fail(err, "Unable to load streak");
  }
}

export async function claimStreakReward(params: { milestoneDay: number }): Promise<any> {
  try {
    const r = (await trpc.streaks.claim.mutate({ day: params.milestoneDay })) as AnyRec;
    const g = r.granted ?? {};
    const parts = [g.credits ? `${Number(g.credits).toLocaleString()} cr` : "", g.xp ? `${g.xp} XP` : "", g.turns ? `+${g.turns} turns` : ""].filter(Boolean);
    return ok({ message: parts.join(" · ") || "Milestone claimed!" });
  } catch (err: any) {
    return fail(err, "Unable to claim streak reward");
  }
}

/**
 * Contract Office on pg (missions spec §5/§7.6): "mission" is the player
 * word for an event — the office lists the live board, faction-filtered to
 * own side + neutral. Lazy enrollment means no accept/abandon; those
 * controls hide behind isPg() in the screen.
 */
export async function getMissions(): Promise<any> {
  try {
    const [eventsResp, me] = await Promise.all([
      trpc.events.list.query() as Promise<AnyRec>,
      trpc.player.me.query() as Promise<AnyRec>,
    ]);
    // Server-derived side (factionSideOf w/ the galaxy's memberAlignment).
    const side: string = me?.enrollment?.factionSide ?? "neutral";
    const visible = (eventsResp.events ?? []).filter((e: AnyRec) => !e.faction || e.faction === side);
    const active = visible.map((e: AnyRec) => ({
      id: e.id,
      title: e.title,
      description: e.claimable ? `${e.description} — ✓ complete! Claim it on the Ship screen.` : e.description,
      faction: e.badge,
      objectives: (e.objectives ?? []).map((o: AnyRec) => ({
        description: `${o.description} (${o.progress}/${o.count})`,
        completed: (o.progress ?? 0) >= (o.count ?? 1),
      })),
      rewards: { credits: e.rewards?.credits ?? 0, xp: e.rewards?.xp ?? 0 },
    }));
    return ok({ available: [], active, canAcceptMore: true });
  } catch (err: any) {
    return fail(err, "Unable to load missions");
  }
}

/**
 * Accept/abandon exist only on the legacy stack — pg events enroll lazily
 * (missions spec §5) and the screen hides both controls behind isPg(). The
 * wrappers keep legacy builds working without a direct callable import.
 */
export async function acceptMission(params: { missionId: string }): Promise<any> {
  return fail(null, "Contract Office events track automatically — nothing to accept.");
}

export async function abandonMission(params: { missionId: string }): Promise<any> {
  return fail(null, "Contract Office events track automatically — nothing to abandon.");
}

// ---------------------------------------------------------------------------
// Season-ops client seams: Past Seasons tab + the "While you were away"
// re-entry pop-up. (The season-end recap modal and Feed→Leaderboards were
// already seamed in S2 leg 2 — getSeasonRecapAnywhere / screens.leaderboard.)
// ---------------------------------------------------------------------------

export async function getPastSeasonSummaries(params: Record<string, never> = {}): Promise<any> {
  try {
    const rows = (await trpc.season.past.query({})) as AnyRec[];
    const winnerOf = (r: AnyRec, category: string) => {
      const w = ((r.categoryWinners ?? []) as AnyRec[]).find((x) => x.category === category);
      return w ? { name: w.handle, value: w.value } : undefined;
    };
    return ok({
      summaries: rows.map((r) => ({
        id: r.seasonId,
        seasonName: r.name,
        headline: r.headline,
        durationDays: r.durationDays ?? "—",
        totals: { players: r.playerCount },
        winners: {
          ...(winnerOf(r, "credits") ? { credits: winnerOf(r, "credits") } : {}),
          ...(winnerOf(r, "kills") ? { kills: winnerOf(r, "kills") } : {}),
          ...(winnerOf(r, "xp") ? { xp: winnerOf(r, "xp") } : {}),
        },
        categoryWinners: r.categoryWinners,
        standings: r.topBoard,
        war: r.war,
        endedAt: r.endedAt,
      })),
    });
  } catch (err: any) {
    return fail(err, "Unable to load past seasons");
  }
}

const AWAY_SINCE_KEY = "bbs_pg_away_since";

/**
 * pg "while you were away": the legacy backend derives the window from
 * lastSeenAt; on pg the CLIENT owns the window (AsyncStorage) and the
 * server summarizes the player's private events + ready planets since then.
 */
export async function playerGetAwaySummary(): Promise<any> {
  try {
    const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
    const now = new Date();
    const stored = await AsyncStorage.getItem(AWAY_SINCE_KEY);
    // The window is consumed ONLY once it has been reported (or needs no
    // report): stamping before the query meant a failed/offline fetch
    // silently lost the whole away window.
    const stamp = () => AsyncStorage.setItem(AWAY_SINCE_KEY, now.toISOString());
    if (!stored) {
      await stamp();
      return ok({ hasContent: false });
    }
    const sinceMs = now.getTime() - new Date(stored).getTime();
    if (sinceMs < 4 * 3600_000) {
      await stamp();
      return ok({ hasContent: false }); // short hops aren't "away"
    }

    const r = (await trpc.utilities.awaySummary.query({ since: stored })) as AnyRec;
    await stamp();
    const { describeEvent } = await import("./screenData");
    const events = (r.events ?? []) as AnyRec[];
    // Auto-collect: the actionable planet signal is "storage full, output is
    // being lost" — the server names those planets.
    const planetsFull = (r.planetsStorageFull ?? []) as AnyRec[];
    const total = Object.values((r.eventCounts ?? {}) as Record<string, number>).reduce((a, b) => a + b, 0);
    // Expiring missions (gap #36) count as content on their own: "your daily
    // lapses in 3h" is the single most actionable thing this modal can say,
    // and a quiet galaxy used to suppress it.
    const expiring = (r.expiringMissions ?? []) as AnyRec[];
    // #368: the server's passive lines (turns banked, dividends, tills, levy,
    // intel, warnings), already worded — rendered as sent so a new server
    // source needs no app release. A server that sends them also words the
    // storage-full warning, so the legacy feed item below steps aside.
    const serverLines = Array.isArray(r.lines) ? (r.lines as AnyRec[]) : null;
    const lines = (serverLines ?? [])
      .filter((l) => typeof l?.text === "string" && l.text.length > 0)
      .map((l) => ({
        key: String(l.key ?? ""),
        tone: (["gain", "loss", "warn", "info"].includes(l.tone) ? l.tone : "info") as "gain" | "loss" | "warn" | "info",
        amount: typeof l.amount === "number" ? l.amount : null,
        text: String(l.text),
      }));
    const legacyPlanetsFull = serverLines ? [] : planetsFull;
    if (total === 0 && planetsFull.length === 0 && expiring.length === 0 && lines.length === 0) return ok({ hasContent: false });

    const attacks =
      ((r.eventCounts ?? {}) as Record<string, number>)["CombatResolved"] ?? 0;
    return ok({
      hasContent: true,
      summary: {
        awaySince: stored,
        daysAway: Math.max(1, Math.floor(sinceMs / 86_400_000)),
        // Gap #36: max and the refill tally are the SERVER's now. The client
        // was pairing a hardcoded 250 with `sinceMs / 4h` — both of which are
        // `turn_costs` config, and the division under-counted by one every
        // time the away window straddled a boundary.
        turns: {
          available: r.turns ?? 0,
          max: r.maxTurns ?? 250,
          refillsWhileAway: r.refillsWhileAway ?? 0,
          banked: typeof r.turnsBanked === "number" ? r.turnsBanked : null,
        },
        lines,
        feed: {
          total,
          attacks,
          items: [
            ...legacyPlanetsFull.map((p) => ({
              id: `planet-${p.id}`,
              type: "planet",
              category: "economy",
              message: `🌍 ${p.name}'s storage is full — haul goods out or new production is lost`,
              severity: "standard",
            })),
            ...events.map((e, i) => ({
              id: `evt-${i}`,
              type: e.eventType,
              category: "system",
              message: describeEvent(e.eventType, e.payload),
              severity: "standard",
            })),
          ].slice(0, 15),
        },
        // Expiring-mission warnings (gap #36). The old comment here claimed
        // pg events don't expire per-player — `events.endAt` is exactly that
        // deadline, and an enrolled row sitting at `completed` loses a
        // banked reward when it passes.
        expiringMissions: {
          total: expiring.length,
          items: expiring.map((m) => ({
            id: String(m.id),
            title: m.unclaimedReward ? `${m.title} — reward unclaimed` : String(m.title ?? 'Active mission'),
            type: m.type ?? null,
            expiresAt: m.expiresAt ?? null,
            hoursUntilExpiry: m.hoursUntilExpiry ?? 0,
          })),
        },
      },
    });
  } catch (err: any) {
    return fail(err, "Unable to load away summary");
  }
}

// ---------------------------------------------------------------------------
// Long-tail seams wave 1 (missions backlog): beacons, sector notes,
// landmarks, cloak, rename, mines — plus GRACEFUL pg fallbacks for the
// legacy features whose next-gen backends don't exist yet (no more
// confusing "must be in a galaxy" errors from legacy Firestore).
// ---------------------------------------------------------------------------

export async function navGetSectorNotes(): Promise<any> {
  try {
    const r = (await trpc.navExtras.notes.query()) as AnyRec;
    return ok({
      notes: (r.notes ?? []).map((n: AnyRec) => ({
        sectorId: String(n.sectorNumber),
        note: n.note,
        favorite: n.favorite,
        tag: n.tag ?? null,
        galaxyId: "",
        lastVisitedAt: n.lastVisitedAt,
      })),
    });
  } catch (err: any) {
    return fail(err, "Unable to load sector notes");
  }
}

export interface ExploredSectorsQuery {
  limit?: number;
  offset?: number;
  search?: string;
  region?: string;
  favorite?: boolean;
  /** Favorites carrying this tag (#416). */
  tag?: string;
  has?: "port" | "planet" | "landmark" | "wormhole" | "note";
  sort?: "recent" | "number" | "visits" | "oldest";
}

/**
 * The explored-sectors browser (gap #31). `sector_visits` has always held
 * every sector a captain ever charted; the client could only ever see the 8
 * most recent. Paging, filtering and sorting all happen server-side — a
 * late-season chart runs to thousands of rows.
 */
export async function navGetExploredSectors(params: ExploredSectorsQuery = {}): Promise<any> {
  try {
    const r = (await trpc.navExtras.exploredSectors.query({
      limit: params.limit ?? 25,
      offset: params.offset ?? 0,
      ...(params.search ? { search: params.search } : {}),
      ...(params.region ? { region: params.region } : {}),
      ...(params.favorite ? { favorite: true } : {}),
      ...(params.tag ? { tag: params.tag } : {}),
      ...(params.has ? { has: params.has } : {}),
      sort: params.sort ?? "recent",
    })) as AnyRec;
    return ok({
      total: Number(r.total ?? 0),
      chartedTotal: Number(r.chartedTotal ?? 0),
      hasMore: !!r.hasMore,
      regions: (r.regions ?? []) as string[],
      tags: (r.tags ?? []) as Array<{ tag: string; count: number }>,
      sectors: ((r.sectors ?? []) as AnyRec[]).map((s) => ({
        sectorId: String(s.number),
        sectorNumber: Number(s.number),
        region: String(s.region ?? ""),
        territory: String(s.territory ?? ""),
        playerName: s.playerName ?? null,
        firstVisitedAt: s.firstVisitedAt,
        lastVisitedAt: s.lastVisitedAt,
        visitCount: Number(s.visitCount ?? 1),
        note: s.note ?? null,
        favorite: !!s.favorite,
        favoriteTag: s.favoriteTag ?? null,
        ports: (s.ports ?? []) as Array<{ name: string; archetype: string }>,
        planets: (s.planets ?? []) as Array<{ name: string; mine: boolean }>,
        landmarks: (s.landmarks ?? []) as Array<{ name: string; landmarkType: string }>,
        wormholes: Number(s.wormholes ?? 0),
      })),
    });
  } catch (err: any) {
    return fail(err, "Unable to load your explored sectors");
  }
}

/**
 * Season insignia §3 — spend an unspent Cartographer's Mark to name a
 * visited sector. pg-only (the insignia system never existed on legacy).
 */
export async function navNameSector(params: { sectorId: string; name: string }): Promise<any> {
  try {
    const r = (await trpc.nav.nameSector.mutate({ sectorNumber: sectorNum(params.sectorId), name: params.name })) as AnyRec;
    return ok({ sectorId: String(r.sectorNumber), name: r.name });
  } catch (err: any) {
    return fail(err, "Unable to name this sector");
  }
}

export async function navSetSectorNote(params: { sectorId: string; favorite?: boolean; note?: string; tag?: string }): Promise<any> {
  try {
    await trpc.navExtras.setNote.mutate({
      sectorNumber: sectorNum(params.sectorId),
      ...(params.note !== undefined ? { note: params.note || null } : {}),
      ...(params.favorite !== undefined ? { favorite: params.favorite } : {}),
      ...(params.tag !== undefined ? { tag: params.tag || null } : {}),
    });
    return ok({});
  } catch (err: any) {
    return fail(err, "Unable to save sector note");
  }
}

export async function navGetBeacons(): Promise<any> {
  try {
    const r = (await trpc.navExtras.beacons.query()) as AnyRec;
    // Legacy nests the payload one level deeper (response.data.data) — keep it.
    return ok({
      data: {
        beacons: (r.beacons ?? []).map((b: AnyRec) => ({ id: b.id, sectorId: String(b.sectorNumber), sectorNumber: b.sectorNumber, message: b.message, name: b.message, createdAt: b.createdAt })),
        // Season insignia beaconMark: a corsair's beacons carry the sigil glyph.
        sectorBeacons: (r.sectorBeacons ?? []).map((b: AnyRec) => ({ id: b.id, message: b.message, name: b.message, ownerName: b.mark ? `${b.mark} ${b.handle}` : b.handle, mark: b.mark ?? null, createdAt: b.createdAt })),
      },
    });
  } catch (err: any) {
    return fail(err, "Unable to load beacons");
  }
}

export async function navDeployBeacon(params: { sectorId?: string; message?: string; name?: string }): Promise<any> {
  try {
    // v1 model restored: consumes a Navigation Beacon item — no credit charge.
    const r = (await trpc.navExtras.deployBeacon.mutate({ message: (params.message ?? params.name ?? "").trim() })) as AnyRec;
    // ShipScreen reads the legacy callable double envelope (res.data.ok).
    return ok({ ok: true, data: { beaconId: r.beaconId, remaining: r.remaining } });
  } catch (err: any) {
    return fail(err, "Unable to deploy beacon");
  }
}

/**
 * Recall your own beacon (free) or shoot out somebody else's (1 turn, must be
 * in its sector, posts a public feed story). `destroyed` says which happened.
 */
export async function navRemoveBeacon(params: { beaconId: string }): Promise<any> {
  try {
    const r = (await trpc.navExtras.removeBeacon.mutate({ beaconId: params.beaconId })) as AnyRec;
    return ok({
      ok: true,
      destroyed: !!r.destroyed,
      sectorNumber: r.sectorNumber,
      ownerHandle: r.ownerHandle ?? null,
      turnsRemaining: r.player?.turns,
    });
  } catch (err: any) {
    return fail(err, "Unable to remove beacon");
  }
}

export async function landmarkInteract(_params: { landmarkId?: string }): Promise<any> {
  try {
    // pg interacts with the landmark in the CURRENT sector (id implied).
    const r = (await trpc.navExtras.interactLandmark.mutate()) as AnyRec;
    // §16: jump-gate exits roll arrival hazards — report the hits.
    const hazardHits = (r.hazardDamage?.effects ?? []).filter((e: AnyRec) => e.damage > 0);
    const parts = [
      r.effect,
      r.creditsGained ? `+${Number(r.creditsGained).toLocaleString()} cr` : "",
      r.xpGained ? `+${r.xpGained} XP` : "",
      r.jumpedTo !== null && r.jumpedTo !== undefined ? `You emerge in sector ${r.jumpedTo}!` : "",
      ...hazardHits.map((e: AnyRec) => `⚠️ ${String(e.hazardType).replace(/_/g, " ")}: -${e.damage} shields!`),
      r.hazardDamage?.shipDestroyed ? "Your ship was destroyed on arrival — the escape pod fired." : "",
      r.depleted ? "The site is picked clean." : "",
    ].filter(Boolean);
    return ok({
      message: parts.join(" "),
      hazardEffects: toEnvironmentalHazardEffects(r.hazardDamage),
      shipDestroyed: !!r.hazardDamage?.shipDestroyed,
    });
  } catch (err: any) {
    return fail(err, "Unable to interact with landmark");
  }
}

export async function shipActivateCloak(itemKey?: string): Promise<any> {
  try {
    // #381: the tier device to burn; omitted = the base 2h device.
    const r = (await trpc.items.cloak.mutate(itemKey ? { itemKey } : undefined)) as AnyRec;
    return ok({ cloakedUntil: r.cloakedUntil });
  } catch (err: any) {
    return fail(err, "Unable to activate cloak");
  }
}

/**
 * #381 ship-cloak tiers: every ship-cloak device in the live items catalog
 * (server-reported `cloakHours`) with the count aboard — the tier picker's rows.
 */
export async function shipCloakDevices(): Promise<any> {
  try {
    const [rows, inv] = await Promise.all([
      trpc.items.catalog.query() as Promise<AnyRec[]>,
      trpc.items.mine.query() as Promise<Record<string, number>>,
    ]);
    return ok({
      devices: rows
        .filter((r) => r.cloakHours !== null && r.cloakHours !== undefined)
        .map((r) => ({
          key: String(r.key),
          name: String(r.name),
          hours: Number(r.cloakHours),
          price: Number(r.price ?? 0),
          owned: Number(inv?.[String(r.key)] ?? 0),
        }))
        .sort((a, b) => a.hours - b.hours),
    });
  } catch (err: any) {
    return fail(err, "Unable to load cloaking devices");
  }
}

/** #380 luxury catalog: the storefront rows (price, effect, gate reason) — server-shaped. */
export async function luxuryCatalog(): Promise<any> {
  try {
    return ok((await trpc.luxury.catalog.query()) as AnyRec);
  } catch (err: any) {
    return fail(err, "Unable to load the luxury catalog");
  }
}

export async function luxuryBuy(params: {
  key: 'full_hold_cloak' | 'forged_credentials' | 'module_slot' | 'hull_swap_bay';
  portId?: string;
  moduleKey?: string;
}): Promise<any> {
  try {
    const r = (await trpc.luxury.buy.mutate({
      key: params.key,
      ...(params.portId ? { portId: params.portId } : {}),
      ...(params.moduleKey ? { moduleKey: params.moduleKey } : {}),
    })) as AnyRec;
    return ok(r, `Bought for ${Number(r.cost ?? 0).toLocaleString()} cr`);
  } catch (err: any) {
    return fail(err, "Could not complete the purchase");
  }
}

export async function shipRename(params: { name: string; shipId?: string }): Promise<any> {
  try {
    const r = (await trpc.ship.rename.mutate({ name: params.name })) as AnyRec;
    // v2.0.7: cost on the wire — the success toast quotes what was charged
    // (reading a missing field threw and reported a false "Rename Failed").
    return ok({ name: r.ship?.name ?? params.name, cost: r.cost ?? 0 });
  } catch (err: any) {
    return fail(err, "Unable to rename ship");
  }
}

/**
 * Deploy ordnance of ANY catalog kind. Until v2.0.13 this hardcoded
 * `kind: "mines"`, so the four other kinds a player could buy at Supply were
 * unplaceable. The server's rejection message (no-deploy zone, sector cap,
 * player cap, empty hold) rides back verbatim in `message` — callers must
 * surface it rather than inventing a generic failure.
 */
export async function navDeployOrdnance(params: { kind: string; quantity: number }): Promise<any> {
  try {
    // v1 model restored: consumes the matching Supply item from inventory — no charge.
    const r = (await trpc.ordnance.deploy.mutate({ kind: params.kind, quantity: params.quantity })) as AnyRec;
    // ShipScreen reads the legacy callable double envelope (res.data.ok).
    return ok({ ok: true, data: { quantity: r.deployed, remaining: r.remaining, turnsRemaining: r.player?.turns } });
  } catch (err: any) {
    return fail(err, "Unable to deploy ordnance");
  }
}

/**
 * What this captain can deploy right now: every ordnance kind in the live
 * items catalog with the count aboard. Names/prices/kind keys all come from
 * the server (items.catalog carries `ordnanceKind`) — no client mirror.
 */
export async function ordnanceDeployKinds(): Promise<any> {
  try {
    const [rows, inv, headroom] = await Promise.all([
      trpc.items.catalog.query() as Promise<AnyRec[]>,
      trpc.items.mine.query() as Promise<Record<string, number>>,
      // Deploy room HERE, per kind — the exact caps deploy enforces (sector
      // total incl. the owned-planet bonus, galaxy-wide captain total). A
      // failed read degrades to "unknown" (null), never to a guessed cap.
      Promise.resolve()
        .then(() => trpc.ordnance.headroom.query() as Promise<AnyRec>)
        .catch(() => null),
    ]);
    const roomByKind = new Map<string, AnyRec>(
      ((headroom?.kinds ?? []) as AnyRec[]).map((k) => [String(k.kind), k])
    );
    return ok({
      kinds: rows
        .filter((r) => !!r.ordnanceKind)
        .map((r) => {
          const room = roomByKind.get(String(r.ordnanceKind));
          return {
            kind: String(r.ordnanceKind),
            itemKey: String(r.key),
            name: String(r.name),
            price: Number(r.price ?? 0),
            maxPerTxn: Number(r.maxPerTxn ?? 0),
            aboard: Number(inv?.[String(r.key)] ?? 0),
            room: room
              ? {
                  remaining: Number(room.remaining),
                  sectorCap: Number(room.sectorCap),
                  sectorDeployed: Number(room.sectorDeployed),
                  playerCap: Number(room.playerCap),
                  playerDeployed: Number(room.playerDeployed),
                }
              : null,
          };
        }),
    });
  } catch (err: any) {
    return fail(err, "Unable to load deployable ordnance");
  }
}

/** Everything this captain (and their corp) has deployed, all kinds. */
export async function deployablesGetDeployed(): Promise<any> {
  try {
    const rows = (await trpc.ordnance.list.query()) as AnyRec[];
    const deployedSectors = rows.map((m) => {
      const projection = (m.decayProjection ?? []) as Array<{ day: number; quantity: number }>;
      const rate = Number(m.decayPerDay ?? 0);
      return {
        sectorId: String(m.sectorNumber),
        sectorNumber: m.sectorNumber,
        // Legacy row spellings the ShipScreen list renders (v2.0.7 — it read
        // sectorNum/mines and got undefined/NaN); matches the limpets list,
        // which already crosses the seam as sectorNum.
        sectorNum: String(m.sectorNumber),
        kind: m.kind,
        name: m.name ?? m.kind,
        ownerHandle: m.ownerHandle,
        mines: m.quantity,
        quantity: m.quantity,
        count: m.quantity,
        expiresAt: m.expiresAt,
        // Decay preview (gap #40): stacks shrink on the daily job and nothing
        // in the UI said so, which reads as units going missing. The rate and
        // the projection both come off the server's domain step — the client
        // never recomputes the curve.
        decayPerDay: rate,
        decayPercent: Math.round(rate * 1000) / 10,
        decayProjection: projection,
        decayDaysToEmpty: m.decayDaysToEmpty ?? null,
        /** One line the row can print, or null when this kind doesn't decay. */
        decaySummary: buildDecaySummary(rate, projection, m.decayDaysToEmpty ?? null),
      };
    });
    return ok({ deployedSectors });
  } catch (err: any) {
    return fail(err, "Unable to load deployed ordnance");
  }
}

/** "−2%/day · ~19 in 7d · gone in 96d" — null when the stack never decays. */
function buildDecaySummary(
  decayPerDay: number,
  projection: Array<{ day: number; quantity: number }>,
  daysToEmpty: number | null
): string | null {
  if (!(decayPerDay > 0)) return null;
  const pct = Math.round(decayPerDay * 1000) / 10;
  const parts = [`−${pct}%/day`];
  const week = projection.find((p) => p.day === 7);
  if (week) parts.push(`~${week.quantity} in 7d`);
  if (daysToEmpty !== null) parts.push(`gone in ${daysToEmpty}d`);
  return parts.join(" · ");
}

/**
 * Pre-attack readout for the hostile ordnance in this sector — stack list,
 * both combat weights, the un-swung odds and the turn cost. Free.
 */
export async function ordnanceAttackPreview(): Promise<any> {
  try {
    const r = (await trpc.ordnance.attackPreview.query()) as AnyRec;
    return ok(r);
  } catch (err: any) {
    return fail(err, "Unable to size up the hostile ordnance");
  }
}

/**
 * #371 — the mine verbs at the current sector: own mines (recover), hostile
 * mines and whether this hull may sweep them. Free; the server decides every
 * eligibility and names the one blocker.
 */
export async function ordnanceMineActions(): Promise<any> {
  try {
    const r = (await trpc.ordnance.mineActions.query()) as AnyRec;
    return ok(r);
  } catch (err: any) {
    return fail(err, "Unable to read the minefield here");
  }
}

/** #371 — scoop your own mines here back into the hold (default: all). */
export async function ordnanceRecoverMines(quantity?: number): Promise<any> {
  try {
    const r = (await trpc.ordnance.recoverMines.mutate(quantity ? { quantity } : undefined)) as AnyRec;
    return ok({ recovered: r.recovered ?? 0, aboard: r.aboard ?? 0, leftInField: r.leftInField ?? 0, turnsRemaining: r.player?.turns });
  } catch (err: any) {
    return fail(err, "Unable to recover your mines");
  }
}

/** #371 — Patrol-line T3+ sweep: one torpedo per hostile mine (default: as many as possible). */
export async function ordnanceSweepMines(quantity?: number): Promise<any> {
  try {
    const r = (await trpc.ordnance.sweepMines.mutate(quantity ? { quantity } : undefined)) as AnyRec;
    return ok({ swept: r.swept ?? 0, torpsSpent: r.torpsSpent ?? 0, minesRemaining: r.minesRemaining ?? 0, turnsRemaining: r.player?.turns });
  } catch (err: any) {
    return fail(err, "Unable to sweep the minefield");
  }
}

/**
 * Clear hostile ordnance out of this sector (conflict spec §4). Win = every
 * hostile stack destroyed; lose = fighters + a shield/hull spill that can
 * take the ship. Both halves are reported honestly.
 */
export async function ordnanceAttack(): Promise<any> {
  try {
    const r = (await trpc.ordnance.attack.mutate()) as AnyRec;
    return ok({
      won: !!r.won,
      destroyedUnits: r.destroyedUnits ?? 0,
      winChance: r.winChance ?? 0,
      shipDestroyed: !!r.shipDestroyed,
      losses: r.losses ?? { fighters: 0, shields: 0, hullDamage: 0 },
      turnsRemaining: r.player?.turns,
    });
  } catch (err: any) {
    return fail(err, "Unable to attack the ordnance");
  }
}

/**
 * Deployables scan (Group A redesign): rides nav.scan radius 1 and reads the
 * origin (distance 0) row. Kind + quantity, ownership hidden; StarNav below
 * the detection level fails with the better-sensors hint. Wrapped in the
 * legacy `{ok, data:{ok, …}}` double envelope the ShipScreen modal reads.
 */
export async function deployablesScan(params: AnyRec): Promise<any> {
  try {
    const r = (await trpc.nav.scan.mutate({ radius: 1 })) as AnyRec;
    if (!r.sensors?.deployablesVisible) {
      return fail(null, r.sensors?.hint ?? "Better sensors are required to detect deployables.");
    }
    const origin = (r.sectors as AnyRec[]).find((s) => s.distance === 0);
    return ok({
      sectorId: String(origin?.number ?? ""),
      detected: (origin?.deployables ?? []).map((d: AnyRec) => ({ type: d.kind, detected: true, count: d.quantity })),
      cloakFieldActive: false,
      scanAccuracy: 1,
      hasHostileDeployables: (origin?.deployables ?? []).length > 0,
      turnsRemaining: r.player?.turns,
    });
  } catch (err: any) {
    return fail(err, "Unable to scan for deployables");
  }
}
export async function navDeployLimpet(params: AnyRec): Promise<any> {
  try {
    // v1 model restored: consumes a Limpet Tracker item — no credit charge.
    const r = (await trpc.limpets.plant.mutate()) as AnyRec;
    // ShipScreen reads the legacy callable double envelope (res.data.ok).
    return ok({ ok: true, data: { limpetId: r.limpet?.id, remaining: r.remaining } });
  } catch (err: any) {
    return fail(err, "Failed to plant tracker");
  }
}
export async function limpetListTracked(): Promise<any> {
  try {
    const r = (await trpc.limpets.list.query()) as AnyRec;
    return ok({
      ok: true,
      data: {
        // Both id fields carry the limpet uuid so the self-destruct handler
        // works for either row shape. The second one used to be named
        // `sectorId` — it never held a sector id, and a reader who routed it
        // through `sectorNum` (or rendered it as a sector) would have been
        // silently wrong. `sectorNum` below is the real sector.
        planted: (r.planted as AnyRec[]).map((p) => ({ trackerId: p.id, limpetId: p.id, sectorNum: p.sectorNumber, count: 1 })),
        attached: (r.attached as AnyRec[]).map((t) => ({
          trackerId: t.id,
          targetGamerName: t.targetHandle,
          targetShipClass: t.targetShipClass,
          lastKnownSectorNum: t.lastKnownSector,
          expiresAt: t.expiresAt,
        })),
        total: r.total,
        max: r.max,
      },
    });
  } catch (err: any) {
    return fail(err, "Failed to load trackers");
  }
}
export async function limpetSelfDestruct(params: AnyRec): Promise<any> {
  try {
    await trpc.limpets.destroy.mutate({ limpetId: String(params.trackerId ?? params.limpetId) });
    return ok({ ok: true });
  } catch (err: any) {
    return fail(err, "Could not destroy tracker");
  }
}
export async function shipyardDetectLimpets(): Promise<any> {
  try {
    const r = (await trpc.ship.sweepLimpets.mutate()) as AnyRec;
    return ok({
      ok: true,
      data: {
        cost: r.cost,
        swept: (r.swept as AnyRec[]).map((s) => ({ planterName: s.planterHandle, plantedSectorNum: s.plantedSector })),
      },
    });
  } catch (err: any) {
    return fail(err, "Unable to run detection sweep");
  }
}
/**
 * Defense contract (§16): purchasable PvP immunity where the `defense`
 * service operates. Wallet-only on pg (the v1 bank-draw is dead). The
 * legacy screen reads a Firestore-timestamp-shaped immunityUntil — mimic it.
 */
export async function defenseStationPay(params: AnyRec): Promise<any> {
  try {
    const r = (await trpc.portServices.buyDefenseContract.mutate()) as AnyRec;
    return ok({
      cost: r.cost,
      immunityUntil: { _seconds: Math.floor(new Date(r.immunityUntil).getTime() / 1000) },
      message: `Defense contract active — ${r.hours}h of combat immunity, players AND pirate/patrol ambushes (stacked).`,
    });
  } catch (err: any) {
    return fail(err, "Unable to purchase defense contract");
  }
}
/** Void the defense contract (#412): immunity ends now, anywhere, no refund. */
export async function defenseContractVoid(): Promise<any> {
  try {
    await trpc.portServices.voidDefenseContract.mutate();
    return ok({ message: "Defense contract voided — you can fight again, and so can everyone else." });
  } catch (err: any) {
    return fail(err, "Unable to void the defense contract");
  }
}
/**
 * Jettison Mining Workers (factions §2 deed — gap inventory #9). The server
 * applies `factions.jettisonWorkerAlignment` per worker through the clamped
 * deed path; `alignmentDelta` is what it APPLIED (a captain near −1000 moves
 * less than N×10) — render that, never a local multiple.
 */
export async function jettisonWorkers(params: { quantity: number }): Promise<any> {
  try {
    const r = (await trpc.items.jettisonWorkers.mutate({ quantity: Math.floor(Number(params.quantity)) })) as AnyRec;
    return ok({
      jettisoned: r.jettisoned,
      alignmentDelta: r.alignmentDelta,
      alignment: r.player?.alignment,
      workersRemaining: r.workersRemaining,
      inventory: r.inventory,
    });
  } catch (err: any) {
    return fail(err, "Unable to jettison workers");
  }
}
/**
 * Rob a planet's trading post till (jobs robTradingPost). v2 posts are PLANET
 * structures, not ports — the old port-scoped entry point on NavScreen could
 * never resolve a planetId and was deleted with this rewiring (v2.0.13).
 */
export async function tradingPostRob(params: { planetId: string }): Promise<any> {
  try {
    const r = (await trpc.tradingPosts.rob.mutate({ planetId: params.planetId })) as AnyRec;
    return ok({
      loot: r.loot ?? 0,
      bounty: r.bounty ?? 0,
      credits: r.player?.credits,
      alignment: r.player?.alignment,
    });
  } catch (err: any) {
    return fail(err, "Unable to rob the trading post");
  }
}
/** Recruitment (items 20/24): personnel ride the items catalog (`recruitment` service). */
export async function starportPurchasePersonnel(params: AnyRec): Promise<any> {
  try {
    const key = params.personnelType === "workers" ? "mining_workers" : "security_fighters";
    const r = (await trpc.items.buy.mutate({ key, quantity: Number(params.quantity) })) as AnyRec;
    return ok({ quantity: Number(params.quantity), cost: r.cost, credits: r.player?.credits, inventory: r.inventory });
  } catch (err: any) {
    return fail(err, "Unable to hire personnel");
  }
}
/**
 * Deployables ride the items catalog (`supplies` service) — v1 buy-then-carry
 * restored. `equipmentType` IS the catalog item key now (the old three-entry
 * beacon/mine/limpet alias table hid the four ordnance kinds the shop sells).
 */
export async function starportPurchaseEquipment(params: AnyRec): Promise<any> {
  try {
    const key = String(params.equipmentType ?? "");
    if (!key) return fail(null, "Unknown equipment type");
    const r = (await trpc.items.buy.mutate({ key, quantity: Number(params.quantity) })) as AnyRec;
    return ok({ quantity: Number(params.quantity), cost: r.cost, credits: r.player?.credits, inventory: r.inventory });
  } catch (err: any) {
    return fail(err, "Unable to purchase equipment");
  }
}
/**
 * The Supply shop's real shelf: EVERY item the `supplies` service sells, from
 * the live items catalog (THE price authority). Used to return only the three
 * hand-named rows (beacon/mine/limpet), which is why sentry drones, turrets,
 * sensor buoys and cloak fields were priced in the catalog but never on sale.
 */
export async function starportGetSupplyCatalog(): Promise<any> {
  try {
    const rows = (await trpc.items.catalog.query()) as AnyRec[];
    return ok({
      items: rows
        .filter((r) => r.requiresService === "supplies")
        .map((r) => ({
          key: String(r.key),
          name: String(r.name),
          price: Number(r.price ?? 0),
          maxPerTxn: Number(r.maxPerTxn ?? 0),
          ordnanceKind: (r.ordnanceKind as string | null) ?? null,
        })),
    });
  } catch (err: any) {
    return fail(err, "Unable to load supply prices");
  }
}
// ---------------------------------------------------------------------------
// Account-level Settings surfaces. Gated on the BUILD's Firebase project
// (bootstrapAnywhere precedent, screenData.ts): the display name lives on
// the ACCOUNT, not the season, so the runtime platform flag is the wrong
// question — legacy-configured builds keep the v1 callables byte-for-byte,
// per-env builds ride tRPC (users.display_name), and a per-env client can
// never reach the legacy callables anyway (config/firebaseConfig.ts).
//
// The notification-preference / quiet-hours wrappers
// (getNotificationPreferences / updateNotificationPreferences /
// getPushSettings / updatePushSettings) were deleted with the Settings push
// section — the push CLIENT left in v2.0.18 and the toggles only edited
// dormant server rows. The `utilities.*` procedures they called are intact;
// re-wiring notes live on `utilities.registerPush` in
// apps/game/src/routers/utilities.ts.
// ---------------------------------------------------------------------------

/**
 * In-app admin broadcasts — the ONE interrupt channel (`player.broadcasts`).
 * The server hands back exactly the `InAppNotification` shape the context
 * renders, already filtered to this captain's galaxy, still live, and not
 * yet acknowledged; the only mapping left is null → undefined for the
 * optional fields, because the wire is explicit where the interface is not.
 *
 * Dismissal is per ACCOUNT and server-side, so a modal a captain has OK'd
 * stays gone across reinstalls — the context's in-memory `shownToastIds`
 * only ever covered one session.
 */
export async function getActiveNotifications(): Promise<any> {
  try {
    const rows = (await trpc.player.broadcasts.query()) as AnyRec[];
    const notifications = rows.map((r) => ({
      id: r.id,
      galaxyId: r.galaxyId,
      title: r.title,
      message: r.message,
      style: r.style,
      priority: r.priority,
      source: r.source,
      url: r.url ?? undefined,
      urlLabel: r.urlLabel ?? undefined,
      expiresAt: r.expiresAt ?? undefined,
      createdAt: r.createdAt,
      createdBy: r.createdBy,
    }));
    return ok({ notifications });
  } catch (err: any) {
    return fail(err, "Failed to load notifications");
  }
}

export async function dismissPlayerNotification(params: { notificationId: string }): Promise<any> {
  try {
    await trpc.player.dismissBroadcast.mutate({ broadcastId: params.notificationId });
    return ok({});
  } catch (err: any) {
    return fail(err, "Failed to dismiss notification");
  }
}

/**
 * What Settings needs to render the rename control honestly (gap #35): the
 * VISIBLE captain handle (not the account label — they can differ for anyone
 * who joined a season under a different name), and when the cooldown lifts.
 */
export async function playerRenameStatus(): Promise<any> {
  try {
    const me = (await trpc.player.me.query()) as AnyRec;
    return ok({
      displayName: (me.user as AnyRec)?.displayName ?? null,
      handle: ((me.enrollment as AnyRec)?.player as AnyRec)?.handle ?? null,
      renameAvailableAt: (me.user as AnyRec)?.renameAvailableAt ?? null,
    });
  } catch (err: any) {
    return fail(err, "Failed to load profile");
  }
}

/** Account display-name update (Settings → Edit Profile → Save). */
export async function playerUpdateProfile(params: { displayName: string }): Promise<any> {
  try {
    const r = (await trpc.player.updateProfile.mutate({ displayName: params.displayName })) as AnyRec;
    return ok({ user: r.user });
  } catch (err: any) {
    return fail(err, "Failed to update profile");
  }
}

/**
 * Leave the current season (Settings → Season Management). Matches the
 * legacy contract: resolves on success, THROWS with a readable message on
 * failure — the card's confirm handler catches and toasts.
 */
export async function leaveSeasonAnywhere(seasonId: string, reason?: string): Promise<void> {
  await trpc.season.leave.mutate();
}

/** Restock bays (item 20): fighters/torps, wallet-only, clamped at the stat ceilings. */
export async function starportPurchaseWeapons(params: AnyRec): Promise<any> {
  try {
    const qty = Number(params.quantity);
    const stat = params.stat === "torps" || params.stat === "torpedoes" ? "torps" : "fighters";
    const r = (await trpc.ship.restock.mutate(stat === "torps" ? { torps: qty } : { fighters: qty })) as AnyRec;
    const bought = stat === "torps" ? r.bought?.torps : r.bought?.fighters;
    // v2.0.7: catalog unit prices ride the response ("never a local copy") —
    // stop dropping them so the client can retire its 75/150 constants.
    return ok({ quantity: bought ?? qty, cost: r.cost, credits: r.player?.credits, prices: r.prices });
  } catch (err: any) {
    return fail(err, "Unable to restock");
  }
}

/**
 * Port control (W2 #358–#363): the docked port's garrison, capture window,
 * raze lock, holder books and the viewer's hold cap — plus the four acts
 * that card drives. Server-shaped; the card reads these fields directly.
 */
export async function portControlStatus(params: { portId: string }): Promise<any> {
  try {
    return ok((await trpc.capture.status.query({ portId: params.portId })) as AnyRec);
  } catch (err: any) {
    return fail(err, "Unable to read the port's defenses");
  }
}

export async function portCapture(params: { portId: string }): Promise<any> {
  try {
    const r = (await trpc.capture.capture.mutate({ portId: params.portId })) as AnyRec;
    return ok({ corpId: r.corpId }, "Port captured for your corporation");
  } catch (err: any) {
    return fail(err, "Could not capture the port");
  }
}

export async function portRaze(params: { portId: string }): Promise<any> {
  try {
    const r = (await trpc.capture.raze.mutate({ portId: params.portId })) as AnyRec;
    return ok({ loot: r.loot ?? 0 }, `Port razed — ${Number(r.loot ?? 0).toLocaleString()} cr in loot`);
  } catch (err: any) {
    return fail(err, "Could not raze the port");
  }
}

export async function portRelease(params: { portId: string }): Promise<any> {
  try {
    await trpc.capture.release.mutate({ portId: params.portId });
    return ok({ released: true }, "Port released");
  } catch (err: any) {
    return fail(err, "Could not release the port");
  }
}

export async function portFortify(params: { portId: string; fighters: number }): Promise<any> {
  try {
    const r = (await trpc.capture.fortify.mutate({ portId: params.portId, fighters: params.fighters })) as AnyRec;
    return ok(
      { bought: r.bought, cost: r.cost, garrison: r.garrison, cap: r.cap },
      `Garrisoned ${Number(r.bought).toLocaleString()} fighters for ${Number(r.cost).toLocaleString()} cr`
    );
  } catch (err: any) {
    return fail(err, "Could not fortify the port");
  }
}

/**
 * Lawful port stake (W2 #364): the docked port's "Buy a stake" quote, the buy,
 * and the captain's stakes list. Server-shaped; the cards read these directly.
 */
export async function portStakeQuote(params: { portId: string }): Promise<any> {
  try {
    return ok((await trpc.capture.stakeQuote.query({ portId: params.portId })) as AnyRec);
  } catch (err: any) {
    return fail(err, "Unable to read the port's stake offer");
  }
}

export async function portBuyStake(params: { portId: string }): Promise<any> {
  try {
    const r = (await trpc.capture.buyStake.mutate({ portId: params.portId })) as AnyRec;
    return ok(
      { price: r.price, levyShare: r.levyShare, dividendPerDay: r.dividendPerDay },
      `Stake bought for ${Number(r.price ?? 0).toLocaleString()} cr — about ${Number(r.dividendPerDay ?? 0).toLocaleString()} cr a day`
    );
  } catch (err: any) {
    return fail(err, "Could not buy a stake");
  }
}

export async function myPortStakes(): Promise<any> {
  try {
    return ok((await trpc.capture.myStakes.query()) as AnyRec);
  } catch (err: any) {
    return fail(err, "Unable to load your port stakes");
  }
}

/**
 * Bank bonds (W3 #382): terms + pool + my bonds, the projected-yield quote,
 * buy (from the bank balance) and early redemption. Server-shaped; the Bonds
 * card on the Banking screen reads these directly.
 */
export async function bankBonds(): Promise<any> {
  try {
    return ok((await trpc.bank.bonds.query()) as AnyRec);
  } catch (err: any) {
    return fail(err, "Unable to load your bonds");
  }
}

export async function bankBondQuote(params: { amount: number }): Promise<any> {
  try {
    return ok((await trpc.bank.bondQuote.query({ amount: params.amount })) as AnyRec);
  } catch (err: any) {
    return fail(err, "Unable to quote a bond");
  }
}

export async function bankBuyBond(params: { amount: number }): Promise<any> {
  try {
    const r = (await trpc.bank.buyBond.mutate({ amount: params.amount })) as AnyRec;
    return ok(
      { bankBalance: r.bankBalance, maturesAt: r.maturesAt, projected: r.projected },
      `Bond bought — ${Number(params.amount).toLocaleString()} cr locked`
    );
  } catch (err: any) {
    return fail(err, "Could not buy the bond");
  }
}

export async function bankRedeemBond(params: { bondId: string }): Promise<any> {
  try {
    const r = (await trpc.bank.redeemBond.mutate({ bondId: params.bondId })) as AnyRec;
    return ok(
      { bankBalance: r.bankBalance, returned: r.returned, fee: r.fee },
      `Bond cashed in — ${Number(r.returned ?? 0).toLocaleString()} cr back to the bank`
    );
  } catch (err: any) {
    return fail(err, "Could not redeem the bond");
  }
}
