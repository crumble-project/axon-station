import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import path from "node:path";
import { JobEngine, type JobEvent } from "./engine";
import { buildGuestConfig } from "./guest-bridge";
import { filterTrustedMcpServers } from "./mcp-guard";
import { startScriptedSomaServer } from "./testing/scripted-soma";
import { startMcpServer } from "./testing/mcp-server";
import { AxonConversationSession } from "./conversation-session";

const roots: string[] = [];
const engines: JobEngine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.close();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture(
  backend: ConstructorParameters<typeof JobEngine>[0]["backend"],
) {
  const root = mkdtempSync(path.join(import.meta.dir, ".test-"));
  roots.push(root);
  const events: JobEvent[] = [];
  let holds = 0;
  const engine = new JobEngine({
    jobId: "job-1",
    workspaceId: "workspace-1",
    kind: "coding",
    guest: {
      command: [
        process.env["STATION_TEST_AXON_BIN"] ?? Bun.which("axon") ?? "axon",
        "guest",
      ],
    },
    storageDir: path.join(root, "store"),
    cwd: root,
    backend,
    axonBin:
      process.env["STATION_TEST_AXON_BIN"] ?? Bun.which("axon") ?? "axon",
    workspace: {
      keepAwake: () => {
        holds++;
        return () => {
          holds--;
        };
      },
      sync: async () => {},
    },
    desktopTools: [
      {
        name: "computer_use",
        description: "Test protected desktop",
        parameters: { type: "object" },
        read_only: false,
        execute: () => ({
          content: [{ type: "text", text: "Protected screen" }],
        }),
      },
    ],
    emit: async (event) => {
      events.push(event);
    },
  });
  engines.push(engine);
  return { engine, events, holds: () => holds };
}
const realTest =
  Bun.which("axon") || process.env["STATION_TEST_AXON_BIN"] ? test : test.skip;
test("desktop native execution refuses plaintext storage before writing anything", async () => {
  const root = mkdtempSync(path.join(import.meta.dir, ".test-"));
  roots.push(root);
  const engine = new JobEngine({
    jobId: "private-desktop",
    workspaceId: "workspace",
    kind: "desktop",
    cwd: root,
    storageDir: path.join(root, "must-not-exist"),
    backend: { kind: "scripted", replies: [] },
    workspace: {
      keepAwake: () => {
        throw new Error("must not acquire");
      },
      sync: async () => {},
    },
    emit: async () => {
      throw new Error("must not publish");
    },
  });
  engines.push(engine);
  await expect(
    engine.run({
      assignmentId: "a",
      task: "filled-secret",
      context: "screenshot",
    }),
  ).rejects.toThrow("non-persisting runtime");
  expect(readdirSync(root)).toEqual([]);
});
test("refuses an omitted guest transport instead of launching on the host", () => {
  expect(() => buildGuestConfig({ bridgeCommand: [] })).toThrow(
    "explicit guest",
  );
});
test("coding jobs reject a missing guest before acquiring a workspace", async () => {
  const engine = new JobEngine({
    jobId: "no-guest",
    workspaceId: "w",
    kind: "coding",
    cwd: import.meta.dir,
    storageDir: import.meta.dir,
    backend: { kind: "scripted", replies: [] },
    workspace: {
      keepAwake: () => {
        throw new Error("must not acquire");
      },
      sync: async () => {},
    },
    emit: async () => {},
  });
  await expect(
    engine.run({ assignmentId: "a", task: "read host files", context: "" }),
  ).rejects.toThrow("explicit guest");
  await engine.close();
});
test("rejects host-capable builtins without a guest before opening storage", async () => {
  await expect(
    AxonConversationSession.open({
      conversationId: "host-denied",
      agentId: "workspace",
      storageDir: import.meta.dir,
      cwd: import.meta.dir,
      backend: { kind: "scripted", replies: [] },
      host: { system: "fixture" },
      builtins: ["bash"],
    }),
  ).rejects.toThrow("explicit guest");
});

