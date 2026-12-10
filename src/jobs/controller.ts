import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { JobEngine } from "./engine";
import { cleanRamAssignments, createRamAssignment } from "./ram-runtime";
import { sanitizeNativeStorage } from "./native-storage";
import type { JobEngineOptions, JobEvent } from "./engine";
import type { AxonClientTool } from "./conversation-session";
import type { WorkspaceToolHookTarget } from "./guest-bridge";
import type { RpcGuestConfig } from "./rpc-client";

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const Assignment = z
  .object({
    submissionId: Id,
    task: z.string().trim().min(1).max(128_000),
    context: z.string().max(512_000),
  })
  .strict();
export const JobSubmission = Assignment.extend({
  workspaceId: Id,
  kind: z.enum(["coding", "desktop"]),
  login: z.boolean().optional(),
  model: z
    .object({
      url: z.url(),
      model: z.string().min(1).max(256),
      thinking: z.string().max(64).optional(),
    })
    .strict(),
  mcp: z
    .array(
      z.object({ name: z.string().min(1).max(128), url: z.url() }).strict(),
    )
    .max(32)
    .default([]),
}).strict();
export const JobMessage = Assignment;
export const JobAnswer = Assignment.extend({ questionId: Id }).strict();
export const JobRetry = z.object({ submissionId: Id }).strict();
export type JobInput = z.infer<typeof JobSubmission>;
const Status = z.enum([
  "queued",
  "running",
  "question",
  "completed",
  "failed",
  "stopped",
  "interrupted",
]);
const Question = z.object({
  id: z.string(),
  text: z.string(),
  options: z.array(z.string()).optional(),
  multiple: z.boolean().optional(),
});
const Usage = z.object({
  input: z.number(),
  output: z.number(),
  cache_read: z.number(),
  cache_write: z.number(),
  reasoning: z.number(),
  cost: z.number(),
});
const RecordSchema = z.object({
  id: Id,
  owner: z.string(),
  workspaceId: Id,
  kind: z.enum(["coding", "desktop"]),
  input: JobSubmission,
  status: Status,
  assignmentId: Id,
  task: z.string(),
  context: z.string(),
  sessionId: z.string().optional(),
  question: Question.optional(),
  detail: z.string().optional(),
  usage: z.record(z.string(), Usage),
});
const EventBase = z.object({ jobId: Id, assignmentId: Id });
const EventSchema = z.discriminatedUnion("type", [
  EventBase.extend({
    type: z.literal("status"),
    status: Status,
    detail: z.string().optional(),
  }),
  EventBase.extend({
    type: z.literal("session"),
    sessionId: z.string(),
    interrupted: z.boolean(),
  }),
  EventBase.extend({ type: z.literal("question"), question: Question }),
  EventBase.extend({ type: z.literal("report"), text: z.string() }),
  EventBase.extend({
    type: z.literal("usage"),
    model: z.string(),
    usage: Usage,
  }),
  EventBase.extend({ type: z.literal("history"), page: z.json() }),
  EventBase.extend({ type: z.literal("interrupted"), detail: z.string() }),
]);
const ResultSchema = z.object({
  status: z.enum(["completed", "question", "stopped", "failed"]),
  sessionId: z.string(),
  detail: z.string().optional(),
});
export type JobStatus = z.infer<typeof Status>;
export type JobRecord = z.infer<typeof RecordSchema>;
export type StationJobEvent = z.infer<typeof EventSchema>;
type ActiveJob = { engine?: Engine; done: Promise<void> };
type JsonValue = z.infer<ReturnType<typeof z.json>>;
export class JobError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
type Engine = Pick<JobEngine, "run" | "stop" | "close">;
export type JobControllerOptions = {
  db: Database;
  dataDir: string;
  workspace: WorkspaceToolHookTarget;
  assertWorkspace(owner: string, workspaceId: string): void | Promise<void>;
  approveEndpoints(
    owner: string,
    input: JobInput,
    jobId: string,
  ): Promise<Pick<JobEngineOptions, "backend" | "mcp">>;
  guest(
    workspaceId: string,
  ): Promise<{ config: RpcGuestConfig; close(): Promise<void> }>;
  desktop(
    owner: string,
    workspaceId: string,
    jobId: string,
  ): Promise<ReadonlyArray<AxonClientTool>>;
  redact(workspaceId: string, text: string): Promise<string>;
  appendEvent(event: StationJobEvent, owner: string): void;
  axonBin?: string;
  desktopRamDir?: string;
  createEngine?: (options: JobEngineOptions) => Engine;
  onError?: (error: unknown) => void;
};

