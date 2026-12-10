import { expect, test } from "bun:test";
import { desktopTool } from "./desktop-tool";
import { createWorkspaceToolHooks } from "./guest-bridge";
import type {
  RpcClientToolCallNotification,
  RpcNotification,
} from "./rpc-client";

const call: RpcClientToolCallNotification = {
  type: "client_tool_call",
  operation_id: "op",
  id: "rpc",
  call_id: "call",
  name: "computer_use",
  arguments: {},
};
test("desktop bridge returns protected images in Axon's client-tool format", async () => {
  const tool = desktopTool({
    run: async (input) => ({
      content: [
        { type: "text", text: input.tool },
        { type: "image", mimeType: "image/png", data: "protected-image" },
      ],
      isError: false,
    }),
  });
  const result = await tool.execute(
    { tool: "get_desktop_state", screenshot: true },
    { call, signal: new AbortController().signal },
  );
  expect(result).toEqual({
    content: [
      { type: "text", text: "get_desktop_state" },
      { type: "image", name: "desktop.png", data: "protected-image" },
    ],
    is_error: false,
  });
});
test("desktop bridge refuses a cancelled action before touching the desktop", async () => {
  const tool = desktopTool({
    run: async () => {
      throw new Error("must not execute");
    },
  });
  const abort = new AbortController();
  abort.abort();
  await expect(
    tool.execute({ tool: "click" }, { call, signal: abort.signal }),
  ).rejects.toThrow("cancelled");
});
function event(kind: "tool_start" | "tool_end", name: string): RpcNotification {
  const tool = { type: "tool_call" as const, call_id: "call", name, args: {} };
  if (kind === "tool_start")
    return {
      type: "event",
      source: "root",
      operation_id: "op",
      kind,
      data: { call: tool, parent_call_id: "" },
    };
  return {
    type: "event",
    source: "root",
    operation_id: "op",
    kind,
    data: {
      call: tool,
      parent_call_id: "",
      message: null,
      elapsed_ms: 0,
      read: false,
    },
  };
}
test("workspace mutation waits for persistence and surfaces failed synchronization", async () => {
  let holds = 0;
  const hooks = createWorkspaceToolHooks(
    {
      keepAwake: () => {
        holds++;
        return () => {
          holds--;
        };
      },
      sync: async () => {
        throw new Error("disk checkpoint failed");
      },
    },
    "w",
  );
  hooks.handleNotification(event("tool_start", "write"));
  expect(holds).toBe(1);
  hooks.handleNotification(event("tool_end", "write"));
  await expect(hooks.waitForPendingSyncs()).rejects.toThrow(
    "disk checkpoint failed",
  );
  expect(holds).toBe(0);
});
test("interrupted operations release workspace holds", () => {
  let held = false;
  const hooks = createWorkspaceToolHooks(
    {
      keepAwake: () => {
        held = true;
        return () => {
          held = false;
        };
      },
      sync: async () => {},
    },
    "w",
  );
  hooks.handleNotification(event("tool_start", "bash"));
  hooks.handleNotification({
    type: "operation_finished",
    operation_id: "op",
    outcome: "aborted",
    error: null,
    undelivered_request_ids: [],
  });
  expect(held).toBe(false);
});
