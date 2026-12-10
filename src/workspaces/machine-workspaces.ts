import { errorText } from "../shared/errors";
import net from "node:net";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import type { ConnectionOptions } from "@earendil-works/pi-env";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Effect, Exit, Fiber, Semaphore } from "effect";
import type { Scope } from "effect";
import { z } from "zod";
import {
  DESKTOP_DISPLAY_ONLY,
  VNC_PORT,
  WORKSPACE_PATH,
  GUEST_DAEMON,
} from "../../workspace-image/guest";
import type {
  ClosableWorkspaces,
  DesktopStream,
  Workspaces,
} from "./workspace";
import {
  DesktopNotConfigured,
  DesktopNotEnabled,
  DesktopNotRunning,
  WorkspaceBootFailed,
  WorkspaceRemoveFailed,
  WorkspacesClosed,
} from "./workspace-errors";
import type {
  DesktopOpenError,
  DesktopStartFailed,
  WorkspaceStartError,
  WorkspaceStopFailed,
  WorkspaceStreamFailed,
  WorkspaceSyncFailed,
  WorkspaceUnreachable,
} from "./workspace-errors";
import type { WorkspaceInterceptor } from "./workspace-proxy";

const BRIDGE_PATH = path.join(import.meta.dir, "workspace-bridge.ts");

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export type MachineStream = {
  write(data: Uint8Array): Promise<void>;
  end(): Promise<void>;
  output: AsyncIterable<Uint8Array>;
};

export interface WorkspaceMachine {
  readonly image: string;
  readonly isAlive: Effect.Effect<boolean, WorkspaceUnreachable>;
  readonly desktopReady: Effect.Effect<void, DesktopStartFailed>;
  stream(
    command: string,
    args: ReadonlyArray<string>,
  ): Effect.Effect<MachineStream, WorkspaceStreamFailed>;
  readonly sync: Effect.Effect<void, WorkspaceSyncFailed>;
  readonly stop: Effect.Effect<void, WorkspaceStopFailed>;
}

export type GuestFile = {
  path: string;
  content: string | Uint8Array;
  mode?: number;
};

export type GuestCommand = { step: string; command: string };

export type GuestSetup = {
  files: ReadonlyArray<GuestFile>;
  commands: ReadonlyArray<GuestCommand>;
};

export const NO_GUEST: GuestSetup = { files: [], commands: [] };

export type GuestOps = {
  readonly writeStep: string;
  files(desktop: boolean): Promise<Array<GuestFile>>;
  write(files: ReadonlyArray<GuestFile>): Promise<void>;
  run(command: string): Promise<void>;
  startDesktop(...args: Array<string>): Effect.Effect<void, DesktopStartFailed>;
  readonly concurrency: "unbounded" | 1;
};

export interface WorkspaceMachines {
  readonly kind: string;
  readonly fenceSessionWriters?: Workspaces["fenceSessionWriters"];
  readonly proxyEnv?: Record<string, string> | undefined;
  boot(
    agentId: string,
    image: string,
    desktop: boolean,
    guest?: GuestSetup,
  ): Effect.Effect<WorkspaceMachine, WorkspaceBootFailed | DesktopStartFailed>;
  remove(agentId: string): Effect.Effect<void, WorkspaceRemoveFailed>;
}

export type WorkspaceSize = { cpus: number; memoryMib: number };

export type MachineWorkspacesOptions = {
  idleTimeoutMs?: number;
  baseImage?: () => string | null;
  desktopImage?: string;
  wantsDesktop?: (agentId: string) => boolean;
  guest?: (agentId: string) => Promise<GuestSetup>;
  intercept?: (agentId: string) => WorkspaceInterceptor | undefined;
};

export type WorkspaceBackendOptions = Omit<
  MachineWorkspacesOptions,
  "desktopImage"
> & {
  size: () => WorkspaceSize;
  dataDir: string;
  namePrefix: string;
};

export function assertAgentId(agentId: string) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(agentId)) {
    throw new Error(`Invalid agent id: ${agentId}`);
  }
}

export function machineName(namePrefix: string, agentId: string) {
  assertAgentId(agentId);

  return `${namePrefix}-${agentId}`;
}

export const bootStep = <A>(step: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new WorkspaceBootFailed({
        message: `${step} failed: ${errorText(cause)}`,
        cause,
      }),
  });

export const ALLOW_OVERCOMMIT = "echo 1 > /proc/sys/vm/overcommit_memory";

