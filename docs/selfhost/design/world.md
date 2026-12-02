---
title: "World"
description: "How a galaxy is generated, how its sectors, regions and territories are laid out, and how a season opens and ends."
---

The world is one **galaxy** per **season**: a map of numbered **sectors**
joined by links, generated once from a seed and then played until the season
ends. Everything else in the game — ports, planets, combat, smuggling — sits
on top of this map. A season is the unit of play: it has a player cap, an
optional end date, and its own pinned rules.

## How it works

### Sectors, regions and territory

A galaxy is a set of sectors placed on a square grid. Sector 0 sits at the
centre, holds the Stardock (the Federation capital) and is the only sector
flagged as a safe zone. Every new captain starts there.

Each sector has two labels that other systems read:

- **Region** — one of six bands by distance from Sector 0: `fed_core`,
  `fed_space`, `inner`, `middle`, `outer`, `outer_rim`. Regions decide which
  port types generate, where hazards and landmarks can appear, and where named
  non-player captains roam.
- **Territory** — who the law belongs to. The two Federation regions are
  `federation` territory. The outermost sectors (never the Federation regions)
  form one continuous `pirate` band. Everything else is `unincorporated`.

### Links

Every sector links both ways to its grid neighbours (up, down, left, right).
On top of that base:

- Some sectors gain one diagonal link; a share of those are one-way.
- **Federation highways** are long two-way links out of Federation space.
- **Smuggling routes** are long one-way links out of pirate or rim space.
- Cut-off groups are joined to their nearest neighbour, and a sector a ship
  could enter but not leave is given a way out: every sector is reachable.

**Wormholes** are separate from links: stable two-way "transit gates" between
the inner regions and the rim, plus random wormholes that may be one-way or
unstable. An unstable wormhole sometimes drops the ship in a random sector.

### Generation

Generation runs seven passes in a fixed order. Each pass is deterministic —
the same seed and settings always produce the same galaxy — and each is
recorded in a ledger for that galaxy. A large galaxy is built in the
background, and its season stays closed to players until it is ready.

1. **Topology** — sectors, regions, territory, links.
2. **Wormholes** — transit gates and random wormholes.
3. **Ports** — three starports (the Stardock at Sector 0, the Pirate Haven in
   the middle of the pirate band, the Merchant Exchange in the middle region
   far from both), then ordinary ports by density. The port type comes from a
   pool set by region and territory; black-market ports only generate in
   pirate territory. See [market](market.md).
4. **Planets** — unclaimed planets by density, never in Sector 0. See
   [planets and siege](planets-and-siege.md).
5. **Hazards** — by density, only from the `inner` region outward.
6. **Named NPCs** — a fixed roster of pirates, Federation officers and
   merchant princes, each placed inside its own roaming regions.
7. **Landmarks** — unique named destinations in the middle regions or beyond,
   each with a one-time loot budget.

### Season lifecycle

1. **Create.** The sysop chooses a name, seed, sector count, player cap and an
   optional length in days. The season's rules are pinned to that galaxy at
   this moment (see "What a sysop can change").
2. **Join.** A player joins an active season with a captain name that is
   unique in that galaxy. They receive starting credits, a starter ship and a
   turn allowance, and Sector 0 is marked as visited. A player can be in one
   season at a time, cannot rejoin a season they left, and cannot join a full
   one. Turn cycles then pace play; see [progression](progression.md).
3. **Countdown.** As the end date approaches, warnings are posted to the
   galaxy feed. A warning longer than the season itself is skipped. An
   enrolment that is never used is removed after a few days to free the seat.
4. **End.** At the end date (or when the sysop ends it by hand) bank bonds
   settle, final standings are computed, each corporation's bank is split
   equally among its members, awards are handed out, the season is marked
   ended and the galaxy is archived. Only cosmetic prestige carries into the
   next season; credits, ships, turns and territory do not. See
   [meta-social and comms](meta-social-and-comms.md).

## Key numbers

| What | Default |
|---|---|
| Allowed at season creation | 20 to 65,536 sectors; 2 to 10,000 players; 1 to 365 days, or open-ended |
| Largest galaxy generated while the sysop waits | 5,000 sectors |
| Region bands (share of the distance from centre to edge) | below 8% `fed_core`, 20% `fed_space`, 40% `inner`, 65% `middle`, 85% `outer`, then `outer_rim` |
| Pirate band | outermost 8% of sectors |
| Sectors with a diagonal link | 20%; 10% of those are one-way |
| Federation highways | 1 per 500 sectors, at least 2 |
| Smuggling routes | 1 per 1,000 sectors, at least 2 |
| Wormholes | 2 transit gates + 3 random; 30% of random ones unstable |
| Unstable wormhole scatter chance | 20% per transit |
| Starports | 3 |
| Density (share of sectors) | ordinary ports 15%, planets 10%, hazards 6% |
| Named NPC roster | 12 (5 pirates, 5 Federation officers, 2 merchant princes) |
| Landmarks | 3, each with a 50,000-credit loot budget |
| Starting credits | 5,000 |
| Countdown warnings | 7 days, 3 days, 24 hours, 1 hour before the end |
| Unused enrolment removed after | 3 days |
| Final standing score | XP × 10 + credits ÷ 1,000 + kills × 500 (+ Dominion points when the season counts them) |

