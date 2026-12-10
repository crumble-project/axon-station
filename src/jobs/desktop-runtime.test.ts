import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { JobController } from "./controller";
import { JobEngine, type JobEngineOptions } from "./engine";
import { desktopTool } from "./desktop-tool";
import { startScriptedSomaServer } from "./testing/scripted-soma";
import { protectTools } from "./protected-tools";

const linuxTest =
  process.platform === "linux" && process.env["STATION_TEST_DESKTOP_RAM_DIR"]
    ? test
    : test.skip;

async function contents(directory: string): Promise<string> {
  let result = "";
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    result += entry.isDirectory()
      ? await contents(file)
      : (await readFile(file)).toString();
  }
  return result;
}

test("desktop tool failures never expose exception details to native Axon", async () => {
  const [tool] = protectTools(
    [
      desktopTool({
        run: async () => {
          throw new Error("RAW-SECRET");
        },
      }),
    ],
    async (text) => text,
  );
  const result = await tool!.execute(
    { tool: "screenshot" },
    { signal: new AbortController().signal, call: {} as never },
  );
  expect(result.is_error).toBe(true);
  expect(JSON.stringify(result)).not.toContain("RAW-SECRET");
});

test("redaction failure withholds the whole machine result", async () => {
  const [tool] = protectTools(
    [
      desktopTool({
        run: async () => ({
          content: [{ type: "text", text: "RAW-SECRET" }],
          isError: false,
        }),
      }),
    ],
    async () => {
      throw new Error("redactor unavailable");
    },
  );
  const result = await tool!.execute(
    { tool: "describe" },
    { signal: new AbortController().signal, call: {} as never },
  );
  expect(result.is_error).toBe(true);
  expect(JSON.stringify(result)).not.toContain("RAW-SECRET");
});

linuxTest(
  "controller runs real Axon against a protected desktop with disposable native sessions",
  async () => {
    const root = process.env["STATION_TEST_DESKTOP_RAM_DIR"]!;
    const ram = await mkdtemp(path.join(root, "controller-test-"));
    const disk = await mkdtemp(path.join(import.meta.dir, ".desktop-test-"));
    const db = new Database(path.join(disk, "jobs.sqlite"));
    const modelRequests: string[] = [];
    using soma = startScriptedSomaServer({
      token: "fake-only",
      onStream: (request) => modelRequests.push(JSON.stringify(request)),
      replies: [
        {
          blocks: [
            {
              type: "tool_call",
              callId: "desktop-1",
              name: "computer_use",
              args: { tool: "describe" },
            },
          ],
        },
        {
          blocks: [
            {
              type: "tool_call",
              callId: "ask-1",
              name: "ask_owner",
              args: {
                question: "Choose top-secret target?",
                options: ["A", "B"],
              },
            },
          ],
        },
        { blocks: [{ type: "text", text: "Finished top-secret" }] },
      ],
    });
    const opened: JobEngineOptions[] = [];
    const nativeSnapshots: string[] = [];
    const published: unknown[] = [];
    const jobs = new JobController({
      db,
      dataDir: disk,
      desktopRamDir: ram,
      workspace: { keepAwake: () => () => {}, sync: async () => {} },
      assertWorkspace: () => {},
      approveEndpoints: async () => ({
        backend: {
          kind: "soma",
          soma: { endpoint: soma.url, token: "fake-only" },
          models: ["local/m"],
          defaultModel: "local/m",
          defaultThinking: "off",
        },
      }),
      guest: async () => {
        throw new Error("desktop must never acquire a guest");
      },
      desktop: async () => [
        desktopTool({
          run: async () => ({
            content: [{ type: "text", text: "Protected screen top-secret" }],
            isError: false,
          }),
        }),
      ],
      redact: async (_id, text) => text.replaceAll("top-secret", "[redacted]"),
      appendEvent: (event) => published.push(event),
      createEngine: (options) => {
        opened.push(options);
        const engine = new JobEngine(options);
        return {
          run: async (assignment) => {
            const result = await engine.run(assignment);
            nativeSnapshots.push(await contents(options.storageDir));
            return result;
          },
          stop: () => engine.stop(),
          close: () => engine.close(),
        };
      },
    });
    try {
      const stale = path.join(ram, "assignment-stale");
      await mkdir(stale, { mode: 0o700 });
      await writeFile(
        path.join(stale, "raw.jsonl"),
        "interrupted native scratch",
      );
      await jobs.recover();
      expect(await readdir(ram)).toEqual([]);
      await jobs.submit("owner", "desktop", {
        submissionId: "one",
        workspaceId: "workspace",
        kind: "desktop",
        task: "Inspect top-secret",
        context: "logical top-secret context",
        model: { url: "https://approved.test", model: "local/m" },
        mcp: [],
      });
      await jobs.idle();
      const first = await jobs.get("owner", "desktop");
      expect(first.status).toBe("question");
      expect(first.question?.text).toBe("Choose [redacted] target?");
      expect(first.sessionId).toBeUndefined();
      expect(await readdir(ram)).toEqual([]);
      expect(modelRequests.join("\n")).toContain("Protected screen [redacted]");
      expect(modelRequests.join("\n")).not.toContain("top-secret");
      expect(nativeSnapshots[0]).toContain("Protected screen [redacted]");
      await jobs.message(
        "owner",
        "desktop",
        {
          submissionId: "two",
          questionId: first.question!.id,
          task: "Use A",
          context: "Only the chosen target A",
        },
        "answer",
      );
      await jobs.idle();
      expect((await jobs.get("owner", "desktop")).status).toBe("completed");
      expect(opened).toHaveLength(2);
      expect(opened[0]!.storageDir).not.toBe(opened[1]!.storageDir);
      expect(opened.every((options) => options.resume === undefined)).toBe(
        true,
      );
      expect(modelRequests.at(-1)).not.toContain("Protected screen");
      expect(await readdir(ram)).toEqual([]);
      expect(JSON.stringify(published)).not.toContain("top-secret");
      expect(JSON.stringify(published)).not.toContain('"type":"history"');
      expect(await contents(disk)).not.toContain("top-secret");
      expect(await contents(disk)).not.toContain("Protected screen");
    } finally {
      await jobs.close();
      db.close();
      await rm(ram, { recursive: true, force: true });
      await rm(disk, { recursive: true, force: true });
    }
  },
  20000,
);
