import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile, access } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { Effect } from "effect";
import { artifact, wireArtifact, type SessionBundle } from "./bundle";
import { createSessionService } from "./service";
import {
  WorkspaceSessionGuest,
  FENCE_SCRIPT,
  RUN_SCRIPT,
  RPC_SCRIPT,
} from "./guest";
import { SessionModelRelay } from "./relay";
import { sessionHttp, sessionSocket } from "./http";
import { FileSessionStore } from "./store";
import type { SessionRecord } from "./index";
import { WorkspaceStopFailed } from "../workspaces/workspace-errors";

const route = {
  endpoint: "https://soma.example/v1",
  bearer: "upstream-secret",
  models: ["approved"],
  model: "approved",
  thinking: "off",
  paths: ["/generate"],
};
const bundle: SessionBundle = {
  version: 1,
  repo: "/workspace/repo",
  cwd: "/workspace/repo",
  ref: "refs/heads/main",
  commit: "a".repeat(40),
  git: artifact(Buffer.from("bundle")),
};

describe("scoped host model relay", () => {
  test("replaces guest authorization without forwarding guest headers or following redirects", async () => {
    const received: Request[] = [];
    const relay = new SessionModelRelay(
      "http://station.internal",
      async () => route,
      async (url, init) => {
        received.push(new Request(url, init));
        expect(init?.redirect).toBe("manual");
        return Response.json({ text: "hello" });
      },
    );
    const grant = await relay.route("r", "w");
    expect(JSON.stringify(grant)).not.toContain("upstream-secret");
    expect(grant.endpoint).toBe(
      "http://station.internal/v1/workspaces/w/session/model",
    );
    const request = new Request("http://station/model", {
      method: "POST",
      headers: {
        authorization: `Bearer ${grant.token}`,
        "x-secret": "discard",
      },
      body: JSON.stringify({ model: "approved", messages: [] }),
    });
    expect(
      await (await relay.handle("w", "/generate", request)).json(),
    ).toEqual({ text: "hello" });
    expect(received[0]!.url).toBe("https://soma.example/v1/generate");
    expect(received[0]!.headers.get("authorization")).toBe(
      "Bearer upstream-secret",
    );
    expect(received[0]!.headers.get("x-secret")).toBeNull();
    relay.dispose();
  });
  test("refuses another workspace, unapproved models, and revoked credentials", async () => {
    const relay = new SessionModelRelay(
      "http://station.internal",
      async () => route,
      async () => {
        throw new Error("must not reach upstream");
      },
    );
    const grant = await relay.route("r", "w");
    const req = (model: string) =>
      new Request("http://station/model", {
        method: "POST",
        headers: { authorization: `Bearer ${grant.token}` },
        body: JSON.stringify({ model }),
      });
    expect(
      (await relay.handle("other", "/generate", req("approved"))).status,
    ).toBe(401);
    expect(
      (await relay.handle("w", "/generate", req("forbidden"))).status,
    ).toBe(400);
    expect(
      (await relay.handle("w", "/../../steal", req("approved"))).status,
    ).toBe(404);
    relay.revoke("w");
    expect((await relay.handle("w", "/generate", req("approved"))).status).toBe(
      401,
    );
  });
});

