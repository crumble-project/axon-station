import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prompts } from "./scripted-soma.ts";
import {
  CrumbleReceiver,
  enabled,
  startStationFixture,
} from "./station-fixture.ts";
import { alive, processTree, run, sandboxes, until } from "./support.ts";

const gate = enabled ? test : test.skip;
gate(
  "an unadvertised model fails once and its sandbox is confirmed destroyed",
  async () => {
    const f = await startStationFixture();
    try {
      const id = await f.submit(
        prompts.question,
        crypto.randomUUID(),
        "chatgpt/absent",
      );
      const job = await f.waitJob(id, (j) => j.status === "failed");
      expect(job["failure"]).toContain(
        'model "chatgpt/absent" was not advertised',
      );
      expect(
        (await f.events()).events.filter(
          (e) => e.jobId === id && e.type === "terminal",
        ),
      ).toHaveLength(1);
      const dirs = await sandboxes(f.provider);
      expect(dirs).toHaveLength(1);
      expect(await Bun.file(join(dirs[0] ?? "", "destroyed")).exists()).toBe(
        true,
      );
    } finally {
      await f.close();
    }
  },
  45_000,
);
async function worker(provider: string) {
  const dirs = await sandboxes(provider);
  expect(dirs).toHaveLength(1);
  const dir = dirs[0];
  if (!dir) {
    throw new Error("Missing sandbox");
  }
  const broker = Number(await readFile(join(dir, "broker.pid"), "utf8"));
  const children = await processTree(broker);
  const table = await run(["ps", "-axo", "pid=,comm="]);
  const workers = children.filter((pid) =>
    table.split("\n").some((line) => {
      const [id, ...command] = line.trim().split(/\s+/);
      return (
        Number(id) === pid &&
        command.join(" ") === process.env["STATION_E2E_AXON_BIN"]
      );
    }),
  );
  expect(workers).toHaveLength(1);
  const pid = workers[0];
  if (!pid) {
    throw new Error(`Real Axon worker not found: ${table}`);
  }
  return { dir, broker, pid };
}

gate(
  "SIGKILL and restart restores the same worker's question without replaying the prompt",
  async () => {
    const f = await startStationFixture();
    try {
      const id = crypto.randomUUID();
      expect(
        await Promise.all([
          f.submit(prompts.question, id),
          f.submit(prompts.question, id),
        ]),
      ).toEqual([id, id]);
      const before = await f.waitJob(
        id,
        (job) => job.status === "waiting" && job.question !== null,
      );
      const q = before.question;
      if (!q) {
        throw new Error("Missing question");
      }
      const original = await worker(f.provider);
      expect(before.sessionId).toBeTruthy();
      await f.crash();
      expect(alive(original.pid)).toBe(true);
      await f.start();
      const recovered = await f.waitJob(
        id,
        (job) => job.status === "waiting" && job.question !== null,
      );
      expect(recovered.question).toEqual(q);
      expect(recovered.sessionId).toBe(before.sessionId);
      expect((await worker(f.provider)).pid).toBe(original.pid);
      expect(
        f.soma.requests.filter((request) => request.route === prompts.question),
      ).toHaveLength(1);
      const answerPath = `/v1/jobs/${id}/answer?owner=fixture-owner`;
      for (const invalid of [
        {},
        { text: "yes", selected: [0] },
        { text: "  " },
        { selected: [1, 0] },
      ]) {
        expect(
          f.request(answerPath, "POST", {
            question_id: q.question_id,
            ...invalid,
          }),
        ).rejects.toThrow(/400/);
      }
      const reply = { question_id: q.question_id, text: "  free text  " };
      expect(await f.request(answerPath, "POST", reply)).toMatchObject({
        duplicate: false,
        reason: "answered",
      });
      const second = await f.waitJob(
        id,
        (job) =>
          job.status === "waiting" &&
          job.question !== null &&
          job.question.question_id !== q.question_id,
      );
      if (!second.question) {
        throw new Error("Missing second question");
      }
      expect(await f.request(answerPath, "POST", reply)).toMatchObject({
        duplicate: true,
        reason: "answered",
      });
      expect(f.answer(id, q.question_id, [1])).rejects.toThrow(
        /409.*"reason":"answered"/,
      );
      expect((await f.job(id)).question).toEqual(second.question);
      expect((await worker(f.provider)).pid).toBe(original.pid);
      expect(
        f.soma.requests.filter((request) => request.route === prompts.question),
      ).toHaveLength(1);
      await f.answer(id, second.question.question_id, [1]);
      const completed = await f.waitJob(
        id,
        (job) => job.status === "completed",
      );
      expect(completed.result).toEqual({
        kind: "no-change",
        base: f.bundle.base,
      });
    } finally {
      await f.close();
    }
  },
  45_000,
);

