# Disposable remote-session evidence

## Verdict

Full HTTP remote-session acceptance passes with real guest Axon and a scripted local Soma endpoint.
The Docker adapter uses verified whole-container termination, not fabricated cgroup delegation or host execution.
Microsandbox and Railway session fencing remain unverified; neither provider opts into the new capability.
No Axon or glia sources were changed.

## Reproduce

Run from the repository root:

```sh
docker build --pull=false -t station-session-smoke:local -f src/testing/Dockerfile .
bun src/testing/http-smoke.ts
STATION_DOCKER_SESSION_TEST=1 bun test src/testing/http-smoke.test.ts
bun src/testing/http-smoke.ts --suite
bun run check
```

The fixture image extends the existing local `crumble-axon-test:latest` image with Python and Git.
It doesn't download or replace Axon. Set `STATION_SMOKE_IMAGE` to select another compatible local image.
Set `STATION_TEST_AXON_BIN` to select the host binary used by the isolated CLI login check.
The integration test is opt-in; ordinary checks don't create containers or contact providers.

## Check results

- Opt-in Docker integration: **1 pass, 0 fail**, 15.83 seconds.
- Isolated suite: **206 pass, 44 skip, 0 fail**, 555 assertions, 2.13 seconds.
- Full `bun run check`: lint, comment lint, formatting, typecheck, and tests pass.
- The full check's suite: **206 pass, 44 skip, 0 fail**, 555 assertions, 2.51 seconds.
- The opt-in Docker test runs separately; other skips cover VM, desktop, and verified RAM-storage integration.
- Post-run `docker ps --all --filter label=station.smoke` returned no containers.

An initial concurrent check encountered a temporary JSON file created by the isolated suite during formatting validation.
The serial full check passed after the suite removed its temporary files. No unrelated formatting changes were made.

## Verified behavior

The harness serves production `createApp` on a real loopback HTTP listener with a temporary SQLite registry.
Only the workspace provider and model service are test-owned substitutes.

The test asserts these outcomes:

- HTTP authentication and cross-caller isolation.
- Registration without boot, binary ranged files, and guest exec cwd, environment, and exit status.
- A real Axon coding job writes inside its disposable guest.
- Idempotent submissions and durable server-sent event replay.
- Session upload imports a real Git bundle and returns HTTP `200` with a confirmed Axon session ID.
- WebSocket attach completes Axon hello and history synchronization.
- A prompt executes a guest tool while no controller socket is attached.
- Reconnect finds the same session and saved conversation without replaying the prompt.
- Export returns HTTP `200`, a Git bundle, and a real saved Axon transcript.
- Fetching the exported ref restores both a dirty tracked file and an untracked proof file.
- Reconnect after export resumes the same session and history.
- Deletion and repeated deletion return HTTP `204`.

A separate guest launches a detached descendant that ignores `SIGTERM` and repeatedly writes a counter.
A new `WorkspaceSessionGuest`, without the old session object's in-memory generations, fences that writer.
The counter survives restart but stops changing. A delayed launcher using the old generation fails without creating its marker.

Each fence records the immutable container ID, verified PID `0`, and a fresh generation.
A successful run verifies four fences before shutdown; shutdown fences the remaining session again.

## Findings and regressions

Full execution exposed defects that shallow fixtures hadn't caught:

1. `createApp` cloned the HTTP request before calling Bun's WebSocket upgrade.
   Bun rejected the clone with HTTP `426`. Upgrade now receives the original request.
2. The wire schema rejected numeric notification `request_id` values and completed operations with `error: null`.
   Both are emitted by the real guest Axon binary and now survive decoding.
3. The model relay lacked Soma v2 discovery, nested model validation, and the `Soma-Protocol` response header.
   It now limits discovery to approved upstreams and models, validates the actual stream model, and preserves that header.
   Model routes default to `/v1/stream`; explicitly configured legacy POST paths remain supported.

Controlled reversions proved regression sensitivity:

- Passing the cloned upgrade request makes the real-listener regression fail with `HTTP WebSocket upgrade failed`.
- Restoring the previous wire schema makes both new notification regressions fail with schema errors.
- Restoring the fixes makes the targeted suite pass.

The provider failure regression verifies that a failed fence revokes permission for both commands and RPC launchers.
The full Docker integration exercises the production HTTP router, actual Axon RPC, Git export, and actual process termination.

## Tested versions

| Component     | Version                                                                   |
| ------------- | ------------------------------------------------------------------------- |
| Bun           | `1.4.4`, revision `38afee6c8`                                             |
| Host Axon     | `axon @ bb4dde9` initially; `axon @ 211e4c6` on the final smoke rerun     |
| Guest Axon    | `axon @ 2c37239`                                                          |
| Guest Python  | `3.13.5`                                                                  |
| Fixture image | `sha256:d1d0ef4cffca46eec75b4eceb423005ba637cb8b030643a7b2271a235d92c670` |

Axon revisions are binary-reported versions, not independently verified source checkouts.
The host binary changed externally between runs; this change doesn't install or edit either Axon binary.
The different host and guest revisions don't establish same-version compatibility.
The real remote-session process is the guest binary; the host binary is used for the isolated login and job checks.

## Isolation and fencing

Every invocation creates a new home, XDG directories, temporary directory, registry, projects, and random Docker resource label.
The child receives an environment allowlist. Bun dotenv loading and system/global Git configuration are disabled.
Real credentials, cloud configuration, existing Axon configuration, VM opt-ins, and Docker context overrides aren't forwarded.

Containers are newly created, nonprivileged, UID/GID `1000`, capability-free, and protected by `no-new-privileges`.
They have no network, bind mounts, host cgroup mounts, or named volumes.
CPU, memory, process count, and temporary storage are bounded.
The private writable layer preserves `/workspace` and the generation control files across a stop/start of the same container.
It is deleted after the test. Provider sync is intentionally a no-op; this is not a durability test.

The adapter checks container ownership and disables automatic restarts.
It rotates the generation under the guest launcher lock before stopping the immutable container ID.
It requires an acknowledged stop and verifies `Running: false`, `Restarting: false`, and PID `0` before restarting.
Generation checks reject delayed old launchers after restart.
An unsuccessful fence never enables new session work, and doesn't fall back to cgroups or host execution.

A test-only stdio bridge carries guest loopback HTTP requests to Station's real HTTP model route.
It forwards only model-route paths, never arbitrary host URLs or generic workspace APIs.
The guest stays networkless. Model credentials are disposable, and no real model service is contacted.
The bridge buffers test model responses; it isn't a production networking implementation.

Cleanup targets only the invocation's exact random label, including after failure.
No existing machine, volume, checkpoint, deployed service, or cloud resource is adopted or changed.

## Remaining limits

The optional `fenceSessionWriters` capability is available through `MachineWorkspaces` and the application workspace wrapper.
Its contract requires verified termination, generation rotation, preserved files, and fencing of prior Station incarnations.
It isn't implemented by the production providers.
`Workspaces.restart()` is still not an acceptable substitute: it can miss machines absent from memory, and Microsandbox stop suppresses errors.
Without a checked provider capability, delegated guest cgroup v2 remains mandatory and fails closed when unavailable.

The smoke doesn't prove production provider recovery after a Station process crash, VM durability, desktop behavior, glia interoperability, or real-model behavior.
It proves real Axon remote sessions and writer fencing in fresh, restricted Docker guests.
