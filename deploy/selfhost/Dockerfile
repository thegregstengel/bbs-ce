# syntax=docker/dockerfile:1.7
# Big Bang Smugglers self-hosted single-container image (M9).
#
# Runs Postgres 17 (optional when DATABASE_URL is set), game, worker, Caddy,
# and supercronic under s6-overlay v3, serving the web client (/), admin
# console (/admin/), built-in documentation (/docs/), public season stats
# (/stats/), and tRPC HTTP + WebSocket API (/trpc/*) on one origin.
#
# Build from the repository root:
#   docker buildx build -f deploy/selfhost/Dockerfile \
#     --build-context site=../bigbangsmugglers.com \
#     --build-arg BBS_VERSION=3.2.0 \
#     -t bbs-selfhost:dev .

ARG NODE_IMAGE=node:22-bookworm-slim
ARG DEBIAN_IMAGE=debian:bookworm-slim
ARG CADDY_IMAGE=caddy:2.10.2-alpine

# ---- deps: install workspace dependencies once on the build platform --------
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS deps
RUN corepack enable
WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps/game ./apps/game
COPY apps/worker ./apps/worker
COPY apps/mobile ./apps/mobile
COPY apps/admin ./apps/admin
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile \
      --filter "@bbs/game..." \
      --filter "@bbs/worker..." \
      --filter "@bbs/mobile..." \
      --filter "@bbs/admin..."

# ---- server: build + prod deploy game and worker, hardlink shared deps ------
FROM deps AS server
COPY deploy/selfhost/scripts/dedupe-node-modules.mjs /tmp/dedupe-node-modules.mjs
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm --filter "@bbs/game..." --filter "@bbs/worker..." build \
 && pnpm --filter @bbs/game --prod deploy --legacy /out/game \
 && pnpm --filter @bbs/worker --prod deploy --legacy /out/worker \
 && node /tmp/dedupe-node-modules.mjs /out/game/node_modules /out/worker/node_modules \
 && find /out -name '*.map' -delete

# ---- web: Expo web export with runtime config tag and no official env -------
FROM server AS web
WORKDIR /repo/apps/mobile
RUN rm -f .env .env.* \
 && test "$(env | grep -c '^EXPO_PUBLIC_' || true)" -eq 0 \
 && TMPDIR="$(mktemp -d)" CI=1 npx expo export --platform web --output-dir /out/web \
 && node scripts/inject-runtime-config.mjs /out/web/index.html \
 && rm -f /out/web/_expo/static/js/web/firebaseWebSdk-*.js \
 && find /out/web -name '*.map' -delete

# ---- console: self-hosted Vite build (/admin/, runtime config tag) ----------
FROM server AS console
WORKDIR /repo
RUN pnpm --filter @bbs/admin build:selfhost \
 && mkdir -p /out/console \
 && cp -a apps/admin/dist-selfhost/. /out/console/ \
 && rm -f /out/console/assets/firebaseSdk-*.js \
 && find /out/console -name '*.map' -delete

# ---- bundle-scan: prove no official credentials or prod hosts leaked --------
FROM --platform=$BUILDPLATFORM ${DEBIAN_IMAGE} AS bundle-scan
COPY --from=web /out/web /scan/web
COPY --from=console /out/console /scan/console
COPY deploy/selfhost/test/bundle-scan.sh /tmp/bundle-scan.sh
RUN bash /tmp/bundle-scan.sh /scan/web /scan/console && touch /scan/.passed

# ---- docs: Hugo static site (/docs/) from docs/selfhost + site context ------
FROM --platform=$BUILDPLATFORM ${DEBIAN_IMAGE} AS docs
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /work
COPY deploy/selfhost/docs-site ./docs-site
COPY docs/selfhost ./docs-src
COPY docs/guide-snapshot/content/guide ./site/content/guide
COPY docs/guide-snapshot/data/guide.yaml ./site/data/guide.yaml
RUN bash ./docs-site/get-hugo.sh /usr/local/bin \
 && HUGO=/usr/local/bin/hugo BBS_DOCS_SRC=/work/docs-src \
    bash ./docs-site/build.sh /work/site /out/docs

# ---- caddy-bin: extract official Caddy binary without file xattrs -----------
# Upstream caddy:alpine ships /usr/bin/caddy with cap_net_bind_service=+ep in
# its security.capability xattr, which causes execve() to fail with EPERM when
# run with `--cap-drop ALL` (TrueNAS Apps, Kubernetes restricted PSA, rootless
# runtimes). Rewriting the binary into a new file drops the xattr; privileged
# ports in root/s6 mode are handled via ambient CAP_NET_BIND_SERVICE in
# caddy/run instead.
FROM ${CADDY_IMAGE} AS caddy-bin
RUN cp /usr/bin/caddy /tmp/caddy \
 && chmod 0755 /tmp/caddy \
 && mv /tmp/caddy /usr/bin/caddy

