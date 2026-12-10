import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { RPC_SCRIPT } from "./guest";
import { spawnSync } from "node:child_process";
import {
  artifact,
  EXPORT_SCRIPT,
  IMPORT_SCRIPT,
  RemoteSessions,
  sessionDirectory,
  verifyBundle,
  wireArtifact,
  FileSessionStore,
  type GuestRpc,
  type SessionBundle,
  type SessionGuest,
  type SessionRecord,
} from "./index";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(import.meta.dir, ".fixture-"));
  roots.push(root);
  return root;
}
function command(argv: string[], input?: string): string {
  const r = spawnSync(argv[0]!, argv.slice(1), {
    input,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || String(r.error));
  return r.stdout.trim();
}
function checkout(root: string) {
  const repo = join(root, "source");
  mkdirSync(repo);
  command(["git", "init", "-q", repo]);
  command(["git", "-C", repo, "config", "user.name", "Fixture"]);
  command(["git", "-C", repo, "config", "user.email", "fixture@localhost"]);
  writeFileSync(join(repo, "tracked.txt"), "base\n");
  command(["git", "-C", repo, "add", "."]);
  command(["git", "-C", repo, "commit", "-qm", "base"]);
  return repo;
}
function gitBundle(root: string): SessionBundle {
  const repo = checkout(root),
    path = join(root, "in.bundle");
  const ref = command(["git", "-C", repo, "symbolic-ref", "HEAD"]);
  command(["git", "-C", repo, "bundle", "create", path, ref]);
  return {
    version: 1,
    repo: join(root, "remote"),
    cwd: join(root, "remote"),
    ref,
    commit: command(["git", "-C", repo, "rev-parse", "HEAD"]),
    git: artifact(readFileSync(path)),
  };
}
function exportFixture(repo: string, storage: string) {
  return JSON.parse(
    command(
      ["python3", "-c", EXPORT_SCRIPT],
      JSON.stringify({ repo, cwd: repo, storage, resume: "s1" }),
    ),
  );
}
function importFixture(bundle: SessionBundle, storage: string) {
  return command(
    ["python3", "-c", IMPORT_SCRIPT],
    JSON.stringify({
      ...bundle,
      storage,
      git: wireArtifact(bundle.git),
      sessions: bundle.sessions ? wireArtifact(bundle.sessions) : undefined,
    }),
  );
}

describe("guest checkout transfer", () => {
  test("preserves logical checkout paths when persistent guest mappings are recreated", () => {
    const root = fixture(),
      source = gitBundle(root),
      backing = join(root, "backing"),
      storage = join(root, "storage");
    const bundle = { ...source, cwd: source.repo + "/sub", backing };
    importFixture(bundle, storage);
    expect(readFileSync(join(bundle.repo, "tracked.txt"), "utf8")).toBe(
      "base\n",
    );
    unlinkSync(bundle.repo);
    writeFileSync(join(root, "generation"), "current");
    const output = command([
      "python3",
      "-c",
      RPC_SCRIPT,
      JSON.stringify({
        control: root,
        cgroup: root,
        generation: "current",
        mapping: { repo: bundle.repo, backing },
        cwd: bundle.cwd,
        env: { AXON_REMOTE: "1" },
        argv: [
          "python3",
          "-c",
          "import os,json; print(json.dumps({'logical':os.getenv('PWD'),'physical':os.getcwd()}))",
        ],
      }),
    ]);
    expect(JSON.parse(output)).toEqual({
      logical: bundle.cwd,
      physical: join(backing, "sub"),
    });
    expect(readFileSync(join(bundle.repo, "tracked.txt"), "utf8")).toBe(
      "base\n",
    );
  });
  test("rejects corruption before any guest execution", () => {
    const root = fixture(),
      bundle = gitBundle(root);
    bundle.git.bytes[0] = bundle.git.bytes[0]! ^ 1;
    expect(() => verifyBundle(bundle)).toThrow("SHA-256");
  });
  test("snapshots dirty and untracked files without modifying the source index", () => {
    const root = fixture(),
      repo = checkout(root),
      storage = join(root, "storage");
    mkdirSync(storage);
    writeFileSync(join(repo, "tracked.txt"), "dirty\n");
    writeFileSync(join(repo, "new.txt"), "untracked\n");
    const index = readFileSync(join(repo, ".git/index"));
    const result = exportFixture(repo, storage);
    expect(readFileSync(join(repo, ".git/index"))).toEqual(index);
    const remote = join(root, "remote");
    importFixture(
      {
        ...result,
        repo: remote,
        cwd: remote,
        git: { ...result.git, bytes: Buffer.from(result.git.data, "base64") },
      },
      join(root, "remote-storage"),
    );
    expect(readFileSync(join(remote, "tracked.txt"), "utf8")).toBe("dirty\n");
    expect(readFileSync(join(remote, "new.txt"), "utf8")).toBe("untracked\n");
    expect(command(["git", "-C", repo, "status", "--porcelain"])).toContain(
      "?? new.txt",
    );
  });
  test("refuses an existing checkout rather than overwriting local work", () => {
    const root = fixture(),
      repo = checkout(root),
      storage = join(root, "store");
    mkdirSync(storage);
    const raw = exportFixture(repo, storage);
    const bundle = {
      ...raw,
      git: { ...raw.git, bytes: Buffer.from(raw.git.data, "base64") },
    };
    expect(() => importFixture(bundle, join(root, "import-store"))).toThrow(
      "checkout already exists",
    );
    expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("base\n");
  });
  test("rejects a session archive that escapes its working-directory folder", () => {
    const root = fixture(),
      repo = checkout(root),
      storage = join(root, "store");
    mkdirSync(storage);
    const raw = exportFixture(repo, storage);
    const archive = command([
      "python3",
      "-c",
      "import tarfile,io,base64; b=io.BytesIO(); t=tarfile.open(fileobj=b,mode='w'); i=tarfile.TarInfo('../escape'); i.size=1; t.addfile(i,io.BytesIO(b'x')); t.close(); print(base64.b64encode(b.getvalue()).decode())",
    ]);
    const remote = join(root, "remote");
    expect(() =>
      importFixture(
        {
          ...raw,
          repo: remote,
          cwd: remote,
          resume: "s1",
          git: { ...raw.git, bytes: Buffer.from(raw.git.data, "base64") },
          sessions: artifact(Buffer.from(archive, "base64")),
        },
        join(root, "remote-store"),
      ),
    ).toThrow("unsafe session archive path");
    expect(existsSync(join(root, "escape"))).toBe(false);
  });
  test("preserves glia's session folder, log, blobs, and handoff layout", () => {
    expect(sessionDirectory("/Users/owner/project/subdir")).toBe(
      "--Users-owner-project-subdir--",
    );
    const root = fixture(),
      repo = checkout(root),
      storage = join(root, "store");
    const folder = join(storage, "sessions", sessionDirectory(repo));
    mkdirSync(join(folder, "s1.blobs"), { recursive: true });
    writeFileSync(join(folder, "2026-01-01_s1.jsonl"), '{"type":"fixture"}\n');
    writeFileSync(join(folder, "s1.blobs", "blob"), "image");
    writeFileSync(join(folder, "s1.handoff.md"), "handoff");
    const raw = exportFixture(repo, storage);
    const imported = join(root, "imported-store");
    rmSync(repo, { recursive: true });
    importFixture(
      {
        ...raw,
        git: { ...raw.git, bytes: Buffer.from(raw.git.data, "base64") },
        sessions: {
          ...raw.sessions,
          bytes: Buffer.from(raw.sessions.data, "base64"),
        },
      },
      imported,
    );
    expect(
      readFileSync(
        join(imported, "sessions", sessionDirectory(repo), "s1.blobs", "blob"),
        "utf8",
      ),
    ).toBe("image");
    expect(
      readFileSync(
        join(imported, "sessions", sessionDirectory(repo), "s1.handoff.md"),
        "utf8",
      ),
    ).toBe("handoff");
  });
});

class RpcFixture implements GuestRpc {
  output: any[] = [];
  wake: (() => void) | undefined;
  ended = false;
  resolveExit!: () => void;
  exited = new Promise<void>((resolve) => {
    this.resolveExit = resolve;
  });
  requests: any[] = [];
  running = false;
  frames: AsyncIterable<any>;
  constructor() {
    const self = this;
    this.frames = {
      async *[Symbol.asyncIterator]() {
        while (!self.ended || self.output.length) {
          if (self.output.length) yield self.output.shift();
          else
            await new Promise<void>((resolve) => {
              self.wake = resolve;
            });
        }
      },
    };
  }
  push(frame: any) {
    this.output.push(frame);
    this.wake?.();
    this.wake = undefined;
  }
  end() {
    this.ended = true;
    this.wake?.();
    this.resolveExit();
  }
  async write(frame: any) {
    this.requests.push(frame);
    const state = {
      session_id: "saved-id",
      cwd: "/work/checkout",
      running: this.running,
      interrupted: this.requests[0]?.params?.config !== undefined,
    };
    const result =
      frame.method === "hello"
        ? { version: 1, state }
        : frame.method === "state"
          ? state
          : frame.method === "history_page"
            ? { entries: [{ id: "entry-1" }], has_more: false, start: 0 }
            : { operation_id: "op1" };
    this.push({ id: frame.id, result });
  }
}
function system() {
  let record: SessionRecord | undefined;
  const processes: RpcFixture[] = [];
  const launches: Parameters<SessionGuest["spawnRpc"]>[1][] = [];
  const guest: SessionGuest = {
    async run() {
      return "{}";
    },
    async spawnRpc(_workspace, options) {
      launches.push(options);
      const p = new RpcFixture();
      processes.push(p);
      return p;
    },
    async stopRpc() {
      for (const p of processes) p.end();
    },
  };
  const store = {
    async get() {
      return record ? { ...record } : undefined;
    },
    async put(value: SessionRecord) {
      record = { ...value };
    },
  };
  const sessions = new RemoteSessions(
    guest,
    store,
    async (id) => ({
      id,
      endpoint: "https://soma.example",
      token: "fixture-secret",
      models: ["local/m"],
      model: "local/m",
      thinking: "off",
    }),
    100,
  );
  const bytes = artifact(new Uint8Array([1]));
  const bundle: SessionBundle = {
    version: 1,
    repo: "/work/checkout",
    cwd: "/work/checkout",
    ref: "refs/heads/main",
    commit: "a".repeat(40),
    git: bytes,
  };
  return { sessions, store, processes, bundle, guest, launches };
}
const hello = { id: 1, method: "hello", params: { version: 1 } };

describe("detached remote lifecycle", () => {
  test("disposes an unused workspace without guest execution", async () => {
    const s = system();
    s.guest.stopRpc = async () => {
      throw new Error("Unused workspace must not require guest fencing");
    };
    await s.sessions.disposeWorkspace("unused");
    expect(await s.store.get()).toBeUndefined();
  });

  test("retains a saved session when fencing fails during disposal", async () => {
    const s = system();
    await s.sessions.start("w", "request", s.bundle, "route");
    s.guest.stopRpc = async () => {
      throw new Error("Fence failed");
    };
    await expect(s.sessions.disposeWorkspace("w")).rejects.toThrow(
      "Fence failed",
    );
    expect((await s.store.get())?.phase).toBe("ready");
    s.processes[0]!.end();
  });
  test("backs checkout paths outside the persistent mount with a guest mapping", async () => {
    const s = system();
    const sessions = new RemoteSessions(
      s.guest,
      s.store,
      async (id) => ({
        id,
        endpoint: "https://soma.example",
        token: "scoped",
        models: ["m"],
        model: "m",
        thinking: "off",
      }),
      100,
      "/workspace/.station-session",
      "/workspace",
    );
    const record = await sessions.start("w", "request", s.bundle, "route");
    expect(record.backing).toBe("/workspace/.station-checkout");
    expect(s.launches[0]?.mapping).toEqual({
      repo: s.bundle.repo,
      backing: "/workspace/.station-checkout",
    });
    expect(record.cwd).toBe(s.bundle.cwd);
    s.processes[0]!.end();
  });
  test("rejects RPC methods outside the session interaction contract", async () => {
    const s = system();
    await s.sessions.start("w", "request", s.bundle, "route");
    const frames: Array<{ error?: { code: string } | null | undefined }> = [];
    const attachment = s.sessions.attach(
      "w",
      (frame) => {
        frames.push(frame);
        return true;
      },
      () => {},
    );
    await attachment.receive(hello);
    await attachment.receive({ id: 2, method: "history_page", params: {} });
    await attachment.receive({
      id: 3,
      method: "exec",
      params: { command: "not a host API" },
    });
    expect(frames.at(-1)?.error?.code).toBe("unsupported_method");
    await attachment.receive({
      id: 4,
      method: "set_config",
      params: { soma: { token: "replace" } },
    });
    expect(frames.at(-1)?.error?.code).toBe("unsupported_method");
    expect(s.processes[0]!.requests.map((request) => request.method)).toEqual([
      "hello",
      "state",
      "history_page",
    ]);
    attachment.detach();
    s.processes[0]!.end();
  });
  test("detach leaves Axon running and reconnect synchronizes before accepting input", async () => {
    const s = system();
    await s.sessions.start("w", "request", s.bundle, "route");
    const frames: any[] = [];
    const a = s.sessions.attach(
      "w",
      (f) => {
        frames.push(f);
        return true;
      },
      () => {},
    );
    await a.receive(hello);
    a.detach();
    expect(s.processes[0]!.ended).toBe(false);
    const b = s.sessions.attach(
      "w",
      (f) => {
        frames.push(f);
        return true;
      },
      () => {},
    );
    await b.receive(hello);
    await b.receive({ id: 2, method: "prompt", params: { text: "not yet" } });
    expect(frames.at(-1).error.code).toBe("busy");
    await b.receive({ id: 3, method: "history_page", params: {} });
    await b.receive({
      id: 4,
      method: "prompt",
      params: { text: "go", key: "stable-key" },
    });
    expect(frames.at(-1).result.operation_id).toBe("op1");
    expect(
      s.processes[0]!.requests.filter((r) => r.method === "prompt").map(
        (r) => r.params.text,
      ),
    ).toEqual(["go"]);
    b.detach();
    await s.processes[0]!.end();
  });
  test("guest failure preserves import intent and never launches a host fallback", async () => {
    const s = system();
    s.guest.run = async () => {
      throw new Error("guest unavailable");
    };
    await expect(
      s.sessions.start("w", "request", s.bundle, "route"),
    ).rejects.toThrow("guest unavailable");
    expect((await s.store.get())?.phase).toBe("starting");
    expect(s.processes).toHaveLength(0);
    await expect(
      s.sessions.start("w", "request", s.bundle, "route"),
    ).rejects.toThrow("interrupted");
  });
  test("rejects a second controller without replacing the first", async () => {
    const s = system();
    await s.sessions.start("w", "request", s.bundle, "route");
    const a = s.sessions.attach(
      "w",
      () => true,
      () => {},
    );
    expect(() =>
      s.sessions.attach(
        "w",
        () => true,
        () => {},
      ),
    ).toThrow("Another controller");
    await a.receive(hello);
    a.detach();
    s.processes[0]!.end();
  });
  test("replays outstanding questions through existing Axon frames on reattach", async () => {
    const s = system();
    await s.sessions.start("w", "request", s.bundle, "route");
    s.processes[0]!.push({
      type: "question",
      question_id: "q1",
      operation_id: "op1",
      question: "Proceed?",
      choices: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const frames: any[] = [],
      a = s.sessions.attach(
        "w",
        (f) => {
          frames.push(f);
          return true;
        },
        () => {},
      );
    await a.receive(hello);
    expect(
      frames.some((f) => f.type === "question" && f.question_id === "q1"),
    ).toBe(true);
    a.detach();
    s.processes[0]!.end();
  });
  test("recovers with resume and never replays an uncertain prompt", async () => {
    const s = system();
    await s.sessions.start("w", "request", s.bundle, "route");
    const a = s.sessions.attach(
      "w",
      () => true,
      () => {},
    );
    await a.receive(hello);
    await a.receive({ id: 2, method: "history_page", params: {} });
    await a.receive({
      id: 3,
      method: "prompt",
      params: { text: "side effect", key: "key" },
    });
    await s.sessions.recover("w");
    expect(s.processes[0]!.ended).toBe(true);
    expect(s.processes[1]!.requests.map((r) => r.method)).toEqual(["hello"]);
    expect(s.launches[1]!.argv).toEqual([
      "axon",
      "rpc",
      "--resume",
      "saved-id",
    ]);
    expect(s.launches[1]!.env).toEqual({ AXON_REMOTE: "1" });
    expect(JSON.stringify(await s.store.get())).not.toContain("fixture-secret");
    s.processes[1]!.end();
  });
  test("exports without releasing the guest and reopens the same saved conversation", async () => {
    const s = system();
    await s.sessions.start("w", "request", s.bundle, "route");
    s.guest.run = async () =>
      JSON.stringify({ ...s.bundle, git: wireArtifact(s.bundle.git) });
    const result = await s.sessions.export("w");
    expect(result.git.bytes).toEqual(Buffer.from(s.bundle.git.bytes));
    expect(s.processes[0]!.ended).toBe(true);
    expect(s.processes[1]!.ended).toBe(false);
    expect((await s.store.get())?.sessionId).toBe("saved-id");
    expect((await s.store.get())?.phase).toBe("ready");
    s.processes[1]!.end();
  });
  test("allows an answer while export waits for a question-blocked turn", async () => {
    const s = system();
    await s.sessions.start("w", "request", s.bundle, "route");
    const p = s.processes[0]!;
    p.running = true;
    s.guest.run = async () =>
      JSON.stringify({ ...s.bundle, git: wireArtifact(s.bundle.git) });
    const frames: any[] = [],
      a = s.sessions.attach(
        "w",
        (f) => {
          frames.push(f);
          return true;
        },
        () => {},
      );
    await a.receive(hello);
    await a.receive({ id: 2, method: "history_page", params: {} });
    const exporting = s.sessions.export("w");
    await new Promise((resolve) => setTimeout(resolve, 2));
    await a.receive({
      id: 3,
      method: "answer",
      params: { question_id: "q1", text: "yes" },
    });
    expect(frames.at(-1).error).toBeUndefined();
    expect(p.requests.some((r) => r.method === "answer")).toBe(true);
    p.running = false;
    await exporting;
    s.processes[1]!.end();
  });
  test("failed export keeps durable metadata and can recover without repeating input", async () => {
    const s = system();
    await s.sessions.start("w", "request", s.bundle, "route");
    s.guest.run = async () => {
      throw new Error("transfer failed");
    };
    await expect(s.sessions.export("w")).rejects.toThrow("transfer failed");
    expect((await s.store.get())?.phase).toBe("interrupted");
    expect((await s.store.get())?.sessionId).toBe("saved-id");
    await s.sessions.recover("w");
    expect(s.processes[1]!.requests.map((r) => r.method)).toEqual(["hello"]);
    s.processes[1]!.end();
  });
  test("durable metadata survives a new store instance", async () => {
    const root = fixture(),
      directory = join(root, "metadata");
    const s = system();
    const record = await s.sessions.start("w", "request", s.bundle, "route");
    await new FileSessionStore(directory).put(record);
    expect(await new FileSessionStore(directory).get("w")).toEqual(record);
    expect(await new FileSessionStore(directory).get("other")).toBeUndefined();
    s.processes[0]!.end();
  });
  test("identical start retries reuse the session while changed payloads conflict", async () => {
    const s = system();
    const first = await s.sessions.start("w", "request", s.bundle, "route");
    expect(await s.sessions.start("w", "request", s.bundle, "route")).toEqual(
      first,
    );
    expect(s.processes.length).toBe(1);
    await expect(
      s.sessions.start(
        "w",
        "request",
        { ...s.bundle, commit: "b".repeat(40) },
        "route",
      ),
    ).rejects.toThrow("different session");
    s.processes[0]!.end();
  });
});
