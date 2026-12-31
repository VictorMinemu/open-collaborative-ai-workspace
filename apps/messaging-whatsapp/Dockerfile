# syntax=docker/dockerfile:1
# The release and its dependency graph are checked before the first install.
FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 PNPM_HOME=/pnpm PATH=/pnpm:$PATH npm_config_ignore_scripts=true
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY scripts/guard/licenses.mjs scripts/guard/license-policy.json scripts/guard/
COPY infra/messaging/package-review.mjs infra/messaging/release.json infra/messaging/
# ADR-0197: the one reviewed patch of the release; the review below checks its sha256.
COPY patches/@whiskeysockets__baileys@7.1.0.patch patches/
RUN node infra/messaging/package-review.mjs --check-lock
COPY packages/contracts packages/contracts
COPY packages/config packages/config
COPY apps/messaging-whatsapp apps/messaging-whatsapp
RUN corepack enable
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --filter "@ocw/messaging-whatsapp..."
# Keep the two published WebAssembly variants and the Linux native peer.
# The legacy deployment resolver can silently drop the ARM64 optional binaries.
RUN --network=none pnpm --filter @ocw/messaging-whatsapp build \
 && mkdir /release \
 && cp --parents package.json pnpm-lock.yaml pnpm-workspace.yaml patches/@whiskeysockets__baileys@7.1.0.patch \
      packages/contracts/package.json packages/config/package.json apps/messaging-whatsapp/package.json /release
WORKDIR /release
RUN --network=none --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --prod --offline --frozen-lockfile --ignore-scripts --filter "@ocw/messaging-whatsapp..." \
 && mkdir -p node_modules/@whiskeysockets \
 && ln -sr apps/messaging-whatsapp/node_modules/@whiskeysockets/baileys node_modules/@whiskeysockets/baileys \
 && ln -sr apps/messaging-whatsapp/node_modules/sharp node_modules/sharp

FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS runtime
WORKDIR /app
RUN groupadd --gid 10003 worker \
 && useradd --uid 10003 --gid 10003 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin worker \
 && find / -xdev -type f -perm /6000 -exec chmod a-s {} + \
 && chmod 0555 /app
ENV NODE_ENV=production
COPY --from=build /release/node_modules /app/node_modules
COPY --from=build --chmod=0444 /repo/apps/messaging-whatsapp/dist/worker.mjs /app/worker.mjs
USER 10003:10003
RUN --network=none node --input-type=module -e 'const sdk = await import("@whiskeysockets/baileys"); const { default: sharp } = await import("sharp"); if (typeof sdk.makeWASocket !== "function" || !sharp.versions.vips) process.exit(1)'
ENTRYPOINT ["node", "/app/worker.mjs"]
