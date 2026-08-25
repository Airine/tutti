FROM node:24-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd
WORKDIR /app
COPY package.json server.mjs control-plane-client.mjs legacy-websocket-proxy.mjs preview-proxy.mjs tuttid-http-proxy.mjs user-auth.mjs v1-control-plane.mjs v1-lifecycle.mjs v1-ticket.mjs v1-fixtures.mjs ./
EXPOSE 8080
CMD ["node", "server.mjs"]
