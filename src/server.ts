import { Database } from "bun:sqlite";
import { mkdir, chmod } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createApp } from "./app";
import type { SocketData } from "./app";
import { configuration } from "./app/config";
import { StationRegistry } from "./registry";

export async function startStation(
  env: Record<string, string | undefined> = process.env,
) {
  const config = configuration(env);
  config.dataDir = resolve(config.dataDir);
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await chmod(config.dataDir, 0o700);
  const db = new Database(join(config.dataDir, "station.sqlite"), {
    create: true,
  });
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
  );
  const registry = new StationRegistry(db);
  let app: Awaited<ReturnType<typeof createApp>>;
  try {
    app = await createApp(config, registry);
  } catch (error) {
    db.close();
    throw error;
  }
  let server: Bun.Server<SocketData>;
  try {
    server = Bun.serve<SocketData>({
      hostname: config.host,
      port: config.port,
      maxRequestBodySize: 64 * 1024 * 1024,
      idleTimeout: 0,
      fetch: (request, server) => app.fetch(request, server),
      websocket: app.websocket,
      error: () =>
        Response.json({ error: "Station unavailable" }, { status: 500 }),
    });
  } catch (error) {
    await app.close();
    db.close();
    throw error;
  }
  let stopping: Promise<void> | undefined;
  const close = () =>
    (stopping ??= (async () => {
      const stopped = server.stop(false);
      await app.close();
      await stopped;
      db.close();
    })());
  return { server, close };
}

if (import.meta.main) {
  try {
    const station = await startStation();
    process.stdout.write(`Station listening on ${station.server.url.origin}\n`);
    const stop = () => {
      void station.close().then(
        () => process.exit(0),
        () => {
          process.stderr.write(
            "Station shutdown failed; persistent state retained\n",
          );
          process.exit(1);
        },
      );
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch {
    process.stderr.write(
      "Station startup failed; check operator configuration and persisted state\n",
    );
    process.exitCode = 1;
  }
}
