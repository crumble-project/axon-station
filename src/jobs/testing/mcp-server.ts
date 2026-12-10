import { z } from "zod";
import type { JsonValue } from "../types";

const reply = (id: JsonValue, result: JsonValue, headers = {}) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    headers: { "Content-Type": "application/json", ...headers },
  });
const rpcSchema = z.object({
  id: z.json().optional(),
  method: z.string().optional(),
});
export function startMcpServer(token = "fake-mcp") {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response(null, { status: 401 });
      }
      if (request.method === "DELETE") {
        return new Response(null, { status: 200 });
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405 });
      }
      const rpc = rpcSchema.parse(await request.json());
      if (rpc.id === undefined) {
        return new Response(null, { status: 202 });
      }
      if (rpc.method === "initialize") {
        return reply(
          rpc.id,
          {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "library", version: "1.0.0" },
          },
          { "MCP-Session-Id": "mcp-1" },
        );
      }
      if (rpc.method === "tools/list") {
        return reply(rpc.id, {
          tools: [
            {
              name: "lookup",
              description: "Look up a test library entry",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        });
      }
      if (rpc.method === "tools/call") {
        return reply(rpc.id, {
          content: [{ type: "text", text: "Library entry from MCP" }],
        });
      }
      return reply(rpc.id, {});
    },
  });
  return {
    url: server.url.origin,
    [Symbol.dispose]: () => {
      void server.stop(true);
    },
  };
}
