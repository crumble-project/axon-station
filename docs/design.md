# Axon Station: proposed boundary

Station is a separate TypeScript service that starts the Axon binary.

**Station runs the machine and the work. The caller owns the reason for running it.** Crumble assigns coding jobs and desktop jobs to a persistent workspace. The owner's Axon CLI moves a checkout and an interactive session to a separate Station workspace. Either can run without the other. They share machine provisioning, not a chat protocol.

## Who owns what

- **Station** owns workspace IDs, files and notes, checkpoints, idle holds, bot desktops and Axon processes. It persists job history, open questions, usage and results. Coding jobs can overlap; desktop jobs queue for the workspace's one keyboard.
- **Crumble** owns bots, bot chats, reporters, automations, the library, standing instructions, skills, memory and grants. It maps each bot to a stable workspace and each named job to a job ID and chat card. Chat runs on Pi. Station sees neither bot IDs nor chat records beyond the context Crumble chooses to send.
- **The CLI**, through glia, owns the local Git checkout, worktree names, session selection and bringing work home. A *remote session* is an interactive Axon conversation that outlives the laptop connection. It is not a Crumble job: it needs no reporter, job card or event consumer.

## The CLI remote

**Recommendation: put Station behind glia as an alternative to its Railway sandbox backend.** Axon's Run on menu already starts `glia start`, parses its ready line, then speaks Axon RPC over `glia rpc TASK`. Glia handles dirty-tree snapshots, session archives, local branch conflicts and verified downloads. Calling glia *from Station* would put those operations on the wrong computer. Making Axon call Station directly would implement them a second time.

Keep these promises when glia targets Station:

| Action | Result |
| --- | --- |
| Remote sandbox | The next prompt starts the move. Glia sends the checkout, including uncommitted and non-ignored untracked work, and the selected saved session if any. Preserve the session's working path inside the guest. Send the prompt once connected. |
| New remote worktree | Start at HEAD or an available branch tip, with a fresh session and no dirty files. Reserve the name locally without creating a local worktree yet. |
| Attach / Detach | Attach to the same remote Axon, not a new job. Detach drops the client, not the process. Preserve glia's fetch on remote-worktree detach. On reconnect, synchronize history and outstanding interaction before accepting input. |
| Come home / Bring home | Wait for the turn to finish. Glia verifies and applies the returned Git and session data to the original checkout or the reserved worktree. Only then release the remote. On divergence, failed transfer or failed apply, keep the remote and local work intact. |

**Separate approval for CLI work:** add Station URL and credentials and a Station transport in **glia** for start, bundle upload/download, RPC attach and release. Keep its local task index and existing Railway path. Station must hold the remote RPC process independently of each attaching socket; simply piping the socket to `axon rpc` would let disconnect close its input. After a restart, reopen saved conversation state, showing interruption rather than repeating an uncertain operation. No new Axon wire protocol or Run on command is required. In **Axon**, qualify glia-only features such as Rescue hand-off and port preview by availability (not part of this remote), update docs and test the existing menu and unattended `remote_worktree` tool against this backend. Keep the `remoteWorktrees` opt-in and `AXON_REMOTE` guard against nested launches.

**If the owner means remote tools only:** leave the model, session log and tool loop on the laptop. Connect Axon's `internal/guest` command bridge to `axon guest` in W via an authenticated stream instead. A disconnect fails an in-flight call with unknown outcome. There is no detached agent to attach to; omit remote-session RPC and session transfer. Checkout import/export is still useful if work must come home. Do not build both readings now.

## HTTP contract

Proposed paths below use `W = /v1/workspaces/:id`, `J = /v1/jobs/:id`. IDs are opaque and are not authorization. Crumble and glia authenticate separately. Bind every resource to its creating caller; a CLI token cannot read a bot workspace, job, event stream or credential route.

