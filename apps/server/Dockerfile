# MongoCamp server (Nitro 3) — build from the root of the repository:
#   docker build -f apps/server/Dockerfile -t mongocamp-nitro-server .
# The env variables are the ones of the Scala image (CONNECTION_*, AUTH_*, SERVER_PORT, ...).

FROM node:26-slim AS build
WORKDIR /workspace
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter mongocamp-nitro-server... \
  && pnpm --filter mongocamp-nitro-server build \
  && mkdir /backups

# .output holds the whole server (bundled dependencies, no node_modules)
FROM gcr.io/distroless/nodejs24-debian12:nonroot
WORKDIR /opt/mongocamp
COPY --from=build /workspace/apps/server/.output ./
# 2.11.0: the readiness check of the image (no curl in distroless)
COPY apps/server/healthcheck.mjs ./
# a directory for BACKUP_DIRECTORY (unset by default: backups go into the bucket mc_backups), owned by the nonroot user; distroless
# has no shell to mkdir, so an empty directory of the build stage is copied. A named volume mounted here takes its ownership,
# a bind mount must be writable by uid 65532 (chown 65532 <dir>)
COPY --from=build --chown=65532:65532 /backups ./backups
ENV NODE_ENV=production \
  SERVER_INTERFACE=0.0.0.0 \
  SERVER_PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 CMD ["/nodejs/bin/node", "healthcheck.mjs"]
CMD ["server/index.mjs"]
