---
title: "Missions, goals and streaks"
description: "How daily missions, season arcs, sysop-run events, goal ladders and login streaks give every captain something to work toward."
---

Missions give a captain a short list of things worth doing today, and a few
long chases worth doing this season. They pay credits, experience (XP), turns
and sometimes items, and they are the main way a law-abiding captain raises
alignment. Goals and streaks sit beside them: goals reward volume over a whole
season, streaks reward showing up.

## How it works

**A mission is an event with objectives.** Every mission is built from
validated blocks: an action (sell cargo, defeat an NPC, visit a sector, collect
a bounty, sell contraband and so on), a target and a count. There is no
free-text objective, so a mission can never ask for something the game cannot
measure.

**There is no accept step and no limit.** Every mission a captain is allowed
to see tracks automatically. Ordinary play moves the progress bars. When all
objectives are complete the captain claims the reward; a claim pays exactly
once.

**Three kinds of mission run side by side:**

- **Daily missions.** Each UTC day the game picks 6 of its 15 daily templates
  for the galaxy. One of them is always an easy one, so a new captain can
  finish something; the rest rotate so every template comes round regularly.
  A daily mission ends at the end of the UTC day.
- **Season arcs.** 9 long missions are created with the galaxy and run until
  the season ends. They pay the largest rewards and are the only source of
  permanent items.
- **Events.** A sysop starts these on demand from the console, choosing from a
  catalog of 6 templates (an invasion, a trade drive, a survey and so on).

An ended mission can still be seen for 2 days, then it is archived.

**Rewards.** A mission can pay credits, XP, turns, alignment, faction standing
and items. Turns from a mission never lift a captain above their turn cap.
Daily mission credits scale with the captain's level at the moment of the
claim: double from level 21, triple from level 51. XP, turns and items do not
scale.

**Faction missions.** Two daily templates belong to a faction (Federation or
pirate Syndicate). A captain sees one only when on that side by alignment and
holding member standing with that faction. Missions marked elite also need a
stronger alignment. Each faction mission claimed counts toward that side's
war score.

**Event items.** Items earned from missions cannot be bought. Cosmetic items
are titles and badges. Consumables are turn packs, XP and credit boosters and
an emergency cloak. Permanent items are a ship module and a hull plating that
add to a ship's stats while fitted; a captain has 3 slots for them.

**Goals.** A goal is a season-long counter with Bronze, Silver and Gold steps.
There are 10 by default. Each step pays credits and XP once; some Silver steps
add faction standing and every Gold step grants a title. Goal progress ends
with the season; a title earned stays on the account as a trophy.

**Epic goals.** Above the ladders sit 6 epic goals with demanding compound
requirements (for example, explore 80% of the galaxy). Completing one grants
a unique hull that is never sold, once per captain per season.

**Streaks.** A streak day is any UTC day in which the captain takes at least
one turn-spending action. One missed day per streak is forgiven. The count
belongs to the account and carries across seasons; the milestone rewards are
paid into the current season and need an active enrollment.

## Key numbers

| What | Default |
|---|---|
| Daily templates / shown per day | 15 / 6 |
| Season arcs created with a galaxy | 9 |
| Sysop event templates | 6 |
| Daily mission pay | 4,000–9,000 credits, 200–320 XP, 6–10 turns |
| Sysop event pay | 6,000–18,000 credits, 300–700 XP, 8–12 turns |
| Season arc pay | 12,000–100,000 credits, 600–5,000 XP, 15–60 turns |
| Daily credit multiplier by level | ×1 from level 1, ×2 from 21, ×3 from 51 |
| Faction mission gate (elite) | alignment 500 on that side (750) and 1,000 standing |
| War score per faction mission | 3 |
| Ended mission kept before archive | 2 days |
| Turn packs; XP / credit booster | 25 and 100 turns; +25% for 4 hours |
| Permanent item slots | 3 |
| Overdrive Module | +12% attack, +8 fighters, +4 torpedoes |
| Vanguard Hull Plating | +12% defense, +40 shields, +12 holds |
| Streak grace | 1 missed day |
| Streak day 3 / 7 | 1,000 credits, 50 XP / 5,000 credits, 200 XP, 5 turns |
| Streak day 14 / 30 | 10,000 credits, 500 XP, 10 turns / 25,000 credits, 1,000 XP, 20 turns |

Goal ladders (Bronze / Silver / Gold thresholds):

