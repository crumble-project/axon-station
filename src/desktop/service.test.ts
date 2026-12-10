import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Workspaces } from "../workspaces/workspace";
import { createDesktopService, DesktopProtectionStore } from "./index";
import { liveLoginVerification } from "./live-login";
import type { DesktopShell } from "./types";

function guest() {
  let running = false;
  let holds = 0;
  let synced = false;
  let streamClosed = false;
  let releaseOutput!: () => void;
  const ended = new Promise<void>((resolve) => {
    releaseOutput = resolve;
  });
  const typed: string[] = [];
  const commands: string[] = [];
  let binaryClosed = false;
  const env = {
    async exec(input, options) {
      if (typeof input !== "string")
        throw new Error("Expected guest shell command");
      const command = input;
      commands.push(command);
      if (command.includes("cua-driver call")) {
        const tool = /cua-driver call (\w+)/.exec(command)?.[1];
        const args = JSON.parse(options?.env?.["CRUMBLE_DRIVER_ARGS"] ?? "{}");
        if (tool === "browser_type") typed.push(args["text"]);
        const reply =
          tool === "get_browser_state"
            ? {
                target_id: "target",
                tab_id: "tab",
                url: "https://example.com/",
                refs: [{ ref: "p1:0", frame: "main" }],
              }
            : tool === "list_windows"
              ? {
                  windows: [
                    {
                      pid: 7,
                      window_id: 1,
                      app_name: "Chromium",
                      title: "Login",
                    },
                  ],
                }
              : tool === "browser_type"
                ? {
                    status: "ok",
                    target_id: args.target_id,
                    tab_id: args.tab_id,
                    ref: args.ref,
                    frame: "main",
                    chars: args["text"].length,
                    replace: args.replace,
                  }
                : { effect: "confirmed" };
        await options?.onOutput?.(
          JSON.stringify(reply),
          {} as never,
          { stream: "stdout" } as never,
        );
      } else if (command.includes("STATION_LOGIN_VERIFY")) {
        await options?.onOutput?.(
          "true",
          {} as never,
          { stream: "stdout" } as never,
        );
      } else if (command.includes("ps -o")) {
        await options?.onOutput?.(
          "process-start",
          {} as never,
          { stream: "stdout" } as never,
        );
      }
      return { ok: true, value: { exitCode: 0 } };
    },
    async openBinaryReader() {
      return {
        ok: true,
        value: {
          async read() {
            return { ok: true, value: new Uint8Array([255, 216, 255, 217]) };
          },
          async close() {
            binaryClosed = true;
          },
        },
      };
    },
  } satisfies Pick<ExecutionEnv, "exec"> & {
    openBinaryReader(): Promise<unknown>;
  };
  const workspaces: Workspaces = {
    desktop: true,
    env: () => env as unknown as ExecutionEnv,
    running: () => running,
    desktopRunning: () => running,
    startDesktop: () =>
      Effect.sync(() => {
        running = true;
      }),
    keepAwake: () => {
      holds++;
      return () => {
        holds--;
      };
    },
    openDesktop: (_id, options) =>
      Effect.sync(() => {
        expect(options?.passive).toBe(true);
        return {
          output: (async function* () {
            yield new Uint8Array([1, 2]);
            await ended;
          })(),
          write: async () => {},
          close: async () => {
            streamClosed = true;
            releaseOutput();
          },
        };
      }),
    sync: () =>
      Effect.sync(() => {
        synced = true;
      }),
    restart: () => Effect.void,
    remove: () => Effect.void,
    openStream: () => Effect.die("unused"),
    outdated: () => [],
  };
  return {
    workspaces,
    env,
    typed,
    commands,
    state: () => ({ running, holds, synced, streamClosed, binaryClosed }),
  };
}
function fixture(
  loginCallback?: Parameters<typeof createDesktopService>[0]["loginCallback"],
) {
  const g = guest();
  const store = new DesktopProtectionStore(":memory:", new Uint8Array(32));
  const service = createDesktopService({
    workspaces: g.workspaces,
    store,
    ...(loginCallback && { loginCallback }),
  });
  return {
    ...g,
    service,
    store,
    async close() {
      await service.close();
      store.close();
    },
  };
}
const request = (method: string, value?: unknown) =>
  new Request("http://station/desktop", {
    method,
    ...(value !== undefined && { body: JSON.stringify(value) }),
  });
const signal = new AbortController().signal;
const executeContext = { signal, call: {} as never };

test("viewer status does not start a stopped workspace", async () => {
  const f = fixture();
  try {
    expect(
      await (await f.service.viewer("w", request("GET"))).json(),
    ).toMatchObject({ running: false });
    await expect(
      f.service.view("w", { passive: true, send() {}, close() {} }),
    ).rejects.toThrow("not running");
    expect(f.state().running).toBe(false);
  } finally {
    await f.close();
  }
});

test("Job tools start the guest and persist workspace changes before returning", async () => {
  const f = fixture();
  try {
    const result = await f.service
      .jobTools("w")[0]!
      .execute({ tool: "get_browser_state", args: {} }, executeContext);
    expect(result.is_error).toBe(false);
    expect(f.state()).toMatchObject({ running: true, holds: 0, synced: true });
    expect(
      f.commands.some((command) =>
        command.includes("cua-driver call get_browser_state"),
      ),
    ).toBe(true);
  } finally {
    await f.close();
  }
});

