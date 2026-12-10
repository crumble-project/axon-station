import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { WorkspaceSettings } from "../registry";
import type { ClosableWorkspaces } from "../workspaces/workspace";

function environmentKey(
  env: ExecutionEnv,
  key: PropertyKey,
): key is keyof ExecutionEnv {
  return key in env;
}

export function workspaceEnvironment(
  base: ClosableWorkspaces,
  settings: (id: string) => WorkspaceSettings,
): ClosableWorkspaces {
  return {
    desktop: base.desktop,
    ...(base.fenceSessionWriters && {
      fenceSessionWriters: base.fenceSessionWriters.bind(base),
    }),
    env(id, shellEnv) {
      const target = base.env(id);
      const exec: ExecutionEnv["exec"] = (...args) =>
        base.env(id, { ...settings(id).setup?.env, ...shellEnv }).exec(...args);
      return new Proxy(target, {
        get(object, property) {
          if (property === "exec") {
            return exec;
          }
          if (!environmentKey(object, property)) {
            return undefined;
          }
          const value = object[property];
          const result: unknown =
            typeof value === "function" ? value.bind(object) : value;
          return result;
        },
      });
    },
    openStream(id, command, args) {
      const env = settings(id).setup?.env;
      if (!env || !Object.keys(env).length) {
        return base.openStream(id, command, args);
      }
      return base.openStream(id, "/usr/bin/env", [
        ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
        command,
        ...args,
      ]);
    },
    openDesktop: (id, options) => base.openDesktop(id, options),
    startDesktop: (id) => base.startDesktop(id),
    running: (id) => base.running(id),
    desktopRunning: (id) => base.desktopRunning(id),
    keepAwake: (id) => base.keepAwake(id),
    outdated: () => base.outdated(),
    sync: (id) => base.sync(id),
    restart: (id) => base.restart(id),
    remove: (id) => base.remove(id),
    close: () => base.close(),
  };
}