export class JobController {
  private readonly active = new Map<string, ActiveJob>();
  private closed = false;
  private readonly deleting = new Set<string>();
  constructor(private readonly options: JobControllerOptions) {
    options.db.exec(`
      CREATE TABLE IF NOT EXISTS station_jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS station_job_submissions (job TEXT NOT NULL, submission TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(job, submission));
      CREATE TABLE IF NOT EXISTS station_job_history (cursor INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS station_job_history_job ON station_job_history(job, cursor);
      CREATE UNIQUE INDEX IF NOT EXISTS station_desktop_running ON station_jobs(workspace) WHERE kind = 'desktop' AND status = 'running';
    `);
  }
  private read(id: string): JobRecord | undefined {
    const row = this.options.db
      .query<{ data: string }, [string]>(
        "SELECT data FROM station_jobs WHERE id = ?",
      )
      .get(id);
    return row ? RecordSchema.parse(JSON.parse(row.data)) : undefined;
  }
  private require(id: string): JobRecord {
    const job = this.read(id);
    if (!job) {
      throw new JobError("Job not found", 404);
    }
    return job;
  }
  private save(job: JobRecord) {
    this.options.db
      .query(
        "INSERT INTO station_jobs VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, data=excluded.data",
      )
      .run(
        job.id,
        job.owner,
        job.workspaceId,
        job.kind,
        job.status,
        JSON.stringify(job),
      );
  }
  private event(job: JobRecord, event: StationJobEvent) {
    this.options.db
      .query("INSERT INTO station_job_history(job,data) VALUES (?,?)")
      .run(job.id, JSON.stringify(event));
    this.options.appendEvent(event, job.owner);
  }
  private status(job: JobRecord) {
    this.save(job);
    this.event(job, {
      type: "status",
      jobId: job.id,
      assignmentId: job.assignmentId,
      status: job.status,
      ...(job.detail && { detail: job.detail }),
    });
  }
  private transaction<T>(run: () => T): T {
    return this.options.db.transaction(run).immediate();
  }
  private async clean<T>(
    workspace: string,
    value: unknown,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const visit = async (item: JsonValue): Promise<JsonValue> => {
      if (typeof item === "string") {
        return this.options.redact(workspace, item);
      }
      if (Array.isArray(item)) {
        return Promise.all(item.map(visit));
      }
      if (item !== null && typeof item === "object") {
        if ("type" in item && item["type"] === "image") {
          return {
            type: "text",
            text: "[image omitted from persisted history]",
          };
        }
        return Object.fromEntries(
          await Promise.all(
            Object.entries(item).map(
              async ([key, val]) =>
                [
                  await this.options.redact(workspace, key),
                  await visit(val),
                ] as const,
            ),
          ),
        );
      }
      return item;
    };
    const serialized = JSON.stringify(value);
    return schema.parse(await visit(z.json().parse(JSON.parse(serialized))));
  }
  private fingerprint(value: unknown) {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
  }
  private duplicate(job: string, submission: string, fingerprint: string) {
    const row = this.options.db
      .query<{ fingerprint: string }, [string, string]>(
        "SELECT fingerprint FROM station_job_submissions WHERE job=? AND submission=?",
      )
      .get(job, submission);
    if (!row) {
      return false;
    }
    if (row.fingerprint !== fingerprint) {
      throw new JobError(
        "Submission ID already used with different content",
        409,
      );
    }
    return true;
  }
  private receipt(job: string, submission: string, fingerprint: string) {
    this.options.db
      .query("INSERT INTO station_job_submissions VALUES (?,?,?)")
      .run(job, submission, fingerprint);
  }
  async get(owner: string, id: string): Promise<JobRecord> {
    const job = this.read(id);
    if (!job || job.owner !== owner) {
      throw new JobError("Job not found", 404);
    }
    await this.options.assertWorkspace(owner, job.workspaceId);
    return job;
  }
  async history(owner: string, id: string, after = 0, limit = 100) {
    await this.get(owner, id);
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      throw new JobError("Invalid history cursor or limit", 400);
    }
    const rows = this.options.db
      .query<{ cursor: number; data: string }, [string, number, number]>(
        "SELECT cursor,data FROM station_job_history WHERE job=? AND cursor>? ORDER BY cursor LIMIT ?",
      )
      .all(id, after, limit);
    return {
      events: rows.map((row) => ({
        cursor: row.cursor,
        event: EventSchema.parse(JSON.parse(row.data)),
      })),
      cursor: rows.at(-1)?.cursor ?? after,
    };
  }
  async submit(owner: string, id: string, value: unknown) {
    if (this.closed) {
      throw new JobError("Jobs are closing", 503);
    }
    Id.parse(id);
    const input = JobSubmission.parse(value);
    await this.options.assertWorkspace(owner, input.workspaceId);
    await this.options.approveEndpoints(owner, input, id);
    const fingerprint = this.fingerprint({ action: "submit", input });
    const safe = await this.clean(input.workspaceId, input, JobSubmission);
    this.transaction(() => {
      if (this.deleting.has(input.workspaceId)) {
        throw new JobError("Workspace jobs are being deleted", 409);
      }
      const existing = this.read(id);
      if (existing) {
        if (existing.owner !== owner) {
          throw new JobError("Job not found", 404);
        }
        if (this.duplicate(id, input.submissionId, fingerprint)) {
          return;
        }
        throw new JobError("Job already exists", 409);
      }
      const job: JobRecord = {
        id,
        owner,
        workspaceId: input.workspaceId,
        kind: input.kind,
        input: safe,
        status: "queued",
        assignmentId: input.submissionId,
        task: safe.task,
        context: safe.context,
        usage: {},
      };
      this.receipt(id, input.submissionId, fingerprint);
      this.status(job);
    });
    this.pump();
    return this.get(owner, id);
  }
  async message(
    owner: string,
    id: string,
    value: unknown,
    action: "message" | "answer" | "retry" = "message",
  ) {
    if (this.closed) {
      throw new JobError("Jobs are closing", 503);
    }
    const input =
      action === "answer"
        ? JobAnswer.parse(value)
        : action === "retry"
          ? JobRetry.parse(value)
          : JobMessage.parse(value);
    const original = await this.get(owner, id);
    const fingerprint = this.fingerprint({ action, input });
    const assignment =
      action === "retry"
        ? undefined
        : await this.clean(
            original.workspaceId,
            input,
            JobMessage.pick({ task: true, context: true }).strip(),
          );
    this.transaction(() => {
      const job = this.require(id);
      if (this.deleting.has(job.workspaceId)) {
        throw new JobError("Workspace jobs are being deleted", 409);
      }
      if (this.duplicate(id, input.submissionId, fingerprint)) {
        return;
      }
      if (
        this.active.has(id) ||
        job.status === "running" ||
        job.status === "queued"
      ) {
        throw new JobError("Job is busy", 409);
      }
      if (
        action === "answer" &&
        (!("questionId" in input) ||
          job.question?.id !== input.questionId ||
          job.status !== "question")
      ) {
        throw new JobError("Question is no longer open", 409);
      }
      if (action !== "answer" && job.status === "question") {
        throw new JobError("Answer the open question first", 409);
      }
      if (
        action === "retry" &&
        !["failed", "stopped", "interrupted"].includes(job.status)
      ) {
        throw new JobError("Job cannot be retried", 409);
      }
      job.assignmentId = input.submissionId;
      if (assignment) {
        job.task = assignment.task;
        job.context = assignment.context;
      }
      job.question = undefined;
      job.detail = undefined;
      job.status = "queued";
      this.receipt(id, input.submissionId, fingerprint);
      this.status(job);
    });
    this.pump();
    return this.get(owner, id);
  }
  async stop(owner: string, id: string) {
    await this.get(owner, id);
    this.transaction(() => {
      const job = this.require(id);
      if (job.status === "stopped") {
        return;
      }
      job.status = "stopped";
      job.question = undefined;
      this.status(job);
    });
    await this.active.get(id)?.engine?.stop();
    this.pump();
    return this.get(owner, id);
  }
  async recover() {
    if (this.active.size) {
      throw new Error("Cannot recover an active controller");
    }
    if (this.options.desktopRamDir) {
      await cleanRamAssignments(this.options.desktopRamDir);
    }
    for (const { id } of this.options.db
      .query<{ id: string }, []>(
        "SELECT id FROM station_jobs WHERE kind='desktop'",
      )
      .all()) {
      await rm(path.join(this.options.dataDir, "jobs", id), {
        recursive: true,
        force: true,
      });
      const job = this.require(id);
      job.sessionId = undefined;
      this.save(job);
    }
    this.transaction(() => {
      for (const { id } of this.options.db
        .query<{ id: string }, []>(
          "SELECT id FROM station_jobs WHERE status='running'",
        )
        .all()) {
        const job = this.require(id);
        job.status = "interrupted";
        job.question = undefined;
        job.detail =
          "Station restarted; previous effects are uncertain and were not replayed.";
        this.status(job);
      }
    });
    this.pump();
  }
  private pump() {
    if (this.closed) {
      return;
    }
    for (const { id } of this.options.db
      .query<{ id: string }, []>(
        "SELECT id FROM station_jobs WHERE status='queued' ORDER BY rowid",
      )
      .all()) {
      if (this.active.has(id)) {
        continue;
      }
      const claimed = this.transaction(() => {
        const job = this.require(id);
        if (job.status !== "queued" || this.deleting.has(job.workspaceId)) {
          return false;
        }
        if (job.kind === "desktop") {
          const busy = this.options.db
            .query(
              "SELECT id FROM station_jobs WHERE workspace=? AND kind='desktop' AND status='running'",
            )
            .get(job.workspaceId);
          if (
            busy ||
            [...this.active.keys()].some(
              (key) =>
                this.read(key)?.workspaceId === job.workspaceId &&
                this.read(key)?.kind === "desktop",
            )
          ) {
            return false;
          }
        }
        job.status = "running";
        this.status(job);
        return true;
      });
      if (!claimed) {
        continue;
      }
      const active: ActiveJob = {
        done: Promise.resolve(),
      };
      this.active.set(id, active);
      active.done = this.execute(id, active)
        .catch((error: unknown) => this.options.onError?.(error))
        .finally(() => {
          this.active.delete(id);
          this.pump();
        });
    }
  }
  private async execute(id: string, active: ActiveJob) {
    const job = this.require(id);
    let storageDir = path.join(this.options.dataDir, "jobs", id);
    let scratch: Awaited<ReturnType<typeof createRamAssignment>> | undefined;
    let tools: ReadonlyArray<AxonClientTool> | undefined;
    let transport:
      Awaited<ReturnType<JobControllerOptions["guest"]>> | undefined;
    try {
      if (job.kind === "desktop") {
        await rm(storageDir, { recursive: true, force: true });
        if (!this.options.desktopRamDir) {
          throw new Error("Desktop requires configured RAM-only storage");
        }
        scratch = await createRamAssignment(this.options.desktopRamDir);
        storageDir = scratch.directory;
      }
      await this.options.assertWorkspace(job.owner, job.workspaceId);
      const approved = await this.options.approveEndpoints(
        job.owner,
        job.input,
        id,
      );
      if (job.kind === "coding") {
        transport = await this.options.guest(job.workspaceId);
      } else {
        tools = await this.options.desktop(job.owner, job.workspaceId, job.id);
      }
      if (this.read(id)?.status !== "running") {
        return;
      }
      if (job.kind === "coding") {
        await sanitizeNativeStorage(storageDir, (text) =>
          this.options.redact(job.workspaceId, text),
        );
      }
      const cwd = path.join(storageDir, "host-empty");
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      if (this.read(id)?.status !== "running") {
        return;
      }
      const engine = (
        this.options.createEngine ?? ((options) => new JobEngine(options))
      )({
        jobId: id,
        workspaceId: job.workspaceId,
        kind: job.kind,
        storageDir,
        cwd,
        ...approved,
        ...(this.options.axonBin && { axonBin: this.options.axonBin }),
        ...(transport && { guest: transport.config }),
        workspace: this.options.workspace,
        ...(tools && {
          desktopTools: tools,
          redactDesktop: (text: string) =>
            this.options.redact(job.workspaceId, text),
        }),
        ...(job.kind === "coding" &&
          job.sessionId && { resume: job.sessionId }),
        emit: (event) => this.acceptEvent(job, event),
      });
      active.engine = engine;
      const result = await engine.run({
        assignmentId: job.assignmentId,
        task: job.task,
        context: job.context,
      });
      const safe = await this.clean(job.workspaceId, result, ResultSchema);
      this.transaction(() => {
        const current = this.require(id);
        if (
          current.status !== "running" ||
          current.assignmentId !== job.assignmentId
        ) {
          return;
        }
        current.status =
          safe.status === "question" && !current.question
            ? "failed"
            : safe.status;
        current.detail = safe.detail;
        current.sessionId = job.kind === "coding" ? safe.sessionId : undefined;
        this.status(current);
      });
    } catch (error) {
      this.transaction(() => {
        const current = this.require(id);
        if (
          current.status !== "running" ||
          current.assignmentId !== job.assignmentId
        ) {
          return;
        }
        current.status = "failed";
        current.sessionId =
          job.kind === "desktop" ? undefined : current.sessionId;
        current.detail =
          job.kind === "desktop"
            ? "Desktop requires protected tools and verified RAM-only non-persisting runtime. Previous effects may be uncertain."
            : "Job failed; previous effects may be uncertain. Explicit retry required.";
        this.status(current);
      });
      this.options.onError?.(error);
    } finally {
      try {
        await active.engine?.close();
      } finally {
        try {
          if (job.kind === "desktop") {
            await scratch?.close();
          } else {
            await sanitizeNativeStorage(storageDir, (text) =>
              this.options.redact(job.workspaceId, text),
            );
          }
        } finally {
          await transport?.close();
        }
      }
    }
  }
  private async acceptEvent(job: JobRecord, event: JobEvent) {
    if (
      job.kind === "desktop" &&
      (event.type === "history" || event.type === "session")
    ) {
      return;
    }
    const safe = await this.clean(job.workspaceId, event, EventSchema);
    this.transaction(() => {
      const current = this.require(job.id);
      if (
        current.status !== "running" ||
        current.assignmentId !== job.assignmentId
      ) {
        return;
      }
      if (event.type === "session") {
        current.sessionId = event.sessionId;
      }
      if (safe.type === "question") {
        current.question = safe.question;
      }
      if (safe.type === "usage") {
        current.usage[safe.model] = safe.usage;
      }
      this.save(current);
      this.event(current, safe);
    });
  }
  async removeWorkspace(owner: string, workspaceId: string) {
    await this.options.assertWorkspace(owner, workspaceId);
    if (this.deleting.has(workspaceId)) {
      throw new JobError("Workspace jobs are being deleted", 409);
    }
    this.deleting.add(workspaceId);
    try {
      const rows = this.options.db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM station_jobs WHERE owner=? AND workspace=?",
        )
        .all(owner, workspaceId);
      for (const { id } of rows) {
        await this.stop(owner, id);
      }
      await Promise.all(rows.map(({ id }) => this.active.get(id)?.done));
      for (const { id } of rows) {
        await rm(path.join(this.options.dataDir, "jobs", id), {
          recursive: true,
          force: true,
        });
      }
      this.transaction(() => {
        for (const { id } of rows) {
          this.options.db
            .query("DELETE FROM station_job_history WHERE job=?")
            .run(id);
          this.options.db
            .query("DELETE FROM station_job_submissions WHERE job=?")
            .run(id);
          this.options.db.query("DELETE FROM station_jobs WHERE id=?").run(id);
        }
      });
    } finally {
      this.deleting.delete(workspaceId);
      this.pump();
    }
  }
  async idle() {
    while (this.active.size) {
      await Promise.all([...this.active.values()].map((item) => item.done));
    }
  }
  async close() {
    this.closed = true;
    for (const id of this.active.keys()) {
      const job = this.require(id);
      await this.stop(job.owner, id);
    }
    await this.idle();
  }
}
