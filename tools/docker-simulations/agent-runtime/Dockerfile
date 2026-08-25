FROM node:24-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates git && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /opt/tutti-agent-runtime
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts=false && \
    ln -s /opt/tutti-agent-runtime/node_modules/.bin/codex /usr/local/bin/codex && \
    ln -s /opt/tutti-agent-runtime/node_modules/.bin/pi /usr/local/bin/pi && \
    printf '#!/bin/sh\nexec node /opt/tutti-agent-runtime/node_modules/@zed-industries/claude-agent-acp/dist/index.js "$@"\n' > /usr/local/bin/claude-agent-acp && chmod 755 /usr/local/bin/claude-agent-acp && \
    printf '#!/bin/sh\nexec node /opt/tutti-agent-runtime/node_modules/pi-acp/dist/index.js "$@"\n' > /usr/local/bin/pi-acp && chmod 755 /usr/local/bin/pi-acp && \
    codex --version && \
    pi --version

COPY assignment-models.mjs generate-codex-model-catalog.mjs generate-pi-model-config.mjs ./
RUN codex debug models > /tmp/codex-bundled-models.json && \
    node generate-codex-model-catalog.mjs \
      /tmp/codex-bundled-models.json \
      /opt/tutti-agent-runtime/codex-model-catalog.json && \
    rm /tmp/codex-bundled-models.json

COPY --chmod=755 entrypoint.sh /usr/local/bin/tutti-harness
RUN mkdir -p /workspace && chown 1000:1000 /workspace
USER 1000:1000
WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/tutti-harness"]
