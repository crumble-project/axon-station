import { expect, test } from "bun:test";
import { SessionModelRelay } from "./relay";
import { startScriptedSomaServer } from "../jobs/testing/scripted-soma";

const route = {
  bearer: "test-upstream-secret",
  models: ["local/m"],
  model: "local/m",
  thinking: "off",
  paths: ["/v1/stream"],
};

test("relays Soma v2 requests with the approved qualified model and protocol header", async () => {
  using soma = startScriptedSomaServer({
    token: route.bearer,
    replies: [{ blocks: [{ type: "text", text: "model-proof" }] }],
  });
  const relay = new SessionModelRelay("http://station.internal", async () => ({
    ...route,
    endpoint: soma.url,
  }));
  try {
    const grant = await relay.route("r", "w");
    const response = await relay.handle(
      "w",
      "/v1/stream",
      new Request("http://station/model/v1/stream", {
        method: "POST",
        headers: { authorization: `Bearer ${grant.token}` },
        body: JSON.stringify({
          upstream: "local",
          request: { model: "m", messages: [] },
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("soma-protocol")).toBe("2");
    expect(await response.text()).toContain("model-proof");
    expect(soma.seenAuthHeaders).toEqual([`Bearer ${route.bearer}`]);
  } finally {
    relay.dispose();
  }
});

test("rejects Soma v2 requests that put an approved name outside the actual requested model", async () => {
  using soma = startScriptedSomaServer({
    token: route.bearer,
    replies: [{ blocks: [{ type: "text", text: "forbidden" }] }],
  });
  const relay = new SessionModelRelay("http://station.internal", async () => ({
    ...route,
    endpoint: soma.url,
  }));
  try {
    const grant = await relay.route("r", "w");
    const response = await relay.handle(
      "w",
      "/v1/stream",
      new Request("http://station/model/v1/stream", {
        method: "POST",
        headers: { authorization: `Bearer ${grant.token}` },
        body: JSON.stringify({
          model: "local/m",
          upstream: "local",
          request: { model: "forbidden", messages: [] },
        }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid model request" });
  } finally {
    relay.dispose();
  }
});

test("model discovery exposes only approved upstreams and models", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${route.bearer}`)
        return new Response(null, { status: 401 });
      return Response.json(
        {
          holdsConversation: false,
          models: [{ id: "m", thinking: ["off"] }, { id: "private" }],
        },
        { headers: { "soma-protocol": "2" } },
      );
    },
  });
  const relay = new SessionModelRelay("http://station.internal", async () => ({
    ...route,
    endpoint: upstream.url.origin,
  }));
  try {
    const grant = await relay.route("r", "w");
    const get = (path: string) =>
      relay.handle(
        "w",
        path.split("?")[0] ?? "",
        new Request(`http://station/model${path}`, {
          headers: { authorization: `Bearer ${grant.token}` },
        }),
      );
    expect(await (await get("/v1/upstreams")).json()).toEqual({
      upstreams: ["local"],
    });
    const info = await get("/v1/info?upstream=local");
    expect(info.headers.get("soma-protocol")).toBe("2");
    expect(await info.json()).toEqual({
      holdsConversation: false,
      models: [{ id: "m", thinking: ["off"] }],
    });
    expect((await get("/v1/info?upstream=private")).status).toBe(400);
    expect((await get("/v1/info?upstream=local&extra=unapproved")).status).toBe(
      400,
    );
    expect((await get("/v1/secret")).status).toBe(404);
  } finally {
    relay.dispose();
    await upstream.stop(true);
  }
});
