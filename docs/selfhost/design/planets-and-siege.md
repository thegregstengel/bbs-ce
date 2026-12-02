---
title: "Planets and siege"
description: "How captains claim planets, grow them into income and fortresses, mine their approaches, and take them from each other."
---


Planets are the territory a captain owns personally. A planet produces commodities and credits every world tick,
stores cargo, shelters landed ships and can be built up into a fortress or a Starbase. Because a planet is worth
having, other captains can raid it and, once its garrison is gone, take it.

## How it works

### Claiming

Unclaimed planets are placed when the galaxy is generated (see [world](world.md)). A captain standing in the planet's
sector claims it for credits and one turn, once they reach the claim level gate. Territory adds an alignment
condition: a planet in Federation space needs a lawful record, a planet in pirate space an outlaw one, and claiming
there moves the captain's alignment further in that direction (see [factions](factions.md)). A fresh claim starts with
a small population, an empty set of structures and a truce during which nobody can attack it.

### Production

Every world tick the planet produces fuel, organics and equipment. Output is the base rate multiplied by four things:
factory level, population, the region the planet sits in, and citadel level. Production lands directly in planet
storage; when storage is full the excess is dropped. Equipment takes two units of storage volume. Each unit that
actually lands in storage also pays the owner an export dividend in credits, so a full, unattended planet stops paying
until it is emptied.
Population grows each tick toward the cap. Below the base cap, a thin population cuts output down to a floor; above
it, each habitat level's worth of extra colonists adds a production bonus. Mining Workers bought at a port can be
deployed to add population immediately.

### Structures

Six structures are built with credits and one turn per build; each level costs more than the last (`floor(base cost ×
multiplier^(level − 1))`). Factory, shield, barracks and citadel each have a captain level gate, and levels above the
classic top level have their own, higher gates.

- **Warehouse** raises the storage cap. **Habitat** raises the population cap and speeds growth.
- **Factory** raises production. **Shield generator** strengthens the planet against raids.
- **Barracks** builds garrison fighters and armory torpedoes every tick, and unlocks minelaying and the armory: a
  landed captain can load fighters and torpedoes onto their ship for one turn, but fighters only above a reserve.
- **Citadel** doubles the garrison cap per level and adds to both production and defense. It needs the factory and the
  shield generator at a set level first.

### Trading post, Starbase and landing

A **trading post** is an optional shop on the planet. It restocks itself from planet storage each tick and sells: to
the port in the same sector at that port's live price, or at a fixed fraction of the market anchor price when no port
is there. Visiting captains can also buy from it. Half of the till moves to the owner's bank each tick; the rest waits
to be collected, and an outlaw captain can rob it. Robbing costs alignment and earns the robber a bounty.

A **Starbase** is the capstone: every classic structure at the top classic level, a large one-time cost and a level
gate. A captain may own one per galaxy. It adds an owner-only vault, can be chosen as the respawn point after losing a
ship (see [hull damage](hull-damage.md)), and for a corporation it holds a shared ship pool and receives fleet cargo.

The owner and their corporation mates can land on a planet. A landed ship cannot be attacked by other captains until
the planet itself falls. Corp policies decide whether members may build on, deposit to or withdraw from each other's
planets. A planet can be transferred only to a member of the owner's own corporation (see [meta-social and
comms](meta-social-and-comms.md)).

### Planetary minelaying

A planet with a barracks can turn garrison fighters and credits into ordinary mines in its own sector. The mines are
identical to mines laid from a ship: same entry trigger, same caps per sector and per owner, same no-deploy zones (see
[conflict](conflict.md)). The conversion is one-way, so every mine laid weakens the garrison that defends the planet
in a siege.

### Siege and capture

Raiding needs PvP to be enabled in the galaxy, the siege level gate, and a target that is owned, not under truce and
not in the attacker's own corporation. Each raid costs one turn and is a single roll:

- Attacker power = fighters, shields and torpedoes, each with its weight. A combat AI module boosts the fighter count.
- Defender power = garrison × its weight × (1 + structure bonus) + a flat amount per shield and citadel level, with a
  minimum floor. The structure bonus multiplies the shield and citadel terms together.
- Win chance = attacker power ÷ (attacker + defender power), nudged by a small random jitter.

On a win the garrison is halved, the attacker takes light losses, and loots a share of each stored commodity (as much
as fits in the hold) plus a capped share of the owner's wallet — never the bank, and nothing from an owner under PvP
immunity. On a loss the attacker loses every fighter and takes heavy damage that strips shields and spills into the
hull, which can destroy the ship; the garrison still loses a fifth.

