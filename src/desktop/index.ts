import { randomUUID } from "node:crypto";
import {
  createComputerUse,
  computerUseState,
  scrubText,
  sh,
} from "./computer-use";
import type { ComputerUseArgs } from "./computer-use";
import { passwordMayShow, restoreFilled } from "./computer-use-login";
import { DesktopControl } from "./desktop-control";
import { DesktopProtectionStore } from "./desktop-fill-repository";
import { bridgeDesktop } from "./desktop-viewer";
import type { DesktopViewerHooks } from "./desktop-viewer";
export type { DesktopViewerHooks } from "./desktop-viewer";
import type { Context, DesktopShell, DesktopStream, LoginFill } from "./types";
export * from "./types";
export { DesktopProtectionStore, DesktopControl, bridgeDesktop };
export { loginFieldCallback } from "./login-field-callback";
export {
  createDesktopService,
  type DesktopService,
  type DesktopJobCallback,
} from "./service";
export { workspaceDesktopShell } from "./workspace-shell";
export { liveLoginVerification } from "./live-login";
export type { ComputerUseArgs, ComputerUseResult } from "./computer-use";

export type DesktopMachine = {
  env: DesktopShell;
  running(): boolean;
  keepAwake(): () => void;
  view(passive?: boolean): Promise<DesktopStream>;
};

export function createDesktop(options: {
  workspace: string;
  machine: DesktopMachine;
  store: DesktopProtectionStore;
  logins?: LoginFill;
}) {
  const { machine, store, workspace } = options;
  const lifetime = new AbortController();
  const viewers = new Set<Awaited<ReturnType<typeof bridgeDesktop>>>();
  const scoped = (context: Context): Context => ({
    abortSignal: context.abortSignal
      ? AbortSignal.any([context.abortSignal, lifetime.signal])
      : lifetime.signal,
  });
  const fills = store.fills(workspace);
  const control = new DesktopControl(
    (state) => store.setControl(workspace, state),
    store.getControl(workspace),
  );
  const computer = createComputerUse(machine.env, {
    gate: control,
    fills,
    logins: options.logins,
  });
  let tail = Promise.resolve();
  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = tail.then(run);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  return {
    control,
    async redact(text: string) {
      const state = computerUseState(machine.env, { fills });
      await restoreFilled(state);
      return scrubText(state, text);
    },
    run(input: ComputerUseArgs, context: Context = {}) {
      context = scoped(context);
      return exclusive(async () => {
        context.abortSignal?.throwIfAborted();
        if (!machine.running()) {
          throw new Error("Desktop is not running");
        }
        const release = machine.keepAwake();
        try {
          return await computer.run(input, context);
        } finally {
          release();
        }
      });
    },
    screenshot(context: Context = {}) {
      context = scoped(context);
      return exclusive(async () => {
        context.abortSignal?.throwIfAborted();
        if (!machine.running()) {
          throw new Error("Desktop is not running");
        }
        const release = machine.keepAwake();
        const path = `/tmp/desktop-screenshot-${randomUUID()}.jpg`;
        try {
          const state = computerUseState(machine.env, { fills });
          await restoreFilled(state);
          if (await passwordMayShow(state, context)) {
            throw new Error(
              "Screenshot refused: a filled credential may be visible",
            );
          }
          await sh(
            machine.env,
            `import -window root -quality 75 ${path}`,
            context,
          );
          const read = await machine.env.readBinaryFile(path, context);
          if (!read.ok || read.value.byteLength > 5 * 1024 * 1024) {
            throw new Error("Screenshot failed or exceeds 5 MB");
          }
          return {
            image: Buffer.from(read.value).toString("base64"),
            mimeType: "image/jpeg" as const,
            size: read.value.byteLength,
          };
        } finally {
          try {
            await machine.env.exec(`rm -f ${path}`);
          } finally {
            release();
          }
        }
      });
    },
    async view(hooks: DesktopViewerHooks) {
      lifetime.signal.throwIfAborted();
      if (!machine.running()) {
        throw new Error("Desktop is not running");
      }
      const stream = await machine.view(hooks.passive === true);
      if (lifetime.signal.aborted) {
        await stream.close();
        lifetime.signal.throwIfAborted();
      }
      const viewer = bridgeDesktop({
        stream,
        send: (data) => hooks.send(data),
        close: () => {
          viewers.delete(viewer);
          hooks.close();
        },
        allowInput: () =>
          !lifetime.signal.aborted &&
          !hooks.passive &&
          control.get().holder === "owner",
      });
      viewers.add(viewer);
      return viewer;
    },
    async dispose() {
      lifetime.abort(new Error("Desktop closed"));
      await Promise.all([...viewers].map((viewer) => viewer.close()));
      await tail;
    },
  };
}
