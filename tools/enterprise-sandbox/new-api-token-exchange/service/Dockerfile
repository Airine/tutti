FROM golang:1.24-alpine AS build

WORKDIR /source
COPY go.mod ./
COPY . ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/new-api-token-exchange .

FROM alpine:3.20

RUN apk add --no-cache postgresql16-client && \
    addgroup -S -g 65532 exchange && \
    adduser -S -D -H -u 65532 -G exchange exchange
COPY --from=build /out/new-api-token-exchange /usr/local/bin/new-api-token-exchange
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/new-api-token-exchange"]
