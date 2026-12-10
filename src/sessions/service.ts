import { posix } from "node:path";
import type { RpcFrame } from "./protocol";
import { Effect } from "effect";
import type { Workspaces } from "../workspaces/workspace";
import { RemoteSessions, SessionError } from "./index";
import type { SessionRecord, SessionStore } from "./index";
import type { SessionBundle } from "./bundle";
import { FileSessionStore } from "./store";
import { WorkspaceSessionGuest } from "./guest";
import { SessionModelRelay } from "./relay";
import type { SessionModelUpstream } from "./relay";
import { sessionHttp, sessionSocket } from "./http";
import type { SessionSocket } from "./http";

export interface SessionServiceOptions {
  workspaces: Pick<
    Workspaces,
    "openStream" | "keepAwake" | "sync" | "fenceSessionWriters"
  >;
  store: SessionStore & { list(): Promise<Array<SessionRecord>> };
  relayOrigin: string;
  resolveRoute(routeId: string): Promise<SessionModelUpstream>;
  persistentRoot?: string;
  cgroup?: string;
  maxTransferBytes?: number;
  commandTimeoutMs?: number;
  rpcTimeoutMs?: number;
}
export interface RestoreResult {
  workspace: string;
  record?: SessionRecord;
  error?: string;
}

export function createSessionService(options: SessionServiceOptions) {
  const root = options.persistentRoot ?? "/workspace";
  if (!root.startsWith("/") || root === "/" || posix.normalize(root) !== root) {
    throw new Error("Expected a canonical persistent root");
  }
  const maxBytes = options.maxTransferBytes ?? 64 * 1024 * 1024;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1024 ||
    maxBytes > 720 * 1024 * 1024
  ) {
    throw new Error("Invalid transfer bound");
  }
  const relay = new SessionModelRelay(options.relayOrigin, (id) =>
    options.resolveRoute(id),
  );
  const guest = new WorkspaceSessionGuest(
    options.workspaces,
    options.cgroup,
    options.commandTimeoutMs,
    maxBytes,
  );
  const sessions = new RemoteSessions(
    guest,
    options.store,
    (id, workspace) => relay.route(id, workspace),
    options.rpcTimeoutMs,
    `${root}/.station-session`,
    root,
  );
  const holds = new Map<string, () => void>();
  const operations = new Map<string, Promise<unknown>>();
  const active = new Set<Promise<unknown>>();
  const shutdown = new AbortController();
  let disposing: Promise<void> | undefined,
    closed = false,
    restoring: Promise<Array<RestoreResult>> | undefined;
  function hold(workspace: string) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspace)) {
      throw new SessionError("invalid_request", "Invalid workspace ID");
    }
    if (!holds.has(workspace)) {
      holds.set(workspace, options.workspaces.keepAwake(workspace));
    }
  }
  function check() {
    if (closed) {
      throw new SessionError("unavailable", "Session service is disposing");
    }
  }
  async function track<T>(run: () => Promise<T>): Promise<T> {
    check();
    const task = Promise.resolve().then(run);
    active.add(task);
    void task.then(
      () => active.delete(task),
      () => active.delete(task),
    );
    return task;
  }
  function workspaceTask<T>(
    workspace: string,
    run: () => Promise<T>,
  ): Promise<T> {
    return track(async () => {
      const previous = operations.get(workspace) ?? Promise.resolve();
      const task = previous.catch(() => {}).then(run);
      operations.set(workspace, task);
      try {
        return await task;
      } finally {
        if (operations.get(workspace) === task) {
          operations.delete(workspace);
        }
      }
    });
  }
  const handlers = {
    start(
      workspace: string,
      requestId: string,
      bundle: SessionBundle,
      routeId: string,
    ) {
      return workspaceTask(workspace, async () => {
        hold(workspace);
        try {
          const record = await sessions.start(
            workspace,
            requestId,
            bundle,
            routeId,
          );
          await Effect.runPromise(options.workspaces.sync(workspace));
          return record;
        } catch (error) {
          const record = await options.store.get(workspace);
          if (!record || record.phase !== "ready") {
            relay.revoke(workspace);
          }
          if (!record) {
            holds.get(workspace)?.();
            holds.delete(workspace);
          }
          throw error;
        }
      });
    },
    export(workspace: string, signal?: AbortSignal) {
      return workspaceTask(workspace, async () => {
        const bundle = await sessions.export(
          workspace,
          signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal,
        );
        await Effect.runPromise(options.workspaces.sync(workspace));
        return bundle;
      });
    },
    attach(
      workspace: string,
      send: (frame: RpcFrame) => boolean,
      close: () => void,
    ) {
      check();
      return sessions.attach(workspace, send, close);
    },
  };
  const http = sessionHttp(handlers, maxBytes);
  async function fence(workspace: string) {
    relay.revoke(workspace);
    await sessions.disposeWorkspace(workspace);
    await Effect.runPromise(options.workspaces.sync(workspace));
    holds.get(workspace)?.();
    holds.delete(workspace);
  }
  async function recoverRecord(workspace: string) {
    const record = await options.store.get(workspace);
    if (!record) {
      throw new SessionError("not_found", "No remote session");
    }
    hold(workspace);
    try {
      if (
        record.storage !== `${root}/.station-session` ||
        record.backing !==
          (record.repo.startsWith(root + "/")
            ? undefined
            : `${root}/.station-checkout`) ||
        posix.normalize(record.repo) !== record.repo ||
        !record.repo.startsWith("/") ||
        posix.normalize(record.cwd) !== record.cwd ||
        (record.cwd !== record.repo &&
          !record.cwd.startsWith(record.repo + "/"))
      ) {
        throw new Error(
          "Persisted session is outside the configured persistent root",
        );
      }
      return await sessions.recover(workspace);
    } catch (error) {
      relay.revoke(workspace);
      throw error;
    }
  }
  function recover(workspace: string) {
    return workspaceTask(workspace, () => recoverRecord(workspace));
  }
  return {
    recover,
    disposeWorkspace: (workspace: string) =>
      workspaceTask(workspace, () => fence(workspace)),
    ...http,
    start: (
      workspace: string,
      requestId: string,
      bundle: SessionBundle,
      routeId: string,
    ) => handlers.start(workspace, requestId, bundle, routeId),
    attach: (workspace: string, socket: SessionSocket) =>
      sessionSocket(handlers, workspace, socket),
    model: (workspace: string, path: string, request: Request) => {
      if (closed) {
        return Promise.resolve(
          Response.json({ error: "Unavailable" }, { status: 503 }),
        );
      }
      return relay.handle(workspace, path, request);
    },
    restore(): Promise<Array<RestoreResult>> {
      check();
      return (restoring ??= track(async () => {
        const records = await options.store.list();
        return Promise.all(
          records.map(async (record) => {
            try {
              return {
                workspace: record.workspace,
                record: await recoverRecord(record.workspace),
              };
            } catch (error) {
              relay.revoke(record.workspace);
              return {
                workspace: record.workspace,
                error:
                  error instanceof SessionError
                    ? error.code
                    : "recovery_failed",
              };
            }
          }),
        );
      }));
    },
    dispose(): Promise<void> {
      if (disposing) {
        return disposing;
      }
      closed = true;
      shutdown.abort();
      return (disposing = (async () => {
        await Promise.allSettled(active);
        relay.dispose();
        const failures: Array<unknown> = [];
        await Promise.all(
          [...holds.keys()].map(async (workspace) => {
            try {
              await fence(workspace);
            } catch (error) {
              failures.push(error);
            }
          }),
        );
        if (failures.length) {
          throw new AggregateError(
            failures,
            "Session disposal failed; failed workspace holds retained",
          );
        }
      })().catch((error: unknown) => {
        disposing = undefined;
        throw error;
      }));
    },
  };
}

export { FileSessionStore };
