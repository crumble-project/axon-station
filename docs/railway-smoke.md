# Railway smoke test

One Railway smoke test passed on 2026-12-10, covering launch, reconnect, Stop, and teardown. This document describes the procedure for another run; it isn't a record of sandbox IDs or usage from that run.

## Prepare the service

Run one Station process with a persistent SQLite database and the [service configuration](../README.md#configuration). The host needs Bun, Git, scratch disk, and an authenticated Railway CLI with sandbox commands. Restrict HTTP ingress to the trusted caller, currently Crumble. Use a fresh database; there is no migration from the retired Station.

Prepare a trusted Railway Linux checkpoint with `/usr/local/bin/glia` and `/usr/local/bin/axon` built from the [pinned revisions](../README.md#run-the-local-tests), Python 3, Git, a writable `/station`, no previous launch claim, and no secrets. Don't copy the host's home directory. Protected credentials, Git configuration, and write remotes don't belong in the repository bundle either.

`STATION_MODEL_TOKEN` goes inside the worker. Supply only a short-lived, inference-only credential, never a GitHub, operator, or Station token. Result artifacts and their event cursors expire 30 days after terminal publication. Backups must use a corresponding retention policy.

A lost create response without an ID requires operator reconciliation, not another create attempt. After recording a sandbox ID, Station only attaches; Stop destroys the whole sandbox. An unavailable broker can leave a job waiting for reconnection until stopped. Destruction succeeds only when the scoped listing shows that exact ID as `DESTROYED`. A missing or timed-out tombstone isn't success.

## Approve the run

Obtain approval before creating paid resources. Use an existing disposable project and environment, a prepared credential-free checkpoint, and a narrowly scoped test-model grant. The smoke creates two short-lived sandboxes sequentially, no permanent service, no public worker endpoint, no GitHub write grant, and no pull request.

Allow about 20 minutes total. Estimate cents of compute at ordinary small-sandbox rates; request a US$1 incremental budget including inference. This isn't a quoted Railway price. Verify current sandbox, checkpoint, and model pricing first. If you need a new paid project, checkpoint, subscription, or larger budget, obtain separate approval. Don't rely on the 120-minute idle timeout for cleanup.

## Run the smoke

1. Record the initial scoped `railway sandbox list --all --json` and the model spend. Run Station on the host with its persistent database and service configuration. Prepare a tiny Git bundle and exact base; use the calls in the [HTTP contract](crumble-integration.md).
2. Start the same question-and-edit request twice under the same ID. Require one job, one new sandbox, and one Axon process ID (PID). Record the sandbox ID, broker and worker PIDs, and session ID using provider inspection, not model text. Require a live native question. Send SIGKILL to Station, restart against the same database, and answer that question. Confirm the sandbox, PID, and session didn't change. Require a final summary and one terminal cursor on replay. Decode the patch, verify SHA-256, apply against the original base, and inspect the edit. Confirm the scoped provider listing shows that sandbox destroyed.
3. In the second sandbox, ask the worker to start a child that writes a heartbeat and wait at a question. Confirm the PID and growing counter through provider execution. Call Stop. Require `stopped`, one terminal event, provider-confirmed destruction, and a subsequent execution attempt failing because that sandbox no longer exists. Merely losing the control connection doesn't pass.
4. Check for remaining sandboxes against the initial list. Destroy only smoke-owned leftovers by verified ID, revoke the model grant, and record IDs, times, CLI version, actual usage, and cleanup. An ambiguous create, stalled attach, unconfirmed kill, or leaked sandbox fails the smoke; don't mark the release safe.

The next product gate is an authorized issue producing a reviewable pull request through Crumble without a write credential in the worker. It is separate from this smoke test.
