---
title: "Running seasons"
description: "Create, schedule, tune, and end seasons, and understand how background world ticks and public stats work."
weight: 60
---

Big Bang Smugglers runs in discrete seasons, each paired with its own
procedurally generated galaxy.

## Creating a season

Open the **Seasons** page in `/admin/` to create a new season:

- **Name and ID:** Pick a human-readable season name and a lowercase slug ID
  (for example `alpha-1`).
- **Galaxy size:** Choose a preset (`small`, `medium`, `large`) or specify an
  exact sector count (`20` to `65536`) and player cap.
  - Galaxies up to 5,000 sectors generate synchronously and open right away.
  - Larger galaxies queue in the background worker and appear as "building"
    until generation completes.
- **Duration:** Set a planned length in days (`1` to `365`) or leave it
  open-ended. When a planned end date passes, the worker runs the season-end
  ceremony automatically.
- **PvP:** Enable or disable PvP at creation (you can also toggle it later on
  the **Galaxies** page).
- **Ruleset preview:** Before confirming, inspect the console's ruleset
  preview (progression ladder divisor and trade XP share). Season rules are
  pinned to the galaxy when the season is created.

## Changing game settings

Default configuration values seed **new** galaxies. To adjust gameplay rules
on a live galaxy (such as turn cadence, market parameters, chat gates, or
event settings), edit the galaxy's configuration on the **Config** page in
`/admin/`. Every write is validated, versioned, audited, and hot-reloaded
immediately over PostgreSQL `LISTEN`/`NOTIFY`.

## Rescheduling or ending a season

- **Extend or shorten a season:** Use **Set end date** on the **Seasons**
  page to move an active season's planned end time.
- **End a season early:** Always run **Dry run end** first to preview the
  blast radius (active players, corps, and bank balances) and confirm all
  checks pass. Ending a season settles corporation banks, rolls standings up
  to lifetime stats, dissolves corporations, archives the galaxy, and cannot
  be undone.

## World ticks and scheduled jobs

The container bundles `supercronic` to trigger the worker over loopback on a
fixed UTC schedule:

| Schedule (UTC) | Job | Purpose |
|---|---|---|
| `5 */4 * * *` (every 4 hours) | Regular tick | Refreshes turns, port stock, NPCs, world events, and publishes `/stats/season.json`. |
| `15 0 * * *` (daily at 00:15) | Daily tick | Runs daily maintenance, retention summaries, and due season-end sweeps. |

## Public season stats

After each tick, the worker writes static JSON snapshots to `PUBLIC_STATS_DIR`
(default `/data/stats`), which Caddy serves with a 5-minute cache header at:

- `/stats/season.json`
- `/stats/stats.json`

These files contain only public season standings (handles and bucketed
credits), making them safe to embed in a community portal or Discord bot.