describe("bounded parent router adapters", () => {
  test("rejects chunked oversized uploads before dispatch", async () => {
    const http = sessionHttp(
      {
        start: async () => {
          throw new Error("must not dispatch");
        },
        export: async () => bundle,
        attach: () => {
          throw new Error("unused");
        },
      },
      32,
    );
    const request = new Request("http://station/session", {
      method: "PUT",
      body: new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(33));
          c.close();
        },
      }),
    });
    expect((await http.upload("w", request)).status).toBe(413);
  });
  test("decodes verified artifacts into the typed start operation", async () => {
    let imported: SessionBundle | undefined;
    const http = sessionHttp({
      start: async (_id, _request, value) => {
        imported = value;
        return { workspace: "w" } as SessionRecord;
      },
      export: async () => bundle,
      attach: () => {
        throw new Error("unused");
      },
    });
    const request = new Request("http://station/session", {
      method: "PUT",
      body: JSON.stringify({
        requestId: "once",
        routeId: "r",
        bundle: { ...bundle, git: wireArtifact(bundle.git) },
      }),
    });
    expect((await http.upload("w", request)).status).toBe(200);
    expect(imported?.git.bytes).toEqual(bundle.git.bytes);
  });
  test("bounds exports without deleting the remote", async () => {
    const http = sessionHttp(
      {
        start: async () => {
          throw new Error("unused");
        },
        export: async () => bundle,
        attach: () => {
          throw new Error("unused");
        },
      },
      32,
    );
    expect(
      (await http.export("w", new Request("http://station/export"))).status,
    ).toBe(413);
    expect(bundle.git.bytes).toEqual(Buffer.from("bundle"));
  });
  test("serializes messages and detaches without closing the guest on socket failure", async () => {
    const processed: number[] = [];
    let detached = false,
      finish!: () => void;
    const first = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const socket = sessionSocket(
      {
        attach: () => ({
          async receive(frame) {
            if (frame["id"] === 1) await first;
            if (frame.id === undefined) throw new Error("Missing fixture ID");
            processed.push(frame.id);
          },
          detach() {
            detached = true;
          },
        }),
      },
      "w",
      { bufferedAmount: 0, send: () => true, close() {} },
    );
    const a = socket.receive('{"id":1}'),
      b = socket.receive('{"id":2}');
    await Promise.resolve();
    expect(processed).toEqual([]);
    finish();
    await Promise.all([a, b]);
    expect(processed).toEqual([1, 2]);
    await expect(socket.receive("[]")).rejects.toThrow();
    expect(detached).toBe(true);
  });
  test("bounds queued message count even when messages are tiny", async () => {
    let closed = false;
    const socket = sessionSocket(
      {
        attach: () => ({
          receive: async () => {
            throw new Error("must not dispatch after overflow");
          },
          detach() {},
        }),
      },
      "w",
      {
        bufferedAmount: 0,
        send: () => true,
        close() {
          closed = true;
        },
      },
    );
    const pending = Array.from({ length: 257 }, () => socket.receive("{}"));
    expect(closed).toBe(true);
    const results = await Promise.allSettled(pending);
    expect(results.at(-1)?.status).toBe("rejected");
  });
  test("disconnects when the outbound websocket queue exceeds its bound", () => {
    let delivered = true,
      closed = false;
    sessionSocket(
      {
        attach: (_id, send, close) => {
          delivered = send({ text: "large" });
          if (!delivered) close();
          return { receive: async () => {}, detach() {} };
        },
      },
      "w",
      {
        bufferedAmount: 16,
        send: () => {
          throw new Error("must not buffer");
        },
        close() {
          closed = true;
        },
      },
      16,
    );
    expect(delivered).toBe(false);
    expect(closed).toBe(true);
  });
});

