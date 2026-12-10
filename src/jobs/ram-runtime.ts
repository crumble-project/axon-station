import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  statfs,
} from "node:fs/promises";
import path from "node:path";

const RAMFS = 0x85_84_58_f6;
const TMPFS = 0x01_02_19_94;
const decode = (value: string) =>
  value.replaceAll(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );

export function verifyMount(
  mountinfo: string,
  directory: string,
  type: number,
): void {
  const mounts = mountinfo
    .trim()
    .split("\n")
    .map((line) => {
      const [left, right] = line.split(" - ");
      const fields = left?.split(" ") ?? [];
      const fs = right?.split(" ") ?? [];
      return {
        point: decode(fields[4] ?? ""),
        kind: fs[0],
        options: `${fields[5]},${fs[2]}`.split(","),
      };
    })
    .filter(
      (mount) =>
        mount.point &&
        (directory === mount.point ||
          directory.startsWith(mount.point === "/" ? "/" : `${mount.point}/`)),
    )
    .sort((a, b) => b.point.length - a.point.length);
  const mount = mounts[0];
  if (
    !mount ||
    !(
      (mount.kind === "ramfs" && type === RAMFS) ||
      (mount.kind === "tmpfs" &&
        type === TMPFS &&
        mount.options.includes("noswap"))
    )
  ) {
    throw new Error(
      "Desktop requires RAM-only storage: verified ramfs or tmpfs mounted noswap; no disk fallback",
    );
  }
}

export async function verifyRamDirectory(directory: string): Promise<void> {
  if (process.platform !== "linux" || !path.isAbsolute(directory)) {
    throw new Error("Desktop requires an explicit Linux RAM-only directory");
  }
  if ((await realpath(directory)) !== path.resolve(directory)) {
    throw new Error("Desktop RAM directory must not contain symlinks");
  }
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o777) !== 0o700
  ) {
    throw new Error(
      "Desktop RAM directory must be owned by Station with mode 0700",
    );
  }
  verifyMount(
    await readFile("/proc/self/mountinfo", "utf8"),
    directory,
    (await statfs(directory)).type,
  );
  if ((await readFile("/proc/swaps", "utf8")).trim().split("\n").length !== 1) {
    const cgroup = (await readFile("/proc/self/cgroup", "utf8")).trim();
    if (
      cgroup !== "0::/" ||
      (await statfs("/sys/fs/cgroup")).type !== 0x63_67_72_70 ||
      (await readFile("/sys/fs/cgroup/memory.swap.max", "utf8")).trim() !== "0"
    ) {
      throw new Error(
        "Desktop requires swap disabled globally or in Station's namespace-root cgroup v2 (memory.swap.max=0)",
      );
    }
  }
  if (
    (await readFile("/proc/sys/kernel/core_pattern", "utf8"))
      .trim()
      .startsWith("|") ||
    !/^Max core file size\s+0\s+0\s/m.test(
      await readFile("/proc/self/limits", "utf8"),
    )
  ) {
    throw new Error(
      "Desktop requires core dumps disabled (ulimit -c 0) and no piped core collector",
    );
  }
}

export async function cleanRamAssignments(root: string): Promise<void> {
  await verifyRamDirectory(root);
  for (const entry of await readdir(root)) {
    if (entry.startsWith("assignment-")) {
      await rm(path.join(root, entry), { recursive: true, force: true });
    }
  }
}

export async function createRamAssignment(root: string) {
  await verifyRamDirectory(root);
  const directory = await mkdtemp(path.join(root, "assignment-"));
  try {
    await verifyRamDirectory(directory);
    const cwd = path.join(directory, "host-empty");
    await mkdir(cwd, { mode: 0o700 });
    return {
      directory,
      cwd,
      close: () => rm(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
