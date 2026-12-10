import { randomBytes, timingSafeEqual } from "node:crypto";
import { Schema } from "effect";
import type { ModelRoute } from "./index";
import { boundedBody, boundedResponse } from "./transport";
import { ObjectFrame } from "./protocol";

export interface SessionModelUpstream {
  endpoint: string;
  bearer: string;
  models: Array<string>;
  model: string;
  thinking: string;
  paths: Array<string>;
}
type Grant = {
  token: string;
  upstream: SessionModelUpstream;
  abort: AbortController;
};
const ModelInput = Schema.Struct({ model: Schema.String });
const StreamInput = Schema.Struct({
  upstream: Schema.String,
  request: ModelInput,
});
const ModelInfo = Schema.StructWithRest(
  Schema.Struct({
    models: Schema.Array(
      Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [
        ObjectFrame,
      ]),
    ),
  }),
  [ObjectFrame],
);

export class SessionModelRelay {
  private grants = new Map<string, Grant>();
  constructor(
    private readonly origin: string,
    private readonly resolve: (route: string) => Promise<SessionModelUpstream>,
    private readonly fetcher: (
      url: string,
      init: RequestInit,
    ) => Promise<Response> = fetch,
  ) {
    const url = new URL(origin);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      throw new Error("Expected a guest-reachable relay origin");
    }
  }
  async route(id: string, workspace: string): Promise<ModelRoute> {
    const configured = await this.resolve(id);
    const upstream = {
      ...configured,
      models: [...configured.models],
      paths: [...configured.paths],
    };
    const url = new URL(upstream.endpoint);
    if (
      (url.protocol !== "https:" &&
        !(
          url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
        )) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !upstream.bearer ||
      !upstream.models.includes(upstream.model) ||
      !upstream.paths.length ||
      upstream.paths.some(
        (path) => !/^\/[A-Za-z0-9_/-]+$/.test(path) || path.includes(".."),
      )
    ) {
      throw new Error("Invalid approved model upstream");
    }
    this.revoke(workspace);
    const token = randomBytes(32).toString("base64url");
    this.grants.set(workspace, {
      token,
      upstream,
      abort: new AbortController(),
    });
    return {
      id,
      endpoint: new URL(
        `/v1/workspaces/${encodeURIComponent(workspace)}/session/model`,
        this.origin,
      ).href,
      token,
      models: upstream.models,
      model: upstream.model,
      thinking: upstream.thinking,
    };
  }
  revoke(workspace: string) {
    this.grants.get(workspace)?.abort.abort();
    this.grants.delete(workspace);
  }
  dispose() {
    for (const id of this.grants.keys()) {
      this.revoke(id);
    }
  }
  async handle(
    workspace: string,
    path: string,
    request: Request,
  ): Promise<Response> {
    const grant = this.grants.get(workspace);
    const supplied = Buffer.from(request.headers.get("authorization") ?? "");
    const expected = Buffer.from(`Bearer ${grant?.token ?? ""}`);
    if (
      !grant ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    const discovery =
      request.method === "GET" && ["/v1/upstreams", "/v1/info"].includes(path);
    if (
      (!discovery && request.method !== "POST") ||
      (!discovery && !grant.upstream.paths.includes(path))
    ) {
      return Response.json(
        { error: "Model path unavailable" },
        { status: 404 },
      );
    }
    let body: Uint8Array | undefined;
    let upstream: string | undefined;
    if (discovery) {
      const params = new URL(request.url).searchParams;
      if (path === "/v1/upstreams" && params.size === 0) {
        return Response.json(
          {
            upstreams: [
              ...new Set(
                grant.upstream.models.map((model) => model.split("/")[0]),
              ),
            ],
          },
          { headers: { "soma-protocol": "2" } },
        );
      }
      upstream = params.get("upstream") ?? undefined;
      if (
        path !== "/v1/info" ||
        params.size !== 1 ||
        !upstream ||
        !grant.upstream.models.some((model) => model.startsWith(upstream + "/"))
      ) {
        return Response.json(
          { error: "Unapproved model upstream" },
          { status: 400 },
        );
      }
    }
    try {
      if (!discovery) {
        body = await boundedBody(request, 8 * 1024 * 1024);
        const input: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(body),
        );
        const model =
          path === "/v1/stream"
            ? (() => {
                const parsed = Schema.decodeUnknownSync(StreamInput)(input);
                return `${parsed.upstream}/${parsed.request.model}`;
              })()
            : Schema.decodeUnknownSync(ModelInput)(input).model;
        if (!grant.upstream.models.includes(model)) {
          throw new Error("Unapproved model");
        }
      }
    } catch {
      return Response.json({ error: "Invalid model request" }, { status: 400 });
    }
    try {
      const target =
        grant.upstream.endpoint.replace(/\/$/, "") +
        path +
        (discovery ? new URL(request.url).search : "");
      const response = await this.fetcher(target, {
        method: request.method,
        ...(body && { body: Buffer.from(body) }),
        headers: {
          authorization: `Bearer ${grant.upstream.bearer}`,
          "content-type": "application/json",
        },
        redirect: "manual",
        signal: AbortSignal.any([
          request.signal,
          grant.abort.signal,
          AbortSignal.timeout(120_000),
        ]),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new Error("Redirect refused");
      }
      if (discovery) {
        if (!response.ok) {
          return boundedResponse(response, 64 * 1024 * 1024);
        }
        const info = Schema.decodeUnknownSync(ModelInfo)(
          await boundedResponse(response, 64 * 1024 * 1024).json(),
        );
        return Response.json(
          {
            ...info,
            models: info.models.filter((model) =>
              grant.upstream.models.includes(`${upstream}/${model.id}`),
            ),
          },
          {
            headers: {
              "soma-protocol": response.headers.get("soma-protocol") ?? "",
            },
          },
        );
      }
      const result = boundedResponse(response, 64 * 1024 * 1024);
      const protocol = response.headers.get("soma-protocol");
      if (protocol) {
        result.headers.set("soma-protocol", protocol);
      }
      return result;
    } catch {
      return Response.json(
        { error: "Model relay unavailable" },
        { status: 502 },
      );
    }
  }
}
