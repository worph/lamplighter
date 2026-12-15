# Lamplighter.
#
# Debian slim, not Alpine: better-sqlite3 ships glibc prebuilds for amd64 and arm64, so the image
# needs no node-gyp toolchain. `git` is not optional — Lamplighter keeps a bare clone of every
# repo it monitors and does every fetch, commit and push itself (the model never touches a remote).
# Base image pinned to an exact tag plus its multi-arch index digest so every build of a commit starts
# from the same Node and Debian; bump both stages together, on purpose.
FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY server/ server/
COPY web/ web/
RUN npm run build --workspace web && npm run build --workspace server
# npm hoists what it can to the root node_modules, but a workspace dependency whose version clashes
# with one at the root stays in server/node_modules (since 0.14.0, @fastify/static 10). Both are copied;
# the directory is created so the copy works when nothing is nested.
RUN npm prune --omit=dev && mkdir -p server/node_modules

FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS runtime
ENV NODE_ENV=production \
    LAMPLIGHTER_DATA_DIR=/DATA \
    LAMPLIGHTER_PORT=8080 \
    LAMPLIGHTER_HOST=0.0.0.0
# Packages pinned to the versions bookworm (incl. bookworm-security) ships, so two builds of a commit get
# the same git, ssh and curl. When Debian supersedes one, the build fails at apt-get: bump it on purpose.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git=1:2.39.5-0+deb12u3 \
      ca-certificates=20250419~deb12u2 \
      openssh-client=1:9.2p1-2+deb12u10 \
      curl=7.88.1-10+deb12u15 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/node_modules        ./node_modules
COPY --from=build /app/server/node_modules ./server/node_modules
COPY --from=build /app/package.json        ./package.json
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/server/dist         ./server/dist
COPY --from=build /app/server/public       ./server/public
# The thirteen checks and the default policy. Checks are copied onto the volume on first boot; at each
# boot an unedited check is upgraded to this release's seed, an edited one is kept. The default
# policy only seeds the default group, once.
COPY seed/ ./seed/
# Fixture seeding for the local end-to-end test (deploy/dev). Harmless in production.
COPY deploy/dev/seed-fixtures.sh /usr/local/bin/seed-fixtures
RUN mkdir -p /DATA && chown -R node:node /DATA /app
USER node
VOLUME ["/DATA"]
EXPOSE 8080
# Liveness only: an unreachable inference backend or forge is a legitimate, reported state.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.LAMPLIGHTER_PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/dist/index.js"]
