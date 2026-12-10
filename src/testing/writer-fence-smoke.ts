import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { WorkspaceSessionGuest, RPC_SCRIPT } from "../sessions/guest";
import type { Workspaces } from "../workspaces/workspace";

export async function writerFenceSmoke(
  workspaces: Workspaces,
  generations: Array<{ generation: string }>,
) {
  const id = "smoke-fence-probe";
  const release = workspaces.keepAwake(id);
  const old = new WorkspaceSessionGuest(workspaces);
  const replacement = new WorkspaceSessionGuest(workspaces);
  try {
    await old.stopRpc(id);
    const generation = generations.at(-1)?.generation;
    assert(generation);
    await old.run(
      id,
      [
        "python3",
        "-c",
        String.raw`
import subprocess,sys,time,os
script="import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); i=0\nwhile True:\n i+=1; open('/workspace/old-writer','w').write(str(i)); time.sleep(.02)"
subprocess.Popen([sys.executable,'-c',script],start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
while not os.path.isfile('/workspace/old-writer'): time.sleep(.01)
print('started')
`,
      ],
      "",
    );
    const read = () =>
      replacement.run(
        id,
        ["python3", "-c", "print(open('/workspace/old-writer').read())"],
        "",
      );
    await replacement.stopRpc(id);
    const snapshot = await read();
    await Bun.sleep(100);
    assert.equal(
      await read(),
      snapshot,
      "Previous detached writer survived fencing",
    );
    assert.notEqual(generations.at(-1)?.generation, generation);
    const control =
      "/run/station-session/" +
      createHash("sha256")
        .update("/sys/fs/cgroup/station-session")
        .digest("hex");
    const delayed = await Effect.runPromise(
      workspaces.openStream(id, "python3", [
        "-c",
        RPC_SCRIPT,
        JSON.stringify({
          control,
          generation,
          argv: [
            "python3",
            "-c",
            "open('/workspace/stale-launch','w').write('unsafe')",
          ],
          cwd: "/workspace",
          env: {},
        }),
      ]),
    );
    let rejected = false;
    try {
      await Array.fromAsync(delayed.output);
    } catch (error) {
      assert.match(String(error), /stale writer generation/);
      rejected = true;
    } finally {
      await delayed.close();
    }
    assert(rejected, "Delayed launcher was not rejected");
    assert.equal(
      await replacement.run(
        id,
        [
          "python3",
          "-c",
          "import os; print(os.path.exists('/workspace/stale-launch'))",
        ],
        "",
      ),
      "False\n",
    );
    return {
      previousDetachedWriterStopped: true,
      staleLauncherRejected: true,
      checkoutPreserved: true,
    };
  } finally {
    release();
    await Effect.runPromise(workspaces.remove(id));
  }
}