| Goal | Counts | Thresholds | Gold pay |
|---|---|---|---|
| Merchant Prince | cargo units sold | 50 / 250 / 1,000 | 50,000 credits, 1,500 XP |
| Long Hauler | cargo units bought | 100 / 500 / 2,000 | 40,000 credits, 1,200 XP |
| Scourge of Pirates | pirate NPCs defeated | 10 / 40 / 120 | 60,000 credits, 1,800 XP |
| Terror of the Lanes | trader NPCs defeated | 10 / 40 / 120 | 60,000 credits, 1,800 XP |
| Duelist | combats won | 5 / 25 / 100 | 50,000 credits, 1,500 XP |
| Wayfarer | sectors visited | 50 / 200 / 600 | 30,000 credits, 1,000 XP |
| Bounty Hunter | bounties collected | 3 / 12 / 40 | 60,000 credits, 1,800 XP |
| Colonist | planets claimed | 1 / 3 / 6 | 80,000 credits, 2,000 XP |
| Shadow Trader | contraband units sold | 10 / 50 / 180 | 70,000 credits, 2,000 XP |
| Made of Money | credits deposited in the bank | 50,000 / 500,000 / 5,000,000 | 50,000 credits, 1,500 XP |

<!--
source: packages/domain/src/events.ts → DAILY_TEMPLATES (15 entries), DAILY_SLATE_SIZE = 6
source: packages/domain/src/events.ts → SEASON_TEMPLATES (9 entries), ADHOC_TEMPLATES (6 entries)
source: packages/domain/src/events.ts → DAILY_TEMPLATES rewards: credits 4000..9000, xp 200..320, turns 6..10
source: packages/domain/src/events.ts → ADHOC_TEMPLATES rewards: credits 6_000..18_000, xp 300..700, turns 8..12
source: packages/domain/src/events.ts → SEASON_TEMPLATES rewards: credits 12_000..100_000, xp 600..5000, turns 15..60
source: packages/domain/src/events.ts → MISSION_REWARD_BANDS = minLevel 1 ×1, 21 ×2, 51 ×3; packages/jobs/src/events.ts → rewardMultiplierFor (daily only)
source: packages/domain/src/factions.ts → DEFAULT_FACTION_CONFIG.memberAlignment = 500, memberStanding = 1_000, eliteAlignment = 750; packages/jobs/src/events.ts → canAccess
source: packages/domain/src/factions.ts → DEFAULT_FACTION_CONFIG.warWeights.factionMission = 3
source: packages/jobs/src/events.ts → runEventLifecycle archives at endAt + 2 * 24 * 3600_000; generateDailyEvents endAt = endOfDay
source: packages/domain/src/events.ts → EVENT_ITEM_REGISTRY turn_pack_small turns 25, turn_pack_large turns 100, booster_xp / booster_credit pct 0.25 hours 4
source: packages/domain/src/events.ts → PERMANENT_EQUIP_SLOTS = 3; EVENT_ITEM_REGISTRY module_overdrive { attackPct 0.12, fighters 8, torps 4 }, hull_vanguard { defensePct 0.12, shields 40, holds 12 }
source: packages/domain/src/goals.ts → DEFAULT_STREAKS_CONFIG.graceDays = 1, milestones day 3 / 7 / 14 / 30
source: packages/domain/src/goals.ts → DEFAULT_GOALS_CATALOG.goals (10 entries; tier thresholds and Gold rewards per row)
source: packages/domain/src/goals.ts → DEFAULT_EPIC_GOALS (6 entries); epic-exploration fraction 0.8
source: packages/jobs/src/events.ts → turnsAfterGrant(player.turns, rewards.turns, player.maxTurns)
-->

## How it connects

- **[Progression](progression.md).** Mission, goal and streak XP goes through
  the same XP path as everything else, and turn rewards respect the turn cap.
- **[Factions](factions.md).** Alignment and standing rewards move a captain
  along the faction ladders; faction missions feed the war score.
- **[Market](market.md), [conflict](conflict.md), [smuggling](smuggling.md),
  [planets](planets-and-siege.md), [bank](bank.md), [world](world.md).**
  These systems report the actions that objectives and goals count.
- **[Meta-social](meta-social-and-comms.md).** Missions completed and goals
  claimed feed leaderboards, lifetime titles and season awards.

## What a sysop can change

- **`event_templates`** — the catalog of templates the console offers for
  starting events and scheduling season arcs (objectives, rewards, gates).
  One catalog for the whole server. Every template is validated: objectives
  must use known actions and targets. The 9 arcs created with a new galaxy
  are built in.
- **`goals`** — the goal ladders and the epic goals. Can be set for the whole
  server or for one galaxy.
- **`streaks`** — the grace days (0 to 3) and the milestone table. One setting
  for the whole server.
- **`factions`** — `memberAlignment`, `memberStanding`, `eliteAlignment` and
  the war weights that gate and score faction missions.
- The daily templates, the level multipliers and the item registry are built in.
