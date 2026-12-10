import fs from "node:fs/promises";
import path from "node:path";

export async function syncDirectory(dirPath: string): Promise<void> {
  const dir = await fs.open(dirPath, "r");

  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export async function prepareConversationStorage(
  storageDir: string,
): Promise<void> {
  if (!storageDir || !path.isAbsolute(storageDir)) {
    throw new Error("storageDir must be an absolute path");
  }

  const resolved = path.resolve(storageDir);
  await fs.mkdir(resolved, { recursive: true, mode: 0o700 });

  const info = await fs.lstat(resolved);
  if (!info.isDirectory()) {
    throw new Error(`storageDir is not a directory: ${resolved}`);
  }

  await fs.chmod(resolved, 0o700);
  await syncDirectory(resolved);
  await syncDirectory(path.dirname(resolved));
}