- `PUT W` — register/update desired machine settings without booting; Crumble may supply proxy setup, glia may request a CLI workspace.
- `GET W` — inspect machine, desktop and control state without waking it.
- `POST W/restart` — stop the machine, retaining files for next use.
- `DELETE W` — stop work and remove its state and disk; safe to retry after bot deletion or a confirmed return home.
- `POST W/exec` — run in guest with cwd, env overlay and deadline; stream bounded output and exit status.
- `POST W/files` — Pi file operations in guest: binary/ranged and text reads, write, append, edit, metadata, canonical paths and directories.
- `PUT W/desktop/control` — take control or hand it back; Station enforces the change on existing connections too.
- `GET W/desktop/view` — private WebSocket carrying filtered RFB; passive viewing neither boots nor holds the desktop.
- `GET W/desktop/screenshot` — capture an already running desktop for chat, or refuse if unsafe.
- `PUT W/session` — import the verified checkout/session bundle inside the guest, select the CLI user's model route and start Axon once.
- `GET W/session/rpc` — authenticated WebSocket upgrade carrying existing Axon RPC frames; one controlling attachment.
- `GET W/session/export` — fetch a consistent Git and session snapshot for detach or return; never deletes the remote.
- `PUT J` — durably accept workspace ID, kind, task, context and model access; identical retry returns the same job.
- `POST J/messages` — send a follow-up assignment and its current context.
- `POST J/answers` — answer this open question with current context; first answer wins.
- `POST J/stop` — stop queued or running work and dismiss its question.
- `GET J` — return status, question and cumulative usage; `GET J/history` pages redacted steps and replies.
- `GET /v1/events?after=CURSOR` — replay ordered job and desktop-control events for Crumble, then follow live over SSE.

### Commands, questions and reports

Pi and automation scripts use the same W as jobs. A shell alone loses ranged file reads, safe library copies, cancellation and script output. Keep the `ExecutionEnv` adapter and schedule/run history in Crumble; Station holds the machine during use and schedules persistence after mutations. Cancel on timeout or disconnect. Never substitute a host shell or blindly retry a command. If Station is down, ordinary chat continues without optional workspace notes; machine tools and script runs fail visibly.

Crumble reserves the job mapping before starting it. Station commits each state change with its replayable event: status, question with ID/options, report, failure or cumulative usage by model. Include job and assignment IDs. Crumble updates the card and usage or records pending chat delivery before advancing its cursor. Route a question to the originating reporter first and keep it answerable by the owner. Submit a report to Pi once per delivery ID; settle the delegation after its report turns finish.

After a Crumble restart, retry uncertain submissions by request ID and replay from the saved cursor. After a Station restart, restore accepted work, questions, stop markers and the Axon conversation. Reject stale answers and late results from stopped assignments. Report an interrupted shell or browser action rather than replaying it. No broker or webhook is needed.

## What can cross back to Crumble

**A CLI session makes zero calls to Crumble.** Its model must be reachable from Station while the laptop is asleep. Select an operator-approved Soma endpoint and a separately revocable model credential for that session; never upload the laptop's provider store. Glia's Railway private service reference and a laptop loopback URL are not portable addresses. For Crumble jobs the same model setting points to a privately served version of Crumble's Soma bridge, restricted to the job and selected model. Keep access secrets out of Git bundles, exported sessions and tool environments; use a host-side model relay if the Axon process runs inside the guest.

Crumble pushes standing instructions, memory, skill descriptions, selected model and bounded chat background with the start, follow-up or answer. Station applies the snapshot between operations, adds workspace notes, and reuses it on recovery. Changes take effect on the next message, not halfway through a turn. This removes the context callback.

There are **two protocol endpoints and two private operations**, only when configured. Bind them to the caller's approved origins and workspace/job; never follow an arbitrary URL from a prompt or checkout.

- **MCP (`/station/jobs/:id/mcp`):** expose permitted skill and library operations, plus opted-in external MCP tools for coding jobs only. Axon host sessions already take a URL and bearer via `set_mcp_servers`. Crumble filters the list and rechecks grants on every call; upstream tokens stay there. This replaces the custom tool dispatcher on the wire, not Crumble's authorization. No chat delegation or login values through MCP.
- **Soma (configured `/v1` base):** speak Axon's existing inference protocol. Crumble jobs use its bridge or approved Soma route; CLI sessions use the owner's route. Failure pauses or fails inference, never switches accounts.
- **`GET /station/workspaces/:id/egress` (upgrade):** Crumble pushes public CA, placeholder env and Git/signing helper config with `PUT W` and updates it when grants change. No setup callback. Station binds the guest proxy connection to W and relays it over an authenticated HTTP upgrade to Crumble. Without this option a CLI machine has normal guest networking and no Crumble placeholders, signing identity or proxy.
- **`POST /station/jobs/:id/login-field` (desktop jobs only):** Station verifies the live HTTPS page, browser target and field. Crumble checks the active job, grant and host and resolves one field at time of use. Station rechecks the target before typing. Never return the value to the model. A one-time code or password cannot safely be a prompt snapshot or an MCP result.

