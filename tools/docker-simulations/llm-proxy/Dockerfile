FROM node:24-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd

WORKDIR /app
COPY tools/docker-simulations/llm-proxy/package.json \
  tools/docker-simulations/llm-proxy/new-api-contract.mjs \
  tools/docker-simulations/llm-proxy/new-api-forward.mjs \
  tools/docker-simulations/llm-proxy/server.mjs ./
COPY tools/enterprise-sandbox/new-api-token-exchange/contract.mjs \
  /enterprise-sandbox/new-api-token-exchange/contract.mjs

USER node
EXPOSE 8085
CMD ["node", "server.mjs"]
