import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { dockerSmokeMachines, removeSmokeContainers } from "./docker-workspace";
import { createMachineWorkspaceService } from "../workspaces/service";
import { startScriptedSomaServer } from "../jobs/testing/scripted-soma";
import { createApp } from "../app";
import type { SocketData } from "../app";
import { Configuration } from "../app/config";
import { StationRegistry } from "../registry";
import { sessionHttpSmoke } from "./session-http-smoke";
import { writerFenceSmoke } from "./writer-fence-smoke";

async function isolated(root: string) {
  const axonBin = process.env["STATION_TEST_AXON_BIN"] ?? Bun.which("axon");
  assert(
    axonBin,
    "A real Axon binary is required; no fake or host-shell fallback",
  );
  const version = Bun.spawn([axonBin, "version"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const axonVersion = (await new Response(version.stdout).text()).trim();
  const versionError = await new Response(version.stderr).text();
  assert.equal(await version.exited, 0, versionError);
  const docker = await dockerSmokeMachines(process.env["STATION_SMOKE_IMAGE"]);
  const workspace = createMachineWorkspaceService(docker.machines, "smoke");
  let detachedToolFinished!: () => void;
  const detachedWork = new Promise<void>((resolve) => {
    detachedToolFinished = resolve;
  });
  using soma = startScriptedSomaServer({
    token: "disposable-soma-token",
    replyDelayMs: 200,
    onStream: ({ turn }) => {
      if (turn === 4) {
        detachedToolFinished();
      }
    },
    replies: [
      {
        blocks: [
          {
            type: "tool_call",
            callId: "guest-write",
            name: "bash",
            args: { command: "printf axon-guest > /workspace/from-job.txt" },
          },
        ],
      },
      { blocks: [{ type: "text", text: "Disposable job complete" }] },
      {
        blocks: [
          {
            type: "tool_call",
            callId: "session-write",
            name: "bash",
            args: {
              command:
                "printf detached-proof > proof.txt; printf changed > tracked.txt",
            },
          },
        ],
      },
      { blocks: [{ type: "text", text: "Detached session complete" }] },
    ],
  });
  const tokens = {
    cli: "disposable-cli-token-123",
    crumble: "disposable-crumble-token-123",
  };
  const db = new Database(path.join(root, "station.sqlite"));
  const config = Configuration.parse({
    dataDir: root,
    tokens,
    desktopKey: "ab".repeat(32),
    axonBin,
    models: {
      session: {
        owner: "cli",
        endpoint: soma.url,
        bearer: "disposable-soma-token",
        models: ["local/m"],
        model: "local/m",
        thinking: "off",
      },
      local: {
        owner: "crumble",
        endpoint: soma.url,
        bearer: "disposable-soma-token",
        models: ["local/m"],
        model: "local/m",
        thinking: "off",
      },
    },
  });
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  let server: Bun.Server<SocketData> | undefined;
  try {
    app = await createApp(
      config,
      new StationRegistry(db),
      workspace.workspaces,
    );
    const running = app;
    server = Bun.serve<SocketData>({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (request, server) => running.fetch(request, server),
      websocket: app.websocket,
    });
    const origin = server.url;
    docker.modelOrigin(origin.origin);
    const request = (
      route: string,
      value?: unknown,
      method = "GET",
      token: string | null = tokens.crumble,
    ) =>
      fetch(new URL(route, origin), {
        method,
        headers: {
          ...(token && { authorization: `Bearer ${token}` }),
          ...(value !== undefined && { "content-type": "application/json" }),
        },
        ...(value !== undefined && { body: JSON.stringify(value) }),
        signal: AbortSignal.timeout(30_000),
      });
    async function events(after = 0) {
      const response = await request(`/v1/events?after=${after}`);
      assert.equal(response.status, 200);
      assert(response.body);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      try {
        while (!text.includes("Disposable job complete")) {
          const next = await reader.read();
          assert(!next.done, "Event stream ended before report delivery");
          text += decoder.decode(next.value, { stream: true });
        }
        return text;
      } finally {
        await reader.cancel();
        reader.releaseLock();
      }
    }
    const login = Bun.spawn(
      [
        axonBin,
        "login",
        "--token",
        "disposable-soma-token",
        "--model",
        "local/m",
        soma.url,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [loginOut, loginError, loginStatus] = await Promise.all([
      new Response(login.stdout).text(),
      new Response(login.stderr).text(),
      login.exited,
    ]);
    assert.equal(
      loginStatus,
      0,
      `Isolated local CLI login failed: ${loginOut}${loginError}`,
    );
    assert.equal(
      (await request("/v1/workspaces/workspace", undefined, "GET", null))
        .status,
      401,
    );
    assert.equal(
      (
        await request(
          "/v1/workspaces/workspace",
          undefined,
          "GET",
          "invalid-disposable-token",
        )
      ).status,
      401,
    );
    const registered = await request("/v1/workspaces/workspace", {}, "PUT");
    assert.equal(registered.status, 200);
    assert.equal(
      docker.booted.length,
      0,
      "Registration must not boot a machine",
    );
    assert.equal(
      (await request("/v1/workspaces/workspace", undefined, "GET", tokens.cli))
        .status,
      404,
      "CLI cannot inspect a Crumble workspace",
    );
    assert.equal(
      (
        await request(
          "/v1/workspaces/workspace/exec",
          { command: "false" },
          "POST",
          tokens.cli,
        )
      ).status,
      404,
      "CLI cannot execute in a Crumble workspace",
    );
    const written = await request(
      "/v1/workspaces/workspace/files",
      {
        op: "write",
        path: "/workspace/binary",
        encoding: "base64",
        content: Buffer.from([0, 255, 128, 10]).toString("base64"),
      },
      "POST",
    );
    assert.equal(written.status, 200);
    const read = await request(
      "/v1/workspaces/workspace/files",
      { op: "readBinary", path: "/workspace/binary", offset: 1, length: 2 },
      "POST",
    );
    assert.deepEqual(await read.json(), {
      value: { base64: Buffer.from([255, 128]).toString("base64") },
    });
    const exec = await request(
      "/v1/workspaces/workspace/exec",
      {
        command: `test ! -e '${root}' || exit 90; printf '%s:%s' "$PWD" "$SMOKE_OVERLAY"; exit 17`,
        cwd: "/workspace",
        env: { SMOKE_OVERLAY: "isolated" },
      },
      "POST",
    );
    const frames = (await exec.text())
      .trim()
      .split("\n")
      .map((line) =>
        z
          .object({
            type: z.string(),
            text: z.string().optional(),
            exitCode: z.number().optional(),
          })
          .parse(JSON.parse(line)),
      );
    assert(
      frames.some(
        (frame) =>
          frame.type === "output" &&
          frame.text?.includes("/workspace:isolated"),
      ),
      JSON.stringify(frames),
    );
    assert.equal(frames.at(-1)?.exitCode, 17);
    const submission = {
      submissionId: "once",
      workspaceId: "workspace",
      kind: "coding",
      task: "Write the proof file and report",
      context: "Disposable smoke only",
      model: { url: soma.url, model: "local/m", thinking: "off" },
    };
    const accepted = await request("/v1/jobs/job", submission, "PUT");
    assert(accepted.ok, await accepted.text());
    const replayAccepted = await request("/v1/jobs/job", submission, "PUT");
    assert(replayAccepted.ok, await replayAccepted.text());
    assert.equal(
      (await request("/v1/jobs/job", undefined, "GET", tokens.cli)).status,
      404,
      "CLI cannot inspect a Crumble job",
    );
    let status = "";
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const job = z
        .object({ status: z.string(), detail: z.string().optional() })
        .parse(await (await request("/v1/jobs/job")).json());
      status = job.status;
      assert.notEqual(status, "failed", job.detail ?? "Job failed");
      if (status === "completed") {
        break;
      }
      await Bun.sleep(50);
    }
    assert.equal(status, "completed", "Real Axon job did not finish");
    const proof = await request(
      "/v1/workspaces/workspace/files",
      { op: "readText", path: "/workspace/from-job.txt" },
      "POST",
    );
    assert.match(JSON.stringify(await proof.json()), /axon-guest/);
    const delivered = await events();
    assert.match(delivered, /"type":"usage"/);
    const ids = [...delivered.matchAll(/^id: (\d+)$/gm)].map((match) =>
      Number(match[1]),
    );
    assert(ids.length > 1);
    const replay = await events(ids[0]);
    assert(!replay.includes(`id: ${ids[0]}\n`));
    assert.match(replay, /Disposable job complete/);
    assert(
      soma.seenAuthHeaders.every(
        (value) => value === "Bearer disposable-soma-token",
      ),
    );
    const guest = await docker.sessionCapabilities();
    const cliRegistered = await request(
      "/v1/workspaces/session-probe",
      {},
      "PUT",
      tokens.cli,
    );
    assert.equal(cliRegistered.status, 200);
    const exported = await request(
      "/v1/workspaces/session-probe/session/export",
      undefined,
      "GET",
      tokens.cli,
    );
    const exportBody = await exported.text();
    assert.equal(exported.status, 409, exportBody);
    assert.match(exportBody, /recovery_required/);
    const cliSession = await sessionHttpSmoke(
      root,
      origin,
      tokens.cli,
      detachedWork,
    );
    const writerFence = await writerFenceSmoke(
      workspace.workspaces,
      docker.fences,
    );
    const removed = await request(
      "/v1/workspaces/workspace",
      undefined,
      "DELETE",
    );
    const deletionBody = await removed.text();
    const repeatedRemoval = await request(
      "/v1/workspaces/workspace",
      undefined,
      "DELETE",
    );
    const repeatedDeletionBody = await repeatedRemoval.text();
    await Bun.write(
      Bun.stdout,
      JSON.stringify(
        {
          result:
            removed.status === 204 && repeatedRemoval.status === 204
              ? "passed"
              : "failed",
          bun: Bun.version,
          axon: { binary: axonBin, version: axonVersion },
          guest,
          cliSession,
          writerFence,
          fences: docker.fences,
          deletion: {
            status: removed.status,
            body: deletionBody,
            retryStatus: repeatedRemoval.status,
            retryBody: repeatedDeletionBody,
          },
          image: docker.imageId,
          containers: docker.booted,
          checks: [
            "isolated CLI Soma login",
            "production HTTP authentication and cross-caller isolation",
            "binary ranged files",
            "guest exec cwd/env/exit",
            "real Axon coding job guest write",
            "idempotent submission",
            "SSE durable event replay",
            "CLI session export fails closed without a saved session",
            "real session upload and Axon RPC WebSocket hello/history",
            "guest tool finishes while controller is detached",
            "reconnect preserves session and saved history",
            "export restores dirty tracked and untracked checkout files",
            "post-export reconnect resumes the same saved conversation",
            "verified container stop fences an escaped previous writer",
            "stale generation launcher fails after fencing",
          ],
          limitations: [
            "Uses createApp with a test-only Docker workspace adapter, not production provider provisioning or src/server.ts startup",
            "No desktop, cloud provider, or VM durability tested",
            "Docker /workspace is a disposable private writable layer; sync is intentionally a no-op",
          ],
        },
        null,
        2,
      ) + "\n",
    );
    assert.equal(removed.status, 204, deletionBody);
    assert.equal(repeatedRemoval.status, 204, repeatedDeletionBody);
  } finally {
    try {
      await app?.close();
    } finally {
      await server?.stop(true);
      try {
        await docker.close();
      } finally {
        db.close();
      }
    }
  }
}

if (import.meta.main) {
  if (process.argv[2] === "--isolated-child") {
    const root = process.argv[3];
    assert(root);
    await isolated(root);
  } else {
    const root = await mkdtemp(path.join(import.meta.dir, ".smoke-"));
    const resourceLabel = `station-smoke-${randomUUID()}`;
    try {
      const suite = process.argv[2] === "--suite";
      for (const dir of ["home", "config", "cache", "data", "tmp"]) {
        await mkdir(path.join(root, dir), { mode: 0o700 });
      }
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          ...(suite
            ? ["test", "--parallel"]
            : [import.meta.path, "--isolated-child", root]),
        ],
        {
          stdout: "inherit",
          stderr: "inherit",
          env: {
            PATH: process.env["PATH"] ?? "",
            TMPDIR: path.join(root, "tmp"),
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            STATION_SMOKE_RESOURCE_LABEL: resourceLabel,
            HOME: path.join(root, "home"),
            XDG_CONFIG_HOME: path.join(root, "config"),
            XDG_CACHE_HOME: path.join(root, "cache"),
            XDG_DATA_HOME: path.join(root, "data"),
            ...(process.env["STATION_TEST_AXON_BIN"] && {
              STATION_TEST_AXON_BIN: process.env["STATION_TEST_AXON_BIN"],
            }),
            ...(process.env["STATION_SMOKE_IMAGE"] && {
              STATION_SMOKE_IMAGE: process.env["STATION_SMOKE_IMAGE"],
            }),
          },
        },
      );
      const timer = setTimeout(() => child.kill(), suite ? 120_000 : 90_000);
      try {
        process.exitCode = await child.exited;
      } finally {
        clearTimeout(timer);
      }
    } finally {
      try {
        await removeSmokeContainers(resourceLabel);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
}
