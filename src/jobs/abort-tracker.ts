import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { syncPath } from "./atomic-fs";

export type OperationOutcome = "completed" | "aborted" | "failed";

export type ConversationAbortRecord = {
  abortRequested: boolean;
  lastOutcome: OperationOutcome | null;
  operationId: string | null;
  updatedAt: string;
};

const conversationAbortRecordSchema = z.object({
  abortRequested: z.boolean(),
  lastOutcome: z.enum(["completed", "aborted", "failed"]).nullable(),
  operationId: z.string().nullable(),
  updatedAt: z.string(),
});

const storeSchema = z.object({
  version: z.literal(1),
  conversations: z.record(z.string(), conversationAbortRecordSchema),
});

type AbortStore = z.infer<typeof storeSchema>;

const STORE_FILENAME = "abort-tracker.json";

function writeAtomicJsonSync(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${STORE_FILENAME}.${crypto.randomUUID()}.tmp`,
  );
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, "wx", 0o600);
    writeSync(fd, payload, undefined, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
    syncPath(dir, true);
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
    rmSync(tempPath, { force: true });
  }
}

export class AbortTracker {
  private readonly storePath: string;

  constructor(metadataDir: string) {
    this.storePath = path.join(metadataDir, STORE_FILENAME);
  }

  private readStore(): AbortStore {
    if (!existsSync(this.storePath)) {
      return { version: 1, conversations: {} };
    }
    const raw = readFileSync(this.storePath, "utf8");
    return storeSchema.parse(JSON.parse(raw));
  }

  private writeRecord(
    conversationId: string,
    next: ConversationAbortRecord,
  ): void {
    const store = this.readStore();
    store.conversations[conversationId] = next;
    writeAtomicJsonSync(this.storePath, store);
  }

  getRecord(conversationId: string): ConversationAbortRecord | undefined {
    const store = this.readStore();
    return store.conversations[conversationId];
  }

  recordRunStarted(conversationId: string, operationId?: string): void {
    this.writeRecord(conversationId, {
      abortRequested: false,
      lastOutcome: null,
      operationId: operationId ?? null,
      updatedAt: new Date().toISOString(),
    });
  }

  recordAbortRequested(conversationId: string, operationId?: string): void {
    const existing = this.getRecord(conversationId);
    this.writeRecord(conversationId, {
      abortRequested: true,
      lastOutcome: existing?.lastOutcome ?? null,
      operationId: operationId ?? existing?.operationId ?? null,
      updatedAt: new Date().toISOString(),
    });
  }

  recordOperationFinished(
    conversationId: string,
    outcome: OperationOutcome,
    operationId?: string,
  ): void {
    const existing = this.getRecord(conversationId);
    const sameOperation =
      operationId === undefined ||
      existing?.operationId === null ||
      existing?.operationId === undefined ||
      existing.operationId === operationId;

    const abortRequested =
      outcome === "aborted"
        ? true
        : outcome === "completed"
          ? false
          : Boolean(existing?.abortRequested && sameOperation);

    this.writeRecord(conversationId, {
      abortRequested,
      lastOutcome: outcome,
      operationId: operationId ?? existing?.operationId ?? null,
      updatedAt: new Date().toISOString(),
    });
  }

  shouldAutoContinue(
    conversationId: string,
    stateInterrupted: boolean,
  ): boolean {
    if (!stateInterrupted) {
      return false;
    }

    const record = this.getRecord(conversationId);
    if (!record) {
      return true;
    }

    return !record.abortRequested && record.lastOutcome !== "aborted";
  }
}
