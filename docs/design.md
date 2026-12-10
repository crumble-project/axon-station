# Axon Station: proposed boundary

**Decision for approval:** Crumble decides *whose work this is and what it means in chat*. Station runs it. Move the coding job, desktop job and machine lifecycles together; leave owner identity, bot policy and secret resolution together in Crumble. No shared database, filesystem API into either host, or public Station URL.

## Ownership

| Crumble (Pi for chat) | Station (TypeScript host for Axon) |
| --- | --- |
| Owner, bot, bot chat, reporter, automation and schedule; authorizes every owner action | Opaque workspace ID: persistent files including workspace notes, machine, image, checkpoint, idle holds and bot desktop |
| Maps account + bot to one stable workspace ID; maps bot + kind + job name to job ID, chat card, originating submission and reporter | Opaque job ID: kind, workspace ID, pending work, Axon conversation, status, question, usage, history and undelivered results |
| Standing instructions, memory, skills, library, enabled MCP servers, model choices, credentials, GitHub identities, logins and password manager | Executes with the supplied context; owns computer use, taking control and protections around filled passwords |

Station need not recognize a bot ID. It **must** recognize a workspace as a durable identity shared by chat, scripts and jobs, not a fresh machine per prompt. Coding jobs may overlap; desktop jobs share one keyboard and queue per workspace. Job IDs survive individual assignments. Names, cards, and even the fact that a question has a reporter do not belong in Station.

## Private HTTP contract

`W` and `J` below are IDs minted by Crumble, never machine names, paths or proof of access. `W` abbreviates `/v1/workspaces/:workspace`, `J` abbreviates `/v1/jobs/:job`. These are proposed internal routes, not changes to the UI API.

**On Station, called by Crumble:**

- `PUT W` — register desired desktop capability and admin size/image settings without booting; apply changes at a safe restart.
- `GET W` — inspect running, desktop running/available, control and outdated status without booting.
- `POST W/restart` — stop the machine, retaining files; next use boots it.
- `DELETE W` — stop jobs, revoke access and remove machine, disk and associated Station records; retry until confirmed on bot deletion.
- `POST W/exec` — run in guest with cwd, env overlay and deadline; stream bounded output, skipped-byte counts and final exit or error.
- `POST W/files` — typed guest file operations for Pi: text/binary reads (including ranges), write, edit, append, metadata, canonical path and directory operations; return typed errors, not shell-escaped file data.
- `PUT W/desktop/control` — take or hand back control; Station gates both owner input and job actions and notifies Crumble.
- `GET W/desktop/view?passive=…` — private WebSocket upgrade carrying filtered RFB; active opens/holds the desktop, passive neither boots nor holds it.
- `GET W/desktop/screenshot` — safe capture of an already running desktop for chat, or refusal.
- `PUT J` — start once with workspace, kind, task and launch context; acknowledge after durable acceptance.
- `POST J/messages` — assign follow-up work to the same job; include expected assignment to avoid racing a stop or answer.
- `POST J/answers` — answer this outstanding question ID; first answer wins, stale answer conflicts.
- `POST J/stop` — cancel queued/running work and dismiss its question; fence late callbacks from that assignment.
- `GET J` — authoritative status, open question and usage; `GET J/history?before=…` pages redacted task, tool step and reply records.
- `GET /v1/events?after=…` — one ordered, replayable SSE feed for Crumble, not a live Axon token stream.

**On Crumble, called by the Station host only** (private listener, fixed base URL; `C` abbreviates `/station`):

- `GET C/workspaces/:W/setup` — current public CA, placeholder env, Git identity/config and signing-helper configuration; no credential values.
- `GET C/workspaces/:W/egress` — authenticated HTTP upgrade to a byte stream for one guest proxy connection, bound to W by Station, not the guest.
- `POST C/jobs/:J/context` — refresh prompt sections, permitted tool declarations and inference access for a turn or resumed job.
- `POST C/jobs/:J/tools/:tool` — invoke only that job's declared Crumble tools (skills, library, permitted MCP tools); check current grants on use.
- `C/jobs/:J/soma/v1/*` — serve Axon's existing Soma inference protocol with short-lived job-scoped authorization; stream, abort, metadata and blobs, not arbitrary provider URLs.
- `POST C/jobs/:J/login-field` — authorize one live desktop fill and resolve one named field for the verified host; record use.

### Remote commands and availability

Adapt Pi's `ExecutionEnv` **in Crumble**, not Pi's entire session or guest RPC on the wire. Shell alone looks smaller but loses binary/ranged reads, safe library copies, cancellation and automation output. Keep script scheduling, event-file naming, timeout and run history in Crumble. Station holds the machine for each operation, applies the workspace environment and schedules persistence after mutations, including shell commands. A completed Railway write does not mean a checkpoint already finished. Restrict paths/commands to the guest, not just to a host directory named after W. The library's copy operation must still check canonical paths and symlinks.

