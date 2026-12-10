import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Ledger, publicJob, RETENTION_MS } from "./ledger";
import type { StartInput } from "./ledger";

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  return { db, ledger: new Ledger(db) };
}
const input: StartInput = {
  owner: "owner",
  id: "job",
  base: "base",
  bundle: "c2VjcmV0",
  model: "model",
  prompt: "work",
};

test("identical starts retain one job and one acceptance event after completion", () => {
  const { ledger } = fixture();
  const row = ledger.start(input);
  expect(ledger.start({ ...input })).toEqual(row);
  const done = ledger.update({ ...row, status: "completed", summary: "done" });
  expect(ledger.start(input)).toEqual(done);
  expect(ledger.events(input.owner, 0).map((e) => e.type)).toEqual([
    "status",
    "terminal",
  ]);
});
test.each(["base", "bundle", "model", "prompt"] as const)(
  "changed %s conflicts with the retained start fingerprint",
  (field) => {
    const { ledger } = fixture();
    const row = ledger.start(input);
    ledger.update({ ...row, status: "running", summary: "changed state" });
    expect(() => ledger.start({ ...input, [field]: "different" })).toThrow(
      "different content",
    );
    expect(ledger.get(input.owner, input.id)?.status).toBe("running");
    expect(ledger.events(input.owner, 0)).toHaveLength(2);
  },
);
test("owners may reuse IDs without reading or overwriting each other's jobs", () => {
  const { ledger } = fixture();
  ledger.start(input);
  expect(ledger.get("stranger", input.id)).toBeUndefined();
  const other = ledger.start({
    ...input,
    owner: "stranger",
    prompt: "private",
  });
  ledger.update({ ...other, status: "failed", failure: "private failure" });
  expect(ledger.get(input.owner, input.id)?.status).toBe("queued");
  expect(JSON.stringify(ledger.events(input.owner, 0))).not.toContain(
    "private",
  );
});
test("event cursors replay only the owner's newer events in order", () => {
  const { ledger } = fixture();
  const row = ledger.start(input);
  const cursor = ledger.events(input.owner, 0)[0]!.cursor;
  ledger.start({ ...input, owner: "stranger" });
  ledger.update({ ...row, status: "running" }, "progress", { text: "new" });
  const events = ledger.events(input.owner, cursor);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    jobId: "job",
    type: "progress",
    data: { text: "new" },
  });
  expect(events[0]!.cursor).toBeGreaterThan(cursor);
  expect(ledger.events(input.owner, events[0]!.cursor)).toEqual([]);
  expect(() => ledger.events(input.owner, -1)).toThrow("cursor");
});
test("late completions and reports cannot duplicate or change the terminal outcome", () => {
  const { ledger } = fixture();
  const row = ledger.start(input);
  const done = ledger.update({ ...row, status: "stopped" });
  expect(
    ledger.update({ ...row, status: "completed", summary: "late" }),
  ).toEqual(done);
  expect(
    ledger.update({ ...row, status: "running" }, "report", "late"),
  ).toEqual(done);
  expect(
    ledger.events(input.owner, 0).filter((e) => e.type === "terminal"),
  ).toHaveLength(1);
  expect(ledger.get(input.owner, input.id)).toEqual(done);
});
test("event failure rolls back the row overwrite", () => {
  const { ledger, db } = fixture();
  const row = ledger.start(input);
  db.exec(
    "CREATE TRIGGER reject_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  expect(() => ledger.update({ ...row, status: "completed" })).toThrow(
    "disk full",
  );
  expect(ledger.get(input.owner, input.id)).toEqual(row);
  expect(ledger.events(input.owner, 0)).toHaveLength(1);
});
test("event failure rolls back acceptance so a fresh start can succeed", () => {
  const { ledger, db } = fixture();
  db.exec(
    "CREATE TRIGGER reject_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  expect(() => ledger.start(input)).toThrow("disk full");
  expect(ledger.active()).toEqual([]);
  db.exec("DROP TRIGGER reject_event");
  expect(ledger.start({ ...input, prompt: "new" }).status).toBe("queued");
});
test("status projection excludes input bundles and default events use that projection", () => {
  const { ledger } = fixture();
  const row = ledger.start(input);
  expect(publicJob(row)).toMatchObject({
    id: input.id,
    status: "queued",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
  expect(JSON.stringify(ledger.events(input.owner, 0))).not.toContain(
    input.bundle,
  );
  expect(ledger.get(input.owner, input.id)?.input.bundle).toBe(input.bundle);
});
test("expiry deletes terminal jobs and their events only at the 30 day boundary", () => {
  const { ledger } = fixture();
  const done = ledger.update({ ...ledger.start(input), status: "completed" });
  const active = ledger.start({ ...input, id: "active" });
  expect(ledger.active()).toEqual([active]);
  expect(ledger.expire(done.finishedAt! + RETENTION_MS - 1)).toBe(0);
  expect(ledger.expire(done.finishedAt! + RETENTION_MS)).toBe(1);
  expect(ledger.get(input.owner, input.id)).toBeUndefined();
  expect(ledger.events(input.owner, 0).map((e) => e.jobId)).toEqual(["active"]);
  expect(ledger.active()).toEqual([active]);
});
