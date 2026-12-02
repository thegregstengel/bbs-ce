---
title: "Hull damage"
description: "How damage passes from shields to hull, what destroys a ship, what the escape pod does and how ships are repaired."
---

Every ship has two layers of protection: shields, which recover, and a
hull, which does not. This system decides what any kind of damage does to a
ship and what happens when a ship is lost. It exists so that being worn
down has a lasting cost, and so that there is exactly one way for a ship to
be destroyed.

## How it works

**Hull is a fixed stat.** Each hull class has a hull value set by its tier
and its archetype: war hulls are tougher than balanced ones, and trading
hulls are weaker. Hull cannot be raised with upgrades. The starting ship
has a small hull of its own.

**Shields first, then hull.** Every source of damage in the game uses one
rule. Damage is taken from shields first. Whatever is left over after
shields reach zero is multiplied and taken from the hull. Fighting on with
no shields is therefore much more costly than the raw damage suggests.

**What causes damage.** The same rule applies to:

- ship combat, for the winner and the loser, including each member of a
  fleet (the fleet's damage is shared out by ship strength);
- mines triggered on entering a sector;
- sector hazards, on arrival and (at a reduced chance) when warping
  through;
- a lost attack on a field of ordnance, a lost port siege round and a lost
  planet siege.

In ship combat the damage is a share of the ship's whole pool (shields plus
hull). The loser takes at least half the pool, less whatever its shields
absorb; the winner takes much less. A lost fight always deals at least 1
damage, so a ship cannot be ground down forever without dying. Equipped
items that add shields absorb damage first and are not used up.

**Destruction.** A ship whose hull reaches zero is destroyed. This is the
only way a ship is destroyed; there is no disabled state. The ship, its
cargo and its installed technology are gone. The captain's remaining turns
are set to zero, including banked turns. Credits in the wallet and the
bank, and experience, are untouched; any loot the winner takes is taken
before the ship is removed. NPC ships are simply destroyed whenever they
lose.

**The escape pod.** A destroyed captain is placed back in the game at once.
If they have another ship stored, the oldest one becomes their active ship;
if not, they are given a free starting ship. Normally they reappear at the
starting sector. A captain who owns a starbase planet and has a stored ship
is offered a choice between the starting sector and the starbase, and holds
no ship until they choose. Every destruction also grants the standard short
immunity, so nobody is attacked again on arrival with no turns.

**Shield recovery.** At every world tick, any ship whose shields are below
half of their maximum is brought up to exactly half. Ships at or above half
are left alone. Hull never recovers by itself.

**Repair.** Ports that offer the repair service restore shields and hull to
their maximums for a price per missing point, with a minimum charge. Hull
points cost more than shield points. Repair does not replace fighters or
torpedoes; those are bought again at the restock desk. Faction standing can
discount the bill.

**Mine survival.** One exception protects new captains: a first-tier hull
that would be destroyed by a single minefield entry is left at 1 hull
instead. A ship already at 1 hull gets no second rescue.

## Key numbers (defaults)

| Rule | Value |
|---|---|
| Overflow multiplier from shields to hull | × 1.5, rounded down |
| Base hull by tier (tiers 1 to 7) | 100 / 150 / 225 / 340 / 500 / 750 / 1,125 |
| Archetype multiplier: war / balanced / trading | × 1.25 / × 1.0 / × 0.8 |
| Starting ship | 15 shields, 40 hull |
| Loser's damage in ship combat | 50% to 100% of shields plus hull, reduced by up to half by its shields; at least 1 |
| Winner's damage in ship combat | at most 25% of shields plus hull, scaled by how close the fight was |
| Lost ordnance attack, port siege round or planet siege | 75% of shields plus hull as damage |
| Asteroid field | 20% chance of 10 to 20 damage |
| Radiation zone | always 25 damage |
| Hazard chance when warping through | one quarter of the arrival chance |
| Shield recovery each world tick | up to 50% of maximum shields |
| World tick interval | 4 hours |
| Repair price per shield point / hull point / minimum charge | 5 / 8 / 200 credits |
| Turn cost of repair | 0 |
| Turns left after destruction | 0 |
| Immunity after destruction | 2 minutes |
| Hull tier protected from a single minefield entry | tier 1, left at 1 hull |