# ---- node-bin: extract target-arch Node 22 binary ---------------------------
FROM ${NODE_IMAGE} AS node-bin

# ---- runtime: target-architecture final image -------------------------------
FROM ${DEBIAN_IMAGE} AS runtime
ARG TARGETARCH
ARG BBS_VERSION=0.0.0-dev
ARG S6_OVERLAY_VERSION=3.2.0.2
ARG SUPERCRONIC_VERSION=0.2.33
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils tzdata \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
      https://www.postgresql.org/media/keys/ACCC4CF8.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-common \
 && sed -ri 's/#(create_main_cluster) .*$/\1 = false/' /etc/postgresql-common/createcluster.conf \
 && apt-get install -y --no-install-recommends postgresql-17 postgresql-client-18 \
 && case "$TARGETARCH" in \
      amd64) \
        S6ARCH=x86_64; \
        S6_ARCH_SHA=59289456ab1761e277bd456a95e737c06b03ede99158beb24f12b165a904f478; \
        SC_SHA=feefa310da569c81b99e1027b86b27b51e6ee9ab647747b49099645120cfc671 ;; \
      arm64) \
        S6ARCH=aarch64; \
        S6_ARCH_SHA=8b22a2eaca4bf0b27a43d36e65c89d2701738f628d1abd0cea5569619f66f785; \
        SC_SHA=f1f8585c66de020fef494dd636058f99949d108f569fef00016a1c8b9eb145b3 ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && S6_NOARCH_SHA=6dbcde158a3e78b9bb141d7bcb5ccb421e563523babbe2c64470e76f4fd02dae \
 && curl -fsSL -o /tmp/s6-noarch.tar.xz "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz" \
 && echo "${S6_NOARCH_SHA}  /tmp/s6-noarch.tar.xz" | sha256sum -c - \
 && curl -fsSL -o /tmp/s6-arch.tar.xz "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-${S6ARCH}.tar.xz" \
 && echo "${S6_ARCH_SHA}  /tmp/s6-arch.tar.xz" | sha256sum -c - \
 && tar -C / -Jxpf /tmp/s6-noarch.tar.xz \
 && tar -C / -Jxpf /tmp/s6-arch.tar.xz \
 && curl -fsSL -o /usr/local/bin/supercronic "https://github.com/aptible/supercronic/releases/download/v${SUPERCRONIC_VERSION}/supercronic-linux-${TARGETARCH}" \
 && echo "${SC_SHA}  /usr/local/bin/supercronic" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/supercronic \
 && rm -f /tmp/s6-*.tar.xz \
 && apt-get purge -y xz-utils \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 1000 bbs \
 && useradd --uid 1000 --gid 1000 --home-dir /run/bbs --no-create-home --shell /usr/sbin/nologin bbs \
 && install -d -o bbs -g bbs /data /run/bbs /run/postgresql

COPY --from=node-bin /usr/local/bin/node /usr/local/bin/node
COPY --from=caddy-bin /usr/bin/caddy /usr/bin/caddy
COPY --from=server /out /app
COPY --from=web /out/web /srv/web
COPY --from=console /out/console /srv/console
COPY --from=docs /out/docs /srv/docs
# Depend on bundle-scan so a failed scan fails the build.
COPY --from=bundle-scan /scan/.passed /opt/bbs/.bundle-scan-passed
COPY deploy/selfhost/rootfs/ /

RUN chmod 0755 /opt/bbs/bin/*.sh /usr/local/bin/bbs \
 && find /etc/s6-overlay/s6-rc.d -type f \( -name run -o -name up \) -exec chmod 0755 {} +

ENV PATH="/command:${PATH}" \
    BBS_VERSION="${BBS_VERSION}" \
    BBS_HTTP_PORT=8080 \
    BBS_HTTPS_PORT=8443 \
    NODE_ENV=production \
    SELF_HOSTED=1 \
    AUTH_MODE=local \
    S6_KEEP_ENV=1 \
    S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    S6_KILL_GRACETIME=3000 \
    S6_SERVICES_GRACETIME=100000

LABEL org.opencontainers.image.title="Big Bang Smugglers BBS" \
      org.opencontainers.image.description="Self-hosted turn-based space trading BBS" \
      org.opencontainers.image.version="${BBS_VERSION}"

VOLUME /data
EXPOSE 8080 8443
HEALTHCHECK --interval=10s --timeout=3s --start-period=120s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${BBS_HTTP_PORT:-8080}/ready" || exit 1
STOPSIGNAL SIGTERM
ENTRYPOINT ["/opt/bbs/bin/entrypoint.sh"]
