import { expect, test } from "bun:test";
import { Effect } from "effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { ClosableWorkspaces } from "../workspaces/workspace";
import { workspaceEnvironment } from "./workspace-environment";

function fixture() {
  const streams: Array<{ command: string; args: ReadonlyArray<string> }> = [];
  const base: ClosableWorkspaces = {
    desktop: false,
    env(_id, shellEnv) {
      const target: Partial<ExecutionEnv> = {
        id: "guest",
        exec: async (_command, options) => ({
          ok: true,
          value: {
            exitCode: Number(
              options?.env?.["VALUE"] ?? shellEnv?.["VALUE"] ?? 0,
            ),
          },
        }),
      };
      return target as ExecutionEnv;
    },
    openStream(_id, command, args) {
      streams.push({ command, args });
      return Effect.die(new Error("Recorded guest boundary"));
    },
    openDesktop: () => {
      throw new Error("Unexpected desktop");
    },
    startDesktop: () => {
      throw new Error("Unexpected desktop");
    },
    running: () => false,
    desktopRunning: () => false,
    keepAwake: () => () => {},
    outdated: () => [],
    sync: () => Effect.void,
    restart: () => Effect.void,
    remove: () => Effect.void,
    close: () => Effect.void,
  };
  return { base, streams };
}

test("refreshes the placeholder environment for an already-created execution adapter", async () => {
  const { base } = fixture();
  let value = "12";
  const workspaces = workspaceEnvironment(base, () => ({
    setup: { env: { VALUE: value } },
  }));
  const env = workspaces.env("workspace");
  expect(
    await env.exec("ignored", undefined, BACKGROUND_CONTEXT),
  ).toMatchObject({
    ok: true,
    value: { exitCode: 12 },
  });
  value = "34";
  expect(
    await env.exec("ignored", undefined, BACKGROUND_CONTEXT),
  ).toMatchObject({
    ok: true,
    value: { exitCode: 34 },
  });
  expect(
    await env.exec("ignored", { env: { VALUE: "56" } }, BACKGROUND_CONTEXT),
  ).toMatchObject({ ok: true, value: { exitCode: 56 } });
});

test("passes placeholder values as guest argv without evaluating shell syntax", () => {
  const { base, streams } = fixture();
  const workspaces = workspaceEnvironment(base, () => ({
    setup: { env: { VALUE: "placeholder; $(touch /host)" } },
  }));
  workspaces.openStream("workspace", "axon", ["guest"]);
  expect(streams).toEqual([
    {
      command: "/usr/bin/env",
      args: ["VALUE=placeholder; $(touch /host)", "axon", "guest"],
    },
  ]);
});

test("keeps standalone CLI guest invocations unchanged", () => {
  const { base, streams } = fixture();
  workspaceEnvironment(base, () => ({})).openStream("workspace", "axon", [
    "guest",
  ]);
  expect(streams).toEqual([{ command: "axon", args: ["guest"] }]);
});
