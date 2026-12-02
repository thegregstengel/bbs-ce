---
title: "Smuggling"
description: "How contraband is bought from fences, sold at a premium under detection risk, and hunted by Federation patrol customs scans."
---


Smuggling is the high-risk trading career. *Contraband* is illegal cargo
bought from a *fence* and sold at a premium elsewhere — the closer to the
Federation's core, the higher the price and the risk. A successful run pays
more per hold than honest trading; a failed one costs the cargo and a fine.

## How it works

**Contraband types.** There are three by default. Each maps to an ordinary
commodity, is priced from it and fills the same hold space (two holds per unit
for the equipment types). It cannot be sold through the normal market.

**Buying.** Contraband is bought at a fence: any port with the `blackmarket`
service, which in the default catalog means Black Markets, Pirate Bases and
the Pirate Haven. The shelf price is the local port's current sell price for
the matching commodity, times the type's *buy factor*. Each purchase is capped
in units, costs turns, is never detected and does not move the port's stock.
Buying is locked behind a level.

**Selling to a fence.** Selling back to any fence is safe — no detection — but
pays less than the shelf price, so a round trip at a fence always loses.

**Selling everywhere else.** In a sector with any other port, the sale price
is the local sell price for the matching commodity, times the type's *sell
multiplier*, times the region's *heat bonus*. Each sale rolls once against the
region's *sale detection* chance. A detected sale pays nothing: the units are
confiscated, the captain pays a fine based on what the sale would have been
worth (limited to the credits in their wallet) and loses alignment. Selling is
locked behind a higher level than buying, costs turns, and drops a ship cloak.

**Patrol customs scans.** Meeting a Federation patrol while moving or warping
triggers a customs scan, at most once per cooldown period.

- A captain with no contraband passes, and gains a little alignment for it.
- Some hulls hide part of their holds. If all the contraband aboard fits in
  the hidden space, no scan registers.
- Otherwise the scan rolls against the scan chance. Passing costs nothing.
- When caught, customs takes only the contraband that does not fit in the
  hidden space, most valuable first. The captain pays a fine based on what
  the seized cargo cost them, and loses alignment.
- A captain who has switched on *auto-bribe* and can afford it pays a bribe
  instead: the cargo stays aboard, at a smaller alignment cost.

**Counters.** The scan chance starts at a base value and is lowered by:

- a Goods Cloaking Device — a consumable sold at fences, used up by one scan
  attempt whether or not it succeeds;
- Stealth Plating — a permanent ship module;
- the smuggler role, which grows with the amount of contraband sold.

The chance never drops below a floor. A False Manifest module rerolls one
failed scan per day. A Full-Hold Cloak makes the hold read as empty while it
lasts.

**Hidden holds.** Hulls in the pirate line (smuggling, raider and corsair
roles) hide a fixed share of their holds. Five smuggling hulls add *hidden
compartments* on top, which also lower the sale detection chance by the same
percentage.

## Key numbers (defaults)

| Contraband | Maps to | Buy factor | Max units per purchase | Sell multiplier |
|---|---|---|---|---|
| Stolen Equipment | equipment | 0.8 | 50 | 2.0 |
| Illicit Organics | organics | 0.8 | 50 | 2.0 |
| Black Tech | equipment | 1.0 | 30 | 3.5 |

| Region | Heat bonus | Sale detection |
|---|---|---|
| Federation core | 2.0 | 22% |
| Federation space | 1.7 | 18% |
| Inner | 1.4 | 12% |
| Middle | 1.2 | 8% |
| Outer | 1.05 | 4% |
| Outer rim | 1.0 | 1% |

| Rule | Default |
|---|---|
| Level to buy contraband | 5 |
| Level to sell contraband | 15 |
| Turn cost to buy / to sell | 1 / 1 |
| Fence buy-back price | 0.7 × local sell price |
| Fine on a detected sale | 50% of the sale value, at least 500 credits |
| Alignment on a detected sale | −25 |
| Patrol scan chance, base / floor | 75% / 5% |
| Goods Cloaking Device | −50 points; 750 credits each |
| Stealth Plating | −30 points; 15,000 credits, level 15 |
| Smuggler role | −2 points per tier, up to −8 |
| Scan cooldown | 30 minutes |
| Fine when cargo is seized | 10% of the seized cargo's cost |
| Bribe | 25% of the seized cargo's cost, between 500 and 25,000 credits |
| Alignment: caught / bribed / clean scan | −5 / −2 / +2 |
| Hidden holds on pirate-line hulls | 25% of holds |
| Hidden compartments (five smuggling hulls) | 15%, 25%, 30%, 35%, 60% of holds |
| False Manifest | 20,000 credits, level 15, pirate-aligned only |
| Full-Hold Cloak | 25,000,000 credits for 24 hours |

