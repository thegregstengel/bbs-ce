---
title: "Progression"
description: "How turns pace play, how experience becomes levels, what each level unlocks, and how rank titles and Legend ranks work."
---

Progression is the pacing system. **Turns** limit how much a captain can do
in a day, **experience (XP)** measures what they have done, and **levels**
turn XP into unlocks: bigger hulls, planet structures, sieges, fleets. Rank
titles and Legend ranks sit on top as recognition. All of it belongs to one
season and starts again in the next.

## How it works

### Turns

Almost every action costs turns: moving one sector, a trade, a fight,
deploying ordnance. A captain's turns live in a tank with a cap.

Time is divided into **turn cycles** on a grid that starts at midnight UTC.
At each cycle boundary the tank regenerates, in one of two modes:

- **Reset** (the default): each boundary refills the tank to its cap. Unused
  turns are lost.
- **Accrue** ("banked turns"): each boundary adds a fixed grant, up to the
  cap. A captain who misses a cycle keeps the turns they did not use.

A new captain starts with a full tank in reset mode, or one grant in accrue
mode. Turns never carry from one season to the next. Some costs are formulas. A warp costs the number of hops divided by the warp
drive level, rounded up, and at least one. An active scan costs its radius
times the per-ring rate. A tesseract jump has one flat cost.

**Provisions** are extra turns bought with credits at a port with the
supplies service. Each turn bought within a cycle costs more than the last,
up to a ration per cycle. The **world tick** is separate: it runs on its own fixed schedule and drives
planet production, port upkeep and shield regeneration. Changing the turn
cycle length does not move it.

### XP

XP comes from seven sources: exploration, trade, combat, missions, landmarks,
goals and planets. Every award is the base amount × the source's weight × the
season's XP multiplier × any XP booster the captain has running, rounded down.

- **Exploration** pays on the first visit to a sector, with bonuses when the
  sector has a port, a planet or a landmark.
- **Trade** has two modes. In *volume* mode every buy and sell pays XP on the
  value traded. In *profit* mode only a sale pays, on the profit over what
  the cargo cost. Seasons created from the console are pinned to profit mode.
- **Combat** pays the winner; the losing side's share is zero by default.
  For the rest see [missions](missions.md), [conflict](conflict.md) and
  [planets and siege](planets-and-siege.md).

### Levels and gates

Level is a function of XP: `level = floor(sqrt(XP ÷ divisor)) + 1`, capped at
the maximum level. Reaching level L therefore takes `(L − 1)² × divisor` XP.
The maximum level is the same in every season; the **divisor** is the pacing
dial. A **gate** is a minimum level for a piece of content, checked on the
server when the action is attempted. Content with no gate is open from
level 1. Because gates sit at fixed levels, changing the divisor moves every
unlock to the same fraction of a longer or shorter season.

When a season is created, its ladder is pinned to that galaxy. The divisor is
solved so a typical captain reaches the level cap at a target fraction of the
season, from an earlier season's measured pace when there is enough play data
and from the reference XP-per-day figure otherwise. The sysop can override
the divisor. A ladder that cannot be completed in the season is refused.

### Rank titles, badges and Legend

- **Rank titles** change every five levels, on one of three tracks (lawful,
  neutral, outlaw) chosen by the captain's alignment; see
  [factions](factions.md). An alignment swing changes the title at once.
- **Level badges** are awarded every ten levels.
- **Legend ranks** begin after the level cap: each further block of XP is one
  rank. They open a few pieces of content above everything the level ladder
  opens and, at the highest unlock, a special title and insignia.

Titles and badges are cosmetic: they never change a stat, a price or a roll.

## Key numbers

| What | Default |
|---|---|
| Turn cycle length; world tick | 4 hours (must divide 24); every 4 hours, fixed |
| Turn tank cap | 250 |
| Regeneration mode | reset; accrue grant when switched on: 250 per cycle |
| Move, wormhole transit, trade, fight, ordnance deploy or attack, smuggling buy or sell | 1 turn each |
| Tesseract jump | 25 turns |
| Active scan | 1 turn per ring, radius 1 to 3 |
| Port repair, landmark interaction, hiring mercenaries | 0 turns |
| Provisions | 800 credits for the first turn of a cycle, ×1.5 for each further turn, 20 turns per cycle |
| Exploration XP on first visit | 10, +25 port, +50 planet, +100 landmark |
| Trade XP, volume mode | 1 XP per 500 credits traded, both legs |
| Trade XP, profit mode | 1 XP per 250 credits of profit, sales only |
| XP source weights; losing side's share of fight XP | 1.0 for every source; 0 |
| Maximum level; divisor on the default ladder | 100; 38 (level 100 at 372,438 XP) |
| Reference pace and season | 4,500 XP per day over 12 weeks |
| Level cap target when a season is created | 80% of the season length |
| Hull tier gates | tier 2 at level 9, tier 3 at 23, tier 4 at 43, tier 5 at 70, tier 6 at 85; tesseract drive at level 80 |
| Planet gates | claim 19; factory 9; shield 9; barracks 23; citadel 35; starbase 51 |
| Action gates | black-market buy 5; post a bounty 5; create a corporation 9; sell contraband 15; join a fleet 19; lead a fleet 29; port siege 29 |
| Gates added when a season is created | chat posting 3; planetary minelaying 19; mercenary tiers 9 / 23 / 43; tech modules 9 to 35 |
| Rank titles; level badges | every 5 levels (21 titles per track); every 10 levels (10 badges) |
| Rank track bands | lawful at alignment +300 or more, outlaw at −300 or less, neutral between |
| Legend rank step | 100,000 XP past the level cap |
| Legend unlocks | rank 5 tier 7 hulls; rank 10 planet structures level 8; rank 20 top luxury items; rank 40 title and insignia |

