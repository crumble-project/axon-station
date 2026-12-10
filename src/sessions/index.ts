import { createHash } from "node:crypto";
import { Schema } from "effect";
import { WireBundle } from "./bundle";
import {
  decodeArtifact,
  EXPORT_SCRIPT,
  IMPORT_SCRIPT,
  verifyBundle,
  wireArtifact,
} from "./bundle";
import type { SessionBundle } from "./bundle";
export * from "./bundle";
export { FileSessionStore } from "./store";
export { guestRpcStream } from "./wire";
export { createSessionService } from "./service";
export type { SessionServiceOptions, RestoreResult } from "./service";
export { WorkspaceSessionGuest } from "./guest";
export { SessionModelRelay } from "./relay";
export type { SessionModelUpstream } from "./relay";
export { sessionHttp, sessionSocket } from "./http";
export type { SessionSocket } from "./http";

import type { RpcFrame as Frame, ObjectFrame, RpcResult } from "./protocol";
export interface GuestRpc {
  frames: AsyncIterable<Frame>;
  write(frame: Frame): Promise<void>;
  exited: Promise<void>;
}
export interface GuestLaunch {
  argv: Array<string>;
  cwd: string;
  env: Record<string, string>;
  mapping?: { repo: string; backing: string } | undefined;
}
export interface SessionGuest {
  run(
    workspace: string,
    argv: ReadonlyArray<string>,
    input: string,
  ): Promise<string>;
  spawnRpc(workspace: string, options: GuestLaunch): Promise<GuestRpc>;
  stopRpc(workspace: string): Promise<void>;
}
export interface SessionRecord {
  workspace: string;
  requestId: string;
  fingerprint: string;
  repo: string;
  cwd: string;
  storage: string;
  backing?: string | undefined;
  route: string;
  sessionId?: string | undefined;
  phase: "starting" | "ready" | "interrupted" | "exporting";
}
export interface SessionStore {
  get(workspace: string): Promise<SessionRecord | undefined>;
  put(record: SessionRecord): Promise<void>;
}
export interface ModelRoute {
  id: string;
  endpoint: string;
  token: string;
  models: Array<string>;
  model: string;
  thinking: string;
}
export interface Attachment {
  receive(frame: Frame): Promise<void>;
  detach(): void;
}
export class SessionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
function fail(code: string, message: string): never {
  throw new SessionError(code, message);
}
const reads = new Set(["state", "models", "history_page", "tool_result"]);
const writes = new Set([
  "prompt",
  "continue",
  "answer",
  "dismiss",
  "back",
  "abort",
  "preview_result",
  "client_tool_result",
]);

