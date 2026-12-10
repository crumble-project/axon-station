import type { Database } from "bun:sqlite";
import { z } from "zod";
import { X509Certificate } from "node:crypto";
import type { Owner } from "./auth";
import type { StationJobEvent } from "./jobs/controller";

const PublicCa = z
  .string()
  .max(16_384)
  .refine((value) => {
    if (
      !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(
        value,
      )
    ) {
      return false;
    }
    try {
      return new X509Certificate(value).ca;
    } catch {
      return false;
    }
  }, "Expected one public CA certificate");
const ConfigText = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !/\p{Cc}/u.test(value));
const Helper = z
  .string()
  .min(1)
  .max(65_536)
  .refine((value) => !value.includes("\0"));
export const WorkspaceSettings = z
  .object({
    desktop: z.boolean().optional(),
    egress: z.boolean().optional(),
    setup: z
      .object({
        publicCa: PublicCa.optional(),
        env: z
          .record(
            z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/),
            z
              .string()
              .max(8192)
              .refine(
                (value) => !value.includes("\0") && !/[\r\n]/.test(value),
              ),
          )
          .refine((env) => Object.keys(env).length <= 128)
          .optional(),
        git: z
          .object({
            name: ConfigText,
            email: ConfigText,
            credentialHelper: Helper.optional(),
            signingHelper: Helper.optional(),
            signingKey: ConfigText.optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type WorkspaceSettings = z.infer<typeof WorkspaceSettings>;
const Event = z.record(z.string(), z.json());
type RegistryEvent =
  z.input<typeof Event> | (StationJobEvent & { workspaceId: string });
export class StationRegistry {
  constructor(readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS workspaces (owner TEXT NOT NULL, id TEXT NOT NULL, settings TEXT NOT NULL, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS owner_events ON events(owner,cursor)`);
  }
  put(owner: Owner, id: string, settings: WorkspaceSettings) {
    this.db
      .query(
        "INSERT INTO workspaces VALUES (?,?,?) ON CONFLICT(owner,id) DO UPDATE SET settings=excluded.settings",
      )
      .run(owner, id, JSON.stringify(WorkspaceSettings.parse(settings)));
  }
  settings(owner: Owner, id: string) {
    const row = this.db
      .query<{ settings: string }, [string, string]>(
        "SELECT settings FROM workspaces WHERE owner=? AND id=?",
      )
      .get(owner, id);
    if (!row) {
      throw new Error("Workspace not found");
    }
    return WorkspaceSettings.parse(JSON.parse(row.settings));
  }
  list(owner: Owner) {
    return this.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM workspaces WHERE owner=? ORDER BY id",
      )
      .all(owner)
      .map((r) => r.id);
  }
  remove(owner: Owner, id: string) {
    this.db
      .query("DELETE FROM workspaces WHERE owner=? AND id=?")
      .run(owner, id);
  }
  append(owner: Owner, event: RegistryEvent) {
    this.db
      .query("INSERT INTO events(owner,payload) VALUES (?,?)")
      .run(owner, JSON.stringify(event));
  }
  events(owner: Owner, after: number) {
    return this.db
      .query<{ cursor: number; payload: string }, [string, number]>(
        "SELECT cursor,payload FROM events WHERE owner=? AND cursor>? ORDER BY cursor LIMIT 100",
      )
      .all(owner, after)
      .map((r) => ({
        cursor: r.cursor,
        event: Event.parse(JSON.parse(r.payload)),
      }));
  }
}