When the garrison reaches zero, any eligible captain can capture the planet for one more turn. Capture hands over
everything — structures, storage, armory, Starbase and vault — launches the old owner's landed ships into the sector,
and gives the new owner a truce.

## Key numbers (defaults)

| Rule | Default |
| --- | --- |
| Claim cost / turns / level gate | 150,000 credits / 1 turn / level 19 |
| Claim in Federation / pirate space: alignment needed; alignment change | at least +100 / at most −100; +250 / −250 |
| Truce after claim / after capture; world tick | 12 hours / 24 hours; every 4 hours |
| Base production per tick (fuel / organics / equipment) | 35 / 25 / 13 |
| Region multiplier (outer / outer rim); export dividend | ×1.1 / ×1.05; 45 credits per unit stored |
| Starting population / base cap / growth base / production floor | 150 / 500 / 15 per tick / 20% |
| Base storage cap; warehouse storage per level; cost, multiplier | 2,000; +2,000; 5,000, ×1.8 |
| Habitat: population cap, growth, production per level; cost | +250, +10%, +10%; 6,000, ×1.8 |
| Factory: production per level; cost; level gate | +15%; 7,500, ×1.8; level 9 |
| Shield: defense per level, flat defense; cost; gate | +15%, +12; 10,000, ×2.0; level 9 |
| Barracks: fighters and torpedoes per level per tick; cost; gate | 4 and 1; 7,500, ×1.9; level 23 |
| Citadel: production, defense, flat defense per level; cost; gate | +15%, +10%, +25; 25,000, ×2.0; level 35 |
| Citadel prerequisite; garrison cap | factory and shield at level 3; 500, doubled per citadel level |
| Classic top structure level; extended levels | 5; level 6 at captain level 80, 7 at 100, 8 at 100 plus Legend 10 |
| Starbase cost / level gate | 1,500,000 credits / level 51 |
| Armory torpedo cap; garrison reserve | 20 per barracks level; 25% of garrison cap |
| Trading post build / upgrade / top level | 75,000 / 50,000 × current level / 3 |
| Trading post units sold and restocked per level per tick; shelf cap | 20; 200 per level |
| Trading post price with no local port; till auto-banked | 90% of anchor; 50% per tick |
| Trading post robbery: alignment needed, share taken, alignment change | −500 or lower, 50%, −2 |
| Minelaying: fighters and credits per mine; max per lay; level gate; turns | 6 and 150; 20; level 8; 1 |
| Siege weights (fighters / shields / torpedoes; combat AI; garrison) | 0.8 / 1.2 / 2.0; ×1.2; 0.8 |
| Defender power floor; win-chance jitter; garrison surviving a lost / a held defense | 10; ±0.02; 50% / 80% |
| Attacker losses on a win (scaled by 1 − win chance); on a loss | 30% of fighters, 20% of shields; all fighters, 75% of shields + hull |
| Loot: storage share; wallet share and cap | 25%; 10%, capped at 5,000 |
| Siege level gate; raid and capture turns | level 29; 1 and 1 |

