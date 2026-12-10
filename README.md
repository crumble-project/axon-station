# Axon Station

Station runs isolated coding jobs. One Bun process owns one durable SQLite volume. Railway owns each sandbox; glia owns the Axon process. Crumble owns chat, bot workspaces, credentials, signing and optional PR publication. See [the HTTP contract](docs/crumble-integration.md). There is no shared desktop, remote CLI endpoint or alternate production provider.

## Run the five local gates

These gates start real Station, glia and Axon processes. Only the Railway CLI and model endpoint are local stand-ins; the terminal-consumer test also uses a small SQLite receiver instead of Crumble. No cloud account is needed. Use Bun 1.4.4, Git, Python 3, Go matching the pinned modules, and a Unix host with `ps`. From this checkout:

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

Without the binary paths the five process tests skip; unit tests still run. With them the suite exercises concurrent identical starts, question/answer after a SIGKILL, terminal replay after receiver death, worker and descendant termination, child settlement while Station is offline, and applying a verified patch. A passing local suite is **not** release approval.

## Service configuration

Use `bun src/server.ts` with `PORT`, `STATION_TOKEN` (Crumble-only bearer), `STATION_DB` (persistent path), `STATION_RAILWAY_PROJECT`, `STATION_RAILWAY_ENVIRONMENT`, `STATION_RAILWAY_CHECKPOINT`, `STATION_MODEL_URL` and `STATION_MODEL_TOKEN`. The last token goes **inside the worker**: supply only a short-lived, inference-only credential, never a GitHub, operator or Station token. The host needs Bun, Git, scratch disk and an authenticated `railway` CLI with sandbox commands. Restrict HTTP ingress to Crumble. Use a fresh database; there is no migration from the retired Station.

Prepare a trusted Railway Linux checkpoint with `/usr/local/bin/glia` and `/usr/local/bin/axon` built from the pins above, Python 3, Git, a writable `/station`, no previous launch claim and no secrets. Do not copy the host's home directory. Protected credentials, Git configuration and write remotes do not belong in the repository bundle either. Result artifacts and their event cursors expire 30 days after terminal publication. Backups must use a corresponding retention policy.

A lost create response without an ID is an operator reconciliation, not an instruction to create again. After recording a sandbox ID Station attaches only; Stop destroys the whole sandbox. An unavailable broker can leave a job waiting for reconnection until stopped. Destroy success requires seeing that exact ID marked `DESTROYED` in the scoped listing. A missing/timed-out tombstone is not success. Run one Station process, not replicas sharing a volume.

## Owner-approved Railway smoke (not run)

**Ask before running.** Use an existing disposable project/environment, a prepared credential-free checkpoint and a narrowly scoped test-model grant. The smoke creates **two short-lived sandboxes sequentially**, no permanent service, no public worker endpoint, no GitHub write grant and no pull request. Allow about 20 minutes total. Estimate: cents of compute at ordinary small-sandbox rates; request a **US$1 incremental budget** including inference, not a quoted Railway price. Verify current sandbox/checkpoint and model pricing first. If a new paid project, checkpoint, subscription or larger budget is needed, stop for separate approval. Do not rely on the 120-minute idle timeout for cleanup.

1. Record the initial scoped `railway sandbox list --all --json` and the model spend. Run Station on the host with its persistent DB and the configuration above. Prepare a tiny Git bundle and exact base; use the calls in the HTTP contract.
2. Start the same question-and-edit request twice under the same ID. Require one job, one new sandbox and one Axon PID. Record the sandbox ID, broker/worker PIDs and session ID using provider inspection, not model text. Require a live native question. SIGKILL Station, restart against the same DB, and answer that question. Confirm the sandbox, PID and session did not change. Require a final summary and one terminal cursor on replay. Decode the patch, verify SHA-256, apply against the original base and inspect the edit. Confirm the scoped provider listing shows that sandbox destroyed.
3. In the second sandbox, ask the worker to start a child that writes a heartbeat and wait at a question. Confirm the PID and growing counter via provider exec. Call Stop. Require `stopped`, one terminal event, provider-confirmed destruction and a subsequent exec failing because that sandbox no longer exists. Merely losing the control connection does not pass.
4. Check for remaining sandboxes against the initial list, destroy only smoke-owned leftovers by verified ID, revoke the model grant and record IDs, times, CLI version, actual usage and cleanup. An ambiguous create, stalled attach, unconfirmed kill or leaked sandbox fails the smoke; do not mark release safe. The next product gate (separate assignment) is an authorized issue producing a reviewable PR through Crumble without a write credential in the worker.
