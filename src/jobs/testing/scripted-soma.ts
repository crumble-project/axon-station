import { z } from "zod";

const streamRequest = z.object({
  request: z.object({
    system: z.string().default(""),
    messages: z
      .array(
        z.object({
          role: z.string().optional(),
          blocks: z
            .array(
              z
                .object({
                  type: z.string().optional(),
                  text: z.string().optional(),
                })
                .passthrough(),
            )
            .optional(),
        }),
      )
      .default([]),
  }),
});

export function startScriptedSomaServer(options: {
  token: string;
  replyDelayMs?: number;
  onStream?: (
    info: z.infer<typeof streamRequest>["request"] & { turn: number },
  ) => void;
  replies: Array<{
    blocks: Array<
      | { type: "text" | "thinking"; text: string }
      | {
          type: "tool_call";
          callId: string;
          name: string;
          args: Record<string, z.core.util.JSONType>;
        }
    >;
  }>;
}) {
  let turn = 0;
  const seenAuthHeaders: Array<string | null> = [];

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      seenAuthHeaders.push(request.headers.get("authorization"));

      if (request.headers.get("authorization") !== `Bearer ${options.token}`) {
        return new Response(
          JSON.stringify({
            provider: false,
            kind: "auth",
            status: 401,
            retryAfterMs: 0,
            message: "Unauthorized",
          }),
          {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "Soma-Protocol": "2",
            },
          },
        );
      }

      if (url.pathname === "/v1/upstreams") {
        return new Response(JSON.stringify({ upstreams: ["local"] }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Soma-Protocol": "2",
          },
        });
      }

      if (url.pathname === "/v1/info") {
        return new Response(
          JSON.stringify({
            holdsConversation: false,
            models: [
              {
                id: "m",
                contextWindow: 128_000,
                thinking: ["off", "low"],
                input: ["text"],
                inputPrice: 0,
                outputPrice: 0,
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Soma-Protocol": "2",
            },
          },
        );
      }

      if (url.pathname === "/v1/stream") {
        turn += 1;
        await Bun.sleep(options.replyDelayMs ?? 0);
        const body = streamRequest.parse(await request.json());
        options.onStream?.({ turn, ...body.request });

        const reply = options.replies[turn - 1];
        if (!reply) {
          return new Response("Unexpected extra turn", { status: 500 });
        }

        const hasToolCall = reply.blocks.some(
          (block) => block.type === "tool_call",
        );

        const lines = [
          JSON.stringify({ stream: `s-${turn}` }),
          ...reply.blocks.map((block) =>
            JSON.stringify({
              delta: {
                kind: block.type,
                text: block.type === "tool_call" ? block.name : block.text,
              },
            }),
          ),
          JSON.stringify({
            done: true,
            message: {
              role: "assistant",
              blocks: reply.blocks,
              stopReason: hasToolCall ? "tool_calls" : "stop",
              usage: {
                input: 10,
                output: 5,
                cacheRead: 0,
                cacheWrite: 0,
                reasoning: 0,
                cost: 0,
              },
            },
          }),
        ];

        return new Response(`${lines.join("\n")}\n`, {
          status: 200,
          headers: {
            "Content-Type": "application/x-ndjson",
            "Soma-Protocol": "2",
          },
        });
      }

      return new Response("Not found", { status: 404 });
    },
  });

  return {
    url: server.url.origin,
    seenAuthHeaders,
    [Symbol.dispose]: () => {
      void server.stop(true);
    },
  };
}
