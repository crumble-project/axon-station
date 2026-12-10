# Crumble integration

This is an integration checklist, not an enabled Crumble backend. Station runs machines and jobs; Crumble retains Pi bot chat and product authority.

## Evidence and current boundary

Inspected Station starting at `4404d8302bd62474d89fd797681a2f8f1d3701c1`, including concurrent working-tree changes that disable native desktop jobs. Crumble evidence is remote `main` at `55cbe470fd6387cf015753ff0c37ba96028d596f`, the merge of [PR #176](https://github.com/crumble-project/bot/pull/176). `git ls-remote` and `gh api` confirmed the remote version. Inspection used a separate temporary clone, not the stale local `main` at `abff35fb`; the bot repository was not modified.

After #176, Crumble runs chat in Pi and still provisions direct workspaces through its existing providers. Coding and desktop jobs are disabled. `bots-reads.ts` returns empty job listings and history; `bots-submissions.ts` rejects job answers. Retained routes, schemas, and UI aren't a working job backend. Older architecture documents describe removed execution paths.

Station's native desktop jobs currently fail closed pending a verified non-persisting Axon runtime. Desktop viewer/control support and callback plumbing don't establish executable desktop jobs.

Station's executable contract is [the app router](../src/app.ts), [workspace handlers](../src/workspaces/http.ts), and [job controller](../src/jobs/controller.ts), not the proposed paths in `design.md`.

## Add the Crumble adapters

Keep Crumble's bot-to-workspace mapping stable and account-scoped. Station authenticates callers as `crumble` or `cli`, not individual Crumble accounts. Crumble must authorize every bot, job, and viewer request before forwarding it.

| Consumer | Station contract | Crumble work still required |
| --- | --- | --- |
| Workspace lifecycle | `PUT`, `GET`, `DELETE /v1/workspaces/:id`; `POST .../restart` | Replace provider acquisition behind `BotWorkspaces`; preserve deletion and restart failures. Registration doesn't boot a machine; restart stops it for next use. |
| Pi tools, library copies, script automations | `POST .../exec`, `POST .../files` | Implement the existing `ExecutionEnv` interface, including binary/ranged readers, directory readers, cancellation, and typed errors. Keep script scheduling and run records in Crumble. |
| Desktop and owner control | `GET .../desktop/view` WebSocket, `GET .../desktop/screenshot`, `GET`/`PUT .../desktop/control` | Retain Crumble owner authorization and viewer tickets. Proxy the private viewer; don't expose the Station bearer to browsers. |
| Coding jobs and retained desktop contract | `PUT /v1/jobs/:id`; `POST .../messages`, `.../answers`, `.../retry`, `.../stop`; `GET /v1/jobs/:id` | Restore job tools and persist the bot, kind, name, reporter, Station ID, and assignment mapping before submission. |

Exec accepts `command`, optional `cwd`, `env`, and `timeoutMs`. Consume newline-delimited `output`, `exit`, and `error` frames through stream completion: persistence can fail after exit. Requests and emitted output are bounded to 1 MiB. File operations return `{ value }`, with base64 for binary reads. Station holds machines during these operations and syncs mutations. There is no HTTP equivalent for every local `Workspaces` method: don't invent `/sync` or `/keepAwake` routes.

During a Station outage, ordinary Pi chat must remain usable. Make workspace notes optional and avoid blocking startup or chat on machine probes. Machine tools and script runs must fail visibly, never execute on the Crumble host or silently switch providers. Reconcile uncertain effects before retrying commands.

## Project jobs, cards, and history

Job submission includes `submissionId`, `workspaceId`, `kind`, `task`, `context`, `model: { url, model, thinking? }`, and optional `mcp` and `login`. Push bounded standing instructions, memory, skills, and chat background as context. Follow-ups and answers supply fresh `task`, `context`, and `submissionId`; answers also require `questionId`. Retry accepts only `submissionId` and reuses stored task/context. Identical submissions are idempotent; changed content under the same ID conflicts.

Consume `GET /v1/events?after=CURSOR` as server-sent events, or reconnect with `Last-Event-ID`. The durable cursor is caller-scoped. Events include status, session, question, report, usage, history, interrupted, and desktop-control changes. Job events carry `jobId`, `assignmentId`, and external `workspaceId`.

Persist card/status changes, cumulative usage by model, and a pending chat-delivery record before advancing the cursor. Don't add cumulative usage again on replay. Deduplicate deliveries with a stable request ID; submit reports through Pi's durable input path. Route questions to the reporter first while keeping them answerable by the owner. Settle delegation only after report processing finishes. These consumers do not exist in post-#176 Crumble.

Station statuses aren't Crumble's retained `working`/`idle` job-card schema. Define the projection for queued, running, question, completed, failed, stopped, and interrupted states, including bot status and notifications. Keep Station assignment IDs distinct from Pi conversation and transcript IDs.

`GET /v1/jobs/:id/history?after=CURSOR&limit=100` returns `{ events: [{ cursor, event }], cursor }`, not Crumble's `{ messages, items, hasMore, oldestEntryId }`. Add an explicit history adapter with stable task/reply/step IDs and tool-result association across pages. Persisted Station history is redacted and omits image payloads. Don't pass raw Axon pages through retained client routes. Preserve any available legacy history separately; empty post-#176 responses don't establish that old history was migrated.

On restart, Station marks running jobs interrupted without replaying uncertain effects; queued jobs can start and open questions persist. Require explicit retry after reconciliation. Answers to closed questions and late results from stopped assignments are rejected.

## Authenticate callbacks

Use `STATION_CRUMBLE_TOKEN` over a private authenticated link for Crumble-to-Station requests. Keep it separate from CLI, callback, and model credentials. Station namespaces resources by caller; Crumble must still prevent cross-account access. Never put service tokens in prompts, bundles, or guest environments.

The following Crumble endpoints are integration requirements, not routes provided by post-#176 bot:

| Channel | Station behavior | Crumble responsibility |
| --- | --- | --- |
| Soma | Job `model.url` and model must match an operator-approved `STATION_MODEL_ROUTES` entry. Station supplies its configured upstream bearer. | Provide a private compatible model route; authorize the account/model. No fallback to another account. |
| MCP | Job names/URLs must match `STATION_MCP_ROUTES`; tokens come from configuration. Desktop jobs accept only `skills-library` routes. | Implement an authenticated skills/library adapter and permitted external tools for coding jobs; recheck ownership and grants on every call. No login values or chat delegation through MCP. |
| Egress | `GET /station/workspaces/:id/egress` upgrades with `Upgrade: station-egress` and `STATION_EGRESS_TOKEN`. | Bind the bearer and workspace to the account; retain interception, credential substitution, signing, scrubbing, and audit records. Fail closed if configured relay service fails. This isn't a blanket egress firewall. |
| Login field (plumbing; native desktop jobs disabled) | `POST /station/jobs/:id/login-field` uses `STATION_LOGIN_TOKEN`; body includes external `workspaceId` and verified target fields. Response is `{ value }`. | Verify active desktop job, workspace, login grant, and HTTPS host before resolving one field. Never log the value or return it to the model. |

Push public CA, placeholder environment, and Git helpers in workspace `setup` with `egress: true`; there is no setup or context callback. Changing setup, egress, or desktop settings on a running machine returns `409` until restart. Keep real credentials and CA private keys in Crumble. Station owns encrypted desktop protection records and live target checks; migration must preserve those protections.

## Gate rollout and machine handoff

1. Prove adapters on disposable workspaces: Pi tools, library copies, scripts, and jobs must see the same guest files, never host files.
2. Prove outage behavior, submission replay, event delivery deduplication, history paging, first-answer-wins, explicit retry, and usage projection.
3. Prove callback authorization failures, proxy/signing, owner takeover, and password redaction across restart on each enabled provider.
4. Approve a production handoff separately. Drain commands and jobs, close viewers, checkpoint, and stop the old writer. Import the verified disk/checkpoint binding and re-encrypted protection records before redirecting all consumers together.
5. Verify known files and notes before enabling writes. Never create a blank replacement for an existing workspace. Never run two writers. On failure, stop Station and restore the latest verified state to the old adapter.

Current HTTP APIs don't import existing Crumble disks or desktop protection records. That migration needs a separately reviewed procedure; registration alone isn't a handoff. Keep Crumble jobs disabled until their adapters and consumers pass these gates. Native desktop execution also requires a separately verified runtime that doesn't persist login-bearing plaintext. CLI session routes remain separate; see [CLI session integration](cli-integration.md).

This change documents static inspection only. It doesn't implement adapters, authorize a machine move, or establish live provider, model, or callback interoperability.
