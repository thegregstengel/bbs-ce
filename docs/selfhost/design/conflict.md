---
title: "Conflict: combat, bounties and fleets"
description: "How ship-to-ship combat is resolved, what the winner takes, how bounties are posted and collected, and how corporation fleets strike together."
---

The conflict system is covered across two pages. This page explains ship
combat, bounties and fleets. Mines and other deployables, and the siege and
capture of ports, are on
[Conflict: ordnance and port capture](conflict-ordnance-and-capture.md).

Combat is how captains take credits and cargo from each other and from
computer-controlled ships (NPCs). One roll decides a fight, both ships lose
equipment, and the loser can lose the ship itself.

## How it works

**Who can be attacked.** A captain can attack another captain in the same
sector unless one of these gates stops it: the sector is Federation
territory or a safe zone; player-versus-player (PvP) combat is switched off
for the galaxy; the target is a corporation mate; the target is landed on a
planet that they or their corporation own; the target is cloaked and the
attacker's StarNav cannot see through it; or either side is under immunity.
An immune captain cannot attack, lay mines, rob or siege either.

**The retreat roll.** A defending player first gets a chance to escape,
which rises with the hull's escape rating and falls when the attacker brings
more fighters. If it succeeds, nobody loses anything.

**Power.** Otherwise each side's power is computed. A ship has three combat
stats: fighters (attack and defense), shields (defense only) and torpedoes
(attack only, and they punch through part of the defender's shields). Each
hull also adds a base power of its tier times a fixed amount. Power is then
multiplied by small bonuses: hull tier, region, faction standing, combat
role, hull ability, tech modules and equipped items. Sector hazards weaken
specific stats.

**The roll.** The attacker's chance to win is attacker power divided by
total power, nudged by who has more fighters and by stealth, then clamped so
no fight is ever certain. One roll picks the winner.

**Losses.** Both sides lose fighters, torpedoes and shield strength. The
winner loses less the more one-sided the fight was; the loser always loses
at least half. Damage lands on shields first and spills onto the hull; a
hull at zero means the ship is destroyed. See [hull damage](hull-damage.md).

**Loot.** Beating a player takes a share of the credits in their wallet
(never their bank balance) and a share of their ordinary cargo. The shares
depend on the winner's alignment band, and the credit take is capped by the
winner's hull tier. Beating an NPC pays from the NPC tables instead.

**Aftermath.** The attacker's alignment moves according to whom they
attacked. After a PvP fight the loser is immune for a short time, and so is
anyone whose ship is destroyed by any cause.

**Player bounties.** A captain at a faction registry (the Federation
stardock or the pirate haven) can post a bounty on another captain, paying
the amount plus a fee. Whoever next beats the target in PvP is paid in cash
on the spot. Unclaimed bounties expire and refund the poster.

**Faction warrants.** A warrant is raised automatically when a captain
destroys a faction's NPCs (robbing traders counts against the Federation).
It grows with the tier of the ship destroyed and with the square root of
the captain's *heat*: the number of offences the faction holds against
them. Heat halves over time without a new offence, and the warrant shrinks
with it. While heat is above a threshold, that faction's NPCs attack on
sight. Beating a wanted captain earns a *claim*, redeemed in person at the
issuing faction's registry; claims do not expire. A wanted captain can also
pay off their own warrant there.

**Fleets.** Members of one corporation can form a fleet. When the leader
orders a strike, every member in the leader's sector fights as one combined
attacker: their stats are added together and use the leader's hull profile.
Losses are shared out in proportion to each ship's strength. Credits looted
go to the corporation bank; looted cargo goes to the corporation's starbase
storage if it has one and is lost otherwise. If the fleet loses, the
defender loots the leader's wallet.

## Key numbers (defaults)

| Rule | Value |
|---|---|
| Turn cost to attack / to order a fleet strike | 1 / 1 |
| Attack weight (defense weight) per fighter / shield / torpedo | 2 (1) / 0 (3) / 5 (0) |
| Hull base power | 100 per tier, counted at 50% |
| Torpedo shield penetration | 1% per torpedo, at most 50% |
| Hull-tier bonus | +4% per tier above the first, at most +20% |
| Faction standing combat bonus | at most +5% |
| Region bonus | Federation defender +10% in the Federation core, +5% in Federation space; attacker +2% in the middle region, +5% in the outer region; pirates +10% in the outer rim |
| Fighter skirmish swing / stealth first strike | up to ±15% / +12% of win chance (+6% against advanced sensors) |
| Random variation in power / win chance limits | ±2% / 5% to 95% |
| Retreat chance | base 25%, +35% × escape rating, −15% × attacker's share of fighters, +5% in Federation regions; limits 5% to 85% |
| Loser's loss rate | 50% to 100%, reduced by up to half by shields |
| Credit share (cargo share) looted by a neutral / Federation / pirate winner | 25% (30%) / 20% (25%) / 35% (40%) |
| Credit loot cap by winner's hull tier | 5,000 / 15,000 / 40,000 / 100,000 / 200,000 (tiers above the fifth use the last) |
| Credit loot cap when a season pins `hull_economy` | 10,000 / 30,000 / 80,000 / 150,000 / 250,000 / 375,000 / 500,000 |
| Alignment for attacking a Federation / pirate / neutral player (win) | −8 / +6 / −2 |
| The same, when the attacker loses | −3 / +2 / −1 |
| Alignment for attacking Federation / pirate / trader NPCs (win) | −6 / +4 / −1 |
| Alignment band that counts as Federation or pirate / alignment for defeating a pirate attacker | ±300 / +2 |
| Immunity after a PvP loss or any destruction | 2 minutes |
| Player bounty amount / posting fee / expiry | 500 to 100,000 credits / 10% / 7 days |
| Faction warrant | 500 × tier multiplier (1 / 2 / 4 / 8 / 16 for tiers 1–5) × √heat, at most 500,000 |
| Heat half-life / shoot on sight | 72 hours / while heat is above 2 |
| Fleet size | at most 3 ships |

<!-- source: packages/domain/src/progression.ts → TURN_COSTS.combat = 1, fleetStrike = 1 -->
<!-- source: packages/domain/src/resources.ts → COMBAT_STAT_CONFIG fighters 2.0/1.0, shields 0/3.0, torps 5.0/0 -->
<!-- source: packages/domain/src/combat/participants.ts → BASE_POWER_PER_TIER = 100; combat/config.ts → BASE_POWER_FACTOR = 0.5 -->
<!-- source: packages/domain/src/combat/config.ts → TORPEDO_PENETRATION_PER_UNIT = 0.01, MAX_TORPEDO_PENETRATION = 0.5, FACTION_COMBAT_BONUS_CAP = 0.05 -->
<!-- source: packages/domain/src/combat/resolver.ts → xpMultiplier: (tier − 1) × 0.04, max 1.2; regionMultiplier: fed_core 0.1, fed_space 0.05, middle 0.02, outer 0.05, outer_rim 0.1 -->
<!-- source: packages/domain/src/combat/config.ts → FIGHTER_SKIRMISH_BONUS = 0.3 applied to (fighter share − 0.5), i.e. ±0.15; STEALTH_FIRST_STRIKE_BONUS = 0.12, SENSORS_NEGATE_STEALTH = 0.06 -->
<!-- source: packages/domain/src/combat/config.ts → DRIZZLE_MIN = 0.98, DRIZZLE_MAX = 1.02, WIN_PROB_MIN = 0.05, WIN_PROB_MAX = 0.95 -->
<!-- source: packages/domain/src/combat/config.ts → BASE_ESCAPE_CHANCE = 0.25, ESCAPE_RATING_BONUS = 0.35, PRESSURE_PENALTY = 0.15, LAWFUL_REGION_BONUS = 0.05, MIN_ESCAPE_CHANCE = 0.05, MAX_ESCAPE_CHANCE = 0.85 -->
<!-- source: packages/domain/src/combat/config.ts → LOSER_MIN_LOSS_RATE = 0.5, MAX_SHIELD_REDUCTION = 0.5 -->
<!-- source: packages/domain/src/combat/participants.ts → ALIGNMENT_LOOT_FACTORS neutral 0.25/0.3, federation 0.2/0.25, pirate 0.35/0.4; TIER_CREDIT_CAPS = [5000, 15000, 40000, 100000, 200000] -->
<!-- source: packages/domain/src/hull-economy.ts → NEXT_SEASON_HULL_ECONOMY_CONFIG.pvpCreditCapsByTier = [10000, 30000, 80000, 150000, 250000, 375000, 500000] -->
<!-- source: packages/domain/src/combat/resolver.ts → calculateAlignmentChanges: player targets −8/−3, +6/+2, −2/−1; NPC targets (win) −6, +4, −1 -->
<!-- source: packages/domain/src/combat/participants.ts → playerAlignmentFaction: ≥ 300 federation, ≤ −300 pirate; combat/config.ts → SELF_DEFENSE_ALIGNMENT = 2 -->
<!-- source: packages/domain/src/combat/config.ts → PVP_IMMUNITY_DURATION_MS = 2 × 60 × 1000; apps/game/src/repos/destruction.ts stamps it on every destruction -->
<!-- source: packages/domain/src/bounty.ts → DEFAULT_BOUNTY_CONFIG postMin = 500, postMax = 100000, postFeePct = 0.1, postExpiryDays = 7 -->
<!-- source: packages/domain/src/bounty.ts → DEFAULT_BOUNTY_CONFIG autoBase = 500, autoCap = 500000, autoTierMultipliers = [1, 2, 4, 8, 16], heatHalfLifeHours = 72, shootOnSightHeat = 2 -->
<!-- source: apps/game/src/repos/fleet.ts → FLEET_CAP = 3 -->

## How it connects to other systems

- [Hull damage](hull-damage.md) decides what the damage from a fight does
  to a ship, and what happens when a ship is destroyed.
- [Factions](factions.md) supply the alignment score behind a captain's
  loot shares, combat bonus and the alignment changes above.
- [Progression](progression.md) awards experience for fights. Fleets need
  a corporation, and the fighter role adds a combat bonus; both are in
  [meta-social and comms](meta-social-and-comms.md).
- [Mercenaries and traders](mercenaries-and-traders.md): a hired retinue
  adds power against NPCs only, and robbing traders adds Federation heat.
- [World](world.md): regions and sector hazards change the odds, and
  Federation territory forbids PvP outright.

## What a sysop can change

- `bounty_config` — bounty limits, fee, expiry, the warrant formula, heat
  half-life and the shoot-on-sight threshold.
- `turn_costs` — the cost of an attack (`combat`) and of a fleet strike
  (`fleetStrike`).
- `hull_economy` — the credit loot caps by hull tier, pinned per galaxy
  when a season is created; a galaxy without it uses the five-tier caps.
- Each galaxy row carries a PvP flag, on by default; while it is off every
  PvP attack is refused. It is not a `game_config` key.
- The combat formula (stat weights, clamps, loot shares, alignment changes,
  immunity length) and the fleet size are fixed in the server code.
