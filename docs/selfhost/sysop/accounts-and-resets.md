---
title: "Accounts and resets"
description: "Manage sign-up policies, invite codes, password resets, account lockouts, and sysop roles on your self-hosted BBS."
weight: 50
---

The self-hosted container uses built-in local accounts (`AUTH_MODE=local`).
Players authenticate with a login name and password directly against your
server's PostgreSQL database, with zero dependency on external identity
providers.

## Sign-up policies

Change how new players join your BBS on the **Site** page in `/admin/`:

| Policy | Behavior |
|---|---|
| **Open (`open`)** | Anyone who can reach your server can create an account on the sign-in screen. |
| **Invite only (`invite`)** | New players must enter the server's invite code when creating an account. You can rotate the invite code on the **Site** page at any time; rotating it does not affect existing players. |
| **Closed (`closed`)** | New sign-ups are disabled. Existing players can still sign in normally. |

## Password rules and lockouts

- Login names are 3 to 24 characters (letters, digits, underscores, hyphens)
  and are matched case-insensitively.
- Passwords must be at least 10 characters and are hashed with `scrypt`.
- Repeated failed sign-in attempts trigger temporary progressive lockouts (up
  to 15 minutes), and authentication endpoints enforce per-IP rate limits.

## Resetting a forgotten password

Because the self-hosted server does not send email by default, password resets
use single-use reset codes issued by a sysop:

1. In the admin console, open the **Accounts** page, locate the player's
   account, and click **Issue reset code**.
   Alternatively, issue a code from the host shell:
   ```sh
   docker exec bbs bbs reset-password <login-name>
   ```
2. Send the generated reset code to the player over your out-of-band channel
   (such as Discord, Matrix, or direct message).
3. The player clicks **Use a reset code** on the sign-in screen, enters their
   login name, the reset code, and a new password, and then signs in with the
   new password.

Reset codes expire automatically and can only be used once. Redeeming a reset
code revokes all existing sessions for that account immediately, including
across server restarts.

## Disabling accounts and revoking sessions

From the **Accounts** page in `/admin/` you can:

- **Revoke sessions:** Signs the player out of all active browsers and closes
  their live WebSocket streams immediately. Access tokens issued before the
  revocation are rejected even after a container restart.
- **Disable account:** Blocks sign-in and invalidates all active tokens until
  re-enabled.

## Promoting another sysop

To grant another existing player the `owner` role from the host shell:

```sh
docker exec bbs bbs make-sysop <login-name>
```

You can also grant or revoke `viewer`, `moderator`, `admin`, and `owner` roles
inside `/admin/` on the **Admins** section of the console. The server prevents
removing or disabling the last active `owner` account so you cannot lock
yourself out.
