import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import type { ExecutionEnv, Result } from "@earendil-works/pi-durable/env";
import { Effect, Schema } from "effect";
import type { Workspaces } from "./workspace";

const MAX_BYTES = 1024 * 1024;
const Text = Schema.String;
const Count = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(MAX_BYTES),
);
const Exec = Schema.Struct({
  command: Text,
  cwd: Schema.optional(Text),
  env: Schema.optional(Schema.Record(Text, Text)),
  timeoutMs: Schema.optional(
    Schema.Int.check(
      Schema.isGreaterThan(0),
      Schema.isLessThanOrEqualTo(3_600_000),
    ),
  ),
});
const Files = Schema.Struct({
  op: Schema.Literals([
    "readText",
    "readBinary",
    "write",
    "append",
    "edit",
    "info",
    "canonicalPath",
    "absolutePath",
    "listDir",
    "mkdir",
    "remove",
  ]),
  path: Text,
  content: Schema.optional(Text),
  encoding: Schema.optional(Schema.Literals(["utf8", "base64"])),
  offset: Schema.optional(Count),
  length: Schema.optional(Count),
  oldText: Schema.optional(Text),
  newText: Schema.optional(Text),
  recursive: Schema.optional(Schema.Boolean),
});

async function body(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) {
    throw new Error("Missing request body");
  }
  const chunks: Array<Uint8Array> = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      length += next.value.length;
      if (length > MAX_BYTES) {
        throw new Error("Request exceeds 1 MiB");
      }
      chunks.push(next.value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function unwrap<T>(result: Result<T, Error>): T {
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}

export function workspaceHttp(
  workspaces: Pick<Workspaces, "env" | "keepAwake" | "sync">,
  trackExecution?: (id: string, execution: Promise<void>) => void,
) {
  return {
    async exec(id: string, request: Request): Promise<Response> {
      let input: typeof Exec.Type;
      try {
        input = Schema.decodeUnknownSync(Exec)(await body(request));
      } catch {
        return Response.json(
          { error: "Invalid exec request" },
          { status: 400 },
        );
      }
      const abort = new AbortController();
      const signal = AbortSignal.any([
        request.signal,
        abort.signal,
        AbortSignal.timeout(input.timeoutMs ?? 60_000),
      ]);
      const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
      const release = workspaces.keepAwake(id);
      const env = workspaces.env(id);
      let active = true;
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (value: unknown) => {
            if (active) {
              controller.enqueue(
                new TextEncoder().encode(`${JSON.stringify(value)}\n`),
              );
            }
          };
          const execution = (async () => {
            try {
              const result = await env.exec(
                input.command,
                {
                  ...(input.cwd !== undefined && { cwd: input.cwd }),
                  ...(input.env !== undefined && { env: input.env }),
                  timeout: (input.timeoutMs ?? 60_000) / 1000,
                  onOutput(text, _context, info) {
                    const bytes = Buffer.from(text);
                    const remaining = MAX_BYTES - sent;
                    if (remaining > 0) {
                      const output = bytes.subarray(0, remaining);
                      sent += output.length;
                      send({
                        type: "output",
                        stream: info.stream,
                        text: output.toString("utf8"),
                      });
                    }
                  },
                },
                context,
              );
              send(
                result.ok
                  ? {
                      type: "exit",
                      ...result.value,
                      truncated: sent >= MAX_BYTES,
                    }
                  : {
                      type: "error",
                      code: result.error.code,
                      message: result.error.message,
                    },
              );
            } catch {
              send({
                type: "error",
                message: "Guest execution failed; outcome may be unknown",
              });
            } finally {
              try {
                await Effect.runPromise(workspaces.sync(id));
              } catch {
                send({
                  type: "error",
                  message: "Workspace persistence failed",
                });
              }
              release();
              if (active) {
                active = false;
                controller.close();
              }
            }
          })();
          trackExecution?.(id, execution);
        },
        cancel() {
          active = false;
          abort.abort();
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "application/x-ndjson",
          "cache-control": "no-store",
        },
      });
    },
    async files(id: string, request: Request): Promise<Response> {
      let input: typeof Files.Type;
      try {
        input = Schema.decodeUnknownSync(Files)(await body(request));
      } catch {
        return Response.json(
          { error: "Invalid files request" },
          { status: 400 },
        );
      }
      const context = withAbortSignal(
        AbortSignal.any([request.signal, AbortSignal.timeout(60_000)]),
        BACKGROUND_CONTEXT,
      );
      const release = workspaces.keepAwake(id);
      const env: ExecutionEnv = workspaces.env(id);
      const p = input.path;
      const content =
        input.encoding === "base64"
          ? Buffer.from(input.content ?? "", "base64")
          : (input.content ?? "");
      let mutated = false;
      let persistenceAttempted = false;
      try {
        let value: unknown;
        switch (input.op) {
          case "readText":
          case "readBinary": {
            const reader = unwrap(
              await env.openBinaryReader(p, undefined, context),
            );
            try {
              const data = unwrap(
                await reader.read(
                  input.offset ?? 0,
                  input.length ?? MAX_BYTES,
                  context,
                ),
              );
              value =
                input.op === "readBinary"
                  ? { base64: Buffer.from(data).toString("base64") }
                  : { text: new TextDecoder().decode(data) };
            } finally {
              await reader.close(BACKGROUND_CONTEXT);
            }
            break;
          }
          case "write":
            mutated = true;
            value = unwrap(await env.writeFile(p, content, context));
            break;
          case "append":
            mutated = true;
            value = unwrap(await env.appendFile(p, content, context));
            break;
          case "edit": {
            if (!input.oldText || input.newText === undefined) {
              return Response.json(
                { error: "edit requires oldText and newText" },
                { status: 400 },
              );
            }
            const info = unwrap(await env.fileInfo(p, context));
            if (info.size > MAX_BYTES) {
              return Response.json(
                { error: "File exceeds edit limit" },
                { status: 413 },
              );
            }
            const text = unwrap(await env.readTextFile(p, context));
            const at = text.indexOf(input.oldText);
            if (at < 0 || text.indexOf(input.oldText, at + 1) >= 0) {
              return Response.json(
                { error: "oldText must match exactly once" },
                { status: 409 },
              );
            }
            mutated = true;
            value = unwrap(
              await env.writeFile(
                p,
                text.slice(0, at) +
                  input.newText +
                  text.slice(at + input.oldText.length),
                context,
              ),
            );
            break;
          }
          case "info":
            value = unwrap(await env.fileInfo(p, context));
            break;
          case "canonicalPath":
            value = unwrap(await env.canonicalPath(p, context));
            break;
          case "absolutePath":
            value = unwrap(await env.absolutePath(p, context));
            break;
          case "listDir": {
            const reader = unwrap(await env.openDirReader(p, context));
            try {
              value = unwrap(await reader.next(1000, context));
            } finally {
              await reader.close(BACKGROUND_CONTEXT);
            }
            break;
          }
          case "mkdir":
            mutated = true;
            value = unwrap(
              await env.createDir(
                p,
                { recursive: input.recursive ?? false },
                context,
              ),
            );
            break;
          case "remove":
            mutated = true;
            value = unwrap(
              await env.remove(
                p,
                { recursive: input.recursive ?? false },
                context,
              ),
            );
            break;
        }
        if (mutated) {
          persistenceAttempted = true;
          await Effect.runPromise(workspaces.sync(id));
        }
        return Response.json({ value: value ?? null });
      } catch {
        if (mutated && !persistenceAttempted) {
          await Effect.runPromise(workspaces.sync(id)).catch(() => {});
        }
        return Response.json(
          { error: "Guest file operation failed" },
          { status: 502 },
        );
      } finally {
        release();
      }
    },
  };
}
