---
title: "Factions"
description: "How alignment and standing place a captain with the Federation, the pirates or the Merchant Guild, and what each side gives and refuses."
---


Factions give a captain a side to take. Two numbers describe the relationship: **alignment** says which side a captain
is on, and **standing** says how much a faction owes them for service. Together they change prices, where a captain
may dock, which hulls they can buy, and a small combat edge.

## How it works

### The three factions

- **The Federation** — the lawful side. It owns Federation ports and the Stardock, its capital starport.
- **The pirates** — the outlaw side. They own pirate ports, black markets and the Pirate Haven, their capital.
- **The Merchant Guild** — a non-combat faction. It has no territory and no alignment; it only tracks standing earned
  by honest trade.

### Alignment

Alignment is one number from −1,000 (outlaw) to +1,000 (lawful). Every change passes through one clamp, so it can
never leave that range. It moves through deeds, for example:

- Fighting: who a captain attacks and who they defend against (see [conflict](conflict.md)). Surviving or beating a
  pirate aggressor earns a small lawful gain.
- Attacking a port: raiding an underworld port is lawful, raiding a neutral port is not, and raiding a Federation port
  costs the most.
- Claiming a planet in Federation or pirate space (see [planets and siege](planets-and-siege.md)).
- Smuggling outcomes and bribes ([smuggling](smuggling.md)); robbing traders ([mercenaries](mercenaries-and-traders.md)).
- Jettisoning Mining Workers into space — the fast, deliberate route to outlaw.

A captain at or beyond the member threshold on either side is a **member** of that faction; in between they are
neutral. A narrower "hostile" band decides docking, and also which rank-title track a captain's level titles use (see
[progression](progression.md)).

### Standing

Standing is a separate, non-negative number per faction.

- Killing a faction's NPC ship earns standing with the opposing faction, scaled by the NPC's tier, and loses the same
  amount with the victim's own faction.
- Attacking a faction's port loses standing with it. A member who captures a port belonging to the enemy side gains
  standing with their own.
- Every honest trade leg earns Merchant Guild standing. Faction [missions](missions.md) pay standing as a reward.

Standing decays by a small percentage every day, so it has to be kept up. Standing sets a rank title in each faction —
five ranks each, for example Cadet to Admiral for the Federation — and gates member-only faction missions.

### What alignment and standing buy

**Prices.** At Federation and pirate ports and the two capitals, a friendly captain pays less when buying, scaling
linearly with alignment up to the maximum discount. A hostile captain pays more, up to the maximum markup, and is paid
proportionally less when selling. Guild standing discounts buying at every port, up to its own maximum. No bonus ever
raises what a port pays a captain, and the combined buy discount is clamped so that buying and selling back at the
same port always loses money (see [market](market.md)).

**Service discounts and combat.** Members get a benefit that steps up with alignment. The same percentage is a
discount on repairs, hulls, upgrades, drives and restocking at their own faction's ports, and a bonus to attack and
defense in combat.

**Docking.** The Stardock refuses captains who are too far outlaw; the Pirate Haven refuses captains who are too far
lawful. The neutral Merchant Exchange is open to everyone.

**Arrest at the dock.** If a capital's faction has a bounty on a captain who tries to use its services, the bounty is
taken from the captain's wallet (never the bank), the warrant is cleared, the arrest is announced publicly, and that
one docking attempt is blocked. If the wallet cannot cover it, docking is simply refused (see [conflict](conflict.md)
for bounties).

**Hulls.** The ship catalog has a neutral line, a Federation line and a pirate line. Faction-line hulls of tier 3 and
above can only be bought by members of that faction.

**The Federation tow.** A captain at the very top of the lawful scale who is sitting in Federation space when their
turns renew is towed to the nearest sector outside it. Federation space remains safe from player attack; the tow only
stops the most lawful captains from idling there.

### The faction war

At the end of each season the Federation and pirate sides are scored from their members' deeds: enemy NPC kills, enemy
port captures and faction missions, each with a weight. The higher score wins. Members of the winning side who hold
member-level standing receive a campaign medal, which is cosmetic.

## Key numbers (defaults)

