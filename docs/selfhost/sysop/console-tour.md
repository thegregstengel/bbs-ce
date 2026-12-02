---
title: "Console tour"
description: "Overview of the admin console pages at /admin/ and how operator roles work."
weight: 70
---

The admin console is served at `/admin/` on the same host and port as the
game. Every operator action that modifies state is recorded in the audit log.

## Operator roles

| Role | Capabilities |
|---|---|
| **Viewer** | Read-only access to dashboards, rosters, logs, economy ledgers, and audit history. |
| **Moderator** | Viewer access plus player moderation: bans, chat silences, hiding/restoring messages, pinning or deleting feed items, responding to feedback, and sending admin mail. |
| **Admin** | Moderator access plus site settings, local account administration (reset codes, disable, revoke sessions), live config edits, seasons, galaxies, events, and broadcasts. |
| **Owner** | Full access, including granting and revoking operator roles and destructive world operations. At least one active owner must always exist. |

## Console pages

- **Dashboard:** Server health, active seasons, player counts, and recent
  activity at a glance.
- **Site:** Self-hosted BBS identity (name, sysop contact, MOTD), sign-up
  policy (`open`, `invite`, `closed`), and invite code rotation.
- **Accounts:** Search local accounts, issue single-use password reset codes,
  revoke active sessions, and disable or re-enable accounts.
- **Seasons:** Create seasons, preview progression rulesets, adjust planned
  end dates, run dry-run end checks, and end seasons.
- **Galaxies & Sectors:** Inspect generated galaxies, toggle PvP, inspect
  individual sectors, and clear inappropriate sector names.
- **Players & Bans:** Look up captain dossiers, review rosters, grant or
  revoke founder insignia, and manage temporary or permanent bans.
- **Moderation, Feed, & Broadcasts:** Review reported messages and
  announcements, apply chat silences, pin or remove feed items, and send
  in-game server broadcasts.
- **Events & Economy:** Trigger or inspect world events and inspect the
  credit ledger and bank pool.
- **Config:** Edit validated, versioned global and galaxy-scoped game rules
  with full change history.
- **Logs, Pacing, Retention, & Records:** Inspect game logs, progression
  pacing metrics, retention cohorts, and season records.
- **Feedback:** Read player bug reports and suggestions and send responses.
- **Audit:** Immutable record of every operator mutation (who changed what,
  before/after snapshots, and timestamp).
