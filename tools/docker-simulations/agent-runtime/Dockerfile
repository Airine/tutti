FROM node:22.17.0-bookworm-slim@sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates git && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /opt/tutti-agent-runtime
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts=false && \
    ln -s /opt/tutti-agent-runtime/node_modules/.bin/codex /usr/local/bin/codex && \
    codex --version

COPY --chmod=755 entrypoint.sh /usr/local/bin/tutti-codex
RUN mkdir -p /workspace && chown 1000:1000 /workspace
USER 1000:1000
WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/tutti-codex"]
