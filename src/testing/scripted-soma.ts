import { z } from "zod";

export const prompts = {
  question: "STATION_FIXTURE_QUESTION",
  delayed: "STATION_FIXTURE_DELAYED",
  processStop: "STATION_FIXTURE_PROCESS_STOP",
  patch: "STATION_FIXTURE_PATCH",
};
type Block =
  | { type: "text"; text: string }
  | { type: "tool_call"; name: string; args: unknown; callId: string };
const streamBody = z.object({
  upstream: z.string(),
  request: z.object({
    model: z.string(),
    thinking: z.string(),
    messages: z.array(
      z.object({ role: z.string(), blocks: z.unknown().optional() }),
    ),
  }),
});
type StreamBody = z.infer<typeof streamBody>;
const text = (value: string): Array<Block> => [{ type: "text", text: value }];
const call = (name: string, args: unknown, callId: string): Array<Block> => [
  { type: "tool_call", name, args, callId },
];

export function startScriptedSomaServer() {
  const token = "station-local-fixture-token";
  const requests: Array<{ route: string; turn: number; body: StreamBody }> = [];
  const routes = new Map<string, number>();
  const { promise: delayed, resolve: releaseDelayed } =
    Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const headers = {
        "Content-Type": "application/json",
        "Soma-Protocol": "2",
      };
      if (req.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      const path = new URL(req.url).pathname;
      if (path === "/v1/upstreams") {
        return Response.json({ upstreams: ["chatgpt"] }, { headers });
      }
      if (
        path === "/v1/info" &&
        new URL(req.url).searchParams.get("upstream") === "chatgpt"
      ) {
        return Response.json(
          {
            holdsConversation: false,
            models: [
              {
                id: "gpt-6.1-sol",
                contextWindow: 128_000,
                thinking: ["minimal", "low", "medium", "high", "xhigh"],
                input: ["text"],
                inputPrice: 0,
                outputPrice: 0,
              },
            ],
          },
          { headers },
        );
      }
      if (path !== "/v1/stream") {
        return new Response("Not found", { status: 404 });
      }
      const body = streamBody.parse(await req.json());
      if (
        body.upstream !== "chatgpt" ||
        body.request.model !== "gpt-6.1-sol" ||
        !["minimal", "low", "medium", "high", "xhigh"].includes(
          body.request.thinking,
        )
      ) {
        return new Response("Unexpected model", { status: 400 });
      }
      const initial = JSON.stringify(
        body.request.messages.find((message) => message.role === "user"),
      );
      const route = ["FIXTURE_DELAY_CHILD", ...Object.values(prompts)].find(
        (marker) => initial?.includes(marker),
      );
      if (!route) {
        return new Response(`Unknown route: ${initial}`, { status: 500 });
      }
      const turn = (routes.get(route) ?? 0) + 1;
      routes.set(route, turn);
      requests.push({ route, turn, body });
      let blocks: Array<Block>;
      if (route === prompts.question) {
        blocks =
          turn === 1
            ? call(
                "ask_user_question",
                {
                  questions: [
                    {
                      header: "First",
                      question: "Pick a fixture color",
                      options: [
                        { label: "Blue", description: "Use blue" },
                        { label: "Green", description: "Use green" },
                      ],
                    },
                    {
                      header: "Second",
                      question: "Pick a fixture size",
                      options: [
                        { label: "Small", description: "Use small" },
                        { label: "Large", description: "Use large" },
                      ],
                    },
                  ],
                },
                "ask-fixture",
              )
            : text("Question fixture complete.");
      } else if (route === prompts.delayed) {
        blocks =
          turn === 1
            ? call(
                "Agent",
                {
                  subagent_type: "general-purpose",
                  description: "Station fixture child",
                  prompt: "FIXTURE_DELAY_CHILD: return child complete.",
                  run_in_background: true,
                  model: "chatgpt/gpt-6.1-sol",
                  thinking: "off",
                },
                "spawn-delayed",
              )
            : text(
                turn === 2
                  ? "Root yielded while child runs."
                  : "Parent final: child complete.",
              );
      } else if (route === "FIXTURE_DELAY_CHILD") {
        await delayed;
        blocks = text("Delayed child complete.");
      } else if (route === prompts.processStop) {
        blocks =
          turn === 1
            ? call(
                "bash",
                {
                  command: String.raw`sh -c 'trap "" TERM HUP; echo $$ > descendant.pid; n=0; while [ "$n" -lt 1200 ]; do n=$((n+1)); printf "%s\n" "$n" > descendant.counter; sleep 0.05; done' & wait`,
                },
                "descendant-shell",
              )
            : text("Process Stop continuation complete.");
      } else {
        blocks =
          turn === 1
            ? call(
                "bash",
                {
                  command: String.raw`printf 'changed by real axon\n' > a.txt; printf 'new file\n' > created.txt`,
                },
                "write-patch",
              )
            : text("Patch fixture complete.");
      }
      const lines = [
        { stream: `${route}-${turn}` },
        ...blocks.map((block) => ({
          delta: {
            kind: block.type,
            text: block.type === "tool_call" ? block.name : block.text,
          },
        })),
        {
          done: true,
          message: {
            role: "assistant",
            blocks,
            stopReason: blocks.some((block) => block.type === "tool_call")
              ? "tool_calls"
              : "stop",
            usage: {
              input: 10,
              output: 5,
              cacheRead: 0,
              cacheWrite: 0,
              reasoning: 0,
              cost: 0,
            },
          },
        },
      ];
      return new Response(
        `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
        { headers: { ...headers, "Content-Type": "application/x-ndjson" } },
      );
    },
  });
  return {
    url: server.url.origin,
    token,
    requests,
    releaseDelayed,
    stop() {
      releaseDelayed();
      void server.stop(true);
    },
  };
}