<!-- source: apps/game/src/routers/seasons.ts → sectorCount min(20).max(65_536); maxPlayers min(2).max(10_000); durationDays min(1).max(365).optional() -->
<!-- source: apps/game/src/repos/seasons.ts → INLINE_GENERATION_MAX_SECTORS = 5_000 -->
<!-- source: packages/domain/src/galaxy-gen.ts → regionForDistance thresholds 0.08 / 0.2 / 0.4 / 0.65 / 0.85 (six regions) -->
<!-- source: packages/domain/src/galaxy-gen.ts → DEFAULT_TOPOLOGY_PARAMS_V3: pirateBandFraction 0.08, diagonalFraction 0.2, oneWayFraction 0.1; topologyPassV3: federationHighways ?? max(2, round(n / 500)); smugglingRoutes ?? max(2, round(n / 1000)) -->
<!-- source: packages/domain/src/galaxy-gen.ts → DEFAULT_WORMHOLE_PARAMS: coreRimBridges 2, randomWormholes 3, unstableFraction 0.3; packages/domain/src/nav.ts → UNSTABLE_WORMHOLE_SCATTER_CHANCE = 0.2 -->
<!-- source: packages/domain/src/galaxy-gen.ts → portsPassV2: stardock, pirate_haven, merchant_exchange (3 starports); DEFAULT_PORTS_PARAMS density 0.15; DEFAULT_PLANETS_PARAMS density 0.1; DEFAULT_HAZARDS_PARAMS density 0.06 -->
<!-- source: packages/domain/src/galaxy-gen.ts → DEFAULT_NAMED_NPC_ROSTER: 5 PIRATE + 5 PATROL + 2 TRADER entries = 12 -->
<!-- source: packages/domain/src/galaxy-gen.ts → DEFAULT_LANDMARKS_PARAMS count 3; landmarksPass lootBudget 50_000 -->
<!-- source: packages/jobs/src/generation.ts → STANDARD_PASS_SEQUENCE: 7 passes (topology, wormholes, ports, planets, hazards, named_npcs, landmarks) -->
<!-- source: packages/db/src/schema/gameplay.ts → players.credits default(5000); players.sectorNumber default(0) -->
<!-- source: packages/domain/src/season.ts → DEFAULT_SEASON_CONFIG.warningThresholds hoursBefore 168 / 72 / 24 / 1; DEFAULT_IDLE_REAP_DAYS = 3 -->
<!-- source: packages/domain/src/season-scoring.ts → seasonScore: xp * 10 + floor(netWorth / 1000) + kills * 500 + dominion -->

## How it connects

- **[Market](market.md)** — the ports pass stocks every generated port from
  the market catalog; region and territory pick the port type.
- **[StarNav](starnav.md)** — a captain's chart is their own record of this
  map; a captain can only warp to sectors they have visited.
- **[Progression](progression.md)** — first visits pay exploration XP; the
  season's level ladder is pinned when the season is created.
- **[Factions](factions.md)**, **[smuggling](smuggling.md)** and
  **[conflict](conflict.md)** — territory decides where patrols and pirates
  operate; Sector 0 is a safe zone; the named roster supplies the galaxy's
  bosses and the trader NPCs of
  [mercenaries and traders](mercenaries-and-traders.md).

## What a sysop can change

- **At season creation** (console): name, seed, sector count, player cap and
  length in days. These are fixed once the galaxy exists.
- **`season`** in `game_config`: the countdown warning thresholds and
  `idleReapDays` (0 turns the clean-up off).
- **Pinned per season**: `progression`, `hull_economy` and `season_scoring`
  are written for the new galaxy at creation. Later edits to the global rows
  do not change a running season; edit the galaxy's own row instead.
- **World patches** (console): a generation pass can be applied to a live
  galaxy with different settings, such as another named NPC roster. Each
  patch is validated and recorded in the galaxy's pass ledger.
- The densities and link settings above are parameters of the generation
  passes, not `game_config` keys. Season creation uses the defaults.
