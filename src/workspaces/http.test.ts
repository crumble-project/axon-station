import { expect, test } from "bun:test";
import { Effect } from "effect";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMachineWorkspaceService } from "./service";
import { WorkspaceBootFailed } from "./workspace-errors";
import { workspaceHttp } from "./http";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

function guestHttp(env: Partial<ExecutionEnv>) {
  let held = false;
  let persisted = false;
  const handlers = workspaceHttp({
    env: () => env as ExecutionEnv,
    keepAwake: () => {
      held = true;
      return () => {
        held = false;
      };
    },
    sync: () =>
      Effect.sync(() => {
        persisted = true;
      }),
  });
  return { ...handlers, held: () => held, persisted: () => persisted };
}

function unavailable() {
  return createMachineWorkspaceService(
    {
      kind: "unavailable",
      boot: () =>
        Effect.fail(
          new WorkspaceBootFailed({
            message: "Guest unavailable",
            cause: "offline",
          }),
        ),
      remove: () => Effect.void,
    },
    "test",
  );
}

const request = (value: unknown) =>
  new Request("http://station/test", {
    method: "POST",
    body: JSON.stringify(value),
  });

test("exec forwards cwd and env to the guest with bounded output and an exit status", async () => {
  const service = guestHttp({
    exec: async (command, options, context) => {
      expect(command).toBe("guest-command");
      expect(options?.cwd).toBe("/workspace/repo");
      expect(options?.env).toEqual({ EXAMPLE: "overlay" });
      options?.onOutput?.("x".repeat(2 * 1024 * 1024), context, {
        stream: "stdout",
      });
      return { ok: true, value: { exitCode: 17 } };
    },
  });
  const response = await service.exec(
    "workspace",
    request({
      command: "guest-command",
      cwd: "/workspace/repo",
      env: { EXAMPLE: "overlay" },
    }),
  );
  const frames = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(frames[0].text.length).toBe(1024 * 1024);
  expect(frames.at(-1)).toEqual({
    type: "exit",
    exitCode: 17,
    truncated: true,
  });
  expect(service.held()).toBe(false);
  expect(service.persisted()).toBe(true);
});

test("disconnect cancels only the in-flight guest command", async () => {
  let stopped!: () => void;
  const cancelled = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  const service = guestHttp({
    exec: async (_command, _options, context) => {
      await new Promise<void>((resolve) =>
        context.abortSignal!.addEventListener(
          "abort",
          () => {
            stopped();
            resolve();
          },
          { once: true },
        ),
      );
      return { ok: true, value: { exitCode: 143 } };
    },
  });
  const response = await service.exec(
    "workspace",
    request({ command: "guest-command" }),
  );
  await response.body!.cancel();
  await cancelled;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(service.held()).toBe(false);
  expect(service.persisted()).toBe(true);
});

test("binary file reads preserve the guest's exact ranged bytes", async () => {
  const bytes = Uint8Array.from([0, 255, 128, 10, 20]);
  let closed = false;
  const service = guestHttp({
    openBinaryReader: async (file) => {
      expect(file).toBe("/workspace/binary");
      return {
        ok: true,
        value: {
          info: async () => {
            throw new Error("Unused");
          },
          scanLines: async () => {
            throw new Error("Unused");
          },
          read: async (offset, length) => ({
            ok: true,
            value: bytes.subarray(offset, offset + length),
          }),
          close: async () => {
            closed = true;
          },
        },
      };
    },
  });
  const response = await service.files(
    "workspace",
    request({
      op: "readBinary",
      path: "/workspace/binary",
      offset: 1,
      length: 3,
    }),
  );
  expect(await response.json()).toEqual({
    value: { base64: Buffer.from([255, 128, 10]).toString("base64") },
  });
  expect(closed).toBe(true);
  expect(service.held()).toBe(false);
});

test("binary writes decode base64 before entering the guest", async () => {
  let written: Uint8Array | string | undefined;
  const service = guestHttp({
    writeFile: async (_path, content) => {
      written = content;
      return { ok: true, value: undefined };
    },
  });
  const response = await service.files(
    "workspace",
    request({
      op: "write",
      path: "/workspace/binary",
      content: "/wCA",
      encoding: "base64",
    }),
  );
  expect(response.status).toBe(200);
  expect(written).toEqual(Buffer.from([255, 0, 128]));
  expect(service.persisted()).toBe(true);
});

test("invalid exec input is refused without starting a workspace", async () => {
  const service = unavailable();
  const response = await service.exec("workspace", request({ command: 4 }));
  expect(response.status).toBe(400);
  expect(service.workspaces.running("workspace")).toBe(false);
  await Effect.runPromise(service.workspaces.close());
});

test("an unavailable guest fails execution instead of falling back to the host shell", async () => {
  const service = unavailable();
  const marker = path.join(tmpdir(), `station-no-host-${randomUUID()}`);
  const response = await service.exec(
    "workspace",
    request({ command: `touch ${marker}` }),
  );
  const frames = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(frames.at(-1)).toMatchObject({ type: "error" });
  expect(existsSync(marker)).toBe(false);
  expect(service.workspaces.running("workspace")).toBe(false);
  await Effect.runPromise(service.workspaces.close());
});

test("file reads fail visibly when the guest is unavailable", async () => {
  const service = unavailable();
  const response = await service.files(
    "workspace",
    request({ op: "readBinary", path: "/etc/passwd", offset: 2, length: 10 }),
  );
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({
    error: "Guest file operation failed",
  });
  await Effect.runPromise(service.workspaces.close());
});

test("invalid file ranges are refused before machine use", async () => {
  const service = unavailable();
  const response = await service.files(
    "workspace",
    request({ op: "readBinary", path: "/x", length: -1 }),
  );
  expect(response.status).toBe(400);
  expect(service.workspaces.running("workspace")).toBe(false);
  await Effect.runPromise(service.workspaces.close());
});
