---
title: "Corporations, roles, leaderboards, comms and prestige"
description: "How captains band into corporations, earn roles, rank on leaderboards, talk to each other and carry cosmetic prestige from season to season."
---

This is the layer that turns a galaxy of solo captains into a community.
Corporations (corps) let captains pool money and territory. Roles and
leaderboards show who is good at what this season. The Comms hub is where
captains read the galaxy's news and talk. Prestige is the only thing that
crosses from one season to the next, and it is cosmetic by rule: nothing
carried over makes a captain stronger.

## Corporations

**Founding.** A captain at the required level can found a corp for a one-time
fee. A captain belongs to one corp at a time.

**Size.** The member cap is set when the corp is founded: one fifth of the
season's maximum player count, and never fewer than 10.

**Joining.** The leader chooses a join policy: open (anyone joins), request
(an officer approves) or invite only. Leaders and officers can send invites.

**Ranks.** A corp has one leader, any number of officers, and members.
Officers run the corp day to day: invites, join requests, the notice, policy
toggles, and kicking members. Only the leader promotes, demotes, hands over
leadership, changes the join policy or changes the corp's banner. Nobody can
kick the leader.

**Policy toggles** decide what ordinary members may do; leaders and officers
always may. By default members can view and deposit into corp planet storage
and view and place corp defenses. Withdrawing from storage, clearing
defenses, building on corp planets and withdrawing from the corp bank are off
for members until an officer turns them on.

**Corp bank and ledger.** Members deposit credits into a shared bank. Every
bank movement and management action writes a line to the corp's ledger.

## Roles

A role is a tier from 0 to 5 in each of four branches. Roles are not chosen;
they follow from what a captain has done this season, and they reset with the
season. Each branch gives one small perk.

| Branch | Counts | Tier 1–5 thresholds | Perk per tier | Cap |
|---|---|---|---|---|
| Trader | trades completed | 15 / 40 / 90 / 175 / 300 | −0.4 points of trade tax | −2 points |
| Smuggler | contraband units sold | 25 / 75 / 180 / 350 / 600 | −2 points of patrol scan chance | −8 points |
| Fighter | kills | 4 / 12 / 30 / 60 / 110 | +1% combat power | +5% |
| Explorer | sectors explored | 20 / 60 / 140 / 280 / 500 | warp costs 1 / 1 / 2 / 2 / 3 fewer turns | — |

## Leaderboards

Each galaxy has boards for overall score, combat, trade, exploration,
missions, goals achieved, bounty hunting, most wanted, smuggling and corps,
plus two Dominion (territory score) boards used by seasons created with the
newer scoring rules. Boards never show exact wealth or location.

## Comms hub

The Comms hub has four tabs: Galaxy, Corp, Hails and Leaderboards. The server
remembers what each captain has read and shows unread counts.

- **Galaxy** is the public feed of world events plus short posts by captains.
  Posts are free. A post can mention captains or corps with `@`.
- **Corp** is the corp's private chat.
- **Hails** are private text threads between two captains. A captain can
  block another; blocking is silent and works in both directions.

**Galaxy posts and Hails are switched off by default.** A sysop turns each on
in the `meta_social` config. Corp chat is on by default.

**One spam gate covers all three.** Message limits are counted per captain
across Galaxy, Corp and Hails together, so changing tab does not reset them.
Links are blocked by default. Posting to Galaxy or starting a hail needs a
minimum level; replying to a hail and corp chat do not.

**Moderation.** Any message can be reported. A message reported by enough
different captains is hidden automatically until a moderator looks at it.
Moderators work from the console and can silence a captain. Captain and corp
names are screened against a word list. A captain can rename, with a
cooldown; the change is announced on the Galaxy feed.

## Prestige

- **Lifetime titles.** 19 titles earned from account-lifetime totals (credits
  earned, kills, PvP wins, sectors, trades, missions, bounties, awards).
- **Prestige tier.** The number of titles held sets one of 7 tiers.
- **Season awards.** When a season ends, a ceremony grants 16 awards: nine
  stat categories, three drawn from the game log, three podium places and the
  champion corp. Seasons using the newer scoring rules can grant 5 more.

## Key numbers

