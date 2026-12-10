import http from "node:http";
import https from "node:https";
import type net from "node:net";
import type { WorkspaceInterceptor } from "./workspace-proxy";

export type EgressRelayOptions = {
  origin: string;
  bearer: string;
  timeoutMs?: number;
};

export function egressRelay(
  options: EgressRelayOptions,
  workspaceId: string,
): WorkspaceInterceptor {
  const origin = new URL(options.origin);
  if (
    origin.protocol !== "https:" &&
    !(
      origin.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)
    )
  ) {
    throw new Error("Egress relay requires HTTPS or loopback HTTP");
  }
  if (
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new Error("Egress relay must be a configured origin");
  }
  return {
    wants: () => false,
    handle: async () => {
      throw new Error("Egress relay does not intercept TLS");
    },
    relay: (client: net.Socket) =>
      new Promise<void>((resolve, reject) => {
        client.pause();
        const target = new URL(
          `/station/workspaces/${encodeURIComponent(workspaceId)}/egress`,
          origin,
        );
        const request = (target.protocol === "https:" ? https : http).request(
          target,
          {
            headers: {
              authorization: `Bearer ${options.bearer}`,
              connection: "Upgrade",
              upgrade: "station-egress",
            },
          },
        );
        let upstream: net.Socket | undefined;
        const fail = (error: Error) => {
          request.destroy();
          upstream?.destroy();
          client.destroy();
          reject(error);
        };
        const timer = setTimeout(
          () => fail(new Error("Egress upgrade timed out")),
          options.timeoutMs ?? 5000,
        );
        client.once("close", () => {
          clearTimeout(timer);
          request.destroy();
          upstream?.destroy();
          resolve();
        });
        request.once("error", (error) => {
          clearTimeout(timer);
          fail(error);
        });
        request.once("response", (response) => {
          response.resume();
          clearTimeout(timer);
          fail(new Error(`Egress upgrade refused: ${response.statusCode}`));
        });
        request.once("upgrade", (response, socket, head) => {
          clearTimeout(timer);
          if (
            response.statusCode !== 101 ||
            response.headers.upgrade?.toLowerCase() !== "station-egress"
          ) {
            socket.destroy();
            fail(new Error("Invalid egress upgrade"));
            return;
          }
          upstream = socket;
          socket.once("error", fail);
          socket.once("close", () => client.destroy());
          if (client.destroyed) {
            socket.destroy();
            return;
          }
          if (head.length) {
            client.write(head);
          }
          client.pipe(socket).pipe(client);
          client.resume();
        });
        request.end();
      }),
  };
}
