import net from "node:net";
import { mkdtemp, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import type { Workspaces } from "../workspaces/workspace";
import type { DesktopStream } from "../workspaces/workspace";
import { buildGuestConfig } from "./guest-bridge";

function send(socket: net.Socket, bytes: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(bytes, (error) => (error ? reject(error) : resolve()));
  });
}

export async function machineGuestRelay(
  open: (signal: AbortSignal) => Promise<DesktopStream>,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "station-guest-"));
  await chmod(directory, 0o700);
  const socketPath = path.join(directory, "rpc.sock");
  let claimed = false;
  let closed = false;
  let connection: net.Socket | undefined;
  let stream: DesktopStream | undefined;
  let pumping: Promise<void> | undefined;
  const abort = new AbortController();
  const cancelled = new Promise<undefined>((resolve) => {
    abort.signal.addEventListener("abort", () => resolve(undefined), {
      once: true,
    });
  });
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    if (claimed || closed) {
      socket.destroy();
      return;
    }
    claimed = true;
    connection = socket;
    socket.on("error", () => {});
    socket.on("close", () => abort.abort());
    pumping = (async () => {
      try {
        const guest = await open(abort.signal);
        stream = guest;
        if (closed || socket.destroyed) {
          return;
        }
        const input = (async () => {
          for await (const bytes of socket.iterator({
            destroyOnReturn: false,
          })) {
            if (!Buffer.isBuffer(bytes)) {
              throw new Error("Invalid guest transport bytes");
            }
            await guest.write(bytes);
          }
          await guest.close();
        })();
        const output = (async () => {
          const iterator = guest.output[Symbol.asyncIterator]();
          try {
            for (;;) {
              const next = await Promise.race([iterator.next(), cancelled]);
              if (!next || next.done) {
                break;
              }
              await send(socket, next.value);
            }
            socket.end();
          } finally {
            void iterator.return?.().catch(() => {});
          }
        })();
        try {
          await Promise.all([input, output]);
        } finally {
          socket.destroy();
        }
      } catch {
        socket.destroy(
          new Error("Guest disconnected; operation outcome is unknown"),
        );
      } finally {
        await stream?.close();
      }
    })();
    void pumping.catch(() => socket.destroy());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    config: buildGuestConfig({
      bridgeCommand: [
        process.execPath,
        fileURLToPath(new URL("./machine-guest-client.ts", import.meta.url)),
        socketPath,
      ],
    }),
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      abort.abort();
      connection?.destroy();
      await stream?.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await pumping;
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export function workspaceGuest(
  workspaces: Pick<Workspaces, "openStream">,
  axonGuestBin = "axon",
) {
  return (workspaceId: string) =>
    machineGuestRelay((signal) =>
      Effect.runPromise(
        workspaces.openStream(workspaceId, axonGuestBin, ["guest"]),
        { signal },
      ),
    );
}
