# Deterministic fake LLM for e2e/CI. No dependencies. Never part of the default profile.
# Build from the repo root: docker build -f infra/fake-model/Dockerfile -t ocw-fake-model:local .
FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205
WORKDIR /app
COPY --chown=root:root infra/fake-model/server.mjs ./server.mjs
COPY --chown=root:root infra/fake-model/fake-memory-growth.mjs ./fake-memory-growth.mjs
COPY --chown=root:root infra/fake-model/fake-background.mjs ./fake-background.mjs
COPY --chown=root:root infra/fake-model/fake-mcp.mjs ./fake-mcp.mjs
COPY --chown=root:root infra/fake-model/fake-meetings.mjs ./fake-meetings.mjs
COPY --chown=root:root infra/fake-model/fake-clawhub.mjs ./fake-clawhub.mjs
COPY --chown=root:root infra/fake-model/fake-responses.mjs ./fake-responses.mjs
COPY --chown=root:root infra/fake-model/fake-web.mjs ./fake-web.mjs
COPY --chown=root:root infra/fake-model/fixtures/web ./fixtures/web
COPY --chown=root:root infra/fake-model/attribution.mjs ./attribution.mjs
COPY --chown=root:root infra/fake-model/fake-siwc.mjs ./fake-siwc.mjs
COPY --chown=root:root infra/fake-model/fake-mcp-oauth.mjs ./fake-mcp-oauth.mjs
COPY --chown=root:root infra/fake-model/fake-erp-mcp.mjs ./fake-erp-mcp.mjs
COPY --chown=root:root infra/fake-model/fake-models.mjs ./fake-models.mjs
COPY --chown=root:root infra/fake-model/fake-transcription.mjs ./fake-transcription.mjs
COPY --chown=root:root infra/fake-model/fixtures/clawhub ./fixtures/clawhub
USER node
ENV PORT=18999
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=10 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||18999)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.mjs"]
