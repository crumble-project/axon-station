FROM ghcr.io/railwayapp/cli:5.77.2 AS railway
FROM oven/bun:1.4.4-alpine
RUN apk add --no-cache git ca-certificates
COPY --from=railway /usr/bin/railway /usr/local/bin/railway
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY src ./src
CMD ["bun", "src/server.ts"]
