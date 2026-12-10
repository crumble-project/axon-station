# syntax=docker/dockerfile:1.8.1
FROM golang:1.27.0-bookworm AS axon-build
ARG AXON_REV=bb4dde9ad66d8be9dc6f8e26252fd1827d3f00d5
ADD https://github.com/cheetahbyte/axon.git#${AXON_REV} /src/axon
WORKDIR /src/axon
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=${AXON_REV}" -o /out/axon ./cmd/axon

FROM debian:trixie-slim AS base
COPY --from=ghcr.io/astral-sh/uv:0.13.1 /uv /uvx /usr/local/bin/
COPY --from=oven/bun:1.4.4-debian /usr/local/bin/bun /usr/local/bin/
RUN ln -s bun /usr/local/bin/bunx
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash build-essential ca-certificates curl file git jq make openssh-client procps python3 python3-venv ripgrep \
    unzip xz-utils \
  && rm -rf /var/lib/apt/lists/*
ARG TARGETARCH
ARG GH_VERSION=2.103.3
ARG GH_SHA256_AMD64=4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d
ARG GH_SHA256_ARM64=ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63
RUN set -eu; \
  case "$TARGETARCH" in arm64) sum=$GH_SHA256_ARM64 ;; amd64) sum=$GH_SHA256_AMD64 ;; *) echo "unsupported $TARGETARCH"; exit 1 ;; esac; \
  dir="gh_${GH_VERSION}_linux_${TARGETARCH}"; \
  curl -fsSLo "/tmp/$dir.tar.gz" "https://github.com/cli/cli/releases/download/v${GH_VERSION}/$dir.tar.gz"; \
  echo "$sum  /tmp/$dir.tar.gz" | sha256sum -c -; \
  tar -xzf "/tmp/$dir.tar.gz" -C /tmp; \
  install -m 755 "/tmp/$dir/bin/gh" /usr/local/bin/gh; \
  rm -rf "/tmp/$dir" "/tmp/$dir.tar.gz"
ENV GH_NO_UPDATE_NOTIFIER=1 GH_PROMPT_DISABLED=1
ARG NODE_VERSION=26.13.0
ARG NODE_SHA256_AMD64=d28a96af6c38596f6d9d97c0ee531c13d238d757742387d1928de822d959e997
ARG NODE_SHA256_ARM64=406fe3fbde1c054adff8b297c16fdb5af6659db327c1ac8acd46b56ef1af9a92
RUN set -eu; \
  case "$TARGETARCH" in arm64) arch=arm64; sum=$NODE_SHA256_ARM64 ;; amd64) arch=x64; sum=$NODE_SHA256_AMD64 ;; *) echo "unsupported $TARGETARCH"; exit 1 ;; esac; \
  file="node-v${NODE_VERSION}-linux-${arch}.tar.xz"; \
  curl -fsSLo "/tmp/$file" "https://nodejs.org/dist/v${NODE_VERSION}/$file"; \
  echo "$sum  /tmp/$file" | sha256sum -c -; \
  tar -xJf "/tmp/$file" -C /usr/local --strip-components=1 --no-same-owner; \
  rm "/tmp/$file" /usr/local/CHANGELOG.md /usr/local/README.md; \
  node --version
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
COPY git-template /opt/crumble/git-template
COPY --from=axon-build /out/axon /usr/local/bin/axon
WORKDIR /workspace

FROM base AS desktop
ARG TARGETARCH
ARG CUA_DRIVER_VERSION=0.38.0
ARG CUA_DRIVER_SHA256_ARM64=80c9ae66bc7322052dd426c6133c96086b33894bf06c972bca8215384400b33d
ARG CUA_DRIVER_SHA256_X86_64=31ab9709dd91ce73677e49b9f3e75c6f0d3e4d9625c286c9e58262bfbea698dd
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    tigervnc-standalone-server xfwm4 xfce4-panel xfdesktop4 thunar xfce4-terminal mousepad ristretto librsvg2-common wmctrl xclip \
    chromium xdotool imagemagick fonts-dejavu-core fonts-noto-color-emoji \
    socat dbus-x11 at-spi2-core x11-utils zenity libnss3-tools \
  && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
  case "$TARGETARCH" in arm64) arch=arm64; sum=$CUA_DRIVER_SHA256_ARM64 ;; amd64) arch=x86_64; sum=$CUA_DRIVER_SHA256_X86_64 ;; *) echo "unsupported $TARGETARCH"; exit 1 ;; esac; \
  file="cua-driver-rs-${CUA_DRIVER_VERSION}-linux-${arch}-binary.tar.gz"; \
  curl -fsSLo "/tmp/$file" "https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/$file"; \
  echo "$sum  /tmp/$file" | sha256sum -c -; \
  tar -xzf "/tmp/$file" -C /usr/local/bin cua-driver; \
  rm "/tmp/$file"; \
  CUA_DRIVER_RS_TELEMETRY_ENABLED=0 cua-driver telemetry disable
ENV CUA_DRIVER_RS_TELEMETRY_ENABLED=0 DO_NOT_TRACK=1
COPY desktop/ /opt/crumble/
RUN chmod 755 /opt/crumble/*.sh

FROM desktop AS workspace
