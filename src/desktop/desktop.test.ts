import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  createDesktop,
  DesktopProtectionStore,
  loginFieldCallback,
} from "./index";
import type { DesktopShell, LoginFill } from "./types";
import { createComputerUse } from "./computer-use";

function guest() {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  let url = "https://example.com/login";
  const shell: DesktopShell = {
    async exec(command, options) {
      const tool = /cua-driver call (\w+)/.exec(command)?.[1];
      if (tool) {
        const args = JSON.parse(options?.env?.["CRUMBLE_DRIVER_ARGS"] ?? "{}");
        calls.push({ tool, args });
        const reply =
          tool === "get_browser_state"
            ? { target_id: "target", tabs: [{ tab_id: "tab", url }] }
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
              : { effect: "confirmed", text: 'secret"password' };
        options?.onOutput?.(JSON.stringify(reply));
      } else if (command.includes("ps -o"))
        options?.onOutput?.("started-at-boot-1");
      return { ok: true, value: { exitCode: 0 } };
    },
    async readBinaryFile() {
      return { ok: true, value: new Uint8Array([255, 216, 255, 217]) };
    },
  };
  return {
    shell,
    calls,
    navigate(next: string) {
      url = next;
    },
  };
}
const args = {
  login: "example",
  field: "password",
  ref: "field-1",
  target_id: "target",
  tab_id: "tab",
};
async function fixture(run: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(import.meta.dir, ".desktop-test-"));
  try {
    await run(join(dir, "protection.sqlite"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
function desktop(path: string, logins: LoginFill, g = guest()) {
  const store = new DesktopProtectionStore(path, new Uint8Array(32).fill(3));
  const api = createDesktop({
    workspace: "workspace",
    store,
    logins,
    machine: {
      env: g.shell,
      running: () => true,
      keepAwake: () => () => {},
      view: async () => {
        throw new Error("Not used");
      },
    },
  });
  return { api, store, g };
}

test("restored redaction labels cannot reintroduce credential values", async () =>
  fixture(async (path) => {
    const { api, store } = desktop(path, {
      resolve: async () => ({ value: "private-value" }),
      verifyField: async () => true,
    });
    try {
      await store.fills("workspace").add({
        value: "private-value",
        label: "[login private-value password]",
        browser: "unknown",
      });
      expect(await api.redact("history: private-value")).toBe(
        "history: [redacted login]",
      );
    } finally {
      await api.dispose();
      store.close();
    }
  }));

test("fills a verified HTTPS field without exposing the secret in subsequent tool text", async () =>
  fixture(async (path) => {
    const callback = loginFieldCallback({
      origin: "https://approved-caller.example",
      workspace: "workspace",
      job: "desktop-job",
      bearer: "private-callback-bearer",
      verifyField: async () => true,
      fetch: async (url, init) => {
        expect(String(url)).toBe(
          "https://approved-caller.example/station/jobs/desktop-job/login-field",
        );
        expect(init?.redirect).toBe("error");
        const target = JSON.parse(String(init?.body));
        expect(target).toMatchObject({
          workspaceId: "workspace",
          host: "example.com",
          field: "password",
          ref: "field-1",
          targetId: "target",
          tabId: "tab",
        });
        return Response.json({ value: 'secret"password' });
      },
    });
    const { api, store, g } = desktop(path, callback);
    try {
      const result = await api.run({ tool: "fill_login", args });
      expect(result.isError).toBe(false);
      expect(g.calls.find((c) => c.tool === "browser_type")?.args["text"]).toBe(
        'secret"password',
      );
      const observed = await api.run({ tool: "get_browser_state" });
      expect(JSON.stringify(observed)).not.toContain("secret");
      expect(JSON.stringify(result)).not.toContain("secret");
    } finally {
      store.close();
    }
  }));

test("rejects a page that changes while the private callback resolves", async () =>
  fixture(async (path) => {
    const g = guest();
    const { api, store } = desktop(
      path,
      {
        resolve: async () => {
          g.navigate("https://evil.example/login");
          return { value: "private-value" };
        },
        verifyField: async () => true,
      },
      g,
    );
    try {
      expect((await api.run({ tool: "fill_login", args })).isError).toBe(true);
      expect(g.calls.filter((c) => c.tool === "browser_type")).toEqual([]);
    } finally {
      store.close();
    }
  }));

test("refuses an unverified login field before resolving a value", async () =>
  fixture(async (path) => {
    const { api, store, g } = desktop(path, {
      resolve: async () => {
        throw new Error("must not resolve");
      },
      verifyField: async () => false,
    });
    try {
      expect((await api.run({ tool: "fill_login", args })).isError).toBe(true);
      expect(g.calls.some((c) => c.tool === "browser_type")).toBe(false);
    } finally {
      store.close();
    }
  }));

test("refuses plaintext pages before resolving a value", async () =>
  fixture(async (path) => {
    const g = guest();
    g.navigate("http://example.com/login");
    const { api, store } = desktop(
      path,
      {
        resolve: async () => {
          throw new Error("must not resolve");
        },
        verifyField: async () => true,
      },
      g,
    );
    try {
      expect((await api.run({ tool: "fill_login", args })).isError).toBe(true);
    } finally {
      store.close();
    }
  }));

test("protects screenshots after reopening encrypted durable records", async () =>
  fixture(async (path) => {
    const first = desktop(path, {
      resolve: async () => ({ value: "persisted-secret" }),
      verifyField: async () => true,
    });
    await first.api.run({ tool: "fill_login", args });
    first.store.close();
    expect(
      (await readFile(path)).includes(Buffer.from("persisted-secret")),
    ).toBe(false);
    const second = desktop(path, {
      resolve: async () => ({ value: "unused" }),
      verifyField: async () => true,
    });
    try {
      await expect(second.api.screenshot()).rejects.toThrow(
        "Screenshot refused",
      );
      expect(await second.api.redact("history: persisted-secret")).toBe(
        "history: [redacted login]",
      );
    } finally {
      second.store.close();
    }
  }));

test("refuses typing when durable protection cannot be written", async () => {
  const g = guest();
  const computer = createComputerUse(g.shell, {
    logins: {
      resolve: async () => ({ value: "secret" }),
      verifyField: async () => true,
    },
    fills: {
      list: async () => [],
      add: async () => {
        throw new Error("disk full");
      },
    },
  });
  expect((await computer.run({ tool: "fill_login", args }, {})).isError).toBe(
    true,
  );
  expect(g.calls.some((c) => c.tool === "browser_type")).toBe(false);
});

test("rejects mutations after takeover until an observation refreshes stale state", async () =>
  fixture(async (path) => {
    const { api, store, g } = desktop(path, {
      resolve: async () => ({ value: "secret" }),
      verifyField: async () => true,
    });
    try {
      await api.run({ tool: "get_browser_state" });
      api.control.set("owner");
      api.control.set("bot");
      expect((await api.run({ tool: "click" })).isError).toBe(true);
      expect(g.calls.some((c) => c.tool === "click")).toBe(false);
    } finally {
      store.close();
    }
  }));