<!-- source: packages/domain/src/progression.ts → DEFAULT_TURN_COSTS_CONFIG: cycleLengthHours 4, maxTurns 250, regenMode "reset", turnsPerCycle 250, provisionRate 800, provisionMaxPerCycle 20, provisionPriceGrowth 1.5; validateTurnCostsConfig: cycleLengthHours must divide 24 -->
<!-- source: packages/domain/src/progression.ts → TURN_COSTS: move 1, wormhole 1, trade 1, combat 1, ordnanceDeploy 1, ordnanceAttack 1, smuggleBuy 1, smuggleSell 1, tesseract 25, scanPerRadius 1, repair 0, landmarkInteract 0, mercHire 0; packages/domain/src/nav.ts → SCAN_MIN_RADIUS = 1, SCAN_MAX_RADIUS = 3; warpTurnCost = max(1, ceil(distance / warpLevel) − discounts) -->
<!-- source: apps/worker/src/index.ts → boss.schedule("galaxy-tick", "0 */4 * * *"); packages/domain/src/nav.ts → EXPLORATION_XP: base 10, port 25, planet 50, landmark 100 -->
<!-- source: packages/domain/src/season-ruleset.ts → TRADE_XP_VOLUME_DIVISOR = 500; TRADE_XP_PROFIT_DIVISOR = 250; packages/jobs/src/season-progression.ts → pinSeasonProgression writes tradeXpMode "profit" and gates nextSeasonGates() -->
<!-- source: packages/domain/src/progression.ts → DEFAULT_PROGRESSION_CONFIG: weights all 1, lossXpMultiplier 0, curve { divisor 38, maxLevel 100 }, referenceXpPerDay 4_500, targetCompletionWeeks 12 -->
<!-- source: packages/domain/src/progression.ts → xpForLevel(100) = 99² × 38 = 372,438; levelForXp = floor(sqrt(xp / divisor)) + 1; packages/domain/src/season-ruleset.ts → LADDER_CAP_TARGET_FRACTION = 0.8 -->
<!-- source: packages/domain/src/progression.ts → DEFAULT_PROGRESSION_CONFIG.gates: ship_tier 2/3/4/5/6 = 9/23/43/70/85; upgrade tesseract 80; structure factory 9, shield 9, barracks 23, citadel 35; action bounty_post 5, blackmarket_buy 5, corp_create 9, contraband_sell 15, planet_claim 19, fleet_join 19, port_siege 29, fleet_lead 29, starbase_build 51 -->
<!-- source: packages/domain/src/season-ruleset.ts → NEXT_SEASON_GATES: chat_post 3, planet_lay_mines 19, mercenary escort_wing 9 / veteran_wing 23 / elite_wing 43, tech_module gates 9 (cargo_compressors) to 35 (stealth_plating, patrol_transponder, false_manifest) -->
<!-- source: packages/domain/src/ranks.ts → RANK_TITLES: 21 rows, minLevel 1 then every 5 to 100; MILESTONE_BAND_LEVELS = 5; LEVEL_BADGES: 10 rows, levels 10 to 100; rankTrackOf uses factions.dockingHostileThreshold; packages/domain/src/factions.ts → dockingHostileThreshold: 300 -->
<!-- source: packages/domain/src/progression.ts → DEFAULT_PARAGON_XP_STEP = 100_000; packages/domain/src/legend.ts → LEGEND_UNLOCKS minLegend 5 (hull.t7), 10 (structure.l8), 20 (luxury.top); packages/domain/src/ranks.ts → LEGEND_TITLE_MIN_RANK = 40 -->

## How it connects

- **[World](world.md)** — a season's ladder is pinned when the season is
  created; first visits to sectors pay exploration XP.
- **[Market](market.md)** — trades cost turns and pay trade XP; provisions
  are sold at ports with the supplies service.
- **[Conflict](conflict.md)**, **[planets and siege](planets-and-siege.md)**,
  **[smuggling](smuggling.md)**, **[mercenaries and
  traders](mercenaries-and-traders.md)** — each checks its level gates here
  and charges turns from the same table.
- **[StarNav](starnav.md)** — scanner levels have level requirements placed
  on this ladder; scans and warps cost turns.
- **[Factions](factions.md)** and **[meta-social and
  comms](meta-social-and-comms.md)** — alignment picks the rank title track;
  the level needed to post in chat is a gate; season awards read final XP.

## What a sysop can change

- **`turn_costs`** in `game_config`: the cost of each action (zero allowed,
  negative not), `cycleLengthHours`, `maxTurns`, `regenMode`, `turnsPerCycle`
  and the three provision values. Switching a running galaxy into or out of
  accrue mode moves every captain's tank to the new cap at once.
- **`progression`** in `game_config`: the curve (`divisor`, `maxLevel`), the
  source `weights`, the `gates` table, `lossXpMultiplier` and the Legend step
  (`paragonXpStep`). The global row is the template; each season gets its own
  copy at creation, so retune a running season on that galaxy's row. Moving
  gates mid-season changes what captains can already do.
- **At season creation** (console): season length and an optional divisor
  override, with a preview of the resulting ladder.
- The season XP multiplier is a per-galaxy setting, set from the console.
- Rank titles, badge names and Legend unlock ranks are fixed in the server.
