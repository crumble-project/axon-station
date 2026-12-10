import {
  readdir,
  readFile,
  writeFile,
  rename,
  rm,
  lstat,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { JsonValue } from "./types";

async function clean(
  value: JsonValue,
  redact: (text: string) => Promise<string>,
): Promise<JsonValue> {
  if (typeof value === "string") {
    return redact(value);
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => clean(item, redact)));
  }
  if (value !== null && typeof value === "object") {
    if (value["type"] === "image") {
      return { type: "text", text: "[image omitted from persisted history]" };
    }
    return Object.fromEntries(
      await Promise.all(
        Object.entries(value).map(
          async ([key, item]) =>
            [await redact(key), await clean(item, redact)] as const,
        ),
      ),
    );
  }
  return value;
}

export async function sanitizeNativeStorage(
  storageDir: string,
  redact: (text: string) => Promise<string>,
): Promise<void> {
  const sessions = path.join(storageDir, "sessions");
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error("Native session storage contains a symlink");
      }
      if (entry.name.endsWith(".blobs")) {
        await rm(target, { recursive: true, force: true });
      } else if (entry.isDirectory()) {
        await visit(target);
      } else if (entry.name.endsWith(".jsonl")) {
        const lines = (await readFile(target, "utf8"))
          .split("\n")
          .filter(Boolean);
        const safe = await Promise.all(
          lines.map(async (line) =>
            JSON.stringify(
              await clean(z.json().parse(JSON.parse(line)), redact),
            ),
          ),
        );
        const temporary = `${target}.${randomUUID()}.sanitized`;
        await writeFile(temporary, safe.join("\n") + "\n", {
          mode: 0o600,
          flag: "wx",
        });
        await rename(temporary, target);
      }
    }
  };
  try {
    if (!(await lstat(sessions)).isDirectory()) {
      throw new Error("Invalid native session directory");
    }
    await visit(sessions);
  } catch (error) {
    await rm(sessions, { recursive: true, force: true });
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return;
    }
    throw new Error(
      "Native session sanitization failed; native history discarded",
      { cause: error },
    );
  }
}
