import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function run(argv: Array<string>, cwd?: string): Promise<string> {
  const child = Bun.spawn(argv, {
    cwd: cwd ?? process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`${argv.join(" ")}: ${err}`);
  }
  return out.trim();
}
export async function until(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeout = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out: ${label}`);
    }
    await Bun.sleep(25);
  }
}
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
export async function processTree(pid: number): Promise<Array<number>> {
  const lines = (await run(["ps", "-axo", "pid=,ppid="])).split("\n");
  const entries = lines.map((line) => line.trim().split(/\s+/).map(Number));
  const result = [pid];
  for (let i = 0; i < result.length; i++) {
    for (const [child, parent] of entries) {
      if (
        parent === result[i] &&
        child !== undefined &&
        !result.includes(child)
      ) {
        result.push(child);
      }
    }
  }
  return result;
}
export async function killTree(pid: number): Promise<void> {
  const pids = await processTree(pid);
  for (const target of pids) {
    try {
      process.kill(target, "SIGSTOP");
    } catch {}
  }
  const frozen = await processTree(pid);
  for (const target of frozen.reverse()) {
    try {
      process.kill(target, "SIGKILL");
    } catch {}
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
  await until(async () => {
    const table = await run(["ps", "-axo", "pid=,stat="]);
    return frozen.every(
      (target) =>
        !table.split("\n").some((line) => {
          const [id, state] = line.trim().split(/\s+/);
          return Number(id) === target && !state?.startsWith("Z");
        }),
    );
  }, "provider descendants terminated");
}
const quote = (s: string) => `'${s.replaceAll("'", String.raw`'\''`)}'`;
export async function prepareProvider(
  root: string,
  axon: string,
  glia: string,
): Promise<string> {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(root, "provider.json"), JSON.stringify({ axon, glia }));
  await writeFile(
    join(bin, "railway"),
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(import.meta.dir, "local-railway.ts"))} ${quote(root)} "$@"\n`,
    { mode: 0o700 },
  );
  return bin;
}
export async function sandboxes(root: string): Promise<Array<string>> {
  return (await readdir(root))
    .filter((name) => name.startsWith("local-"))
    .map((name) => join(root, name));
}
export async function cleanupProvider(root: string): Promise<void> {
  for (const dir of await sandboxes(root)) {
    const pid = Number(
      await readFile(join(dir, "broker.pid"), "utf8").catch(() => "0"),
    );
    if (pid > 0) {
      await killTree(pid);
    }
  }
}
export async function makeBundle(
  dir: string,
): Promise<{ base: string; bundle: string }> {
  await mkdir(dir, { recursive: true });
  const git = (...args: Array<string>) => run(["git", "-C", dir, ...args]);
  await git("init");
  await git("config", "user.name", "Station Gate");
  await git("config", "user.email", "gate@example.test");
  await writeFile(join(dir, "a.txt"), "original\n");
  await git("add", ".");
  await git("commit", "-m", "base");
  const base = await git("rev-parse", "HEAD");
  const file = join(dir, "input.bundle");
  await git("bundle", "create", file, "--all");
  return {
    base,
    bundle: Buffer.from(await Bun.file(file).arrayBuffer()).toString("base64"),
  };
}
