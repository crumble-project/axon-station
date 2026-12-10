export class BodyLimitError extends Error {}

export async function boundedBody(
  request: Request,
  limit: number,
): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > limit)
  ) {
    throw new BodyLimitError("Request exceeds limit");
  }
  const reader = request.body?.getReader();
  if (!reader) {
    throw new Error("Missing body");
  }
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    while (true) {
      request.signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) {
        break;
      }
      size += next.value.length;
      if (size > limit) {
        throw new BodyLimitError("Request exceeds limit");
      }
      if (chunks.length >= 65_536) {
        throw new BodyLimitError("Request fragmentation exceeds limit");
      }
      chunks.push(next.value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function boundedResponse(response: Response, limit: number): Response {
  const reader = response.body?.getReader();
  let size = 0;
  return new Response(
    reader
      ? new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await reader.read();
              if (next.done) {
                reader.releaseLock();
                controller.close();
                return;
              }
              size += next.value.length;
              if (size > limit) {
                throw new BodyLimitError("Response exceeds limit");
              }
              controller.enqueue(next.value);
            } catch (error) {
              await reader.cancel().catch(() => {});
              reader.releaseLock();
              controller.error(error);
            }
          },
          async cancel() {
            await reader.cancel();
            reader.releaseLock();
          },
        })
      : null,
    {
      status: response.status,
      headers: {
        "content-type":
          response.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
      },
    },
  );
}
