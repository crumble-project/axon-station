import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { daemonPath } from "../workspaces/machine-workspaces";
import type {
  WorkspaceMachine,
  WorkspaceMachines,
} from "../workspaces/machine-workspaces";
import {
  WorkspaceBootFailed,
  WorkspaceRemoveFailed,
  WorkspaceStopFailed,
  WorkspaceStreamFailed,
} from "../workspaces/workspace-errors";
import { GUEST_DAEMON } from "../../workspace-image/guest";

async function docker(...args: Array<string>) {
  const child = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env["PATH"] ?? "" },
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (status !== 0) {
    throw new Error(`docker ${args[0]} failed (${status}): ${stderr}`);
  }
  return stdout.trim();
}

export async function removeSmokeContainers(prefix: string) {
  if (!/^station-smoke-[0-9a-f-]{36}$/.test(prefix)) {
    throw new Error("Invalid disposable resource label");
  }
  const ids = await docker(
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `label=station.smoke=${prefix}`,
  );
  for (const id of ids.split("\n").filter(Boolean)) {
    await docker("rm", "--force", "--volumes", id);
  }
}

export async function dockerSmokeMachines(image = "crumble-axon-test:latest") {
  await docker("info", "--format", "{{.ServerVersion}}");
  const imageId = await docker(
    "image",
    "inspect",
    image,
    "--format",
    "{{.Id}}",
  );
  const prefix =
    process.env["STATION_SMOKE_RESOURCE_LABEL"] ??
    `station-smoke-${randomUUID()}`;
  const containers = new Map<string, string>();
  const booted: Array<string> = [];
  async function remove(id: string) {
    const container = containers.get(id);
    if (!container) {
      return;
    }
    await docker("rm", "--force", "--volumes", container);
    containers.delete(id);
  }
  const machines: WorkspaceMachines = {
    kind: "disposable-docker-smoke",
    boot: (id, requestedImage, desktop, setup) =>
      Effect.tryPromise({
        try: async (): Promise<WorkspaceMachine> => {
          if (desktop || setup?.files.length || setup?.commands.length) {
            throw new Error(
              "Smoke adapter does not support desktops or credential setup",
            );
          }
          if (containers.has(id)) {
            throw new Error("Smoke adapter refuses to reuse a machine");
          }
          const name = `${prefix}-${booted.length}`;
          await docker(
            "create",
            "--pull",
            "never",
            "--name",
            name,
            "--label",
            `station.smoke=${prefix}`,
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--pids-limit",
            "128",
            "--memory",
            "512m",
            "--cpus",
            "1",
            "--user",
            "1000:1000",
            "--tmpfs",
            "/tmp:rw,exec,nosuid,size=64m,uid=1000,gid=1000",
            "--tmpfs",
            "/workspace:rw,exec,nosuid,size=64m,uid=1000,gid=1000",
            "--tmpfs",
            "/var/lib/crumble:rw,noexec,nosuid,size=1m,uid=1000,gid=1000",
            "--env",
            "HOME=/tmp",
            "--workdir",
            "/workspace",
            "--entrypoint",
            "/bin/sleep",
            imageId,
            "infinity",
          );
          containers.set(id, name);
          booted.push(name);
          try {
            await docker("start", name);
            const install = Bun.spawn(
              [
                "docker",
                "exec",
                "-i",
                name,
                "/bin/sh",
                "-c",
                "umask 077; cat > /tmp/pi-env && chmod 700 /tmp/pi-env",
              ],
              {
                stdin: Bun.file(daemonPath()),
                stdout: "ignore",
                stderr: "pipe",
                env: { PATH: process.env["PATH"] ?? "" },
              },
            );
            const installError = await new Response(install.stderr).text();
            if ((await install.exited) !== 0) {
              throw new Error(
                `Guest daemon installation failed: ${installError}`,
              );
            }
            await docker("exec", name, "/usr/local/bin/axon", "version");
          } catch (error) {
            await remove(id);
            throw error;
          }
          return {
            image: requestedImage,
            isAlive: Effect.promise(
              async () =>
                (await docker(
                  "inspect",
                  name,
                  "--format",
                  "{{.State.Running}}",
                ).catch(() => "false")) === "true",
            ),
            desktopReady: Effect.void,
            stream: (command, args) =>
              Effect.tryPromise({
                try: async () => {
                  if (containers.get(id) !== name) {
                    throw new Error("Disposable machine is closed");
                  }
                  const child = Bun.spawn(
                    [
                      "docker",
                      "exec",
                      "-i",
                      name,
                      command === GUEST_DAEMON ? "/tmp/pi-env" : command,
                      ...args,
                    ],
                    {
                      stdin: "pipe",
                      stdout: "pipe",
                      stderr: "ignore",
                      env: { PATH: process.env["PATH"] ?? "" },
                    },
                  );
                  return {
                    write: async (bytes: Uint8Array) => {
                      await child.stdin.write(bytes);
                      await child.stdin.flush();
                    },
                    end: async () => {
                      await child.stdin.end();
                    },
                    output: (async function* () {
                      try {
                        for await (const bytes of child.stdout) {
                          yield bytes;
                        }
                        if ((await child.exited) !== 0) {
                          throw new Error("Disposable guest stream failed");
                        }
                      } finally {
                        child.kill();
                      }
                    })(),
                  };
                },
                catch: (cause) =>
                  new WorkspaceStreamFailed({
                    message: "Disposable Docker stream failed",
                    cause,
                  }),
              }),
            sync: Effect.void,
            stop: Effect.tryPromise({
              try: () => remove(id),
              catch: (cause) =>
                new WorkspaceStopFailed({
                  message: "Disposable Docker cleanup failed",
                  cause,
                }),
            }),
          };
        },
        catch: (cause) =>
          new WorkspaceBootFailed({
            message: "Disposable Docker boot failed",
            cause,
          }),
      }),
    remove: (id) =>
      Effect.tryPromise({
        try: () => remove(id),
        catch: (cause) =>
          new WorkspaceRemoveFailed({
            message: "Disposable Docker cleanup failed",
            cause,
          }),
      }),
  };
  return {
    machines,
    imageId,
    booted,
    async sessionCapabilities() {
      const container = booted[0];
      if (!container) {
        throw new Error("Boot a disposable workspace before probing its guest");
      }
      return {
        axon: await docker("exec", container, "/usr/local/bin/axon", "version"),
        cgroup: await docker(
          "exec",
          container,
          "/bin/sh",
          "-c",
          String.raw`for p in /sys/fs/cgroup/cgroup.controllers /sys/fs/cgroup/station-session/cgroup.kill; do if test -f "$p"; then printf '%s exists\n' "$p"; else printf '%s missing\n' "$p"; fi; done; for p in /sys/fs/cgroup /run; do if test -w "$p"; then printf '%s writable\n' "$p"; else printf '%s not-writable\n' "$p"; fi; done; if test -x /usr/bin/python3; then /usr/bin/python3 --version; else printf '/usr/bin/python3 missing\n'; fi`,
        ),
      };
    },
    async close() {
      for (const id of containers.keys()) {
        await remove(id);
      }
    },
  };
}
