import { Schema } from "effect";
import {
  decodeArtifact,
  verifyBundle,
  wireArtifact,
  WireBundle,
} from "./bundle";
import type { SessionBundle } from "./bundle";
import { SessionError } from "./index";
import type { Attachment, SessionRecord } from "./index";
import { boundedBody, BodyLimitError } from "./transport";

const Upload = Schema.Struct({
  requestId: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(256),
  ),
  routeId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  bundle: WireBundle,
});
import { RpcFrame } from "./protocol";
export interface SessionHandlers {
  start(
    workspace: string,
    requestId: string,
    bundle: SessionBundle,
    routeId: string,
  ): Promise<SessionRecord>;
  export(workspace: string, signal?: AbortSignal): Promise<SessionBundle>;
  attach(
    workspace: string,
    send: (frame: RpcFrame) => boolean,
    close: () => void,
  ): Attachment;
}
function problem(error: unknown): Response {
  const code =
    error instanceof SessionError
      ? error.code
      : error instanceof BodyLimitError
        ? "too_large"
        : "unavailable";
  const status =
    code === "too_large"
      ? 413
      : code === "not_found"
        ? 404
        : [
              "conflict",
              "attached",
              "busy",
              "recovery_required",
              "interrupted_import",
            ].includes(code)
          ? 409
          : code === "invalid_request"
            ? 400
            : 503;
  return Response.json(
    { error: code },
    { status, headers: { "cache-control": "no-store" } },
  );
}

export function sessionHttp(
  sessions: SessionHandlers,
  maxBytes = 64 * 1024 * 1024,
) {
  return {
    async upload(workspace: string, request: Request): Promise<Response> {
      let input: typeof Upload.Type;
      try {
        input = Schema.decodeUnknownSync(Upload)(
          JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(
              await boundedBody(request, maxBytes),
            ),
          ),
        );
      } catch (error) {
        return error instanceof BodyLimitError
          ? problem(error)
          : problem(new SessionError("invalid_request", "Invalid upload"));
      }
      let bundle: SessionBundle;
      try {
        bundle = {
          ...input.bundle,
          git: decodeArtifact(input.bundle.git),
          sessions: input.bundle.sessions
            ? decodeArtifact(input.bundle.sessions)
            : undefined,
        };
        verifyBundle(bundle);
      } catch {
        return problem(
          new SessionError("invalid_request", "Invalid artifacts"),
        );
      }
      try {
        return Response.json(
          await sessions.start(
            workspace,
            input.requestId,
            bundle,
            input.routeId,
          ),
          { headers: { "cache-control": "no-store" } },
        );
      } catch (error) {
        return problem(error);
      }
    },
    async export(workspace: string, request: Request): Promise<Response> {
      try {
        const bundle = await sessions.export(workspace, request.signal);
        const body = JSON.stringify({
          ...bundle,
          git: wireArtifact(bundle.git),
          sessions: bundle.sessions ? wireArtifact(bundle.sessions) : undefined,
        });
        if (Buffer.byteLength(body) > maxBytes) {
          throw new BodyLimitError("Export exceeds limit");
        }
        return new Response(body, {
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
        });
      } catch (error) {
        return problem(error);
      }
    },
  };
}

export interface SessionSocket {
  send(text: string): boolean;
  close(code: number, reason: string): void;
  readonly bufferedAmount: number;
}
export function sessionSocket(
  sessions: Pick<SessionHandlers, "attach">,
  workspace: string,
  socket: SessionSocket,
  maxBytes = 64 * 1024 * 1024,
) {
  let attachment: Attachment | undefined,
    closed = false,
    queued = 0,
    pending = 0;
  let tail = Promise.resolve();
  const close = () => {
    if (!closed) {
      closed = true;
      attachment?.detach();
      try {
        socket.close(1000, "Session detached");
      } catch {}
    }
  };
  try {
    attachment = sessions.attach(
      workspace,
      (frame) => {
        try {
          const text = JSON.stringify(frame),
            size = Buffer.byteLength(text);
          if (size > maxBytes || socket.bufferedAmount + size > maxBytes) {
            return false;
          }
          return socket.send(text);
        } catch {
          return false;
        }
      },
      close,
    );
  } catch (error) {
    closed = true;
    try {
      socket.close(
        1008,
        error instanceof SessionError ? error.code : "Session unavailable",
      );
    } catch {}
    throw error;
  }
  return {
    receive(message: string | Uint8Array): Promise<void> {
      if (closed) {
        return Promise.reject(new SessionError("detached", "Socket closed"));
      }
      const size =
        typeof message === "string"
          ? Buffer.byteLength(message)
          : message.byteLength;
      if (
        typeof message !== "string" ||
        size > maxBytes ||
        queued + size > maxBytes ||
        pending >= 256
      ) {
        close();
        return Promise.reject(
          new SessionError(
            "invalid_request",
            "Socket input exceeds limits or is not text",
          ),
        );
      }
      queued += size;
      pending += 1;
      const task = tail
        .then(async () => {
          if (closed) {
            return;
          }
          let frame: RpcFrame;
          try {
            frame = Schema.decodeUnknownSync(RpcFrame)(JSON.parse(message));
          } catch {
            throw new SessionError(
              "invalid_request",
              "Expected one JSON object per message",
            );
          }
          await attachment.receive(frame);
        })
        .finally(() => {
          queued -= size;
          pending -= 1;
        });
      tail = task.catch(() => {
        close();
      });
      return task;
    },
    detach: close,
  };
}
