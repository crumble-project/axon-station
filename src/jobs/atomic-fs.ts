import { closeSync, fsyncSync, openSync } from "node:fs";

export function syncPath(path: string, isDirectory = false): void {
  const descriptor = openSync(path, "r");

  try {
    try {
      fsyncSync(descriptor);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? error.code
          : undefined;

      if (
        !isDirectory ||
        typeof code !== "string" ||
        !["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EBADF"].includes(code)
      ) {
        throw error;
      }
    }
  } finally {
    closeSync(descriptor);
  }
}
