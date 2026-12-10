import { Effect } from "effect";
import { z } from "zod";

const ContainerInfo = z.tuple([
  z.object({
    Id: z.string(),
    Config: z.object({ Labels: z.record(z.string(), z.string()) }),
    HostConfig: z.object({ RestartPolicy: z.object({ Name: z.string() }) }),
    State: z.object({
      Running: z.boolean(),
      Restarting: z.boolean(),
      Pid: z.number(),
    }),
  }),
]);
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
import { dockerModelBridge } from "./docker-model-bridge";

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

export async function dockerSmokeMachines(
  image = "station-session-smoke:local",
) {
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
  if (!/^station-smoke-[0-9a-f-]{36}$/.test(prefix)) {
    throw new Error("Invalid disposable resource label");
  }
  const containers = new Map<string, string>();
  const bridges = new Map<string, { close(): void }>();
  let modelOrigin: string | undefined;
  const fences: Array<{ container: string; pid: number; generation: string }> =
    [];
  const booted: Array<string> = [];
  async function remove(id: string) {
    const container = containers.get(id);
    if (!container) {
      return;
    }
    bridges.get(id)?.close();
    bridges.delete(id);
    await docker("rm", "--force", "--volumes", container);
    containers.delete(id);
  }
  const machines: WorkspaceMachines = {
    kind: "disposable-docker-smoke",
    fenceSessionWriters: (id, control, generation) =>
      Effect.tryPromise({
        try: async () => {
          const container = containers.get(id);
          if (!container) {
            throw new Error("Unknown disposable guest");
          }
          const before = ContainerInfo.parse(
            JSON.parse(await docker("inspect", container)),
          );
          if (
            before[0]?.Id !== container ||
            before[0]?.Config?.Labels?.["station.smoke"] !== prefix ||
            before[0]?.HostConfig?.RestartPolicy?.Name !== "no"
          ) {
            throw new Error(
              "Refusing to fence a guest not owned by this invocation",
            );
          }
          await docker(
            "exec",
            container,
            "python3",
            "-c",
            String.raw`
import os,sys,fcntl
control,generation=sys.argv[1:]
os.makedirs(control,mode=0o700,exist_ok=True)
with open(control+'/lock','a') as lock:
 fcntl.flock(lock,fcntl.LOCK_EX)
 with open(control+'/generation','w') as state:
  state.write(generation); state.flush(); os.fsync(state.fileno())
`,
            control,
            generation,
          );
          await docker("stop", "--time", "1", container);
          const stopped = ContainerInfo.parse(
            JSON.parse(await docker("inspect", container)),
          );
          if (
            stopped[0]?.Id !== container ||
            stopped[0]?.State?.Running !== false ||
            stopped[0]?.State?.Pid !== 0 ||
            stopped[0]?.State?.Restarting !== false
          ) {
            throw new Error(
              "Previous guest writer termination was not verified",
            );
          }
          fences.push({ container, pid: stopped[0].State.Pid, generation });
          bridges.get(id)?.close();
          bridges.delete(id);
          await docker("start", container);
          const current = await docker(
            "exec",
            container,
            "python3",
            "-c",
            "import sys; print(open(sys.argv[1]+'/generation').read())",
            control,
          );
          if (current !== generation) {
            throw new Error("Guest generation was not preserved");
          }
          if (modelOrigin) {
            bridges.set(id, await dockerModelBridge(container, modelOrigin));
          }
        },
        catch: (cause) =>
          new WorkspaceStopFailed({
            message: "Disposable guest writer fencing failed",
            cause,
          }),
      }),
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
          const container = await docker(
            "create",
            "--pull",
            "never",
            "--name",
            name,
            "--label",
            `station.smoke=${prefix}`,
            "--network",
            "none",
            "--no-healthcheck",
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
          containers.set(id, container);
          booted.push(name);
          try {
            await docker("start", container);
            const install = Bun.spawn(
              [
                "docker",
                "exec",
                "-i",
                container,
                "/bin/sh",
                "-c",
                "umask 077; cat > /workspace/.smoke-pi-env && chmod 700 /workspace/.smoke-pi-env",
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
            await docker("exec", container, "/usr/local/bin/axon", "version");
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
                  container,
                  "--format",
                  "{{.State.Running}}",
                ).catch(() => "false")) === "true",
            ),
            desktopReady: Effect.void,
            stream: (command, args) =>
              Effect.tryPromise({
                try: async () => {
                  if (containers.get(id) !== container) {
                    throw new Error("Disposable machine is closed");
                  }
                  const child = Bun.spawn(
                    [
                      "docker",
                      "exec",
                      "-i",
                      container,
                      command === GUEST_DAEMON
                        ? "/workspace/.smoke-pi-env"
                        : command,
                      ...args,
                    ],
                    {
                      stdin: "pipe",
                      stdout: "pipe",
                      stderr: "pipe",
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
                          throw new Error(
                            `Disposable guest stream failed: ${await new Response(child.stderr).text()}`,
                          );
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
    fences,
    modelOrigin(origin: string) {
      modelOrigin = origin;
    },
    async sessionCapabilities() {
      const container = containers.values().next().value;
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
