---
title: "Mercenaries and trader interactions"
description: "How hired retinues help against computer-controlled ships, and how captains trade with or rob the trader ships they meet in space."
---

This page covers two small systems that make the space between ports more
interesting. A **retinue** is a wing of mercenaries a captain hires to fight
beside them against computer-controlled ships (NPCs). **Trader interactions**
let a captain deal with, or rob, the NPC trader ships they meet in a sector.
Both give credits something to do and give NPC encounters a choice other
than "attack".

## Mercenaries

**Hiring.** Mercenaries are hired in person at ports that recruit. By default
the Stardock recruits for the Federation line (the Federation Auxiliary) and
pirate ports and the Pirate Haven recruit for the pirate line (the Cutthroat
Company). The two lines have different names and the same numbers.

**Three tiers.** Each tier has a level requirement, a signing fee and a wage.
A captain holds one contract at a time. Hiring again replaces the current
contract with no refund, and dismissing a retinue pays nothing back. Hiring
costs credits and no turns.

**Alignment.** Each line refuses captains who are hostile to its side. A
captain at alignment −300 or lower cannot hire the Federation line; a captain
at +300 or higher cannot hire the pirate line. Captains in between can hire
either.

**What a retinue does.** It multiplies the captain's combat power in fights
against NPCs only. It is never applied in a fight against another player, in
a port siege or in a planet siege; those fights resolve exactly as if the
contract did not exist.

