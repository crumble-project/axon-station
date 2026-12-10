import type { AnswerPayload } from "./answer";
import { Broker, BrokerError } from "./broker";
import type { BrokerState } from "./broker";
import type { Ledger } from "./ledger";
import type { Job } from "./ledger";
import {
  attach,
  create,
  launch,
  exportPatch,
  destroy,
  startupFailure,
} from "./railway";

export class Jobs {
  private locks = new Map<string, Promise<void>>();
  private connections = new Map<string, Broker>();
  constructor(readonly db: Ledger) {}
  private async exclusive<T>(
    owner: string,
    id: string,
    fn: (row: Job) => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([owner, id]);
    const previous = this.locks.get(key) ?? Promise.resolve();
    const work = previous.then(() => {
      const row = this.db.get(owner, id);
      if (!row) {
        throw new Error("Job not found");
      }
      return fn(row);
    });
    const end = work.then(
      () => {},
      () => {},
    );
    this.locks.set(key, end);
    try {
      return await work;
    } finally {
      if (this.locks.get(key) === end) {
        this.locks.delete(key);
      }
    }
  }
  tick() {
    for (const row of this.db.active()) {
      const { owner, id } = row.input;
      if (!this.locks.has(JSON.stringify([owner, id]))) {
        void this.exclusive(owner, id, (j) => this.advance(j)).catch(
          (error: unknown) =>
            process.stderr.write(
              `Job ${id}: ${error instanceof Error ? error.message : "reconnect failed"}\n`,
            ),
        );
      }
    }
  }
  private broker(id: string) {
    let client = this.connections.get(id);
    if (!client) {
      client = new Broker(attach(id));
      this.connections.set(id, client);
    }
    return client;
  }
  private async detach(id: string) {
    const client = this.connections.get(id);
    this.connections.delete(id);
    await client?.close().catch(() => {});
  }
  private finalize(
    row: Job,
    outcome: "completed" | "failed" | "stopped",
    reason?: string,
  ) {
    delete row.question;
    delete row.answerIntent;
    if (reason) {
      row.failure = reason;
    }
    row.summary ??= reason ?? "Job finished without an assistant summary.";
    return this.db.update({ ...row, status: "finalizing", outcome });
  }
  stop(owner: string, id: string) {
    return this.exclusive(owner, id, async (row) => {
      if (
        row.finishedAt ||
        row.status === "finalizing" ||
        row.status === "stopping"
      ) {
        return row;
      }
      if (!row.sandboxId && row.status !== "queued") {
        throw new Error(
          "Provisioning outcome unknown; manual reconciliation required",
        );
      }
      return this.db.update({
        ...row,
        status: "stopping",
        summary: "Stopped by request.",
        failure: "Stopped by request.",
      });
    });
  }
  answer(owner: string, id: string, intent: AnswerPayload) {
    return this.exclusive(owner, id, async (row) => {
      if (!row.sandboxId || !["running", "waiting"].includes(row.status)) {
        throw new Error("No active worker");
      }
      if (
        row.answerIntent &&
        JSON.stringify(row.answerIntent) !== JSON.stringify(intent)
      ) {
        throw new Error("Another answer is awaiting confirmation");
      }
      row.answerIntent = intent;
      this.db.update(row, "answer_queued", { question_id: intent.question_id });
      return this.deliverAnswer(row, row.sandboxId);
    });
  }
  private async deliverAnswer(row: Job, id: string) {
    const intent = row.answerIntent;
    if (!intent) {
      throw new Error("Missing answer intent");
    }
    try {
      const reply = await this.broker(id).answer(intent);
      delete row.answerIntent;
      if (row.question?.question_id === intent.question_id) {
        delete row.question;
        row.status = "running";
      }
      this.db.update(row, "answer", {
        question_id: intent.question_id,
        reason: reply.reason,
      });
      return reply;
    } catch (error) {
      if (
        error instanceof BrokerError &&
        ["stale_question", "invalid_params"].includes(error.code)
      ) {
        delete row.answerIntent;
        this.db.update(row, "answer_rejected", {
          question_id: intent.question_id,
          code: error.code,
          reason: error.reason,
        });
      } else {
        await this.detach(id);
      }
      throw error;
    }
  }
  private async advance(row: Job) {
    if (row.finishedAt || row.status === "reconciling") {
      return;
    }
    if (row.status === "creating") {
      this.db.update({
        ...row,
        status: "reconciling",
        failure:
          "Create outcome unknown; inspect Railway. No replacement was launched.",
      });
      return;
    }
    if (row.status === "queued") {
      row = this.db.update({ ...row, status: "creating" });
      try {
        row.sandboxId = await create();
      } catch {
        this.db.update({
          ...row,
          status: "reconciling",
          failure: "Sandbox identity unknown after create.",
        });
        return;
      }

      row = this.db.update({ ...row, status: "launching" });
      try {
        if (!row.sandboxId) {
          throw new Error("Missing sandbox");
        }
        await launch(row.sandboxId, row.input);
      } catch {
        this.db.update({
          ...row,
          failure:
            "Launch did not acknowledge. Trying attach only; Stop to abandon.",
        });
        return;
      }
    }
    const id = row.sandboxId;
    if (row.status === "stopping" || row.status === "finalizing") {
      if (id) {
        await this.detach(id);
        await destroy(id);
      }
      this.db.update({
        ...row,
        status:
          row.status === "stopping" ? "stopped" : (row.outcome ?? "failed"),
      });
      return;
    }
    if (!id) {
      throw new Error("Missing sandbox identity");
    }
    const broker = this.broker(id);
    try {
      const state = await broker.state();
      if (row.sessionId && row.sessionId !== state.session_id) {
        this.finalize(row, "failed", "Attached worker session changed.");
        return;
      }
      if (row.status === "launching") {
        delete row.failure;
        row = this.db.update({
          ...row,
          status: "ready",
          sessionId: state.session_id,
        });
      }
      if (row.status === "ready") {
        if (!state.running && !state.settled) {
          await broker.prompt(row.input.prompt, row.input.id);
        }
        this.db.update({ ...row, status: "running" });
        return;
      }
      if (row.answerIntent) {
        await this.deliverAnswer(row, id);
        return;
      }
      if (state.settled) {
        await this.finish(row, broker, state);
        return;
      }
      const q = state.pending_questions[0];
      if (q && row.question?.question_id !== q.question_id) {
        this.db.update(
          { ...row, status: "waiting", question: { ...q } },
          "question",
          q,
        );
      } else if (!q && row.question) {
        delete row.question;
        this.db.update({ ...row, status: "running" });
      }
    } catch (error) {
      await this.detach(id);
      if (row.status === "launching") {
        const reason = await startupFailure(id);
        if (reason) {
          this.finalize(row, "failed", reason);
          return;
        }
      }
      throw error;
    }
  }
  private async finish(row: Job, broker: Broker, state: BrokerState) {
    const settled = state.settled;
    if (!settled || !row.sandboxId) {
      throw new Error("Invalid settlement");
    }
    if (settled.key !== row.input.id) {
      this.finalize(row, "failed", "Worker settled a different submission.");
      return;
    }
    row.summary = (await broker.summary(settled)) ?? "";
    if (settled.outcome !== "completed") {
      this.finalize(row, "failed", settled.error?.message ?? settled.outcome);
      return;
    }
    try {
      row.result = await exportPatch(
        row.sandboxId,
        row.input.base,
        row.input.bundle,
      );
    } catch {
      this.finalize(
        row,
        "failed",
        "Final patch export or base verification failed.",
      );
      return;
    }
    this.finalize(row, "completed");
  }
}
