import { expect, test } from "bun:test";
import {
  verifyMount,
  verifyRamDirectory,
  createRamAssignment,
  cleanRamAssignments,
} from "./ram-runtime";
import {
  mkdtemp,
  mkdir,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

const mount = (kind: string, options = "rw") =>
  `1 0 0:1 / / rw - ext4 /dev/root rw\n2 1 0:2 / /private rw - ${kind} ram ${options}`;
test("RAM mount verification rejects ordinary tmpfs even though it is memory-backed", () => {
  expect(() => verifyMount(mount("tmpfs"), "/private/job", 0x01021994)).toThrow(
    "noswap",
  );
});
test("RAM mount verification accepts only matching statfs and unswappable mount flags", () => {
  verifyMount(mount("tmpfs", "rw,noswap"), "/private/job", 0x01021994);
  verifyMount(mount("ramfs"), "/private/job", 0x858458f6);
  expect(() => verifyMount(mount("ramfs"), "/private/job", 0xef53)).toThrow(
    "RAM-only",
  );
  expect(() =>
    verifyMount(mount("tmpfs", "rw,noswap"), "/private-other/job", 0x01021994),
  ).toThrow("RAM-only");
});
test("RAM mount verification rejects a disk submount inside an otherwise safe mount", () => {
  expect(() =>
    verifyMount(
      `${mount("ramfs")}\n3 2 0:3 / /private/job rw - ext4 /dev/disk rw`,
      "/private/job/store",
      0x858458f6,
    ),
  ).toThrow("RAM-only");
});

const linuxTest =
  process.platform === "linux" && process.env["STATION_TEST_DESKTOP_RAM_DIR"]
    ? test
    : test.skip;
linuxTest(
  "verified assignment storage is isolated and startup removes stale scratch only",
  async () => {
    const root = process.env["STATION_TEST_DESKTOP_RAM_DIR"]!;
    const dedicated = await mkdtemp(path.join(root, "runtime-test-"));
    try {
      const one = await createRamAssignment(dedicated);
      const two = await createRamAssignment(dedicated);
      expect(one.directory).not.toBe(two.directory);
      await writeFile(path.join(one.directory, "raw"), "not persistent");
      await mkdir(path.join(dedicated, "unrelated"));
      await cleanRamAssignments(dedicated);
      expect(await readdir(dedicated)).toEqual(["unrelated"]);
      await one.close();
      await two.close();
    } finally {
      await rm(dedicated, { recursive: true, force: true });
    }
  },
);
linuxTest(
  "RAM runtime refuses symlink aliases before opening session storage",
  async () => {
    const root = process.env["STATION_TEST_DESKTOP_RAM_DIR"]!;
    const directory = await mkdtemp(path.join(root, "alias-test-"));
    try {
      await symlink(directory, path.join(directory, "alias"));
      await expect(
        verifyRamDirectory(path.join(directory, "alias")),
      ).rejects.toThrow("symlinks");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
