# CLI session integration

`createSessionService(options)` from `src/sessions` connects remote Axon sessions to the moved `src/workspaces` service. It installs no routes.

## Connect the parent router

Supply `workspaces` from `createWorkspaceService`, a `FileSessionStore`, a guest-reachable `relayOrigin`, and an operator-owned `resolveRoute(routeId)`.
Create and durably publish the metadata directory before accepting sessions.
The resolver returns `SessionModelUpstream`: `endpoint`, `bearer`, `models`, `model`, `thinking`, and exact allowed POST `paths`.
For Soma v2, use the service origin as `endpoint`, qualified model IDs such as `local/m`, and `/v1/stream` as the POST path.
Application model routes default to `/v1/stream`.
Upstream credentials remain on Station. Guests receive only random, revocable workspace-scoped relay credentials through Axon's hello handshake.

The parent must authenticate the separate CLI credential and verify ownership and dedicated CLI workspace kind before calling these handlers.
Workspace IDs aren't authorization. Enforce one Station writer per workspace, including across processes.
Do not expose bot, job, credential, or generic execution endpoints to CLI callers.

| Parent route | Handler signature |
| --- | --- |
| `PUT /v1/workspaces/:id/session` | `upload(id: string, request: Request): Promise<Response>` |
| `GET /v1/workspaces/:id/session/export` | `export(id: string, request: Request): Promise<Response>` |
| `GET /v1/workspaces/:id/session/rpc` | After upgrade: `attach(id: string, socket: SessionSocket): { receive(message: string \| Uint8Array): Promise<void>; detach(): void }` |
| `GET` or `POST /v1/workspaces/:id/session/model/PATH` | `model(id: string, path: string, request: Request): Promise<Response>` |

The model route uses its **guest relay bearer**, not the CLI credential. Preserve the leading slash in `path`.
The handler checks the bearer, workspace, exact configured POST path, and requested model against the approved models.
For Soma v2 streams, it validates `upstream` plus nested `request.model`; other configured POST paths use top-level `model`.
Authenticated GET discovery supports only `/v1/upstreams` and `/v1/info?upstream=APPROVED_UPSTREAM`.
Replace `APPROVED_UPSTREAM` with an upstream from the configured qualified model IDs.
Discovery filters out unapproved upstreams and models; extra query parameters are rejected.
The relay forwards only JSON and the host-owned upstream bearer, preserving the `Soma-Protocol` response header.
Redirects, arbitrary origins, and guest-supplied headers aren't forwarded.
Model requests are limited to 8 MiB, responses to 64 MiB, and upstream calls to 120 seconds. Streaming responses retain backpressure.

`SessionSocket` supplies `send(text): boolean`, `close(code, reason): void`, and `bufferedAmount: number`.
Adapt the server's send return value to a boolean indicating accepted delivery, including accepted backpressure.
Set the server's WebSocket frame bound to 64 MiB. Forward text messages to `receive` and socket termination to `detach`.
Input processing is serialized, with at most 256 queued messages. Queued input and buffered output are each bounded to 64 MiB.
Binary messages close the attachment; excessive stream fragmentation is rejected.
A disconnect never closes guest stdin or releases the workspace hold. Only one controller can attach.

## Upload and export

Upload JSON is `{ "requestId": "UNIQUE_ID", "routeId": "APPROVED_ROUTE", "bundle": BUNDLE }`.
Replace `UNIQUE_ID` with a stable operation ID and `APPROVED_ROUTE` with an operator-approved route ID.
`BUNDLE` has these fields:

- `version`: `1`.
- `repo`: canonical absolute guest repository path.
- `cwd`: canonical absolute guest working path inside `repo`.
- `ref`: full bundled Git ref.
- `commit`: expected Git object ID.
- `git`: `{ "size": NUMBER, "sha256": "LOWERCASE_HEX", "data": "BASE64" }`.
- `sessions` and `resume`: optional session tar artifact and selected session ID, supplied together.

Both moved providers persist `/workspace`. Axon state uses `/workspace/.station-session`.
A checkout outside `/workspace` uses `/workspace/.station-checkout` with a guest symlink preserving its original absolute path.
Recovery recreates that symlink without overwriting conflicting guest files. Axon receives the original logical cwd through guest `PWD`.
Uploaded saved logs retain that cwd; no transcript rewriting is required. Checkouts must not overlap private session storage.
An alternate `persistentRoot` requires a matching provider mount.
Import refuses existing checkouts and unsafe archives. Failed imports remain preserved; don't automatically retry them.
Artifacts have a 256 MiB individual ceiling. HTTP upload and export JSON each default to a 64 MiB total ceiling, including base64.
`maxTransferBytes` changes the total ceiling, up to 720 MiB. Chunked uploads are bounded before JSON or base64 decoding.

Upload returns a `SessionRecord`, without model credentials. Identical retries reuse it; changed request IDs or content return `409`.
Export returns `BUNDLE`, waits for the root turn, fences writers, snapshots dirty and untracked files, and reopens the saved conversation.
Existing attachments close and must reconnect. Request cancellation cancels the settlement wait, not accepted guest work.
Errors return `{ "error": "CODE" }`: invalid input is `400`, oversized transfer `413`, conflict or recovery-required `409`, and unavailable operations `503`.
Neither export nor disposal deletes the workspace. After confirmed local application, the parent calls `disposeWorkspace(id): Promise<void>`, removes the workspace, then calls `FileSessionStore.remove(id): Promise<void>`.
Keep the ownership record until that sequence succeeds. Failed deletion retains metadata and files; don't treat it as successful release.

