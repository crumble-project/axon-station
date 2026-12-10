import { AsyncLocalStorage } from "node:async_hooks";
import { Effect } from "effect";
import { z } from "zod";
import type { Workspaces } from "../workspaces/workspace";
import { desktopTool } from "../jobs/desktop-tool";
import type { JobControllerOptions } from "../jobs/controller";
import { createDesktop } from "./index";
import type { DesktopMachine } from "./index";
import type { DesktopProtectionStore } from "./desktop-fill-repository";
import { loginFieldCallback } from "./login-field-callback";
import { liveLoginVerification } from "./live-login";
import { workspaceDesktopShell } from "./workspace-shell";
import type { LoginFill } from "./types";
import type { DesktopViewerHooks } from "./desktop-viewer";

export type DesktopJobCallback = Omit<
  Parameters<typeof loginFieldCallback>[0],
  "workspace" | "verifyField"
>;

export function createDesktopService(options: {
  workspaces: Workspaces;
  store: DesktopProtectionStore;
  loginCallback?(
    owner: string,
    workspaceId: string,
    jobId: string,
  ):
    | Omit<DesktopJobCallback, "job">
    | undefined
    | Promise<Omit<DesktopJobCallback, "job"> | undefined>;
}) {
  const { workspaces, store } = options;
  const entries = new Map<string, ReturnType<typeof createDesktop>>();
  const deleted = new Set<string>();
  const callbacks = new AsyncLocalStorage<LoginFill | undefined>();
  let closed = false;
  function desktop(id: string) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      throw new Error("Invalid workspace id");
    }
    if (closed || deleted.has(id)) {
      throw new Error("Workspace desktop deleted or service closed");
    }
    let entry = entries.get(id);
    if (!entry) {
      const live = liveLoginVerification(
        workspaceDesktopShell(workspaces.env(id)),
      );
      const machine: DesktopMachine = {
        env: live.shell,
        running: () => workspaces.desktopRunning(id),
        keepAwake: () => workspaces.keepAwake(id),
        view: (passive) =>
          Effect.runPromise(
            workspaces.openDesktop(id, {
              ...(passive !== undefined && { passive }),
            }),
          ),
      };
      entry = createDesktop({
        workspace: id,
        store,
        machine,
        logins: {
          ...live,
          async resolve(target, context) {
            const callback = callbacks.getStore();
            if (!callback) {
              throw new Error(
                "Login fill requires an authenticated desktop job",
              );
            }
            return callback.resolve(target, context);
          },
        },
      });
      entries.set(id, entry);
    }
    return entry;
  }
  const noStore = { "cache-control": "no-store" };
  const json = (value: unknown, status = 200) =>
    Response.json(value, { status, headers: noStore });
  const service = {
    async desktop(
      owner: string,
      workspaceId: string,
      jobId: string,
    ): ReturnType<JobControllerOptions["desktop"]> {
      const callback = await options.loginCallback?.(owner, workspaceId, jobId);
      return service.jobTools(
        workspaceId,
        callback && { ...callback, job: jobId },
      );
    },
    async start(id: string) {
      desktop(id);
      await Effect.runPromise(workspaces.startDesktop(id));
    },
    async viewer(id: string, request: Request): Promise<Response> {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }
      const api = desktop(id);
      return json({
        running: workspaces.desktopRunning(id),
        control: api.control.get(),
      });
    },
    view(id: string, hooks: DesktopViewerHooks) {
      return desktop(id).view(hooks);
    },
    async control(id: string, request: Request): Promise<Response> {
      const api = desktop(id);
      if (request.method === "GET") {
        return json(api.control.get());
      }
      if (request.method !== "PUT") {
        return json({ error: "Method not allowed" }, 405);
      }
      let holder: "owner" | "bot";
      try {
        const reader = request.body?.getReader();
        if (!reader) {
          throw new Error();
        }
        let bytes = 0;
        const chunks: Array<Uint8Array> = [];
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) {
              break;
            }
            bytes += next.value.byteLength;
            if (bytes > 1024) {
              throw new Error();
            }
            chunks.push(next.value);
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        holder = z
          .object({ holder: z.enum(["owner", "bot"]) })
          .strict()
          .parse(JSON.parse(Buffer.concat(chunks).toString())).holder;
      } catch {
        return json({ error: "Invalid control request" }, 400);
      }
      if (closed || deleted.has(id)) {
        return json({ error: "Desktop closed" }, 410);
      }
      try {
        return json(api.control.set(holder));
      } catch {
        return json({ error: "Control persistence failed" }, 503);
      }
    },
    async events(id: string, request: Request): Promise<Response> {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }
      desktop(id);
      const after = z.coerce
        .number()
        .int()
        .min(0)
        .max(Number.MAX_SAFE_INTEGER)
        .safeParse(new URL(request.url).searchParams.get("after") ?? 0);
      if (!after.success) {
        return json({ error: "Invalid event cursor" }, 400);
      }
      return json({ events: store.events(id, after.data) });
    },
    async screenshot(id: string, request: Request): Promise<Response> {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }
      try {
        const shot = await desktop(id).screenshot({
          abortSignal: request.signal,
        });
        return new Response(Buffer.from(shot.image, "base64"), {
          headers: { ...noStore, "content-type": shot.mimeType },
        });
      } catch {
        return json({ error: "Protected screenshot unavailable" }, 409);
      }
    },
    jobTools(id: string, callback?: DesktopJobCallback) {
      const api = desktop(id);
      const login = callback
        ? loginFieldCallback({
            ...callback,
            workspace: id,
            verifyField: async () => false,
          })
        : undefined;
      return [
        desktopTool({
          async run(input, signal) {
            desktop(id);
            signal.throwIfAborted();
            const release = workspaces.keepAwake(id);
            try {
              await Effect.runPromise(workspaces.startDesktop(id), { signal });
              return await callbacks.run(login, () =>
                api.run(input, { abortSignal: signal }),
              );
            } finally {
              try {
                await Effect.runPromise(workspaces.sync(id));
              } finally {
                release();
              }
            }
          },
        }),
      ];
    },
    redact(id: string, text: string) {
      return desktop(id).redact(text);
    },
    async onWorkspaceDeleted(id: string) {
      deleted.add(id);
      const api = entries.get(id);
      await api?.dispose();
      store.delete(id);
      entries.delete(id);
    },
    async close() {
      closed = true;
      for (const id of entries.keys()) {
        deleted.add(id);
      }
      await Promise.all([...entries.values()].map((api) => api.dispose()));
      entries.clear();
    },
  };
  return service;
}

export type DesktopService = ReturnType<typeof createDesktopService>;
