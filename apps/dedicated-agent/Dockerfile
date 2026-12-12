FROM golang:1.22-alpine AS builder
WORKDIR /src

ARG TARGETOS=linux
ARG TARGETARCH=amd64

COPY go.mod ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w" -o /out/xmcl-dedicated-agent .

FROM eclipse-temurin:21-jre-jammy

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 xmcl-mc \
    && useradd --uid 10001 --gid 10001 --home-dir /var/lib/xmcl-dedicated --create-home --shell /usr/sbin/nologin xmcl-mc \
    && chown -R xmcl-mc:xmcl-mc /var/lib/xmcl-dedicated

COPY --from=builder /out/xmcl-dedicated-agent /usr/local/bin/xmcl-dedicated-agent

USER xmcl-mc
WORKDIR /var/lib/xmcl-dedicated
EXPOSE 25565

ENTRYPOINT ["/usr/local/bin/xmcl-dedicated-agent"]