## Fence, restore, and dispose

Disposing a workspace without session metadata or an active session driver doesn't execute guest fencing.
Saved sessions still require fencing; failures retain their metadata and workspace holds.

The guest needs Python 3.9+, Git, and Axon v1 RPC.
By default, it also needs a writable delegated cgroup v2 directory with `cgroup.kill`.
The default directory is `/sys/fs/cgroup/station-session`; `cgroup` can select another delegated guest directory.
Only dedicated CLI guests can use this fixed session cgroup. Axon and its tools inherit membership.
Fencing rotates a guest generation under a lock, kills all members, and waits for `populated 0`.
Delayed launchers from older generations cannot join or execute after recovery. Missing delegation fails closed.
The service never substitutes host execution. RPC uses a clean guest environment, discards stderr, and keeps stdin independent of sockets.

A provider can instead implement optional `Workspaces.fenceSessionWriters(workspace, control, generation)`.
`MachineWorkspaces` and the application workspace wrapper preserve this capability.
Before returning, the implementation must:

- Rotate `control/generation` under `control/lock`, using the same guest lock as command and RPC launchers.
- Stop every previous guest writer, including descendants and machines left by earlier Station processes.
- Verify termination against an immutable machine identity before restarting execution.
- Preserve the checkout, saved session, and generation files when restarting the guest.
- Reject uncertain stop outcomes and prevent delayed old launchers from executing after restart.

Only this explicit capability replaces cgroup membership. Generation validation remains mandatory for both commands and RPC launches.
A failed capability call revokes launch permission and never falls back to another mechanism.
Providers must resolve previous machine incarnations independently of Station's in-memory workspace map.
Neither production provider currently implements this capability; their default cgroup requirement remains unchanged.

Call `restore(): Promise<RestoreResult[]>` before accepting traffic. It enumerates stored records, acquires holds, fences old writers, and resumes saved sessions.
Each result contains `workspace` and either `record` or an error code. Failed imports and unsaved conversations aren't replayed or replaced.
Holds remain during detachment and failed recovery, preserving files for inspection. Use `recover(id): Promise<SessionRecord>` to retry recovery after correcting a failure.
Call `dispose(): Promise<void>` during shutdown. It stops admissions, cancels export waits, drains accepted operations, fences writers, syncs disks, revokes relay grants, and releases successful holds.
Disposal rejects if fencing or persistence fails; failed workspace holds remain retained. You can retry disposal after correcting the failure.
It never removes machines or session metadata.

Clients use Axon v1 object frames: hello with only `{ "version": 1 }`, then `history_page` until `has_more:false` before new work.
Supported methods are `state`, `models`, `history_page`, `tool_result`, `prompt`, `continue`, `answer`, `dismiss`, `back`, `abort`, `preview_result`, and `client_tool_result`.
`shutdown` detaches. Configuration replacement, route changes, host command passthrough, rescue handoff, and port previews aren't supported.
Recovery never repeats a prompt, answer, tool, or uncertain operation. Clients must reconcile Axon state and history before retrying.

Run `bun test src/sessions`. Fixtures cover transfers, scoped relay authorization, bounded adapters, restoration, and guest transport behavior.
Real provider cgroup delegation, live Soma, and glia interoperability require separately approved integration testing; fixtures don't verify them.

## Local acceptance status

Run `bun src/testing/http-smoke.ts` for the isolated Docker HTTP smoke.
Run `bun src/testing/http-smoke.ts --suite` for the suite with an isolated home and environment.
See [smoke evidence](../src/testing/SMOKE-EVIDENCE.md) for verified behavior and remaining acceptance blockers.

Build the disposable session image before running the smoke:

```sh
docker build --pull=false -t station-session-smoke:local -f src/testing/Dockerfile .
STATION_DOCKER_SESSION_TEST=1 bun test src/testing/http-smoke.test.ts
```

The restricted Docker fixture verifies upload, real Axon RPC attach, detached guest tool execution, reconnect, and export.
Export restores dirty tracked files, untracked files, and a saved conversation that reopens with the same session ID.
Its explicit fence capability stops and verifies a test-owned container, then restarts its private writable layer.
A separate probe verifies termination of an escaped descendant and rejection of a stale launcher.
Guests remain networkless; a test-only stdio bridge reaches Station's model HTTP route.
The smoke uses a scripted local model endpoint, not a real model service.

The Microsandbox provider's stop implementation suppresses sandbox stop errors.
`Workspaces.restart()` therefore isn't proof that an old writer has stopped, especially after Station loses in-memory workspace state.
Don't replace cgroup fencing with that call alone.
Provider-based fencing requires an acknowledged stop and verification that the previous machine incarnation cannot execute before recovery.
No production provider restart fallback is implemented. The disposable Docker capability doesn't establish production crash-recovery guarantees.
