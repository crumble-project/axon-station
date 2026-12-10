import { Database } from "bun:sqlite";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { startScriptedSomaServer } from "./scripted-soma.ts";
import {
  cleanupProvider,
  makeBundle,
  prepareProvider,
  until,
} from "./support.ts";

const jsonSchema = z.json();
type JsonValue = z.infer<typeof jsonSchema>;

const jobSchema = z
  .object({
    id: z.string(),
    status: z.string(),
    question: z.object({ question_id: z.string() }).passthrough().nullable(),
    result: z.unknown(),
    sessionId: z.string().nullable(),
  })
  .passthrough();
export type Job = z.infer<typeof jobSchema>;
const eventsSchema = z.object({
  events: z.array(
    z
      .object({
        id: z.union([z.string(), z.number()]),
        jobId: z.string(),
        type: z.string(),
        data: z.unknown(),
      })
      .passthrough(),
  ),
});
export type JobEvent = z.infer<typeof eventsSchema>["events"][number];
export const enabled = Boolean(
  process.env["STATION_E2E_AXON_BIN"] &&
  process.env["STATION_E2E_GLIA_BIN"] &&
  process.env["STATION_E2E_CWD"],
);
export async function startStationFixture() {
  const axon = process.env["STATION_E2E_AXON_BIN"];
  const glia = process.env["STATION_E2E_GLIA_BIN"];
  const cwdValue = process.env["STATION_E2E_CWD"];
  if (!axon || !glia || !cwdValue) {
    throw new Error(
      "Set STATION_E2E_AXON_BIN, STATION_E2E_GLIA_BIN, STATION_E2E_CWD",
    );
  }
  const cwd: string = cwdValue;
  const root = await mkdtemp("/tmp/station-");
  const provider = join(root, "provider");
  const bin = await prepareProvider(provider, axon, glia);
  const soma = startScriptedSomaServer();
  const bundle = await makeBundle(join(root, "input"));
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = listener.port;
  void listener.stop(true);
  const url = `http://127.0.0.1:${port}`;
  const token = "station-local-test-token";
  const owner = "fixture-owner";
  const env = {
    PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    HOME: root,
    TMPDIR: root,
    STATION_TOKEN: token,
    STATION_DB: join(root, "station.sqlite"),
    PORT: String(port),
    STATION_RAILWAY_PROJECT: "local-project",
    STATION_RAILWAY_ENVIRONMENT: "local-environment",
    STATION_RAILWAY_CHECKPOINT: "local-pinned-image",
    STATION_MODEL_URL: soma.url,
    STATION_MODEL_TOKEN: soma.token,
  };
  let station: Bun.Subprocess | undefined;
  let generation = 0;
  async function request(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<JsonValue> {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(
        `${method} ${path}: ${response.status} ${await response.text()}`,
      );
    }
    return jsonSchema.parse(await response.json());
  }
  async function start() {
    station = Bun.spawn([process.execPath, "src/server.ts"], {
      cwd,
      env,
      stdin: "ignore",
      stdout: Bun.file(join(root, `station-${generation}.stdout`)),
      stderr: Bun.file(join(root, `station-${generation++}.stderr`)),
    });
    await until(async () => {
      if (station?.exitCode !== null) {
        throw new Error(`Station exited; inspect ${root}`);
      }
      try {
        await request(`/v1/events?owner=${owner}&after=0`);
        return true;
      } catch {
        return false;
      }
    }, "Station HTTP ready");
  }
  async function crash() {
    if (station && station.exitCode === null) {
      station.kill("SIGKILL");
      await station.exited;
    }
  }
  const job = async (id: string) =>
    jobSchema.parse(await request(`/v1/jobs/${id}?owner=${owner}`));
  const events = async (after: string | number = 0) =>
    eventsSchema.parse(
      await request(`/v1/events?owner=${owner}&after=${after}`),
    );
  try {
    await start();
  } catch (error) {
    await crash();
    soma.stop();
    await cleanupProvider(provider);
    throw error;
  }
  return {
    root,
    provider,
    soma,
    bundle,
    job,
    events,
    request,
    crash,
    start,
    async submit(
      prompt: string,
      id = crypto.randomUUID(),
      model = "chatgpt/gpt-6.1-sol",
    ) {
      await request("/v1/jobs", "POST", {
        id,
        owner,
        ...bundle,
        prompt,
        model,
      });
      return id;
    },
    answer(id: string, question_id: string, selected: Array<number>) {
      return request(`/v1/jobs/${id}/answer?owner=${owner}`, "POST", {
        question_id,
        selected,
      });
    },
    stopJob(id: string) {
      return request(`/v1/jobs/${id}/stop?owner=${owner}`, "POST");
    },
    async waitJob(id: string, predicate: (job: Job) => boolean) {
      let value = await job(id);
      await until(async () => {
        value = await job(id);
        return predicate(value);
      }, `job ${id}: ${predicate}`);
      return value;
    },
    async close() {
      await crash();
      await cleanupProvider(provider);
      soma.stop();
    },
  };
}
export class CrumbleReceiver {
  private db: Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, job TEXT NOT NULL, payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS deliveries (event TEXT PRIMARY KEY, job TEXT NOT NULL)",
    );
  }
  ingest(events: Array<JobEvent>) {
    const receipt = this.db.prepare(
      "INSERT OR IGNORE INTO receipts VALUES (?, ?, ?)",
    );
    const delivery = this.db.prepare("INSERT INTO deliveries VALUES (?, ?)");
    this.db.transaction(() => {
      for (const event of events) {
        if (event.type !== "terminal") {
          continue;
        }
        const key = JSON.stringify(["fixture-owner", event.jobId, "terminal"]);
        if (receipt.run(key, event.jobId, JSON.stringify(event)).changes) {
          delivery.run(key, event.jobId);
        }
      }
    })();
  }
  count(job: string) {
    return (
      this.db
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM deliveries WHERE job = ?",
        )
        .get(job)?.n ?? 0
    );
  }
  close() {
    this.db.close();
  }
}
