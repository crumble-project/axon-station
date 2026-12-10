import { z } from "zod";

export function externalLoginTransport(
  workspaceId: string,
  request: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response> = globalThis.fetch,
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return (input, init) => {
    const body = z
      .record(z.string(), z.json())
      .parse(JSON.parse(String(init?.body)));
    return request(input, {
      ...init,
      body: JSON.stringify({ ...body, workspaceId }),
    });
  };
}