class Driver {
  private nextId = 0;
  private pending = new Map<
    number,
    {
      resolve(value: Frame): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  readonly questions = new Map<string, Frame>();
  private sink: { send(frame: Frame): boolean; close(): void } | undefined;
  private dead?: Error;
  frozen: "waiting" | "stopping" | undefined;
  constructor(
    readonly process: GuestRpc,
    readonly timeoutMs: number,
  ) {
    void this.read().catch((error: unknown) => this.lost(error));
    void process.exited.then(
      () =>
        this.lost(new Error("Axon exited; request outcomes may be unknown")),
      (error: unknown) => this.lost(error),
    );
  }
  private lost(cause: unknown) {
    const error =
      cause instanceof Error ? cause : new Error("Guest RPC transport failed");
    if (this.dead) {
      return;
    }
    this.dead = error;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    this.disconnect();
  }
  private async read() {
    for await (const frame of this.process.frames) {
      if (typeof frame.id === "number") {
        const p = this.pending.get(frame.id);
        if (p) {
          this.pending.delete(frame.id);
          clearTimeout(p.timer);
          p.resolve(frame);
        }
        continue;
      }
      if (frame.type === "preview_request") {
        void this.call("preview_result", {
          request_id: frame.request_id,
          error: "Port previews are unavailable on Station",
        }).catch(() => {});
        continue;
      }
      if (frame.type === "question" && frame.question_id) {
        this.questions.set(frame.question_id, frame);
      }
      if (frame.type === "question_closed" && frame.question_id) {
        this.questions.delete(frame.question_id);
      }
      if (this.sink && !this.sink.send(frame)) {
        this.disconnect();
      }
    }
    this.lost(
      new Error("Axon output closed; reconnect to recover saved state"),
    );
  }
  async call(method: string, params: ObjectFrame): Promise<Frame> {
    if (this.dead) {
      throw this.dead;
    }
    if (this.pending.size >= 256) {
      fail("busy", "Too many pending RPC requests");
    }
    const id = ++this.nextId;
    return new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new SessionError(
            "unknown_outcome",
            `${method} timed out; do not retry an uncertain operation automatically`,
          ),
        );
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      void this.process
        .write({ id, method, params })
        .catch((error: unknown) => this.lost(error));
    });
  }
  async result(method: string, params: ObjectFrame): Promise<RpcResult> {
    const reply = await this.call(method, params);
    if (reply.error) {
      throw new SessionError(reply.error.code, reply.error.message);
    }
    if (!reply.result) {
      fail("invalid_response", "Expected an Axon result object");
    }
    return reply.result;
  }
  stop() {
    this.lost(
      new SessionError(
        "interrupted",
        "Session writer stopped; reconcile saved history",
      ),
    );
  }
  disconnect() {
    const old = this.sink;
    this.sink = undefined;
    old?.close();
  }
  attach(send: (frame: Frame) => boolean, close: () => void): Attachment {
    if (this.sink) {
      fail("attached", "Another controller is attached");
    }
    if (this.dead) {
      throw this.dead;
    }
    const sink = { send, close };
    this.sink = sink;
    let lastId = 0,
      hello = false,
      synchronized = false;
    const emit = (frame: Frame) => {
      if (this.sink === sink && !send(frame)) {
        this.disconnect();
      }
    };
    return {
      detach: () => {
        if (this.sink === sink) {
          this.disconnect();
        }
      },
      receive: async (frame) => {
        if (this.sink !== sink) {
          fail("detached", "Attachment is no longer controlling");
        }
        if (
          typeof frame.id !== "number" ||
          !Number.isSafeInteger(frame.id) ||
          frame.id <= lastId ||
          typeof frame.method !== "string" ||
          !frame.params ||
          typeof frame.params !== "object" ||
          Array.isArray(frame.params) ||
          Object.keys(frame).some(
            (key) => !["id", "method", "params"].includes(key),
          )
        ) {
          this.disconnect();
          fail(
            "invalid_request",
            "Expected increasing positive IDs and Axon request fields",
          );
        }
        lastId = frame.id;
        try {
          if (!hello) {
            if (
              frame.method !== "hello" ||
              frame.params["version"] !== 1 ||
              Object.keys(frame.params).length !== 1
            ) {
              fail("handshake_required", "Send hello with version 1 only");
            }
            const state = await this.result("state", {});
            emit({ id: frame.id, result: { version: 1, state, warnings: [] } });
            hello = true;
            for (const question of this.questions.values()) {
              emit(question);
            }
            return;
          }
          if (frame.method === "shutdown") {
            emit({ id: frame.id, result: {} });
            if (this.sink === sink) {
              this.disconnect();
            }
            return;
          }
          if (frame.method === "hello") {
            fail("invalid_request", "Already handshaken");
          }
          if (!reads.has(frame.method) && !writes.has(frame.method)) {
            fail(
              "unsupported_method",
              "Session configuration and host commands are unavailable",
            );
          }
          const resolvesTurn = [
            "answer",
            "dismiss",
            "back",
            "abort",
            "preview_result",
            "client_tool_result",
          ].includes(frame.method);
          if (
            this.frozen === "stopping" ||
            (!reads.has(frame.method) &&
              (!synchronized || (this.frozen === "waiting" && !resolvesTurn)))
          ) {
            fail(
              "busy",
              "Synchronize history before input; exports temporarily freeze new work",
            );
          }
          const response = await this.call(frame.method, frame.params);
          if (
            frame.method === "history_page" &&
            response.result?.has_more === false
          ) {
            synchronized = true;
          }
          emit({ ...response, id: frame.id });
        } catch (error) {
          const problem =
            error instanceof SessionError
              ? error
              : new SessionError(
                  "unknown_outcome",
                  "RPC failed; reconnect and inspect history before retrying",
                );
          emit({
            id: frame.id,
            error: { code: problem.code, message: problem.message },
          });
        }
      },
    };
  }
}

