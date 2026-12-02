#!/usr/bin/env bash
# Render the active Caddyfile into ${BBS_RUN_DIR}/Caddyfile based on
# BBS_DOMAIN, BBS_TLS, BBS_HTTP_PORT, BBS_HTTPS_PORT, BBS_TRUSTED_PROXIES,
# PUBLIC_STATS_DIR, and whether an upgrade failed.
set -euo pipefail

. /opt/bbs/bin/env.sh

OUT="${BBS_RUN_DIR}/Caddyfile"
mkdir -p "${BBS_RUN_DIR}" "${PUBLIC_STATS_DIR}" "${BBS_CADDY_DIR}"

HTTP_PORT="${BBS_HTTP_PORT}"
HTTPS_PORT="${BBS_HTTPS_PORT}"
DOMAIN="${BBS_DOMAIN:-}"
TLS_MODE="${BBS_TLS:-auto}"
ACME_EMAIL="${BBS_ACME_EMAIL:-}"
TRUSTED_PROXIES="${BBS_TRUSTED_PROXIES:-}"

# Normalize comma-separated trusted proxies to space-separated CIDRs for Caddy.
PROXIES_SPACED="$(printf '%s' "$TRUSTED_PROXIES" | tr ',' ' ' | xargs || true)"

SERVING_HTTPS=0
if [ -n "$DOMAIN" ] && [ "$TLS_MODE" != "off" ]; then
  SERVING_HTTPS=1
fi

{
  echo "{"
  echo "  admin off"
  echo "  http_port ${HTTP_PORT}"
  echo "  https_port ${HTTPS_PORT}"
  if [ "$SERVING_HTTPS" -eq 0 ]; then
    echo "  auto_https off"
  elif [ -n "$ACME_EMAIL" ]; then
    echo "  email ${ACME_EMAIL}"
  fi
  if [ -n "$PROXIES_SPACED" ]; then
    echo "  servers {"
    echo "    trusted_proxies static ${PROXIES_SPACED}"
    echo "  }"
  fi
  echo "}"
  echo ""

  # Site address block.
  if [ "$SERVING_HTTPS" -eq 1 ]; then
    echo "${DOMAIN} {"
    if [ "$TLS_MODE" = "internal" ]; then
      echo "  tls internal"
    fi
  else
    echo ":${HTTP_PORT} {"
  fi

  echo "  encode zstd gzip"
  echo ""

  # Upgrade-failed fallback: serve a plain 503 maintenance page on every path.
  if [ -f "${BBS_RUN_DIR}/upgrade-failed" ]; then
    cat <<'EOF'
  root * /srv/upgrade-failed
  rewrite * /index.html
  header Content-Type "text/html; charset=utf-8"
  header Cache-Control "no-store"
  file_server {
    status 503
  }
}
EOF
    exit 0
  fi

  # API, WebSocket, health, readiness, CSP report, and runtime config JS.
  # Pass Caddy's verified {client_ip} (which respects trusted_proxies right-to-left
  # and ignores spoofed client headers) as the sole X-Forwarded-For value so
  # apps/game (CLIENT_IP_SOURCE=proxy) rate-limits per real client rather than
  # collapsing onto an upstream reverse proxy IP.
  cat <<EOF
  @api path /trpc /trpc/* /health /ready /csp-report /bbs-config.js
  handle @api {
    reverse_proxy 127.0.0.1:${BBS_GAME_PORT} {
      header_up X-Forwarded-For {client_ip}
      health_uri /health
      health_interval 1s
      health_timeout 2s
      lb_try_duration 30s
      lb_try_interval 250ms
    }
  }
EOF
  cat <<'EOF'

  # Admin console (/admin -> 308 /admin/; strict local-mode CSP; missing assets 404).
  redir /admin /admin/ 308
  handle_path /admin/* {
    root * /srv/console
    header X-Frame-Options "DENY"
    header X-Content-Type-Options "nosniff"
    header Referrer-Policy "strict-origin-when-cross-origin"
    header Content-Security-Policy "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
EOF
  if [ "$SERVING_HTTPS" -eq 1 ]; then
    echo '    header Strict-Transport-Security "max-age=31536000"'
  fi
  cat <<'EOF'

    @console_assets path /assets/*
    handle @console_assets {
      header Cache-Control "public, max-age=31536000, immutable"
      file_server
    }

    @console_file file
    handle @console_file {
      header Cache-Control "no-cache"
      file_server
    }

    @console_missing_ext path_regexp \.[A-Za-z0-9]{1,8}$
    handle @console_missing_ext {
      respond "not found" 404
    }

    handle {
      rewrite * /index.html
      header Cache-Control "no-cache"
      file_server
    }
  }

  # Built-in documentation (/docs -> 308 /docs/).
  redir /docs /docs/ 308
  handle_path /docs/* {
    root * /srv/docs
    header X-Content-Type-Options "nosniff"
    header Referrer-Policy "strict-origin-when-cross-origin"
    file_server
  }

  # Public season stats JSON written by the worker.
  handle_path /stats/* {
EOF
  echo "    root * ${PUBLIC_STATS_DIR}"
  cat <<'EOF'
    @stats_files path /season.json /stats.json
    handle @stats_files {
      header Cache-Control "public, max-age=300"
      header X-Content-Type-Options "nosniff"
      file_server
    }
    handle {
      respond "not found" 404
    }
  }

  # Web client (SPA at /, enforced local-mode CSP, immutable hashed assets).
  handle {
    root * /srv/web
    header X-Frame-Options "DENY"
    header X-Content-Type-Options "nosniff"
    header Referrer-Policy "strict-origin-when-cross-origin"
    header Content-Security-Policy "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
EOF
  if [ "$SERVING_HTTPS" -eq 1 ]; then
    echo '    header Strict-Transport-Security "max-age=31536000"'
  fi
  cat <<'EOF'

    @web_hashed path /_expo/static/*
    handle @web_hashed {
      header Cache-Control "public, max-age=31536000, immutable"
      file_server
    }

    @web_file file
    handle @web_file {
      header Cache-Control "no-cache"
      file_server
    }

    @web_missing_ext path_regexp \.[A-Za-z0-9]{1,8}$
    handle @web_missing_ext {
      respond "not found" 404
    }

    handle {
      rewrite * /index.html
      header Cache-Control "no-cache"
      file_server
    }
  }
}
EOF
} > "$OUT"