const allowOvercommit = (
  agentId: string,
  run: (command: string) => Promise<void>,
) =>
  bootStep("Allowing memory overcommit", () => run(ALLOW_OVERCOMMIT)).pipe(
    Effect.catch((error) => Effect.logWarning(error.message, agentId)),
  );

export const prepareGuest = Effect.fn("prepareGuest")(function* (
  agentId: string,
  ops: GuestOps,
  setup: GuestSetup,
  desktop: boolean,
) {
  yield* Effect.all(
    [
      bootStep(ops.writeStep, async () =>
        ops.write([...(await ops.files(desktop)), ...setup.files]),
      ),
      allowOvercommit(agentId, (command) => ops.run(command)),
    ],
    { concurrency: ops.concurrency },
  );

  for (const { step, command } of setup.commands) {
    yield* bootStep(step, () => ops.run(command));
  }

  if (desktop) {
    yield* ops.startDesktop(DESKTOP_DISPLAY_ONLY);
  }
});

export const untilBooted = <A, E>(
  acquire: Effect.Effect<A, E>,
  release: (resource: A) => Promise<void>,
): Effect.Effect<A, E, Scope.Scope> =>
  Effect.acquireRelease(acquire, (resource, exit) =>
    Exit.isFailure(exit)
      ? Effect.promise(() => release(resource))
      : Effect.void,
  );

export const logFailure =
  (label: string, agentId: string) =>
  <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) => Effect.logError(label, agentId, cause)),
    );

const DAEMON_DIRECTORY: Partial<Record<NodeJS.Architecture, string>> = {
  arm64: "arm64",
  x64: "x64",
};

export function daemonPath(arch: NodeJS.Architecture = process.arch) {
  const directory = DAEMON_DIRECTORY[arch];

  if (!directory) {
    throw new Error(`Workspaces need an arm64 or x64 guest, not ${arch}`);
  }

  return path.join(
    path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-env"))),
    "..",
    "bin",
    `pi-env-linux-${directory}`,
    "pi-env",
  );
}

export function axonGuestPath(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const configured = (
    env["STATION_AXON_GUEST_BIN"] ?? env["CRUMBLE_AXON_GUEST_BIN"]
  )?.trim();

  if (!configured) {
    return undefined;
  }

  try {
    accessSync(configured, constants.R_OK);

    return statSync(configured).isFile() ? configured : undefined;
  } catch {
    return undefined;
  }
}

type Running = {
  machine: WorkspaceMachine;
  desktopReady: Fiber.Fiber<void, DesktopStartFailed>;
  relay: Relay;
  command: ReadonlyArray<string>;
};

type Relay = {
  socketPath: string;
  close(): Promise<void>;
};

const relayRequest = z.array(z.string());

class TrackedConnection extends Connection {
  constructor(
    options: ConnectionOptions,
    private readonly hold: () => () => void,
  ) {
    super(options);
  }

  override request(...args: Parameters<Connection["request"]>) {
    return this.tracked(() => super.request(...args));
  }

  override info() {
    return this.tracked(() => super.info());
  }

  override session() {
    return this.tracked(() => super.session());
  }

  private async tracked<T>(call: () => Promise<T>) {
    const release = this.hold();

    try {
      return await call();
    } finally {
      release();
    }
  }
}

class Workspace {
  readonly connection: Connection;
  readonly env: ExecutionEnv;
  running: Running | undefined;
  private holds = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly lock = Semaphore.makeUnsafe(1);

  constructor(
    private readonly owner: MachineWorkspaces,
    readonly agentId: string,
    private readonly idleTimeoutMs: number,
  ) {
    this.connection = new TrackedConnection(
      { command: () => Effect.runPromise(this.ensureStarted()) },
      () => this.hold(),
    );
    this.env = new RemoteExecutionEnv({
      connection: this.connection,
      id: `${owner.kind}:${agentId}`,
      cwd: WORKSPACE_PATH,
      ...(owner.proxyEnv !== undefined && { shellEnv: owner.proxyEnv }),
    });
  }

  private exclusive<A, E>(task: Effect.Effect<A, E>) {
    return Semaphore.withPermit(this.lock, Effect.uninterruptible(task));
  }

  private readonly start = Effect.fn("Workspace.start")(function* (
    this: Workspace,
    displayOnly: boolean,
  ) {
    const running = yield* this.exclusive(this.boot());

    if (displayOnly) {
      return running;
    }

    yield* Fiber.join(running.desktopReady).pipe(
      Effect.onError(() =>
        this.exclusive(
          Effect.suspend(() =>
            this.running === running ? this.teardown() : Effect.void,
          ),
        ).pipe(
          logFailure("Stopping a workspace whose desktop failed", this.agentId),
        ),
      ),
    );

    return running;
  });