Bound calls and cancel execution on abort/disconnect; report ambiguous command outcomes rather than rerunning commands. A broken Station connection must never select a local shell. Pi chat, history and non-machine tools still work; show a workspace-unavailable tool error, skip optional workspace notes without booting or blocking chat startup, and fail the script run visibly. Job creation is unavailable, not silently queued for later execution. For an ambiguous *accepted* start, reconcile by ID.

### Credentials and signing

Today `credentialInterception` combines per-bot TLS interception and a synthetic signing host. The proxy trusts inspected TLS SNI/HTTP Host, not the CONNECT destination name. It substitutes placeholders in matching request headers (including Basic auth), chooses GitHub tokens using the repository target, scrubs known literal values from responses and records use. The helper posts bytes to `signing.crumble.internal`; the machine account key never enters the workspace. Railway's explicit proxy is not a network-wide egress firewall.

| Option | Cost |
| --- | --- |
| Move grants, CA keys, GitHub minting, signing and password-manager access to Station | One local proxy path, but either move owner-facing identity management too or synchronize two secret stores and their revocations. |
| Station intercepts; Crumble resolves a matching credential and signs on demand | Ordinary traffic need not traverse Crumble. Station needs a TLS authority, live grant updates, plaintext tokens, redaction and use reporting; policy for one request spans both services. |
| **Relay the existing proxy connection to Crumble** | One extra hop for all proxied bytes and dependence on Crumble for that traffic, but no secret-resolution API, CA migration or duplicated policy. |

**Recommend the relay.** Station owns the machine's loopback listener, fixed-port rebinding, Railway tunnel and guest setup. It carries the original CONNECT and subsequent bytes to the existing proxy in Crumble; preserve order, half-close and backpressure. Crumble binds the stream to the bot via W, handles DNS/public-address checks, terminates intercepted TLS, substitutes, signs and audits locally. Only the public CA, helper and placeholders reach the guest. Refresh the env for new commands when grants change. Keep grants and host decisions live inside Crumble; if the tunnel or lookup fails, close/refuse, never fall back to unfiltered forwarding. This is a deliberate exception to moving all of `workspaces/`: keep the upstream-facing proxy beside the keys. Reconsider only if measured proxy load warrants splitting it.

### Desktop viewer and login fill

Keep the current web URL, owner authorization, expiring single-use viewer ticket and UI events in Crumble. Proxy the authorized viewer to Station rather than exposing Station to browsers or copying RFB control logic into Crumble. Station is authoritative even for an already-open socket: reject owner input unless in owner control, pause computer use while taken, keep the desktop awake, release on hand-back. On reconnect read actual control state; never infer permission from a cached UI button.

A **login is not a credential**: its field must enter the page. Sending the whole login at job start widens exposure and breaks one-time codes. Station checks the live HTTPS page, browser target/tab and field reference, asks Crumble for just that field, and rechecks the target before typing. Crumble maps J to bot, checks desktop kind, active assignment, login grant and allowed host, and resolves locally. Neither service logs the field or returns it to Axon. Keep the existing encrypted password redaction records and browser-instance marks with the desktop in Station (its own encryption key); persist before typing. Apply across conversations, history and chat screenshots, including after restart. If protection state or target cannot be verified, refuse. The owner viewer is distinct from a screenshot sent to the model.

### Job context, model access and delivery

Crumble checks bot capabilities and reserves the job mapping **before** calling Station. Capture the selected model (desktop override if set), task and bounded recent chat excerpt separately: background is not a new instruction. Refresh standing instructions, memory, skill descriptions and clock at turn boundaries, not mid-operation. Station adds kind-specific instructions and workspace notes. Skill documents/references and library items stay in Crumble and are loaded on demand. Crumble checks current opt-ins and serves authorized MCP tools for coding only; desktop gets computer use and login summaries, not MCP. Prefer a scoped tool callback over sending the bot profile, MCP bearer tokens or the chat's own delegation tools. For a library copy, bytes go to W via the same file interface.

Inference is a separate crossing: `axon-agent-runtime.ts` uses Soma directly or a **loopback** `local-soma-bridge.ts` backed by Crumble's account models. A loopback URL is unusable from the other container. Serve that protocol privately from Crumble for both cases instead of copying provider sign-ins to Station; restrict upstream, model and options to J. Private service and inference tokens never enter guest env, Axon prompts or event payloads. A Crumble outage can therefore interrupt inference as well as product-tool calls; independence here would require another credential owner.

Station commits state changes and event records together in its local store. Events carry a monotonic cursor, W, J where applicable, assignment ID and typed payload: status, question with ID/options, report or failure, cumulative usage by model, and desktop control. Persist mutation request IDs: identical retry returns the prior result; reuse with different input conflicts. No broker or webhooks. One consumer can keep its journal through migration; do not prune unconsumed results.

