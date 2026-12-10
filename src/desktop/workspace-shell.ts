import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Context, DesktopShell } from "./types";

const contextOf = (context?: Context) =>
  context?.abortSignal
    ? withAbortSignal(context.abortSignal, BACKGROUND_CONTEXT)
    : BACKGROUND_CONTEXT;

export function workspaceDesktopShell(env: ExecutionEnv): DesktopShell {
  return {
    exec: (command, options, context) =>
      env.exec(
        command,
        {
          ...options,
          timeout: 60,
          ...(options?.onOutput && {
            onOutput: (text: string) => options.onOutput?.(text),
          }),
        },
        contextOf(context),
      ),
    async readBinaryFile(path, context) {
      const ctx = contextOf(context);
      const opened = await env.openBinaryReader(path, undefined, ctx);
      if (!opened.ok) {
        return opened;
      }
      try {
        return await opened.value.read(0, 5 * 1024 * 1024 + 1, ctx);
      } finally {
        await opened.value.close(BACKGROUND_CONTEXT);
      }
    },
  };
}