  private readonly boot = Effect.fn("Workspace.boot")(function* (
    this: Workspace,
  ) {
    const image = this.owner.imageFor(this.agentId);

    const desktop = this.owner.desktopImageName();

    if (
      this.running &&
      (this.running.machine.image === image ||
        (image !== desktop && this.running.machine.image !== desktop)) &&
      (yield* this.running.machine.isAlive)
    ) {
      return this.running;
    }

    if (this.running) {
      yield* this.teardown();
    }

    const booted = yield* this.owner.boot(this.agentId, image);

    this.running = booted;
    this.armIdleTimer();

    return booted;
  });

  ensureStarted(
    displayOnly = false,
  ): Effect.Effect<ReadonlyArray<string>, WorkspaceStartError> {
    return this.start(displayOnly).pipe(Effect.map(({ command }) => command));
  }

  sync() {
    return this.exclusive(
      Effect.suspend(() => this.running?.machine.sync ?? Effect.void),
    );
  }

  stop(force: boolean, keepConnection = false) {
    return Effect.suspend(() => {
      clearTimeout(this.idleTimer);

      return this.exclusive(
        Effect.suspend(() => {
          if (force && !keepConnection) {
            this.connection.close();
          }

          if (!this.running || (!force && this.holds > 0)) {
            return Effect.void;
          }

          return this.teardown();
        }),
      );
    });
  }

  hold() {
    this.holds += 1;
    clearTimeout(this.idleTimer);

    let released = false;

    return () => {
      if (released) {
        return;
      }

      released = true;
      this.holds -= 1;
      this.armIdleTimer();
    };
  }

  private readonly desktopImage = Effect.fn("Workspace.desktopImage")(
    function* (this: Workspace) {
      const desktopImage = this.owner.desktopImageName();

      if (desktopImage === undefined) {
        return yield* new DesktopNotConfigured({
          message: "This server has no bot desktop image",
        });
      }

      if (this.owner.imageFor(this.agentId) !== desktopImage) {
        return yield* new DesktopNotEnabled({
          message: "The configured workspace image has no desktop",
        });
      }

      return desktopImage;
    },
  );

  startDesktop(): Effect.Effect<void, DesktopOpenError> {
    return this.desktopImage().pipe(Effect.andThen(this.start(true)));
  }

  readonly openDesktop = Effect.fn("Workspace.openDesktop")(function* (
    this: Workspace,
    passive: boolean,
  ): Effect.fn.Return<DesktopStream, DesktopOpenError> {
    const desktopImage = yield* this.desktopImage();

    if (passive) {
      return yield* this.connectDesktop(
        desktopImage,
        this.runningDesktop(desktopImage),
        () => {},
      );
    }

    const release = this.hold();

    return yield* this.connectDesktop(
      desktopImage,
      this.start(true),
      release,
    ).pipe(Effect.onError(() => Effect.sync(release)));
  });

  readonly openStream = Effect.fn("Workspace.openStream")(function* (
    this: Workspace,
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const release = this.hold();
    const running = yield* this.start(false).pipe(
      Effect.onError(() => Effect.sync(release)),
    );
    const stream = yield* running.machine
      .stream(command, args)
      .pipe(Effect.onError(() => Effect.sync(release)));
    let closed = false;
    return {
      write: (data: Uint8Array) => stream.write(data),
      output: stream.output,
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        try {
          await stream.end();
        } finally {
          release();
        }
      },
    };
  });

  desktopRunning() {
    const desktopImage = this.owner.desktopImageName();

    return (
      desktopImage !== undefined && this.running?.machine.image === desktopImage
    );
  }

  private runningDesktop(desktopImage: string) {
    return Effect.suspend(() => {
      const running = this.running;

      return running?.machine.image === desktopImage
        ? Effect.succeed(running)
        : Effect.fail(
            new DesktopNotRunning({
              message: "The bot desktop is not running",
            }),
          );
    });
  }

  private readonly connectDesktop = Effect.fn("Workspace.connectDesktop")(
    function* (
      this: Workspace,
      desktopImage: string,
      machine: Effect.Effect<Running, DesktopOpenError>,
      release: () => void,
    ) {
      const running = yield* machine;

      if (running.machine.image !== desktopImage) {
        return yield* new DesktopNotEnabled({
          message: "The running workspace image has no desktop",
        });
      }

      const stream = yield* running.machine.stream("socat", [
        "-",
        `TCP:127.0.0.1:${VNC_PORT}`,
      ]);

      let writes = Promise.resolve();

      return {
        write: (data) => (writes = writes.then(() => stream.write(data))),
        output: stream.output,
        close: async () => {
          release();
          await stream.end().catch(() => {});
        },
      } satisfies DesktopStream;
    },
  );

  private armIdleTimer() {
    clearTimeout(this.idleTimer);

    if (!this.running || this.holds > 0) {
      return;
    }

    this.idleTimer = setTimeout(
      () =>
        void Effect.runFork(
          this.stop(false).pipe(
            logFailure("Workspace idle stop failed", this.agentId),
          ),
        ),
      this.idleTimeoutMs,
    );
    this.idleTimer.unref();
  }

  private readonly teardown = Effect.fn("Workspace.teardown")(function* (
    this: Workspace,
  ) {
    const running = this.running;

    if (!running) {
      return;
    }

    this.running = undefined;
    yield* running.machine.stop.pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          this.running = running;
        }),
      ),
    );
    yield* Effect.promise(() => running.relay.close());
  });
}

