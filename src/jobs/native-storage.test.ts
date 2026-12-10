import { expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { sanitizeNativeStorage } from "./native-storage";

async function fixture() {
  const root = await mkdtemp(path.join(import.meta.dir, ".native-test-"));
  const directory = path.join(root, "sessions", "workspace");
  await mkdir(directory, { recursive: true });
  const log = path.join(directory, "session.jsonl");
  return {
    root,
    directory,
    log,
    async [Symbol.asyncDispose]() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("native history redacts nested text and removes screenshot blobs", async () => {
  await using f = await fixture();
  const blob = path.join(f.directory, "session.blobs");
  await mkdir(blob);
  await writeFile(path.join(blob, "image"), "sensitive pixels");
  await writeFile(
    f.log,
    JSON.stringify({
      kind: "message",
      message: {
        blocks: [
          { type: "text", text: "private-value" },
          { type: "image", blob: "image", mime: "image/png" },
        ],
      },
    }) + "\n",
  );
  await sanitizeNativeStorage(f.root, async (text) =>
    text.replaceAll("private-value", "[redacted]"),
  );
  const saved = await readFile(f.log, "utf8");
  expect(saved).not.toContain("private-value");
  expect(JSON.parse(saved)).toEqual({
    kind: "message",
    message: {
      blocks: [
        { type: "text", text: "[redacted]" },
        { type: "text", text: "[image omitted from persisted history]" },
      ],
    },
  });
  expect(await readdir(f.directory)).toEqual(["session.jsonl"]);
});

test("failed native redaction discards raw history", async () => {
  await using f = await fixture();
  await writeFile(f.log, JSON.stringify({ secret: "private-value" }) + "\n");
  await expect(
    sanitizeNativeStorage(f.root, async () => {
      throw new Error("unavailable");
    }),
  ).rejects.toThrow("discarded");
  expect(await readdir(f.root)).toEqual([]);
});

test("native sanitation refuses symlinks without modifying their target", async () => {
  await using f = await fixture();
  const target = path.join(f.root, "untouched.jsonl");
  await writeFile(target, "private-value");
  await symlink(target, f.log);
  await expect(
    sanitizeNativeStorage(f.root, async () => "changed"),
  ).rejects.toThrow("discarded");
  expect(await readFile(target, "utf8")).toBe("private-value");
});
