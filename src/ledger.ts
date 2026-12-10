import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";

const Input = z.object({
  owner: z.string(),
  id: z.string(),
  base: z.string(),
  bundle: z.string(),
  model: z.string(),
  prompt: z.string(),
});
const State = z.enum([
  "queued",
  "running",
  "question",
  "stopping",
  "completed",
  "failed",
  "stopped",
  "interrupted",
]);
const Record = z.object({
  input: Input,
  status: State,
  createdAt: z.number(),
  updatedAt: z.number(),
  finishedAt: z.number().optional(),
  sandboxId: z.string().optional(),
  sessionId: z.string().optional(),
  question: z
    .object({
      id: z.string(),
      text: z.string(),
      options: z.array(z.string()).optional(),
    })
    .optional(),
  answerIntent: z
    .object({ questionId: z.string(), text: z.string() })
    .optional(),
  result: z.string().optional(),
  failure: z.string().optional(),
  summary: z.string().optional(),
});
export type StartInput = z.infer<typeof Input>;
export type Status = z.infer<typeof State>;
export type Job = z.infer<typeof Record>;
export type PublicJob = Omit<Job, "input"> & { id: string };
export function publicJob({ input, ...state }: Job): PublicJob {
  return { id: input.id, ...state };
}
export type LedgerEvent = {
  cursor: number;
  jobId: string;
  type: string;
  data: unknown;
};
const terminal = (status: Status) =>
  ["completed", "failed", "stopped", "interrupted"].includes(status);
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
function fingerprint(input: StartInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify([input.base, input.bundle, input.model, input.prompt]),
    )
    .digest("hex");
}
export class Ledger {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        owner TEXT NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        row TEXT NOT NULL, finished INTEGER, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS events (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL,
        job TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS owner_events ON events(owner,cursor);
      CREATE UNIQUE INDEX IF NOT EXISTS terminal_event ON events(owner,job) WHERE type='terminal';
    `);
  }
  get(owner: string, id: string): Job | undefined {
    const stored = this.db
      .query<{ row: string }, [string, string]>(
        "SELECT row FROM jobs WHERE owner=? AND id=?",
      )
      .get(owner, id);
    return stored ? Record.parse(JSON.parse(stored.row)) : undefined;
  }
  start(input: StartInput): Job {
    input = Input.parse(input);
    return this.db
      .transaction(() => {
        const hash = fingerprint(input);
        const stored = this.db
          .query<{ fingerprint: string; row: string }, [string, string]>(
            "SELECT fingerprint,row FROM jobs WHERE owner=? AND id=?",
          )
          .get(input.owner, input.id);
        if (stored) {
          if (stored.fingerprint !== hash) {
            throw new Error("Job started with different content");
          }
          return Record.parse(JSON.parse(stored.row));
        }
        const now = Date.now();
        const job: Job = {
          input,
          status: "queued",
          createdAt: now,
          updatedAt: now,
        };
        this.db
          .query("INSERT INTO jobs VALUES (?,?,?,?,NULL)")
          .run(input.owner, input.id, hash, JSON.stringify(job));
        this.append(job, "status", publicJob(job));
        return job;
      })
      .immediate();
  }
  update(row: Job, eventType?: string, data?: unknown): Job {
    row = Record.parse(row);
    return this.db
      .transaction(() => {
        const { owner, id } = row.input;
        const latest = this.get(owner, id);
        if (!latest) {
          throw new Error("Job not found");
        }
        if (fingerprint(latest.input) !== fingerprint(row.input)) {
          throw new Error("Immutable input changed");
        }
        if (terminal(latest.status)) {
          return latest;
        }
        if (eventType === "terminal" && !terminal(row.status)) {
          throw new Error("Terminal event requires terminal status");
        }
        const now = Date.now();
        const saved: Job = {
          ...row,
          createdAt: latest.createdAt,
          updatedAt: now,
        };
        if (terminal(row.status)) {
          saved.finishedAt = now;
        } else {
          delete saved.finishedAt;
        }
        this.db
          .query("UPDATE jobs SET row=?,finished=? WHERE owner=? AND id=?")
          .run(JSON.stringify(saved), saved.finishedAt ?? null, owner, id);
        this.append(
          saved,
          terminal(saved.status) ? "terminal" : (eventType ?? "status"),
          data ?? publicJob(saved),
        );
        return saved;
      })
      .immediate();
  }
  active(): Array<Job> {
    return this.db
      .query<{ row: string }, []>(
        "SELECT row FROM jobs WHERE finished IS NULL ORDER BY owner,id",
      )
      .all()
      .map(({ row }) => Record.parse(JSON.parse(row)));
  }
  events(owner: string, after: number): Array<LedgerEvent> {
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new Error("Invalid event cursor");
    }
    return this.db
      .query<
        { cursor: number; job: string; type: string; data: string },
        [string, number]
      >(
        "SELECT cursor,job,type,data FROM events WHERE owner=? AND cursor>? ORDER BY cursor LIMIT 100",
      )
      .all(owner, after)
      .map((row) => ({
        cursor: row.cursor,
        jobId: row.job,
        type: row.type,
        data: JSON.parse(row.data) as unknown,
      }));
  }
  expire(now: number): number {
    return this.db
      .transaction(() => {
        this.db
          .query(
            "DELETE FROM events WHERE EXISTS (SELECT 1 FROM jobs WHERE jobs.owner=events.owner AND jobs.id=events.job AND finished<=?)",
          )
          .run(now - RETENTION_MS);
        return this.db
          .query("DELETE FROM jobs WHERE finished<=?")
          .run(now - RETENTION_MS).changes;
      })
      .immediate();
  }
  private append(row: Job, type: string, data: unknown): void {
    this.db
      .query("INSERT INTO events(owner,job,type,data) VALUES (?,?,?,?)")
      .run(row.input.owner, row.input.id, type, JSON.stringify(data));
  }
}
