import type { JsonValue } from "./types";
import { Predicate } from "effect";
import { z } from "zod";
import type { AbortTracker } from "./abort-tracker";
import { filterTrustedMcpServers } from "./mcp-guard";
import type {
  McpServerInput,
  RejectedMcpServer,
  TrustedMcpServer,
} from "./mcp-guard";

export const FILE_CHANGING_GUEST_TOOLS = new Set(["write", "edit", "bash"]);

const usageSchema = z.object({
  input: z.number(),
  output: z.number(),
  cache_read: z.number(),
  cache_write: z.number(),
  reasoning: z.number(),
  cost: z.number(),
});

export type RpcUsage = z.infer<typeof usageSchema>;

const toolCallBlockSchema = z.object({
  type: z.literal("tool_call"),
  call_id: z.string(),
  name: z.string(),
  args: z.json().optional().default(null),
});

export type RpcToolCallBlock = z.infer<typeof toolCallBlockSchema>;

const blockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("thinking"), text: z.string() }),
  toolCallBlockSchema,
  z.object({
    type: z.literal("image"),
    mime: z.string(),
    blob: z.string(),
  }),
]);

export type RpcBlock = z.infer<typeof blockSchema>;

const messageSchema = z.object({
  role: z.enum(["user", "assistant", "tool"]),
  blocks: z.array(blockSchema),
  call_id: z.string().optional(),
  tool_name: z.string().optional(),
  is_error: z.boolean().optional(),
  provider: z.string().optional(),
  api: z.string().optional(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  usage: usageSchema.optional(),
  stop_reason: z.string().optional(),
});

export type RpcMessage = z.infer<typeof messageSchema>;

const errorPayloadSchema = z.object({
  code: z.string(),
  message: z.string(),
  supported_versions: z.array(z.number()).optional(),
});

export type RpcErrorPayload = z.infer<typeof errorPayloadSchema>;

const toolStartDataSchema = z.object({
  call: toolCallBlockSchema.nullable(),
  parent_call_id: z.string(),
});

export type RpcToolStartData = z.infer<typeof toolStartDataSchema>;

const toolEndDataSchema = z.object({
  call: toolCallBlockSchema.nullable(),
  parent_call_id: z.string(),
  message: messageSchema.nullable(),
  elapsed_ms: z.number(),
  read: z.boolean(),
});

export type RpcToolEndData = z.infer<typeof toolEndDataSchema>;

const liveStateSchema = z.object({
  text: z.string(),
  thinking: z.string(),
  streaming_calls: z.array(z.string()),
  running_calls: z.array(toolStartDataSchema),
  truncated: z.boolean(),
});

export type RpcLiveState = z.infer<typeof liveStateSchema>;

const stateSchema = z.object({
  session_id: z.string(),
  cwd: z.string(),
  model: z.string(),
  thinking: z.string(),
  levels: z.array(z.string()),
  read_only: z.boolean(),
  usage: usageSchema,
  running: z.boolean(),
  operation_id: z.string().nullable(),
  interrupted: z.boolean(),
  live: liveStateSchema.nullable(),
});

export type RpcState = z.infer<typeof stateSchema>;

const helloResultSchema = z.object({
  version: z.number(),
  state: stateSchema,
  warnings: z.array(z.string()),
});

export type RpcHelloResult = z.infer<typeof helloResultSchema>;

const modelDetailSchema = z.object({
  thinking_levels: z.array(z.string()),
  image_input: z.boolean(),
  context_window: z.number(),
});

export type RpcModelDetail = z.infer<typeof modelDetailSchema>;

const modelsResultSchema = z.object({
  models: z.array(z.string()),
  details: z.record(z.string(), modelDetailSchema),
});

export type RpcModelsResult = z.infer<typeof modelsResultSchema>;

const emptyResultSchema = z.object({});

const operationResultSchema = z.object({
  operation_id: z.string(),
});

export type RpcOperationResult = z.infer<typeof operationResultSchema>;

const duplicateResultSchema = z.object({
  duplicate: z.literal(true),
  entry_id: z.string(),
});

export type RpcDuplicateResult = z.infer<typeof duplicateResultSchema>;

const promptResultSchema = z.union([
  operationResultSchema,
  duplicateResultSchema,
]);

export type RpcPromptResult = z.infer<typeof promptResultSchema>;

const queueResultSchema = z.union([duplicateResultSchema, emptyResultSchema]);

export type RpcQueueResult = z.infer<typeof queueResultSchema>;

const appendEntryResultSchema = z.union([
  z.object({ entry_id: z.string() }),
  operationResultSchema,
  duplicateResultSchema,
]);

export type RpcAppendEntryResult = z.infer<typeof appendEntryResultSchema>;

const takeQueuedResultSchema = z.object({
  request_ids: z.array(z.number()),
  texts: z.array(z.string()),
});

export type RpcTakeQueuedResult = z.infer<typeof takeQueuedResultSchema>;

const setModelResultSchema = z.object({
  model: z.string(),
  thinking: z.string(),
  levels: z.array(z.string()),
});

export type RpcSetModelResult = z.infer<typeof setModelResultSchema>;

const setThinkingResultSchema = z.object({
  thinking: z.string(),
});

export type RpcSetThinkingResult = z.infer<typeof setThinkingResultSchema>;

const setReadOnlyResultSchema = z.object({
  read_only: z.boolean(),
});

export type RpcSetReadOnlyResult = z.infer<typeof setReadOnlyResultSchema>;

const historyEntrySchema = z.object({
  id: z.string(),
  kind: z.string(),
  off: z.number(),
  end: z.number(),
  message: messageSchema.optional(),
  metadata: z.json().optional(),
  client_kind: z.string().optional(),
  data: z.json().optional(),
  command: z.string().optional(),
  file: z.string().optional(),
  exit_code: z.number().optional(),
  passed: z.boolean().optional(),
  elapsed_ms: z.number().optional(),
  open_steps: z.array(z.string()).optional(),
});

export type RpcHistoryEntry = z.infer<typeof historyEntrySchema>;

const historyPageResultSchema = z.object({
  entries: z.array(historyEntrySchema),
  start: z.number(),
  has_more: z.boolean(),
});

export type RpcHistoryPageResult = z.infer<typeof historyPageResultSchema>;

const displayImageSchema = z.object({
  name: z.string(),
  mime: z.string(),
  width: z.number(),
  height: z.number(),
});

export type RpcDisplayImage = z.infer<typeof displayImageSchema>;

const operationStartedSchema = z.object({
  type: z.literal("operation_started"),
  operation_id: z.string(),
  kind: z.enum(["prompt", "continuation", "check", "compact"]),
  request_id: z.number().nullable(),
});

export type RpcOperationStartedNotification = z.infer<
  typeof operationStartedSchema
>;

const operationFinishedSchema = z.object({
  type: z.literal("operation_finished"),
  operation_id: z.string(),
  outcome: z.enum(["completed", "aborted", "failed"]),
  error: errorPayloadSchema.nullable(),
  undelivered_request_ids: z.array(z.number()),
});

export type RpcOperationFinishedNotification = z.infer<
  typeof operationFinishedSchema
>;

const questionChoiceSchema = z.object({
  label: z.string(),
  description: z.string(),
});

export type RpcQuestionChoice = z.infer<typeof questionChoiceSchema>;

const questionSchema = z.object({
  type: z.literal("question"),
  operation_id: z.string(),
  question_id: z.string(),
  header: z.string(),
  question: z.string(),
  choices: z.array(questionChoiceSchema),
  multi: z.boolean(),
  step: z.number().optional(),
  steps: z.number().optional(),
  back: z.boolean().optional(),
  previous: z
    .object({
      selected: z.array(z.number()).optional(),
      text: z.string().optional(),
    })
    .optional(),
});

export type RpcQuestionNotification = z.infer<typeof questionSchema>;

const questionClosedSchema = z.object({
  type: z.literal("question_closed"),
  operation_id: z.string(),
  question_id: z.string(),
  reason: z.enum(["answered", "dismissed", "back", "cancelled"]),
});

export type RpcQuestionClosedNotification = z.infer<
  typeof questionClosedSchema
>;

const clientToolCallSchema = z.object({
  type: z.literal("client_tool_call"),
  operation_id: z.string(),
  id: z.string(),
  call_id: z.string(),
  name: z.string(),
  arguments: z.json().optional().default(null),
});

export type RpcClientToolCallNotification = z.infer<
  typeof clientToolCallSchema
>;

const clientToolCancelledSchema = z.object({
  type: z.literal("client_tool_cancelled"),
  operation_id: z.string(),
  id: z.string(),
});

export type RpcClientToolCancelledNotification = z.infer<
  typeof clientToolCancelledSchema
>;

const mcpUnauthorizedSchema = z.object({
  type: z.literal("mcp_unauthorized"),
  server: z.string(),
});

export type RpcMcpUnauthorizedNotification = z.infer<
  typeof mcpUnauthorizedSchema
>;

function makeEventSchema<K extends string, D extends z.ZodType>(
  kind: K,
  data: D,
) {
  return z.object({
    type: z.literal("event"),
    source: z.enum(["root", "subagent"]),
    subagent_id: z.string().optional(),
    operation_id: z.string().nullable(),
    kind: z.literal(kind),
    data,
  });
}

const coreEventSchema = z.union([
  makeEventSchema(
    "delta",
    z.object({
      kind: z.enum(["text", "thinking", "tool_call", "notice"]),
      text: z.string(),
    }),
  ),
  makeEventSchema("assistant", z.object({ message: messageSchema.nullable() })),
  makeEventSchema("tool_start", toolStartDataSchema),
  makeEventSchema("tool_end", toolEndDataSchema),
  makeEventSchema("notice", z.object({ text: z.string() })),
  makeEventSchema(
    "retry",
    z.object({ text: z.string(), delay_ms: z.number() }),
  ),
  makeEventSchema("run_start", z.object({})),
  makeEventSchema(
    "run_end",
    z.object({ error: errorPayloadSchema.nullable() }),
  ),
  makeEventSchema(
    "check_start",
    z.object({ command: z.string(), file: z.string() }),
  ),
  makeEventSchema(
    "check_end",
    z.object({
      command: z.string(),
      file: z.string(),
      exit_code: z.number(),
      passed: z.boolean(),
      timed_out: z.boolean(),
      cancelled: z.boolean(),
      elapsed_ms: z.number(),
      open_steps: z.array(z.string()),
    }),
  ),
  makeEventSchema(
    "committed",
    z.object({
      request_id: z.number().nullable(),
      entry_id: z.string(),
      metadata: z.json().optional(),
    }),
  ),
  makeEventSchema(
    "delivered",
    z.object({
      request_id: z.number().nullable(),
      text: z.string(),
      display_text: z.string(),
      images: z.array(blockSchema),
      display_images: z.array(displayImageSchema),
      follow_up: z.boolean(),
      entry_id: z.string().nullable(),
      metadata: z.json().optional(),
      client_kind: z.string().optional(),
      data: z.json().optional(),
    }),
  ),
]);

export type RpcCoreEventNotification = z.infer<typeof coreEventSchema>;

const notificationSchema = z.union([
  operationStartedSchema,
  operationFinishedSchema,
  questionSchema,
  questionClosedSchema,
  clientToolCallSchema,
  clientToolCancelledSchema,
  mcpUnauthorizedSchema,
  coreEventSchema,
]);

export type RpcNotification = z.infer<typeof notificationSchema>;

export type RpcHostSection = {
  name: string;
  text: string;
};

export type RpcHostConfig = {
  system: string;
  sections?: Array<RpcHostSection> | undefined;
};

export type RpcGuestConfig = {
  command: Array<string>;
};

export type RpcScriptBlock =
  | { type: "text" | "thinking"; text: string }
  | {
      type: "tool_call";
      call_id: string;
      name: string;
      args: Record<string, JsonValue>;
    };

export type RpcScriptReply = {
  blocks: Array<RpcScriptBlock>;
  usage?: Partial<RpcUsage> | undefined;
};

export type RpcSomaConfig = {
  endpoint: string;
  token: string;
};

export type RpcStartupConfig = {
  storage_dir: string;
  scripted_model?: { replies: Array<RpcScriptReply> } | undefined;
  soma?: RpcSomaConfig | undefined;
  models?: Array<string> | undefined;
  default_model?: string | undefined;
  default_thinking?: string | undefined;
  host?: RpcHostConfig | undefined;
  guest?: RpcGuestConfig | undefined;
};

export type RpcHelloParams = {
  version?: number | undefined;
  config?: RpcStartupConfig | undefined;
};

export type RpcImageInput = {
  name: string;
  data: string;
};

export type RpcPromptParams = {
  text?: string | undefined;
  images?: Array<RpcImageInput> | undefined;
  key?: string | undefined;
  metadata?: JsonValue | undefined;
};

export type RpcSteerParams = {
  operation_id: string;
  text: string;
  key?: string | undefined;
  metadata?: JsonValue | undefined;
};

export type RpcFollowUpParams = RpcSteerParams;

export type RpcAppendEntryParams = {
  kind: string;
  data?: JsonValue | undefined;
  text?: string | undefined;
  images?: Array<RpcImageInput> | undefined;
  key?: string | undefined;
};

export type RpcToolDeclaration = {
  name: string;
  description: string;
  parameters: Record<string, JsonValue>;
  read_only: boolean;
};

export type RpcSetToolsParams = {
  builtins: Array<string>;
  tools: Array<RpcToolDeclaration>;
};

export type RpcClientToolResultBlock =
  | { type: "text"; text: string }
  | { type: "image"; name: string; data: string };

export type RpcClientToolResultPayload = {
  content: Array<RpcClientToolResultBlock>;
  is_error?: boolean | undefined;
};

export type RpcClientToolResultParams = RpcClientToolResultPayload & {
  operation_id: string;
  id: string;
};

export type RpcHistoryPageParams = {
  before?: number | undefined;
  before_id?: string | undefined;
  after_id?: string | undefined;
  max_bytes?: number | undefined;
};

export type RpcOutgoingFrame = {
  id: number;
  method: string;
  params: Record<string, JsonValue>;
};

export type RpcWorkspaceHooks = {
  keepAwake: () => () => void;
  sync: () => Promise<void> | void;
  onSyncError?: ((error: unknown) => void) | undefined;
};

export type RpcExitInfo = {
  exitCode: number | null;
  signalCode: number | NodeJS.Signals | null;
};

export type SetMcpServersResult = {
  applied: Array<TrustedMcpServer>;
  rejected: Array<RejectedMcpServer>;
};

export type AxonRpcClientOptions = {
  axonBin?: string | undefined;
  cwd: string;
  resume?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  readOnly?: boolean | undefined;
  args?: ReadonlyArray<string> | undefined;
  env?: Record<string, string | undefined> | undefined;
  trustedMcpUrls?: ReadonlyArray<string> | undefined;
  conversationId?: string | undefined;
  abortTracker?: AbortTracker | undefined;
  workspace?: RpcWorkspaceHooks | undefined;
  onClientToolCall?:
    | ((
        call: RpcClientToolCallNotification,
        signal: AbortSignal,
      ) => Promise<RpcClientToolResultPayload> | RpcClientToolResultPayload)
    | undefined;
  onEvent?: ((notification: RpcNotification) => void) | undefined;
  onOutgoingFrame?: ((frame: RpcOutgoingFrame) => void) | undefined;
  shutdownTimeoutMs?: number | undefined;
};

export class AxonRpcProtocolError extends Error {
  readonly code: string;
  readonly rpcMessage: string;
  readonly supportedVersions: Array<number> | undefined;
  readonly requestId: number | null;

  constructor(payload: RpcErrorPayload, requestId: number | null) {
    super(`${payload.code}: ${payload.message}`);
    this.name = "AxonRpcProtocolError";
    this.code = payload.code;
    this.rpcMessage = payload.message;
    this.supportedVersions = payload.supported_versions;
    this.requestId = requestId;
  }
}

export class AxonRpcTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AxonRpcTransportError";
  }
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

