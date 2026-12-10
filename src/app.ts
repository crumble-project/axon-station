import { Effect } from "effect";
import { z } from "zod";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { authenticate } from "./auth";
import { WorkspaceSettings } from "./registry";
import type { StationRegistry } from "./registry";
import { workspaceSetup } from "./app/workspace-setup";
import { workspaceEnvironment } from "./app/workspace-environment";
import { externalLoginTransport } from "./app/login-transport";
import { createWorkspaceService } from "./workspaces/service";
import type { ClosableWorkspaces } from "./workspaces/workspace";
import { workspaceHttp } from "./workspaces/http";
import { egressRelay } from "./workspaces/egress-relay";
import { JobController, JobError, jobsHttp, workspaceGuest } from "./jobs";
import { createDesktopService } from "./desktop/service";
import { DesktopProtectionStore } from "./desktop/desktop-fill-repository";
import { createSessionService, FileSessionStore } from "./sessions/service";
import { boundedBody } from "./sessions/transport";
import type { StationConfig } from "./app/config";
import type { ServerWebSocket } from "bun";

type Owner = "cli" | "crumble";
type Peer = {
  receive(data: string | Uint8Array): void | Promise<void>;
  close(): void | Promise<void>;
};
export type SocketData = {
  workspace: string;
  kind: "session" | "desktop";
  passive?: boolean;
  peer?: Peer;
  ready?: Promise<void>;
};
const noop = () => {};
const WorkspaceId = z.string().regex(/^[A-Za-z0-9_-]{1,56}$/);
const Settings = WorkspaceSettings;
const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

export function workspaceIdentity(owner: Owner, id: string) {
  return `${owner}_${WorkspaceId.parse(id)}`;
}
function identity(id: string) {
  const match = /^(cli|crumble)_([A-Za-z0-9_-]{1,56})$/.exec(id);
  if (!match) {
    throw new Error("Invalid persisted workspace identity");
  }
  return {
    owner: z.enum(["cli", "crumble"]).parse(match[1]),
    id: WorkspaceId.parse(match[2]),
  };
}

