import { z } from "zod";
import type { LoginFill } from "./types";

export function loginFieldCallback(options: {
  origin: string;
  workspace: string;
  job: string;
  bearer: string;
  verifyField: LoginFill["verifyField"];
  fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}): LoginFill {
  const origin = new URL(options.origin);
  if (
    !["https:", "http:"].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new Error("Login callback requires an approved HTTP origin");
  }
  const endpoint = new URL(
    `/station/jobs/${encodeURIComponent(options.job)}/login-field`,
    origin,
  );
  const request = options.fetch ?? globalThis.fetch;
  return {
    verifyField: options.verifyField,
    async resolve(target, context) {
      try {
        const deadline = AbortSignal.timeout(15_000);
        const response = await request(endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: `Bearer ${options.bearer}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ workspaceId: options.workspace, ...target }),
          signal: context.abortSignal
            ? AbortSignal.any([deadline, context.abortSignal])
            : deadline,
        });
        if (!response.ok || !response.body) {
          throw new Error();
        }
        const reader = response.body.getReader();
        const chunks: Array<Uint8Array> = [];
        let size = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) {
              break;
            }
            size += chunk.value.byteLength;
            if (size > 64 * 1024) {
              throw new Error();
            }
            chunks.push(chunk.value);
          }
        } finally {
          await reader.cancel();
        }
        return z
          .object({ value: z.string().min(1) })
          .parse(JSON.parse(Buffer.concat(chunks).toString()));
      } catch {
        throw new Error("Login field callback failed");
      }
    },
  };
}
