---
title: "Conflict: ordnance and port capture"
description: "How mines and other deployables defend a sector, and how a corporation sieges, captures, holds and loses a trading port."
---

The conflict system is covered across two pages. This page explains
ordnance (things a captain leaves behind in a sector) and port capture.
Ship combat, bounties and fleets are on
[Conflict: combat, bounties and fleets](conflict.md).

Ordnance makes a sector dangerous or watched while its owner is away. Port
capture gives corporations something to fight over: a held port pays its
holder, costs upkeep, and can always be taken back.

## Ordnance

**Buying and placing.** Ordnance is bought at a starport's supply desk as
inventory items and placed in the captain's current sector for a turn.
Nothing can be placed in Federation regions or in safe zones. Each type has
a ceiling per sector (counting every owner together) and a ceiling per
captain across the galaxy. A captain who owns a planet in the sector may
exceed the sector ceiling for mines by a fixed bonus.

**Mines.** Mines are the only ordnance that fires by itself. When a ship
enters a sector, every hostile mine there rolls to trigger, up to a cap that
grows with the size of the field. Each triggered mine is used up and deals
its attack value times a random multiplier. A captain's own mines and their
corporation mates' mines never fire on them, and immune captains pass
untouched. The lowest-tier hulls cannot be destroyed by one entry: the hit
leaves them at 1 hull, once.

**Passive ordnance.** Sentry drones, turrets and sensor buoys do not fire
on entry. They add to the strength of the field when someone attacks it,
and buoys report arrivals to their owner. A cloak field has no attack or
defense, hides nothing, and expires after a fixed time; it is retired — no
longer sold, though captains who hold one can still deploy it. Scans report ordnance only from a
minimum StarNav level; see [StarNav](starnav.md).

**Clearing a field.** A captain can attack the hostile ordnance in a
sector. The ship's strength (fighters and torpedoes) is compared with the
field's strength (every unit's attack plus defense), with a random swing.
A win removes the whole hostile field. A loss costs most of the ship's
fighters and deals heavy damage to shields and hull. Federation patrol
hulls of a minimum tier can instead sweep mines by spending torpedoes, and
an owner can scoop their own mines back into inventory. Deployed ordnance
also shrinks by a percentage every day, so an untended field disappears.

## Port capture

**Siege.** Any captain at a port can attack it, except the protected
starport types. A port's garrison is seeded from the value of its stock.
Each siege round compares the ship (fighters, shields, torpedoes) with the
garrison. A won round halves the garrison and pays the attacker a small
skim of the port's stock value. A lost round costs the attacker heavily, as
with a lost ordnance attack. There is a cooldown between one captain's
attacks on the same port, and attacking moves the captain's alignment
depending on whose port it is.

**Capture or raze.** When the garrison reaches zero the port is open until
the next 4-hour world tick. A captain in a corporation can capture it for
the corporation, if the corporation is below its hold cap. Any attacker can
instead raze it: the port is destroyed until the next tick and pays a larger
loot, but the same port cannot be razed again for some days.

**Holding.** A captured port is protected by a truce, then defended by a
garrison that regrows each tick and that members can pay to fortify. The
holding corporation receives a share of the tax paid on trades there and a
levy minted each tick in proportion to the port's stock value. Its members
trade at a reduced tax rate; everyone else pays a small extra levy.

Each tick the corporation bank is charged upkeep; after consecutive unpaid
ticks the port reverts to neutral. Officers and leaders can release a port.

**Stakes.** A captain aligned with the Federation can buy a stake in an
ordinary port. The price is burned, and each tick the stake pays a share of
that port's levy, taken out of the holder's share. A pirate-side capture or
a raze wipes the stakes.

## Key numbers (defaults)

