import { expect, test } from "bun:test";
import net from "node:net";
import { stat } from "node:fs/promises";
import path from "node:path";
import { machineGuestRelay, workspaceGuest } from "./machine-guest";
import { Effect } from "effect";

function queue() {
  const chunks: Uint8Array[] = [];
  let done = false;
  let notify = () => {};
  return {
    write: async (bytes: Uint8Array) => {
      chunks.push(bytes.slice());
      notify();
    },
    close: async () => {
      done = true;
      notify();
    },
    output: {
      async *[Symbol.asyncIterator]() {
        while (!done || chunks.length) {
          const bytes = chunks.shift();
          if (bytes) yield bytes;
          else
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
        }
      },
    },
  };
}

test("the executable relay carries guest bytes unchanged without a host shell", async () => {
  const relay = await machineGuestRelay(async () => queue());
  const child = Bun.spawn([...relay.config.command], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const bytes = Uint8Array.from(
      { length: 256 * 1024 },
      (_, index) => index % 256,
    );
    const output = new Response(child.stdout).arrayBuffer();
    child.stdin.write(bytes);
    await child.stdin.end();
    const received = new Uint8Array(await output);
    expect(received.length).toBe(bytes.length);
    expect(Buffer.compare(received, bytes)).toBe(0);
    expect(await child.exited).toBe(0);
    expect(relay.config.command[0]).toBe(process.execPath);
  } finally {
    child.kill();
    await relay.close();
  }
});

test("the relay uses private single-use local sockets", async () => {
  let opened!: () => void;
  const ready = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const relay = await machineGuestRelay(async () => {
    opened();
    return queue();
  });
  const socketPath = relay.config.command.at(-1)!;
  const first = net.createConnection(socketPath);
  try {
    expect((await stat(path.dirname(socketPath))).mode & 0o777).toBe(0o700);
    await ready;
    const second = net.createConnection(socketPath);
    const rejected = new Promise<void>((resolve) => {
      second.on("error", () => {});
      second.on("close", () => resolve());
    });
    await rejected;
    expect(second.destroyed).toBe(true);
  } finally {
    first.destroy();
    await relay.close();
  }
});

test("closing a disconnected relay releases its workspace hold even if stdout never ends", async () => {
  let held = false;
  const relay = await machineGuestRelay(async () => {
    held = true;
    return {
      write: async () => {},
      close: async () => {
        held = false;
      },
      output: {
        async *[Symbol.asyncIterator]() {
          await new Promise(() => {});
          yield new Uint8Array();
        },
      },
    };
  });
  const socket = net.createConnection(relay.config.command.at(-1)!);
  try {
    for (let i = 0; !held && i < 100; i++) await Bun.sleep(1);
    expect(held).toBe(true);
    await relay.close();
    expect(held).toBe(false);
  } finally {
    socket.destroy();
    await relay.close();
  }
});

test("the workspace adapter launches only axon guest inside the selected machine", async () => {
  let target:
    | { workspace: string; command: string; args: ReadonlyArray<string> }
    | undefined;
  const relay = await workspaceGuest(
    {
      openStream(workspace, command, args) {
        return Effect.sync(() => {
          target = { workspace, command, args };
          return queue();
        });
      },
    },
    "/guest/bin/axon",
  )("workspace-a");
  const child = Bun.spawn([...relay.config.command], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    await child.stdin.end();
    await new Response(child.stdout).arrayBuffer();
    await child.exited;
    expect(target).toEqual({
      workspace: "workspace-a",
      command: "/guest/bin/axon",
      args: ["guest"],
    });
  } finally {
    child.kill();
    await relay.close();
  }
});