type NotificationWaiter = {
  match: (notification: RpcNotification) => boolean;
  resolve: (notification: RpcNotification) => void;
  reject: (error: Error) => void;
};

const MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3000;
const SIGKILL_GRACE_MS = 1500;
const MAX_REMEMBERED_OPERATIONS = 64;

const noop = () => {};

function isNotificationType<T extends RpcNotification["type"]>(
  notification: RpcNotification,
  type: T,
): notification is Extract<RpcNotification, { type: T }> {
  return notification.type === type;
}

function isCoreEventKind<K extends RpcCoreEventNotification["kind"]>(
  notification: RpcNotification,
  kind: K,
): notification is Extract<RpcCoreEventNotification, { kind: K }> {
  return notification.type === "event" && notification.kind === kind;
}

function isForbiddenChildEnv(key: string, value: string): boolean {
  const upper = key.toUpperCase();
  if (
    upper === "SOMA_TOKEN" ||
    upper === "SOMA_URL" ||
    upper === "SOMA_HOST" ||
    upper.startsWith("SOMA_")
  ) {
    return true;
  }
  if (
    /(^|_)(PRIVATE_KEY|PRIV_KEY|SSH_KEY|USER_KEY|SIGNING_KEY|PGP_KEY|GPG_KEY)(_|$)/.test(
      upper,
    )
  ) {
    return true;
  }
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|-----BEGIN PGP PRIVATE KEY BLOCK-----/.test(
    value,
  );
}

