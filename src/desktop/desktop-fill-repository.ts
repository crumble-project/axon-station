import { Database } from "bun:sqlite";
import { z } from "zod";

const fillSchema = z.object({
  value: z.string(),
  label: z.string(),
  browser: z.string(),
});
const controlSchema = z.object({
  holder: z.enum(["bot", "owner"]),
  changes: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DesktopFills } from "./computer-use-login";
import type { ControlState } from "./desktop-control";

export class DesktopProtectionStore {
  private readonly db: Database;
  private readonly key: Buffer;
  constructor(path: string, key: Uint8Array) {
    if (key.byteLength !== 32) {
      throw new Error("Desktop protection needs a 32-byte key");
    }
    this.key = Buffer.from(key);
    this.db = new Database(path, { create: true });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS desktop_protection(workspace TEXT NOT NULL, payload BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS desktop_control(workspace TEXT PRIMARY KEY, holder TEXT NOT NULL, changes INTEGER NOT NULL, updatedAt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS desktop_events(workspace TEXT NOT NULL, changes INTEGER NOT NULL, holder TEXT NOT NULL, updatedAt TEXT NOT NULL, PRIMARY KEY(workspace, changes));`);
  }
  fills(workspace: string): DesktopFills {
    return {
      list: async () => {
        const rows = this.db
          .query<{ payload: Uint8Array }, [string]>(
            "SELECT payload FROM desktop_protection WHERE workspace = ?",
          )
          .all(workspace);
        return rows.map(({ payload }) => {
          const bytes = Buffer.from(payload);
          const decipher = createDecipheriv(
            "aes-256-gcm",
            this.key,
            bytes.subarray(0, 12),
          );
          decipher.setAAD(Buffer.from(workspace));
          decipher.setAuthTag(bytes.subarray(12, 28));
          return fillSchema.parse(
            JSON.parse(
              Buffer.concat([
                decipher.update(bytes.subarray(28)),
                decipher.final(),
              ]).toString(),
            ),
          );
        });
      },
      add: async (fill) => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", this.key, iv);
        cipher.setAAD(Buffer.from(workspace));
        const ciphertext = Buffer.concat([
          cipher.update(JSON.stringify(fill)),
          cipher.final(),
        ]);
        this.db
          .query("INSERT INTO desktop_protection VALUES (?, ?)")
          .run(workspace, Buffer.concat([iv, cipher.getAuthTag(), ciphertext]));
      },
    };
  }
  getControl(workspace: string): ControlState | undefined {
    const row = this.db
      .query(
        "SELECT holder, changes, updatedAt FROM desktop_control WHERE workspace = ?",
      )
      .get(workspace);
    return row === null || row === undefined
      ? undefined
      : controlSchema.parse(row);
  }
  setControl(workspace: string, state: ControlState) {
    this.db.transaction(() => {
      this.db
        .query("INSERT OR REPLACE INTO desktop_control VALUES (?, ?, ?, ?)")
        .run(workspace, state.holder, state.changes, state.updatedAt);
      this.db
        .query("INSERT INTO desktop_events VALUES (?, ?, ?, ?)")
        .run(workspace, state.changes, state.holder, state.updatedAt);
    })();
  }
  events(workspace: string, after = 0): Array<ControlState> {
    return this.db
      .query(
        "SELECT holder, changes, updatedAt FROM desktop_events WHERE workspace = ? AND changes > ? ORDER BY changes LIMIT 1000",
      )
      .all(workspace, after)
      .map((row) => controlSchema.parse(row));
  }
  delete(workspace: string) {
    this.db.transaction(() => {
      for (const table of [
        "desktop_protection",
        "desktop_control",
        "desktop_events",
      ]) {
        this.db
          .query(`DELETE FROM ${table} WHERE workspace = ?`)
          .run(workspace);
      }
    })();
  }
  close() {
    this.db.close();
    this.key.fill(0);
  }
}