export class RemoteSessions {
  private drivers = new Map<string, Driver>();
  private locks = new Map<string, Promise<unknown>>();
  constructor(
    private readonly guest: SessionGuest,
    private readonly store: SessionStore,
    private readonly route: (
      id: string,
      workspace: string,
    ) => Promise<ModelRoute>,
    private readonly timeoutMs = 30_000,
    private readonly storage = "/var/lib/station-session",
    private readonly persistentRoot?: string,
  ) {}
  private async exclusive<T>(
    workspace: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const previous = this.locks.get(workspace) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    this.locks.set(workspace, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(workspace) === next) {
        this.locks.delete(workspace);
      }
    }
  }
  async start(
    workspace: string,
    requestId: string,
    bundle: SessionBundle,
    routeId: string,
  ): Promise<SessionRecord> {
    verifyBundle(bundle);
    if (
      bundle.repo === this.storage ||
      bundle.repo.startsWith(this.storage + "/") ||
      this.storage.startsWith(bundle.repo + "/")
    ) {
      fail("invalid_request", "Checkout must not overlap session storage");
    }
    if (!requestId || !workspace) {
      fail("invalid_request", "Workspace and request ID are required");
    }
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          ...bundle,
          git: bundle.git.sha256,
          sessions: bundle.sessions?.sha256,
          routeId,
        }),
      )
      .digest("hex");
    return this.exclusive(workspace, async () => {
      const old = await this.store.get(workspace);
      if (old) {
        if (old.requestId !== requestId || old.fingerprint !== fingerprint) {
          fail("conflict", "Workspace already has a different session");
        }
        if (old.phase === "starting") {
          fail(
            "interrupted_import",
            "Import/start was interrupted; preserve guest data for inspection",
          );
        }
        return old;
      }
      await this.route(routeId, workspace);
      const record: SessionRecord = {
        workspace,
        requestId,
        fingerprint,
        repo: bundle.repo,
        cwd: bundle.cwd,
        storage: this.storage,
        backing:
          this.persistentRoot &&
          !bundle.repo.startsWith(this.persistentRoot + "/")
            ? `${this.persistentRoot}/.station-checkout`
            : undefined,
        route: routeId,
        sessionId: bundle.resume,
        phase: "starting",
      };
      await this.store.put(record);
      await this.guest.stopRpc(workspace);
      await this.guest.run(
        workspace,
        ["python3", "-c", IMPORT_SCRIPT],
        JSON.stringify({
          ...bundle,
          storage: record.storage,
          git: wireArtifact(bundle.git),
          sessions: bundle.sessions ? wireArtifact(bundle.sessions) : undefined,
        }),
      );
      return this.launch(record);
    });
  }
  private async launch(record: SessionRecord): Promise<SessionRecord> {
    const model = await this.route(record.route, record.workspace);
    if (model.id !== record.route || !model.models.includes(model.model)) {
      fail("invalid_route", "Approved model route is unavailable");
    }
    const url = new URL(model.endpoint);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    ) {
      fail("invalid_route", "Invalid approved Soma endpoint");
    }
    const process = await this.guest.spawnRpc(record.workspace, {
      argv: [
        "axon",
        "rpc",
        ...(record.sessionId ? ["--resume", record.sessionId] : []),
      ],
      cwd: record.cwd,
      env: { AXON_REMOTE: "1" },
      mapping: record.backing
        ? { repo: record.repo, backing: record.backing }
        : undefined,
    });
    const driver = new Driver(process, this.timeoutMs);
    try {
      const hello = await driver.result("hello", {
        version: 1,
        config: {
          storage_dir: record.storage,
          soma: { endpoint: model.endpoint, token: model.token },
          models: model.models,
          default_model: model.model,
          default_thinking: model.thinking,
        },
      });
      if (
        hello.version !== 1 ||
        hello.state?.cwd !== record.cwd ||
        typeof hello.state?.session_id !== "string"
      ) {
        fail(
          "startup_failed",
          "Axon returned an unexpected session or working directory",
        );
      }
      const ready: SessionRecord = {
        ...record,
        sessionId: hello.state.session_id,
        phase: "ready",
      };
      await this.store.put(ready);
      this.drivers.set(record.workspace, driver);
      return ready;
    } catch (error) {
      driver.stop();
      await this.guest.stopRpc(record.workspace);
      await this.store.put({ ...record, phase: "interrupted" });
      throw error;
    }
  }
  async recover(workspace: string): Promise<SessionRecord> {
    return this.exclusive(workspace, async () => {
      const record = await this.store.get(workspace);
      if (!record) {
        fail("not_found", "No remote session");
      }
      this.drivers.get(workspace)?.stop();
      this.drivers.delete(workspace);
      await this.guest.stopRpc(workspace);
      if (record.phase === "starting" || !record.sessionId) {
        fail(
          "interrupted_import",
          "No confirmed resumable session; inspect preserved guest data",
        );
      }
      await this.store.put({ ...record, phase: "interrupted" });
      return this.launch(record);
    });
  }
  async disposeWorkspace(workspace: string): Promise<void> {
    return this.exclusive(workspace, async () => {
      const record = await this.store.get(workspace);
      const driver = this.drivers.get(workspace);
      if (!record && !driver) {
        return;
      }
      driver?.stop();
      this.drivers.delete(workspace);
      await this.guest.stopRpc(workspace);
      if (record && record.phase !== "starting") {
        await this.store.put({ ...record, phase: "interrupted" });
      }
    });
  }
  attach(
    workspace: string,
    send: (frame: Frame) => boolean,
    close: () => void,
  ): Attachment {
    const driver = this.drivers.get(workspace);
    if (!driver) {
      fail("recovery_required", "Recover saved session before attaching");
    }
    return driver.attach(send, close);
  }
  async export(
    workspace: string,
    signal?: AbortSignal,
  ): Promise<SessionBundle> {
    return this.exclusive(workspace, async () => {
      const record = await this.store.get(workspace),
        driver = this.drivers.get(workspace);
      if (!record || !driver) {
        fail("recovery_required", "Recover session before exporting");
      }
      driver.frozen = "waiting";
      let stopping = false;
      try {
        while (true) {
          const state = await driver.result("state", {});
          if (typeof state.running !== "boolean") {
            fail("invalid_response", "Expected Axon root running state");
          }
          if (!state.running) {
            break;
          }
          signal?.throwIfAborted();
          await new Promise((resolve) => {
            setTimeout(resolve, 25);
          });
        }
        signal?.throwIfAborted();
        driver.frozen = "stopping";
        stopping = true;
        await this.store.put({ ...record, phase: "exporting" });
        await driver.result("shutdown", {});
        await this.guest.stopRpc(workspace);
        driver.disconnect();
        this.drivers.delete(workspace);
        const raw = Schema.decodeUnknownSync(WireBundle)(
          JSON.parse(
            await this.guest.run(
              workspace,
              ["python3", "-c", EXPORT_SCRIPT],
              JSON.stringify({ ...record, resume: record.sessionId }),
            ),
          ),
        );
        const bundle: SessionBundle = {
          ...raw,
          git: decodeArtifact(raw.git),
          sessions: raw.sessions ? decodeArtifact(raw.sessions) : undefined,
        };
        verifyBundle(bundle);
        await this.launch(record);
        return bundle;
      } catch (error) {
        if (stopping) {
          driver.disconnect();
          this.drivers.delete(workspace);
          await this.store.put({ ...record, phase: "interrupted" });
        }
        throw error;
      } finally {
        driver.frozen = undefined;
      }
    });
  }
}
