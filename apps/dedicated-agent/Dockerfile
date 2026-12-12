FROM golang:1.22-alpine AS builder
WORKDIR /src

ARG TARGETOS=linux
ARG TARGETARCH=amd64

COPY go.mod ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w" -o /out/xmcl-dedicated-agent .

FROM eclipse-temurin:21-jdk-noble AS jre-builder

# Build a minimal JRE tailored for Minecraft servers (Fabric/Forge/NeoForge/Paper/Quilt + Log4j2 java.beans + sqlite-jdbc + HTTP/TLS + JMX).
# Note: Log4j2 (used by MC/Fabric/Forge) references java.beans.PropertyChangeEvent from java.desktop.
RUN jlink \
    --add-modules java.base,java.compiler,java.desktop,java.instrument,java.logging,java.management,java.naming,java.net.http,java.prefs,java.rmi,java.scripting,java.security.jgss,java.security.sasl,java.sql,java.xml,jdk.crypto.ec,jdk.management,jdk.naming.dns,jdk.unsupported,jdk.zipfs \
    --strip-debug \
    --no-man-pages \
    --no-header-files \
    --compress=zip-6 \
    --output /opt/jre

FROM ubuntu:24.04

ENV JAVA_HOME=/opt/jre \
    PATH="/opt/jre/bin:${PATH}"

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tzdata zlib1g \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 xmcl-mc \
    && useradd --uid 10001 --gid 10001 --home-dir /var/lib/xmcl-dedicated --create-home --shell /usr/sbin/nologin xmcl-mc \
    && chown -R xmcl-mc:xmcl-mc /var/lib/xmcl-dedicated

COPY --from=jre-builder /opt/jre /opt/jre
COPY --from=builder /out/xmcl-dedicated-agent /usr/local/bin/xmcl-dedicated-agent

USER xmcl-mc
WORKDIR /var/lib/xmcl-dedicated
EXPOSE 25565

ENTRYPOINT ["/usr/local/bin/xmcl-dedicated-agent"]
