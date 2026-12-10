#!/usr/bin/env bun
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { killTree, until } from "./support.ts";

const [rootArg, ...args] = process.argv.slice(2);
if (!rootArg) {
  throw new Error("Missing fixture root");
}
const root = resolve(rootArg);
const config = z
  .object({ axon: z.string(), glia: z.string() })
  .parse(JSON.parse(await readFile(join(root, "provider.json"), "utf8")));
const idIndex = args.indexOf("--id");
const id = idIndex >= 0 ? args[idIndex + 1] : args[2];
const sandbox = (value: string | undefined) => {
  if (!value || !/^local-[a-f0-9-]+$/.test(value)) {
    throw new Error("Invalid local sandbox ID");
  }
  return join(root, value);
};
const output = (value: unknown) =>
  process.stdout.write(`${JSON.stringify(value)}\n`);
if (args[0] === "sandbox" && args[1] === "create") {
  const name = `local-${crypto.randomUUID().slice(0, 8)}`;
  await mkdir(join(root, name, "station"), { recursive: true });
  output({ id: name });
} else if (args[0] === "sandbox" && args[1] === "exec") {
  const dir = sandbox(id);
  const separator = args.indexOf("--");
  const source = args[separator + 1];
  if (separator < 0 || !source) {
    throw new Error("Missing guest program");
  }
  const script = source
    .replaceAll("/usr/local/bin/glia", config.glia)
    .replaceAll("/usr/local/bin/axon", config.axon)
    .replaceAll("/station", join(dir, "station"));
  await writeFile(join(dir, `exec-${crypto.randomUUID()}.sh`), script);
  if (args.includes("--detach")) {
    const child = Bun.spawn(
      [
        "/usr/bin/python3",
        "-c",
        "import os,sys; os.setsid(); os.execv('/bin/sh',['sh','-c',sys.argv[1]])",
        script,
      ],
      {
        cwd: dir,
        stdin: "ignore",
        stdout: "ignore",
        stderr: Bun.file(join(dir, "launch.stderr")),
        env: { PATH: "/usr/bin:/bin", HOME: dir },
      },
    );
    await writeFile(join(dir, "broker.pid"), String(child.pid));
    child.unref();
    await until(
      async () => {
        if (child.exitCode !== null) {
          throw new Error(
            `Guest broker exited; inspect ${dir}/station/broker.log`,
          );
        }
        try {
          await access(join(dir, "station/control.sock"));
          return true;
        } catch {
          return false;
        }
      },
      "broker socket",
      10_000,
    );
    output({ detached: true });
  } else {
    const child = Bun.spawn(["/bin/sh", "-c", script], {
      cwd: dir,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    process.exit(await child.exited);
  }
} else if (args[0] === "sandbox" && args[1] === "destroy") {
  const dir = sandbox(id);
  const pid = Number(await readFile(join(dir, "broker.pid"), "utf8"));
  await killTree(pid);
  await writeFile(join(dir, "destroyed"), "confirmed\n");
  output({ destroyed: true });
} else if (args[0] === "sandbox" && args[1] === "list") {
  if (!args.includes("--all") || !args.includes("--json")) {
    throw new Error("Fixture requires list --all --json");
  }
  const entries = [];
  for (const name of await readdir(root)) {
    if (!/^local-[a-f0-9-]+$/.test(name)) {
      continue;
    }
    entries.push({
      id: name,
      status: (await Bun.file(join(sandbox(name), "destroyed")).exists())
        ? "DESTROYED"
        : "RUNNING",
    });
  }
  output(entries.slice(0, 100));
} else {
  throw new Error(`Unsupported provider operation: ${args.join(" ")}`);
}