| Rule | Value |
|---|---|
| Turn cost: deploy / attack a field / recover / sweep | 1 / 1 / 1 / 1 |
| Mines: price, sector cap (planet owner), per-captain cap, attack, decay per day | 250, 100 (+50), 500, 8, 2% |
| Sentry drones: price, sector cap, per-captain cap, attack, defense, decay | 1,500, 50, 20, 5, 3, 3% |
| Turrets: price, sector cap, per-captain cap, attack, defense, decay | 3,000, 20, 8, 12, 2, 3% |
| Sensor buoys: price, sector cap, per-captain cap, defense, decay | 800, 10, 5, 1, 1% |
| Cloak fields (retired, not sold): sector cap, per-captain cap, lifetime | 1, 2, 48 hours |
| Mine triggers per entry | at least 3, one more per 10 mines, at most 10 |
| Mine trigger chance per mine / damage per trigger | 60% / attack × 4 to 6 |
| Hull tier protected from one-entry destruction | tier 1 |
| Field attack: ship strength / random swing and limits | fighters × 2 + torpedoes × 5 / ±20%, 5% to 95% |
| Lost field attack or lost siege round | 75% of fighters, and 75% of shields plus hull as damage |
| Mine sweeping | Federation patrol hulls of tier 3 and up, 1 torpedo per mine |
| No-deploy regions / StarNav level that reveals ordnance | Federation core and Federation space / 2 |
| Siege turn cost / cooldown per captain per port | 3 / 1 hour |
| Siege weights (fighters / shields / torpedoes) | 0.8 / 1.2 / 2.0 |
| Garrison seed | stock value ÷ 100,000, between 30 and 200 fighters |
| Garrison regrowth per tick / garrison left after a won or lost round | 10% of the seed / 50% or 80% |
| Skim for a won round | 0.05% of stock value, between 2,000 and 10,000 |
| Raze loot / raze lock | 10% of stock value up to 100,000 / 7 days |
| Truce after capture / ports a corporation can hold | 24 hours / 1 + one per 3 members |
| Holder's share of trade tax / member tax rate / levy on everyone else | 50% / half / +1 percentage point |
| Levy / upkeep per tick | 0.2% / 0.1% of stock value (upkeep at least 500) |
| Unpaid ticks before the port reverts / fortify price and limit | 2 / 150 per fighter, up to twice the seed |
| Alignment per attack: pirate or black-market / ordinary / Federation port | +10 / −10 / −25 |
| Protected port types | stardock, Federation, pirate haven, merchant exchange |
| Stake price / dividend / stakes per port / per captain | 5% of stock value (at least 25,000) / 10% of the levy / 4 / 5 |