**Why keep the egress stream?** Moving interception and secrets to Station would move owner identity management or duplicate the grant store. Letting Station intercept and fetch tokens on demand would put live tokens, a TLS authority and audit duties on both sides. Relaying costs one network hop and depends on Crumble for proxied traffic. In return, Crumble keeps the existing host checks, substitution, GitHub token selection, response scrubbing, signing keys and use records together. Station owns the guest listener and provider tunnel. Fail closed for a configured proxy; this is not a blanket egress firewall.

**Why proxy the viewer?** Direct browser access would give Station another public sign-in surface. Keep owner authorization and single-use viewer tickets in Crumble. Station gates owner input, pauses computer use on takeover, and owns encrypted password redaction records and browser-instance marks. Persist protection before typing and check it on subsequent model screenshots and history, even after restart.

## Access and deployment

Start with the existing Compose host: a private Station service, pinned Axon binary, its own state volume and machine credentials. Move KVM device/group or Railway credentials with the machines. Neither service requires the other to start. Publish Station **only on host loopback** for an SSH local forward from the owner's laptop. Use a restricted forwarding key and a revocable laptop bearer in local protected storage. Keep separate service credentials for Crumble requests and optional private callbacks. No guest receives a Station bearer. If the owner already uses a private VPN, private HTTPS there can replace SSH; don't expose plain HTTP on the internet.

Commit `883edd34` uses Authentik for **Crumble accounts** (native sign-in exchanges a one-use code) and Soma device sign-in for **model access**. Neither token is a Station credential. Requiring Crumble sign-in breaks standalone use; running another OIDC application is unnecessary for one laptop on a private link. Revisit Station-specific auth if the owner requires public ingress.

## Move order

1. Keep Pi chat and automations on their current workspace. Jobs can stay off. Preserve existing job panels and workspace IDs.
2. Move the machine parts of `workspaces/` (~4.4k lines) and `bot-desktop/` (~4.3k), their images and provider helpers. Extract job execution from `jobs/` (~1.6k) and `axon/` (~12k including chat and tests), not the chat runtime. Keep identity, upstream proxy/signing, model bridge and job presentation in Crumble. Build the HTTP adapters, durable results/cursor, glia transport and remote session lifecycle on disposable disks.
3. Prove a CLI move, detach, reattach and conflict-safe return **with Crumble stopped**. On both providers prove Pi, a script and Axon's guest tools see each other's files, not host files. The reference guest bridge defaults to local `axon guest` without an explicit relay. Test proxy/signing, takeover, password protection across restart, report replay and chat during a Station outage.
4. **Transfer production workspaces last.** Drain calls per workspace, close viewers, checkpoint and stop the old writer. Import the existing disk/checkpoint binding and re-encrypted fill records, not Crumble's full data volume. Verify known files before routing Pi, scripts, desktops and jobs together. On failure return the latest verified state to the old adapter with Station stopped. Never start a blank replacement or run two writers.

## Decisions for the owner

1. Whole remote session or remote tools only? Recommend the whole session behind glia, so closing the laptop does not stop work.
2. How should the laptop reach Station? Recommend an SSH forward and separate bearer unless an existing private VPN is preferred.
3. May Crumble stay on the proxied network and inference paths for its own jobs? Recommend yes to keep credential and provider authority together.
4. Must pre-move jobs accept new messages? Recommend draining/stopping them and retaining read-only panels rather than importing half-finished work.

Design evidence: static inspection of `bot@abff35fb`, auth change `883edd34`, Axon `906fa48` (`cmd/axon/interactive_remote.go`, `internal/rpc`, `internal/guest`, `docs/interface.md`) and glia `4e054f4` (`main.go`, `broker_rpc.go`, README). No live remote, model route or machine handoff was tested.
