import assert from "node:assert/strict";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { z } from "zod";
import {
  artifact,
  wireArtifact,
  WireBundle,
  decodeArtifact,
} from "../sessions/bundle";
import { Schema } from "effect";
import { RpcFrame } from "../sessions/protocol";

async function git(cwd: string, ...args: Array<string>) {
  const child = Bun.spawn(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  assert.equal(code, 0, error);
  return out.trim();
}

async function connect(origin: URL, token: string) {
  const url = new URL("/v1/workspaces/session-probe/session/rpc", origin);
  url.protocol = "ws:";
  const socket: unknown = Reflect.construct(WebSocket, [
    url,
    { headers: { authorization: `Bearer ${token}` } },
  ]);
  const ws = Schema.decodeUnknownSync(Schema.instanceOf(WebSocket))(socket);
  const responses = new Map<number, (frame: RpcFrame) => void>();
  const frames: Array<RpcFrame> = [];
  ws.addEventListener("message", (event) => {
    const frame = Schema.decodeUnknownSync(RpcFrame)(
      JSON.parse(String(event.data)),
    );
    frames.push(frame);
    if (frame.id !== undefined) {
      responses.get(frame.id)?.(frame);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener(
      "error",
      (event) => reject(new Error(`Session socket failed: ${event.type}`)),
      { once: true },
    );
  });
  let id = 0;
  async function call(method: string, params = {}) {
    const key = ++id;
    const response = new Promise<RpcFrame>((resolve) => {
      responses.set(key, resolve);
    });
    ws.send(JSON.stringify({ id: key, method, params }));
    const frame = await Promise.race([
      response,
      Bun.sleep(10_000).then(() => {
        throw new Error(`RPC ${method} timed out`);
      }),
    ]);
    responses.delete(key);
    assert(!frame.error, JSON.stringify(frame));
    assert(frame.result, JSON.stringify(frame));
    return frame.result;
  }
  return { ws, call, frames };
}

export async function sessionHttpSmoke(
  root: string,
  origin: URL,
  token: string,
  detachedWork: Promise<void>,
) {
  const repo = path.join(root, "seed-project");
  await mkdir(repo);
  await git(repo, "init", "-q", "-b", "main");
  await Bun.write(path.join(repo, "tracked.txt"), "original\n");
  await git(repo, "add", ".");
  await git(
    repo,
    "-c",
    "user.name=Smoke",
    "-c",
    "user.email=smoke@localhost",
    "commit",
    "-qm",
    "seed",
  );
  const bundlePath = path.join(root, "seed.bundle");
  await git(repo, "bundle", "create", bundlePath, "refs/heads/main");
  const bundle = {
    version: 1,
    repo: "/workspace/session-checkout",
    cwd: "/workspace/session-checkout",
    ref: "refs/heads/main",
    commit: await git(repo, "rev-parse", "HEAD"),
    git: wireArtifact(artifact(await Bun.file(bundlePath).bytes())),
  };
  const request = (route: string, method = "GET", body?: unknown) =>
    fetch(new URL(route, origin), {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
  const uploaded = await request(
    "/v1/workspaces/session-probe/session",
    "PUT",
    { requestId: "remote-once", routeId: "session", bundle },
  );
  const uploadText = await uploaded.text();
  assert.equal(uploaded.status, 200, uploadText);
  const record = z
    .object({ sessionId: z.string(), phase: z.literal("ready") })
    .parse(JSON.parse(uploadText));
  const a = await connect(origin, token);
  try {
    const hello = await a.call("hello", { version: 1 });
    assert.equal(hello.state?.session_id, record.sessionId);
    assert.equal((await a.call("history_page")).has_more, false);
    await a.call("prompt", { text: "Write the proof file in the checkout." });
    const detached = new Promise<void>((resolve) => {
      a.ws.addEventListener("close", () => resolve(), { once: true });
    });
    a.ws.close();
    await detached;
    await Promise.race([
      detachedWork,
      Bun.sleep(10_000).then(() => {
        throw new Error("Detached guest tool did not finish");
      }),
    ]);
    const b = await connect(origin, token);
    try {
      assert.equal(
        (await b.call("hello", { version: 1 })).state?.session_id,
        record.sessionId,
      );
      await b.call("history_page");
      const deadline = Date.now() + 15_000;
      let state;
      do {
        state = await b.call("state");
        if (!state.running) {
          break;
        }
        await Bun.sleep(50);
      } while (Date.now() < deadline);
      assert.equal(state.running, false, JSON.stringify(b.frames));
      const history = await b.call("history_page");
      assert.match(
        JSON.stringify(history),
        /Detached session complete/,
        JSON.stringify(b.frames),
      );
      const exported = await request(
        "/v1/workspaces/session-probe/session/export",
      );
      const exportText = await exported.text();
      assert.equal(exported.status, 200, exportText);
      const output = Schema.decodeUnknownSync(WireBundle)(
        JSON.parse(exportText),
      );
      assert.equal(output.resume, record.sessionId);
      assert(output.sessions, "Export must include real saved Axon transcript");
      const exportedPath = path.join(root, "export.bundle");
      await Bun.write(exportedPath, decodeArtifact(output.git).bytes);
      const restored = path.join(root, "restored-project");
      await git(root, "clone", "-q", exportedPath, restored);
      await git(restored, "fetch", "-q", exportedPath, output.ref);
      assert.equal(
        await git(restored, "rev-parse", "FETCH_HEAD"),
        output.commit,
      );
      await git(restored, "checkout", "-q", output.commit);
      assert.equal(
        await Bun.file(path.join(restored, "proof.txt")).text(),
        "detached-proof",
      );
      assert.equal(
        await Bun.file(path.join(restored, "tracked.txt")).text(),
        "changed",
      );
      const c = await connect(origin, token);
      try {
        assert.equal(
          (await c.call("hello", { version: 1 })).state?.session_id,
          record.sessionId,
        );
        assert.match(
          JSON.stringify(await c.call("history_page")),
          /Detached session complete/,
        );
        await c.call("shutdown");
      } finally {
        c.ws.close();
      }
      return {
        sessionId: record.sessionId,
        upload: uploaded.status,
        export: exported.status,
        transcriptBytes: output.sessions.size,
        detached: true,
        reconnectedAfterExport: true,
      };
    } finally {
      b.ws.close();
    }
  } finally {
    a.ws.close();
  }
}