test("rejects MCP endpoints outside the explicit allowlist", () => {
  const result = filterTrustedMcpServers(
    [{ name: "library", url: "https://evil.invalid/mcp" }],
    ["https://approved.invalid/mcp"],
  );
  expect(result.trusted).toEqual([]);
  expect(result.rejected[0]?.reason).toContain("allowlist");
});
realTest(
  "real Axon emits a report, cumulative usage and persisted history",
  async () => {
    const { engine, events, holds } = fixture({
      kind: "scripted",
      replies: [
        {
          blocks: [{ type: "text", text: "Station report" }],
          usage: { input: 7, output: 3 },
        },
      ],
    });
    const result = await engine.run({
      assignmentId: "assignment-1",
      task: "Report",
      context: "Current context",
    });
    expect(result.status).toBe("completed");
    expect(events.find((e) => e.type === "report")).toMatchObject({
      text: "Station report",
      jobId: "job-1",
      assignmentId: "assignment-1",
    });
    expect(events.find((e) => e.type === "usage")).toMatchObject({
      usage: { input: 7, output: 3 },
    });
    const history = events.find((e) => e.type === "history");
    expect(
      history?.type === "history" &&
        history.page.entries.some((e) =>
          e.message?.blocks.some(
            (b) => b.type === "text" && b.text === "Station report",
          ),
        ),
    ).toBe(true);
    expect(holds()).toBe(0);
  },
  20000,
);
realTest(
  "follow-up assignments replace context without replaying a previous report",
  async () => {
    const contexts: string[] = [];
    using soma = startScriptedSomaServer({
      token: "fake-only",
      onStream: (info) => {
        contexts.push(info.system);
      },
      replies: [
        { blocks: [{ type: "text", text: "First report" }] },
        { blocks: [{ type: "text", text: "Second report" }] },
      ],
    });
    const { engine, events } = fixture({
      kind: "soma",
      soma: { endpoint: soma.url, token: "fake-only" },
      models: ["local/m"],
      defaultModel: "local/m",
      defaultThinking: "off",
    });
    await engine.run({
      assignmentId: "first",
      task: "First",
      context: "UNIQUE_CONTEXT_FIRST",
    });
    await engine.run({
      assignmentId: "second",
      task: "Second",
      context: "UNIQUE_CONTEXT_SECOND",
    });
    expect(contexts[0]).toContain("UNIQUE_CONTEXT_FIRST");
    expect(contexts[1]).toContain("UNIQUE_CONTEXT_SECOND");
    expect(contexts[1]).not.toContain("UNIQUE_CONTEXT_FIRST");
    expect(events.filter((e) => e.type === "report")).toMatchObject([
      { assignmentId: "first", text: "First report" },
      { assignmentId: "second", text: "Second report" },
    ]);
  },
  20000,
);
realTest(
  "stop suppresses a late model report and releases the workspace",
  async () => {
    let entered!: () => void;
    const requested = new Promise<void>((resolve) => {
      entered = resolve;
    });
    using soma = startScriptedSomaServer({
      token: "fake-only",
      replyDelayMs: 40,
      onStream: () => entered(),
      replies: [{ blocks: [{ type: "text", text: "Late report" }] }],
    });
    const { engine, events, holds } = fixture({
      kind: "soma",
      soma: { endpoint: soma.url, token: "fake-only" },
      models: ["local/m"],
      defaultModel: "local/m",
      defaultThinking: "off",
    });
    const running = engine.run({
      assignmentId: "stopped",
      task: "Run",
      context: "",
    });
    await requested;
    await engine.stop();
    expect((await running).status).toBe("stopped");
    expect(events.some((e) => e.type === "report")).toBe(false);
    expect(holds()).toBe(0);
  },
  20000,
);
realTest(
  "real Axon asks once without publishing a finished report",
  async () => {
    const { engine, events } = fixture({
      kind: "scripted",
      replies: [
        {
          blocks: [
            {
              type: "tool_call",
              call_id: "question-1",
              name: "ask_owner",
              args: { question: "Which target?", options: ["A", "B"] },
            },
          ],
        },
        { blocks: [{ type: "text", text: "Waiting" }] },
      ],
    });
    const result = await engine.run({
      assignmentId: "assignment-question",
      task: "Ask",
      context: "",
    });
    expect(result.status).toBe("question");
    expect(events.find((e) => e.type === "question")).toMatchObject({
      question: { text: "Which target?", options: ["A", "B"] },
    });
    expect(events.some((e) => e.type === "report")).toBe(false);
  },
  20000,
);
realTest(
  "real Axon calls an authenticated MCP tool without guest or host machine tools",
  async () => {
    using mcp = startMcpServer();
    const root = mkdtempSync(path.join(import.meta.dir, ".test-"));
    roots.push(root);
    const session = await AxonConversationSession.open({
      conversationId: "mcp-test",
      agentId: "workspace-1",
      storageDir: path.join(root, "store"),
      cwd: root,
      axonBin:
        process.env["STATION_TEST_AXON_BIN"] ?? Bun.which("axon") ?? "axon",
      host: { system: "Test MCP only" },
      builtins: ["codemode"],
      mcpServers: [{ name: "library", url: mcp.url, token: "fake-mcp" }],
      trustedMcpUrls: [mcp.url],
      backend: {
        kind: "scripted",
        replies: [
          {
            blocks: [
              {
                type: "tool_call",
                call_id: "mcp-call",
                name: "codemode",
                args: { code: "print(tools.mcp__library__lookup({}))" },
              },
            ],
          },
          { blocks: [{ type: "text", text: "MCP complete" }] },
        ],
      },
    });
    try {
      const result = await session.prompt({ text: "Look up entry" });
      if (!("operation_id" in result)) throw new Error("Expected operation");
      expect(
        (await session.waitForOperationFinished(result.operation_id)).outcome,
      ).toBe("completed");
      const history = await session.historyPage();
      expect(JSON.stringify(history)).toContain("Library entry from MCP");
    } finally {
      await session.close();
    }
  },
  20000,
);
realTest(
  "real Axon uses the configured Soma route without provider credentials",
  async () => {
    using soma = startScriptedSomaServer({
      token: "fake-only",
      replies: [{ blocks: [{ type: "text", text: "Via fake inference" }] }],
    });
    const { engine, events } = fixture({
      kind: "soma",
      soma: { endpoint: soma.url, token: "fake-only" },
      models: ["local/m"],
      defaultModel: "local/m",
      defaultThinking: "off",
    });
    expect(
      (
        await engine.run({
          assignmentId: "soma-1",
          task: "Report",
          context: "",
        })
      ).status,
    ).toBe("completed");
    expect(events.find((e) => e.type === "report")).toMatchObject({
      text: "Via fake inference",
    });
    expect(soma.seenAuthHeaders.length).toBeGreaterThan(0);
    expect(
      soma.seenAuthHeaders.every((value) => value === "Bearer fake-only"),
    ).toBe(true);
  },
  20000,
);