<!-- source: packages/domain/src/progression.ts → TURN_COSTS ordnanceDeploy = 1, ordnanceAttack = 1, ordnanceRecover = 1, ordnanceSweep = 1 -->
<!-- source: packages/domain/src/ordnance.ts → DEFAULT_ORDNANCE_CATALOG.types (mines, sentry_drones, turrets, sensor_buoys, cloak_fields: sectorCap, playerCap, ownedPlanetSectorBonus, attack, defense, decayPerDay, expiryHours) -->
<!-- source: packages/domain/src/items.ts → items catalog prices proximity_mine 250, sentry_drone 1500, turret 3000, sensor_buoy 800, cloak_field 5000 -->
<!-- source: packages/domain/src/items.ts → RETIRED_ITEM_KEYS = { cloak_field } (not listed by items.catalog, purchase refused) -->
<!-- source: packages/domain/src/ordnance.ts → mineTriggerChance = 0.6, mineTriggerCap = 3, DEFAULT_MINE_TRIGGER_SCALING { minesPerTrigger: 10, maxTriggers: 10 }, mineDamageRollMin = 4, mineDamageRollMax = 6 -->
<!-- source: packages/domain/src/ordnance.ts → DEFAULT_MINE_SURVIVAL_FLOOR_MAX_TIER = 1; applyMineDamage leaves hull at 1 -->
<!-- source: packages/domain/src/ordnance.ts → shipOrdnancePower: fighters × 2 + torps × 5; attackSwing = 0.2; clamp 0.05–0.95 -->
<!-- source: packages/domain/src/combat/config.ts → DEFEAT_LOSS_RATE = 0.75; packages/domain/src/capture.ts → defeatLossRate defaults to it -->
<!-- source: packages/domain/src/ordnance.ts → DEFAULT_MINE_SWEEP { minTier: 3, torpsPerMine: 1 }; noDeployRegions = ["fed_core", "fed_space"]; DEFAULT_DEPLOYABLE_DETECTION_LEVEL = 2 -->
<!-- source: packages/domain/src/capture.ts → DEFAULT_CAPTURE_CONFIG attackTurnCost = 3, attackCooldownMs = 60 × 60 × 1000, truceHours = 24; corpHoldCap: minHoldCap = 1, holdCapBase = 1, membersPerPort = 3 -->
<!-- source: packages/domain/src/capture.ts → resolveSiege: fighters × 0.8, shields × 1.2, torps × 2.0; garrisonAfter × 0.5 on a win, × 0.8 on a loss -->
<!-- source: packages/domain/src/capture.ts → garrisonSeedDivisor = 100000, garrisonSeedMin = 30, garrisonSeedMax = 200, garrisonRegrowthPerTick = 0.1, neutralRegrowthPerTick = 0.1 -->
<!-- source: packages/domain/src/capture.ts → winSkimFactor = 0.0005, winSkimFloor = 2000, winSkimCap = 10000, razeLootFactor = 0.1, razeLootCap = 100000, razeLockDays = 7 -->
<!-- source: packages/domain/src/capture.ts → taxSkim = 0.5, memberTaxFactor = 0.5, occupationLevyPp = 0.01, levyFactor = 0.002, upkeepFactor = 0.001, upkeepFloor = 500, delinquencyTicks = 2, fortifyCostPerFighter = 150, fortifyCapMultiple = 2 -->
<!-- source: packages/domain/src/capture.ts → alignmentDeltaUnderworldPort = 10, alignmentDeltaNeutralPort = -10, DEFAULT_FEDERATION_PORT_SIEGE_ALIGNMENT = -25; protectedArchetypes = ["stardock", "federation", "pirate_haven", "merchant_exchange"] -->
<!-- source: packages/domain/src/capture.ts → stakePriceFactor = 0.05, stakePriceFloor = 25000, stakeLevyShare = 0.1, maxStakesPerPort = 4, maxStakesPerPlayer = 5 -->
<!-- source: packages/domain/src/turns.ts → DEFAULT_CYCLE_INTERVAL_HOURS = 4 (the world tick) -->

## How it connects to other systems

- [Hull damage](hull-damage.md): mine hits, lost field attacks and lost
  siege rounds all use the same shields-then-hull damage rule.
- [Market](market.md): a port's stock value sets its garrison, skim, levy,
  upkeep and stake price, and the tax skim is taken inside each trade.
- [Factions](factions.md): attacking ports moves alignment, and only
  Federation-aligned captains can buy stakes.
- [Planets and siege](planets-and-siege.md): a planet raises its owner's
  mine ceiling in the sector and can lay mines from its garrison.
- [Corp alignment](corp-alignment.md), when enabled, limits which ports a
  corporation may hold and changes the levy. Corporations themselves are in
  [meta-social and comms](meta-social-and-comms.md).

## What a sysop can change

- `ordnance` — each type's caps, attack, defense and decay; the mine
  trigger, damage, survival and sweeping rules; no-deploy regions; the
  StarNav level that reveals ordnance. `items` holds the purchase prices.
- `capture_config` — the port capture numbers above, including the loss
  rate for a lost siege round.
- `turn_costs` — deploying, attacking, recovering and sweeping ordnance,
  and the capture or raze step (`captureFollowup`).
- The loss rate for a lost field attack, the siege stat weights and the
  garrison loss per round are fixed in the server code.
