# Desktop native persistence

Desktop native jobs fail closed. Coding jobs remain available through their explicit guest transport.

The installed Axon RPC runtime requires `storage_dir`. Its CLI exposes no verified private or non-persisting mode. Sanitizing native history after execution cannot protect against interruption or process termination. A private temporary directory still persists plaintext. RAM-backed filesystems can swap.

The controller refuses desktop execution before acquiring desktop tools or starting an engine. The engine independently refuses desktop execution before opening storage. Neither path emits desktop reports, history, screenshots, or filled field values. Recovery deletes legacy desktop native directories and clears their resume identifiers before pumping jobs. Interrupted effects require explicit reconciliation; recovery never replays running assignments. Cleanup errors propagate and prevent startup.

This trades desktop availability for confidentiality. There is deliberately no environment override or disk fallback. Restoring desktop jobs requires upstream support for a verified non-persisting runtime covering session logs, blobs, context recall, temporary files, and subprocess state. Any recovery snapshot must pass Station redaction and image removal before persistence or publication. Native session resume must remain disabled unless the resumed state is demonstrably sanitized.

Workspace deletion stops and drains its jobs, removes native directories, and transactionally deletes job snapshots, submission receipts, and history. The app also removes their caller-scoped replay events. Failed cleanup prevents successful deletion. Detached sessions are not part of this job cleanup.

Deleting legacy files is not secure erasure of previously written disk blocks, backups, snapshots, or swap. Deployment operators must handle those existing copies separately. This change cannot retroactively remove plaintext written by earlier versions.
