import type { Subprocess } from "bun";
import { z } from "zod";

export type BrokerProcess = Subprocess<"pipe", "pipe", "pipe">;
const rpcErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  reason: z.string().optional(),
});
export type RpcErrorData = z.infer<typeof rpcErrorSchema>;
export class BrokerError extends Error {
  override readonly name: string = "BrokerError";
  constructor(
    readonly code: string,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}
export class StaleQuestionError extends BrokerError {
  override readonly name: string = "StaleQuestionError";
  constructor(
    readonly question_id: string,
    message: string,
    reason?: string,
  ) {
    super("stale_question", message, reason);
  }
}
const offsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
const pendingQuestionSchema = z.object({
  type: z.literal("question"),
  operation_id: z.string(),
  question_id: z.string(),
  header: z.string(),
  question: z.string(),
  choices: z.array(z.object({ label: z.string(), description: z.string() })),
  multi: z.boolean(),
  step: offsetSchema.optional(),
  steps: offsetSchema.optional(),
  back: z.boolean().optional(),
  previous: z
    .intersection(
      z.union([
        z.object({ selected: z.array(offsetSchema) }),
        z.object({ text: z.string() }),
      ]),
      z.object({ notes: z.record(z.string(), z.string()).optional() }),
    )
    .optional(),
});
export type PendingQuestion = z.infer<typeof pendingQuestionSchema>;
const settledSchema = z.object({
  operation_id: z.string(),
  key: z.string().optional(),
  final_operation_id: z.string(),
  outcome: z.enum(["completed", "aborted", "failed"]),
  error: rpcErrorSchema.optional(),
  assistant_offset: offsetSchema.optional(),
});
export type Settled = z.infer<typeof settledSchema>;
const usageSchema = z.object({
  input: z.number(),
  output: z.number(),
  cache_read: z.number(),
  cache_write: z.number(),
  reasoning: z.number(),
  cost: z.number(),
});
export type Usage = z.infer<typeof usageSchema>;
const messageBlockSchema = z.union([
  z.object({ type: z.enum(["text", "thinking"]), text: z.string() }),
  z.object({
    type: z.literal("tool_call"),
    call_id: z.string(),
    name: z.string(),
    args: z.unknown(),
  }),
  z.object({ type: z.literal("image"), mime: z.string(), blob: z.string() }),
]);
export type MessageBlock = z.infer<typeof messageBlockSchema>;
const liveReplySchema = z.object({
  text: z.string(),
  thinking: z.string(),
  streaming_calls: z.array(z.string()),
  running_calls: z.array(
    z.object({
      call: messageBlockSchema.nullable(),
      parent_call_id: z.string(),
    }),
  ),
  truncated: z.boolean(),
});
export type LiveReply = z.infer<typeof liveReplySchema>;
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
  live: liveReplySchema.nullable(),
  pending_questions: z.array(pendingQuestionSchema),
  settled: settledSchema.nullable(),
});
export type BrokerState = z.infer<typeof stateSchema>;
const helloSchema = z.object({
  version: z.literal(1),
  state: stateSchema,
  warnings: z.array(z.string()),
  driver: z.string(),
});
export type HelloResult = z.infer<typeof helloSchema>;
const promptSchema = z.union([
  z.object({ operation_id: z.string() }),
  z.object({ duplicate: z.literal(true), entry_id: z.string() }),
]);
export type PromptResult = z.infer<typeof promptSchema>;
const answerSchema = z.object({
  question_id: z.string(),
  reason: z.literal("answered"),
  duplicate: z.boolean(),
});
export type AnswerResult = z.infer<typeof answerSchema>;
const historySchema = z.object({
  entries: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      off: offsetSchema,
      end: offsetSchema,
      message: z
        .object({ role: z.string(), blocks: z.array(messageBlockSchema) })
        .optional(),
    }),
  ),
  start: offsetSchema,
  has_more: z.boolean(),
});
const frameSchema = z.object({
  id: offsetSchema.nullable().optional(),
  type: z.string().optional(),
  error: rpcErrorSchema.optional(),
  result: z.unknown().optional(),
});
interface HistoryParams {
  max_bytes: number;
  before?: number;
}
type RequestParams =
  | { version: 1 }
  | { text: string; key: string }
  | { question_id: string; selected: Array<number> }
  | { max_bytes: number; before?: number }
  | Record<string, never>;
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  questionId?: string;
}
const MAX_FRAME = 64 * 1024 * 1024;
function decode<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new BrokerError("invalid_frame", "Invalid RPC payload");
  }
  return parsed.data;
}
export class Broker {
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private handshake: Promise<HelloResult> | undefined;
  private failure: Error | undefined;
  private closing: Promise<void> | undefined;
  private readonly reading: Promise<void>;
  private readonly draining: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  constructor(private readonly process: BrokerProcess) {
    this.reading = this.readOutput().catch((error: unknown) =>
      this.fail(error),
    );
    this.draining = this.drainErrors().catch((error: unknown) =>
      this.fail(error),
    );
  }
  hello(): Promise<HelloResult> {
    this.handshake ??= this.request("hello", { version: 1 }, helloSchema);
    return this.handshake;
  }
  async state(): Promise<BrokerState> {
    await this.hello();
    return this.request("state", {}, stateSchema);
  }
  async prompt(text: string, key: string): Promise<PromptResult> {
    await this.hello();
    return this.request("prompt", { text, key }, promptSchema);
  }
  async answer(
    question_id: string,
    selected: Array<number>,
  ): Promise<AnswerResult> {
    await this.hello();
    return this.request(
      "answer",
      { question_id, selected },
      answerSchema,
      question_id,
    );
  }
  async summary(settled: Settled): Promise<string | null> {
    const offset = settled.assistant_offset;
    if (offset === undefined) {
      return null;
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new BrokerError(
        "invalid_offset",
        "Invalid settled assistant_offset",
      );
    }
    await this.hello();
    let before: number | undefined;
    for (;;) {
      const params: HistoryParams = {
        max_bytes: 262_144,
      };
      if (before !== undefined) {
        params.before = before;
      }
      const page = await this.request("history_page", params, historySchema);
      const entry = page.entries.find((candidate) => candidate.off === offset);
      if (entry !== undefined) {
        if (entry.kind !== "message" || entry.message?.role !== "assistant") {
          break;
        }
        return entry.message.blocks
          .filter(
            (block): block is { type: "text"; text: string } =>
              block.type === "text",
          )
          .map((block) => block.text)
          .join("");
      }
      if (!page.has_more || page.start <= offset) {
        break;
      }
      if (before !== undefined && page.start >= before) {
        throw new BrokerError(
          "invalid_frame",
          "History cursor did not advance",
        );
      }
      before = page.start;
    }
    throw new BrokerError(
      "summary_not_found",
      `No retained assistant entry at offset ${offset}`,
    );
  }
  close(): Promise<void> {
    this.closing ??= this.detach();
    return this.closing;
  }
  private async detach(): Promise<void> {
    this.fail(new BrokerError("closed", "Broker connection closed"));
    const timer = setTimeout(() => this.process.kill(), 2000);
    try {
      await this.process.stdin.end();
      await this.process.exited;
      await Promise.all([this.reading, this.draining]);
    } finally {
      clearTimeout(timer);
    }
  }
  private request<T>(
    method: string,
    params: RequestParams,
    schema: z.ZodType<T>,
    questionId?: string,
  ): Promise<T> {
    if (this.failure !== undefined) {
      return Promise.reject(this.failure);
    }
    if (this.nextId >= Number.MAX_SAFE_INTEGER) {
      return Promise.reject(
        new BrokerError("request_id_exhausted", "RPC request IDs exhausted"),
      );
    }
    const id = ++this.nextId;
    const line = JSON.stringify({ id, method, params }) + "\n";
    if (Buffer.byteLength(line) - 1 > MAX_FRAME) {
      return Promise.reject(
        new BrokerError("invalid_frame", "RPC request exceeds 64 MiB"),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        resolve: (value) => {
          try {
            resolve(decode(schema, value));
          } catch (error: unknown) {
            reject(error);
          }
        },
        reject,
      };
      if (questionId !== undefined) {
        pending.questionId = questionId;
      }
      this.pending.set(id, pending);
      this.writes = this.writes
        .then(async () => {
          if (this.failure !== undefined) {
            return;
          }
          await this.process.stdin.write(line);
          await this.process.stdin.flush();
        })
        .catch((error: unknown) => this.fail(error));
    });
  }
  private fail(error: unknown): void {
    this.failure ??= error instanceof Error ? error : new Error(String(error));
    for (const pending of this.pending.values()) {
      pending.reject(this.failure);
    }
    this.pending.clear();
  }
  private async drainErrors(): Promise<void> {
    const reader = this.process.stderr.getReader();
    try {
      for (;;) {
        const { done } = await reader.read();
        if (done) {
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
  private async readOutput(): Promise<void> {
    const reader = this.process.stdout.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let fragments: Array<Uint8Array> = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        let from = 0;
        for (let i = 0; i < value.length; i++) {
          if (value[i] !== 10) {
            continue;
          }
          const part = value.subarray(from, i);
          size += part.length;
          if (size > MAX_FRAME) {
            throw new BrokerError("invalid_frame", "RPC frame exceeds 64 MiB");
          }
          fragments.push(part);
          this.receive(decoder.decode(Buffer.concat(fragments, size)));
          fragments = [];
          size = 0;
          from = i + 1;
        }
        if (from < value.length) {
          const part = value.slice(from);
          fragments.push(part);
          size += part.length;
          if (size > MAX_FRAME) {
            throw new BrokerError("invalid_frame", "RPC frame exceeds 64 MiB");
          }
        }
      }
      if (size !== 0) {
        throw new BrokerError("invalid_frame", "Incomplete RPC frame at EOF");
      }
      throw new BrokerError("disconnected", "glia broker RPC output closed");
    } finally {
      reader.releaseLock();
    }
  }
  private receive(line: string): void {
    const frame: unknown = JSON.parse(line);
    const data = decode(frameSchema, frame);
    if (!("id" in data)) {
      if (data.type === undefined) {
        throw new BrokerError("invalid_frame", "Missing frame type");
      }
      return;
    }
    const { id, error } = data;
    if (id === null && error !== undefined) {
      throw new BrokerError(error.code, error.message, error.reason);
    }
    if (typeof id !== "number") {
      throw new BrokerError("invalid_frame", "Unknown RPC response ID");
    }
    const pending = this.pending.get(id);
    if (pending === undefined) {
      throw new BrokerError("invalid_frame", "Unknown RPC response ID");
    }
    if ((error === undefined) === !("result" in data)) {
      throw new BrokerError(
        "invalid_frame",
        "Expected exactly one result or error",
      );
    }
    this.pending.delete(id);
    if (error !== undefined) {
      pending.reject(
        error.code === "stale_question"
          ? new StaleQuestionError(
              pending.questionId ?? "",
              error.message,
              error.reason,
            )
          : new BrokerError(error.code, error.message, error.reason),
      );
    } else {
      pending.resolve(data.result);
    }
  }
}