export async function createApp(
  config: StationConfig,
  registry: StationRegistry,
  suppliedWorkspaces?: ClosableWorkspaces,
) {
  const callerTokens = {
    ...(config.tokens.cli && { cli: config.tokens.cli }),
    ...(config.tokens.crumble && { crumble: config.tokens.crumble }),
  };
  const settings = (id: string) => {
    const key = identity(id);
    return registry.settings(key.owner, key.id);
  };
  const provisioned: ClosableWorkspaces =
    suppliedWorkspaces ??
    createWorkspaceService({
      provider: config.provider,
      ...(config.image && { image: config.image }),
      ...(config.desktopImage && { desktopImage: config.desktopImage }),
      ...(config.region && { region: config.region }),
      dataDir: config.dataDir,
      namePrefix: config.namePrefix,
      size: () => ({ cpus: config.cpus, memoryMib: config.memoryMib }),
      wantsDesktop: (id) => settings(id).desktop === true,
      guest: async (id) => workspaceSetup(settings(id)),
      intercept: (id) => {
        if (!settings(id).egress) {
          return undefined;
        }
        if (!config.egress) {
          throw new Error("Egress unavailable");
        }
        const key = identity(id);
        if (key.owner !== "crumble") {
          throw new Error("Egress unavailable");
        }
        return egressRelay(config.egress, key.id);
      },
    }).workspaces;
  const workspaces = workspaceEnvironment(provisioned, settings);
  const protection = new DesktopProtectionStore(
    join(config.dataDir, "desktop.sqlite"),
    Buffer.from(config.desktopKey, "hex"),
  );
  const desktop = createDesktopService({ workspaces, store: protection });
  registry.db.exec(
    "CREATE TABLE IF NOT EXISTS station_desktop_cursors (workspace TEXT PRIMARY KEY, cursor INTEGER NOT NULL)",
  );
  function projectDesktopEvents(owner: Owner) {
    for (const external of registry.list(owner)) {
      const id = workspaceIdentity(owner, external);
      registry.db
        .transaction(() => {
          const cursor =
            registry.db
              .query<{ cursor: number }, [string]>(
                "SELECT cursor FROM station_desktop_cursors WHERE workspace=?",
              )
              .get(id)?.cursor ?? 0;
          const events = protection.events(id, cursor);
          for (const state of events) {
            registry.append(owner, {
              type: "desktop-control",
              workspaceId: external,
              state,
            });
          }
          const last = events.at(-1);
          if (last) {
            registry.db
              .query(
                "INSERT OR REPLACE INTO station_desktop_cursors VALUES (?,?)",
              )
              .run(id, last.changes);
          }
        })
        .immediate();
    }
  }
  const sessionStore = new FileSessionStore(join(config.dataDir, "sessions"));
  const sessions = createSessionService({
    workspaces,
    store: sessionStore,
    relayOrigin: config.relayOrigin,
    async resolveRoute(id) {
      const route = config.models[id];
      if (!route || route.owner !== "cli") {
        throw new Error("Unapproved model route");
      }
      return route;
    },
  });
  const shutdownSignal = new AbortController();
  const commands = new Map<string, Set<Promise<void>>>();
  const commandAborts = new Map<string, Set<AbortController>>();
  const files = workspaceHttp(workspaces, (id, task) => {
    const active = commands.get(id) ?? new Set<Promise<void>>();
    commands.set(id, active);
    active.add(task);
    void task.finally(() => {
      active.delete(task);
      if (!active.size) {
        commands.delete(id);
      }
    });
  });
  async function stopCommands(id: string) {
    for (const controller of commandAborts.get(id) ?? []) {
      controller.abort();
    }
    await Promise.allSettled(commands.get(id) ?? []);
    commandAborts.delete(id);
  }
  const jobs = new JobController({
    db: registry.db,
    dataDir: join(config.dataDir, "jobs"),
    ...(config.axonBin && { axonBin: config.axonBin }),
    ...(config.desktopRamDir && { desktopRamDir: config.desktopRamDir }),
    workspace: {
      keepAwake: (id) => workspaces.keepAwake(id),
      sync: (id) => Effect.runPromise(workspaces.sync(id)),
    },
    assertWorkspace(owner, id) {
      const key = identity(id);
      if (key.owner !== owner) {
        throw new JobError("Workspace not found", 404);
      }
      settings(id);
    },
    async approveEndpoints(owner, input) {
      if (
        input.login &&
        (owner !== "crumble" || input.kind !== "desktop" || !config.login)
      ) {
        throw new JobError("Login callback unavailable", 400);
      }
      const route = Object.values(config.models).find(
        (r) =>
          r.owner === owner &&
          r.endpoint === input.model.url &&
          r.models.includes(input.model.model),
      );
      if (!route) {
        throw new JobError("Unapproved model endpoint", 400);
      }
      const servers = input.mcp.map((server) => {
        const approved = config.mcp.find(
          (r) =>
            r.owner === owner && r.name === server.name && r.url === server.url,
        );
        if (
          !approved ||
          (input.kind === "desktop" && approved.purpose !== "skills-library")
        ) {
          throw new JobError("Unapproved MCP endpoint", 400);
        }
        return {
          name: approved.name,
          url: approved.url,
          token: approved.token,
        };
      });
      return {
        backend: {
          kind: "soma",
          soma: { endpoint: route.endpoint, token: route.bearer },
          models: route.models,
          defaultModel: input.model.model,
          defaultThinking: input.model.thinking ?? route.thinking,
        },
        mcp: {
          servers,
          trustedUrls: servers.map((server) => server.url),
          approvedForDesktop: input.kind === "desktop",
        },
      };
    },
    guest: workspaceGuest(workspaces),
    desktop: async (owner, id, job) => {
      if (!settings(id).desktop) {
        throw new JobError("Desktop not enabled", 409);
      }
      const record = await jobs.get(owner, job);
      if (!record.input.login) {
        return desktop.jobTools(id);
      }
      if (owner !== "crumble" || !config.login) {
        throw new JobError("Login callback unavailable", 400);
      }
      return desktop.jobTools(id, {
        ...config.login,
        job: job.slice(owner.length + 1),
        fetch: externalLoginTransport(identity(id).id),
      });
    },
    redact: (id, text) => desktop.redact(id, text),
    appendEvent(event, owner) {
      const workspace = registry.db
        .query<{ workspace: string }, [string, string]>(
          "SELECT workspace FROM station_jobs WHERE id=? AND owner=?",
        )
        .get(event.jobId, owner);
      if (!workspace || !event.jobId.startsWith(`${owner}_`)) {
        throw new Error("Invalid job event identity");
      }
      registry.append(z.enum(["cli", "crumble"]).parse(owner), {
        ...event,
        workspaceId: identity(workspace.workspace).id,
        jobId: event.jobId.slice(owner.length + 1),
      });
    },
    onError: () => {
      process.stderr.write("Station job failed\n");
    },
  });
  const jobRoutes = jobsHttp(jobs);
  let closing = false;
  const streams = new Set<() => void>();
  const busy = new Set<string>();
  const sockets = new Set<ServerWebSocket<SocketData>>();
  const inFlight = new Set<Promise<unknown>>();
  const workspaceRequests = new Map<string, Set<Promise<unknown>>>();
  function stopWorkspaceSockets(id: string) {
    for (const socket of sockets) {
      if (socket.data.workspace === id) {
        socket.close(1001, "Workspace stopping");
      }
    }
  }
  async function stopJobs(id: string) {
    const rows = registry.db
      .query<{ id: string; owner: string }, [string]>(
        "SELECT id,owner FROM station_jobs WHERE workspace=? AND status IN ('queued','running','question','interrupted')",
      )
      .all(id);
    for (const row of rows) {
      await jobs.stop(row.owner, row.id);
    }
    await jobs.idle();
  }
  async function jobRequest(owner: Owner, request: Request) {
    const url = new URL(request.url);
    const match = /^\/v1\/jobs\/([A-Za-z0-9_-]{1,120})(\/.*)?$/.exec(
      url.pathname,
    );
    if (!match) {
      return json({ error: "Not found" }, 404);
    }
    url.pathname = `/v1/jobs/${owner}_${match[1]}${match[2] ?? ""}`;
    let body: Uint8Array | undefined;
    if (request.method !== "GET" && request.method !== "HEAD") {
      body = await boundedBody(request, 1024 * 1024);
      if (request.method === "PUT" && !match[2]) {
        const input = z
          .object({ workspaceId: WorkspaceId })
          .passthrough()
          .parse(JSON.parse(new TextDecoder().decode(body)));
        const id = workspaceIdentity(owner, input.workspaceId);
        try {
          registry.settings(owner, input.workspaceId);
        } catch {
          return json({ error: "Workspace not found" }, 404);
        }
        if (busy.has(id)) {
          return json({ error: "Workspace stopping" }, 409);
        }
        body = Buffer.from(JSON.stringify({ ...input, workspaceId: id }));
      }
    }
    const response = await jobRoutes.fetch(
      owner,
      new Request(url, {
        method: request.method,
        headers: request.headers,
        signal: request.signal,
        ...(body && { body: Buffer.from(body) }),
      }),
    );
    if (!response) {
      return json({ error: "Not found" }, 404);
    }
    const value = z.json().parse(await response.json());
    type JsonValue = z.infer<ReturnType<typeof z.json>>;
    function publicValue(value: JsonValue): JsonValue {
      if (Array.isArray(value)) {
        return value.map(publicValue);
      }
      if (value !== null && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            key,
            typeof item === "string" &&
            (key === "jobId" ||
              key === "workspaceId" ||
              (key === "id" && "owner" in value && "workspaceId" in value)) &&
            item.startsWith(owner + "_")
              ? item.slice(owner.length + 1)
              : publicValue(item),
          ]),
        );
      }
      return value;
    }
    return json(publicValue(value), response.status);
  }
  function events(owner: Owner, request: Request) {
    const url = new URL(request.url);
    const cursor = z.coerce
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .parse(
        url.searchParams.get("after") ??
          request.headers.get("last-event-id") ??
          0,
      );
    let after = cursor;
    let timer: ReturnType<typeof setInterval> | undefined;
    let end = noop;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let ended = false;
        end = () => {
          if (ended) {
            return;
          }
          ended = true;
          clearInterval(timer);
          streams.delete(end);
          request.signal.removeEventListener("abort", end);
          try {
            controller.close();
          } catch {}
        };
        const pump = () => {
          if (ended || (controller.desiredSize ?? 0) <= 0) {
            return;
          }
          try {
            projectDesktopEvents(owner);
            const batch = registry.events(owner, after).slice(0, 100);
            let text = "";
            for (const entry of batch) {
              const frame = `id: ${entry.cursor}\ndata: ${JSON.stringify(entry.event)}\n\n`;
              if (Buffer.byteLength(frame) > 1024 * 1024) {
                throw new Error("Event exceeds stream bound");
              }
              if (
                Buffer.byteLength(text) + Buffer.byteLength(frame) >
                1024 * 1024
              ) {
                break;
              }
              text += frame;
              after = entry.cursor;
            }
            controller.enqueue(
              new TextEncoder().encode(text || ": keepalive\n\n"),
            );
          } catch {
            end();
          }
        };
        streams.add(end);
        request.signal.addEventListener("abort", end, { once: true });
        timer = setInterval(pump, 1000);
        if (request.signal.aborted) {
          end();
        } else {
          pump();
        }
      },
      cancel() {
        end();
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  }
  async function route(
    request: Request,
    server?: {
      upgrade(request: Request, options: { data: SocketData }): boolean;
    },
  ): Promise<Response | undefined> {
    if (closing) {
      return json({ error: "Station stopping" }, 503);
    }
    const url = new URL(request.url);
    if (url.pathname === "/healthz" && request.method === "GET") {
      return json({ status: "ok" });
    }
    const model =
      /^\/v1\/workspaces\/([A-Za-z0-9_-]{1,64})\/session\/model(\/.*)$/.exec(
        url.pathname,
      );
    if (model) {
      return sessions.model(model[1] ?? "", model[2] ?? "", request);
    }
    const owner = authenticate(request, callerTokens);
    if (!owner) {
      return json({ error: "Unauthorized" }, 401);
    }
    if (url.pathname === "/v1/events" && request.method === "GET") {
      return events(owner, request);
    }
    if (url.pathname.startsWith("/v1/jobs/")) {
      return jobRequest(owner, request);
    }
    const match = /^\/v1\/workspaces\/([A-Za-z0-9_-]{1,56})(?:\/(.*))?$/.exec(
      url.pathname,
    );
    if (!match) {
      return json({ error: "Not found" }, 404);
    }
    const external = WorkspaceId.parse(match[1]),
      action = match[2],
      id = workspaceIdentity(owner, external);
    if (busy.has(id)) {
      return json({ error: "Workspace stopping" }, 409);
    }
    if (!action && request.method === "PUT") {
      const input = Settings.parse(
        JSON.parse(
          new TextDecoder().decode(await boundedBody(request, 256 * 1024)),
        ),
      );
      if (input.setup && owner !== "crumble") {
        return json({ error: "Guest setup is Crumble-only" }, 400);
      }
      if (input.setup && (!input.egress || !config.egress)) {
        return json({ error: "Guest setup requires approved egress" }, 400);
      }
      if (input.egress && (owner !== "crumble" || !config.egress)) {
        return json({ error: "Egress unavailable" }, 400);
      }
      if (input.desktop && !workspaces.desktop) {
        return json({ error: "Desktop unavailable" }, 400);
      }
      let previous;
      try {
        previous = registry.settings(owner, external);
      } catch {}
      if (
        previous &&
        (Boolean(previous.egress) !== Boolean(input.egress) ||
          Boolean(previous.desktop) !== Boolean(input.desktop) ||
          !isDeepStrictEqual(previous.setup, input.setup)) &&
        workspaces.running(id)
      ) {
        return json(
          { error: "Restart workspace before changing machine settings" },
          409,
        );
      }
      registry.put(owner, external, input);
      return json({ id: external, settings: input });
    }
    try {
      registry.settings(owner, external);
    } catch {
      if (!action && request.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return json({ error: "Workspace not found" }, 404);
    }
    if (!action && request.method === "GET") {
      return json({
        id: external,
        settings: settings(id),
        running: workspaces.running(id),
        desktopRunning: workspaces.desktopRunning(id),
      });
    }
    if (
      (!action && request.method === "DELETE") ||
      (action === "restart" && request.method === "POST")
    ) {
      busy.add(id);
      try {
        stopWorkspaceSockets(id);
        await Promise.allSettled(workspaceRequests.get(id) ?? []);
        await stopCommands(id);
        await stopJobs(id);
        await sessions.disposeWorkspace(id);
        if (action) {
          await Effect.runPromise(workspaces.restart(id));
        } else {
          await Effect.runPromise(workspaces.remove(id));
        }
        if (!action) {
          await jobs.removeWorkspace(owner, id);
          registry.db
            .query(
              "DELETE FROM events WHERE owner=? AND json_extract(payload,'$.workspaceId')=? AND json_extract(payload,'$.jobId') IS NOT NULL",
            )
            .run(owner, external);
          projectDesktopEvents(owner);
          await desktop.onWorkspaceDeleted(id);
          registry.db
            .query("DELETE FROM station_desktop_cursors WHERE workspace=?")
            .run(id);
          await sessionStore.remove(id);
          registry.remove(owner, external);
        }
        return new Response(null, { status: 204 });
      } finally {
        busy.delete(id);
      }
    }
    if (action === "exec" && request.method === "POST") {
      const controller = new AbortController();
      const aborts = commandAborts.get(id) ?? new Set<AbortController>();
      commandAborts.set(id, aborts);
      aborts.add(controller);
      const response = await files.exec(
        id,
        new Request(request, {
          signal: AbortSignal.any([
            request.signal,
            shutdownSignal.signal,
            controller.signal,
          ]),
        }),
      );
      const pending = [...(commands.get(id) ?? [])];
      void Promise.allSettled(pending).then(() => {
        aborts.delete(controller);
        if (!aborts.size) {
          commandAborts.delete(id);
        }
      });
      return response;
    }
    if (action === "files" && request.method === "POST") {
      return files.files(id, request);
    }
    if (action?.startsWith("desktop/")) {
      if (!settings(id).desktop) {
        return json({ error: "Desktop not enabled" }, 409);
      }
      if (action === "desktop/control") {
        const response = await desktop.control(id, request);
        if (response.ok && request.method === "PUT") {
          projectDesktopEvents(owner);
        }
        return response;
      }
      if (action === "desktop/screenshot") {
        return desktop.screenshot(id, request);
      }
      if (action === "desktop/events") {
        return desktop.events(id, request);
      }
      if (action === "desktop/view" && request.method === "GET") {
        const passive = url.searchParams.get("passive") !== "false";
        if (passive && !workspaces.desktopRunning(id)) {
          return json({ error: "Desktop not running" }, 409);
        }
        return server?.upgrade(request, {
          data: {
            workspace: id,
            kind: "desktop",
            passive,
          },
        })
          ? undefined
          : json({ error: "WebSocket upgrade required" }, 426);
      }
    }
    if (action?.startsWith("session") && owner === "cli") {
      if (action === "session" && request.method === "PUT") {
        return sessions.upload(id, request);
      }
      if (action === "session/export" && request.method === "GET") {
        return sessions.export(id, request);
      }
      if (action === "session/rpc" && request.method === "GET") {
        return server?.upgrade(request, {
          data: { workspace: id, kind: "session" },
        })
          ? undefined
          : json({ error: "WebSocket upgrade required" }, 426);
      }
    }
    return json({ error: "Not found" }, 404);
  }
  const websocket = {
    open(socket: ServerWebSocket<SocketData>) {
      sockets.add(socket);
      socket.data.ready = (async () => {
        if (closing || busy.has(socket.data.workspace)) {
          throw new Error("Stopping");
        }
        if (socket.data.kind === "session") {
          const peer = sessions.attach(socket.data.workspace, {
            send: (text) => socket.send(text) > 0,
            close: (code, reason) => socket.close(code, reason),
            get bufferedAmount() {
              return socket.getBufferedAmount();
            },
          });
          socket.data.peer = {
            receive: (data) => peer.receive(data),
            close: () => peer.detach(),
          };
        } else {
          const peer = await desktop.view(socket.data.workspace, {
            passive: socket.data.passive ?? true,
            send: (data) => {
              if (
                socket.getBufferedAmount() > 1024 * 1024 ||
                socket.send(data) === 0
              ) {
                socket.close(1009, "Slow viewer");
              }
            },
            close: () => socket.close(1000, "Viewer closed"),
          });
          socket.data.peer = peer;
          if (!sockets.has(socket)) {
            await peer.close();
          }
        }
      })().catch(() => {
        socket.close(1008, "Workspace unavailable");
      });
    },
    async message(
      socket: ServerWebSocket<SocketData>,
      message: string | Buffer,
    ) {
      await socket.data.ready;
      try {
        if (socket.data.kind === "desktop" && typeof message === "string") {
          throw new Error("Binary required");
        }
        await socket.data.peer?.receive(message);
      } catch {
        socket.close(1008, "Invalid frame");
      }
    },
    close(socket: ServerWebSocket<SocketData>) {
      sockets.delete(socket);
      void socket.data.ready
        ?.then(() => socket.data.peer?.close())
        .catch(() => {});
    },
    maxPayloadLength: 1024 * 1024,
    backpressureLimit: 1024 * 1024,
    closeOnBackpressureLimit: true,
  };
  try {
    const recovery = await sessions.restore();
    for (const result of recovery) {
      if (result.error) {
        process.stderr.write(
          "Station session recovery requires intervention\n",
        );
      }
    }
    await jobs.recover();
  } catch (error) {
    await sessions.dispose();
    await desktop.close();
    protection.close();
    await Effect.runPromise(workspaces.close());
    throw error;
  }
  let shutdown: Promise<void> | undefined;
  return {
    websocket,
    fetch(
      request: Request,
      server?: {
        upgrade(request: Request, options: { data: SocketData }): boolean;
      },
    ) {
      const upgradeRequest = request;
      request = new Request(request, {
        signal: AbortSignal.any([request.signal, shutdownSignal.signal]),
      });
      const upgradeServer = server && {
        upgrade: (_request: Request, options: { data: SocketData }) =>
          server.upgrade(upgradeRequest, options),
      };
      const task = route(request, upgradeServer).catch((error: unknown) => {
        if (
          error instanceof Error &&
          ["ZodError", "SyntaxError"].includes(error.name)
        ) {
          return json({ error: "Invalid request" }, 400);
        }
        if (error instanceof Error && error.name === "BodyLimitError") {
          return json({ error: "Request too large" }, 413);
        }
        process.stderr.write("Station request failed\n");
        return json({ error: "Workspace operation unavailable" }, 503);
      });
      inFlight.add(task);
      const workspace =
        /^\/v1\/workspaces\/([A-Za-z0-9_-]{1,56})(?:\/(.*))?$/.exec(
          new URL(request.url).pathname,
        );
      const owner = authenticate(request, callerTokens);
      const external = workspace?.[1];
      const destructive =
        request.method === "DELETE" || workspace?.[2] === "restart";
      if (owner && external && !destructive) {
        const id = workspaceIdentity(owner, external);
        const active = workspaceRequests.get(id) ?? new Set<Promise<unknown>>();
        workspaceRequests.set(id, active);
        active.add(task);
        void task.finally(() => {
          active.delete(task);
          if (!active.size) {
            workspaceRequests.delete(id);
          }
        });
      }
      void task.finally(() => inFlight.delete(task));
      return task;
    },
    close() {
      if (shutdown) {
        return shutdown;
      }
      closing = true;
      shutdownSignal.abort();
      for (const end of streams) {
        end();
      }
      for (const socket of sockets) {
        socket.close(1001, "Station stopping");
      }
      shutdown = (async () => {
        await Promise.allSettled(inFlight);
        await Promise.all([...commands.keys()].map(stopCommands));
        await jobs.close();
        await sessions.dispose();
        await desktop.close();
        await Effect.runPromise(workspaces.close());
        protection.close();
      })();
      return shutdown;
    },
  };
}