<!-- source: packages/domain/src/planets.ts → DEFAULT_PLANET_CONFIG.claimCost = 150_000, claimTurnCost = 1, claimAlignmentGate = 100, claimAlignmentReward = 250, claimTruceHours = 12, siege.captureTruceHours = 24 -->
<!-- source: packages/domain/src/progression.ts → DEFAULT_PROGRESSION_CONFIG.gates: action planet_claim 19, action port_siege 29 (apps/game/src/routers/planets.ts uses it for planet raids and capture), action starbase_build 51, structure factory 9, shield 9, barracks 23, citadel 35; TURN_COSTS.planetLayMines = 1, planetLoadArmory = 1 -->
<!-- source: packages/domain/src/turns.ts → DEFAULT_CYCLE_INTERVAL_HOURS = 4; packages/domain/src/planets.ts → storageUsed(): equipment × 2 -->
<!-- source: packages/domain/src/planets.ts → baseRates = { fuel: 35, organics: 25, equipment: 13 }, regionMultipliers = { outer: 1.1, outer_rim: 1.05 }, exportCreditsPerUnit = 45, startPopulation = 150, basePopulationCap = 500, populationBaseGrowth = 15, populationFloor = 0.2, baseStorageCap = 2_000 -->
<!-- source: packages/domain/src/planets.ts → warehouseCapPerLevel = 2_000, habitatCapPerLevel = 250, habitatGrowthBonusPerLevel = 0.1, habitatProductionBonusPerLevel = 0.1, factoryBonusPerLevel = 0.15, fightersPerBarracksLevel = 4; DEFAULT_PLANET_ARMORY_CONFIG.torpsPerBarracksLevel = 1, torpCapPerBarracksLevel = 20, garrisonReserveFraction = 0.25 -->
<!-- source: packages/domain/src/planets.ts → structures: warehouse 5_000 ×1.8, habitat 6_000 ×1.8, factory 7_500 ×1.8, shield 10_000 ×2.0, barracks 7_500 ×1.9, citadel 25_000 ×2.0; structureTurnCost = 1 -->
<!-- source: packages/domain/src/planets.ts → siege.shieldDefenseBonusPerLevel = 0.15, siege.structuralDefensePerShieldLevel = 12, siege.structuralDefensePerCitadelLevel = 25, citadelDefenseBonusPerLevel = 0.1, citadelProductionBonusPerLevel = 0.15, citadelGateLevel = 3, garrisonCap = 500, citadelCapMultiplierBase = 2, structureMaxLevel = 5 -->
<!-- source: packages/domain/src/planets.ts → DEFAULT_STRUCTURE_LEVEL_GATES: "6" minLevel 80, "7" minLevel 100, "8" minLevel 100 + legendUnlock structure.l8; packages/domain/src/legend.ts → structure.l8 = Legend 10 -->
<!-- source: packages/domain/src/planets.ts → starbaseCost = 1_500_000; apps/game/src/repos/planets.ts → buildStarbase: one Starbase per player per galaxy -->
<!-- source: packages/jobs/src/tradingPosts.ts → TRADING_POST.buildCost = 75_000, upgradeCostPerLevel = 50_000 (charged × current level in upgradeTradingPost), maxLevel = 3, unitsPerTickPerLevel = 20, priceFactor = 0.9, robAlignmentGate = -500, robShare = 0.5, robAlignDelta = -2 -->
<!-- source: packages/domain/src/planets.ts → DEFAULT_TRADING_POST_RESTOCK_CONFIG.unitsPerLevelPerTick = 20, stockCapPerLevel = 200; DEFAULT_TRADING_POST_SALES_CONFIG.tillAutoBankPct = 0.5; DEFAULT_PLANET_DEFENSE_CONFIG.fightersPerMine = 6, mineLayCreditCost = 150, maxMinesPerLay = 20, layLevelGate = 8 -->
<!-- source: packages/domain/src/planets.ts → siege.fighterWeight = 0.8, shieldWeight = 1.2, torpWeight = 2.0, combatAiBoost = 1.2, garrisonWeight = 0.8, defenderPowerFloor = 10, winProbJitter = 0.02, garrisonSurvivalOnWin = 0.5, garrisonSurvivalOnLoss = 0.8, winFighterAttritionRate = 0.3, winShieldAttritionRate = 0.2, defeatLossRate = 0.75 -->
<!-- source: packages/domain/src/planets.ts → siege.lootStoragePct = 0.25, lootWalletPct = 0.1, lootWalletCap = 5_000, attackTurnCost = 1, captureTurnCost = 1 -->

## How it connects

- **[Progression](progression.md):** claiming, structures, the Starbase, minelaying and siege are level-gated; building pays XP.
- **[Factions](factions.md):** territory sets the claim alignment gate and reward; robbing a trading post is an outlaw act.
- **[Market](market.md):** trading posts sell into the local port's live price and move its stock like any other seller.
- **[Conflict](conflict.md):** planet-laid mines are ordinary ordnance; PvP immunity protects an owner's wallet from the skim.
- **[Hull damage](hull-damage.md):** a lost raid uses the same shield-to-hull spill; a Starbase is a respawn choice.

## What a sysop can change

Almost everything above is in the `planet_config` key of `game_config`: claim cost and gates, production rates, every
structure's cost curve, the `siege` block, and the optional `defense` (minelaying), `armory`, `xp`, `tradingPost`,
`tradingPostShop` and `tradingPostSales` blocks. Optional blocks may be partial; missing fields use the defaults.
Setting `defense.layMinesEnabled` to false turns minelaying off, and an empty `structureLevelGates` removes the
extended structure levels. Level gates for claiming, structures, siege and the Starbase are in `progression`. Turn costs
for minelaying and armory loading are in `turn_costs`. Mine damage and caps are in `ordnance`. The trading post build
cost, upgrade cost, top level and robbery rules are fixed in the server code and are not configurable.
