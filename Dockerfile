# syntax=docker/dockerfile:1.8.1
FROM golang:1.27.0-bookworm AS axon-build
ARG AXON_REV=bb4dde9ad66d8be9dc6f8e26252fd1827d3f00d5
ADD https://github.com/cheetahbyte/axon.git#${AXON_REV} /src/axon
WORKDIR /src/axon
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=${AXON_REV}" -o /out/axon ./cmd/axon

FROM oven/bun:1.4.4-debian AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4-debian AS station
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git openssh-client python3 ripgrep \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=axon-build /out/axon /usr/local/bin/axon
COPY package.json bun.lock LICENSE THIRD_PARTY_NOTICES.md ./
COPY src ./src
COPY workspace-image ./workspace-image
RUN mkdir -p /data && chown bun:bun /data
ENV PORT=7339 STATION_HOST=127.0.0.1 STATION_DATA=/data
ENV STATION_AXON_BIN=/usr/local/bin/axon STATION_AXON_GUEST_BIN=/usr/local/bin/axon
USER bun
EXPOSE 7339
CMD ["bun", "src/server.ts"]