| Rule | Default |
| --- | --- |
| Alignment range | −1,000 to +1,000 |
| Member threshold | ±500 |
| Elite threshold (elite faction missions) | ±750 |
| Hostile band (capital docking, rank-title track) | beyond ±300 |
| Member benefit at ±500 / ±600 / ±750 / ±900 | 2% / 3% / 4% / 5% |
| Combat bonus cap | 5% |
| Friendly buy discount at faction ports | up to 20% at ±1,000 |
| Hostile buy markup at faction ports | up to 50% at ±1,000 |
| Guild buy discount | up to 10%, reached at 1,000 standing |
| Lowest combined buy multiplier (no sell penalty) | 0.918 |
| Standing decay | 1% per day |
| Member standing (missions, campaign medal) | 1,000 |
| Rank thresholds (standing) | 0 / 1,000 / 2,500 / 5,000 / 10,000 |
| Standing for an enemy NPC kill | +15 × NPC tier |
| Standing lost for killing a faction's own NPC | −15 × NPC tier |
| Standing lost for attacking a faction's port | −15 |
| Standing for capturing an enemy port | +100 |
| Guild standing per honest trade leg | +1 |
| Alignment for attacking an underworld / neutral / Federation port | +10 / −10 / −25 |
| Alignment for winning or surviving against a pirate aggressor | +2 |
| Alignment per Mining Worker jettisoned | −10 |
| Federation tow threshold | +1,000 |
| Faction-locked hulls | faction lines, tier 3 and up |
| War score weights (NPC kill / port capture / faction mission) | 1 / 10 / 3 |

<!-- source: packages/domain/src/factions.ts → clampAlignment(): [-1000, 1000] -->
<!-- source: packages/domain/src/factions.ts → DEFAULT_FACTION_CONFIG.memberAlignment = 500, eliteAlignment = 750, dockingHostileThreshold = 300 -->
<!-- source: packages/domain/src/ranks.ts → rankTrackOf() uses dockingHostileThreshold -->
<!-- source: packages/domain/src/factions.ts → benefitTiers = [500, 0.02], [600, 0.03], [750, 0.04], [900, 0.05] -->
<!-- source: packages/domain/src/combat/config.ts → COMBAT_CONFIG.FACTION_COMBAT_BONUS_CAP = 0.05, SELF_DEFENSE_ALIGNMENT = 2 -->
<!-- source: packages/domain/src/factions.ts → pricing = { friendlyMaxDiscount: 0.2, hostileMaxMarkup: 0.5 }, guildPriceBand = 0.1, guildBandStanding = 1_000 -->
<!-- source: packages/domain/src/market.ts → minBuyMultiplier() = sell × sellFactor (0.9) × (1 + MIN_ROUND_TRIP_SPREAD 0.02) = 0.918 -->
<!-- source: packages/domain/src/factions.ts → standingDecayPerDay = 0.01, memberStanding = 1_000, ranks.thresholds = [0, 1_000, 2_500, 5_000, 10_000], five rank names per faction -->
<!-- source: packages/domain/src/factions.ts → standingRewards = { npcKillPerTier: 15, enemyPortCapture: 100, guildTradeLeg: 1 }, standingLosses = { portAttack: 15, npcKillPerTier: 15 } -->
<!-- source: packages/domain/src/capture.ts → DEFAULT_CAPTURE_CONFIG.alignmentDeltaUnderworldPort = 10, alignmentDeltaNeutralPort = -10, DEFAULT_FEDERATION_PORT_SIEGE_ALIGNMENT = -25 -->
<!-- source: packages/domain/src/factions.ts → jettisonWorkerAlignment = -10, fedTowAlignment = 1000 -->
<!-- source: packages/domain/src/ship-catalog-defaults.ts → factionLocked: faction !== null && tier >= 3 -->
<!-- source: packages/domain/src/factions.ts → warWeights = { enemyNpcKill: 1, enemyPortCapture: 10, factionMission: 3 }; packages/jobs/src/seasonEnd.ts → computeWarScore() -->

## How it connects

- **[Market](market.md):** every per-captain price modifier comes from one function that the quote and the trade both
  use; the market's sell factor sets the floor on discounts.
- **[Conflict](conflict.md):** the member benefit is the faction combat bonus; faction bounties are what the dock
  arrest collects; port sieges move alignment and standing.
- **[Smuggling](smuggling.md):** black markets belong to the pirate side for service discounts but are excluded from
  the alignment price band.
- **[Missions](missions.md):** faction missions require member standing, elite ones also require elite alignment, and
  each completed one counts toward the war score.
- **[Planets and siege](planets-and-siege.md):** claims in faction territory are alignment-gated and move alignment.
- **[Corp alignment](corp-alignment.md):** the optional corporation banner rules borrow the hostile band from here.
- **[Meta-social and comms](meta-social-and-comms.md):** the season-end campaign medal is a cosmetic award.

## What a sysop can change

The `factions` key of `game_config` holds every number in the table except those noted below: thresholds, benefit
tiers, both price bands, the docking band, standing decay, rank thresholds and names, standing rewards and losses, war
weights, the jettison penalty and the tow threshold. The loader refuses a config whose benefit tiers do not ascend or
whose top benefit exceeds 25%. Note that the combat bonus is separately capped in code, so raising the top tier raises
service discounts but not the combat edge.

Port-attack alignment changes are in `capture_config`. Which hulls are faction-locked, and which starports stock which
line, are in `ship_classes`. The alignment range and the self-defense alignment gain are fixed in code.
