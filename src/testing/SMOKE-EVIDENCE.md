# Disposable smoke evidence

## Verdict

The HTTP smoke passes. Full CLI session acceptance remains **blocked**, not passed.
The no-record disposal regression is fixed in commit `6b6f357738aed5066da1b1d1f18c510e78663dec`.
Previously, deletion required guest fencing even for workspaces without a session.
Deletion and repeated deletion now both return `204` in the real router.

## Reproduce

Run from the repository root:

```sh
bun src/testing/http-smoke.ts
bun src/testing/http-smoke.ts --suite
bun run check
```

Verified results:

- HTTP smoke: exit `0`; workspace deletion and retry return `204`.
- Isolated suite: **186 pass, 40 skip, 0 fail**, 497 assertions, 1.78 seconds.
- Full project check: lint, comment lint, formatting, typecheck, and tests pass.
- Latest full check's test run: **188 pass, 40 skip, 0 fail**, 506 assertions, 2.52 seconds.
- All 40 skips belong to the opt-in Microsandbox VM suite; no live provider tests ran.

The new no-record regression test failed before the fix with `Unused workspace must not require guest fencing`.
It passes after the fix.
A separate regression verifies that a saved session's metadata survives failed fencing.

## Tested versions

| Component           | Version                                                                   |
| ------------------- | ------------------------------------------------------------------------- |
| Bun                 | `1.4.4`, revision `38afee6c8`                                             |
| Host Axon           | `axon @ bb4dde9`                                                          |
| Host binary SHA-256 | `43100d4fca9831a432d54748edcc591f23a44bd1a26e066007d9f727c93729c1`        |
| Guest Axon          | `axon @ 2c37239`                                                          |
| Docker image        | `sha256:d07a888c2edc343b3e612a4f94f9cecf6207e0b97582bdad6c0cee862655c269` |

The final check and HTTP rerun used Station HEAD `4849c56` plus this harness and documentation change.
Concurrent commits added unrelated job regression tests between the isolated suite and final check, explaining the count difference.

Axon revisions are binary-reported versions, not independently verified source checkouts.
The different host and guest versions don't establish same-version compatibility.
No Axon, glia, or bot sources were changed.

## Verified HTTP behavior

The harness serves production `createApp` on a real loopback listener with a temporary SQLite registry.
It substitutes only a disposable Docker workspace provider and a scripted local Soma endpoint.
No real model service is contacted.

Verified behavior includes:

- Real host Axon CLI login against the scripted local endpoint.
- Authentication and cross-caller isolation.
- Registration without machine boot.
- Binary writes and ranged reads.
- Guest execution with cwd, environment overlay, and exit code `17`.
- A real Axon coding job writes `axon-guest` inside the disposable guest.
- Idempotent job submission and durable event replay.
- CLI workspace registration and export rejection without a saved session: `409`, `recovery_required`.
- Workspace deletion and repeated deletion: `204`.

These are HTTP smoke results, not successful CLI remote-session acceptance.

## Session acceptance blockers

The newly created guest reports:

```text
/sys/fs/cgroup/cgroup.controllers exists
/sys/fs/cgroup/station-session/cgroup.kill missing
/sys/fs/cgroup not-writable
/run not-writable
/usr/bin/python3 missing
```

`WorkspaceSessionGuest.stopRpc` requires Python and delegated cgroup v2 fencing before import, including a normal first start.
A different image could supply Python but wouldn't create secure cgroup delegation under these container restrictions.
No privileged container, writable host cgroup mount, fabricated fence, or host-execution fallback was used.

Source review also found that `MicrosandboxMachine.stop` suppresses errors from `sandbox.stop()`.
`MachineWorkspaces.restart()` only stops an in-memory workspace; absent entries produce a no-op.
Neither behavior proves that a machine left by a previous Station process has stopped.
Replacing session fencing with this restart call would risk concurrent writers, so no fallback was added.
A safe provider fallback needs a verified previous-incarnation fence, including after Station restart, before launching recovery.
Provider implementation changes are outside the requested session/testing/docs scope.

Real CLI session `PUT`, successful WebSocket attach/detach/reconnect, and export remain **unverified**.
The harness doesn't attempt a session upload or claim fixture session tests prove real-guest behavior.
Production provider provisioning, VM durability, and desktop behavior also remain unverified.

## Resource isolation

The child receives an environment allowlist with a new home, XDG directories, and temporary directory under `src/testing`.
Bun dotenv loading and system/global Git configuration are disabled.
Cloud credentials, existing Axon configuration, VM opt-in variables, and Docker context overrides aren't forwarded.

The harness uses an existing local image but creates a new container; it never adopts an existing machine or disk.
Containers have unique random labels, no network, no bind mounts, no named volumes, and no added capabilities.
They use UID/GID `1000`, a read-only root filesystem, bounded tmpfs storage, and `no-new-privileges`.
Workspace persistence is disposable tmpfs; provider sync is intentionally a no-op.

The initial verified run created only `station-smoke-adf6adbe-7630-438a-b2c7-8a6a161fcc51-0`.
The final rerun created only `station-smoke-47a02377-6634-4ea7-ae2c-78686829f3eb-0`.
Cleanup targets the invocation's exact random label and removes its containers and volumes, including after failure.
The post-run query for that exact label returned no containers.
No existing machines, disks, checkpoints, or cloud resources were used.