export class MachineWorkspaces implements Workspaces {
  private readonly workspaces = new Map<string, Workspace>();
  private readonly idleTimeoutMs: number;
  private readonly desktopImage: string | undefined;
  private readonly wantsDesktop: (agentId: string) => boolean;
  private readonly guest:
    ((agentId: string) => Promise<GuestSetup>) | undefined;
  private readonly baseImage: (() => string | null) | undefined;
  private closed = false;
  readonly fenceSessionWriters?: Workspaces["fenceSessionWriters"];

  constructor(
    private readonly machines: WorkspaceMachines,
    private readonly image: string,
    options: MachineWorkspacesOptions = {},
  ) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.desktopImage = options.desktopImage;
    this.wantsDesktop = options.wantsDesktop ?? (() => false);
    this.guest = options.guest;
    this.baseImage = options.baseImage;
    const fence = machines.fenceSessionWriters;
    if (fence) {
      this.fenceSessionWriters = (id, control, generation) =>
        this.workspace(id)
          .ensureStarted()
          .pipe(
            Effect.andThen(() => fence.call(machines, id, control, generation)),
            Effect.asVoid,
          );
    }
  }

  get proxyEnv() {
    return this.machines.proxyEnv;
  }

  get kind() {
    return this.machines.kind;
  }

  desktopImageName() {
    return this.desktopImage;
  }

  get desktop() {
    return this.desktopImage !== undefined;
  }

  imageFor(agentId: string) {
    return this.desktopImage && this.wantsDesktop(agentId)
      ? this.desktopImage
      : (this.baseImage?.() ?? this.image);
  }

  openDesktop(agentId: string, options: { passive?: boolean } = {}) {
    return Effect.suspend(() =>
      this.workspace(agentId).openDesktop(options.passive === true),
    );
  }

  openStream(agentId: string, command: string, args: ReadonlyArray<string>) {
    return Effect.suspend(() =>
      this.workspace(agentId).openStream(command, args),
    );
  }

  running(agentId: string) {
    return this.workspaces.get(agentId)?.running !== undefined;
  }

  desktopRunning(agentId: string) {
    return this.workspaces.get(agentId)?.desktopRunning() ?? false;
  }

  outdated() {
    return [...this.workspaces.values()].flatMap((workspace) =>
      workspace.running &&
      workspace.running.machine.image !== this.imageFor(workspace.agentId)
        ? [workspace.agentId]
        : [],
    );
  }

  startDesktop(agentId: string) {
    return Effect.suspend(() => this.workspace(agentId).startDesktop());
  }

  keepAwake(agentId: string) {
    return this.workspace(agentId).hold();
  }

  env(agentId: string, shellEnv?: Record<string, string>) {
    const workspace = this.workspace(agentId);

    return shellEnv && Object.keys(shellEnv).length
      ? new RemoteExecutionEnv({
          connection: workspace.connection,
          id: workspace.env.id,
          cwd: WORKSPACE_PATH,
          shellEnv: { ...this.machines.proxyEnv, ...shellEnv },
        })
      : workspace.env;
  }

  restart(agentId: string) {
    return Effect.suspend(
      () => this.workspaces.get(agentId)?.stop(true, true) ?? Effect.void,
    );
  }

  readonly remove = Effect.fn("MachineWorkspaces.remove")(function* (
    this: MachineWorkspaces,
    agentId: string,
  ) {
    assertAgentId(agentId);
    yield* Effect.suspend(
      () => this.workspaces.get(agentId)?.stop(true) ?? Effect.void,
    ).pipe(
      Effect.mapError(
        (cause) => new WorkspaceRemoveFailed({ message: cause.message, cause }),
      ),
    );

    this.workspaces.delete(agentId);
    yield* this.machines.remove(agentId);
  });

  sync(agentId: string) {
    return Effect.suspend(
      () => this.workspaces.get(agentId)?.sync() ?? Effect.void,
    );
  }

  readonly close = Effect.fn("MachineWorkspaces.close")(function* (
    this: MachineWorkspaces,
  ): Effect.fn.Return<void, WorkspaceStopFailed> {
    this.closed = true;

    const exits = yield* Effect.forEach(
      [...this.workspaces.values()],
      (workspace) => Effect.exit(workspace.stop(true)),
      { concurrency: "unbounded" },
    );

    const failed = exits.find(Exit.isFailure);

    if (failed) {
      return yield* Effect.failCause(failed.cause);
    }
  });

  readonly boot = Effect.fn("MachineWorkspaces.boot")(function* (
    this: MachineWorkspaces,
    agentId: string,
    image: string,
  ): Effect.fn.Return<Running, WorkspaceStartError> {
    if (this.closed) {
      return yield* new WorkspacesClosed({
        message: "The account's workspaces are closed",
      });
    }

    const guest = this.guest;

    const setup = guest
      ? yield* bootStep("Reading the bot's credential authority", () =>
          guest(agentId),
        )
      : NO_GUEST;

    const machine = yield* this.machines.boot(
      agentId,
      image,
      image === this.desktopImage,
      setup,
    );

    const desktopReady = yield* Effect.forkDetach(machine.desktopReady);

    const relay = yield* bootStep("Starting the workspace relay", () =>
      startRelay(machine),
    ).pipe(
      Effect.onError(() =>
        machine.stop.pipe(
          logFailure("Stopping a machine without its relay", agentId),
        ),
      ),
    );

    return {
      machine,
      desktopReady,
      relay,
      command: [process.execPath, BRIDGE_PATH, relay.socketPath],
    };
  });

  private workspace(agentId: string) {
    assertAgentId(agentId);

    let workspace = this.workspaces.get(agentId);

    if (!workspace) {
      workspace = new Workspace(this, agentId, this.idleTimeoutMs);
      this.workspaces.set(agentId, workspace);
    }

    return workspace;
  }
}