<!-- source: packages/domain/src/combat/config.ts → HULL_SPILL_MULTIPLIER = 1.5; packages/domain/src/combat/damage.ts → applyDamageWithHullSpill floors the overflow -->
<!-- source: packages/domain/src/ship-catalog-defaults.ts → TIER_HULL = [100, 150, 225, 340, 500, 750, 1125] -->
<!-- source: packages/domain/src/ship-catalog-defaults.ts → hullMultiplier: WAR 1.25, BALANCED 1.0, TRADING 0.8; upgrade cap hull: 0 -->
<!-- source: packages/domain/src/identity.ts → STARTER_SHIP shields = 15, hull = 40; STARTING_SECTOR = 0 -->
<!-- source: packages/domain/src/combat/config.ts → LOSER_MIN_LOSS_RATE = 0.5, MAX_SHIELD_REDUCTION = 0.5; packages/domain/src/combat/resolver.ts → loserDamage = max(1, …) -->
<!-- source: packages/domain/src/combat/config.ts → SHIELD_ATTRITION = 0.25 (winner's damage = pool × attrition × 0.25) -->
<!-- source: packages/domain/src/combat/config.ts → DEFEAT_LOSS_RATE = 0.75; packages/domain/src/capture.ts → defeatLossRate defaults to it; packages/domain/src/planets.ts → siege.defeatLossRate: 0.75 -->
<!-- source: packages/domain/src/hazards.ts → DEFAULT_HAZARD_DAMAGE_CONFIG asteroid_field 20% of 10–20, radiation_zone 100% of 25, warpTransitChanceMultiplier = 0.25 -->
<!-- source: packages/jobs/src/ticks.ts → runShieldRegenTick: floor(max shields × 0.5) -->
<!-- source: packages/domain/src/turns.ts → DEFAULT_CYCLE_INTERVAL_HOURS = 4 -->
<!-- source: packages/domain/src/ship-catalog-defaults.ts → repair { perShield: 5, perHull: 8, minCost: 200 } -->
<!-- source: packages/domain/src/progression.ts → TURN_COSTS.repair = 0 -->
<!-- source: apps/game/src/repos/destruction.ts → destroyShipAndEjectPod sets turns: 0 and stamps COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS (2 × 60 × 1000) -->
<!-- source: packages/domain/src/ordnance.ts → DEFAULT_MINE_SURVIVAL_FLOOR_MAX_TIER = 1; applyMineDamage leaves hull at 1 -->

## How it connects to other systems

- [Conflict: combat, bounties and fleets](conflict.md) produces the damage
  from ship fights and decides loot before a destroyed ship is removed.
- [Conflict: ordnance and port capture](conflict-ordnance-and-capture.md)
  covers mines, attacks on ordnance and port sieges, which all feed this
  rule.
- [Planets and siege](planets-and-siege.md): a lost planet siege damages
  the attacker the same way, and a starbase planet gives the escape pod its
  second destination.
- [World](world.md) places the hazards that damage ships on arrival.
- [Progression](progression.md): destruction empties the turn tank, which
  is the main cost of dying besides the ship itself.
- [Factions](factions.md): standing with a port's faction discounts repair.
- [Market](market.md): which port types offer the repair service is part of
  the port archetype data.

## What a sysop can change

- `ship_classes` — each hull's base hull and shields, and the repair
  prices (`repair.perShield`, `repair.perHull`, `repair.minCost`).
- `hazard_damage` — each hazard's trigger chance and damage range, and the
  reduced chance when warping through.
- `capture_config` — `defeatLossRate`, the damage share for a lost port
  siege round. `planet_config` — `siege.defeatLossRate`, the same for a
  lost planet siege.
- `ordnance` — `mineSurvivalFloorMaxTier`, the highest hull tier that
  survives a single minefield entry (0 turns the protection off).
- `turn_costs` — `repair`, the turn cost of a port repair.
- `port_archetypes` — which port types offer the repair service.
- The overflow multiplier, the combat damage shares, the half-shield
  recovery level and the immunity length are fixed in the server code.
