import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_BYTES = 64 * 1024 * 1024;
const TIMEOUT = 120_000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

function scope(): Array<string> {
  return [
    "-p",
    required("STATION_RAILWAY_PROJECT"),
    "-e",
    required("STATION_RAILWAY_ENVIRONMENT"),
  ];
}

function sandboxID(id: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) {
    throw new Error("Invalid sandbox ID");
  }
}

function baseID(base: string): void {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) {
    throw new Error("Base must be a full Git object ID");
  }
}

function decode(value: string): Buffer {
  if (
    value.length > Math.ceil(MAX_BYTES / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value,
    )
  ) {
    throw new Error("Invalid or oversized base64");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > MAX_BYTES || bytes.toString("base64") !== value) {
    throw new Error("Invalid base64");
  }
  return bytes;
}

interface HostEnvironment {
  [key: string]: string | undefined;
  PATH: string;
  CI?: string;
  HOME?: string;
  RAILWAY_API_TOKEN?: string;
  RAILWAY_TOKEN?: string;
  XDG_CONFIG_HOME?: string;
  SSL_CERT_FILE?: string;
  SSL_CERT_DIR?: string;
}

function hostEnv(): HostEnvironment {
  const env: HostEnvironment = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  };
  for (const key of [
    "HOME",
    "RAILWAY_API_TOKEN",
    "RAILWAY_TOKEN",
    "XDG_CONFIG_HOME",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ] as const) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env["CI"] = "true";
  return env;
}

async function run(
  argv: Array<string>,
  input?: string | Uint8Array,
  cwd?: string,
  env = hostEnv(),
): Promise<string> {
  const child = Bun.spawn(argv, {
    cwd: cwd ?? process.cwd(),
    env,
    stdin:
      input === undefined
        ? "ignore"
        : new Blob([typeof input === "string" ? input : new Uint8Array(input)]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: TIMEOUT,
  });

  async function drain(
    stream: ReadableStream<Uint8Array>,
    keep: boolean,
  ): Promise<string> {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_BYTES * 2) {
        child.kill();
        throw new Error("Command output exceeded limit");
      }
      if (keep) {
        chunks.push(chunk);
      }
    }
    return keep ? Buffer.concat(chunks).toString("utf8") : "";
  }
  const [out, , code] = await Promise.all([
    drain(child.stdout, true),
    drain(child.stderr, false),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(
      `${argv[0]} ${argv[1]} failed (exit ${code}); outcome may be ambiguous`,
    );
  }
  if (Buffer.byteLength(out) > MAX_BYTES * 2) {
    throw new Error("Command output exceeded limit");
  }
  return out;
}

type ProviderValue =
  string | number | boolean | null | ProviderObject | Array<ProviderValue>;
interface ProviderObject {
  [key: string]: ProviderValue;
}

function isProviderValue(value: unknown): value is ProviderValue {
  if (
    value === null ||
    ["string", "number", "boolean"].includes(typeof value)
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isProviderValue);
  }
  return (
    typeof value === "object" && Object.values(value).every(isProviderValue)
  );
}

function isProviderObject(value: unknown): value is ProviderObject {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    isProviderValue(value)
  );
}

function parse(output: string): ProviderObject {
  const start = output.indexOf("{");
  if (start < 0) {
    throw new Error("Missing JSON response");
  }
  return object(JSON.parse(output.slice(start)));
}

function object(value: unknown): ProviderObject {
  if (!isProviderObject(value)) {
    throw new Error("Invalid JSON object");
  }
  return value;
}

function python(program: string): string {
  return `env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/station/home python3 -c '${program.replaceAll("'", String.raw`'\''`)}'`;
}

function execArgs(id: string, script: string, detached = false): Array<string> {
  sandboxID(id);
  return [
    "railway",
    "sandbox",
    "exec",
    "--id",
    id,
    ...(detached ? ["--detach"] : []),
    ...scope(),
    "--",
    script,
  ];
}

export async function create(): Promise<string> {
  const result = object(
    parse(
      await run([
        "railway",
        "sandbox",
        "create",
        ...scope(),
        "--checkpoint",
        required("STATION_RAILWAY_CHECKPOINT"),
        "--idle-timeout-minutes",
        "120",
        "--json",
      ]),
    ),
  );
  if (typeof result["id"] !== "string") {
    throw new Error("Create returned no sandbox ID; reconcile before retrying");
  }
  sandboxID(result["id"]);
  return result["id"];
}