function buildRpcChildEnv(
  overrides: Record<string, string | undefined> | undefined,
): Record<string, string> {
  const merged = new Map<string, string>();
  const inherited = new Set(["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR"]);
  for (const [key, value] of Object.entries(process.env)) {
    if (
      inherited.has(key) &&
      value !== undefined &&
      !isForbiddenChildEnv(key, value)
    ) {
      merged.set(key, value);
    }
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined || isForbiddenChildEnv(key, value)) {
        merged.delete(key);
      } else {
        merged.set(key, value);
      }
    }
  }
  return Object.fromEntries(merged);
}

function buildCliArgs(options: AxonRpcClientOptions): Array<string> {
  const args = ["rpc"];
  if (options.readOnly === true) {
    args.push("--ro");
  } else if (options.readOnly === false) {
    args.push("--ro=false");
  }
  if (options.resume !== undefined) {
    args.push("--resume", options.resume);
  }
  if (options.model !== undefined) {
    args.push("--model", options.model);
  }
  if (options.effort !== undefined) {
    args.push("--effort", options.effort);
  }
  if (options.args) {
    args.push(...options.args);
  }
  return args;
}

function omitUndefined(
  value: Record<string, JsonValue | undefined>,
): RpcOutgoingFrame["params"] {
  const entries: Array<[string, JsonValue]> = [];
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      entries.push([key, entry]);
    }
  }
  return Object.fromEntries(entries);
}

