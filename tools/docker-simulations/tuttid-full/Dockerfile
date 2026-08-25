FROM golang:1.24.5-bookworm AS build

WORKDIR /src
ARG GOPROXY=https://goproxy.cn,direct
ENV GOPROXY=${GOPROXY}
COPY go.work go.work.sum ./
COPY apps/cli ./apps/cli
COPY packages/agent/daemon ./packages/agent/daemon
COPY packages/agent/store-sqlite ./packages/agent/store-sqlite
COPY packages/appcli/core ./packages/appcli/core
COPY packages/auth/bridge-go ./packages/auth/bridge-go
COPY packages/events/stream-go ./packages/events/stream-go
COPY packages/execution/backend ./packages/execution/backend
COPY packages/workbench/service ./packages/workbench/service
COPY packages/workspace/files ./packages/workspace/files
COPY packages/workspace/issues ./packages/workspace/issues
COPY services/tuttid ./services/tuttid

RUN cd /src/services/tuttid && \
    CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/tuttid . && \
    CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/tuttid-bootstrap ./cmd/tuttid-bootstrap

FROM docker:29-dind@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659 AS docker-cli

FROM node:22.17.0-bookworm-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      bash ca-certificates curl git openssh-client procps && \
    apt-get clean && \
    find /var/lib/apt/lists -mindepth 1 -delete

COPY --from=build /out/tuttid /usr/local/bin/tuttid
COPY --from=build /out/tuttid-bootstrap /usr/local/bin/tuttid-bootstrap
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose

RUN mkdir -p /state /workspace && chown 1000:1000 /state /workspace

USER 1000:1000
WORKDIR /workspace
EXPOSE 4545

CMD ["tuttid"]