Crumble records each event and advances its cursor atomically with the card/usage update or pending chat delivery. A start creates one card; attach subsequent status and link the panel to J/history. Project usage totals, don't add duplicate deltas. A question creates a need in chat and the panel and goes to the originating reporter first, without excluding the owner. Station arbitrates the race. Submit a report back through Pi with job origin and a stable delivery ID; resume pending deliveries after a crash, deduplicating on chat submission. Announce the bot's settled answer and release the delegation only after outstanding jobs and their report turns settle. A stop/failure closes its outstanding work with a reason, not a fabricated answer.

After Crumble restarts it retries unresolved job requests by ID and reconnects after its saved cursor. After Station restarts it reloads accepted work, questions, stop markers and Axon session IDs. Reopen the conversation, leave answered/stopped work fenced and pending questions waiting. Resume only from a known safe point. If an operation may already have changed the workspace and there is no trustworthy resume point, report interruption and let the bot send a follow-up; no exactly-once claim about shell or browser actions. Reuse history for display, not as a command queue.

## Repository split and deployment

At `bot@abff35fb`, counts include colocated TypeScript tests. Move `apps/server/src/workspaces/` (~4.4k lines, less the upstream proxy), backend helper scripts and `apps/server/workspace-image/`; move machine-facing `bot-desktop/` (~4.3k), not its owner routes or dependencies on the bot store. Extract job execution from `jobs/` (~1.6k, mostly tests), `axon/axon-jobs.ts` and the job/session/guest/RPC portions of `axon/` (~12k total including chat and tests). Do **not** transplant `AxonAgentRuntime` wholesale. Keep `app/job-wiring.ts`, `bots/job-history.ts` presentation, product job kinds, grants, providers and the inference bridge on the Crumble side; replace their runtime calls. Keep backend lifecycle tests near the moved code.

New work: two private HTTP adapters, Station's durable job/event store and desktop protection store, Crumble's ID mapping/cursor and chat delivery, and the workspace handoff. No new plugin framework. In Compose add one Station service by pinned image on a private network, restart policy, graceful stop, private state volume, no published ports. Build its Axon binary from a pinned Go checkout at image build time. Keep Crumble's loopback public port and existing volume. Use separate random bearer secrets per direction, injected by deployment, no owner cookies; validate mappings on callbacks. Keep the private callback listener and both APIs unreachable from guests and the public ingress. Use TLS if the link leaves the host. Move KVM device/group, machine images or Railway backend credentials to Station at cutover. Crumble must start without a healthy Station.

## Move order and acceptance gates

1. Coordinate with the Pi lead: restore chat against the existing local `Workspaces`; leave jobs off. Preserve old job history and workspace identity. Add the remote adapter behind the same Pi tools; never enable a second writer to a disk.
2. Build Station jobs, desktop and remote commands on **disposable** workspaces. Wire callbacks, viewer and replay into Crumble. Explicitly connect Axon's guest tools to the selected machine: the reference runtime enables guest built-ins with `workspaces` but `guest-bridge.ts` defaults to local `axon guest` without a relay target. A keep-awake hook is not a transport. Verify Pi, script and Axon read one another's files; verify host files are inaccessible.
3. Exercise both backends: cancel a streaming script, perform a credentialed request and signed commit, race two answers, take control during desktop work, restart after a fill and replay a report after disconnect. Disconnect Station during ordinary chat. Do not cut over on mock results alone.
4. **Transfer production workspaces last.** Drain machine calls per W (hold new calls briefly; chat stays online), close viewers, sync and stop/checkpoint the old writer. Back up files and backend metadata. Import the old account-prefixed machine/volume or Railway checkpoint name and reconnect metadata as a private binding for W, plus re-encrypted fill records. Do not mount Crumble's entire data directory. Verify existing notes/files and desktop protection on the same workspace, then route all chat, automation and desktop operations to Station and enable jobs. If handoff fails, stop Station's writer and return the verified latest disk/checkpoint to the old adapter before routing back. Remove local machine code only after both backends pass. Never make a blank workspace look like a successful handoff.

## Owner decisions requested

- **Is Crumble on the proxied network and inference paths acceptable?** Recommend yes for the single co-deployment. This keeps credential and provider authority in one place; jobs need not operate through a Crumble outage.
- **Must pre-move jobs accept new messages?** Recommend draining/stopping them, retaining read-only panels in Crumble and starting new Station jobs. Importing live sessions and half-delivered reports is a separate migration, not needed to preserve files.

Evidence is a static trace at `abff35fb`, especially `workspace.ts`, `machine-workspaces.ts`, `script-runs.ts`, `files/library-tool.ts`, `credential-interception.ts`, `credential-proxy.ts`, `computer-use-login.ts`, `desktop-api.ts`, `axon-agent-runtime.ts`, `axon-jobs.ts`, `app/tenant.ts` and ADRs 0005/0010/0011. Neither a live disk handoff, the private streaming paths nor Axon guest execution on the two providers has been demonstrated here. Those are release gates, not assumptions for the owner to sign off on.
