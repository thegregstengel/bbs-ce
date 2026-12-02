---
title: "Corp alignment"
description: "The optional corporation banner rules — who may join, which ports a corporation may hold and what outsiders pay — which are built but switched off by default."
---


**This system is switched off by default.** The `corp_alignment` config ships with `enabled: false`. While it is off,
a corporation's banner is a label only and none of the rules on this page apply. A sysop can turn it on; the start of
a season is the natural moment, because it changes who may stay in which corporation.

When it is on, a corporation's banner — Federation, Independent or Pirate — becomes a commitment. It limits who may
fly it and which ports the corporation may hold, and in return gives one extra port slot. It is not a score: prices,
docking, the combat bonus and arrest still depend only on each captain's own alignment (see [factions](factions.md)).

## How it works

### The banner

Every corporation has one of three banners. Independent has no rules at all. Federation and Pirate are "committed"
banners and carry everything below. Corporations themselves are described in [meta-social and
comms](meta-social-and-comms.md).

### Who may fly it

A committed banner sets a ceiling on how hostile a member's personal alignment may be. A Federation corporation
refuses captains who are too far outlaw; a Pirate corporation refuses captains who are too far lawful. The limit is
the same hostile band that faction capitals use for docking, so a captain does not need to be a faction member to join
— only not an enemy. A captain exactly on the limit passes.

The check runs wherever someone would enter a corporation: founding one under a committed banner, joining, being
invited and being approved.

### Drift

Alignment keeps moving after a captain joins. A member who crosses the ceiling is not removed at once:

1. On the next world tick they are marked as out of tolerance and warned privately.
2. If they come back inside the limit, the mark is cleared.
3. If the grace period runs out, they are discharged, exactly as if they had left the corporation themselves.

The leader is never discharged. If the leader's grace period runs out, the corporation's banner changes to Independent
instead, so the corporation, its bank and its ports survive.

### Changing the banner

Only the leader can change the banner, and must type the corporation's name to confirm. A change:

- costs a fee, paid from the corporation bank, never from a member's wallet;
- starts a cooldown before the next change;
- is refused while the corporation holds any port the new banner may not hold — nothing is released automatically;
- discharges nobody on the spot. Members who are outside the new ceiling start their grace period at that moment.

A corporation that is still Independent and has never changed its banner makes its first change for free.

### Territory

A committed banner may hold neutral ports and ports of its own side, but not ports of the opposing faction: a
Federation corporation cannot hold pirate ports, and a Pirate corporation cannot hold Federation ports. Black markets
count as neutral for this rule. The rule only covers holding. Any corporation may still attack and raze any port it
could attack before (see [conflict](conflict.md)).

### The extra port slot

A corporation's port limit grows with its member count. A committed banner adds a fixed bonus on top. This is the only
numeric advantage the banner gives.

### The levy at held ports

A held port charges visiting non-members an occupation levy on trades. With banners on, the levy depends on the
visitor's side and the holder's banner:

- a member of the same faction as the banner pays no levy;
- a member of the opposing faction pays the higher hostile levy;
- neutral captains, and everyone at an Independent corporation's port, pay the standard levy.

The banner can only raise what a hostile captain pays, so buying and selling back at one port still always loses money
(see [market](market.md)).

## Key numbers (defaults)

| Rule | Default |
| --- | --- |
| Feature switch | off |
| Hostility ceiling for a committed banner | ±300 (the factions docking band) |
| Grace period before discharge | 12 world ticks of 4 hours = 48 hours |
| Leader out of tolerance | banner becomes Independent |
| Banner change fee | 250,000 credits from the corporation bank |
| Cooldown between changes | 168 hours |
| First change from a never-changed Independent banner | free |
| Extra held-port slots for a committed banner | 1 |
| Port limit before the bonus | 1 + one per 3 members, at least 1 |
| Levy for opposing-faction visitors | 2% |
| Standard occupation levy | 1% |
| Levy for same-faction visitors | 0% |
| Faction membership (decides a visitor's side) | ±500 |
| Territory rule | enforced |

<!-- source: packages/domain/src/corp-alignment.ts → DEFAULT_CORP_ALIGNMENT_CONFIG.enabled = false -->
<!-- source: packages/domain/src/corp-alignment.ts → corpJoinTolerance(): joinTolerance unset → factions.dockingHostileThreshold; packages/domain/src/factions.ts → dockingHostileThreshold = 300 -->
<!-- source: packages/domain/src/corp-alignment.ts → driftGraceTicks = 12; packages/domain/src/turns.ts → DEFAULT_CYCLE_INTERVAL_HOURS = 4 -->
<!-- source: packages/domain/src/corp-alignment.ts → leaderDriftFlipsBanner = true, flipFee = 250_000, flipCooldownHours = 168, firstFlipFree = true -->
<!-- source: packages/domain/src/corp-alignment.ts → committedHoldBonus = 1, hostileLevyPp = 0.02, territoryEnforced = true -->
<!-- source: packages/domain/src/capture.ts → DEFAULT_CAPTURE_CONFIG.minHoldCap = 1, holdCapBase = 1, membersPerPort = 3, occupationLevyPp = 0.01; corpHoldCap() -->
<!-- source: packages/domain/src/corp-alignment.ts → heldPortLevyPp(): same side → 0 -->
<!-- source: packages/domain/src/factions.ts → memberAlignment = 500 (factionSideOf) -->

## How it connects

- **[Factions](factions.md):** the ceiling is the faction docking band, and a visitor's side at the till is their
  faction membership. Nothing here changes personal alignment or standing; a discharge costs neither.
- **[Conflict](conflict.md):** port capture checks the territory rule at the moment of capture, and the hold limit
  includes the banner bonus.
- **[Market](market.md):** the occupation levy is part of the trade calculation at held ports.
- **[Meta-social and comms](meta-social-and-comms.md):** banner changes are written to the corporation ledger; drift
  warnings are private messages to the member.

## What a sysop can change

All of it is in the `corp_alignment` key of `game_config`:

- `enabled` — the master switch. Off means banners are labels only.
- `joinTolerance` — set it to use a ceiling different from the factions docking band (0 to 1,000). Leave it out to
  follow `factions`.
- `driftGraceTicks`, `leaderDriftFlipsBanner` — the drift rules.
- `flipFee`, `flipCooldownHours`, `firstFlipFree` — the cost of changing.
- `committedHoldBonus` — 0 to 3 extra slots.
- `hostileLevyPp` — at most 10%, and never below the standard levy.
- `territoryEnforced` — set false to keep membership rules but let any banner hold any port.

A stored config may contain only the fields being changed; the rest use the defaults, so storing `{"enabled": true}`
is enough to turn the system on. The standard levy and the port limit formula are in `capture_config`.

Turning the system on in the middle of a season starts grace periods for every member who is outside their
corporation's ceiling. Turning it off again stops all of the rules immediately.