export const acquireWorkspaces = (
  make: () => ClosableWorkspaces | undefined,
): Effect.Effect<ClosableWorkspaces | undefined, never, Scope.Scope> =>
  Effect.acquireRelease(Effect.sync(make), (workspaces) =>
    workspaces ? Effect.orDie(workspaces.close()) : Effect.void,
  );

async function startRelay(machine: WorkspaceMachine): Promise<Relay> {
  const dir = await mkdtemp(path.join(tmpdir(), "crumble-workspace-"));
  const socketPath = path.join(dir, "relay.sock");
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    serveRelayConnection(machine, socket);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  return {
    socketPath,
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => {
        server.close(resolve);
      });
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function daemonArgs(line: string): Array<string> | undefined {
  try {
    return relayRequest.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

function serveRelayConnection(machine: WorkspaceMachine, socket: net.Socket) {
  let pending = Buffer.alloc(0);

  const onFirstData = (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);

    const newline = pending.indexOf(10);

    if (pending.length > 65_536) {
      socket.destroy();
      return;
    }
    if (newline < 0) {
      return;
    }

    socket.off("data", onFirstData);
    socket.pause();

    const args = daemonArgs(pending.subarray(0, newline).toString());

    if (!args) {
      return void socket.destroy();
    }

    pipeDaemon(machine, socket, args, pending.subarray(newline + 1)).catch(() =>
      socket.destroy(),
    );
  };

  socket.on("data", onFirstData);
}

async function pipeDaemon(
  machine: WorkspaceMachine,
  socket: net.Socket,
  args: Array<string>,
  rest: Buffer,
) {
  const daemon = await Effect.runPromise(machine.stream(GUEST_DAEMON, args));

  let writes = Promise.resolve();

  const enqueue = (write: () => Promise<void>) => {
    writes = writes.then(write).catch(() => void socket.destroy());
  };

  if (rest.length) {
    enqueue(() => daemon.write(rest));
  }
  socket.on("data", (data: Buffer) => enqueue(() => daemon.write(data)));
  socket.on("end", () => enqueue(() => daemon.end()));
  socket.on("close", () => enqueue(() => daemon.end()));
  socket.resume();

  for await (const data of daemon.output) {
    socket.write(data);
  }

  socket.end();
}
