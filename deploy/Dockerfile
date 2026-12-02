# syntax=docker/dockerfile:1
# Opportun container image (NFR-OPS1). Build from the repository root:
#   docker build -f deploy/Dockerfile -t opportun .
# or let deploy/compose.yml build it. The server runs as the non-root `opportun` user,
# keeps its state in /data (attachments, backups, exports, master.key) and /sqlite
# (opportun.db alone; issue #179), and is meant to run with a read-only root filesystem.

# Every stage starts from node:22-slim, pinned by the digest of its multi-arch index (read
# 2026-11-28), so a build from one commit starts from the same bytes on any day (#619). The tag
# says what was pinned; the digest is what is pulled. Dependabot (.github/dependabot.yml) opens a
# pull request when a newer node:22-slim is published, reviewed like any other. By hand: read the
# index digest (the Digest: line of `docker buildx imagetools inspect node:22-slim`) and replace
# it in each FROM below.
# apps/server/test/dockerfileBaseImage.test.ts holds every FROM to a digest.

FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
# pnpm comes from the packageManager field in package.json.
RUN corepack enable
WORKDIR /src

FROM base AS build
# Dependencies first, keyed on the lockfile only, so source edits reuse this layer.
# .npmrc carries ignore-scripts=true: no dependency lifecycle script runs here either
# (better-sqlite3 and argon2 ship prebuilt binaries).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm fetch --frozen-lockfile
COPY . .
RUN pnpm install --frozen-lockfile --offline
RUN pnpm --filter @opportun/web build
# The browser extension ships as a download the running server serves (FR-C5): built
# here, where the toolchain already exists, because the runtime stage deliberately has none.
RUN pnpm --filter @opportun/extension build
# A self-contained production tree for the server: runtime dependencies only, with the
# workspace packages (core, ai) copied in. Tests and dev tooling are dropped.
RUN pnpm --filter @opportun/server --prod deploy /out/server \
 && rm -rf /out/server/test /out/server/scripts /out/server/data /out/server/drizzle.config.ts \
    /out/server/drizzle-pg.config.ts

# The PostgreSQL project's apt signing key (PGDG), kept in the repository and checked here by
# its full fingerprint (https://github.com/bgoleno/opportun/issues/438): fetching it from
# www.postgresql.org on every build failed now and then (curl 18), and the fetch was never
# checked beyond TLS. The fingerprint is the one postgresql.org publishes for this key
# (https://www.postgresql.org/download/linux/debian/). The build fails unless the file holds
# exactly one primary key with that fingerprint. A stage of its own, so gnupg never ships.
# Replacing the key (if PGDG ever rotates it) means committing the new file and its
# fingerprint together, checked against postgresql.org's page. The fingerprint is written into
# the RUN line itself, not an ARG, so a --build-arg cannot change what is accepted
# (https://github.com/bgoleno/opportun/issues/442);
# apps/server/test/dockerfilePgdg.test.ts holds the file to that, and to fetching nothing from
# postgresql.org but the apt packages.
FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS pgdg-key
COPY deploy/pgdg-ACCC4CF8.asc /pgdg.asc
RUN apt-get update \
 && apt-get install -y --no-install-recommends gnupg \
 && keys="$(gpg --show-keys --with-colons /pgdg.asc | grep -c '^pub:')" \
 && fpr="$(gpg --show-keys --with-colons /pgdg.asc | awk -F: '$1 == "fpr" { print $10; exit }')" \
 && if [ "$keys" != 1 ] || [ "$fpr" != "B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8" ]; then \
      echo "PGDG key check failed: $keys key(s), fingerprint $fpr, expected B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8" >&2; \
      exit 1; \
    fi

FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS runtime
# OCI labels, on the runtime stage because that is the image that ships. `source` is what
# GitHub reads to link the container package to its repository: with it, the package is listed
# on the public repository's page and shows that repository's README, instead of being attached
# only to wherever the workflow that pushed it happens to run.
LABEL org.opencontainers.image.source="https://github.com/bgoleno/opportun" \
      org.opencontainers.image.description="An open source, AI-assisted manager for the full job search lifecycle." \
      org.opencontainers.image.licenses="Apache-2.0"
# The Postgres client tools' major version: pg_dump must be at least the server's and its
# archives restore cleanly only into the same major (DB_DIALECT=postgres backups, Task 12).
ARG PG_CLIENT_MAJOR=16
# curl is for HEALTHCHECK. postgresql-client (pg_dump, pg_restore) comes from the PostgreSQL
# project's apt repository (PGDG), pinned to PG_CLIENT_MAJOR: Debian's own repository carries
# one other major only. apt checks its packages against the PGDG key checked in the stage
# above. Fixed uid/gid so a bind-mounted ./data can be chowned to it.
# `apt-get upgrade` takes the security updates Debian has published for this release since the
# base image was made (https://github.com/bgoleno/opportun/issues/1081): a node:22-slim digest,
# even the newest, can still carry packages whose fixes are in bookworm-security, and the Image
# scan fails on those. It costs no reproducibility the build still has, since the apt packages
# installed here are already whatever is current on the day of the build. It runs in this RUN,
# not a layer of its own, so it shares this RUN's apt-get update and the removal of the lists
# below; before the PGDG source is added, so only Debian's own sources upgrade anything; never as
# a dist-upgrade, so the release stays the base's.
# apps/server/test/dockerfileBaseImage.test.ts holds the file to that.
COPY --from=pgdg-key /pgdg.asc /usr/share/keyrings/pgdg.asc
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && . /etc/os-release \
 && echo "deb [signed-by=/usr/share/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends "postgresql-client-${PG_CLIENT_MAJOR}" \
 && pg_dump --version | grep -q " ${PG_CLIENT_MAJOR}\." \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 opportun \
 && useradd --system --uid 10001 --gid opportun --no-create-home \
      --home-dir /nonexistent --shell /usr/sbin/nologin opportun \
 && mkdir -p /data /sqlite \
 && chown opportun:opportun /data /sqlite \
 && chmod 0700 /data /sqlite
# OPPORTUN_HOST: inside the container the server must listen on all interfaces so Caddy
# (on the compose network) can reach it; the host-side exposure is set by compose ports.
ENV NODE_ENV=production \
    DATA_DIR=/data \
    SQLITE_DIR=/sqlite \
    OPPORTUN_HOST=0.0.0.0 \
    PORT=8080 \
    WEB_DIR=/app/web/dist \
    ARTIFACTS_DIR=/app/artifacts
WORKDIR /app/server
# Application files stay root-owned: the app user can read them but not change them.
COPY --from=build /out/server /app/server
COPY --from=build /src/apps/web/dist /app/web/dist
# Unpacked extensions, one directory per browser target, zipped per request by the
# artifacts route with the server's own address added.
COPY --from=build /src/packages/extension/dist/chrome /app/artifacts/chrome
COPY --from=build /src/packages/extension/dist/firefox /app/artifacts/firefox
# The version and commit Settings shows (#480), passed by the Publish image workflow. Empty for a
# local build, which then reads as a development build. Declared last, so a new commit changes
# only this layer.
ARG OPPORTUN_VERSION=
ARG OPPORTUN_COMMIT=
ENV OPPORTUN_VERSION=${OPPORTUN_VERSION} \
    OPPORTUN_COMMIT=${OPPORTUN_COMMIT}
USER opportun
VOLUME ["/data", "/sqlite"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/healthz" > /dev/null || exit 1
# node is PID 1 (compose adds an init); src/index.ts handles SIGTERM and closes cleanly.
CMD ["node", "--import", "tsx", "src/index.ts"]
