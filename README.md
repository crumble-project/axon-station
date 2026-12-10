# Axon Station

Axon Station is a small service that runs coding jobs in isolated Railway sandboxes. You send a prompt, a model name, and a Git bundle containing your repository at an exact base commit. You get a summary and a verified patch tied to that commit, or an explicit no-change result.

Each job gets one [Axon](https://github.com/cheetahbyte/axon) coding worker, supervised by [glia](https://github.com/cheetahbyte/glia), a tool for remote sandboxes. Keeping the worker separate from Station lets it continue when Station restarts. Keeping publication separate means the worker doesn't need GitHub credentials or signing keys: you review the patch and decide how to publish it.

The first caller is [Crumble](https://github.com/crumble-project/bot), a product where owners run bots that chat. Station knows about jobs, not bots.

## How a job runs

1. You submit a start request with an owner, a stable job ID, the repository bundle, base commit, prompt, and model.
2. Station records the job in SQLite, creates a Railway sandbox, and starts a detached glia broker with one Axon worker.
3. You poll for updates. If the worker asks a question, you answer by question ID with selected choices or free text.
4. Station waits for Axon to settle the work, including subagents, then saves the summary and verifies the exported patch against the base.
5. Station destroys the sandbox, confirms its destruction, and publishes one terminal event. Results and events remain available for 30 days.

A failed or stopped job reports its outcome rather than a successful patch.

## Guarantees

- One job per start ID. While the job is retained, SQLite deduplicates identical starts within an owner and rejects changed content.
- The same worker after a Station restart. Station reattaches to the recorded sandbox and checks the session identity instead of launching another worker.
- One terminal result. Station commits the terminal transition and event together, with a unique database constraint preventing duplicates.
- Stop stops the whole sandbox. Once a job enters `stopping`, Station waits for Railway to confirm that exact sandbox is `DESTROYED` before reporting `stopped`.
- No completion while a subagent is running. Station uses Axon's settled outcome, not the end of the root operation or a quiet timer.

Recovery requires the SQLite volume and sandbox to survive. If sandbox creation loses its response before Station records an ID, Station pauses for manual reconciliation. It doesn't create a replacement. An unavailable broker can leave a job waiting for reconnection until you stop it.

## Run the local tests

You need Bun 1.4.4, Git, Python 3, Go matching the pinned modules, and a Unix host with `ps`. No cloud account is needed, but the Axon repository currently requires GitHub access. From this checkout, build the pinned binaries and run the checks:

```sh
export STATION_E2E_CWD="$PWD"
bin=$(mktemp -d)
git clone https://github.com/cheetahbyte/axon "$bin/axon-src"
git -C "$bin/axon-src" checkout --detach 058991dbdb076ae3884ffd94e546c684dc96688d
(cd "$bin/axon-src" && go build -o "$bin/axon" ./cmd/axon)
git clone https://github.com/cheetahbyte/glia "$bin/glia-src"
git -C "$bin/glia-src" checkout --detach 9bd20e876c40823b71c5690891fa2da5ab84035c
(cd "$bin/glia-src" && go build -o "$bin/glia" .)
export STATION_E2E_AXON_BIN="$bin/axon" STATION_E2E_GLIA_BIN="$bin/glia"
bun install --frozen-lockfile
bun run check
```

If any of the three `STATION_E2E_*` variables is unset, the process tests skip; unit tests still run.

## Configuration

Run the service with `bun src/server.ts`. These variables configure it:

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port; defaults to `8080`. |
| `STATION_TOKEN` | Required bearer token for the trusted caller, currently Crumble. |
| `STATION_DB` | Required SQLite path on a persistent volume. |
| `STATION_RAILWAY_PROJECT` | Railway project for sandbox operations. |
| `STATION_RAILWAY_ENVIRONMENT` | Railway environment for sandbox operations. |
| `STATION_RAILWAY_CHECKPOINT` | Prepared Linux checkpoint containing the pinned binaries, Python 3, and Git. |
| `STATION_MODEL_URL` | Model service URL passed to Axon. |
| `STATION_MODEL_TOKEN` | Model credential passed into the worker; use a short-lived, inference-only token. |

Run one Station process, not replicas sharing a volume. The host needs Bun, Git, scratch disk, and an authenticated Railway CLI with sandbox commands. Restrict HTTP access to your trusted caller. Use a fresh database; the retired Station has no migration path.

The [Railway smoke procedure](docs/railway-smoke.md) includes checkpoint preparation, credential boundaries, retention, and cleanup details.

## Deploy on Railway

Create an empty service with one replica and a volume mounted at `/data`. Set `STATION_DB=/data/station.sqlite` and `PORT=8080`. Generate a Railway HTTPS domain targeting port 8080. The Dockerfile pins Bun and the Railway CLI; the worker binaries belong in the sandbox checkpoint, not in this image.

Set the variables above on the service. Add `RAILWAY_TOKEN` from **Project Settings → Tokens**, scoped to the environment where the sandboxes run. Use a separate random `STATION_TOKEN` for callers. Workers receive the model credential, so limit it to the operations you trust job code to perform. Without `STATION_MODEL_TOKEN`, new jobs return `503`; previously recorded results remain readable.

From the desired Station checkout, run `railway up --project PROJECT_ID --environment ENVIRONMENT --service SERVICE`. The Dockerfile and `railway.toml` define startup and the health check. Redeploy from a reviewed commit when you update the service.

## HTTP API

`GET /health` returns an empty `200` response without authentication. Every other route requires the bearer token. Except for start, every job route also requires the `owner` query parameter.

| Method and route | Purpose |
| --- | --- |
| `POST /v1/jobs` | Start a job or retry an identical start. |
| `GET /v1/jobs/:id` | Read status, questions, summary, failure, and result. |
| `POST /v1/jobs/:id/answer` | Answer a question by ID. |
| `POST /v1/jobs/:id/stop` | Request sandbox termination. |
| `GET /v1/events` | Poll events with the `after` cursor. |

The [HTTP contract](docs/crumble-integration.md) describes payloads, answer retries, cursor handling, and patch verification. Events use cursor polling, not a live stream. Your caller handles authorization and publishes patches; Station never opens a pull request.

## Status

The local tests run real Station, glia, and Axon processes with a stand-in Railway CLI and scripted model endpoint. They verify duplicate starts, questions and answers across a restart, terminal replay, descendant termination, subagent settlement, patch application, and rejected-model cleanup. A small SQLite receiver tests deduplication instead of the full Crumble product.

One Railway smoke test passed on 2026-12-10, covering launch, reconnect, Stop, and teardown. The [smoke procedure](docs/railway-smoke.md) documents how to repeat it. Local tests alone don't establish Railway behavior.

Station deliberately has no desktop jobs, CLI remote endpoint, alternate sandbox provider, or stored transcript API. Publishing an authorized issue as a reviewable pull request through Crumble remains a separate product gate. The [cut plan](docs/cut-plan.md) records the design history, not the current API contract.

## License

[GNU AGPL-3.0-only](LICENSE). Dependency notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
