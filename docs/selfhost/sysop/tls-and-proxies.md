---
title: "TLS and proxies"
description: "Serve your BBS over HTTPS directly with built-in Let's Encrypt or behind your own reverse proxy."
weight: 40
---

Players sign in with cookies and keep a live WebSocket open to the game
server. Always serve a public BBS over HTTPS so session cookies carry the
`Secure` flag and traffic is encrypted end to end.

## Option 1: Built-in automatic HTTPS (Let's Encrypt)

When the container is reachable directly on the internet, let its bundled
Caddy server obtain and renew certificates automatically:

1. Point a DNS `A` or `AAAA` record for your hostname (for example
   `bbs.example.com`) at your server's public IP address.
2. Map host ports `80` and `443` to the container's unprivileged ports `8080`
   and `8443`.
3. Set `BBS_DOMAIN` and `BBS_ACME_EMAIL`:

```yaml
services:
  bbs:
    image: ghcr.io/thegregstengel/bbs-ce:3
    stop_grace_period: 120s
    ports:
      - "80:8080"
      - "443:8443"
    environment:
      BBS_DOMAIN: "bbs.example.com"
      BBS_ACME_EMAIL: "sysop@example.com"
      BBS_TLS: "auto"
    volumes:
      - bbs-data:/data
```

Caddy stores ACME certificates under `/data/caddy`, so they persist across
container upgrades and restarts.

## Option 2: Behind your own reverse proxy

If you already run Nginx, Caddy, Traefik, HAProxy, TrueNAS Nginx Proxy
Manager, or a Cloudflare Tunnel, terminate TLS at your proxy and forward plain
HTTP to the container's port `8080`:

```yaml
    environment:
      BBS_DOMAIN: "bbs.example.com"
      BBS_TLS: "off"
      BBS_TRUSTED_PROXIES: "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"
```

Verify three things in your reverse proxy configuration:

1. **Set `BBS_TRUSTED_PROXIES` accurately.** List the IP address or CIDR range
   of your reverse proxy (not `0.0.0.0/0`). Caddy only trusts
   `X-Forwarded-For` and `X-Forwarded-Proto` from addresses in this list. When
   trusted, the game server enforces per-client rate limits accurately and
   marks refresh cookies as `Secure`.
2. **Forward WebSocket upgrades.** The game uses WebSockets on `/trpc` for
   real-time feed updates, chat, and notifications.
3. **Preserve the `Host`, `X-Forwarded-Proto`, and `X-Forwarded-For` headers.**

### Example: External Caddy

```caddyfile
bbs.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

Caddy forwards WebSockets and `X-Forwarded-*` headers automatically.

### Example: Nginx

```nginx
server {
  listen 443 ssl http2;
  server_name bbs.example.com;

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 3600s;
  }
}
```

### Example: Cloudflare Tunnel

Point your tunnel's public hostname to `http://bbs:8080` (or
`http://127.0.0.1:8080`) with `BBS_TLS=off` and include the tunnel container's
IP or subnet in `BBS_TRUSTED_PROXIES`.

## Option 3: LAN only (plain HTTP or internal CA)

- **Plain HTTP on a private LAN:** Leave `BBS_DOMAIN` unset and access the
  server at `http://<lan-ip>:8080`.
- **Self-signed internal HTTPS:** Set `BBS_DOMAIN` to a local hostname and
  `BBS_TLS=internal`. Caddy generates a local CA under `/data/caddy`.

## Health and readiness endpoints

| Endpoint | Purpose |
|---|---|
| `/health` | Fast process liveness check (`200 OK` without querying PostgreSQL). |
| `/ready` | Readiness check that runs `SELECT 1` against PostgreSQL (`200 OK` when ready, `503` otherwise). Use `/ready` for load balancers and upgrade gates. |