| What | Default |
|---|---|
| Founding a corp | 50,000 credits, level 9, name of 3–50 characters |
| Corp member cap | larger of 10 and (season max players ÷ 5) |
| Corp bank deposit or withdrawal | 1 to 10,000,000 credits |
| Leaderboard rows returned | 25 (up to 100) |
| Message length: Corp / Galaxy / Hails | 500 / 280 / 280 characters |
| Level to post to Galaxy or start a hail; rename cooldown | 5; 24 hours |
| Burst / sustained limit | 3 messages in 10 seconds / 30 in 600 seconds |
| Channel-wide ceiling per minute: Corp / Galaxy | 30 / 60 messages |
| Mentions per post; reports that hide a message | 5 (names up to 3 words); 3 |
| Kept (newest N, or anything younger): Corp / Galaxy / Hails | 500 or 14 days / 1,000 or 7 days / 200 or 30 days |
| Lifetime titles; titles needed per prestige tier | 19; 0 / 1 / 3 / 6 / 9 / 12 / 15 |
| Season awards | 16, plus 5 under the newer scoring rules |

<!--
source: packages/domain/src/corps.ts → CORP_CREATION_COST = 50_000; CORP_NAME_BOUNDS { min 3, max 50 }; CORP_BANK_TX_MIN = 1, CORP_BANK_TX_MAX = 10_000_000
source: packages/domain/src/progression.ts → default gates: action corp_create minLevel 9
source: packages/domain/src/corps.ts → corpMemberCap = max(10, floor(maxPlayers / 5)); CORP_PERMISSIONS; canKick; DEFAULT_CORP_POLICIES
source: packages/domain/src/roles.ts → DEFAULT_ROLES_CONFIG (thresholds per branch; taxReductionPerTier 0.004 cap 0.02; scanReductionPerTier 0.02 cap 0.08; combatBonusPerTier 0.01 cap 0.05; warpTurnDiscountByTier [1,1,2,2,3]); ROLE_TIER_MAX = 5
source: apps/game/src/routers/screens.ts → LEADERBOARD_CATEGORIES (12 entries); limit default 25, max 100
source: packages/domain/src/social.ts → DEFAULT_CHAT_CONFIG.enabled { corp true, galaxy false, hails false }; maxLength { corp 500, galaxy 280, hails 280 }; minLevelToPost 5
source: packages/domain/src/social.ts → DEFAULT_CHAT_CONFIG.burst { 3 messages, 10 s }; sustained { 30 messages, 600 s }; floodPerMinute { corp 30, galaxy 60 }; linkPolicy "block"
source: packages/domain/src/social.ts → DEFAULT_CHAT_CONFIG.maxMentionsPerPost 5; MENTION_MAX_WORDS = 3; reportAutoHideThreshold 3; retention { corp 500 / 14 days, galaxy 1_000 / 7 days, hails 200 / 30 days }
source: packages/domain/src/social.ts → CORP_MESSAGE_HARD_MAX_LENGTH = 500, GALAXY_POST_HARD_MAX_LENGTH = 280
source: packages/domain/src/social.ts → DEFAULT_HANDLE_RENAME_CONFIG.cooldownHours = 24, announce true
source: packages/domain/src/prestige.ts → LIFETIME_TITLES (19 entries); PRESTIGE_TIERS titlesRequired 0 / 1 / 3 / 6 / 9 / 12 / 15 (7 entries); SEASON_AWARDS (16 classic + 5 pinned-scoring entries)
-->

## How it connects

- **[Progression](progression.md).** Founding a corp and posting are
  level-gated; the rank title shown beside a name comes from level.
- **[Market](market.md), [smuggling](smuggling.md), [conflict](conflict.md),
  [world](world.md).** Each role perk is applied in exactly one place: trade
  tax, patrol scans, the combat resolver and warp turn cost.
- **[Conflict](conflict.md) and [planets](planets-and-siege.md).** Corps hold
  ports and planets, fly fleets, and are protected from friendly fire.
- **[Corp alignment](corp-alignment.md).** The corp banner is a leader-only
  setting; the system behind it ships disabled.
- **[Missions](missions.md).** Missions, goals and streaks feed boards, titles
  and season awards. Roles, boards and corps end with the season.

## What a sysop can change

- **`meta_social`** — the word list (`profanityDenylist`), the `rename` block
  (`enabled`, `cooldownHours`, `announce`) and the `chat` block: which
  surfaces are on, message lengths, the level to post, the burst and
  sustained limits, channel ceilings, link policy, mentions per post, the
  auto-hide threshold and retention. Corp and Galaxy message lengths can be
  lowered but not raised above the defaults.
- **`roles`** — thresholds and perk sizes for the four branches. Perk caps
  have upper limits a sysop cannot exceed.
- **`progression`** — the level gate for founding a corp (`corp_create`).
- **`season_scoring`** — pinned at season creation; turns on Dominion boards and the extra awards.
- The founding fee, member-cap rule, titles, tiers and awards are built in.
