import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createApp } from "../app";
import type { SocketData } from "../app";
import { StationRegistry } from "../registry";
import type { ClosableWorkspaces } from "../workspaces/workspace";
import { Configuration } from "./config";
import type { StationConfig } from "./config";

async function fixture(
  desktop = false,
  prepare?: (registry: StationRegistry) => void,
  overrides: Partial<StationConfig> = {},
) {
  const dataDir = await mkdtemp(join(tmpdir(), "station-app-test-"));
  const db = new Database(":memory:");
  const registry = new StationRegistry(db);
  const workspaces: ClosableWorkspaces = {
    desktop,
    env() {
      return {} as ExecutionEnv;
    },
    openStream() {
      throw new Error("This route must not boot a machine");
    },
    openDesktop() {
      throw new Error("This route must not boot a machine");
    },
    startDesktop() {
      throw new Error("This route must not boot a machine");
    },
    running: (id) => id === "crumble_shared",
    desktopRunning: () => false,
    keepAwake: () => () => {},
    outdated: () => [],
    sync: () => Effect.void,
    restart: () => Effect.void,
    remove: () => Effect.void,
    close: () => Effect.void,
  };
  const config = Configuration.parse({
    dataDir,
    desktopKey: "ab".repeat(32),
    tokens: { cli: "cli-test-bearer-123", crumble: "crumble-test-bearer-123" },
    ...overrides,
  });
  prepare?.(registry);
  const app = await createApp(config, registry, workspaces);
  const request = async (
    path: string,
    owner: "cli" | "crumble" | undefined,
    method = "GET",
    body?: unknown,
  ) => {
    const result = await app.fetch(
      new Request(`http://station${path}`, {
        method,
        headers: {
          ...(owner && { authorization: `Bearer ${config.tokens[owner]}` }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    if (!result) throw new Error("Unexpected upgrade");
    return result;
  };
  return {
    app,
    registry,
    request,
    async close() {
      await app.close();
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("upgrades the original HTTP request before rejecting an unavailable session", async () => {
  const f = await fixture();
  const server = Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) => f.app.fetch(request, server),
    websocket: f.app.websocket,
  });
  let socket: WebSocket | undefined;
  try {
    await f.request("/v1/workspaces/socket", "cli", "PUT", {});
    const url = new URL("/v1/workspaces/socket/session/rpc", server.url);
    url.protocol = "ws:";
    socket = Schema.decodeUnknownSync(Schema.instanceOf(WebSocket))(
      Reflect.construct(WebSocket, [
        url,
        { headers: { authorization: "Bearer cli-test-bearer-123" } },
      ]),
    );
    const peer = socket;
    const closed = await new Promise<CloseEvent>((resolve, reject) => {
      peer.addEventListener("close", resolve, { once: true });
      peer.addEventListener(
        "error",
        () => reject(new Error("HTTP WebSocket upgrade failed")),
        { once: true },
      );
    });
    expect(closed.code).toBe(1008);
    expect(closed.reason).toBe("recovery_required");
  } finally {
    socket?.close();
    await f.close();
    await server.stop(true);
  }
});

async function desktopJobFixture() {
  const f = await fixture(true, undefined, {
    models: {
      route: {
        owner: "crumble",
        endpoint: "https://model.example",
        bearer: "approved-token",
        models: ["approved"],
        model: "approved",
        thinking: "medium",
        paths: ["/responses"],
      },
    },
    mcp: [
      {
        owner: "crumble",
        name: "skills",
        url: "https://caller.example/station/jobs/job/mcp",
        purpose: "skills-library",
      },
      {
        owner: "crumble",
        name: "external",
        url: "https://external.example/mcp",
        purpose: "external",
      },
    ],
  });
  await f.request("/v1/workspaces/new", "crumble", "PUT", { desktop: true });
  f.registry.db
    .query("INSERT INTO station_jobs VALUES (?,?,?,?,?,?)")
    .run("blocker", "crumble", "crumble_new", "desktop", "running", "{}");
  return f;
}

const desktopSubmission = {
  workspaceId: "new",
  kind: "desktop",
  submissionId: "submission",
  task: "Test",
  context: "",
  model: { url: "https://model.example", model: "approved" },
};

test("accepts permitted skill and library MCP for a desktop job", async () => {
  const f = await desktopJobFixture();
  try {
    const response = await f.request("/v1/jobs/job", "crumble", "PUT", {
      ...desktopSubmission,
      mcp: [
        { name: "skills", url: "https://caller.example/station/jobs/job/mcp" },
      ],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: "job",
      workspaceId: "new",
      status: "queued",
    });
    expect(
      f.registry.events("crumble", 0).map((entry) => entry.event),
    ).toContainEqual(
      expect.objectContaining({
        type: "status",
        status: "queued",
        workspaceId: "new",
        jobId: "job",
      }),
    );
  } finally {
    await f.close();
  }
});

test("workspace deletion removes associated jobs and their replayable events", async () => {
  const f = await desktopJobFixture();
  try {
    f.registry.db.query("DELETE FROM station_jobs WHERE id='blocker'").run();
    expect(
      (await f.request("/v1/jobs/job", "crumble", "PUT", desktopSubmission))
        .status,
    ).toBe(200);
    f.registry.append("cli", {
      workspaceId: "new",
      jobId: "other",
      type: "report",
      text: "retain",
    });
    expect(
      (await f.request("/v1/workspaces/new", "crumble", "DELETE")).status,
    ).toBe(204);
    for (const table of [
      "station_jobs",
      "station_job_history",
      "station_job_submissions",
    ]) {
      expect(f.registry.db.query(`SELECT * FROM ${table}`).all()).toEqual([]);
    }
    expect((await f.request("/v1/jobs/job", "crumble")).status).toBe(404);
    expect(
      f.registry
        .events("crumble", 0)
        .filter(({ event }) => event["jobId"] === "job"),
    ).toEqual([]);
    expect(f.registry.events("cli", 0)).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("refuses coding-only external MCP from a desktop job", async () => {
  const f = await desktopJobFixture();
  try {
    const response = await f.request("/v1/jobs/job", "crumble", "PUT", {
      ...desktopSubmission,
      mcp: [{ name: "external", url: "https://external.example/mcp" }],
    });
    expect(response.status).toBe(400);
    expect(f.registry.events("crumble", 0)).toEqual([]);
  } finally {
    await f.close();
  }
});

test("requires a caller credential before exposing workspace existence", async () => {
  const f = await fixture();
  try {
    expect((await f.request("/v1/workspaces/shared", undefined)).status).toBe(
      401,
    );
  } finally {
    await f.close();
  }
});

test("keeps identically named CLI and Crumble machines separate", async () => {
  const f = await fixture();
  try {
    expect(
      (await f.request("/v1/workspaces/shared", "crumble", "PUT", {})).status,
    ).toBe(200);
    expect((await f.request("/v1/workspaces/shared", "cli")).status).toBe(404);
    expect(
      (await f.request("/v1/workspaces/shared", "cli", "PUT", {})).status,
    ).toBe(200);
    expect(
      await (await f.request("/v1/workspaces/shared", "crumble")).json(),
    ).toMatchObject({ running: true });
    expect(
      await (await f.request("/v1/workspaces/shared", "cli")).json(),
    ).toMatchObject({ running: false });
  } finally {
    await f.close();
  }
});

test("refuses egress when the operator has not configured a relay", async () => {
  const f = await fixture();
  try {
    expect(
      (
        await f.request("/v1/workspaces/shared", "crumble", "PUT", {
          egress: true,
        })
      ).status,
    ).toBe(400);
  } finally {
    await f.close();
  }
});

test("refuses Crumble guest setup from a CLI caller", async () => {
  const f = await fixture();
  try {
    expect(
      (
        await f.request("/v1/workspaces/new", "cli", "PUT", {
          setup: { env: { EXAMPLE: "placeholder" } },
        })
      ).status,
    ).toBe(400);
    expect(f.registry.list("cli")).toEqual([]);
  } finally {
    await f.close();
  }
});

test("refuses setup without an approved egress relay", async () => {
  const f = await fixture();
  try {
    expect(
      (
        await f.request("/v1/workspaces/new", "crumble", "PUT", {
          setup: { env: { EXAMPLE: "placeholder" } },
        })
      ).status,
    ).toBe(400);
    expect(f.registry.list("crumble")).toEqual([]);
  } finally {
    await f.close();
  }
});

test("allows an active desktop viewer upgrade while the desktop is stopped", async () => {
  const f = await fixture(true);
  try {
    expect(
      (await f.request("/v1/workspaces/new", "cli", "PUT", { desktop: true }))
        .status,
    ).toBe(200);
    let upgraded = false;
    const response = await f.app.fetch(
      new Request(
        "http://station/v1/workspaces/new/desktop/view?passive=false",
        { headers: { authorization: "Bearer cli-test-bearer-123" } },
      ),
      {
        upgrade(_request, options) {
          expect(options.data).toMatchObject({
            workspace: "cli_new",
            kind: "desktop",
            passive: false,
          });
          upgraded = true;
          return true;
        },
      },
    );
    expect(response).toBeUndefined();
    expect(upgraded).toBe(true);
  } finally {
    await f.close();
  }
});

test("refuses a passive viewer without waking a stopped desktop", async () => {
  const f = await fixture(true);
  try {
    await f.request("/v1/workspaces/new", "cli", "PUT", { desktop: true });
    expect(
      (await f.request("/v1/workspaces/new/desktop/view", "cli")).status,
    ).toBe(409);
  } finally {
    await f.close();
  }
});

test("refuses job login opt-in when no callback was approved", async () => {
  const f = await fixture(true);
  try {
    await f.request("/v1/workspaces/new", "crumble", "PUT", { desktop: true });
    expect(
      (
        await f.request("/v1/jobs/job", "crumble", "PUT", {
          workspaceId: "new",
          kind: "desktop",
          submissionId: "submission",
          task: "Test",
          context: "",
          login: true,
          model: { url: "https://model.example", model: "approved" },
        })
      ).status,
    ).toBe(400);
    expect(f.registry.events("crumble", 0)).toEqual([]);
  } finally {
    await f.close();
  }
});

test("publishes recovered job events with the exact external IDs", async () => {
  const f = await fixture(false, (registry) => {
    registry.db.exec(
      "CREATE TABLE station_jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL)",
    );
    const job = {
      id: "crumble_crumble_job",
      owner: "crumble",
      workspaceId: "crumble_crumble_workspace",
      kind: "desktop",
      status: "running",
      assignmentId: "submission",
      task: "Test",
      context: "",
      usage: {},
      input: {
        workspaceId: "crumble_crumble_workspace",
        kind: "desktop",
        submissionId: "submission",
        task: "Test",
        context: "",
        mcp: [],
        model: { url: "https://model.example", model: "approved" },
      },
    };
    registry.db
      .query("INSERT INTO station_jobs VALUES (?,?,?,?,?,?)")
      .run(
        job.id,
        job.owner,
        job.workspaceId,
        job.kind,
        job.status,
        JSON.stringify(job),
      );
  });
  try {
    const events = f.registry.events("crumble", 0);
    expect(events.map((entry) => entry.event)).toEqual([
      expect.objectContaining({
        type: "status",
        status: "interrupted",
        workspaceId: "crumble_workspace",
        jobId: "crumble_job",
        assignmentId: "submission",
      }),
    ]);
    expect(f.registry.events("cli", 0)).toEqual([]);
  } finally {
    await f.close();
  }
});

test("replays only the authenticated caller's events after its cursor", async () => {
  const f = await fixture();
  try {
    f.registry.append("crumble", { report: "private-crumble" });
    f.registry.append("cli", { report: "old-cli" });
    const first = f.registry.events("cli", 0).at(-1)?.cursor;
    if (first === undefined) throw new Error("Missing durable event");
    f.registry.append("cli", { report: "new-cli" });
    const response = await f.request(`/v1/events?after=${first}`, "cli");
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing stream");
    try {
      const chunk = await reader.read();
      const text = new TextDecoder().decode(chunk.value);
      expect(text).toContain("new-cli");
      expect(text).not.toContain("old-cli");
      expect(text).not.toContain("private-crumble");
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  } finally {
    await f.close();
  }
});