describe("workspace lifecycle integration", () => {
  test("revokes launch permission when a provider cannot verify previous writer termination", async () => {
    let failing = false;
    const guest = new WorkspaceSessionGuest({
      fenceSessionWriters: () =>
        failing
          ? Effect.fail(
              new WorkspaceStopFailed({
                message: "Termination unverified",
                cause: new Error("Provider stop failed"),
              }),
            )
          : Effect.void,
      openStream: () => {
        throw new Error("Unsafe guest execution");
      },
    });
    await guest.stopRpc("w");
    failing = true;
    await expect(guest.stopRpc("w")).rejects.toThrow("Termination unverified");
    await expect(guest.run("w", ["true"], "")).rejects.toThrow(
      "Fence the guest workspace",
    );
    await expect(
      guest.spawnRpc("w", {
        argv: ["axon", "rpc"],
        cwd: "/workspace",
        env: {},
      }),
    ).rejects.toThrow("Fence the guest workspace");
  });
  test("keeps a live workspace relay valid after a conflicting start", async () => {
    const root = await mkdtemp(join(import.meta.dir, ".integration-"));
    let held = false,
      credential = "";
    const endings: Array<() => void> = [];
    try {
      const store = new FileSessionStore(join(root, "metadata"));
      const service = createSessionService({
        store,
        relayOrigin: "http://station.internal",
        resolveRoute: async () => route,
        workspaces: {
          keepAwake() {
            held = true;
            return () => {
              held = false;
            };
          },
          sync: () => Effect.void,
          openStream(_id, _command, args) {
            if (args[1] === FENCE_SCRIPT) {
              for (const end of endings) end();
              return Effect.succeed({
                write: async () => {},
                close: async () => {},
                output: {
                  async *[Symbol.asyncIterator]() {
                    yield Buffer.from(
                      "fenced:00000000000000000000000000000001\n",
                    );
                  },
                },
              });
            }
            if (args[1] === RUN_SCRIPT)
              return Effect.succeed({
                write: async () => {},
                close: async () => {},
                output: {
                  async *[Symbol.asyncIterator]() {
                    yield Buffer.from('{"code":0,"data":"e30="}');
                  },
                },
              });
            expect(args[1]).toBe(RPC_SCRIPT);
            let ended = false,
              wake: (() => void) | undefined;
            const queue: Array<Uint8Array> = [];
            endings.push(() => {
              ended = true;
              wake?.();
            });
            return Effect.succeed({
              close: async () => {},
              write: async (data) => {
                const input = JSON.parse(new TextDecoder().decode(data));
                credential = input.params.config.soma.token;
                expect(JSON.stringify(input)).not.toContain("upstream-secret");
                queue.push(
                  Buffer.from(
                    JSON.stringify({
                      id: input.id,
                      result: {
                        version: 1,
                        state: { cwd: bundle.cwd, session_id: "saved" },
                      },
                    }) + "\n",
                  ),
                );
                wake?.();
              },
              output: {
                async *[Symbol.asyncIterator]() {
                  while (!ended || queue.length) {
                    const next = queue.shift();
                    if (next) yield next;
                    else
                      await new Promise<void>((resolve) => {
                        wake = resolve;
                      });
                  }
                },
              },
            });
          },
        },
      });
      await service.start("w", "once", bundle, "r");
      expect(held).toBe(true);
      await expect(
        service.start("w", "different", bundle, "r"),
      ).rejects.toThrow("different session");
      const response = await service.model(
        "w",
        "/not-allowed",
        new Request("http://station/model", {
          method: "POST",
          headers: { authorization: `Bearer ${credential}` },
        }),
      );
      expect(response.status).toBe(404);
      expect(JSON.stringify(await store.get("w"))).not.toContain(credential);
      await service.disposeWorkspace("w");
      expect(held).toBe(false);
      expect((await store.get("w"))?.phase).toBe("interrupted");
      await store.remove("w");
      expect(await store.list()).toEqual([]);
      await service.dispose();
    } finally {
      for (const end of endings) end();
      await rm(root, { recursive: true, force: true });
    }
  });
  test("retains the workspace hold until failed disposal can fence successfully", async () => {
    const root = await mkdtemp(join(import.meta.dir, ".integration-"));
    try {
      const store = new FileSessionStore(join(root, "metadata"));
      await store.put({
        workspace: "w",
        requestId: "once",
        fingerprint: "fingerprint",
        repo: "/workspace/repo",
        cwd: "/workspace/repo",
        storage: "/workspace/.station-session",
        route: "r",
        phase: "starting",
      });
      let held = false,
        canFence = true;
      const service = createSessionService({
        store,
        relayOrigin: "http://station.internal",
        resolveRoute: async () => route,
        workspaces: {
          keepAwake() {
            held = true;
            return () => {
              held = false;
            };
          },
          sync: () => Effect.void,
          openStream() {
            return Effect.succeed({
              write: async () => {},
              close: async () => {},
              output: {
                async *[Symbol.asyncIterator]() {
                  if (canFence)
                    yield Buffer.from(
                      "fenced:00000000000000000000000000000001\n",
                    );
                },
              },
            });
          },
        },
      });
      await service.restore();
      canFence = false;
      await expect(service.dispose()).rejects.toThrow("holds retained");
      expect(held).toBe(true);
      canFence = true;
      await service.dispose();
      expect(held).toBe(false);
      expect((await store.get("w"))?.phase).toBe("starting");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("restores persisted imports by fencing, preserves their files, and holds until disposal", async () => {
    const root = await mkdtemp(join(import.meta.dir, ".integration-"));
    try {
      const store = new FileSessionStore(join(root, "metadata"));
      await store.put({
        workspace: "w",
        requestId: "once",
        fingerprint: "fingerprint",
        repo: "/workspace/repo",
        cwd: "/workspace/repo",
        storage: "/workspace/.station-session",
        route: "r",
        phase: "starting",
      });
      let held = false;
      const commands: string[] = [];
      const service = createSessionService({
        store,
        relayOrigin: "http://station.internal",
        resolveRoute: async () => route,
        workspaces: {
          keepAwake() {
            held = true;
            return () => {
              held = false;
            };
          },
          sync: () => Effect.void,
          openStream(_id, command, args) {
            commands.push(command);
            expect(args[1]).toBe(FENCE_SCRIPT);
            return Effect.succeed({
              write: async () => {},
              close: async () => {},
              output: {
                async *[Symbol.asyncIterator]() {
                  yield Buffer.from(
                    "fenced:00000000000000000000000000000001\n",
                  );
                },
              },
            });
          },
        },
      });
      expect(await service.restore()).toEqual([
        { workspace: "w", error: "interrupted_import" },
      ]);
      expect(held).toBe(true);
      expect((await store.list())[0]?.phase).toBe("starting");
      await service.dispose();
      expect(held).toBe(false);
      expect(commands).toEqual(["/usr/bin/python3", "/usr/bin/python3"]);
      await expect(service.start("w", "once", bundle, "r")).rejects.toThrow(
        "disposing",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("rejects a delayed RPC launcher after its fencing generation expires", async () => {
    const root = await mkdtemp(join(import.meta.dir, ".integration-"));
    try {
      await writeFile(join(root, "generation"), "new-generation");
      const marker = join(root, "launched");
      const child = spawn(
        "/usr/bin/python3",
        [
          "-c",
          RPC_SCRIPT,
          JSON.stringify({
            control: root,
            cgroup: root,
            generation: "old-generation",
            cwd: root,
            env: { AXON_REMOTE: "1" },
            argv: [
              "python3",
              "-c",
              "import sys; open(sys.argv[1],'w').write('unsafe')",
              marker,
            ],
          }),
        ],
        { stdio: ["ignore", "ignore", "pipe"], timeout: 5000 },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      const status = await new Promise<number | null>((resolve, reject) => {
        child.once("exit", resolve);
        child.once("error", reject);
      });
      expect(status).not.toBe(0);
      expect(stderr).toContain("stale writer generation");
      await expect(access(marker)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("streams large stdin through the guest transport with a clean environment", async () => {
    const root = await mkdtemp(join(import.meta.dir, ".integration-"));
    try {
      const cgroup = join(root, "cgroup"),
        control = join(root, "control");
      await mkdir(cgroup);
      await mkdir(control);
      await writeFile(
        join(control, "generation"),
        "00000000000000000000000000000001",
      );
      const guest = new WorkspaceSessionGuest(
        {
          openStream(_id, command, args) {
            expect(command).toBe("/usr/bin/python3");
            expect(args[1]).toBe(FENCE_SCRIPT);
            return Effect.succeed({
              write: async () => {},
              output: { async *[Symbol.asyncIterator]() {} },
              close: async () => {},
            });
          },
        },
        "/sys/fs/cgroup/station-session",
        5000,
        1024 * 1024,
      );
      const transport = new WorkspaceSessionGuest(
        {
          openStream(_id, command, args) {
            if (args[1] === FENCE_SCRIPT)
              return Effect.succeed({
                write: async () => {},
                close: async () => {},
                output: {
                  async *[Symbol.asyncIterator]() {
                    yield Buffer.from(
                      "fenced:00000000000000000000000000000001\n",
                    );
                  },
                },
              });
            const child = spawn(command, [...args], {
              stdio: ["pipe", "pipe", "ignore"],
              env: { ...process.env, HOST_SECRET: "never-forward" },
            });
            let pending = Buffer.alloc(0);
            return Effect.succeed({
              write: async (data) => {
                pending = Buffer.concat([pending, data]);
                if (pending.at(-1) !== 10) return;
                const p = JSON.parse(pending.toString());
                p["cgroup"] = cgroup;
                p["control"] = control;
                child.stdin.end(JSON.stringify(p) + "\n");
              },
              output: child.stdout,
              close: async () => {
                child.stdin.end();
              },
            });
          },
        },
        "/sys/fs/cgroup/station-session",
        5000,
        1024 * 1024,
      );
      await transport.stopRpc("w");
      const input = "x".repeat(300_000);
      const output = await transport.run(
        "w",
        [
          "python3",
          "-c",
          "import os,sys,json; print(json.dumps({'length':len(sys.stdin.read()),'secret':os.getenv('HOST_SECRET')}))",
        ],
        input,
      );
      expect(JSON.parse(output)).toEqual({ length: 300_000, secret: null });
      await expect(guest.stopRpc("w")).rejects.toThrow("fencing failed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
