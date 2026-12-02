---
title: "Bank"
description: "How the bank keeps credits safe from looting, and how bonds pay a yield from a pool funded by credits players have already spent."
---


The bank does two jobs. It is safe storage: credits in a captain's *wallet*
can be taken by other players, credits in the bank cannot. And it sells
*bonds* — fixed-term deposits that pay a yield. The bank never creates
credits: everything it pays out was first spent by players somewhere else.

## How it works

**Wallet and bank.** A captain has two balances. The wallet is what they carry
and what most purchases draw on. The bank balance is out of reach of combat
loot, planet raids and arrest seizures, which only ever take from the wallet.

**Where banking happens.** Deposits and withdrawals need a port in the current
sector that offers the `banking` service. In the default catalog those are the
Stardock, Federation Ports, the Pirate Haven and the Merchant Exchange. This
is deliberate: a captain cannot empty their wallet into safety from deep
space, so carrying credits between ports is a real risk.

**Deposits and withdrawals** are free, cost no turns, and move whole credits
between the two balances. Banking counts as an action, so it drops a ship
cloak. A captain wanted by a faction capital can still withdraw there, so that
they can always reach their own money to pay off the warrant.

**Bonds.** At the same teller a captain can lock part of their bank balance
into a bond for a fixed term. When the term ends, the world tick pays the
principal back in full plus a yield, straight into the bank balance. The yield
is the smaller of two amounts:

- the *cap* — a fixed percentage of the principal, set when the bond is bought;
- the bond's *share of the pool* — the pool balance times this bond's
  principal, divided by the principal of every outstanding bond in the galaxy.

Before buying, the captain sees a projected range: today's pool share at the
low end and the cap at the high end. Neither is a promise.

**The pool.** Each galaxy has one bond pool. Its income is a slice of credits
that players were already spending into *sinks* — places where credits leave
the economy: trade tax and port fees, turn provisions, mercenary wages and
fines. The full amount is still spent; the pool keeps a share of it instead of
letting it vanish. Early-redemption fees also go into the pool, in full. When
the pool is thin, yields shrink toward zero. Because every bond's share is
measured against all outstanding principal, the payouts in any one settlement
can never add up to more than the pool holds.

**Redeeming early.** A captain can cash a bond in before its term ends. They
get the principal back minus a fee and receive no yield.

**Limits.** A bond has a minimum size, and each captain has a maximum number
of active bonds and a maximum total locked.

**Corporation bank.** A corporation has its own shared balance. Members
deposit into it; the leader and officers can withdraw, and ordinary members
can if the corporation switches that policy on. It holds no bonds. See
[meta-social and comms](meta-social-and-comms.md).

**End of season.** When a season ends, every outstanding bond settles before
final standings are computed: principal back in full, and a yield of the
smaller of its pool share and its cap scaled by how much of the term has
passed. Whatever is left in the pool is then destroyed. A captain who leaves
the season early gets the principal of their active bonds back with no fee and
no yield. Wallet and bank together count toward a captain's net worth in the
standings; no credits carry into the next season.

## Key numbers (defaults)

| Rule | Default |
|---|---|
| Deposit and withdrawal fee | none |
| Bond term | 168 hours (7 days) |
| Yield cap | 2% of principal over the term |
| Smallest bond | 10,000 credits |
| Most active bonds per captain | 5 |
| Most principal locked per captain | 5,000,000 credits |
| Early-redemption fee | 1% of principal |
| Pool share of trade tax and port fees | 10% |
| Pool share of turn provisions | 10% |
| Pool share of mercenary wages | 10% |
| Pool share of fines | 10% |
| Pool share of early-redemption fees | 100% |

<!-- source: apps/game/src/routers/bank.ts → deposit / withdraw move the exact amount between players.credits and players.bankCredits; no fee, no spendTurns call -->
<!-- source: packages/domain/src/bank.ts → DEFAULT_BANK_CONFIG.bonds.termHours = 168, yieldCapBps = 200, minPrincipal = 10000, maxActivePerPlayer = 5, maxPrincipalPerPlayer = 5000000, earlyRedemptionFeeBps = 100 -->
<!-- source: packages/domain/src/bank.ts → DEFAULT_BANK_CONFIG.poolFeedBps.trade_tax = 1000, provisions = 1000, merc_wages = 1000, fines = 1000 (basis points; 1000 = 10%) -->
<!-- source: apps/game/src/repos/trade.ts → tax + port fee are recorded together under the trade_tax category -->
<!-- source: packages/domain/src/bank.ts → POOL_FEE_CATEGORY "bond_early_fee" always feeds the pool in full; earlyRedemption() forfeits the yield -->
<!-- source: packages/domain/src/bank.ts → settleBonds(): yield = min(entitlement, pool × principal ÷ outstanding principal); bondAccruedCap() linear accrual for season-end settlement -->
<!-- source: packages/domain/src/market-catalog-defaults.ts → archetypes with "banking" in services: stardock, federation, pirate_haven, merchant_exchange -->
<!-- source: packages/jobs/src/bank.ts → settleBondsForSeasonEnd() burns the pool residual; returnBondsOnLeave() returns principal with no fee and no yield -->
<!-- source: packages/domain/src/corps.ts → canWithdraw(): leader, officer, or policies.bank.spend (default false) -->
<!-- source: packages/jobs/src/seasonEnd.ts → netWorth = credits + bankCredits -->

## How it connects to other systems

- **[Market](market.md)**: the tax and port fee on every trade are the pool's
  steadiest income, and the port archetype catalog decides which ports have a
  teller.
- **[Conflict](conflict.md)** and **[planets and siege](planets-and-siege.md)**:
  loot is taken from the wallet only, which is what makes the bank worth the
  trip.
- **[Factions](factions.md)**: an arrest at a faction capital seizes wallet
  credits only. Docking rules apply at the teller as at any other port service.
- **[Smuggling](smuggling.md)**: customs fines are one of the sinks that feed
  the pool.
- **[Mercenaries and traders](mercenaries-and-traders.md)**: wages are paid
  from the wallet, never the bank, and a share of them feeds the pool.
- **[Progression](progression.md)**: buying extra turns (provisions) feeds the
  pool.
- **[World](world.md)**: bonds settle and the pool empties as part of ending a
  season.

## What a sysop can change

The bank has one `game_config` key, `bank_config`, with two parts. A stored
row may be partial: missing bond fields fall back to the defaults.

- `bonds` — `enabled`, `termHours`, `yieldCapBps`, `minPrincipal`,
  `maxPrincipalPerPlayer`, `maxActivePerPlayer`, `earlyRedemptionFeeBps`.
  Rates are in basis points (100 = 1%). Setting `enabled` to false stops new
  sales; bonds already sold still mature and pay.
- `poolFeedBps` — which sinks feed the pool and how much of each, in basis
  points. If this part is present it replaces the default list as a whole. The
  server only accepts categories that are sinks: nothing that hands credits to
  players may fund the pool.

A bond keeps the yield cap it was bought with, so changing `yieldCapBps` only
affects bonds sold afterwards. Which ports offer banking is set in
`port_archetypes` by adding or removing the `banking` service.
