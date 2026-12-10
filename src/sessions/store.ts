import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { Predicate, Schema } from "effect";
const RecordSchema = Schema.Struct({
  workspace: Schema.String,
  requestId: Schema.String,
  fingerprint: Schema.String,
  repo: Schema.String,
  cwd: Schema.String,
  storage: Schema.String,
  backing: Schema.optional(Schema.String),
  route: Schema.String,
  sessionId: Schema.optional(Schema.String),
  phase: Schema.Literals(["starting", "ready", "interrupted", "exporting"]),
});
import type { SessionRecord, SessionStore } from "./index";

export class FileSessionStore implements SessionStore {
  constructor(private readonly directory: string) {}
  private path(workspace: string): string {
    return join(
      this.directory,
      createHash("sha256").update(workspace).digest("hex") + ".json",
    );
  }
  async get(workspace: string): Promise<SessionRecord | undefined> {
    let source: string;
    try {
      source = await readFile(this.path(workspace), "utf8");
    } catch (error) {
      if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    const record = Schema.decodeUnknownSync(RecordSchema)(JSON.parse(source));
    if (record.workspace !== workspace) {
      throw new Error("Invalid persisted remote session record");
    }
    return record;
  }
  async list(): Promise<Array<SessionRecord>> {
    let files: Array<string>;
    try {
      files = await readdir(this.directory);
    } catch (error) {
      if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
        return [];
      }
      throw error;
    }
    const records: Array<SessionRecord> = [];
    for (const file of files.sort()) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) {
        continue;
      }
      const value = Schema.decodeUnknownSync(RecordSchema)(
        JSON.parse(await readFile(join(this.directory, file), "utf8")),
      );
      if (
        typeof value.workspace !== "string" ||
        this.path(value.workspace) !== join(this.directory, file)
      ) {
        throw new Error("Invalid session metadata filename");
      }
      const record = await this.get(value.workspace);
      if (!record) {
        throw new Error("Session metadata disappeared during restore");
      }
      records.push(record);
    }
    return records;
  }
  async remove(workspace: string): Promise<void> {
    try {
      await unlink(this.path(workspace));
    } catch (error) {
      if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    const directory = await open(this.directory, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  async put(record: SessionRecord): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = this.path(record.workspace),
      temporary = path + "." + randomUUID();
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(record));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, path);
      const directory = await open(this.directory, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await unlink(temporary).catch((error: unknown) => {
        if (!Predicate.hasProperty(error, "code") || error.code !== "ENOENT") {
          throw error;
        }
      });
    }
  }
}
