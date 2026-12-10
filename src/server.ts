import { Database } from "bun:sqlite";
import { z } from "zod";
import { authenticate } from "./auth";
import { BrokerError } from "./broker";
import { Jobs } from "./jobs";
import { Input, Ledger, publicJob } from "./ledger";

const token = process.env["STATION_TOKEN"];
const path = process.env["STATION_DB"];
if (!token || !path) {
  throw new Error("Set STATION_TOKEN and STATION_DB on a durable volume");
}
const db = new Database(path, { create: true });
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
const ledger = new Ledger(db);
const jobs = new Jobs(ledger);
const json = (value: unknown, status = 200) => Response.json(value, { status });
const start = Input.extend({
  base: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  bundle: z
    .string()
    .min(1)
    .max(64 * 1024 * 1024),
  model: z.string().regex(/^[\w.:-]+\/[\w./:-]+$/),
  prompt: z.string().min(1).max(100_000),
}).strict();
const answer = z
  .object({
    question_id: z.string().min(1),
    selected: z.array(z.number().int().nonnegative()).min(1),
  })
  .strict();
Bun.serve({
  port: Number(process.env["PORT"] ?? 8080),
  maxRequestBodySize: 70 * 1024 * 1024,
  async fetch(req) {
    if (!authenticate(req, { crumble: token })) {
      return json({ error: "Unauthorized" }, 401);
    }
    const { pathname, searchParams } = new URL(req.url);
    const owner = searchParams.get("owner");
    try {
      if (req.method === "POST" && pathname === "/v1/jobs") {
        const row = ledger.start(start.parse(await req.json()));
        return json(publicJob(row), 202);
      }
      if (!owner) {
        return json({ error: "Missing owner" }, 400);
      }
      if (req.method === "GET" && pathname === "/v1/events") {
        return json({
          events: ledger
            .events(owner, Number(searchParams.get("after") ?? 0))
            .map(({ cursor, ...rest }) => ({ id: cursor, ...rest })),
        });
      }
      const match = /^\/v1\/jobs\/([\w-]+)(?:\/(answer|stop))?$/.exec(pathname);
      const id = match?.[1];
      if (!id) {
        return json({ error: "Not found" }, 404);
      }
      const row = ledger.get(owner, id);
      if (!row) {
        return json({ error: "Not found" }, 404);
      }
      if (req.method === "GET" && !match?.[2]) {
        return json(publicJob(row));
      }
      if (req.method === "POST" && match?.[2] === "stop") {
        return json(publicJob(await jobs.stop(owner, id)), 202);
      }
      if (req.method === "POST" && match?.[2] === "answer") {
        const input = answer.parse(await req.json());
        return json(
          await jobs.answer(owner, id, input.question_id, input.selected),
        );
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof BrokerError) {
        return json(
          { code: error.code, reason: error.reason, error: error.message },
          error.code === "stale_question" ? 409 : 503,
        );
      }
      if (
        (error instanceof Error && error.name === "ZodError") ||
        error instanceof SyntaxError
      ) {
        return json({ error: "Invalid request" }, 400);
      }
      const message = error instanceof Error ? error.message : "Unknown error";
      if (message === "Invalid event cursor") {
        return json({ error: message }, 400);
      }
      if (
        [
          "Job started with different content",
          "No active worker",
          "Another answer is awaiting confirmation",
          "Provisioning outcome unknown; manual reconciliation required",
        ].includes(message)
      ) {
        return json({ error: message }, 409);
      }
      return json({ error: "Service unavailable" }, 503);
    }
  },
});
ledger.expire(Date.now());
setInterval(() => ledger.expire(Date.now()), 60_000);
setInterval(() => jobs.tick(), 250);
