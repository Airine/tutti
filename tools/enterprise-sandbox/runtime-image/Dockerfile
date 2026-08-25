FROM docker.io/library/golang@sha256:ef8c5c733079ac219c77edab604c425d748c740d8699530ea6aced9de79aea40 AS tuttid-build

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
    CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build \
      -trimpath -ldflags='-s -w -buildid=' -o /out/tuttid . && \
    CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build \
      -trimpath -ldflags='-s -w -buildid=' -o /out/tuttid-bootstrap \
      ./cmd/tuttid-bootstrap

FROM docker.io/library/docker@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659 AS docker-tools

FROM runtime-images AS runtime-images

FROM docker.io/library/golang@sha256:ef8c5c733079ac219c77edab604c425d748c740d8699530ea6aced9de79aea40 AS bundle

WORKDIR /bundle/root
COPY --from=tuttid-build /out/tuttid /bundle/root/opt/tutti/bin/tuttid
COPY --from=tuttid-build /out/tuttid-bootstrap /bundle/root/opt/tutti/bin/tuttid-bootstrap
COPY tools/docker-simulations/runnerd/package.json tools/docker-simulations/runnerd/preview-dispatch.mjs tools/docker-simulations/runnerd/server.mjs /bundle/root/opt/tutti/runnerd/
COPY tools/docker-simulations/llm-proxy/package.json tools/docker-simulations/llm-proxy/new-api-contract.mjs tools/docker-simulations/llm-proxy/new-api-forward.mjs tools/docker-simulations/llm-proxy/server.mjs /bundle/root/opt/tutti/llm-proxy/
COPY tools/enterprise-sandbox/new-api-token-exchange/contract.mjs /bundle/root/opt/enterprise-sandbox/new-api-token-exchange/contract.mjs
COPY tools/docker-simulations/preview-fixture/package.json tools/docker-simulations/preview-fixture/server.mjs /bundle/root/opt/tutti/preview-proxy/
COPY --from=docker-tools /usr/local/libexec/docker/cli-plugins/docker-compose /bundle/root/opt/tutti/docker/cli-plugins/docker-compose
COPY --from=runtime-images /runtime-images-arm64.tar /out/runtime-images-arm64.tar
COPY tools/enterprise-sandbox/runtime-image/artifact-server.go /src/artifact-server.go
ADD --checksum=sha256:fde5421e2652e51199bc678e1e6c4d80bbb4c55337ec0a82206568517e9792ef \
  https://nodejs.org/dist/v24.4.1/node-v24.4.1-linux-arm64.tar.gz /tmp/node.tar.gz
ADD --checksum=sha256:8d16d8b3b158c132a9fb9963d4b4345746f925e287e154c9ed880ac257baf292 \
  https://download.docker.com/linux/static/stable/aarch64/docker-29.6.2.tgz /tmp/docker.tgz
ADD --checksum=sha256:5f5f379166ac52e54941b3fe31e73b0796e20f2628e6a4e82b4863ed52e6751b \
  https://download.docker.com/linux/static/stable/aarch64/docker-rootless-extras-29.6.2.tgz /tmp/docker-rootless.tgz
RUN mkdir -p /bundle/root/opt/tutti/docker && \
    mkdir -p /bundle/root/opt/tutti/node && \
    tar -xzf /tmp/node.tar.gz --strip-components=1 \
      -C /bundle/root/opt/tutti/node && \
    tar -xzf /tmp/docker.tgz --strip-components=1 \
      -C /bundle/root/opt/tutti/docker && \
    tar -xzf /tmp/docker-rootless.tgz --strip-components=1 \
      -C /bundle/root/opt/tutti/docker && \
    find /bundle/root -type f -exec touch -h -d '@0' {} + && \
    mkdir -p /out && \
    tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner \
      -C /bundle/root -cf - . | gzip -n > /out/assignment-runtime-arm64.tar.gz && \
    cd /out && sha256sum assignment-runtime-arm64.tar.gz runtime-images-arm64.tar > SHA256SUMS && \
    CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build \
      -trimpath -ldflags='-s -w -buildid=' -o /out/artifact-server \
      /src/artifact-server.go

FROM bundle AS artifact-payload

RUN mkdir -p /payload && \
    chmod 0555 /payload && \
    install -m 0444 /out/assignment-runtime-arm64.tar.gz /payload/assignment-runtime-arm64.tar.gz && \
    install -m 0444 /out/runtime-images-arm64.tar /payload/runtime-images-arm64.tar && \
    install -m 0444 /out/SHA256SUMS /payload/SHA256SUMS

FROM scratch

COPY --from=bundle /out/artifact-server /artifact-server
COPY --from=artifact-payload /payload /srv
USER 65534:65534
EXPOSE 8088
ENTRYPOINT ["/artifact-server"]