function cleanStartupConfig(
  config: RpcStartupConfig,
): Record<string, JsonValue> {
  return omitUndefined({
    storage_dir: config.storage_dir,
    scripted_model: config.scripted_model
      ? {
          replies: config.scripted_model.replies.map((reply) =>
            omitUndefined({
              blocks: reply.blocks,
              usage: reply.usage,
            }),
          ),
        }
      : undefined,
    soma: config.soma,
    models: config.models,
    default_model: config.default_model,
    default_thinking: config.default_thinking,
    host: config.host
      ? omitUndefined({
          system: config.host.system,
          sections: config.host.sections,
        })
      : undefined,
    guest: config.guest,
  });
}

function parseErrorPayload(raw: unknown): RpcErrorPayload {
  const parsed = errorPayloadSchema.safeParse(raw);
  return parsed.success
    ? parsed.data
    : { code: "unknown_error", message: "Unknown RPC error" };
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export class AxonRpcClient {
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private readonly options: AxonRpcClientOptions;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<
    (notification: RpcNotification) => void
  >();
  private readonly waiters = new Set<NotificationWaiter>();
  private readonly activeClientCalls = new Map<string, AbortController>();
  private readonly activeToolHolds = new Map<string, () => void>();
  private readonly pendingSyncs = new Set<Promise<void>>();
  private readonly finishedOperations = new Map<
    string,
    RpcOperationFinishedNotification
  >();
  private readonly exitPromise: Promise<RpcExitInfo>;
  private nextRequestId = 1;
  private greeted = false;
  private shutdownSent = false;
  private closed = false;
  private stdinEnded = false;
  private exitInfo: RpcExitInfo | undefined;
  private stderrBuffer = "";
  private closePromise: Promise<RpcExitInfo> | undefined;

  private constructor(
    proc: Bun.Subprocess<"pipe", "pipe", "pipe">,
    options: AxonRpcClientOptions,
  ) {
    this.proc = proc;
    this.options = options;

    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }

    const stdoutDone = this.readStdout();
    const stderrDone = this.readStderr();

    this.exitPromise = Promise.all([proc.exited, stdoutDone, stderrDone]).then(
      ([exitCode]) => {
        const info: RpcExitInfo = {
          exitCode: exitCode ?? null,
          signalCode: proc.signalCode ?? null,
        };
        this.exitInfo = info;
        this.handleTransportEnded(
          new AxonRpcTransportError(this.describeExit("axon rpc exited", info)),
        );
        return info;
      },
    );
  }

  static spawn(options: AxonRpcClientOptions): AxonRpcClient {
    const bin = options.axonBin ?? "axon";
    const cliArgs = buildCliArgs(options);
    const proc = Bun.spawn([bin, ...cliArgs], {
      cwd: options.cwd,
      env: buildRpcChildEnv(options.env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    return new AxonRpcClient(proc, options);
  }

  get pid(): number {
    return this.proc.pid;
  }

  get stderrText(): string {
    return this.stderrBuffer;
  }

  get isClosed(): boolean {
    return this.closed || this.exitInfo !== undefined;
  }

  waitForExit(): Promise<RpcExitInfo> {
    return this.exitPromise;
  }

  onNotification(
    listener: (notification: RpcNotification) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  waitForNotification<T extends RpcNotification["type"]>(
    type: T,
    predicate?: (
      notification: Extract<RpcNotification, { type: T }>,
    ) => boolean,
    timeoutMs = 15_000,
  ): Promise<Extract<RpcNotification, { type: T }>> {
    return this.waitForMatch(
      type,
      (notification) =>
        isNotificationType(notification, type) &&
        (!predicate || predicate(notification))
          ? notification
          : undefined,
      timeoutMs,
    );
  }

  waitForOperationFinished(
    operationId?: string,
    timeoutMs = 15_000,
  ): Promise<RpcOperationFinishedNotification> {
    if (operationId !== undefined) {
      const alreadyFinished = this.finishedOperations.get(operationId);
      if (alreadyFinished) {
        return Promise.resolve(alreadyFinished);
      }
    }
    return this.waitForNotification(
      "operation_finished",
      operationId === undefined
        ? undefined
        : (msg) => msg.operation_id === operationId,
      timeoutMs,
    );
  }

  waitForEvent<K extends RpcCoreEventNotification["kind"]>(
    kind: K,
    predicate?: (
      event: Extract<RpcCoreEventNotification, { kind: K }>,
    ) => boolean,
    timeoutMs = 15_000,
  ): Promise<Extract<RpcCoreEventNotification, { kind: K }>> {
    return this.waitForMatch(
      `event ${kind}`,
      (notification) =>
        isCoreEventKind(notification, kind) &&
        (!predicate || predicate(notification))
          ? notification
          : undefined,
      timeoutMs,
    );
  }

  private waitForMatch<R>(
    label: string,
    match: (notification: RpcNotification) => R | undefined,
    timeoutMs = 15_000,
  ): Promise<R> {
    if (this.exitInfo !== undefined) {
      return Promise.reject(
        new AxonRpcTransportError(
          this.describeExit(`axon rpc exited before ${label}`, this.exitInfo),
        ),
      );
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(
          new AxonRpcTransportError(
            `Timed out waiting for ${label}${this.stderrSuffix()}`,
          ),
        );
      }, timeoutMs);
      timer.unref();

      const waiter: NotificationWaiter = {
        match: (notification) => match(notification) !== undefined,
        resolve: (notification) => {
          const matched = match(notification);
          if (matched === undefined) {
            return;
          }
          clearTimeout(timer);
          this.waiters.delete(waiter);
          resolve(matched);
        },
        reject: (error) => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          reject(error);
        },
      };

      this.waiters.add(waiter);
    });
  }

  async waitForPendingSyncs(): Promise<void> {
    while (this.pendingSyncs.size > 0) {
      await Promise.allSettled(this.pendingSyncs);
    }
  }

  async hello(
    params: RpcHelloParams = {},
    opts?: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined },
  ): Promise<RpcHelloResult> {
    const timeoutMs = opts?.timeoutMs;
    const signal = opts?.signal;
    if (signal?.aborted) {
      await this.forceKill();
      throw new AxonRpcTransportError("hello aborted before send");
    }

    const requestPromise = this.request(
      "hello",
      {
        version: params.version ?? 1,
        config: params.config ? cleanStartupConfig(params.config) : undefined,
      },
      helloResultSchema,
    );

    const abortGuards: Array<Promise<never>> = [];
    let cleanupAbort = noop;
    let cleanupTimer = noop;

    if (signal) {
      abortGuards.push(
        new Promise((_, reject) => {
          const onAbort = () => {
            void this.forceKill();
            reject(new AxonRpcTransportError("hello aborted by caller"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          cleanupAbort = () => signal.removeEventListener("abort", onAbort);
        }),
      );
    }

    if (timeoutMs !== undefined) {
      abortGuards.push(
        new Promise((_, reject) => {
          const timer = setTimeout(() => {
            void this.forceKill();
            reject(
              new AxonRpcTransportError(`hello timed out after ${timeoutMs}ms`),
            );
          }, timeoutMs);
          timer.unref();
          cleanupTimer = () => clearTimeout(timer);
        }),
      );
    }

    try {
      const result =
        abortGuards.length > 0
          ? await Promise.race([requestPromise, ...abortGuards])
          : await requestPromise;
      this.greeted = true;
      return result;
    } finally {
      cleanupAbort();
      cleanupTimer();
    }
  }

  state(): Promise<RpcState> {
    return this.request("state", {}, stateSchema);
  }

  models(): Promise<RpcModelsResult> {
    return this.request("models", {}, modelsResultSchema);
  }

  prompt(params: RpcPromptParams): Promise<RpcPromptResult> {
    return this.request("prompt", params, promptResultSchema);
  }

  steer(params: RpcSteerParams): Promise<RpcQueueResult> {
    return this.request("steer", params, queueResultSchema);
  }

  followUp(params: RpcFollowUpParams): Promise<RpcQueueResult> {
    return this.request("follow_up", params, queueResultSchema);
  }

  appendEntry(params: RpcAppendEntryParams): Promise<RpcAppendEntryResult> {
    return this.request("append_entry", params, appendEntryResultSchema);
  }

  continue(): Promise<RpcOperationResult> {
    return this.request("continue", {}, operationResultSchema);
  }

  abort(operationId: string): Promise<Record<string, never>> {
    if (this.options.abortTracker && this.options.conversationId) {
      this.options.abortTracker.recordAbortRequested(
        this.options.conversationId,
        operationId,
      );
    }
    return this.request(
      "abort",
      { operation_id: operationId },
      emptyResultSchema,
    );
  }

  takeQueued(operationId: string): Promise<RpcTakeQueuedResult> {
    return this.request(
      "take_queued",
      { operation_id: operationId },
      takeQueuedResultSchema,
    );
  }

  setModel(model: string): Promise<RpcSetModelResult> {
    return this.request("set_model", { model }, setModelResultSchema);
  }

  setThinking(thinking: string): Promise<RpcSetThinkingResult> {
    return this.request("set_thinking", { thinking }, setThinkingResultSchema);
  }

  setReadOnly(readOnly: boolean): Promise<RpcSetReadOnlyResult> {
    return this.request(
      "set_read_only",
      { read_only: readOnly },
      setReadOnlyResultSchema,
    );
  }

  compact(instructions?: string): Promise<RpcOperationResult> {
    return this.request("compact", { instructions }, operationResultSchema);
  }

  answer(params: {
    question_id: string;
    selected?: Array<number> | undefined;
    text?: string | undefined;
  }): Promise<Record<string, never>> {
    return this.request("answer", params, emptyResultSchema);
  }

  dismiss(questionId: string): Promise<Record<string, never>> {
    return this.request(
      "dismiss",
      { question_id: questionId },
      emptyResultSchema,
    );
  }

  back(questionId: string): Promise<Record<string, never>> {
    return this.request("back", { question_id: questionId }, emptyResultSchema);
  }

  setSections(
    sections: ReadonlyArray<RpcHostSection>,
  ): Promise<Record<string, never>> {
    return this.request(
      "set_sections",
      {
        sections: sections.map((section) => ({
          name: section.name,
          text: section.text,
        })),
      },
      emptyResultSchema,
    );
  }

  setTools(params: RpcSetToolsParams): Promise<Record<string, never>> {
    return this.request(
      "set_tools",
      {
        builtins: [...params.builtins],
        tools: params.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          read_only: tool.read_only,
        })),
      },
      emptyResultSchema,
    );
  }

  async setMcpServers(
    servers: ReadonlyArray<McpServerInput>,
    trustedUrls?: ReadonlyArray<string>,
  ): Promise<SetMcpServersResult> {
    const allowlist = trustedUrls ?? this.options.trustedMcpUrls ?? [];
    const { trusted, rejected } = filterTrustedMcpServers(servers, allowlist);
    await this.request(
      "set_mcp_servers",
      {
        servers: trusted.map((server) => omitUndefined(server)),
      },
      emptyResultSchema,
    );
    return { applied: trusted, rejected };
  }

  clientToolResult(
    params: RpcClientToolResultParams,
  ): Promise<Record<string, never>> {
    return this.request("client_tool_result", params, emptyResultSchema);
  }

  historyPage(
    params: RpcHistoryPageParams = {},
  ): Promise<RpcHistoryPageResult> {
    return this.request("history_page", params, historyPageResultSchema);
  }

  async shutdown(): Promise<void> {
    this.shutdownSent = true;
    await this.request("shutdown", {}, emptyResultSchema);
  }

  close(opts?: { timeoutMs?: number | undefined }): Promise<RpcExitInfo> {
    if (this.closePromise) {
      return this.closePromise;
    }

    const timeoutMs =
      opts?.timeoutMs ??
      this.options.shutdownTimeoutMs ??
      DEFAULT_SHUTDOWN_TIMEOUT_MS;

    this.closePromise = (async () => {
      this.closed = true;
      this.abortAllClientCalls();

      if (this.exitInfo !== undefined) {
        this.releaseAllToolHolds();
        return this.exitInfo;
      }

      if (this.greeted && !this.shutdownSent && !this.stdinEnded) {
        try {
          await Promise.race([this.shutdown(), waitMs(timeoutMs)]);
        } catch {}
      }

      this.endStdin();

      const exited = await Promise.race([
        this.exitPromise,
        waitMs(timeoutMs).then(() => undefined),
      ]);

      if (exited !== undefined) {
        this.releaseAllToolHolds();
        return exited;
      }

      await this.forceKill();
      const finalInfo = await this.exitPromise;
      this.releaseAllToolHolds();
      return finalInfo;
    })();

    return this.closePromise;
  }

  private async forceKill(): Promise<void> {
    this.closed = true;
    this.abortAllClientCalls();
    this.releaseAllToolHolds();
    this.endStdin();

    if (this.exitInfo !== undefined) {
      return;
    }

    try {
      this.proc.kill("SIGTERM");
    } catch {}

    const terminated = await Promise.race([
      this.exitPromise,
      waitMs(SIGKILL_GRACE_MS).then(() => undefined),
    ]);

    if (terminated === undefined && this.exitInfo === undefined) {
      try {
        this.proc.kill("SIGKILL");
      } catch {}
      await this.exitPromise;
    }
  }

  private endStdin(): void {
    if (this.stdinEnded) {
      return;
    }
    this.stdinEnded = true;
    try {
      void this.proc.stdin.end();
    } catch {}
  }

  private request<T>(
    method: string,
    params: Record<string, JsonValue | undefined>,
    schema: z.ZodType<T>,
  ): Promise<T> {
    if (this.exitInfo !== undefined) {
      return Promise.reject(
        new AxonRpcTransportError(
          this.describeExit(
            `Cannot send ${method}: axon rpc already exited`,
            this.exitInfo,
          ),
        ),
      );
    }
    if (this.stdinEnded) {
      return Promise.reject(
        new AxonRpcTransportError(`Cannot send ${method}: RPC stdin is closed`),
      );
    }

    const id = this.nextRequestId++;
    if (id > Number.MAX_SAFE_INTEGER) {
      return Promise.reject(
        new AxonRpcTransportError("RPC request ID limit exceeded"),
      );
    }

    const frame: RpcOutgoingFrame = {
      id,
      method,
      params: omitUndefined(params),
    };
    this.options.onOutgoingFrame?.(frame);

    const line = `${JSON.stringify(frame)}\n`;

    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (raw) => {
          try {
            resolve(schema.parse(raw));
          } catch (error: unknown) {
            reject(
              new AxonRpcTransportError(
                `Invalid ${method} response: ${String(error)}`,
              ),
            );
          }
        },
        reject,
      });

      try {
        void this.proc.stdin.write(line);
      } catch (error: unknown) {
        this.pending.delete(id);
        reject(
          new AxonRpcTransportError(
            `Failed writing ${method} frame: ${String(error)}`,
          ),
        );
      }
    });
  }

  private async readStdout(): Promise<void> {
    const reader = this.proc.stdout.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let pendingBytes: Uint8Array = new Uint8Array(0);

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value.byteLength === 0) {
          continue;
        }

        const combined = new Uint8Array(
          pendingBytes.byteLength + value.byteLength,
        );
        combined.set(pendingBytes, 0);
        combined.set(value, pendingBytes.byteLength);

        let start = 0;
        for (let i = 0; i < combined.byteLength; i++) {
          if (combined[i] === 0x0a) {
            let end = i;
            if (end > start && combined[end - 1] === 0x0d) {
              end -= 1;
            }
            const line = decoder.decode(combined.subarray(start, end));
            if (line.length > 0) {
              this.handleLine(line);
            }
            start = i + 1;
          }
        }

        pendingBytes = combined.subarray(start);
      }
    } catch (error: unknown) {
      this.handleTransportEnded(
        new AxonRpcTransportError(`RPC stdout read error: ${String(error)}`),
      );
    } finally {
      reader.releaseLock();
    }
  }

  private async readStderr(): Promise<void> {
    const reader = this.proc.stderr.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        const chunk = decoder.decode(value, { stream: true });
        if (chunk.length > 0) {
          this.stderrBuffer += chunk;
          if (this.stderrBuffer.length > MAX_STDERR_BYTES) {
            this.stderrBuffer = this.stderrBuffer.slice(-MAX_STDERR_BYTES);
          }
        }
      }
      const tail = decoder.decode();
      if (tail.length > 0) {
        this.stderrBuffer += tail;
        if (this.stderrBuffer.length > MAX_STDERR_BYTES) {
          this.stderrBuffer = this.stderrBuffer.slice(-MAX_STDERR_BYTES);
        }
      }
    } catch {
    } finally {
      reader.releaseLock();
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.handleTransportEnded(
        new AxonRpcTransportError(`Invalid JSON frame from axon rpc: ${line}`),
      );
      return;
    }

    if (!Predicate.isObject(parsed)) {
      return;
    }

    if (
      Predicate.hasProperty(parsed, "type") &&
      Predicate.isString(parsed.type)
    ) {
      const parsedNotification = notificationSchema.safeParse(parsed);
      if (parsedNotification.success) {
        this.handleNotification(parsedNotification.data);
      }
      return;
    }

    if (Predicate.hasProperty(parsed, "id")) {
      const rawId = parsed.id;
      const id = Predicate.isNumber(rawId) ? rawId : null;
      if (id === null) {
        if (Predicate.hasProperty(parsed, "error")) {
          const err = new AxonRpcProtocolError(
            parseErrorPayload(parsed.error),
            null,
          );
          this.handleTransportEnded(err);
        }
        return;
      }

      const pending = this.pending.get(id);
      if (!pending) {
        return;
      }
      this.pending.delete(id);

      if (
        Predicate.hasProperty(parsed, "error") &&
        parsed.error !== undefined
      ) {
        pending.reject(
          new AxonRpcProtocolError(parseErrorPayload(parsed.error), id),
        );
      } else {
        pending.resolve(
          Predicate.hasProperty(parsed, "result") ? parsed.result : {},
        );
      }
      return;
    }
  }

  private handleNotification(notification: RpcNotification): void {
    if (notification.type === "operation_started") {
      if (
        this.options.abortTracker &&
        this.options.conversationId &&
        (notification.kind === "prompt" || notification.kind === "continuation")
      ) {
        this.options.abortTracker.recordRunStarted(
          this.options.conversationId,
          notification.operation_id,
        );
      }
    } else if (notification.type === "operation_finished") {
      this.releaseAllToolHolds();
      this.finishedOperations.set(notification.operation_id, notification);
      if (this.finishedOperations.size > MAX_REMEMBERED_OPERATIONS) {
        const oldest = this.finishedOperations.keys().next().value;
        if (oldest !== undefined) {
          this.finishedOperations.delete(oldest);
        }
      }
      if (this.options.abortTracker && this.options.conversationId) {
        this.options.abortTracker.recordOperationFinished(
          this.options.conversationId,
          notification.outcome,
          notification.operation_id,
        );
      }
    } else if (
      notification.type === "event" &&
      notification.source === "root"
    ) {
      this.handleWorkspaceEvent(notification);
    } else if (notification.type === "client_tool_call") {
      this.dispatchClientToolCall(notification);
    } else if (notification.type === "client_tool_cancelled") {
      const controller = this.activeClientCalls.get(notification.id);
      if (controller) {
        this.activeClientCalls.delete(notification.id);
        controller.abort(new Error("Client tool call cancelled"));
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(notification);
      } catch {}
    }

    for (const waiter of Array.from(this.waiters)) {
      if (waiter.match(notification)) {
        waiter.resolve(notification);
      }
    }
  }

  private handleWorkspaceEvent(notification: RpcCoreEventNotification): void {
    const workspace = this.options.workspace;
    if (!workspace) {
      return;
    }

    if (notification.kind === "tool_start") {
      const callId = notification.data.call?.call_id;
      if (callId) {
        const previous = this.activeToolHolds.get(callId);
        if (previous) {
          previous();
        }
        this.activeToolHolds.set(callId, workspace.keepAwake());
      }
      return;
    }

    if (notification.kind === "tool_end") {
      const call = notification.data.call;
      const callId = call?.call_id;
      if (callId) {
        const release = this.activeToolHolds.get(callId);
        if (release) {
          this.activeToolHolds.delete(callId);
          release();
        }
      }

      if (call && FILE_CHANGING_GUEST_TOOLS.has(call.name)) {
        const syncTask = Promise.resolve()
          .then(() => workspace.sync())
          .catch((error: unknown) => {
            workspace.onSyncError?.(error);
          })
          .finally(() => {
            this.pendingSyncs.delete(syncTask);
          });
        this.pendingSyncs.add(syncTask);
      }
    }
  }

  private dispatchClientToolCall(call: RpcClientToolCallNotification): void {
    const handler = this.options.onClientToolCall;
    if (!handler) {
      void this.sendClientToolResultSafe({
        operation_id: call.operation_id,
        id: call.id,
        content: [
          {
            type: "text",
            text: `No client tool handler registered for ${call.name}`,
          },
        ],
        is_error: true,
      });
      return;
    }

    const controller = new AbortController();
    this.activeClientCalls.set(call.id, controller);

    void Promise.resolve()
      .then(() => handler(call, controller.signal))
      .then(
        (result) => {
          if (controller.signal.aborted || this.isClosed) {
            return;
          }
          this.activeClientCalls.delete(call.id);
          return this.sendClientToolResultSafe({
            operation_id: call.operation_id,
            id: call.id,
            content: result.content,
            ...(result.is_error !== undefined && { is_error: result.is_error }),
          });
        },
        (error: unknown) => {
          if (controller.signal.aborted || this.isClosed) {
            return;
          }
          this.activeClientCalls.delete(call.id);
          const message = Predicate.isError(error)
            ? error.message
            : String(error);
          return this.sendClientToolResultSafe({
            operation_id: call.operation_id,
            id: call.id,
            content: [{ type: "text", text: message }],
            is_error: true,
          });
        },
      );
  }

  private async sendClientToolResultSafe(
    params: RpcClientToolResultParams,
  ): Promise<void> {
    if (this.isClosed || this.stdinEnded) {
      return;
    }
    try {
      await this.clientToolResult(params);
    } catch (error: unknown) {
      if (
        Predicate.isObject(error) &&
        Predicate.hasProperty(error, "code") &&
        error.code === "stale_tool_call"
      ) {
        return;
      }
    }
  }

  private abortAllClientCalls(): void {
    for (const controller of this.activeClientCalls.values()) {
      controller.abort(new Error("RPC transport closed"));
    }
    this.activeClientCalls.clear();
  }

  private releaseAllToolHolds(): void {
    for (const release of this.activeToolHolds.values()) {
      try {
        release();
      } catch {}
    }
    this.activeToolHolds.clear();
  }

  private handleTransportEnded(error: Error): void {
    this.abortAllClientCalls();
    this.releaseAllToolHolds();

    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();

    for (const waiter of this.waiters) {
      waiter.reject(error);
    }
    this.waiters.clear();
  }

  private stderrSuffix(): string {
    const trimmed = this.stderrBuffer.trim();
    return trimmed ? ` (stderr: ${trimmed})` : "";
  }

  private describeExit(prefix: string, info: RpcExitInfo): string {
    return `${prefix} (code=${info.exitCode}, signal=${info.signalCode})${this.stderrSuffix()}`;
  }
}