<!-- source: packages/domain/src/smuggling.ts → DEFAULT_CONTRABAND_CATALOG.rows (mapsTo, buyFactor 0.8/0.8/1.0, maxUnitsPerTxn 50/50/30, sellMultiplier 2.0/2.0/3.5) -->
<!-- source: packages/domain/src/smuggling.ts → DEFAULT_SMUGGLING_CONFIG.regions (heatBonus 2.0/1.7/1.4/1.2/1.05/1.0; saleDetection 0.22/0.18/0.12/0.08/0.04/0.01) -->
<!-- source: packages/domain/src/progression.ts → DEFAULT_PROGRESSION_CONFIG.gates: action blackmarket_buy minLevel 5, contraband_sell minLevel 15; apps/game/src/routers/smuggling.ts → requireGate on buy and sell -->
<!-- source: packages/domain/src/progression.ts → TURN_COSTS.smuggleBuy = 1, smuggleSell = 1 -->
<!-- source: packages/domain/src/smuggling.ts → DEFAULT_SMUGGLING_CONFIG.fenceMultiplier = 0.7, saleFinePct = 0.5, saleFineMin = 500, alignmentSaleDetected = -25 -->
<!-- source: packages/domain/src/smuggling.ts → patrolScanBase = 0.75, patrolScanFloor = 0.05, goodsCloakReduction = 0.5, stealthPlatingReduction = 0.3, scanCooldownMinutes = 30 -->
<!-- source: packages/domain/src/smuggling.ts → seizureFinePct = 0.1, bribePct = 0.25, bribeMin = 500, bribeMax = 25000, alignmentScanCaught = -5, alignmentBribe = -2, DEFAULT_CLEAN_SCAN_ALIGNMENT = 2, pirateHullCapacityPct = 0.25 -->
<!-- source: packages/domain/src/roles.ts → DEFAULT_ROLES_CONFIG.smuggler.scanReductionPerTier = 0.02, scanReductionCap = 0.08 -->
<!-- source: packages/domain/src/items.ts → goods_cloaking_device price = 750, requiresService "blackmarket" -->
<!-- source: packages/domain/src/techhub.ts → stealth_plating cost = 15000, minLevel = 15; false_manifest cost = 20000, minLevel = 15, factionLock "pirate" -->
<!-- source: packages/domain/src/ship-catalog-defaults.ts → hidden_compartments value 0.15 (plunder_barge), 0.25 (marauder_fortune), 0.3 (ghost_galleon), 0.35 (smugglers_paradise), 0.6 (phantom_manifest) -->
<!-- source: packages/domain/src/luxury.ts → DEFAULT_LUXURY_CATALOG.items.full_hold_cloak price = 25000000, durationHours = 24 -->
<!-- source: packages/domain/src/market-catalog-defaults.ts → archetypes with "blackmarket" in services: pirate, blackmarket, pirate_haven; equipment volumePerUnit = 2 -->
<!-- source: apps/game/src/repos/smuggling.ts → runPatrolScan(): cooldown, clean-scan reward, overflow-only seizure, auto-bribe, device consumed on attempt, one False Manifest reroll per day -->

## How it connects to other systems

- **[Market](market.md)**: every contraband price starts from the local port's
  sell price for the matching commodity.
- **[Factions](factions.md)**: busts, bribes and clean scans all move
  alignment, and fences obey the same docking rules as any port service.
- **[Mercenaries and traders](mercenaries-and-traders.md)**: roadside traders
  may sell contraband, behind the same buying level.
- **[Meta-social and comms](meta-social-and-comms.md)**: units of contraband
  sold (not confiscated) drive the smuggler role and a leaderboard.
- **[Bank](bank.md)**: fines, paid from the wallet, feed the bond pool.
- **[World](world.md)** regions set heat and detection; **[progression](progression.md)**
  sets the level gates and turn costs.

## What a sysop can change

- `contraband` — the contraband types: name, matching commodity, buy factor,
  purchase cap, sell multiplier. Types can be added or swapped freely.
- `smuggling_config` — the regional table and every scan, fine, bribe,
  cooldown and alignment value on this page.

The server checks both keys together with the market catalog and refuses a
combination in which a fence buys back at or above its own shelf price, or in
which the expected profit per hold of a contraband run — after pricing in
detected sales — does not beat the honest-trade benchmark
(`honestMarginPerHoldBenchmark`, default 8 credits per hold) in every region.

Related keys: `port_archetypes` (which ports are fences), `progression` (level
gates), `turn_costs`, `roles` (smuggler perk), `items`, `techhub` and
`luxury_catalog` (the counters), and `ship_classes` (hidden compartments).

<!-- source: packages/domain/src/smuggling.ts → DEFAULT_SMUGGLING_CONFIG.honestMarginPerHoldBenchmark = 8 -->
