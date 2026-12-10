import { randomBytes, timingSafeEqual } from "node:crypto";
import { Schema } from "effect";
import type { ModelRoute } from "./index";
import { boundedBody, boundedResponse } from "./transport";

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
    if (request.method !== "POST" || !grant.upstream.paths.includes(path)) {
      return Response.json(
        { error: "Model path unavailable" },
        { status: 404 },
      );
    }
    let body: Uint8Array;
    try {
      body = await boundedBody(request, 8 * 1024 * 1024);
      const model = Schema.decodeUnknownSync(ModelInput)(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
      ).model;
      if (!grant.upstream.models.includes(model)) {
        throw new Error("Unapproved model");
      }
    } catch {
      return Response.json({ error: "Invalid model request" }, { status: 400 });
    }
    try {
      const target = grant.upstream.endpoint.replace(/\/$/, "") + path;
      const response = await this.fetcher(target, {
        method: "POST",
        body: Buffer.from(body),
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
      return boundedResponse(response, 64 * 1024 * 1024);
    } catch {
      return Response.json(
        { error: "Model relay unavailable" },
        { status: 502 },
      );
    }
  }
}
