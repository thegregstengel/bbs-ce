---
title: "StarNav"
description: "How the StarNav scanner and the captain's chart work: what is seen, what is remembered, and what each scanner level adds."
---

StarNav is a captain's scanner and map. The **scanner** decides what a
captain can see around their ship right now; the **chart** remembers
everything the scanner, their own visits and their trades have ever told
them. The chart is personal: two captains in the same galaxy hold different
charts, and neither sees more than they have earned.

## How it works

### The chart

Every captain has a chart from the moment they join, even with no scanner
installed. It starts with the starting sector and grows from three sources:

- **Visits** — any sector the captain has been in. A captain can only warp
  to a sector they have visited, or one holding a planet their corporation
  owns.
- **Sweeps** — what the scanner resolved around the ship on arrival.
- **Active scans** — a deliberate scan of one to three rings around the ship,
  paid for in turns. See [progression](progression.md) for the cost.

Each charted sector stores the best detail ever achieved and when. The
detail levels, weakest first, are:

- **ghost** — a sector number and a compass bearing, nothing else;
- **empty** — the sector exists, with its region and links;
- **poi** — counts of ports, trading posts, planets and landmarks;
- **full** or **scan** — the above plus who was there and, for a scan,
  hazards and deployed ordnance.

The one rule is that **a sector is never downgraded**: a later, weaker look
does not erase a stronger one. *Static facts* (region, position, links, POI
counts) are kept once learned. *Dated facts* (who was there, deployed
ordnance, control, prices) carry the time they were seen, are refreshed only
by a look strong enough to know them, and are never overwritten by an older
observation. The map shows their age. The chart contains only what the game already showed the captain. It is a
memory, not a live feed; it never reveals who owns deployed ordnance, and it
shows a link only when the captain knows both ends.

### The scanner

StarNav is a device bought and upgraded at a shipyard. Each level has a
price and a minimum captain level; it is not tied to a hull size. The level
sets the passive sweep's **range** (hops out, up to a ceiling) and **detail**
(how well each hop is resolved; see the table below).

From a set level the sweep also reports **ghost contacts** — sectors one hop
past its edge, as a number and a bearing — and the scanner **sees through
ship cloaks**. Some hulls shift these thresholds: a "sensor edge" hull counts
as a higher level for cloak detection only, and the "sensor mastery" hull
sees through cloaks at any level, sweeps as if one level higher and reaches
one hop further than any other ship.

### Layers

The chart is drawn in layers, and each scanner level unlocks one more. The
server reports which layers the captain's effective level has unlocked.

| Scanner level | Layer unlocked | What it shows |
|---|---|---|
| 0 | Chart, Trail | Visited sectors, links between known sectors, favourites and notes, own beacons, own and corporation planets and ports, route history |
| 1 | Sweep ring | The live ring of sectors around the ship |
| 2 | Hazards | Hazards, and deployed ordnance (kind and quantity) found by scans |
| 3 | Ports and prices | Port and planet markers, and remembered prices with their age |
| 4 | Contacts | Ships and NPCs, cloaked ships, the ghost ring |
| 5 | Traffic | How long ago contacts were last seen in a sector |

### Price memory

Whenever the game shows a captain a port's prices — opening the port, a
quote, a buy or a sell — they are written to the chart with a timestamp. The
Merchant Exchange's price board is the bulk refresh: it shows current prices
for ports in visited sectors, nearest first, and writes them all to the chart.

### Control colouring

Each charted sector has a control state: unexplored, explored, mine, enemy or
contested. "Mine" is live (the captain's or their corporation's planets, held
ports and own deployables). "Enemy" — planets or ports held by someone
outside the corporation — is as last seen at poi detail or better.

### Notes, favourites and buying a visit

A captain can star a visited sector, tag it and attach a note; saves are
rate-limited. To warp somewhere they have not been, a captain can **buy the
visit**: ports with a tavern or research service sell intel, which marks
unvisited sectors as visited without paying exploration XP. The standard
purchase reveals the nearest unvisited sectors; one chosen sector costs the
same.

## Key numbers

