import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  mkdtemp,
  rm,
  readdir,
  readFile,
  mkdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { JobController } from "./controller";
import type { JobControllerOptions, JobInput } from "./controller";
import type {
  AssignmentResult,
  JobEngineOptions,
  JobAssignment,
} from "./engine";
import { jobsHttp } from "./http";
import { JobEngine } from "./engine";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const input = (
  submissionId = "one",
  kind: "coding" | "desktop" = "coding",
): JobInput => ({
  submissionId,
  workspaceId: "workspace",
  kind,
  task: "do work",
  context: "context",
  model: { url: "https://approved.test/v1", model: "model" },
  mcp: [],
});
async function fixture(overrides: Partial<JobControllerOptions> = {}) {
  const directory = await mkdtemp(
    path.join(import.meta.dir, ".controller-test-"),
  );
  const db = new Database(":memory:");
  db.exec("CREATE TABLE events(data TEXT NOT NULL)");
  const runs: {
    options: JobEngineOptions;
    assignment: JobAssignment;
    finish: (result: AssignmentResult) => void;
  }[] = [];
  const options: JobControllerOptions = {
    db,
    dataDir: directory,
    workspace: { keepAwake: () => () => {}, sync: async () => {} },
    assertWorkspace: (owner, workspace) => {
      if (owner !== "owner" || workspace !== "workspace")
        throw new Error("Not owned");
    },
    approveEndpoints: async (_owner, job) => {
      if (
        job.model.url !== "https://approved.test/v1" ||
        job.mcp.some((server) => server.url !== "https://approved.test/mcp")
      )
        throw new Error("Not approved");
      return { backend: { kind: "scripted", replies: [] } };
    },
    guest: async () => ({
      config: { command: ["explicit-guest-transport"] },
      close: async () => {},
    }),
    desktop: async () => [],
    redact: async (_workspace, text) =>
      text.replaceAll("top-secret", "[redacted]"),
    appendEvent: (event) => {
      db.query("INSERT INTO events VALUES (?)").run(JSON.stringify(event));
    },
    createEngine: (engineOptions) => {
      const result = deferred<AssignmentResult>();
      return {
        run: async (assignment) => {
          runs.push({
            options: engineOptions,
            assignment,
            finish: result.resolve,
          });
          return result.promise;
        },
        stop: async () => {
          result.resolve({ status: "stopped", sessionId: "session" });
        },
        close: async () => {},
      };
    },
    ...overrides,
  };
  const jobs = new JobController(options);
  cleanups.push(async () => {
    await jobs.close();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { jobs, db, runs, options };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 1000; i++) {
    if (predicate()) return;
    await Bun.sleep(1);
  }
  throw new Error("Timed out waiting for job");
}

const realTest =
  Bun.which("axon") || process.env["STATION_TEST_AXON_BIN"] ? test : test.skip;
realTest(
  "the production engine persists a report through the durable controller",
  async () => {
    const { jobs, options } = await fixture({
      axonBin:
        process.env["STATION_TEST_AXON_BIN"] ?? Bun.which("axon") ?? "axon",
      createEngine: (options) => new JobEngine(options),
      approveEndpoints: async () => ({
        backend: {
          kind: "scripted",
          replies: [
            {
              blocks: [
                { type: "text", text: "Durable native report top-secret" },
              ],
              usage: { input: 7, output: 3 },
            },
          ],
        },
      }),
      desktop: async () => [
        {
          name: "computer_use",
          description: "Protected fixture",
          parameters: { type: "object" },
          read_only: false,
          execute: () => ({ content: [{ type: "text", text: "protected" }] }),
        },
      ],
    });
    await jobs.submit("owner", "job", input());
    await jobs.idle();
    expect((await jobs.get("owner", "job")).status).toBe("completed");
    const nativeDirectory = path.join(
      options.dataDir,
      "jobs",
      "job",
      "sessions",
    );
    const nativeFiles = await readdir(nativeDirectory, { recursive: true });
    const logs = nativeFiles.filter((file) => file.endsWith(".jsonl"));
    expect(logs.length).toBeGreaterThan(0);
    for (const log of logs) {
      const content = await readFile(path.join(nativeDirectory, log), "utf8");
      expect(content).not.toContain("top-secret");
      expect(content).toContain("[redacted]");
    }
    const history = await jobs.history("owner", "job");
    expect(
      history.events.some(
        (item) =>
          item.event.type === "report" &&
          item.event.text === "Durable native report [redacted]",
      ),
    ).toBe(true);
    expect(history.events.some((item) => item.event.type === "history")).toBe(
      true,
    );
  },
);

test("identical submissions do not repeat work and changed content conflicts", async () => {
  const { jobs, runs } = await fixture();
  await Promise.all([
    jobs.submit("owner", "job", input()),
    jobs.submit("owner", "job", input()),
  ]);
  await until(() => runs.length === 1);
  runs[0]!.finish({ status: "completed", sessionId: "session" });
  await jobs.idle();
  expect((await jobs.submit("owner", "job", input())).status).toBe("completed");
  await expect(
    jobs.submit("owner", "job", { ...input(), task: "different" }),
  ).rejects.toThrow("different content");
  expect(runs.map((run) => run.assignment.assignmentId)).toEqual(["one"]);
});

test("unapproved endpoints are rejected before acceptance", async () => {
  const { jobs, db } = await fixture();
  await expect(
    jobs.submit("owner", "job", {
      ...input(),
      model: { url: "http://localhost/private", model: "model" },
    }),
  ).rejects.toThrow("Not approved");
  expect(db.query("SELECT * FROM station_jobs").all()).toEqual([]);
});

test("another caller cannot inspect history or stop work", async () => {
  const { jobs } = await fixture();
  await jobs.submit("owner", "job", input());
  await expect(jobs.history("stranger", "job")).rejects.toThrow("not found");
  await expect(jobs.stop("stranger", "job")).rejects.toThrow("not found");
  expect((await jobs.get("owner", "job")).status).toBe("running");
});

test("secrets are removed from job snapshots, history and the event journal before persistence", async () => {
  const { jobs, runs, db } = await fixture();
  await jobs.submit("owner", "job", { ...input(), context: "top-secret" });
  await until(() => runs.length === 1);
  await runs[0]!.options.emit({
    type: "report",
    jobId: "job",
    assignmentId: "one",
    text: "result top-secret",
  });
  runs[0]!.finish({
    status: "failed",
    sessionId: "session",
    detail: "failure top-secret",
  });
  await jobs.idle();
  const persisted = JSON.stringify([
    db.query("SELECT data FROM station_jobs").all(),
    db.query("SELECT data FROM station_job_history").all(),
    db.query("SELECT data FROM events").all(),
  ]);
  expect(persisted).not.toContain("top-secret");
  expect(persisted).toContain("[redacted]");
  expect(
    (await jobs.history("owner", "job")).events.some(
      (item) => item.event.type === "report",
    ),
  ).toBe(true);
});

test("history removes screenshots before either SQLite journal sees them", async () => {
  const { jobs, runs, db } = await fixture();
  await jobs.submit("owner", "job", input());
  await until(() => runs.length === 1);
  await runs[0]!.options.emit({
    type: "history",
    jobId: "job",
    assignmentId: "one",
    page: {
      start: 0,
      has_more: false,
      entries: [
        {
          id: "entry",
          kind: "message",
          off: 0,
          end: 1,
          message: {
            role: "tool",
            blocks: [
              { type: "image", mime: "image/png", blob: "sensitive-screen" },
              { type: "text", text: "top-secret" },
            ],
          },
        },
      ],
    },
  });
  const history = await jobs.history("owner", "job");
  expect(JSON.stringify(history)).toContain("image omitted");
  expect(JSON.stringify(history)).not.toContain("top-secret");
  expect(
    JSON.stringify(db.query("SELECT data FROM events").all()),
  ).not.toContain("sensitive-screen");
});

test("status exposes cumulative usage snapshots without counting duplicate snapshots twice", async () => {
  const { jobs, runs } = await fixture();
  await jobs.submit("owner", "job", input());
  await until(() => runs.length === 1);
  const usage = {
    input: 10,
    output: 4,
    cache_read: 0,
    cache_write: 0,
    reasoning: 0,
    cost: 0.1,
  };
  const event = {
    type: "usage" as const,
    jobId: "job",
    assignmentId: "one",
    model: "model",
    usage,
  };
  await runs[0]!.options.emit(event);
  await runs[0]!.options.emit(event);
  expect((await jobs.get("owner", "job")).usage["model"]).toEqual(usage);
});

test("only the first answer to an open question is accepted", async () => {
  const { jobs, runs } = await fixture();
  await jobs.submit("owner", "job", input());
  await until(() => runs.length === 1);
  await runs[0]!.options.emit({
    type: "question",
    jobId: "job",
    assignmentId: "one",
    question: { id: "question", text: "Which?" },
  });
  runs[0]!.finish({ status: "question", sessionId: "session" });
  await jobs.idle();
  const answers = await Promise.allSettled(
    ["answer-a", "answer-b"].map((submissionId) =>
      jobs.message(
        "owner",
        "job",
        {
          submissionId,
          questionId: "question",
          task: "Choose A",
          context: "current",
        },
        "answer",
      ),
    ),
  );
  expect(
    answers.filter((answer) => answer.status === "fulfilled"),
  ).toHaveLength(1);
  await until(() => runs.length === 2);
  expect(runs[1]!.assignment.task).toBe("Choose A");
  expect(runs[1]!.options.resume).toBe("session");
});

test("stopped assignments cannot publish late reports or questions", async () => {
  const { jobs, runs } = await fixture();
  await jobs.submit("owner", "job", input());
  await until(() => runs.length === 1);
  await jobs.stop("owner", "job");
  await runs[0]!.options.emit({
    type: "report",
    jobId: "job",
    assignmentId: "one",
    text: "late result",
  });
  await jobs.idle();
  expect((await jobs.get("owner", "job")).status).toBe("stopped");
  expect(JSON.stringify(await jobs.history("owner", "job"))).not.toContain(
    "late result",
  );
});

test("explicit retry uses a new stable assignment ID", async () => {
  const { jobs, runs } = await fixture();
  await jobs.submit("owner", "job", input());
  await until(() => runs.length === 1);
  runs[0]!.finish({ status: "failed", sessionId: "session" });
  await jobs.idle();
  await jobs.message("owner", "job", { submissionId: "retry-one" }, "retry");
  await until(() => runs.length === 2);
  expect(runs[1]!.assignment.assignmentId).toBe("retry-one");
  await jobs.message("owner", "job", { submissionId: "retry-one" }, "retry");
  expect(runs.map((run) => run.assignment.assignmentId)).toEqual([
    "one",
    "retry-one",
  ]);
});

test("desktop jobs fail closed before acquiring tools or starting native storage", async () => {
  const { jobs, runs, options } = await fixture({
    desktop: async () => {
      throw new Error("must not acquire desktop");
    },
  });
  await jobs.submit("owner", "desktop", input("a", "desktop"));
  await jobs.idle();
  const job = await jobs.get("owner", "desktop");
  expect(job.status).toBe("failed");
  expect(job.detail).toContain("non-persisting");
  expect(job.sessionId).toBeUndefined();
  expect(runs).toEqual([]);
  expect(await readdir(options.dataDir)).toEqual([]);
});

test("restart marks running operations interrupted without replaying them", async () => {
  const { jobs, db, options } = await fixture();
  await jobs.submit("owner", "job", input());
  const restored = Database.deserialize(db.serialize());
  const recovered = new JobController({
    ...options,
    db: restored,
    appendEvent: () => {},
  });
  try {
    await recovered.recover();
    expect((await recovered.get("owner", "job")).status).toBe("interrupted");
    await recovered.idle();
    expect((await recovered.get("owner", "job")).detail).toContain(
      "not replayed",
    );
  } finally {
    await recovered.close();
    restored.close();
  }
});

test("startup discards interrupted desktop native storage without replaying it", async () => {
  const { jobs, db, options, runs } = await fixture();
  await jobs.submit("owner", "desktop", input("a", "desktop"));
  await jobs.idle();
  const job = await jobs.get("owner", "desktop");
  job.status = "running";
  job.sessionId = "unsafe-native-session";
  db.query(
    "UPDATE station_jobs SET status='running',data=? WHERE id='desktop'",
  ).run(JSON.stringify(job));
  const native = path.join(options.dataDir, "jobs", "desktop", "sessions");
  await mkdir(native, { recursive: true });
  await writeFile(path.join(native, "raw.jsonl"), "filled-secret screenshot");
  await jobs.recover();
  expect((await jobs.get("owner", "desktop")).status).toBe("interrupted");
  expect((await jobs.get("owner", "desktop")).sessionId).toBeUndefined();
  expect(await readdir(path.join(options.dataDir, "jobs"))).toEqual([]);
  expect(runs).toEqual([]);
  expect(JSON.stringify(await jobs.history("owner", "desktop"))).not.toContain(
    "filled-secret",
  );
});

test("workspace deletion purges job records, receipts, history and native files", async () => {
  const { jobs, db, runs, options } = await fixture();
  await jobs.submit("owner", "job", input());
  await until(() => runs.length === 1);
  const native = path.join(options.dataDir, "jobs", "job");
  await writeFile(path.join(native, "legacy-secret"), "filled-secret");
  await jobs.removeWorkspace("owner", "workspace");
  await expect(
    runs[0]!.options.emit({
      type: "report",
      jobId: "job",
      assignmentId: "one",
      text: "late-secret",
    }),
  ).rejects.toThrow("not found");
  for (const table of [
    "station_jobs",
    "station_job_history",
    "station_job_submissions",
  ]) {
    expect(db.query(`SELECT * FROM ${table}`).all()).toEqual([]);
  }
  await expect(jobs.get("owner", "job")).rejects.toThrow("not found");
  expect(await readdir(path.join(options.dataDir, "jobs"))).toEqual([]);
});

test("failed native cleanup retains job records for another deletion attempt", async () => {
  const { jobs, db, runs, options } = await fixture();
  await jobs.submit("owner", "job", input());
  await until(() => runs.length === 1);
  runs[0]!.finish({ status: "completed", sessionId: "session" });
  await jobs.idle();
  const nativeRoot = path.join(options.dataDir, "jobs");
  await rm(nativeRoot, { recursive: true });
  await writeFile(nativeRoot, "not a directory");
  await expect(jobs.removeWorkspace("owner", "workspace")).rejects.toThrow();
  expect(db.query("SELECT id FROM station_jobs").all()).toEqual([
    { id: "job" },
  ]);
  expect(db.query("SELECT job FROM station_job_submissions").all()).toEqual([
    { job: "job" },
  ]);
  await rm(nativeRoot);
  await jobs.removeWorkspace("owner", "workspace");
  expect(db.query("SELECT id FROM station_jobs").all()).toEqual([]);
});

test("workspace deletion leaves another workspace's jobs available", async () => {
  const { jobs, runs } = await fixture({
    assertWorkspace: (owner) => {
      if (owner !== "owner") throw new Error("Not owned");
    },
  });
  await jobs.submit("owner", "job", input());
  await jobs.submit("owner", "other", {
    ...input(),
    workspaceId: "other-workspace",
  });
  await until(() => runs.length === 2);
  await jobs.removeWorkspace("owner", "workspace");
  expect((await jobs.get("owner", "other")).status).toBe("running");
});

test("workspace deletion rejects a different owner without stopping their jobs", async () => {
  const { jobs, runs } = await fixture();
  await jobs.submit("owner", "job", input());
  await until(() => runs.length === 1);
  await expect(jobs.removeWorkspace("stranger", "workspace")).rejects.toThrow(
    "Not owned",
  );
  expect((await jobs.get("owner", "job")).status).toBe("running");
});

test("event persistence failure rolls back the accepted job", async () => {
  const { jobs, db } = await fixture({
    appendEvent: () => {
      throw new Error("disk full");
    },
  });
  await expect(jobs.submit("owner", "job", input())).rejects.toThrow(
    "disk full",
  );
  expect(db.query("SELECT * FROM station_jobs").all()).toEqual([]);
  expect(db.query("SELECT * FROM station_job_submissions").all()).toEqual([]);
  expect(db.query("SELECT * FROM station_job_history").all()).toEqual([]);
});

test("HTTP routes validate payloads and page only caller-owned history", async () => {
  const { jobs } = await fixture();
  const http = jobsHttp(jobs);
  const request = (pathname: string, method = "GET", value?: unknown) =>
    new Request(`http://station/v1/jobs/job${pathname}`, {
      method,
      ...(value !== undefined ? { body: JSON.stringify(value) } : {}),
    });
  expect((await http.fetch("owner", request("", "PUT", input())))!.status).toBe(
    200,
  );
  expect((await http.fetch("owner", request("/history?limit=1")))!.status).toBe(
    200,
  );
  expect((await http.fetch("stranger", request("/history")))!.status).toBe(404);
  expect(
    (await http.fetch(
      "owner",
      request("/messages", "POST", { task: "missing id" }),
    ))!.status,
  ).toBe(400);
  expect(
    (await http.fetch("owner", request("/history?after=-1")))!.status,
  ).toBe(400);
  expect((await http.fetch("owner", request("/stop", "POST")))!.status).toBe(
    200,
  );
});