async function trustedRepo<T>(
  base: string,
  bundle: string,
  inspect: (
    repo: string,
    git: (...args: Array<string>) => Promise<string>,
  ) => Promise<T>,
): Promise<T> {
  baseID(base);
  const bytes = decode(bundle);
  if (!bytes.length) {
    throw new Error("Empty bundle");
  }
  const dir = await mkdtemp(join(tmpdir(), "station-verify-"));
  const repo = join(dir, "repo");
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  const git = (...args: Array<string>) =>
    run(
      [
        "git",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "protocol.file.allow=always",
        "-C",
        repo,
        ...args,
      ],
      undefined,
      dir,
      env,
    );
  try {
    const file = join(dir, "input.bundle");
    await writeFile(file, bytes, { mode: 0o600 });
    await run(
      [
        "git",
        "init",
        `--object-format=${base.length === 64 ? "sha256" : "sha1"}`,
        repo,
      ],
      undefined,
      dir,
      env,
    );

    await git("bundle", "verify", file);
    await git("fetch", "--no-tags", file, "+refs/*:refs/input/*");
    await git("cat-file", "-e", `${base}^{commit}`);
    await git("checkout", "--detach", base);
    return await inspect(repo, git);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const PREPARE = String.raw`
import base64, json, os, subprocess, sys
p = json.load(sys.stdin)
os.umask(0o077)
os.makedirs("/station", exist_ok=True)
# Permanent claim: even a partially failed preparation must not start a new worker.
os.mkdir("/station/launch.claim")
os.makedirs("/station/home/.axon")
os.makedirs("/station/storage")
env = {"PATH":"/usr/local/bin:/usr/bin:/bin", "HOME":"/station/home", "GIT_CONFIG_NOSYSTEM":"1", "GIT_CONFIG_GLOBAL":"/dev/null", "GIT_TERMINAL_PROMPT":"0", "GIT_NO_REPLACE_OBJECTS":"1"}
def git(*args):
    return subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null", *args], env=env)
with open("/station/input.bundle", "wb") as f:
    f.write(base64.b64decode(p["bundle"], validate=True))
git("init", "--object-format=" + ("sha256" if len(p["base"]) == 64 else "sha1"), "/station/repo")
os.chdir("/station/repo")
git("bundle", "verify", "/station/input.bundle")
git("fetch", "--no-tags", "/station/input.bundle", "+refs/*:refs/input/*")
git("checkout", "--detach", p["base"])
with open("/station/home/.axon/connection.json", "w") as f:
    json.dump({"url":p["url"], "token":p["token"], "defaultModel":p["model"]}, f)
with open("/station/hello.json", "w") as f:
    json.dump({"version":1}, f)
with open("/station/input.json", "w") as f:
    json.dump({"base":p["base"],"model":p["model"]}, f)
os.unlink("/station/input.bundle")
`;

const START = String.raw`
import json, os
os.umask(0o077)
os.mkdir("/station/dispatched.claim")
with open("/station/input.json") as f:
    p = json.load(f)
log = os.open("/station/broker.log", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
os.dup2(log, 1)
os.dup2(log, 2)
fd = os.open("/dev/null", os.O_RDONLY)
os.dup2(fd, 0)
os.execve("/usr/local/bin/glia", ["glia", "broker", "serve", "--socket", "/station/control.sock", "--axon", "/usr/local/bin/axon", "--cwd", "/station/repo", "--hello-file", "/station/hello.json"], {"PATH":"/usr/local/bin:/usr/bin:/bin", "HOME":"/station/home", "AXON_HOME":"/station/home/.axon", "GIT_CONFIG_NOSYSTEM":"1", "GIT_CONFIG_GLOBAL":"/dev/null"})
`;

export async function launch(
  id: string,
  input: { base: string; bundle: string; model: string },
): Promise<void> {
  sandboxID(id);
  if (
    !input.model ||
    input.model.length > 256 ||
    Array.from(input.model).some((char) => char.charCodeAt(0) < 32)
  ) {
    throw new Error("Invalid model");
  }
  const url = new URL(required("STATION_MODEL_URL"));
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error("Invalid model URL");
  }
  const token = required("STATION_MODEL_TOKEN");
  await trustedRepo(input.base, input.bundle, async () => undefined);
  await run(
    execArgs(id, python(PREPARE)),
    JSON.stringify({ ...input, url: url.href, token }),
  );
  await run(execArgs(id, python(START), true));
}

export async function startupFailure(id: string): Promise<string | undefined> {
  const line = await run(
    execArgs(
      id,
      python(String.raw`
from pathlib import Path
p = Path("/station/broker.log")
if p.exists():
    with p.open(errors="replace") as log:
        for line in log:
            prefix = "glia: axon hello (startup_failed): "
            if line.startswith(prefix):
                print(line[len(prefix):].strip()[:512])
                break
`),
    ),
  );
  return line.trim() || undefined;
}

export function attach(id: string) {
  return Bun.spawn(
    execArgs(
      id,
      "env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/station/home /usr/local/bin/glia broker connect --rpc --socket /station/control.sock",
    ),
    {
      env: hostEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

export async function destroy(id: string): Promise<void> {
  sandboxID(id);

  try {
    await run(["railway", "sandbox", "destroy", id, ...scope()]);
  } catch {}

  for (let attempt = 0; attempt < 30; attempt++) {
    const response: unknown = JSON.parse(
      await run(["railway", "sandbox", "list", ...scope(), "--all", "--json"]),
    );
    if (!Array.isArray(response)) {
      throw new Error("Cannot confirm sandbox destruction: invalid list");
    }
    const entries = response.map((entry: unknown) => object(entry));
    if (
      entries.some(
        (entry) => entry["id"] === id && entry["status"] === "DESTROYED",
      )
    ) {
      return;
    }
    await Bun.sleep(1000);
  }
  throw new Error("Sandbox destruction unconfirmed; keep job stopping");
}

const EXPORT = String.raw`
import base64, hashlib, json, os, subprocess, tempfile
os.chdir("/station/repo")
env = {"PATH":"/usr/local/bin:/usr/bin:/bin", "HOME":"/station/home", "GIT_CONFIG_NOSYSTEM":"1", "GIT_CONFIG_GLOBAL":"/dev/null", "GIT_NO_REPLACE_OBJECTS":"1"}
with open("/station/input.json") as f:
    base = json.load(f)["base"]
fd, index = tempfile.mkstemp(prefix="station-index-")
os.close(fd)
os.unlink(index)
env["GIT_INDEX_FILE"] = index
def git(*args):
    return subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null", *args], env=env)
try:
    git("read-tree", "HEAD")
    git("add", "-A", "--", ".")
    patch = git("diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", base, "--", ".")
    print(json.dumps({"base":base,"patch":base64.b64encode(patch).decode("ascii"),"sha256":hashlib.sha256(patch).hexdigest()}))
finally:
    if os.path.exists(index): os.unlink(index)
`;

export async function exportPatch(
  id: string,
  base: string,
  bundle: string,
): Promise<
  | { base: string; kind: "patch"; patch: string; sha256: string }
  | { base: string; kind: "no-change" }
> {
  sandboxID(id);
  return trustedRepo(base, bundle, async (repo, git) => {
    const result = object(parse(await run(execArgs(id, python(EXPORT)))));
    if (
      result["base"] !== base ||
      typeof result["patch"] !== "string" ||
      typeof result["sha256"] !== "string"
    ) {
      throw new Error("Invalid patch manifest");
    }
    const patch = decode(result["patch"]);
    const sha256 = createHash("sha256").update(patch).digest("hex");
    if (result["sha256"] !== sha256) {
      throw new Error("Patch checksum mismatch");
    }
    if (!patch.length) {
      return { base, kind: "no-change" };
    }
    const file = join(repo, "..", "result.patch");
    await writeFile(file, patch, { mode: 0o600 });
    await git("apply", "--check", "--index", "--binary", file);
    await git("apply", "--index", "--binary", file);
    const originalTree = (await git("rev-parse", `${base}^{tree}`)).trim();
    if ((await git("write-tree")).trim() === originalTree) {
      throw new Error("Nonempty patch produces no change");
    }
    return { base, kind: "patch", patch: result["patch"], sha256 };
  });
}
