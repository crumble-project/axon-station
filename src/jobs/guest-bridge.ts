import { FILE_CHANGING_GUEST_TOOLS } from "./rpc-client";
import type {
  RpcGuestConfig,
  RpcNotification,
  RpcWorkspaceHooks,
} from "./rpc-client";

export type GuestBridgeCommandOptions = {
  bridgeCommand: ReadonlyArray<string>;
};
export type WorkspaceToolHookTarget = {
  keepAwake(workspaceId: string): () => void;
  sync(workspaceId: string): Promise<void>;
};

export function buildGuestConfig(
  options: GuestBridgeCommandOptions,
): RpcGuestConfig {
  const command = options.bridgeCommand;
  if (
    !command?.length ||
    command.some((part) => !part || /[\0\r\n]/.test(part))
  ) {
    throw new Error("An explicit guest bridge command is required");
  }
  return { command: [...command] };
}

export function createWorkspaceToolHooks(
  workspace: WorkspaceToolHookTarget,
  workspaceId: string,
  options: { onSyncError?: ((error: unknown) => void) | undefined } = {},
) {
  const holds = new Map<string, () => void>();
  const pending = new Set<Promise<void>>();
  let syncFailure: Error | undefined;
  const release = (id: string) => {
    const held = holds.get(id);
    holds.delete(id);
    held?.();
  };
  const onOperationFinished = () => {
    for (const id of holds.keys()) {
      release(id);
    }
  };
  const handleNotification = (notification: RpcNotification) => {
    if (notification.type === "operation_finished") {
      onOperationFinished();
    }
    if (notification.type !== "event" || notification.source !== "root") {
      return;
    }
    if (notification.kind === "tool_start") {
      const call = notification.data.call;
      if (call) {
        release(call.call_id);
        holds.set(call.call_id, workspace.keepAwake(workspaceId));
      }
    }
    if (notification.kind === "tool_end") {
      const call = notification.data.call;
      if (!call) {
        return;
      }
      release(call.call_id);
      if (FILE_CHANGING_GUEST_TOOLS.has(call.name)) {
        const task = Promise.resolve()
          .then(() => workspace.sync(workspaceId))
          .catch((error: unknown) => {
            syncFailure = Error.isError(error)
              ? error
              : new Error("Workspace synchronization failed", { cause: error });
            options.onSyncError?.(error);
          });
        pending.add(task);
        void task.finally(() => pending.delete(task));
      }
    }
  };
  return {
    handleNotification,
    onOperationFinished,
    activeHoldCount: () => holds.size,
    waitForPendingSyncs: async () => {
      while (pending.size) {
        await Promise.all(pending);
      }
      if (syncFailure !== undefined) {
        throw syncFailure;
      }
    },
    toRpcWorkspaceHooks: (): RpcWorkspaceHooks => ({
      keepAwake: () => workspace.keepAwake(workspaceId),
      sync: () => workspace.sync(workspaceId),
    }),
  };
}
export type WorkspaceToolHooks = ReturnType<typeof createWorkspaceToolHooks>;
