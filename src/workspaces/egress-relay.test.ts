import { expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { egressRelay } from "./egress-relay";
import { startWorkspaceProxy } from "./workspace-proxy";

test("configured egress binds the authenticated upgrade to the workspace and relays guest bytes", async () => {
  const server = http.createServer();
  let received: { url?: string; bearer?: string; data?: string } = {};
  server.on("upgrade", (request, socket) => {
    received = {
      ...(request.url !== undefined && { url: request.url }),
      ...(request.headers.authorization !== undefined && {
        bearer: request.headers.authorization,
      }),
    };
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: station-egress\r\n\r\n",
    );
    socket.once("data", (data) => {
      received.data = data.toString();
      socket.end("relay-result");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const proxy = await startWorkspaceProxy({
    intercept: egressRelay({ origin, bearer: "private-token" }, "workspace-1"),
    lookup: async () => {
      throw new Error("Must not resolve guest hosts locally");
    },
  });
  const [host, port] = proxy.address.split(":");
  const client = net.connect(Number(port), host);
  try {
    client.write("CONNECT example.invalid:443 HTTP/1.1\r\n\r\n");
    let output = "";
    for await (const chunk of client) output += chunk.toString();
    expect(output).toBe("relay-result");
    expect(received).toEqual({
      url: "/station/workspaces/workspace-1/egress",
      bearer: "Bearer private-token",
      data: "CONNECT example.invalid:443 HTTP/1.1\r\n\r\n",
    });
  } finally {
    client.destroy();
    await proxy.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a refused configured relay closes the guest connection without direct egress", async () => {
  const server = http.createServer((_request, response) =>
    response.writeHead(403).end(),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const proxy = await startWorkspaceProxy({
    intercept: egressRelay({ origin, bearer: "revoked" }, "workspace"),
    lookup: async () => {
      throw new Error("No fallback");
    },
  });
  const [host, port] = proxy.address.split(":");
  const client = net.connect(Number(port), host);
  try {
    client.write("CONNECT example.invalid:443 HTTP/1.1\r\n\r\n");
    let output = "";
    for await (const chunk of client) output += chunk.toString();
    expect(output).toBe("");
  } finally {
    client.destroy();
    await proxy.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("non-loopback plaintext egress origins are rejected", () => {
  expect(() =>
    egressRelay({ origin: "http://example.com", bearer: "token" }, "workspace"),
  ).toThrow("HTTPS");
});