| What | Default |
|---|---|
| Scanner levels; install price (level 1) | 0 (not installed) to 5; 100,000 credits |
| Upgrade price | 100,000 × the level being bought (level 5 costs 500,000) |
| Captain level needed for scanner levels 1 to 5 | 15, 21, 31, 45, 64 |
| Sweep range | 1 hop per scanner level, ceiling 3 hops (4 for the sensor mastery hull) |
| Sweep detail, levels 1 and 2 | empty at every hop in range |
| Sweep detail, level 3 | poi at 1 hop, empty at 2 and 3 |
| Sweep detail, level 4 | full at 1 hop, poi at 2, empty at 3 |
| Sweep detail, level 5 | full at 1 and 2 hops, poi at 3 |
| Ghost contacts and cloak reveal from | level 4 |
| Deployed ordnance shown on scans from | level 2 |
| Active scan radius | 1 to 3 rings |
| Intel purchase | 2,000 credits; reveals 5 nearest unvisited sectors, or 1 chosen sector |
| Price board size | up to 200 nearest visited ports |
| Note, tag and favourite saves | 60 per 10 minutes per captain |
| Chart download page | 1,500 sectors |

<!-- source: packages/domain/src/ship-catalog-defaults.ts → drives.starnav: installCost 100_000, upgradeCostPerLevel 100_000, maxLevel 5; STARNAV_LADDER_LEVELS = [15, 21, 31, 45, 64] -->
<!-- source: packages/domain/src/ship-catalog.ts → drive price: level <= 1 ? installCost : level * upgradeCostPerLevel (5 × 100,000 = 500,000); STARNAV_MAX_RANGE = 3; SENSOR_MASTERY_RANGE = 4; sensor mastery scan bonus +1 -->
<!-- source: packages/domain/src/nav.ts → starNavRange(level, cap = 3) = min(level, cap); DETAIL_TIER_TABLE rows for levels 1 to 5 -->
<!-- source: packages/domain/src/nav.ts → STARNAV_GHOST_CONTACT_LEVEL = 4; SCAN_MIN_RADIUS = 1, SCAN_MAX_RADIUS = 3; packages/domain/src/items.ts → STARNAV_CLOAK_REVEAL_LEVEL = 4; packages/domain/src/ordnance.ts → DEFAULT_DEPLOYABLE_DETECTION_LEVEL = 2 -->
<!-- source: packages/domain/src/chart.ts → CHART_LAYER_MIN_LEVEL: chart 0, trail 0, sweep 1, hazards 2, ports 3, contacts 4, traffic 5; CHART_DETAILS ghost / empty / poi / full / scan; apps/game/src/repos/portServices.ts → INTEL = { cost: 2_000, sectorsRevealed: 5 }; PRICE_BOARD = { maxPorts: 200 } -->
<!-- source: apps/game/src/repos/navExtras.ts → NOTE_SAVE_LIMIT = { maxPerWindow: 60, windowMs: 10 * 60_000 }; packages/contracts/src/schemas.ts → CHART_PAGE_SIZE = 1500 -->

## How it connects

- **[World](world.md)** — the chart is each captain's partial copy of the
  generated map: regions, territory, links and landmarks.
- **[Market](market.md)** — price memory is written by the trade screens and
  by the Merchant Exchange price board.
- **[Progression](progression.md)** — scanner levels are gated by captain
  level; active scans and warps cost turns; bought visits pay no XP.
- **[Conflict](conflict.md)** and **[smuggling](smuggling.md)** — scans show
  deployed ordnance from a set scanner level; cloaks hide a ship from
  scanners below the reveal level.
- **[Planets and siege](planets-and-siege.md)** and **[meta-social and
  comms](meta-social-and-comms.md)** — own and corporation planets appear on
  the chart, and a corporation's planets are warp destinations for members.

## What a sysop can change

- **`ship_classes`** in `game_config`: the `drives.starnav` block holds the
  install price, the per-level upgrade price, the maximum level and the level
  requirements. The same key holds each hull's special ability (sensor edge,
  sensor mastery).
- **`ordnance`** in `game_config`: `starnavDeployableDetectionLevel`, the
  scanner level at which scans show deployed ordnance. **`turn_costs`**:
  `scanPerRadius`, the turn cost of each ring of an active scan.
- **`port_archetypes`** in `game_config`: which port types carry the tavern,
  research and price board services, and so where intel and the price board
  are available.
- The range ceiling, detail table, layer order, ghost contact and cloak
  reveal levels, intel price and rate limits are fixed in the server.