test("Job login resolution uses the observed ref without invalidating its snapshot", async () => {
  let target: unknown;
  const f = fixture((owner, workspace, job) => {
    expect([owner, workspace, job]).toEqual(["caller", "w", "job-1"]);
    return {
      origin: "https://caller.example",
      bearer: "private",
      fetch: async (url, init) => {
        expect(String(url)).toBe(
          "https://caller.example/station/jobs/job-1/login-field",
        );
        target = JSON.parse(String(init?.body));
        return Response.json({ value: "private-password" });
      },
    };
  });
  try {
    const tool = (await f.service.desktop("caller", "w", "job-1"))[0]!;
    await tool.execute({ tool: "get_browser_state", args: {} }, executeContext);
    const result = await tool.execute(
      {
        tool: "fill_login",
        args: {
          login: "example",
          field: "password",
          target_id: "target",
          tab_id: "tab",
          ref: "p1:0",
        },
      },
      executeContext,
    );
    expect(result.is_error).toBe(false);
    expect(target).toMatchObject({
      workspaceId: "w",
      host: "example.com",
      ref: "p1:0",
    });
    expect(f.typed).toEqual(["", "", "private-password"]);
    expect(
      f.commands.filter((command) =>
        command.includes("cua-driver call get_browser_state"),
      ),
    ).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("private-password");
    expect(await f.service.redact("w", "private-password")).toBe(
      "[redacted login]",
    );
  } finally {
    await f.close();
  }
});

test("control events survive recreating the service and resume from a cursor", async () => {
  const f = fixture();
  try {
    expect(
      (await f.service.control("w", request("PUT", { holder: "owner" })))
        .status,
    ).toBe(200);
    await f.service.close();
    const restored = createDesktopService({
      workspaces: f.workspaces,
      store: f.store,
    });
    try {
      expect(
        await (await restored.control("w", request("GET"))).json(),
      ).toMatchObject({ holder: "owner", changes: 1 });
      await restored.control("w", request("PUT", { holder: "bot" }));
      const response = await restored.events(
        "w",
        new Request("http://station/events?after=1"),
      );
      expect((await response.json()).events).toMatchObject([
        { holder: "bot", changes: 2 },
      ]);
    } finally {
      await restored.close();
    }
  } finally {
    await f.close();
  }
});

test("screenshot HTTP returns bounded guest image bytes and closes its reader", async () => {
  const f = fixture();
  try {
    await f.service.start("w");
    const response = await f.service.screenshot("w", request("GET"));
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([255, 216, 255, 217]),
    );
    expect(f.state()).toMatchObject({ binaryClosed: true, holds: 0 });
  } finally {
    await f.close();
  }
});

test("deletion callback disconnects viewers and removes durable desktop records", async () => {
  const f = fixture();
  try {
    await f.service.start("w");
    const frames: Uint8Array[] = [];
    await f.service.view("w", {
      passive: true,
      send: (data) => {
        frames.push(data);
      },
      close() {},
    });
    await f.service.control("w", request("PUT", { holder: "owner" }));
    await f.store
      .fills("w")
      .add({ value: "secret", label: "hidden", browser: "unknown" });
    await f.service.onWorkspaceDeleted("w");
    expect(f.state().streamClosed).toBe(true);
    expect(frames).toEqual([new Uint8Array([1, 2])]);
    expect(f.store.getControl("w")).toBeUndefined();
    expect(f.store.events("w")).toEqual([]);
    expect(await f.store.fills("w").list()).toEqual([]);
    expect(() => f.service.jobTools("w")).toThrow("deleted");
  } finally {
    await f.close();
  }
});

test("deletion stops pending Job tools before they can mutate", async () => {
  const f = fixture();
  try {
    const tool = f.service.jobTools("w")[0]!;
    await tool.execute({ tool: "get_browser_state", args: {} }, executeContext);
    await f.service.control("w", request("PUT", { holder: "owner" }));
    const waiting = Promise.resolve(
      tool.execute({ tool: "click", args: {} }, executeContext),
    ).then(
      (result) => result.is_error,
      () => true,
    );
    await Promise.resolve();
    await f.service.onWorkspaceDeleted("w");
    expect(await waiting).toBe(true);
    expect(
      f.commands.some((command) => command.includes("cua-driver call click")),
    ).toBe(false);
    expect(f.store.events("w")).toEqual([]);
  } finally {
    await f.close();
  }
});

test("invalid control bodies cannot change ownership", async () => {
  const f = fixture();
  try {
    expect(
      (await f.service.control("w", request("PUT", { holder: "intruder" })))
        .status,
    ).toBe(400);
    expect(
      (
        await f.service.control(
          "w",
          request("PUT", { holder: "owner", padding: "x".repeat(2048) }),
        )
      ).status,
    ).toBe(400);
    expect(
      await (await f.service.control("w", request("GET"))).json(),
    ).toMatchObject({ holder: "bot", changes: 0 });
  } finally {
    await f.close();
  }
});

test("live verifier refuses iframe refs before performing a focus operation", async () => {
  const shell: DesktopShell = {
    async exec(_command, options) {
      options?.onOutput?.(
        JSON.stringify({
          target_id: "target",
          tab_id: "tab",
          url: "https://example.com/",
          refs: [{ ref: "p1:0", frame: "iframe" }],
        }),
      );
      return { ok: true, value: { exitCode: 0 } };
    },
    async readBinaryFile() {
      throw Error("unused");
    },
  };
  const live = liveLoginVerification(shell);
  await live.shell.exec("cua-driver call get_browser_state");
  expect(
    await live.verifyField(
      {
        login: "example",
        field: "password",
        ref: "p1:0",
        targetId: "target",
        tabId: "tab",
        host: "example.com",
        url: "https://example.com/",
      },
      {},
    ),
  ).toBe(false);
});