**Wages and the end of a contract.** The wage is taken from the captain's
wallet at each world tick (the server's regular 4-hour update). The bank is
never touched. A contract ends when:

- the wallet cannot cover the wage — the retinue leaves before any charge;
- the contract reaches its maximum length;
- the captain loses an NPC fight the retinue took part in;
- the captain dismisses it or hires another.

## Trader interactions

NPC trader ships roam the galaxy. A captain in the same sector can look at a
trader's manifest (what it carries and at what price) and then trade or rob.

**Trading.** A trader sells every ordinary commodity and buys it back, at
prices derived from the standard port's base price: the captain pays a markup
to buy and receives a discount when selling. A trader is always a worse deal
than a port; the point is convenience. The captain's Merchant Guild standing
adjusts these prices the same way it does at ports. Each transaction costs a
turn, and a trader will deal with the same captain only a limited number of
times. How much a trader carries depends on its tier; stock is rolled between
half and all of the tier's cap.

**Off-market goods.** Outside the Federation core a trader may also carry one
lot of contraband, more often the further out the sector is. It is priced
above what a fence charges, and a trader never buys contraband. Buying it
needs the same level as buying at the black market (level 5 by default); goods
taken in a robbery have no level requirement.

**Robbing.** Robbing costs a turn and cannot be done while the captain is
under combat immunity. The trader first decides whether to yield: the chance
is the captain's predicted chance of winning the fight, less an offset, kept
inside a floor and a ceiling. If the trader yields, the captain takes the loot
and the trader leaves the galaxy. If it resists, a normal fight follows; a win
pays the same loot, a loss damages the captain's ship and ends any retinue
contract.

**Loot** is credits from the NPC loot table plus a tier-sized quantity of one
commodity, as far as the hold has room.

**Consequences apply whether or not the robbery succeeds:** alignment falls,
Merchant Guild standing falls, and pirate standing rises with the trader's
tier. A robbery in the policed regions (the Federation core, Federation space
and the inner region) also adds to the captain's Federation bounty. XP is paid
only on success.

**Named traders** carry and yield several times as much, and robbing one
counts double toward the Federation bounty.

## Key numbers

| Retinue tier | Combat bonus vs NPCs | Level | Signing fee | Wage per tick |
|---|---|---|---|---|
| Escort Wing | +4% | 5 | 2,000 | 250 |
| Veteran Wing | +8% | 12 | 8,000 | 750 |
| Elite Wing | +12% | 22 | 25,000 | 2,000 |

| What | Default |
|---|---|
| Maximum contract length | 12 ticks (48 hours at 4 hours per tick) |
| Alignment that locks a line out | 300 on the opposing side |
| Highest bonus a tier may be given | 15% |
| Trader sells to you at | 1.35 × standard port base price |
| Trader buys from you at | 0.65 × standard port base price |
| Transactions per captain per trader (Guild standing per honest one) | 3 (+1) |
| Turn cost to hire / per trade / per robbery | 0 / 1 / 1 |
| Trader stock cap per commodity, tiers 1 / 2 / 3 | 20 / 60 / 150 units |
| Robbery cargo, tiers 1 / 2 / 3 | 5–15 / 15–40 / 40–100 units |
| Named trader: stock and loot / bounty weight | ×5 / ×2 |
| Contraband chance: Fed core / Fed space / inner / middle / outer / outer rim | 0% / 5% / 10% / 20% / 30% / 35% |
| Contraband lot size | 3–10 units |
| Contraband price | 1.25 × the fence price |
| Yield chance | win chance − 0.15, never below 5% or above 90% |
| Robbery: alignment / Merchant Guild standing | −10 / −25 (standing never below 0) |
| Robbery: pirate standing | +5 per trader tier |
| Robbery: XP on success | 15 per trader tier |

<!--
source: packages/domain/src/mercenaries.ts → DEFAULT_MERCENARIES_CONFIG.tiers (bonus 0.04 / 0.08 / 0.12; minLevel 5 / 12 / 22; hireFee 2_000 / 8_000 / 25_000; wagePerTick 250 / 750 / 2_000)
source: packages/domain/src/mercenaries.ts → DEFAULT_MERCENARIES_CONFIG.maxContractTicks = 12; apps/worker/src/index.ts → galaxy-tick schedule "0 */4 * * *"
source: packages/domain/src/mercenaries.ts → DEFAULT_MERCENARIES_CONFIG.alignmentGate = 300 (canHireLine); MERC_BONUS_CAP = 0.15; DEFAULT_MERC_HIRING_ARCHETYPES (stardock, pirate, pirate_haven)
source: packages/domain/src/progression.ts → turn-cost defaults mercHire = 0, npcTrade = 1, npcRob = 1
source: packages/domain/src/trader-interactions.ts → DEFAULT_TRADER_INTERACTIONS_CONFIG.buyMarkup = 1.35, sellDiscount = 0.65, maxTransactionsPerNpc = 3, namedMultiplier = 5
source: packages/domain/src/factions.ts → DEFAULT_FACTION_CONFIG.standingRewards.guildTradeLeg = 1
source: packages/domain/src/trader-interactions.ts → tiers manifestUnits 20 / 60 / 150; lootUnits [5,15] / [15,40] / [40,100]; rollTraderManifest stock = depth × (0.5 + 0.5 × rng)
source: packages/domain/src/progression.ts → gates action blackmarket_buy minLevel 5; enforced for trader buys in apps/game/src/routers/npc.ts (requireGate)
source: packages/domain/src/trader-interactions.ts → contraband.carryChanceByRegion { fed_core 0, fed_space 0.05, inner 0.1, middle 0.2, outer 0.3, outer_rim 0.35 }, unitsMin 3, unitsMax 10, priceMultiplier 1.25
source: packages/domain/src/trader-interactions.ts → rob.yieldOffset 0.15, yieldMin 0.05, yieldMax 0.9, alignmentDelta -10, guildStandingLoss 25, pirateStandingPerTier 5, xpPerTier 15, namedHeatMultiplier 2, heatRegions [fed_core, fed_space, inner]
source: apps/game/src/repos/npcTraders.ts → standing.guild = Math.max(0, …); XP only when won; desertOnLoss when not won and not yielded
-->

## How it connects

- **[Conflict](conflict.md).** The retinue bonus is one more multiplier in the
  combat resolver, attached only when the opponent is an NPC. A robbery that
  is resisted is an ordinary fight, and its win chance comes from the same
  resolver, and a loss does [hull damage](hull-damage.md) like any other.
  Robberies in policed regions raise the Federation bounty.
- **[Market](market.md).** Trader prices come from the standard port's base
  prices and the same Guild price band ports use.
- **[Smuggling](smuggling.md).** Contraband bought from a trader is ordinary
  contraband: patrols can scan for it, and a trader never buys it back.
- **[Factions](factions.md).** Alignment decides which line will sign; trading
  and robbing move Guild and pirate standing.
- **[Progression](progression.md).** Tiers are level-gated, and a season's
  pinned rules can set their own levels for each tier.

## What a sysop can change

- **`mercenaries`** — the tier table, `maxContractTicks`, `desertOnLoss`,
  `alignmentGate`, the line and tier names, and which port types recruit for
  which line. Tiers must rise in bonus, fee and level, and no bonus may
  exceed the cap.
- **`trader_interactions`** — `buyMarkup` (must stay above 1), `sellDiscount`
  (must stay below 1), per-tier stock and loot, the transaction limit, the
  named-trader multiplier, the contraband block and the whole `rob` block.
- **`turn_costs`** — `mercHire`, `npcTrade` and `npcRob`.
- Both can be set per server or per galaxy; with nothing stored, the defaults apply.
