import { z } from "zod";
import { JobError } from "./controller";
import type { JobController } from "./controller";

async function body(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) {
    throw new JobError("Missing body", 400);
  }
  const chunks: Array<Uint8Array> = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      length += next.value.length;
      if (length > 1024 * 1024) {
        throw new JobError("Request exceeds 1 MiB", 413);
      }
      chunks.push(next.value);
    }
    try {
      return z.json().parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      throw new JobError("Invalid JSON", 400);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function jobsHttp(jobs: JobController) {
  return {
    async fetch(
      owner: string,
      request: Request,
    ): Promise<Response | undefined> {
      const url = new URL(request.url);
      const match =
        /^\/v1\/jobs\/([A-Za-z0-9_-]{1,128})(?:\/(history|messages|answers|retry|stop))?$/.exec(
          url.pathname,
        );
      const id = match?.[1];
      if (!id) {
        return undefined;
      }
      const action = match?.[2];
      try {
        let result: unknown;
        if (request.method === "PUT" && !action) {
          result = await jobs.submit(owner, id, await body(request));
        } else if (request.method === "GET" && !action) {
          result = await jobs.get(owner, id);
        } else if (request.method === "GET" && action === "history") {
          result = await jobs.history(
            owner,
            id,
            Number(url.searchParams.get("after") ?? 0),
            Number(url.searchParams.get("limit") ?? 100),
          );
        } else if (request.method === "POST" && action === "stop") {
          result = await jobs.stop(owner, id);
        } else if (
          request.method === "POST" &&
          action &&
          ["messages", "answers", "retry"].includes(action)
        ) {
          result = await jobs.message(
            owner,
            id,
            await body(request),
            action === "answers"
              ? "answer"
              : action === "retry"
                ? "retry"
                : "message",
          );
        } else {
          return Response.json(
            { error: "Method not allowed" },
            { status: 405 },
          );
        }
        return Response.json(result, {
          headers: { "cache-control": "no-store" },
        });
      } catch (error) {
        if (error instanceof JobError) {
          return Response.json(
            { error: error.message },
            { status: error.status },
          );
        }
        if (error instanceof Error && error.name === "ZodError") {
          return Response.json(
            { error: "Invalid job request" },
            { status: 400 },
          );
        }
        return Response.json({ error: "Job request failed" }, { status: 500 });
      }
    },
  };
}