gate(
  "terminal outbox survives Station death and Crumble deduplicates replay across receiver restart",
  async () => {
    const f = await startStationFixture();
    const path = join(f.root, "crumble.sqlite");
    let receiver = new CrumbleReceiver(path);
    try {
      const id = await f.submit(prompts.patch);
      await f.waitJob(id, (job) => job.status === "completed");
      const first = (await f.events()).events.filter(
        (event) => event.jobId === id && event.type === "terminal",
      );
      expect(first).toHaveLength(1);
      receiver.ingest(first);
      expect(receiver.count(id)).toBe(1);
      receiver.close();
      receiver = new CrumbleReceiver(path);
      await f.crash();
      await f.start();
      const replay = (await f.events(0)).events.filter(
        (event) => event.jobId === id && event.type === "terminal",
      );
      expect(replay).toEqual(first);
      receiver.ingest(replay);
      receiver.ingest(
        replay.map((event) => ({ ...event, id: `replay-${event.id}` })),
      );
      expect(receiver.count(id)).toBe(1);
      const event = first[0];
      if (!event) {
        throw new Error("Missing terminal event");
      }
      expect(
        (await f.events(event.id)).events.some((item) => item.id === event.id),
      ).toBe(false);
    } finally {
      receiver.close();
      await f.close();
    }
  },
  45_000,
);

gate(
  "Stop destroys the worker and its real TERM-ignoring shell descendant",
  async () => {
    const f = await startStationFixture();
    try {
      const id = await f.submit(prompts.processStop);
      await until(
        async () =>
          f.soma.requests.some(
            (request) => request.route === prompts.processStop,
          ),
        "real model request",
      );
      const original = await worker(f.provider);
      const repo = join(original.dir, "station/repo");
      const counter = async () =>
        Number(
          await readFile(join(repo, "descendant.counter"), "utf8").catch(
            () => "0",
          ),
        );
      await until(async () => (await counter()) >= 2, "real shell descendant");
      const descendant = Number(
        await readFile(join(repo, "descendant.pid"), "utf8"),
      );
      expect(alive(descendant)).toBe(true);
      const initial = await counter();
      await until(
        async () => (await counter()) > initial,
        "counter grows before Stop",
      );
      await f.stopJob(id);
      await f.waitJob(id, (job) => job.status === "stopped");
      await until(
        () => !alive(original.pid) && !alive(descendant),
        "worker and descendant dead",
      );
      const stopped = await counter();
      await Bun.sleep(200);
      expect(await counter()).toBe(stopped);
      const terminal = (await f.events()).events.filter(
        (event) => event.jobId === id && event.type === "terminal",
      );
      expect(terminal).toHaveLength(1);
      expect((await f.job(id)).status).toBe("stopped");
    } finally {
      await f.close();
    }
  },
  45_000,
);

gate(
  "a root yielding before its delayed child does not complete the Station job",
  async () => {
    const f = await startStationFixture();
    try {
      const id = await f.submit(prompts.delayed);
      await until(
        () =>
          f.soma.requests.some(
            (request) => request.route === "FIXTURE_DELAY_CHILD",
          ) &&
          f.soma.requests.filter((request) => request.route === prompts.delayed)
            .length >= 2,
        "root yields with live background child",
      );
      for (let i = 0; i < 10; i++) {
        expect((await f.job(id)).status).toBe("running");
        expect(
          (await f.events()).events.filter(
            (event) => event.jobId === id && event.type === "terminal",
          ),
        ).toHaveLength(0);
        await Bun.sleep(100);
      }
      const original = await worker(f.provider);
      await f.crash();
      f.soma.releaseDelayed();
      await until(
        () =>
          f.soma.requests.filter((request) => request.route === prompts.delayed)
            .length >= 3,
        "real parent continuation while Station is dead",
      );
      await f.start();
      const complete = await f.waitJob(id, (job) => job.status === "completed");
      expect(complete.result).not.toBeNull();
      expect(
        f.soma.requests.filter((request) => request.route === prompts.delayed),
      ).toHaveLength(3);
      expect(await sandboxes(f.provider)).toEqual([original.dir]);
      expect(
        (await f.events()).events.filter(
          (event) => event.jobId === id && event.type === "terminal",
        ),
      ).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
  45_000,
);

gate(
  "completed result is a checksum-verified patch that applies to the submitted base",
  async () => {
    const f = await startStationFixture();
    try {
      const id = await f.submit(prompts.patch);
      const complete = await f.waitJob(id, (job) => job.status === "completed");
      const result = complete.result;
      if (
        !result ||
        typeof result !== "object" ||
        !("kind" in result) ||
        typeof result.kind !== "string" ||
        !("base" in result) ||
        typeof result.base !== "string" ||
        !("patch" in result) ||
        typeof result.patch !== "string" ||
        !("sha256" in result) ||
        typeof result.sha256 !== "string"
      ) {
        throw new Error("Missing patch manifest");
      }
      expect(result.kind).toBe("patch");
      expect(result.base).toBe(f.bundle.base);
      const patch = Buffer.from(result.patch, "base64");
      expect(createHash("sha256").update(patch).digest("hex")).toBe(
        result.sha256,
      );
      const file = join(f.root, "result.patch");
      await writeFile(file, patch);
      const repo = join(f.root, "input");
      await run(["git", "-C", repo, "apply", "--check", "--binary", file]);
      await run(["git", "-C", repo, "apply", "--binary", file]);
      expect(await readFile(join(repo, "a.txt"), "utf8")).toBe(
        "changed by real axon\n",
      );
      expect(await readFile(join(repo, "created.txt"), "utf8")).toBe(
        "new file\n",
      );
    } finally {
      await f.close();
    }
  },
  45_000,
);
